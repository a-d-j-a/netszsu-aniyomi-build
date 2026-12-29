"""Search-engine fallback.

Some sites have no usable search box at all (or hide it behind an SPA
toggle), and others have a search box that answers with the wrong titles.
Instead of failing we can ask a search engine for the site's own pages,
using the ``site:`` operator, and then treat the engine's result list
exactly like a native one.

Two kinds of provider are supported:

* **plain HTTP** - fast and free, but the big engines answer a datacenter
  IP with a captcha or a 403;
* **browser-driven** - a real browser passes those checks, at the price of
  a navigation.

The HTTP providers are tried first because they cost nothing; the browser
is only used when they all failed.  Several engines are supported because
each one walls off different networks at different times.
"""

from __future__ import annotations

import asyncio
import html
import re
import time
from urllib.parse import parse_qs, quote, unquote, urlsplit

from .http import fetch
from .models import SearchResult
from .rank import score_result
from .util import url_domain

# ---------------------------------------------------------------- plain HTTP

DDG_HTML = "https://html.duckduckgo.com/html/?q={query}"
DDG_LITE = "https://lite.duckduckgo.com/lite/?q={query}"
MOJEEK = "https://www.mojeek.com/search?q={query}"
BING = "https://www.bing.com/search?q={query}&count=20"

_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
}

_ANCHOR_RE = re.compile(
    r'<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>',
    re.I | re.S,
)
_LITE_RE = re.compile(
    r'<a[^>]+class="result-link"[^>]+href="([^"]+)"[^>]*>(.*?)</a>',
    re.I | re.S,
)
_GENERIC_RE = re.compile(
    r'<a[^>]+class="[^"]*result[^"]*"[^>]+href="(https?://[^"]+)"[^>]*>(.*?)</a>',
    re.I | re.S,
)
# Mojeek: <a class="ob" href="...">
_MOJEEK_RE = re.compile(
    r'<a[^>]+class="[^"]*\bob\b[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>',
    re.I | re.S,
)
# Bing: <li class="b_algo"> ... <h2><a href="...">title</a></h2>
_BING_RE = re.compile(
    r'<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>\s*</h2>', re.I | re.S
)
# Startpage: <a class="result-link" href="..."> / <a class="w-gl__result-title"
_STARTPAGE_RE = re.compile(
    r'<a[^>]+class="[^"]*(?:result-link|w-gl__result-title|result-title)[^"]*"'
    r'[^>]+href="([^"]+)"[^>]*>(.*?)</a>',
    re.I | re.S,
)


def _clean_title(value: str) -> str:
    value = re.sub(r"<[^>]+>", "", value)
    return html.unescape(value).strip()


def _unwrap(href: str) -> str:
    """Search engines wrap results in a redirect; dig the real URL out."""
    href = html.unescape(href.strip())
    if href.startswith("//"):
        href = "https:" + href
    if "duckduckgo.com/l/" in href:
        query = urlsplit(href).query
        target = parse_qs(query).get("uddg", [""])[0]
        if target:
            return unquote(target)
    if href.startswith("https%3A%2F%2F"):
        return unquote(href)
    # Bing: /ck/a?...&u=a1<base64 url>
    if "bing.com/ck/a" in href:
        query = urlsplit(href).query
        raw = parse_qs(query).get("u", [""])[0]
        if raw.startswith("a1"):
            import base64

            try:
                padded = raw[2:] + "=" * (-len(raw[2:]) % 4)
                return base64.urlsafe_b64decode(padded).decode("utf-8", "replace")
            except Exception:
                pass
    return href


async def search_site(
    site: str,
    query: str,
    *,
    timeout: float = 6.0,
    session: object | None = None,
    browser_timeout: float = 12.0,
) -> list[SearchResult]:
    """Find pages on ``site`` that match ``query`` via a search engine.

    Only genuinely relevant results are returned.  A site: query on an
    obscure site often returns the site's homepage or unrelated mirrors;
    those are worse than no result at all because they send the pipeline
    down a long, fruitless path.

    ``session`` is an optional :class:`~mediafinder.browser.BrowserSession`.
    When it is given, the browser is used to run the query - which is the
    only way to get past the captchas that the plain-HTTP providers serve
    to datacenter addresses.  That path is a full navigation, so it has its
    own deadline: a slow search engine must not eat the whole budget.

    The whole lookup is bounded.  Every provider *and* every query wording
  is asked in one parallel round - one engine that hangs must not delay the
  others, and a round of requests costs the same as the slowest of them.
    """
    domain = url_domain(site) or site
    deadline = time.monotonic() + timeout + (browser_timeout if session else 0.0)

    # Both wordings are asked at once: "site:domain query" and
    # "query site:domain" are treated differently by different engines, and
    # asking them one after the other doubles the latency for no reason.
    results = await _engine_search(
        (f"site:{domain} {query}", f"{query} site:{domain}"), timeout=timeout
    )
    if not results and session is not None and time.monotonic() < deadline:
        left = deadline - time.monotonic()
        results = await _browser_search(
            session, f"site:{domain} {query}", timeout=max(2.0, min(browser_timeout, left))
        )
    if not results:
        return []

    return _rank(domain, query, results)


