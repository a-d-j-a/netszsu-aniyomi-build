"""Embed-host extractors: embed page -> direct media URL, no browser.

Ported patterns from the Aniyomi extensions library (Apache-2.0):
each embed host hides its stream in a characteristic way — a
pass_md5 path (Dood), string concatenation (StreamTape), base64 in
page JS (Voe), Dean-Edwards packed scripts (Filemoon/StreamWish/
MixDrop), or a plain file:"..." script (VidHide).  Extractors are
tried by embed-host pattern before any browser iframe load; when one
hits, the iframe browser hop is skipped entirely.
"""

from __future__ import annotations

import base64
import json
import random
import re
import string
import time
import urllib.parse
from typing import Any

from .http import fetch as http_fetch

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
)


async def _get(url: str, ref: str | None = None, extra: dict[str, str] | None = None,
               timeout: float = 12.0, max_bytes: int = 2_500_000):
    h = {"User-Agent": UA, "Accept": "*/*"}
    if ref:
        h["Referer"] = ref
    if extra:
        h.update(extra)
    return await http_fetch(url, headers=h, timeout=timeout, max_bytes=max_bytes)


# --------------------------------------------------------------------------- #
# Dean Edwards packer unpacking (the "eval(function(p,a,c,k,e,d){...})" blob)
# --------------------------------------------------------------------------- #

_PACKED_RE = re.compile(
    r"\}\('((?:\\.|[^'\\])*)',(\d+),(\d+),'((?:\\.|[^'\\])*)'\.split\('\|'\)",
    re.S,
)


