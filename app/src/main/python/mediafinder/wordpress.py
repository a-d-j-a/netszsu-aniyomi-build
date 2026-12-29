"""WordPress REST discovery.

A large share of the small anime sites run on WordPress, and WordPress
publishes a documented REST API.  When the site's own search box is broken
— or returns comments instead of titles — the API still knows the real
titles and their real URLs.

This is a generic mechanism in exactly the same sense as the sitemap: the
API is a standard, and the endpoint is the same on every site, so the
engine can ask any site for its titles without knowing anything about it.
The lookup costs one plain HTTP request and no browser at all.

Two spellings are tried, because both are in common use:

* ``/wp-json/wp/v2/search?search=…`` — the pretty permalink form;
* ``/?rest_route=/wp/v2/search&search=…`` — the form that works when the
  site has no permalinks and the pretty one 404s.

An empty answer is meaningful: it means the site does not carry the title.
"""

from __future__ import annotations

import asyncio
import json
import re
from urllib.parse import quote, urlunsplit, urlsplit

from .http import fetch
from .util import normalize, url_domain

# WordPress returns a JSON array of objects like:
#   {"id": 12, "title": "Nisekoi", "url": "https://site/nisekoi", ...}
_ITEM_RE = re.compile(r'"(?:url|link)"\s*:\s*"(https?://[^"]+)"')
_TITLE_RE = re.compile(r'"title"\s*:\s*"([^"]*)"')


def _root(site: str) -> str:
    parts = urlsplit(site if "//" in site else "https://" + site)
    return urlunsplit((parts.scheme or "https", parts.netloc, "/", "", ""))


async def _query(url: str, timeout: float) -> list[dict[str, str]]:
    try:
        response = await fetch(url, timeout=timeout, max_bytes=256 * 1024)
    except Exception:
        return []
    if not response.ok or not response.body:
        return []
    # A site that is not WordPress answers with its front page, which is a
    # large HTML document.  Reading it would be a waste of bandwidth.
    ctype = (response.content_type or "").lower()
    if ctype and "json" not in ctype:
        return []
    try:
        data = json.loads(response.text())
    except Exception:
        # Not JSON: some sites answer with an HTML error page.
        return []
    if not isinstance(data, list):
        return []
    out: list[dict[str, str]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        url_value = ""
        title_value = ""
        for key in ("url", "link"):
            value = item.get(key)
            if isinstance(value, str) and value.startswith("http"):
                url_value = value
                break
        title_value = item.get("title")
        if not isinstance(title_value, str):
            title_value = ""
        # A WordPress search result can carry a rendered title or a plain
        # one; either is good enough for scoring.
        if not title_value:
            raw = json.dumps(item)
            match = _TITLE_RE.search(raw)
            title_value = match.group(1) if match else ""
        if not url_value:
            raw = json.dumps(item)
            match = _ITEM_RE.search(raw)
            url_value = match.group(1) if match else ""
        if url_value:
            out.append({"url": url_value, "title": title_value})
    return out


async def find_wordpress_urls(
    site: str,
    query: str,
    *,
    timeout: float = 5.0,
    limit: int = 5,
) -> list[tuple[float, str]]:
    """URLs on a WordPress site that match ``query``.

    Returns ``(score, url)`` pairs.  An empty list means either "this is
    not a WordPress site" or "this site does not carry the title" - the
    two are indistinguishable from the outside, and the engine treats them
    the same way.
    """
    domain = url_domain(site)
    if not domain:
        return []
    root = _root(site)
    term = quote(query)

    endpoints = [
        f"{root}wp-json/wp/v2/search?search={term}&per_page=10",
        f"{root}?rest_route=/wp/v2/search&search={term}&per_page=10",
    ]
    outcomes = await asyncio.gather(
        *(_query(url, timeout) for url in endpoints), return_exceptions=True
    )

    query_raw = normalize(query).lower().strip()
    query_tokens = set(re.findall(r"[a-z0-9]+", query_raw))

    found: dict[str, float] = {}
    for outcome in outcomes:
        if isinstance(outcome, BaseException):
            continue
        for item in outcome:
            url = item["url"]
            host = url_domain(url)
            if host and host != domain and not host.endswith("." + domain):
                continue
            path = urlsplit(url).path.strip("/")
            if not path or path == "index.php":
                # The homepage is never the answer to a title search.
                continue
            slug = normalize(
                path.rsplit("/", 1)[-1].rsplit(".", 1)[0].replace("-", " ").replace("_", " ")
            )
            title = normalize(item.get("title") or "")
            score = _score(slug, title, query_raw, query_tokens)
            if score <= 0:
                continue
            if score > found.get(url, 0.0):
                found[url] = score

    ranked = sorted(found.items(), key=lambda kv: -kv[1])
    return [(score, url) for url, score in ranked[:limit]]


def _score(
    slug: str, title: str, query_raw: str, query_tokens: set[str]
) -> float:
    """How well does this entry look like the title the user asked for?"""
    if not query_tokens:
        return 0.0
    haystack = f"{slug} {title}".lower()
    if query_raw and query_raw in haystack:
        score = 2.5
    else:
        tokens = set(re.findall(r"[a-z0-9]+", haystack))
        overlap = len(tokens & query_tokens)
        if overlap == 0:
            return 0.0
        score = 1.0 * overlap / len(query_tokens)
    if title and query_raw and query_raw in title.lower():
        score += 0.8
    return score


__all__ = ["find_wordpress_urls"]
