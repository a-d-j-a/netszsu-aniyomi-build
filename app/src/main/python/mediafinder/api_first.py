"""API-first resolution: find a site's own API instead of driving its UI.

The stream-first engine searches each site through its web UI.  Many
sites also expose a plain-HTTPS API that answers "search this title"
and "give me the stream/embed link for episode N" directly.  This
module tries those APIs first — host-matched, so sites without a
known API pay nothing — and only falls back to the browser when no
API answers.

Adapters are small, declarative flows (search -> ids -> stream link).
When the API hands back an *embed* URL whose manifest is created by
player JavaScript (flixcloud, megaplay, gotakuplay), the adapter
loads that embed through the normal browser direct attempt so the
recorder can capture the real manifest; if that fails, the embed URL
itself is kept as a playable iframe candidate.  When the API hands
back a direct file/manifest (AniLight MP4s), no browser is needed.

Everything here is host-pattern matched.  Unknown hosts fall through
to the grammar Tier-1 / generic HTTP / browser pipeline unchanged.
"""

from __future__ import annotations

import asyncio
import io
import json
import re
import time
import urllib.parse
import zipfile
import zlib
from typing import Any

from .http import fetch as http_fetch
from .models import HttpContext, MediaCandidate, MediaKind, SearchResult
from .rank import score_result
from .util import slugify, url_domain

MIN_SCORE = 1.0
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
)


# --------------------------------------------------------------------------- #
# Shared helpers
# --------------------------------------------------------------------------- #

def split_episode(query: str) -> tuple[str, int]:
    """Split a trailing episode marker off a query.

    ``"Naruto Episode 5"`` -> ``("Naruto", 5)``; ``"Naruto"`` -> ``("Naruto", 1)``.
    """
    q = (query or "").strip()
    m = re.search(r"(?i)\bepisode\s*(\d{1,4})\s*$", q)
    if not m:
        m = re.search(r"(?i)\bep\.?\s*(\d{1,4})\s*$", q)
    if m:
        title = q[: m.start()].rstrip(" -–—").strip()
        return (title or q), int(m.group(1))
    return q, 1


def want_dub(pipe: Any) -> bool:
    lang = (getattr(pipe.options, "audio_lang", "") or "sub").lower()
    return lang in ("dub", "en", "english")


def _headers(ref: str | None = None, extra: dict[str, str] | None = None) -> dict[str, str]:
    h = {"User-Agent": UA, "Accept": "application/json,text/html;q=0.8,*/*;q=0.5"}
    if ref:
        h["Referer"] = ref
    if extra:
        h.update(extra)
    return h


async def _get(url: str, ref: str | None = None, timeout: float = 9.0,
               max_bytes: int = 2_500_000, extra: dict[str, str] | None = None):
    return await http_fetch(url, headers=_headers(ref, extra), timeout=timeout, max_bytes=max_bytes)


async def _post_json(url: str, payload: Any, ref: str | None = None, timeout: float = 9.0,
                     max_bytes: int = 2_500_000, extra: dict[str, str] | None = None):
    h = _headers(ref, {"Content-Type": "application/json"})
    if extra:
        h.update(extra)
    return await http_fetch(
        url, headers=h, method="POST", timeout=timeout, max_bytes=max_bytes,
        data=json.dumps(payload).encode(),
    )


async def _get_json(url: str, ref: str | None = None, timeout: float = 9.0,
                    max_bytes: int = 2_500_000, extra: dict[str, str] | None = None) -> Any:
    try:
        resp = await _get(url, ref=ref, timeout=timeout, max_bytes=max_bytes, extra=extra)
    except Exception:
        return None
    if not resp.ok or not resp.body:
        return None
    try:
        return json.loads(resp.text())
    except Exception:
        return None


def _pick(query: str, items: list[tuple[str, str, int]], host: str):
    """Best (url, title, score) from (url, title, position) triples, or None."""
    best = None
    for url, title, pos in items:
        if not url:
            continue
        scored = score_result(query, title=title, snippet="", url=url, position=pos, site_domain=host)
        if best is None or scored.score > best[2]:
            best = (url, title, scored.score)
    return best if best and best[2] >= MIN_SCORE else None


def _add_subs(result: Any, tracks: list[dict[str, Any]]) -> None:
    seen = {t.get("url") for t in result.subtitles}
    for t in tracks:
        if t.get("url") and t["url"] not in seen:
            result.subtitles.append(t)
            seen.add(t["url"])


def _add_candidate(result: Any, cand: MediaCandidate) -> None:
    if all(c.url != cand.url for c in result.candidates):
        result.candidates.append(cand)


async def _intercept_media(pipe: Any, result: Any, session: Any, recorder: Any,
                           page: Any, url: str) -> bool:
    """Lean iframe intercept: load the page (watch page hosting the
    player iframe, or the embed itself), then watch the recorder for
    the manifest/segment requests the player makes.  Returns True when
    at least one direct-media URL was captured.  This replaces the
    full engage ladder on the API fast path — the API already told us
    this is the right page, so there is nothing to hunt for."""
    from .classify import kind_from_url

    try:
        mark = recorder.media_mark()
    except Exception:
        mark = None
    try:
        await session.goto(page, url, timeout_ms=25_000, retries=1)
    except Exception:
        return False
    try:
        await session.dismiss_overlays(page)
    except Exception:
        pass

    found: list[str] = []

    def scan() -> None:
        try:
            pool = recorder.media_responses_since(mark) if mark else recorder.media_responses()
        except Exception:
            pool = []
        urls = [r.url or "" for r in pool]
        try:
            reqs = recorder.requests_since(mark[0]) if mark else recorder.requests()
        except Exception:
            reqs = []
        urls += [r.url or "" for r in reqs]
        for u in urls:
            if u in found:
                continue
            try:
                if kind_from_url(u).is_direct_media:
                    found.append(u)
            except Exception:
                continue

    for _ in range(10):  # ~5s for players that autoplay/mount fast
        await asyncio.sleep(0.5)
        scan()
        if found:
            break
    if not found:
        try:
            await session.press_play(page)
        except Exception:
            pass
        for _ in range(12):  # ~6s after play
            await asyncio.sleep(0.5)
            scan()
            if found:
                break
    if not found:
        return False
    for u in found[:8]:
        _add_candidate(result, MediaCandidate(
            url=u, kind=kind_from_url(u), source="api-first-intercept",
            confidence=0.9, ctx=HttpContext(user_agent=UA, referer=url),
            meta={"via": "api-first-intercept"},
        ))
    pipe._log(f"api-first intercept -> {len(found)} media url(s) from {url[:70]}")
    return True


