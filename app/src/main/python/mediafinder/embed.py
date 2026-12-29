"""Fast, browser-free inspection of embed pages.

Many sites do not put the player on their own pages at all: they hand the
stream to a third-party embed host (an iframe pointing at a widget URL).
Those widget pages very often contain the manifest URL in their own HTML or
inline JavaScript.

Opening such a page in a real browser is expensive (a navigation, a
framework boot, a settle) and unreliable (the widget may refuse to mount in
a headless page).  Fetching it over plain HTTP and mining the body is
orders of magnitude cheaper and works in the cases the browser fails.

Everything here is generic: no host, path or parameter is special-cased.
"""

from __future__ import annotations

import asyncio
import re
from urllib.parse import urljoin, urlsplit

from .classify import guess_quality, kind_from_url
from .http import fetch
from .models import HttpContext, MediaCandidate

# The extensions that actually identify a playable stream.
_MEDIA_EXT = r"(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|m4a|mp3|aac|flac|ogg)"

_ABS_RE = re.compile(
    r"https?://[^\s\"'`<>()\[\]]+?\." + _MEDIA_EXT + r"(?:\?[^\s\"'`<>()\[\]]*)?",
    re.I,
)
_PROTO_RE = re.compile(
    r"//[^\s\"'`<>()\[\]]+?\." + _MEDIA_EXT + r"(?:\?[^\s\"'`<>()\[\]]*)?",
    re.I,
)
_REL_RE = re.compile(
    r"[\"'`]([^\"'`\s]{4,400}\." + _MEDIA_EXT + r"(?:\?[^\"'`\s]*)?)[\"'`]",
    re.I,
)

# Query strings that are part of the signature and must survive.
_KEEP_QUERY = True


def _normalize(text: str) -> str:
    """Undo the escaping that inline JSON uses for URLs."""
    return (
        text.replace("\\/", "/")
        .replace("\\u002f", "/")
        .replace("\\u002F", "/")
        .replace("\\u0026", "&")
        .replace("\\u003f", "?")
        .replace("\\u003F", "?")
        .replace("\\u003d", "=")
        .replace("\\u003D", "=")
        .replace("\\u002e", ".")
    )


def mine_media_urls(text: str, base_url: str = "") -> list[str]:
    """Every media-looking URL in a blob of text, absolute and de-duplicated."""
    if not text:
        return []
    norm = _normalize(text)
    out: list[str] = []
    seen: set[str] = set()

    def _push(raw: str) -> None:
        raw = raw.strip().strip("'\"`<>,;")
        if not raw:
            return
        if raw.startswith("//"):
            raw = "https:" + raw
        elif not raw.startswith(("http://", "https://")):
            if not base_url:
                return
            raw = urljoin(base_url, raw)
        if raw in seen:
            return
        seen.add(raw)
        out.append(raw)

    for match in _ABS_RE.finditer(norm):
        _push(match.group(0))
    for match in _PROTO_RE.finditer(norm):
        candidate = match.group(0)
        if candidate.startswith(("http://", "https://")):
            continue
        _push("https:" + candidate)
    for match in _REL_RE.finditer(norm):
        _push(match.group(1))

    return out


async def probe_embed(
    url: str,
    ctx: HttpContext,
    *,
    timeout: float = 6.0,
    max_bytes: int = 3_000_000,
    source: str = "embed-http",
    confidence: float = 0.86,
) -> list[MediaCandidate]:
    """Fetch an embed page and return the media URLs found in its body."""
    headers = ctx.request_headers(
        {"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"}
    )
    # The captured context belongs to the *parent* page: replaying its
    # cookies/headers at the embed host (and ultimately at the CDN the
    # manifest lives on) gets a 403 from hosts that bind streams to
    # their own session.  Try the full context first (some embeds do
    # need their cookies), then a clean UA+Referer context — and let
    # the candidates inherit whichever context actually worked, so
    # verification and playback replay the right one.
    clean_ctx = HttpContext(
        user_agent=ctx.user_agent
        or "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        referer=url,
    )
    attempts = [
        (headers, ctx),
        (
            {
                "User-Agent": clean_ctx.user_agent,
                "Referer": ctx.referer or url,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
            clean_ctx,
        ),
    ]
    for attempt_headers, attempt_ctx in attempts:
        try:
            response = await fetch(
                url, headers=attempt_headers, timeout=timeout, max_bytes=max_bytes
            )
        except Exception:
            continue
        if not response.ok or not response.body:
            continue
        final_url = response.url or url
        urls = mine_media_urls(response.text(), final_url)
        # The manifest is fetched by the *embed document* in a real
        # browser, so its Referer is the embed page — several CDNs
        # 403 the parent watch page as referer.  Keep cookies/headers
        # from whichever attempt worked, but pin the referer to the
        # embed page that actually served the player.
        from dataclasses import replace as _dc_replace

        cand_ctx = _dc_replace(attempt_ctx, referer=final_url)
        out: list[MediaCandidate] = []
        # Opaque proxy URLs (…/proxy?u=<blob>) carry no media
        # extension; mine them explicitly so verification can sniff.
        _text_norm = _normalize(response.text())
        extra_proxy = [
            m.group(0).strip("\"'`<>,;")
            for m in re.finditer(r"https?://[^\s\"'`<>()\[\]]*(?:/proxy[^\s\"'`<>()\[\]]*|\?u=[^\s\"'`<>()\[\]]+)", _text_norm)
        ]
        for found in list(dict.fromkeys(urls + extra_proxy)):
            kind = kind_from_url(found)
            low_found = found.lower()
            is_proxy = "/proxy" in low_found or "proxy?" in low_found or "?u=" in low_found
            if not kind.is_direct_media and not is_proxy:
                continue
            if is_proxy and not kind.is_direct_media:
                # Opaque proxy URLs hide their real type; verification
                # sniff-promotes #EXTM3U heads to M3U8 downstream.
                kind = kind_from_url(found)
            out.append(
                MediaCandidate(
                    url=found,
                    kind=kind,
                    source=source,
                    confidence=confidence,
                    ctx=cand_ctx,
                    quality=guess_quality(found),
                    meta={"embed_page": final_url, "via": "http"},
                )
            )
        if out:
            return out
    return []


async def probe_embeds(
    embeds: list[MediaCandidate],
    *,
    timeout: float = 6.0,
    limit: int = 6,
) -> list[MediaCandidate]:
    """Probe several embed pages at once and return everything found.

    The probes run concurrently: a handful of HTTP GETs in parallel cost a
    fraction of a single browser navigation.
    """
    targets = [e for e in embeds[:limit] if e.url.startswith(("http://", "https://"))]
    if not targets:
        return []

    async def _one(embed: MediaCandidate) -> list[MediaCandidate]:
        try:
            return await probe_embed(embed.url, embed.ctx, timeout=timeout)
        except Exception:
            return []

    results = await asyncio.gather(*(_one(e) for e in targets), return_exceptions=True)
    out: list[MediaCandidate] = []
    for item in results:
        if isinstance(item, BaseException):
            continue
        out.extend(item)
    return out


def same_site(a: str, b: str) -> bool:
    """Do two URLs belong to the same registrable-ish domain?"""
    try:
        host_a = urlsplit(a).netloc.lower().split(":")[0]
        host_b = urlsplit(b).netloc.lower().split(":")[0]
    except Exception:
        return False
    if not host_a or not host_b:
        return False
    return (
        host_a == host_b
        or host_a.endswith("." + host_b)
        or host_b.endswith("." + host_a)
    )


__all__ = ["mine_media_urls", "probe_embed", "probe_embeds", "same_site"]