def _rank(domain: str, query: str, results: list[dict[str, str]]) -> list[SearchResult]:
    """Score the raw engine results and drop the useless ones."""
    scored: list[SearchResult] = []
    for item in results:
        url = item["url"]
        if not url.startswith("http"):
            continue
        host = url_domain(url)
        if domain and host and host != domain and not host.endswith("." + domain):
            continue
        # A bare homepage is not an answer to a specific query.
        path = urlsplit(url).path.strip("/")
        if not path:
            continue
        sim = score_result(
            query,
            title=item["title"],
            snippet=item.get("snippet", ""),
            url=url,
            position=len(scored),
            site_domain=domain,
        )
        if sim.score <= 0:
            continue
        scored.append(
            SearchResult(
                url=url,
                title=item["title"],
                snippet=item.get("snippet", ""),
                position=len(scored),
                score=sim.score,
                reasons=sim.reasons,
                container="engine",
            )
        )
    scored.sort(key=lambda r: -r.score)
    return scored


async def _engine_search(
    queries: str | tuple[str, ...], *, timeout: float = 6.0
) -> list[dict[str, str]]:
    """Ask the plain-HTTP engines.

    They are asked *in parallel*: one engine that hangs must not delay the
    others, and a round of requests costs the same as the slowest of them.
    """
    if isinstance(queries, str):
        queries = (queries,)
    attempts: list[tuple[str, tuple[re.Pattern[str], ...]]] = []
    for query in queries:
        quoted = quote(query)
        attempts.append((DDG_HTML.format(query=quoted), (_ANCHOR_RE, _LITE_RE, _GENERIC_RE)))
        attempts.append((DDG_LITE.format(query=quoted), (_ANCHOR_RE, _LITE_RE, _GENERIC_RE)))
        attempts.append((MOJEEK.format(query=quoted), (_MOJEEK_RE,)))
        attempts.append((BING.format(query=quoted), (_BING_RE,)))

    async def run(url: str, patterns: tuple[re.Pattern[str], ...]) -> list[dict[str, str]]:
        try:
            response = await fetch(url, headers=_HEADERS, timeout=timeout)
        except Exception:
            return []
        if not response.ok or not response.body:
            return []
        return _parse(response.text(), patterns)

    outcomes = await asyncio.gather(
        *(run(url, patterns) for url, patterns in attempts),
        return_exceptions=True,
    )
    for outcome in outcomes:
        if isinstance(outcome, BaseException):
            continue
        if outcome:
            return outcome
    return []


async def _browser_search(
    session: object, query: str, *, timeout: float = 14.0
) -> list[dict[str, str]]:
    """Run the query in a real browser.

    The plain-HTTP endpoints answer datacenter addresses with a captcha.
    A browser gets the real result page, which is exactly what the
    fallback needs.

    The whole thing is wrapped in a deadline: a search engine that stalls
    must not eat the run's budget.
    """
    from .browser import BrowserSession

    if not isinstance(session, BrowserSession):
        return []
    page = None
    try:
        page = await session.new_page()
        # Startpage serves a tiny challenge page to plain clients but the
        # real results to a browser.
        url = f"https://www.startpage.com/sp/search?query={quote(query)}"
        await page.goto(
            url,
            wait_until="domcontentloaded",
            timeout=int(max(3000, min(25_000, timeout * 1000))),
        )
        try:
            await page.wait_for_selector(
                "a[href*='http']", timeout=min(8000, max(1000, timeout * 1000))
            )
        except Exception:
            pass
        await page.wait_for_timeout(600)
        links = await page.evaluate(
            """() => {
                const out = [];
                for (const a of document.querySelectorAll('a[href^="http"]')) {
                    const href = a.href;
                    if (!href || href.indexOf('startpage.com') !== -1) continue;
                    const text = (a.textContent || '').trim();
                    if (text.length < 3) continue;
                    out.push({url: href, title: text.slice(0, 200)});
                }
                return out;
            }"""
        )
        return [dict(item) for item in links or []]
    except Exception:
        return []
    finally:
        if page is not None:
            try:
                await session.close_page(page)
            except Exception:
                pass


def _parse(
    page: str, patterns: tuple[re.Pattern[str], ...] = (_ANCHOR_RE, _LITE_RE, _GENERIC_RE)
) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for pattern in patterns:
        for match in pattern.finditer(page):
            href = _unwrap(match.group(1))
            if not href.startswith("http") or href in seen:
                continue
            seen.add(href)
            out.append({"url": href, "title": _clean_title(match.group(2))})
        if out:
            break
    return out


__all__ = ["search_site"]