async def _embed_finish(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                        extractor: Any, page: Any, run_mark: Any, embed_url: str,
                        watch_url: str, title: str, score: float, search_url: str,
                        watch_first: bool = True, lean: bool = True) -> bool:
    """Resolve an embed URL.  Player embeds often refuse to mount as a
    top-level page (they check their parent origin), so try the watch
    page first — the embed mounts inside it and the recorder captures
    the manifest — then the embed URL itself; iframe candidate last."""
    # Pure-HTTP embed extractors first (Aniyomi-style): if the embed
    # host is a known one, its direct URL needs no browser at all.
    try:
        from . import embeds as _embeds

        got = await _embeds.try_extract(embed_url)
    except Exception:
        got = None
    if got:
        urls, subs = got
        from .classify import kind_from_url

        added = 0
        for u in urls:
            if u and u.startswith(("http://", "https://")):
                _add_candidate(result, MediaCandidate(
                    url=u, kind=kind_from_url(u), source="embed-extractor",
                    confidence=0.9, ctx=HttpContext(user_agent=UA, referer=watch_url),
                    meta={"via": "embed-extractor"},
                ))
                added += 1
        if subs:
            _add_subs(result, subs)
        if added:
            result.chosen = SearchResult(url=watch_url, title=title, score=score, position=0)
            result.page_url = watch_url
            result.search_url = search_url
            pipe._log(f"api-first embed extractor -> {added} direct url(s) from {embed_url[:70]}")
            return True
    # VM browser next (copied api-catcher VM): load the embed, let its
    # JS mint tokens / call source APIs, harvest captured media URLs.
    # Seconds instead of a Chromium boot; fails open instantly when
    # its capture proxy is unavailable.
    try:
        from . import vmengine as _vm

        _vm_out = await _vm.vm_resolve(embed_url)
        vm_hits = _vm_out.get("candidates") or []
        vm_subs = _vm_out.get("subtitles") or []
    except Exception:
        vm_hits, vm_subs = [], []
    if vm_hits:
        from .classify import kind_from_url as _kfu_vm

        added = 0
        for hit in vm_hits:
            u = hit.get("url") or ""
            if u:
                _add_candidate(result, MediaCandidate(
                    url=u, kind=_kfu_vm(u), source="vm-browser",
                    confidence=0.9, ctx=HttpContext(user_agent=UA, referer=watch_url),
                    meta={"via": hit.get("via") or "vm-browser"},
                ))
                added += 1
        if added:
            _add_subs(result, vm_subs)
            result.chosen = SearchResult(url=watch_url, title=title, score=score, position=0)
            result.page_url = watch_url
            result.search_url = search_url
            pipe._log(f"api-first vm browser -> {added} direct url(s) from {embed_url[:70]}")
            return True
    direct = False
    if session is not None and recorder is not None and extractor is not None:
        mark = run_mark if run_mark is not None else recorder.network_mark()
        targets = [watch_url, embed_url] if watch_first else [embed_url]
        for target in dict.fromkeys(targets):
            if lean:
                try:
                    if await _intercept_media(pipe, result, session, recorder, page, target):
                        direct = True
                        break
                except Exception:
                    pass
            try:
                if await pipe._attempt_direct_url(
                    session, recorder, extractor, page, result, resolver, target, mark,
                ):
                    direct = True
                    break
            except Exception:
                continue
    if not direct:
        _add_candidate(result, MediaCandidate(
            url=embed_url, kind=MediaKind.IFRAME, source="api-first",
            confidence=0.72, quality=None,
            ctx=HttpContext(user_agent=UA, referer=watch_url),
            meta={"via": "api-first", "embed": True},
        ))
    result.chosen = SearchResult(url=watch_url, title=title, score=score, position=0)
    result.page_url = watch_url
    result.search_url = search_url
    pipe._log(f"api-first -> embed {embed_url[:90]} (direct={direct})")
    return True


