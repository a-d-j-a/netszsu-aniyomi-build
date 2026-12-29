"""Sitemap-based discovery.

Some sites have a search box that does not work, or a results page that
lists the wrong things.  Most of them nevertheless publish a sitemap, and
the sitemap contains the *real* URL of every title page.

This is a generic mechanism: the sitemap is a standard, and the URLs in it
are self-describing, so a query can be matched against the URL slug without
knowing anything about the site.

The lookup is cheap (plain HTTP, no browser) and it is used as a second
chance, after the site's own search has failed.
"""

from __future__ import annotations

import asyncio
import re
from urllib.parse import urlsplit, urlunsplit

from .http import fetch
from .util import normalize, url_domain

# <loc>...</loc>
_LOC_RE = re.compile(r"<loc>\s*([^<\s]+)\s*</loc>", re.I)

# A sitemap index lists other sitemaps.
_SITEMAP_RE = re.compile(r"<sitemap[^>]*>", re.I)

# robots.txt: "Sitemap: https://example.com/sitemap.xml"
_ROBOTS_SITEMAP_RE = re.compile(r"^\s*sitemap:\s*(\S+)", re.I | re.M)

# Common sitemap locations, tried in order.
_SITEMAP_PATHS = (
    "/sitemap.xml",
    "/sitemap_index.xml",
    "/sitemap-index.xml",
    "/sitemap/sitemap.xml",
    "/wp-sitemap.xml",
)

# A year alone is not a title.
_YEAR_RE = re.compile(r"^\d{4}$")


def _slug_of(url: str) -> str:
    """The last meaningful path segment of a URL, without its extension."""
    path = urlsplit(url).path
    segments = [s for s in path.split("/") if s]
    if not segments:
        return ""
    last = segments[-1]
    if "." in last:
        last = last.rsplit(".", 1)[0]
    return normalize(last.replace("-", " ").replace("_", " "))


def _tokens(value: str) -> set[str]:
    return {t for t in re.findall(r"[a-z0-9]+", value.lower()) if len(t) > 1}


# A short token that carries a digit is almost always an opaque id and not
# part of the title: "nisekoi-false-love-c9ec", "nisekoi-ova-b520",
# "nisekoi-1080p".  Dropping them lets the real words of the slug be
# compared with the query.
_OPAQUE_RE = re.compile(r"^(?=.*\d)[a-z0-9]{1,8}$")


def _meaningful_tokens(slug: str) -> set[str]:
    """The tokens of a slug without its opaque id suffixes."""
    return {t for t in _tokens(slug) if not _OPAQUE_RE.match(t)}


async def _robots_sitemaps(site: str, timeout: float) -> list[str]:
    """Sitemap URLs advertised in robots.txt."""
    root = urlunsplit((urlsplit(site).scheme, urlsplit(site).netloc, "/", "", ""))
    try:
        response = await fetch(root + "robots.txt", timeout=timeout)
    except Exception:
        return []
    if not response.ok or not response.body:
        return []
    return [
        u.strip()
        for u in _ROBOTS_SITEMAP_RE.findall(response.text())
        if u.strip().lower().startswith(("http://", "https://"))
    ]


def _parse_sitemap(text: str, base: str) -> tuple[list[str], list[str]]:
    """Return (page URLs, nested sitemap URLs) from a sitemap document."""
    locs = _LOC_RE.findall(text)
    nested: list[str] = []
    pages: list[str] = []
    for loc in locs:
        if loc.lower().endswith((".xml", ".xml.gz")):
            nested.append(loc)
        else:
            pages.append(loc)
    # A sitemap index is a document that only lists other sitemaps.
    if not pages and _SITEMAP_RE.search(text):
        nested = locs
    return pages, nested