def _packer_token(c: int, radix: int) -> str:
    """Packer's e(c): index -> token string for the given radix."""
    if c < radix:
        return chr(c + 29) if c > 35 else "0123456789abcdefghijklmnopqrstuvwxyz"[c]
    return _packer_token(c // radix, radix) + _packer_token(c % radix, radix)


def _replace_token(data: str, token: str, repl: str) -> str:
    # Replace whole-word occurrences only (packer tokens are word-bounded).
    return re.sub(r"(?<![0-9A-Za-z_$])" + re.escape(token) + r"(?![0-9A-Za-z_$])", repl, data)


def unpack(script: str) -> str:
    """Unpack all Dean-Edwards packed blocks in a script (combined)."""
    if not script or "eval(function(p,a,c,k,e,d)" not in script:
        return script or ""
    out_parts = []
    for m in _PACKED_RE.finditer(script):
        payload, radix_s, count_s, symbols_s = m.group(1), m.group(2), m.group(3), m.group(4)
        radix = int(radix_s)
        count = int(count_s)
        symbols = symbols_s.split("|")
        data = payload.replace("\\'", "'")
        # Backwards replacement avoids clobbering freshly inserted text.
        for i in range(count - 1, -1, -1):
            token = _packer_token(i, radix)
            repl = symbols[i] if i < len(symbols) and symbols[i] else token
            if repl != token:
                data = _replace_token(data, token, repl)
        out_parts.append(data)
    if not out_parts:
        return script
    return "\n".join(out_parts)


def unpack_and_combine(script: str) -> str:
    """Unpack packed blocks if present; otherwise return the script as-is."""
    unpacked = unpack(script)
    return unpacked if unpacked else (script or "")


# --------------------------------------------------------------------------- #
# Extractors: each returns (media_urls, subtitles) or None
# --------------------------------------------------------------------------- #

_URL_RE = re.compile(r"^https?://[\w_\-]+(?:\.[\w_\-]+)+(?:/[\w.,@?^=%&:/~+#\-]*[\w@?^=%&/~+#\-])?$")


async def _dood(url: str) -> tuple[list[str], list[dict]] | None:
    resp = await _get(url)
    if not resp.ok or not resp.body:
        return None
    final = resp.url or url
    text = resp.text()
    if "/pass_md5/" not in text:
        return None
    m = re.search(r"/pass_md5/([^'\"]+)", text)
    if not m:
        return None
    md5_path = m.group(1).rstrip(",")
    token = md5_path.rsplit("/", 1)[-1]
    host = urllib.parse.urlsplit(final).netloc
    r2 = await _get(f"https://{host}/pass_md5/{md5_path}", ref=final)
    if not r2.ok or not r2.body:
        return None
    prefix = r2.text().strip()
    if not prefix.startswith("http"):
        return None
    rand = "".join(random.choices(string.ascii_letters + string.digits, k=10))
    expiry = int(time.time() * 1000)
    return ([f"{prefix}{rand}?token={token}&expiry={expiry}"], [])


async def _streamtape(url: str) -> tuple[list[str], list[dict]] | None:
    parts = url.split("/")
    base = "https://streamtape.com/e/"
    if not url.startswith(base):
        if len(parts) <= 4 or not parts[4]:
            return None
        url = base + parts[4]
    resp = await _get(url)
    if not resp.ok or not resp.body:
        return None
    text = resp.text()
    idx = text.find("document.getElementById('robotlink')")
    if idx < 0:
        return None
    seg = text[idx:]
    m = re.search(r"innerHTML\s*=\s*'([^']*)'\s*\+\s*\(\s*'xcd([^']*)'", seg)
    if not m:
        m2 = re.search(r"innerHTML\s*=\s*'([^']*)'", seg)
        if not m2:
            return None
        return ([f"https:{m2.group(1)}"], [])
    return ([f"https:{m.group(1)}{m.group(2)}"], [])


async def _voe(url: str) -> tuple[list[str], list[dict]] | None:
    resp = await _get(url)
    if not resp.ok or not resp.body:
        return None
    text = resp.text()
    script = None
    for key in ("const sources", "var sources", "wc0"):
        i = text.find(key)
        if i >= 0:
            script = text[max(0, i - 2000): i + 6000]
            break
    if script is None:
        return None
    link = ""
    if "sources" in script:
        m = re.search(r"hls'\s*:\s*'([^']*)'", script)
        if m:
            raw = m.group(1)
            if _URL_RE.match(raw):
                link = raw
            else:
                try:
                    link = base64.b64decode(raw).decode("utf-8", "replace")
                except Exception:
                    link = ""
    if not link and "wc0" in script:
        m = re.search(r"'([A-Za-z0-9+/=_-]{20,})'", script)
        if m:
            try:
                decoded = base64.b64decode(m.group(1)).decode("utf-8", "replace")
                payload = json.loads(decoded)
                link = payload.get("file") or ""
            except Exception:
                link = ""
    return ([link], []) if link.startswith("http") else None


def _master_from_script(text: str) -> str:
    for pat in (r'\{file:\s*"([^"]+)"\}', r'file:\s*"([^"]+\.m3u8[^"]*)"',
                r'source\s*:\s*"([^"]+\.m3u8[^"]*)"', r'["\'](https?://[^"\']+\.m3u8[^"\']*)["\']'):
        m = re.search(pat, text)
        if m:
            return m.group(1)
    return ""


async def _packed_master(url: str, ref_host: str | None = None, sub_hint: str = "") -> tuple[list[str], list[dict]] | None:
    """Shared Filemoon/StreamWish/MixDrop flow: packed (or plain) page
    script -> unpack -> master m3u8 regex; subtitles where present."""
    extra = {}
    if ref_host:
        extra = {"Origin": f"https://{ref_host}"}
    resp = await _get(url, ref=url, extra=extra)
    if not resp.ok or not resp.body:
        return None
    text = resp.text()
    scripts = re.findall(r"(?is)<script[^>]*>(.*?)</script>", text)
    joined = "\n".join(s for s in scripts if "eval" in s or "m3u8" in s or "file:" in s)
    if not joined:
        joined = text
    unpacked = unpack_and_combine(joined) if "eval(function(p,a,c" in joined else joined
    master = _master_from_script(unpacked)
    subs: list[dict] = []
    if not master and sub_hint == "mixdrop":
        m = re.search(r'Core\.wurl\s*=\s*"([^"]+)"', unpacked)
        if m:
            master = "https:" + m.group(1)
        sm = re.search(r'Core\.remotesub\s*=\s*"([^"]*)"', unpacked)
        if sm and sm.group(1):
            subs.append({"url": urllib.parse.unquote(sm.group(1)), "lang": "en", "label": "sub"})
    if not master:
        return None
    # Filemoon-style subtitle JSON sidecar.
    sub_url = ""
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    if q.get("sub.info"):
        sub_url = q["sub.info"][0]
    else:
        sm = re.search(r"fetch\('([^']+)'\)", unpacked)
        if sm and ("sub" in sm.group(1) or "caption" in sm.group(1) or "track" in sm.group(1)):
            sub_url = sm.group(1)
    if sub_url:
        try:
            sr = await _get(sub_url, ref=url)
            if sr.ok and sr.body:
                for it in json.loads(sr.text()):
                    if isinstance(it, dict) and it.get("file"):
                        subs.append({"url": it["file"], "lang": "en", "label": it.get("label") or "Subtitles"})
        except Exception:
            pass
    return ([urllib.parse.urljoin(url, master)], subs)


async def _vidhide(url: str) -> tuple[list[str], list[dict]] | None:
    resp = await _get(url, ref=url)
    if not resp.ok or not resp.body:
        return None
    text = resp.text()
    scripts = re.findall(r"(?is)<script[^>]*>(.*?)</script>", text)
    body = next((s for s in scripts if "m3u8" in s), text)
    master = _master_from_script(body)
    if not master:
        return None
    subs: list[dict] = []
    tm = re.search(r"tracks\s*:\s*(\[.*?\])", body, re.S)
    if tm:
        try:
            for it in json.loads(tm.group(1)):
                if isinstance(it, dict) and it.get("file") and str(it.get("kind", "")).lower() == "captions":
                    subs.append({"url": it["file"], "lang": it.get("label") or "en",
                                 "label": it.get("label") or "Subtitles"})
        except Exception:
            subs = []
    return ([urllib.parse.urljoin(url, master)], subs)


# Registry: (host substrings, extractor).  Order: specific first.
EXTRACTORS: list[tuple[tuple[str, ...], Any]] = [
    (("doodstream", "dood.", "d0000d"), _dood),
    (("streamtape",), _streamtape),
    (("voe.", "jhalo", "ghbrisk"), _voe),
    (("filemoon",), _packed_master),
    (("streamwish",), _packed_master),
    (("mixdrop",), lambda u: _packed_master(u, sub_hint="mixdrop")),
    (("vidhide", "streamhidevid", "kissmovie"), _vidhide),
]


def _generic_candidates(text: str) -> list[tuple[int, str]]:
    """Score media-URL candidates found in (unpacked) page text."""
    scored: dict[str, int] = {}

    def bump(url: str, score: int) -> None:
        url = url.strip().rstrip("'\")>,;")
        if url.startswith(("http://", "https://")):
            scored[url] = max(scored.get(url, 0), score)

    for m in re.finditer(r"(https?://[^\s\"'<>\\]+)", text):
        u = m.group(1)
        low = u.lower()
        ctx = text[max(0, m.start() - 100): m.start()].lower()
        s = 0
        if ".m3u8" in low:
            s += 50 + (20 if "master" in low else 0)
        elif ".mpd" in low:
            s += 35
        elif ".mp4" in low:
            s += 20
        elif "embed" in low or "/e/" in low:
            s += 5
        if s:
            if any(k in ctx for k in ("file", "source", "src", "url", "hls", "stream", "player")):
                s += 15
            bump(u, s)
    for m in re.finditer(r"(?:file|source|src|stream|hls)\s*[:=]\s*[\"']([^\"']+)[\"']", text):
        v = m.group(1)
        if v.startswith(("http://", "https://", "//")) and any(k in v.lower() for k in (".m3u8", ".mpd", ".mp4")):
            bump("https:" + v if v.startswith("//") else v, 45)
    # Base64 blobs that decode to JSON/URLs (Voe-style layouts).
    for m in re.finditer(r"[\"']([A-Za-z0-9+/=_-]{40,})[\"']", text):
        blob = m.group(1)
        try:
            decoded = base64.b64decode(blob + "=" * (-len(blob) % 4)).decode("utf-8", "replace")
        except Exception:
            continue
        if "http" not in decoded:
            continue
        for _s, u in _generic_candidates(decoded):
            bump(u, 40)
    return sorted(((s, u) for u, s in scored.items()), reverse=True)


def _generic_subs(texts: list[str]) -> list[dict]:
    subs: list[dict] = []
    seen: set[str] = set()
    for text in texts:
        tm = re.search(r"tracks\s*:\s*(\[.*?\])", text, re.S)
        if tm:
            try:
                for it in json.loads(tm.group(1)):
                    if isinstance(it, dict) and it.get("file") and str(it.get("kind", "")).lower() == "captions":
                        if it["file"] not in seen:
                            seen.add(it["file"])
                            subs.append({"url": it["file"], "lang": it.get("label") or "en",
                                         "label": it.get("label") or "Subtitles"})
            except Exception:
                pass
        for m in re.finditer(r"[\"'](https?://[^\"']+\.(?:vtt|srt|ass)[^\"']*)[\"']", text):
            u = m.group(1)
            if u not in seen:
                seen.add(u)
                subs.append({"url": u, "lang": "en", "label": u.rsplit("/", 1)[-1]})
    return subs[:12]


async def _generic(url: str, depth: int = 0) -> tuple[list[str], list[dict]] | None:
    """Dynamic fallback for unknown embed hosts: fetch the page,
    unpack any packed scripts, and mine direct media URLs from
    scripts/meta/base64 blobs; recurse one iframe level."""
    resp = await _get(url, ref=url)
    if not resp.ok or not resp.body:
        return None
    text = resp.text()
    unpacked = unpack_and_combine(text)
    texts = [text, unpacked] if unpacked != text else [text]
    best: list[tuple[int, str]] = []
    for t in texts:
        best += _generic_candidates(t)
    # Meta player tags.
    for m in re.finditer(r'(?:property="og:video(?::secure_url)?"|name="twitter:player:stream")[^>]*content="([^"]+)"', text):
        best.append((30, m.group(1)))
    subs = _generic_subs(texts)
    # Only accept confident media signals; a weak guess must not
    # preempt the proven browser intercept path.
    best = [c for c in best if c[0] >= 40]
    if best:
        best.sort(reverse=True)
        return ([best[0][1]], subs)
    if depth < 1:
        for m in re.finditer(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", text):
            nxt = urllib.parse.urljoin(url, m.group(1))
            if nxt.startswith("http") and nxt != url:
                got = await _generic(nxt, depth + 1)
                if got:
                    return got
    return None


TOKEN_SERVICE_URL = "http://127.0.0.1:8799/resolve"


async def token_service_resolve(url: str, click_text: str, match_substring: str,
                                timeout_s: float = 22.0) -> tuple[str, str] | None:
    """Ask the shell app's warm WebView to load a page, optionally
    click a button, and capture the first matching response body.
    Returns (captured_url, body) or None when the shell is absent."""
    try:
        resp = await http_fetch(
            TOKEN_SERVICE_URL,
            headers={"Content-Type": "application/json"},
            method="POST",
            timeout=timeout_s + 5.0,
            max_bytes=2_000_000,
            data=json.dumps({
                "url": url,
                "clickText": click_text,
                "matchSubstring": match_substring,
                "timeoutMs": int(timeout_s * 1000),
            }).encode(),
        )
    except Exception:
        return None
    if not resp.ok or not resp.body:
        return None
    try:
        data = json.loads(resp.text())
    except Exception:
        return None
    if not data.get("ok"):
        return None
    return (str(data.get("url") or ""), str(data.get("body") or ""))


async def try_extract(embed_url: str) -> tuple[list[str], list[dict]] | None:
    """Try the embed-host extractor registry, then the dynamic generic
    analyser for unknown hosts.  Returns (media_urls, subs) or None."""
    if not embed_url.startswith(("http://", "https://")):
        return None
    host = (urllib.parse.urlsplit(embed_url).hostname or "").lower()
    for needles, fn in EXTRACTORS:
        if any(n in host for n in needles):
            try:
                got = await fn(embed_url)
            except Exception:
                got = None
            if got:
                return got
            break
    try:
        return await _generic(embed_url)
    except Exception:
        return None