def _skip_segments(chapters: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for ch in chapters or []:
        if not isinstance(ch, dict):
            continue
        title = str(ch.get("title") or ch.get("name") or "").lower()
        kind = str(ch.get("type") or ch.get("kind") or "").lower()
        if "intro" in title or "intro" in kind:
            name = "intro"
        elif "outro" in title or "ending" in title or "outro" in kind or "ending" in kind:
            name = "outro"
        else:
            continue
        try:
            start = float(ch.get("start"))
            end = float(ch.get("end"))
        except Exception:
            continue
        if 0 <= start < end:
            out.append({"name": name, "start": start, "end": end})
    return out


def _origin(pipe: Any) -> tuple[str, str]:
    site = pipe.options.site or ""
    site = site if "://" in site else "https://" + site
    host = url_domain(site)
    return (f"https://{host}" if host else site.rstrip("/")), host


# --------------------------------------------------------------------------- #
# AniLight — direct MP4 + captions, fully over HTTPS
# --------------------------------------------------------------------------- #

_ANILIGHT_CACHE: dict[str, Any] = {"token": "", "expires": 0.0}


async def _anilight_token(api: str) -> str:
    now = time.time() * 1000
    if _ANILIGHT_CACHE["token"] and _ANILIGHT_CACHE["expires"] > now + 300_000:
        return _ANILIGHT_CACHE["token"]
    resp = await _post_json(f"{api}/sources/verify", {"token": "direct"}, ref="https://anilight.live/")
    if not resp.ok or not resp.body:
        return ""
    try:
        data = json.loads(resp.text())
    except Exception:
        return ""
    tok = data.get("sessionToken") or ""
    if tok:
        _ANILIGHT_CACHE["token"] = tok
        _ANILIGHT_CACHE["expires"] = float(data.get("expiresAt") or (now + 86_400_000))
    return tok


async def ad_anilight(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                      extractor: Any, page: Any, run_mark: Any) -> bool:
    origin, host = _origin(pipe)
    api = "https://api.anilight.live/api"
    title_q, ep = split_episode(pipe.options.query or "")
    payload = await _get_json(f"{api}/search?q={urllib.parse.quote_plus(title_q)}&hideAdult=false", ref=origin + "/")
    items = payload if isinstance(payload, list) else []
    cands = []
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            continue
        t = it.get("title") or {}
        name = t.get("english") or t.get("romaji") or it.get("slug") or ""
        cands.append((it.get("slug") or "", name, i))
    # _pick needs a URL; use the slug as the url dimension for scoring.
    scored = []
    for slug, name, i in cands:
        s = score_result(title_q, title=name, snippet="", url=slug, position=i, site_domain=host)
        scored.append((s.score, slug, name))
    if not scored:
        return False
    scored.sort(reverse=True)
    if scored[0][0] < MIN_SCORE:
        return False
    _, slug, name = scored[0]
    if not slug:
        return False
    watch_url = f"{origin}/anime/{slug}"
    langs = ["dub", "sub"] if want_dub(pipe) else ["sub", "dub"]
    data = None
    for attempt in range(3):
        tok = await _anilight_token(api)
        if not tok:
            return False
        for lang in langs:
            data = await _get_json(
                f"{api}/sources?slug={urllib.parse.quote(slug)}&episode={ep}&language={lang}",
                ref=watch_url, extra={"x-source-session": tok},
            )
            if data and data.get("sources"):
                break
        if data and data.get("sources"):
            break
        _ANILIGHT_CACHE["token"] = ""  # stale token: re-verify once
    if not data or not data.get("sources"):
        return False
    proxies = [p for p in (data.get("streamProxies") or []) if isinstance(p, str)]
    if not proxies:
        proxies = ["https://media.satella.buzz"]
    added = 0
    for src in data["sources"]:
        if not isinstance(src, dict):
            continue
        token = src.get("url")
        if isinstance(token, list):
            token = token[0] if token else ""
        if not isinstance(token, str) or not token:
            continue
        if token.startswith(("http://", "https://")):
            url = token
        else:
            url = f"{proxies[0].rstrip('/')}/e/{token}"
        _add_candidate(result, MediaCandidate(
            url=url, kind=MediaKind.MP4, source="api-first", confidence=0.92,
            quality=src.get("quality") or None, size=src.get("size"),
            ctx=HttpContext(user_agent=UA, referer=watch_url),
            meta={"via": "api-first", "slug": slug, "episode": ep,
                  "skip": _skip_segments(data.get("chapters"))},
        ))
        added += 1
    if not added:
        return False
    subs = []
    for tr in data.get("tracks") or []:
        if not isinstance(tr, dict):
            continue
        turl = tr.get("url") or tr.get("file") or ""
        if not turl:
            continue
        if not turl.startswith(("http://", "https://")):
            turl = f"{api}/proxy/captions?token={urllib.parse.quote(turl, safe='')}"
        subs.append({"url": turl, "lang": tr.get("lang") or tr.get("id") or "",
                     "label": tr.get("label") or tr.get("lang") or "Subtitles"})
    _add_subs(result, subs)
    result.chosen = SearchResult(url=watch_url, title=name, score=scored[0][0], position=0)
    result.page_url = watch_url
    result.search_url = f"{api}/search"
    pipe._log(f"api-first anilight -> {added} mp4 candidate(s), {len(subs)} subtitle(s)")
    return True


# --------------------------------------------------------------------------- #
# ReAnime — /api/flix servers -> flixcloud embed
# --------------------------------------------------------------------------- #

async def ad_reanime(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                     extractor: Any, page: Any, run_mark: Any) -> bool:
    origin, host = _origin(pipe)
    title_q, ep = split_episode(pipe.options.query or "")
    payload = await _get_json(f"{origin}/api/v1/search?q={urllib.parse.quote_plus(title_q)}", ref=origin + "/")
    results = (payload or {}).get("results") or []
    cands = []
    by_slug: dict[str, Any] = {}
    for i, it in enumerate(results):
        if not isinstance(it, dict):
            continue
        t = it.get("title") or {}
        name = t.get("english") or t.get("romaji") or ""
        slug = it.get("anime_id") or ""
        cands.append((slug, name, i))
        by_slug[slug] = it
    pick = _pick(title_q, cands, host)
    if not pick:
        return False
    slug, name, score = pick
    item = by_slug.get(slug) or {}
    anilist_id = item.get("anilist_id")
    if not anilist_id:
        return False
    flix = await _get_json(f"{origin}/api/flix/{anilist_id}/{ep}", ref=f"{origin}/watch/{slug}")
    servers = (flix or {}).get("servers") or []
    if not servers:
        return False
    pref = "dub" if want_dub(pipe) else "sub"
    servers.sort(key=lambda s: 0 if (s.get("dataType") == pref) else 1)
    embed_url = servers[0].get("dataLink") or ""
    if not embed_url.startswith("http"):
        return False
    watch_url = f"{origin}/watch/{slug}?ep={ep}"
    try:
        eresp = await _get(embed_url, ref=origin + "/", timeout=10.0, max_bytes=1_500_000)
        if eresp.ok and eresp.body:
            subs = []
            for sm in re.finditer(r'url\s*:\s*"(https?://[^"]+\.(?:ass|srt|vtt))"', eresp.text()):
                subs.append({"url": sm.group(1), "lang": "en",
                             "label": sm.group(1).rsplit("/", 1)[-1]})
            _add_subs(result, subs[:12])
    except Exception:
        pass
    return await _embed_finish(pipe, result, resolver, session, recorder, extractor, page,
                               run_mark, embed_url, watch_url, name, score,
                               f"{origin}/api/v1/search")


# --------------------------------------------------------------------------- #
# AnimeX — AniList id -> SSR watch page player_url (flixcloud embed)
# --------------------------------------------------------------------------- #

async def ad_animex(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                    extractor: Any, page: Any, run_mark: Any) -> bool:
    from . import anilist as anilist_mod

    origin, host = _origin(pipe)
    title_q, ep = split_episode(pipe.options.query or "")
    try:
        hits = await asyncio.to_thread(anilist_mod.search, title_q, limit=8)
    except Exception:
        return False
    best = None
    for i, it in enumerate(hits or []):
        name = it.get("english") or it.get("romaji") or it.get("title") or ""
        s = score_result(title_q, title=name or (it.get("title") or ""), snippet="",
                         url=str(it.get("id") or ""), position=i, site_domain=host)
        if best is None or s.score > best[0]:
            best = (s.score, it)
    if not best or best[0] < MIN_SCORE or not best[1].get("id"):
        return False
    score, item = best
    name = item.get("english") or item.get("romaji") or item.get("title") or title_q
    slug = slugify(name) or slugify(title_q)
    watch_url = f"{origin}/watch/{slug}-{item['id']}-episode-{ep}"
    try:
        wresp = await _get(watch_url, ref=origin + "/", timeout=10.0, max_bytes=2_500_000)
    except Exception:
        return False
    if not wresp.ok or not wresp.body:
        return False
    m = re.search(r'player_url:"(https?://[^"]+)"', wresp.text())
    if not m:
        return False
    embed_url = m.group(1)
    # Subtitle files ride along in the embed page's SSR payload.
    try:
        eresp = await _get(embed_url, ref=origin + "/", timeout=10.0, max_bytes=1_500_000)
        if eresp.ok and eresp.body:
            subs = []
            for sm in re.finditer(r'url\s*:\s*"(https?://[^"]+\.(?:ass|srt|vtt))"', eresp.text()):
                subs.append({"url": sm.group(1), "lang": "en",
                             "label": sm.group(1).rsplit("/", 1)[-1]})
            _add_subs(result, subs[:12])
    except Exception:
        pass
    return await _embed_finish(pipe, result, resolver, session, recorder, extractor, page,
                               run_mark, embed_url, watch_url, name, score,
                               f"{origin}/watch/{slug}-{item['id']}-episode-{ep}",
                               lean=False)


# --------------------------------------------------------------------------- #
# Gotaku — sealed API (AES-GCM + deflate), key parsed from the live bundle
# --------------------------------------------------------------------------- #

_GOTAKU_CACHE: dict[str, Any] = {}


async def _gotaku_seal(origin: str) -> tuple[bytes, int] | None:
    if origin in _GOTAKU_CACHE:
        return _GOTAKU_CACHE[origin]
    params = None
    try:
        home = await _get(origin + "/", timeout=10.0, max_bytes=800_000)
        js_url = None
        if home.ok and home.body:
            text = home.text()
            m = re.search(r'(?:src|href)="((?:/build/|build/)[^"]+\.js)"', text)
            if m:
                js_url = urllib.parse.urljoin(origin + "/", m.group(1))
        if js_url:
            js = await _get(js_url, ref=origin + "/", timeout=15.0, max_bytes=3_000_000)
            if js.ok and js.body:
                body = js.text()
                im = re.search(r'ie=\[(\d+),\[([0-9,]+)\],\[([0-9,]+)\]\]', body)
                om = re.search(r'oe=`([^`]+)`', body)
                if im:
                    ae = int(im.group(1))
                    ie1 = [int(x) for x in im.group(2).split(",") if x.strip() != ""]
                    ie2 = [int(x) for x in im.group(3).split(",") if x.strip() != ""]
                    info = om.group(1) if om else "api-seal|v1"
                    km = bytes((v ^ (ie1[i] if i < len(ie1) else 0)) & 0xFF for i, v in enumerate(ie2))
                    params = (km, ae, info)
    except Exception:
        params = None
    if params is None:
        # Bundle constants as of the audited build (fallback only).
        ie1 = [77, 121, 234, 117, 189, 126, 196, 0, 13, 143, 203, 205, 207, 163, 27, 123,
               170, 32, 136, 200, 145, 71, 137, 109, 225, 218, 17, 162, 145, 99, 32, 131]
        ie2 = [184, 117, 207, 184, 121, 133, 83, 76, 157, 37, 5, 187, 75, 155, 149, 33,
               206, 114, 153, 223, 22, 60, 34, 231, 213, 247, 238, 173, 167, 243, 9, 132]
        km = bytes((v ^ ie1[i]) & 0xFF for i, v in enumerate(ie2))
        params = (km, 11, "api-seal|v1")
    _GOTAKU_CACHE[origin] = params
    return params


def _unseal(body: bytes, km: bytes, ae: int, info: str) -> Any:
    from Crypto.Cipher import AES
    from Crypto.Hash import SHA256
    from Crypto.Protocol.KDF import HKDF

    if not body or body[0] != ae:
        raise ValueError("seal/version mismatch")
    key = HKDF(km, 32, salt=None, hashmod=SHA256, context=info.encode())
    cipher = AES.new(key, AES.MODE_GCM, nonce=body[1:13])
    plain = cipher.decrypt_and_verify(body[13:-16], body[-16:])
    return json.loads(zlib.decompress(plain))


async def _gotaku_get(pipe: Any, url: str, seal: tuple[bytes, int, str]) -> Any:
    km, ae, info = seal
    sep = "&" if "?" in url else "?"
    resp = await _get(f"{url}{sep}k={ae}", ref=pipe.options.site or "", timeout=12.0, max_bytes=3_000_000)
    if not resp.ok or not resp.body:
        return None
    if "octet-stream" in (resp.content_type or "") or (resp.body[:1] == bytes([ae])):
        try:
            return _unseal(resp.body, km, ae, info)
        except Exception:
            return None
    try:
        return json.loads(resp.text())
    except Exception:
        return None


async def ad_gotaku(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                    extractor: Any, page: Any, run_mark: Any) -> bool:
    origin, host = _origin(pipe)
    title_q, ep = split_episode(pipe.options.query or "")
    payload = await _get_json(f"{origin}/api/v1/titles?q={urllib.parse.quote_plus(title_q)}&limit=8", ref=origin + "/")
    items = (payload or {}).get("data") or []
    cands = []
    by_id: dict[str, Any] = {}
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            continue
        name = it.get("name") or it.get("name_romaji") or ""
        tid = str(it.get("id") or "")
        cands.append((tid, name, i))
        by_id[tid] = it
    pick = _pick(title_q, cands, host)
    if not pick:
        return False
    tid, name, score = pick
    item = by_id.get(tid) or {}
    watch_url = urllib.parse.urljoin(origin + "/", item.get("watch_url") or item.get("url") or f"/title/{tid}")
    seal = await _gotaku_seal(origin)
    if not seal:
        return False
    eps_payload = await _gotaku_get(pipe, f"{origin}/api/v1/titles/{tid}/episodes", seal)
    eps = (eps_payload or {}).get("data") or []
    ep_id = ""
    for e in eps:
        if isinstance(e, dict) and int(e.get("number") or 0) == ep:
            ep_id = str(e.get("id") or "")
            break
    if not ep_id and eps and isinstance(eps[0], dict):
        ep_id = str(eps[0].get("id") or "")
    if not ep_id:
        return False
    types = ["dub", "sub", "hard_sub"] if want_dub(pipe) else ["sub", "hard_sub", "dub"]
    embed_url = ""
    for typ in types:
        emb = await _gotaku_get(pipe, f"{origin}/api/v1/episodes/{ep_id}/embed?type={typ}", seal)
        url = ((emb or {}).get("data") or {}).get("url") or ""
        if url.startswith("http"):
            embed_url = url
            break
    if not embed_url:
        return False
    return await _embed_finish(pipe, result, resolver, session, recorder, extractor, page,
                               run_mark, embed_url, watch_url, name, score,
                               f"{origin}/api/v1/titles", watch_first=False, lean=False)


# --------------------------------------------------------------------------- #
# Anv — catalog RPC -> anikototv.bz episode URL -> AniKoto ajax chain
# --------------------------------------------------------------------------- #

async def _anikoto_resolve(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                           extractor: Any, page: Any, run_mark: Any, origin: str,
                           series_url: str, ep_url: str, ep: int, xh: dict[str, str]) -> bool:
    async def get_json(u: str) -> Any:
        return await _get_json(u, ref=ep_url, timeout=9.0, extra={"X-Requested-With": "XMLHttpRequest"})

    anime_id = ""
    try:
        wresp = await _get(series_url, ref=origin + "/", timeout=9.0, max_bytes=2_500_000)
        ids = list(dict.fromkeys(re.findall(r'data-id="(\d+)"', wresp.text()))) if wresp.ok else []
    except Exception:
        ids = []
    for cand_id in ids[:3]:
        ep_payload = await get_json(f"{origin}/ajax/episode/list/{cand_id}")
        ep_html = (ep_payload or {}).get("result") or ""
        if ep_html and "data-ids=" in ep_html:
            anime_id = cand_id
            break
    if not anime_id:
        return False
    ep_payload = await get_json(f"{origin}/ajax/episode/list/{anime_id}")
    ep_html = (ep_payload or {}).get("result") or ""
    ep_ids = re.findall(r'data-ids="([^"]+)"', ep_html)
    if not ep_ids:
        return False
    pick_ids = ep_ids[ep - 1] if 1 <= ep <= len(ep_ids) else ep_ids[0]
    srv_payload = await get_json(f"{origin}/ajax/server/list?servers=" + urllib.parse.quote(pick_ids, safe=""))
    srv_html = (srv_payload or {}).get("result") or ""
    if not srv_html:
        return False
    groups: dict[str, list[str]] = {}
    parts = re.split(r'data-type="(sub|dub)"', srv_html)
    for i in range(1, len(parts) - 1, 2):
        groups.setdefault(parts[i], []).extend(re.findall(r'data-link-id="([^"]+)"', parts[i + 1]))
    ordered = ((groups.get("dub") or []) + (groups.get("sub") or [])) if want_dub(pipe) \
        else ((groups.get("sub") or []) + (groups.get("dub") or []))
    if not ordered:
        ordered = re.findall(r'data-link-id="([^"]+)"', srv_html)
    if not ordered:
        return False
    get_payload = await get_json(f"{origin}/ajax/server?get=" + urllib.parse.quote(ordered[0], safe=""))
    embed_url = ((get_payload or {}).get("result") or {}).get("url") or ""
    if not embed_url.startswith("http"):
        return False
    # Megaplay embeds only mount inside their watch page.
    direct = False
    if session is not None and recorder is not None:
        try:
            direct = await pipe._attempt_direct_url(
                session, recorder, extractor, page, result, resolver, ep_url,
                run_mark if run_mark is not None else recorder.network_mark(),
            )
        except Exception:
            direct = False
    if not direct:
        _add_candidate(result, MediaCandidate(
            url=embed_url, kind=MediaKind.IFRAME, source="api-first", confidence=0.7,
            ctx=HttpContext(user_agent=UA, referer=ep_url), meta={"via": "api-first", "embed": True},
        ))
    result.chosen = SearchResult(url=ep_url, title=pipe.options.query or "", score=1.5, position=0)
    result.page_url = ep_url
    pipe._log(f"api-first anikoto-family -> embed {embed_url[:80]} (direct={direct})")
    return True


async def ad_anv(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                 extractor: Any, page: Any, run_mark: Any) -> bool:
    origin, host = _origin(pipe)
    title_q, ep = split_episode(pipe.options.query or "")
    payload = await _post_json(f"{origin}/api/catalog",
                               {"operation": "SearchAnime", "variables": {"search": title_q}},
                               ref=origin + "/", timeout=12.0, max_bytes=3_000_000)
    if not payload.ok or not payload.body:
        return False
    try:
        data = json.loads(payload.text())
    except Exception:
        return False
    media = (((data.get("data") or {}).get("Page") or {}).get("media")) or []
    cands = []
    for i, it in enumerate(media):
        if not isinstance(it, dict):
            continue
        t = it.get("title") or {}
        name = t.get("english") or t.get("romaji") or ""
        cands.append((it.get("slug") or "", name, i))
    pick = _pick(title_q, cands, host)
    if not pick:
        return False
    slug, name, score = pick
    detail = await _post_json(f"{origin}/api/catalog",
                              {"operation": "AnimeDetail", "variables": {"slug": slug}},
                              ref=origin + "/", timeout=12.0, max_bytes=3_000_000)
    if not detail.ok or not detail.body:
        return False
    try:
        ddata = json.loads(detail.text())
    except Exception:
        return False
    eps_list = (((ddata.get("data") or {}).get("Media") or {}).get("streamingEpisodes")) or []
    ep_url = ""
    if eps_list:
        entry = eps_list[ep - 1] if 1 <= ep <= len(eps_list) else eps_list[0]
        ep_url = entry.get("url") or ""
    if not ep_url.startswith("http"):
        return False
    parts = urllib.parse.urlsplit(ep_url)
    b_origin = f"{parts.scheme}://{parts.netloc}"
    series_url = re.sub(r"/ep-\d+/?$", "", parts.path)
    xh = {"User-Agent": UA}
    ok = await _anikoto_resolve(pipe, result, resolver, session, recorder, extractor, page,
                                run_mark, b_origin, urllib.parse.urljoin(b_origin, series_url),
                                ep_url, ep, xh)
    if ok and result.chosen is not None:
        result.chosen.title = name
        result.chosen.score = score
    return ok


# --------------------------------------------------------------------------- #
# dacify — tmdb.php search API -> watch -> HTTP shortcut
# --------------------------------------------------------------------------- #

_YIFY_LANGS: dict[str, dict[str, str]] = {
    "english": {"code": "en", "label": "English"},
    "french": {"code": "fr", "label": "French"},
    "spanish": {"code": "es", "label": "Spanish"},
    "german": {"code": "de", "label": "German"},
    "italian": {"code": "it", "label": "Italian"},
    "portuguese": {"code": "pt", "label": "Portuguese"},
    "russian": {"code": "ru", "label": "Russian"},
    "ukrainian": {"code": "uk", "label": "Ukrainian"},
    "arabic": {"code": "ar", "label": "Arabic"},
    "farsipersian": {"code": "fa", "label": "Persian"},
    "thai": {"code": "th", "label": "Thai"},
    "turkish": {"code": "tr", "label": "Turkish"},
    "polish": {"code": "pl", "label": "Polish"},
    "dutch": {"code": "nl", "label": "Dutch"},
    "swedish": {"code": "sv", "label": "Swedish"},
    "danish": {"code": "da", "label": "Danish"},
    "norwegian": {"code": "no", "label": "Norwegian"},
    "finnish": {"code": "fi", "label": "Finnish"},
    "greek": {"code": "el", "label": "Greek"},
    "hebrew": {"code": "he", "label": "Hebrew"},
    "hindi": {"code": "hi", "label": "Hindi"},
    "indonesian": {"code": "id", "label": "Indonesian"},
    "vietnamese": {"code": "vi", "label": "Vietnamese"},
    "japanese": {"code": "ja", "label": "Japanese"},
    "korean": {"code": "ko", "label": "Korean"},
    "chinese": {"code": "zh", "label": "Chinese"},
}


async def _yify_subtitles(origin: str, mid: str, mtype: str) -> list[dict[str, Any]]:
    """Sidecar subtitles for a dacify title via YIFY Subtitles.

    The vidrift source API only carries subtitle lists on its direct
    providers (BigBang); the Atlas fallback manifest has none.  When
    the user wants the sub line, resolve TMDB -> IMDb through the
    site's own TMDB proxy, list subs on yifysubtitles.ch, unzip the
    SRT/VTT, and serve it from the local subcache.  Movies only (the
    TMDB proxy refuses external_ids for TV).  Fail-open: [] on error.
    """
    if mtype != "movie" or not mid:
        return []
    try:
        details = await _get_json(f"{origin}/api/tmdb.php?path=movie/{mid}", ref=origin + "/")
        imdb = str((details or {}).get("imdb_id") or "")
        if not re.fullmatch(r"tt\d+", imdb):
            return []
        listing_resp = await http_fetch(
            f"https://yifysubtitles.ch/movie-imdb/{imdb}",
            headers=_headers("https://yifysubtitles.ch/"), timeout=12,
        )
        if not listing_resp.ok:
            return []
        by_lang: dict[str, str] = {}
        order: list[str] = []
        for href in re.findall(r'href="(/subtitles/[^"]+)"', listing_resp.text()):
            m = re.match(r"/subtitles/.+-([a-z]+)-yify-\d+$", href)
            if not m or m.group(1) in by_lang:
                continue
            by_lang[m.group(1)] = href
            order.append(m.group(1))
        chosen = (["english"] if "english" in by_lang else []) + [x for x in order if x != "english"]
        chosen = chosen[:3]
        if not chosen:
            return []

        async def _one(langname: str) -> dict[str, Any] | None:
            detail_url = "https://yifysubtitles.ch" + by_lang[langname]
            det = await http_fetch(
                detail_url, headers=_headers("https://yifysubtitles.ch/"), timeout=12,
            )
            if not det.ok:
                return None
            zm = re.search(r'href="(/subtitle/[^"]+\.zip)"', det.text())
            if not zm:
                return None
            zip_url = "https://yifysubtitles.ch" + zm.group(1)
            hdrs = _headers(detail_url)
            cookie = (det.headers.get("set-cookie") or "").split(";")[0].strip()
            if cookie:
                hdrs["Cookie"] = cookie
            zr = await http_fetch(zip_url, headers=hdrs, timeout=15)
            if not zr.ok or not zr.body:
                return None
            try:
                zf = zipfile.ZipFile(io.BytesIO(zr.body))
            except Exception:
                return None
            names = [n for n in zf.namelist() if n.lower().endswith((".srt", ".vtt", ".ass", ".ssa"))]
            if not names:
                return None
            pick = next((n for n in names if n.lower().endswith(".srt")), names[0])
            try:
                data = zf.read(pick)
            except Exception:
                return None
            if not data or len(data) > 2_500_000:
                return None
            from . import subcache as _subcache

            low = pick.lower()
            ct = "text/vtt" if low.endswith(".vtt") else ("text/x-ass" if low.endswith((".ass", ".ssa")) else "text/plain")
            local = _subcache.store(zip_url, data, ct)
            info = _YIFY_LANGS.get(langname) or {}
            return {
                "url": local,
                "lang": info.get("code") or langname[:2],
                "label": info.get("label") or langname.capitalize(),
                "src_url": zip_url,
            }

        got = await asyncio.gather(*[_one(x) for x in chosen], return_exceptions=True)
        return [g for g in got if isinstance(g, dict) and g.get("url")]
    except Exception:
        return []

async def ad_dacify(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                    extractor: Any, page: Any, run_mark: Any) -> bool:
    from . import grammar as gram

    origin, host = _origin(pipe)
    title_q, _ep = split_episode(pipe.options.query or "")
    search_url = f"{origin}/api/tmdb.php?path=search/multi&query={urllib.parse.quote_plus(title_q)}"
    payload = await _get_json(search_url, ref=origin + "/")
    items = gram._json_items(payload) if payload else []
    cands = [(it.get("url") or "", it.get("title") or "", i) for i, it in enumerate(items)]
    pick = _pick(title_q, cands, host)
    guesses: list[tuple[str, str, float]] = []
    if pick:
        guesses.append(pick)
    else:
        # Items may carry only an id + media_type (the grammar path
        # builds the same guesses from learned templates).
        scored = []
        for i, it in enumerate(items):
            s = score_result(title_q, title=it.get("title") or "", snippet="",
                             url=str(it.get("id") or it.get("slug") or ""), position=i, site_domain=host)
            scored.append((s.score, it))
        if scored:
            scored.sort(key=lambda x: -x[0])
            if scored[0][0] >= MIN_SCORE:
                it = scored[0][1]
                mid = it.get("id") or ""
                mtype = (it.get("media_type") or "").lower()
                name = it.get("title") or title_q
                if mid:
                    if mtype == "movie":
                        guesses.append((f"{origin}/movie.html?id={mid}", name, scored[0][0]))
                    elif mtype == "tv":
                        guesses.append((f"{origin}/tv.html?id={mid}", name, scored[0][0]))
                    else:
                        guesses.append((f"{origin}/tv.html?id={mid}", name, scored[0][0]))
                        guesses.append((f"{origin}/movie.html?id={mid}", name, scored[0][0]))
    embed_guesses: list[tuple[str, str, float]] = []
    for watch_url, name, score in guesses:
        mid = watch_url.rsplit("=", 1)[-1]
        mtype = "movie" if "/movie" in watch_url else "tv"
        if mtype == "tv":
            embed_guesses.append((f"https://embed.vidrift.net/embed/tv/{mid}/1/{_ep}", name, score))
        else:
            embed_guesses.append((f"https://embed.vidrift.net/embed/movie/{mid}", name, score))
    async def _browser_watch_direct(watch_url: str) -> list:
        """Proven extraction: open the dacify watch page in the real
        browser and let the normal direct-attempt ladder (extract ->
        engage -> Watch now -> recorder harvest) find the stream.
        The recorder harvests vidrift's tokened /api/source responses
        (proxyUrl/url); shortcut probing alone misses opaque proxy
        URLs or returns the embed iframe itself."""
        if session is None or recorder is None or extractor is None or page is None:
            return []
        try:
            ok = await pipe._attempt_direct_url(
                session, recorder, extractor, page, result, resolver,
                watch_url, run_mark if run_mark is not None else recorder.network_mark(),
            )
        except Exception:
            ok = False
        # Even when the attempt reports no strong media (or times out
        # internally), its recorder may hold the tokened /api/source
        # responses (proxyUrl/url) from the embed frame.
        harvested: list = []
        try:
            for r in (recorder.responses or []):
                if "/api/source/" not in (r.url or "") or not r.body:
                    continue
                try:
                    data = json.loads(r.body.decode("utf-8", "replace"))
                except Exception:
                    continue
                for st in (data.get("streams") or []):
                    if not isinstance(st, dict):
                        continue
                    for k in ("proxyUrl", "url"):
                        v = st.get(k)
                        if isinstance(v, str) and v.startswith("http"):
                            from .classify import kind_from_url as _kfu4
                            harvested.append(MediaCandidate(
                                url=v, kind=_kfu4(v), source="api-first-vidrift-browser",
                                confidence=0.9, ctx=HttpContext(user_agent=UA, referer=watch_url),
                                meta={"via": "api-first-vidrift-browser"},
                            ))
        except Exception:
            harvested = []
        if harvested:
            pipe._log(f"api-first dacify browser harvest -> {len(harvested)} source url(s)")
            return harvested
        if not ok:
            return []
        return [c for c in (result.candidates or [])
                if c.kind.is_direct_media or "/proxy" in (c.url or "").lower() or "?u=" in (c.url or "")]

    def _harvest_source_responses(rec: Any, referer: str) -> list:
        """Extract proxyUrl/url streams from recorder /api/source bodies."""
        out: list = []
        try:
            for r in (getattr(rec, "responses", None) or []):
                if "/api/source/" not in (r.url or "") or not r.body:
                    continue
                try:
                    data = json.loads(r.body.decode("utf-8", "replace"))
                except Exception:
                    continue
                for st in (data.get("streams") or []):
                    if not isinstance(st, dict):
                        continue
                    for k in ("proxyUrl", "url"):
                        v = st.get(k)
                        if isinstance(v, str) and v.startswith("http"):
                            from .classify import kind_from_url as _kfu5
                            out.append(MediaCandidate(
                                url=v, kind=_kfu5(v), source="api-first-vidrift-harvest",
                                confidence=0.92, ctx=HttpContext(user_agent=UA, referer=referer),
                                meta={"via": "api-first-vidrift-harvest"},
                            ))
        except Exception:
            return []
        return out

    # VM browser FIRST: the copied VM (vm/) loads the embed
    # in-process — streamfind token flow, else generic page-JS
    # harvest — in a few seconds, no Chromium boot.  Fails open to
    # the lean intercept below when its capture proxy is down.
    try:
        from . import vmengine as _vm2
    except Exception:
        _vm2 = None  # type: ignore[assignment]
    if _vm2 is not None:
        for _w_url, _name, _score in embed_guesses:
            try:
                _vm_out2 = await _vm2.vm_resolve(_w_url)
                vm_hits = _vm_out2.get("candidates") or []
                vm_subs = _vm_out2.get("subtitles") or []
            except Exception:
                vm_hits, vm_subs = [], []
            if not vm_hits:
                continue
            from .classify import kind_from_url as _kfu_vm2

            live_vm: list = []
            for hit in vm_hits:
                u = hit.get("url") or ""
                if u:
                    live_vm.append(MediaCandidate(
                        url=u, kind=_kfu_vm2(u), source="api-first-vidrift-vm",
                        confidence=0.92, ctx=HttpContext(user_agent=UA, referer=_w_url),
                        meta={"via": hit.get("via") or "vm-browser"},
                    ))
            if live_vm:
                for c in live_vm:
                    _add_candidate(result, c)
                _add_subs(result, vm_subs)
                if not want_dub(pipe) and not result.subtitles:
                    _m = re.search(r"/embed/(movie|tv)/(\d+)", _w_url)
                    if _m:
                        _ysubs = await _yify_subtitles(origin, _m.group(2), _m.group(1))
                        _add_subs(result, _ysubs)
                        if _ysubs:
                            pipe._log(f"api-first dacify yify subtitles -> {len(_ysubs)} track(s)")
                result.chosen = SearchResult(url=_w_url, title=_name, score=_score, position=0)
                result.page_url = _w_url
                result.search_url = search_url
                pipe._log(f"api-first dacify vm browser -> {len(live_vm)} url(s)")
                return True

    # Lean embed intercept FIRST (before any watch-page ladder):
    # load the embed, let its JS mint+call /api/source, harvest it.
    for _w_url, _name, _score in embed_guesses:
        if session is None or recorder is None or extractor is None or page is None:
            break
        try:
            await asyncio.wait_for(
                _intercept_media(pipe, result, session, recorder, page, _w_url),
                timeout=16.0,
            )
        except Exception:
            pass
        harvested = _harvest_source_responses(recorder, _w_url)
        live_lean = harvested or [c for c in (result.candidates or [])
                                  if c.kind.is_direct_media or "/proxy" in (c.url or "").lower() or "?u=" in (c.url or "")]
        if live_lean:
            for c in live_lean:
                _add_candidate(result, c)
            result.chosen = SearchResult(url=_w_url, title=_name, score=_score, position=0)
            result.page_url = _w_url
            result.search_url = search_url
            pipe._log(f"api-first dacify lean embed intercept -> {len(live_lean)} url(s)")
            return True

    for watch_url, name, score in guesses + embed_guesses:
        # Watch-page guess via browser direct attempt: the proven
        # extraction path for tokened vidrift titles.
        if "vidrift" not in watch_url and session is not None and recorder is not None and extractor is not None:
            live_b = await _browser_watch_direct(watch_url)
            if live_b:
                for c in live_b:
                    _add_candidate(result, c)
                result.chosen = SearchResult(url=watch_url, title=name, score=score, position=0)
                result.page_url = watch_url
                result.search_url = search_url
                pipe._log("api-first dacify -> browser direct attempt succeeded")
                return True
        live = await pipe._http_shortcut(watch_url, search_url, resolver)
        # The shortcut happily returns the embed iframe itself as a
        # "live" candidate; for dacify that short-circuits the source
        # follow below. Keep only real media (incl. opaque proxy URLs,
        # whose kind is sniff-verified downstream).
        live = [c for c in live if c.kind.is_direct_media or "/proxy" in (c.url or "").lower() or "?u=" in (c.url or "")]
        if not live and "vidrift" in watch_url:
            # Fast path: the shell app's warm WebView loads the EMBED
            # page directly (its own JS mints the token in-frame; the
            # watch page's iframe hop is what breaks capture hooks).
            try:
                from . import embeds as _emb

                got = await _emb.token_service_resolve(watch_url, "", "/api/source/", timeout_s=30.0)
                if got is not None:
                    _cap_url, body_txt = got
                    sdata = json.loads(body_txt)
                    for st in (sdata.get("streams") or []):
                        if not isinstance(st, dict):
                            continue
                        for k in ("proxyUrl", "url"):
                            v = st.get(k)
                            if isinstance(v, str) and v.startswith("http"):
                                from .classify import kind_from_url as _kfu3
                                live.append(MediaCandidate(
                                    url=v, kind=_kfu3(v), source="api-first-vidrift-webview",
                                    confidence=0.9, ctx=HttpContext(user_agent=UA, referer=watch_url),
                                    meta={"via": "api-first-vidrift-webview"},
                                ))
                    if live:
                        pipe._log("api-first vidrift via shell WebView token service")
            except Exception:
                live = live or []
        if not live and "vidrift" in watch_url and session is not None and recorder is not None:
            # Tokened source call lives in the embed page JS: load the
            # watch page, click Watch now, and harvest proxyUrl from
            # the recorder's source-API responses.
            try:
                m = re.search(r"/embed/(movie|tv)/(\d+)", watch_url)
                watch_page = f"{origin}/{'movie' if (m and m.group(1) == 'movie') else 'tv'}.html?id={m.group(2) if m else ''}"
                mark = recorder.media_mark() if hasattr(recorder, "media_mark") else None
                await session.goto(page, watch_page, timeout_ms=25_000, retries=1)
                try:
                    await session.dismiss_overlays(page)
                except Exception:
                    pass
                await asyncio.sleep(4)
                await page.evaluate("() => { const b = [...document.querySelectorAll('button, a')].find(x => (x.textContent || '').trim() === 'Watch now'); if (b) b.click(); }")
                for _ in range(24):
                    await asyncio.sleep(0.75)
                    pool = recorder.responses[mark[1]:] if mark else list(recorder.responses)
                    for r in pool:
                        if "/api/source/" not in (r.url or "") or not r.body:
                            continue
                        try:
                            data = json.loads(r.body.decode("utf-8", "replace"))
                        except Exception:
                            continue
                        for st in (data.get("streams") or []):
                            if not isinstance(st, dict):
                                continue
                            for k in ("proxyUrl", "url"):
                                v = st.get(k)
                                if isinstance(v, str) and v.startswith("http"):
                                    from .classify import kind_from_url as _kfu2
                                    live.append(MediaCandidate(
                                        url=v, kind=_kfu2(v), source="api-first-vidrift-browser",
                                        confidence=0.9, ctx=HttpContext(user_agent=UA, referer=watch_page),
                                        meta={"via": "api-first-vidrift-browser"},
                                    ))
                        if live:
                            break
                    if live:
                        break
            except Exception:
                live = live or []
        if not live:
            continue
        for c in live:
            _add_candidate(result, c)
        result.chosen = SearchResult(url=watch_url, title=name, score=score, position=0)
        result.page_url = watch_url
        result.search_url = search_url
        pipe._log("api-first dacify -> http shortcut succeeded")
        return True
    return False


# --------------------------------------------------------------------------- #
# Registry + entry point
# --------------------------------------------------------------------------- #

def _host_has(host: str, needle: str) -> bool:
    return needle in host


async def _ad_anikoto_delegate(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                               extractor: Any, page: Any, run_mark: Any) -> bool:
    return await pipe._http_anikoto_chain(result, resolver, session, recorder, extractor, page, run_mark)


async def _ad_kotoplay_delegate(pipe: Any, result: Any, resolver: Any, session: Any, recorder: Any,
                                extractor: Any, page: Any, run_mark: Any) -> bool:
    return await pipe._http_kotoplay_chain(result, resolver, session, recorder, extractor, page, run_mark)


ADAPTERS: list[tuple[str, Any, Any]] = [
    # (name, host predicate, coroutine)
    ("anilight", lambda h: _host_has(h, "anilight"), ad_anilight),
    ("reanime", lambda h: _host_has(h, "reanime"), ad_reanime),
    ("animex", lambda h: _host_has(h, "animex"), ad_animex),
    ("gotaku", lambda h: _host_has(h, "gotaku"), ad_gotaku),
    ("anv", lambda h: h == "anv.to" or h.endswith(".anv.to"), ad_anv),
    ("dacify", lambda h: _host_has(h, "dacify"), ad_dacify),
    ("anikoto", lambda h: _host_has(h, "anikoto"), _ad_anikoto_delegate),
    ("kotoplay", lambda h: _host_has(h, "kotoplay"), _ad_kotoplay_delegate),
]


async def try_all(pipe: Any, result: Any, resolver: Any, session: Any = None, recorder: Any = None,
                  extractor: Any = None, page: Any = None, run_mark: Any = None) -> bool:
    """Try the host-matched API adapter, if any.  Returns True when an
    adapter resolved the title (direct candidates or a playable embed)."""
    opts = pipe.options
    if not opts.site or not opts.query or opts.episodes:
        return False
    _origin_url, host = _origin(pipe)
    if not host:
        return False
    for name, pred, fn in ADAPTERS:
        if not pred(host):
            continue
        try:
            pipe._log(f"api-first: trying {name} adapter for {host}")
            ok = await asyncio.wait_for(
                fn(pipe, result, resolver, session, recorder, extractor, page, run_mark),
                timeout=120.0,
            )
        except Exception as exc:  # noqa: BLE001 - fall through to learned/browser
            pipe._log(f"api-first {name} failed: {type(exc).__name__}: {exc}")
            ok = False
        if ok:
            pipe._log(f"api-first {name} succeeded")
            return True
        break
    # No hardcoded adapter (or it failed): try a learned adapter that
    # previous browser runs validated for this host.
    try:
        from . import apilearn

        if await asyncio.wait_for(
            apilearn.try_learned(pipe, result, resolver, session, recorder, extractor, page, run_mark),
            timeout=75.0,
        ):
            return True
    except Exception:
        pass
    return False