def _match_score(url: str, query_tokens: set[str], query_raw: str) -> float:
    """How well does this URL's slug match the query?

    The distinction matters: "nisekoi" must beat "nisekoi-false-love" and
    both must beat "nisekoimonogatari" (where the query only appears in
    the middle of a word).  The scores are deliberately far apart so the
    ordering survives the small differences between real sitemaps.
    """
    slug = _slug_of(url)
    if not slug:
        return 0.0
    slug_tokens = _tokens(slug)
    if not slug_tokens:
        return 0.0
    query_raw = (query_raw or "").strip()
    if not query_raw:
        return 0.0
    q_words = query_raw.split()

    # 1. The slug says exactly what was asked for.
    if slug == query_raw:
        return 4.0
    meaningful = _meaningful_tokens(slug)
    if query_tokens and meaningful and meaningful == query_tokens:
        # The same title plus a subtitle and an opaque id.
        return 3.6

    # 2. The slug starts with the query at a word boundary.
    words = slug.split()
    if q_words and words[:len(q_words)] == q_words:
        return 3.0

    # 3. The query appears inside the slug, but not at a word boundary
    #    ("nisekoimonogatari" contains "nisekoi" but is a different word).
    if query_raw in slug:
        return 2.5

    # 4. Token overlap.
    overlap = query_tokens & slug_tokens
    if not overlap:
        return 0.0
    score = 2.0 * len(overlap) / len(query_tokens)
    # Every token in the slug must come from the query, otherwise the URL
    # is about something else that merely shares a word.
    if slug_tokens <= query_tokens:
        score += 0.8
    return score


async def find_sitemap_urls(
    site: str,
    query: str,
    *,
    timeout: float = 6.0,
    limit: int = 8,
    max_documents: int = 10,
) -> list[tuple[float, str]]:
    """URLs on ``site`` whose slug matches ``query``, best first.

    Returns a list of ``(score, url)`` pairs.  An empty list means the site
    has no usable sitemap or nothing in it matches.

    The documents are fetched concurrently: a site without a sitemap answers
    the five standard paths with 404, and doing that one after the other
    costs five timeouts instead of one.
    """
    domain = url_domain(site)
    if not domain:
        return []

    root = urlunsplit((urlsplit(site).scheme, domain, "/", "", ""))
    standard = [root + path for path in _SITEMAP_PATHS]

    query_raw = normalize(query).lower().strip()
    query_tokens = _tokens(query_raw)

    seen_documents: set[str] = set()
    found: dict[str, float] = {}

    async def load(url: str) -> tuple[str, str] | None:
        try:
            response = await fetch(url, timeout=timeout)
        except Exception:
            return None
        if not response.ok or not response.body:
            return None
        return url, response.text()

    def absorb(text: str) -> list[str]:
        """Score the pages in a document and return its nested sitemaps."""
        pages, nested = _parse_sitemap(text, "")
        for page in pages:
            score = _match_score(page, query_tokens, query_raw)
            if score <= 0:
                continue
            if score > found.get(page, 0.0):
                found[page] = score
        return nested

    # --- level 0: robots.txt and the standard locations -------------- #
    robots_task = asyncio.ensure_future(_robots_sitemaps(site, timeout))
    standard_results = await asyncio.gather(
        *(load(url) for url in standard), return_exceptions=True
    )
    robots = await robots_task

    # A document advertised in robots.txt is more likely to be the real
    # one, so it comes first.  The standard locations were just fetched
    # above: reuse those bodies instead of downloading every document a
    # second time - on a slow site that duplicate round cost a full
    # timeout per document for zero new information.
    fetched: dict[str, str] = {}
    for url, result in zip(standard, standard_results):
        if not isinstance(result, BaseException) and result is not None:
            fetched[url] = result[1]
    level_zero = list(dict.fromkeys(list(robots) + standard))[:max_documents]
    missing = [u for u in level_zero if u not in fetched]
    if missing:
        extra_results = await asyncio.gather(
            *(load(url) for url in missing), return_exceptions=True
        )
        for url, result in zip(missing, extra_results):
            if not isinstance(result, BaseException) and result is not None:
                fetched[url] = result[1]

    level_one: list[str] = []
    for url in level_zero:
        text = fetched.get(url)
        if text is None:
            continue
        for child in absorb(text):
            if child not in level_one:
                level_one.append(child)

    # --- level 1: the sitemaps the indexes point at ------------------- #
    # Skipped when a level-0 document already named matching pages: the
    # nested fetch would only re-confirm what is in hand.
    if level_one and not found:
        nested_results = await asyncio.gather(
            *(load(url) for url in level_one[:max_documents]), return_exceptions=True
        )
        for result in nested_results:
            if isinstance(result, BaseException) or result is None:
                continue
            absorb(result[1])

    ranked = sorted(found.items(), key=lambda kv: -kv[1])
    return [(score, url) for url, score in ranked[:limit]]


__all__ = ["find_sitemap_urls"]
