"""Recorder-based API auto-discovery.

The hardcoded adapters in api_first.py cover the sites we mapped by
hand.  This module covers the rest — and relearns sites whose APIs
move.  After a successful browser run, the recorder's traffic usually
contains the site's own API calls: a search request whose response
carried the results, and a stream-step request (``/api/flix/<id>/<ep>``
style) whose JSON response carried the embed/stream link.

learn_async() abstracts those concrete requests into per-host
templates (``{q}``, ``{id}``, ``{slug}``, ``{ep}`` + the JSON path of
the stream URL in the response), *validates* them by replaying the
search (and stream step) over plain HTTPS, and only then persists
them.  try_learned() replays a validated entry on later runs;
repeated failures retire it so a changed site re-learns from the
browser path instead of wasting time.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import urllib.parse
from pathlib import Path
from typing import Any

from . import grammar as gram
from .http import fetch as http_fetch
from .models import HttpContext, MediaCandidate, SearchResult
from .rank import score_result
from .util import slugify, url_domain

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
)
MAX_FAILS = 3
_LEARNING: set[str] = set()
_URL_KEY_HINTS = ("embed", "stream", "datalink", "link", "src", "url", "source", "file", "m3u8", "hls", "playlist", "video")
_VOLATILE = ("token", "key", "expires", "signature", "auth", "t", "csrf", "_token", "nonce")


def _path() -> Path:
    override = os.environ.get("MF_API_LEARNED_PATH")
    p = Path(override) if override else Path.home() / ".cache" / "mediafinder" / "api_learned.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def load_all() -> dict[str, Any]:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save(data: dict[str, Any]) -> None:
    try:
        _path().write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def get(host: str) -> dict[str, Any] | None:
    entry = load_all().get(host)
    if not isinstance(entry, dict):
        return None
    if int(entry.get("fails") or 0) >= MAX_FAILS:
        return None
    return entry


def record_result(host: str, ok: bool) -> None:
    if not host:
        return
    data = load_all()
    entry = data.get(host)
    if not isinstance(entry, dict):
        return
    if ok:
        entry["ok"] = int(entry.get("ok") or 0) + 1
        entry["fails"] = 0
    else:
        entry["fails"] = int(entry.get("fails") or 0) + 1
    data[host] = entry
    _save(data)


# --------------------------------------------------------------------------- #
# Template abstraction helpers
# --------------------------------------------------------------------------- #

def _encode(value: str, style: str) -> str:
    if style == "plus":
        return urllib.parse.quote_plus(value)
    if style == "pct":
        return urllib.parse.quote(value, safe="")
    return value


def _fill(template: str, values: dict[str, Any], encoding: str = "plus") -> str:
    out = template or ""
    for key, value in values.items():
        raw = "" if value is None else str(value)
        if key == "q":
            # "raw" spans came from decoded text; emitting them verbatim
            # produces invalid URLs (spaces). quote_plus is accepted in
            # both query strings and (by most servers) paths.
            enc_v = _encode(raw, encoding if encoding in ("plus", "pct") else "plus")
            out = out.replace("{q}", enc_v).replace("%7Bq%7D", enc_v)
        else:
            out = out.replace("{" + key + "}", raw).replace("%7B" + key + "%7D", raw)
    return out


def _abstract_values(text: str, known: dict[str, str]) -> str:
    """Replace concrete id/slug/episode/query values with placeholders.

    Order matters: slug (most specific) first, then id/episode with
    digit boundaries, query text last — otherwise replacing the query
    would corrupt the slug and replacing digits would corrupt ids."""
    out = text or ""
    slug = known.get("slug") or ""
    if slug and slug in out:
        out = out.replace(slug, "{slug}")
    for key in ("id", "ep"):
        val = known.get(key) or ""
        if val:
            # Alphanumeric boundaries: a bare digit inside an opaque
            # token ("_qKR1QS2...") is not an episode/id occurrence.
            out = re.sub(r"(?<![A-Za-z0-9])" + re.escape(val) + r"(?![A-Za-z0-9])", "{" + key + "}", out)
    q = known.get("q") or ""
    if q:
        forms = [urllib.parse.quote_plus(q), urllib.parse.quote(q, safe=""), q,
                 slugify(q).replace(" ", "-"), slugify(q).replace(" ", "+")]
        for form in sorted({f for f in forms if f}, key=len, reverse=True):
            if form in out:
                out = out.replace(form, "{q}")
    return out


def _drop_volatile(url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(url)
        if not parsed.query:
            return url
        pairs = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
                 if k.lower() not in _VOLATILE]
        enc_q = urllib.parse.urlencode(pairs)
        # urlencode destroys our placeholders ("{q}" -> "%7Bq%7D"):
        # restore them, or every learned query template breaks.
        for _ph in ("q", "id", "slug", "ep", "season"):
            enc_q = enc_q.replace("%7B" + _ph + "%7D", "{" + _ph + "}")
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path,
                                        enc_q, parsed.fragment))
    except Exception:
        return url


def _episode_of(url: str) -> str:
    for pat in (r"[?&](?:ep|episode)=(\d{1,4})", r"/ep-(\d{1,4})(?:[/?#]|$)",
                r"/episode[-_/]?(\d{1,4})(?:[/?#]|$)", r"/e(\d{1,4})(?:[/?#]|$)"):
        m = re.search(pat, url or "")
        if m:
            return m.group(1)
    return "1"


# --------------------------------------------------------------------------- #
# JSON walking: stream-URL extraction
# --------------------------------------------------------------------------- #

def _walk_urls(obj: Any, path: str = "", depth: int = 0):
    """Yield (dotted_path, key, value) for URL-looking strings in JSON."""
    if depth > 7:
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            p = f"{path}.{k}" if path else str(k)
            if isinstance(v, str) and v.startswith(("http://", "https://")):
                yield p, str(k), v
            yield from _walk_urls(v, p, depth + 1)
    elif isinstance(obj, list):
        for i, v in enumerate(obj[:12]):
            yield from _walk_urls(v, f"{path}[{i}]", depth + 1)


def _url_score(key: str, value: str, evidence: set[str]) -> int:
    score = 0
    if value in evidence:
        score += 100
    low_key = (key or "").lower()
    for i, hint in enumerate(_URL_KEY_HINTS):
        if hint in low_key:
            score += 40 - i
            break
    low = value.lower()
    if ".m3u8" in low or ".mpd" in low:
        score += 30
    if "embed" in low or "/e/" in low or "stream" in low or "player" in low:
        score += 15
    return score


def _title_matches(query: str, title: str) -> bool:
    """Strict-enough title check for replay picks: the picked title must
    share at least half of the query's meaningful tokens. Prevents the
    fuzzy scorer from returning an unrelated show when the real title
    is absent from a site's search results."""
    if not title:
        return False

    def toks(s: str) -> set[str]:
        return {t for t in re.findall(r"[a-z0-9]+", (s or "").lower())
                if t not in ("episode", "ep") and not t.isdigit()}

    q, t = toks(query), toks(title)
    if not q:
        return False
    return len(q & t) / len(q) >= 0.5


def find_stream_url(obj: Any, evidence: set[str] | None = None) -> tuple[str, str] | None:
    """Best (path, url) stream/embed URL in a JSON payload, or None."""
    best: tuple[int, str, str] | None = None
    for path, key, value in _walk_urls(obj):
        s = _url_score(key, value, evidence or set())
        if s <= 0:
            continue
        if best is None or s > best[0]:
            best = (s, path, value)
    return (best[1], best[2]) if best else None


def extract_path(obj: Any, path: str) -> Any:
    cur = obj
    for tok in re.findall(r"[^.\[\]]+|\[\d+\]", path or ""):
        try:
            if tok.startswith("["):
                cur = cur[int(tok[1:-1])]
            elif isinstance(cur, dict):
                cur = cur[tok]
            else:
                return None
        except Exception:
            return None
    return cur


# --------------------------------------------------------------------------- #
# Learning
# --------------------------------------------------------------------------- #

def prepare(result: Any, recorder: Any, query: str) -> dict[str, Any] | None:
    """Synchronously snapshot everything learning needs from a finished
    run (the recorder may be reused for other jobs afterwards)."""
    chosen = getattr(result, "chosen", None)
    page_url = getattr(result, "page_url", "") or ""
    chosen_url = (chosen.url if chosen else "") or page_url
    site_host = url_domain(getattr(result, "site", "") or "")
    page_host = url_domain(page_url or chosen_url or "")

    def _regdom(h: str) -> str:
        parts = [p for p in h.split(".") if p]
        return ".".join(parts[-2:]) if len(parts) >= 2 else h

    if site_host and page_host and _regdom(site_host) != _regdom(page_host):
        # The search redirected off-site (ads / search-engine
        # interstitial): the recorder traffic is not this site's API.
        return None
    host = page_host or site_host
    if not host or not query:
        return None

    def req_data(req: Any) -> dict[str, Any]:
        if req is None:
            return {}
        return {
            "url": getattr(req, "url", "") or "",
            "method": (getattr(req, "method", "GET") or "GET").upper(),
            "post_data": getattr(req, "post_data", "") or "",
            "content_type": (getattr(req, "headers", None) or {}).get("content-type", ""),
            "resource_type": getattr(req, "resource_type", "") or "",
        }

    bodies: list[dict[str, Any]] = []
    try:
        responses = list(getattr(recorder, "responses", []) or [])
    except Exception:
        responses = []
    for resp in responses:
        body = getattr(resp, "body", None)
        if not body:
            continue
        bodies.append({
            "url": getattr(resp, "url", "") or "",
            "status": getattr(resp, "status", 0),
            "content_type": getattr(resp, "content_type", "") or "",
            "body": bytes(body[:400_000]),
            "request": req_data(getattr(resp, "request", None)),
        })
    try:
        all_requests = [req_data(r) for r in (getattr(recorder, "requests", []) or [])][-500:]
    except Exception:
        all_requests = []
    cand_urls = [c.url for c in (getattr(result, "candidates", []) or []) if getattr(c, "url", "")]
    embed_urls = [
        c.url for c in (getattr(result, "candidates", []) or [])
        if getattr(c, "kind", None) is not None and getattr(c.kind, "value", "") in ("iframe", "embed")
    ]
    # Embeds the player iframe-loaded during the run (their URLs never
    # become result candidates once resolved media replaces them).
    try:
        reqs_all = list(getattr(recorder, "requests", []) or [])
    except Exception:
        reqs_all = []
    for r in reqs_all[-400:]:
        u = getattr(r, "url", "") or ""
        if not u.startswith(("http://", "https://")):
            continue
        if url_domain(u) == host:
            continue
        path = (urllib.parse.urlsplit(u).path or "").lower()
        if any(k in path for k in ("/embed", "/e/", "player", "/stream/")):
            if u not in embed_urls:
                embed_urls.append(u)
    return {
        "host": host,
        "query": query,
        "chosen_url": chosen_url,
        "chosen_title": (getattr(chosen, "title", "") or ""),
        "page_url": page_url,
        "bodies": bodies,
        "requests": all_requests,
        "cand_urls": cand_urls,
        "embed_urls": embed_urls,
    }


ID_KEYS = ("anilist_id", "tmdb_id", "id", "mal_id", "media_id", "item_id", "anime_id")


def _raw_items(obj: Any, out: list[dict[str, Any]] | None = None, depth: int = 0) -> list[dict[str, Any]]:
    """All dicts in a JSON payload that look like title items (raw fields kept)."""
    if out is None:
        out = []
    if depth > 8:
        return out
    if isinstance(obj, dict):
        title = obj.get("title") or obj.get("name") or obj.get("title_en") or obj.get("original_name")
        if isinstance(title, dict):
            title = title.get("userPreferred") or title.get("english") or title.get("romaji") or title.get("native") or ""
        if isinstance(title, str) and title and any(k in obj for k in ID_KEYS):
            out.append(obj)
        for v in obj.values():
            _raw_items(v, out, depth + 1)
    elif isinstance(obj, list):
        for v in obj[:60]:
            _raw_items(v, out, depth + 1)
    return out


def _id_candidates(raw: dict[str, Any]) -> list[tuple[str, str]]:
    """(key, value) id-ish fields of a raw item, in preference order."""
    out = []
    for k in ID_KEYS:
        v = raw.get(k) if isinstance(raw, dict) else None
        if v is None or v == "":
            continue
        out.append((k, str(v)))
    return out


def _match_raw(payload: Any, query: str, chosen_title: str) -> dict[str, Any] | None:
    q = (query or "").lower()
    ct = (chosen_title or "").lower()
    best = None
    best_score = -1.0
    for raw in _raw_items(payload):
        title = raw.get("title") or raw.get("name") or ""
        if isinstance(title, dict):
            title = title.get("userPreferred") or title.get("english") or title.get("romaji") or title.get("native") or ""
        s = score_result(query, title=str(title), snippet="", url=str(raw.get("id") or ""), position=0, site_domain="")
        val = s.score
        if ct and str(title).lower() == ct:
            val += 5
        if val > best_score:
            best_score = val
            best = raw
    return best if best_score >= 1.0 else None


def _q_span(text: str, query: str):
    """Query span in a URL/body, falling back to the episode-stripped
    title core (SPA search calls carry the title, not "Episode N")."""
    span = gram._find_query_span(text or "", query)
    if span:
        return span
    core = re.sub(r"(?i)\s*(?:episode|ep)\s*\d+.*$", "", query or "").strip()
    if not core or core == (query or ""):
        return None
    low = (text or "").lower()
    # Zone restriction: the title core may match inside a query-string
    # value, a JSON/form body, or a search-path segment — never inside
    # another title's path slug (".../sousou-no-frieren-2nd-season").
    zones: list[int] = []
    stripped = (text or "").lstrip()
    if stripped.startswith(("{", "[")):
        zones.append(0)
    elif "://" in (text or "") or (text or "").startswith("/"):
        qpos = (text or "").find("?")
        if qpos >= 0:
            zones.append(qpos)
        mseg = re.search(r"(?i)/(?:search|find|browse)/", text or "")
        if mseg:
            zones.append(mseg.start())
    else:
        zones.append(0)
    for form in (core, slugify(core).replace(" ", "-"), slugify(core).replace(" ", "+")):
        for zstart in zones:
            idx = low.find(form.lower(), zstart)
            if idx >= 0:
                return (idx, idx + len(form), "plus")
    return None


def _html_items(payload: Any, depth: int = 0) -> list[dict[str, Any]]:
    """Anchors mined from HTML string values in a JSON payload
    (AJAX fragment APIs return result HTML inside JSON)."""
    out: list[dict[str, Any]] = []
    if depth > 6:
        return out
    if isinstance(payload, str):
        if "<a" in payload.lower():
            for m in re.finditer(r"(?is)<a[^>]+href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", payload):
                txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(2))).strip()
                if txt:
                    out.append({"title": txt[:90], "id": "", "url": m.group(1), "slug": ""})
    elif isinstance(payload, dict):
        for v in payload.values():
            out += _html_items(v, depth + 1)
    elif isinstance(payload, list):
        for v in payload[:30]:
            out += _html_items(v, depth + 1)
    return out


def _items_of(payload: Any) -> list[dict[str, Any]]:
    """Title items from a search payload: grammar extractor first,
    then raw-item normalization (GraphQL-style nesting, title dicts),
    then HTML-fragment anchors."""
    items = gram._json_items(payload)
    if items:
        return items
    raw = _raw_items(payload)
    if raw:
        out = []
        seen = set()
        for r in raw:
            t = r.get("title") or r.get("name") or ""
            if isinstance(t, dict):
                t = t.get("userPreferred") or t.get("english") or t.get("romaji") or t.get("native") or ""
            u = r.get("watch_uri") or r.get("url") or r.get("link") or r.get("href") or r.get("path") or r.get("permalink") or ""
            key = (str(t), str(u))
            if str(t) and key not in seen:
                seen.add(key)
                out.append({"title": str(t), "id": str(r.get("id") or r.get("anilist_id") or r.get("anime_id") or ""),
                            "url": str(u), "slug": str(r.get("slug") or "")})
        if out:
            return out
    return _html_items(payload)


def _derive(snap: dict[str, Any]) -> dict[str, Any] | None:
    query = snap["query"]
    chosen_url = snap["chosen_url"]
    _, known_id = gram._abstract_id(chosen_url, "")
    slug = ""
    seg = (urllib.parse.urlsplit(chosen_url).path or "").rstrip("/").rsplit("/", 1)[-1]
    if seg and not seg.isdigit():
        slug = seg
    if not known_id:
        m = re.search(r"-(\d{2,})$", seg)
        if m:
            known_id = m.group(1)
    ep = _episode_of(snap.get("page_url") or chosen_url)
    known = {"q": query, "id": known_id, "slug": slug, "ep": ep}
    id_candidates: list[tuple[str, str]] = []
    if known_id:
        id_candidates.append(("", known_id))
    evidence = set(snap.get("cand_urls") or []) | set(snap.get("embed_urls") or [])
    qlow = re.sub(r"\s+episode\s+\d+.*$", "", query.lower()).strip() or query.lower()

    search_entry: dict[str, Any] | None = None
    stream_entry: dict[str, Any] | None = None
    search_req_url = ""

    for rec in snap["bodies"]:
        req = rec["request"]
        if not req:
            continue
        body = rec["body"]
        # --- search candidate: JSON items about this query
        payload = None
        try:
            payload = json.loads(body.decode("utf-8", "replace"))
        except Exception:
            payload = None
        if payload is None:
            # SPA shells embed their data as JSON in <script> blobs.
            try:
                _txt = body.decode("utf-8", "replace")
                for _m in re.finditer(r"(?is)<script[^>]+(?:application/json|__NEXT_DATA__)[^>]*>(.*?)</script>", _txt):
                    try:
                        _cand = json.loads(_m.group(1).strip())
                    except Exception:
                        continue
                    if isinstance(_cand, (dict, list)):
                        payload = _cand
                        break
            except Exception:
                payload = None
        if payload is not None and search_entry is None:
            raw_match = _match_raw(payload, query, snap.get("chosen_title") or "")
            if raw_match is not None:
                for k, v in _id_candidates(raw_match):
                    if all(v != vv for _kk, vv in id_candidates):
                        id_candidates.append((k, v))
            items = _items_of(payload)
            if items and any(_title_matches(query, it["title"] or "")
                             or qlow in (it["title"] or "").lower()
                             or (known_id and it["id"] == known_id) for it in items):
                target = req["url"] or rec["url"]
                span = _q_span(target, query)
                url_t = (target[: span[0]] + "{q}" + target[span[1]:]) if span else None
                style = span[2] if span else "plus"
                body_t = ""
                if req["post_data"]:
                    bspan = _q_span(req["post_data"], query)
                    if bspan:
                        body_t = req["post_data"][: bspan[0]] + "{q}" + req["post_data"][bspan[1]:]
                        style = bspan[2]
                        if url_t is None:
                            url_t = target.split("?")[0]
                if url_t:
                    search_entry = {
                        "method": req["method"], "url": _drop_volatile(url_t),
                        "body": body_t, "encoding": style,
                        "content_type": req["content_type"],
                    }
                    search_req_url = req["url"] or rec["url"]
        # --- stream-step candidate: JSON carrying a stream/embed URL,
        #     requested with our id/slug/episode in URL or body.
        if payload is not None and stream_entry is None:
            req_text = (req["url"] or "") + "\n" + (req["post_data"] or "")
            hit_key = ""
            hit_val = ""
            for cand_key, cand_val in id_candidates:
                if cand_val.isdigit():
                    hit = re.search(r"(?<![0-9])" + re.escape(cand_val) + r"(?![0-9])", req_text)
                else:
                    hit = cand_val in req_text
                if hit:
                    hit_key, hit_val = cand_key, cand_val
                    break
            hits_id = bool(hit_val)
            hits_slug = bool(slug and slug in req_text)
            m_ep = re.search(r"(?<![\d])" + re.escape(ep) + r"(?![\d])", req_text) if ep != "1" else None
            if hits_id or hits_slug or m_ep:
                found = find_stream_url(payload, evidence)
                if found:
                    path, _url = found
                    abs_known = dict(known)
                    if hit_val:
                        abs_known["id"] = hit_val
                    stream_entry = {
                        "method": req["method"],
                        "url": _drop_volatile(_abstract_values(req["url"] or rec["url"], abs_known)),
                        "body": _abstract_values(req["post_data"], abs_known),
                        "encoding": "plus",
                        "content_type": req["content_type"],
                        "path": path,
                        "id_key": hit_key,
                        "id_value": hit_val,
                    }
        if payload is None and stream_entry is None:
            # HTML stream step: the response body itself carries a known
            # candidate URL (player/embed page HTML).
            req_text_h = (req["url"] or "") + "\n" + (req["post_data"] or "")
            hit_h = ""
            for cand_key, cand_val in id_candidates:
                if cand_val and cand_val in req_text_h:
                    hit_h = cand_val
                    break
            if hit_h or (slug and slug in req_text_h):
                htxt = body.decode("utf-8", "replace")
                for cand_url in evidence:
                    if not cand_url or cand_url not in htxt:
                        continue
                    if cand_url == (req["url"] or rec["url"]):
                        continue
                    # The watch page's own links (posters, rails) are
                    # not a stream step: only a cross-host embed or a
                    # direct media URL in the body counts as evidence.
                    if url_domain(cand_url) == snap["host"] and not re.search(r"(?i)\.(m3u8|mp4)(\?|$)", cand_url):
                        continue
                    if True:
                        abs_known_h = dict(known)
                        if hit_h:
                            abs_known_h["id"] = hit_h
                        stream_entry = {
                            "method": req["method"],
                            "url": _drop_volatile(_abstract_values(req["url"] or rec["url"], abs_known_h)),
                            "body": _abstract_values(req["post_data"], abs_known_h),
                            "encoding": "plus",
                            "content_type": req["content_type"],
                            "html": True,
                            "host": urllib.parse.urlsplit(cand_url).netloc,
                            "id_value": hit_h,
                        }
                        break
        if search_entry and stream_entry:
            break

    # SSR search fallback: a document request whose URL carried the query.
    # (HTML bodies are not captured by the recorder, so look at the
    # request list, not just responses with bodies.)
    if search_entry is None:
        doc_reqs = list(snap.get("requests") or [])
        for rec in snap["bodies"]:
            if rec.get("request"):
                doc_reqs.append(rec["request"])
        ssr_cands = []
        for req in doc_reqs:
            if req.get("resource_type") != "document":
                continue
            target = req.get("url") or ""
            span = _q_span(target, query)
            if span:
                in_query = "?" in target[: span[0]] or "&" in target[: span[0]]
                if not in_query and not re.search(r"(?i)/(search|find|browse)(/|$)", urllib.parse.urlsplit(target).path or ""):
                    continue
                ssr_cands.append((0 if in_query else 1, 0 if span[2] in ("plus", "pct") else 1, target, span))
        ssr_cands.sort(key=lambda x: (x[0], x[1]))
        if ssr_cands:
            _prio, _eprio, target, span = ssr_cands[0]
            search_entry = {
                "method": "GET",
                "url": _drop_volatile(target[: span[0]] + "{q}" + target[span[1]:]),
                "body": "", "encoding": span[2] if span[2] in ("plus", "pct") else "plus", "content_type": "",
            }

    if search_entry is None and stream_entry is None:
        return None

    watch_t = ""
    if chosen_url:
        abstracted, _ = gram._abstract_id(chosen_url, known_id)
        watch_t = gram._abstract_slug(abstracted, snap.get("chosen_title") or query)
    embed_t = ""
    for u in snap.get("embed_urls") or []:
        abstracted = gram._abstract_embed(u, known_id)
        if "{id}" in abstracted:
            embed_t = abstracted
            break
        abs2 = _drop_volatile(_abstract_values(u, known))
        if "{slug}" in abs2 or "{id}" in abs2:
            embed_t = abs2
            break

    def _opaque_seg(u: str) -> bool:
        for seg in re.split(r"[/_?&=.]", u or ""):
            if "{" in seg or len(seg) < 16 or "-" in seg:
                continue
            if (any(c.isdigit() for c in seg) and any(c.isalpha() for c in seg)
                    and any(c.isupper() for c in seg) and any(c.islower() for c in seg)):
                return True
        return False

    if stream_entry and _opaque_seg(stream_entry.get("url") or ""):
        stream_entry = None
    if watch_t and _opaque_seg(watch_t):
        watch_t = ""

    return {
        "host": snap["host"],
        "search": search_entry,
        "stream": stream_entry,
        "watch": watch_t,
        "embed": embed_t,
        "known_id": known_id,
        "slug": slug,
        "ep": ep,
        "id_key": (stream_entry or {}).get("id_key", ""),
        "id_value": (stream_entry or {}).get("id_value", "") or known_id,
    }


async def _request(method: str, url: str, body: str, content_type: str, ref: str):
    headers = {"User-Agent": UA, "Accept": "application/json,text/html;q=0.8,*/*;q=0.5", "Referer": ref}
    data = None
    if (method or "GET").upper() == "POST":
        if content_type:
            headers["Content-Type"] = content_type.split(";")[0]
        data = (body or "").encode()
    return await http_fetch(url, headers=headers, method=(method or "GET").upper(),
                            timeout=10.0, max_bytes=2_500_000, data=data)


async def _validate(derived: dict[str, Any], snap: dict[str, Any]) -> bool:
    """Replay the derived templates over plain HTTPS; persist only on proof."""
    host = derived["host"]
    origin = f"https://{host}"
    known = {"q": snap["query"], "id": derived.get("id_value") or derived.get("known_id") or "",
             "slug": derived.get("slug") or "", "ep": derived.get("ep") or "1", "season": 1}
    item_id = known["id"]
    item_slug = known["slug"]
    search_url = ""
    if derived.get("search"):
        se = derived["search"]
        search_url = _fill(se["url"], known, se.get("encoding") or "plus")
        try:
            resp = await _request(se["method"], search_url, _fill(se.get("body") or "", known, se.get("encoding") or "plus"),
                                   se.get("content_type") or "", origin + "/")
        except Exception as exc:
            print(f"[apilearn] {host}: search replay error {type(exc).__name__}: {exc} url={search_url[:130]}", flush=True)
            return False
        if not resp.ok or not resp.body:
            print(f"[apilearn] {host}: search replay http={resp.status} len={len(resp.body or b'')} url={search_url[:130]}", flush=True)
            return False
        text = resp.text()
        ok = False
        strong = False
        try:
            payload = json.loads(text)
            items = _items_of(payload)
            for it in items:
                if item_id and it.get("id") == item_id:
                    ok = True
                    strong = True
                    break
                if derived.get("slug") and derived["slug"] in (it.get("url") or ""):
                    ok = True
                    strong = True
                    break
                if snap.get("chosen_title") and (it.get("title") or "").lower() == snap["chosen_title"].lower():
                    ok = True
                    strong = True
                    break
            if not ok:
                for it in items:
                    if _title_matches(snap["query"], it.get("title") or ""):
                        strong = True
                        break
        except Exception:
            payload = None
        if not ok:
            # SSR HTML search: require an anchor whose href carries the
            # chosen slug AND whose text (or the slug itself) actually
            # matches the query title — a slug merely appearing somewhere
            # in a shell page (related rails, widgets) proves nothing.
            slug = (derived.get("slug") or "").lower()
            for m in re.finditer(r'(?is)<a[^>]+href=[\"\']([^\"\']+)[\"\'][^>]*>(.*?)</a>', text):
                href = m.group(1).lower()
                if slug and slug not in href:
                    continue
                atxt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(2))).strip()
                if _title_matches(snap["query"], atxt) or _title_matches(snap["query"], slug.replace("-", " ")):
                    ok = True
                    strong = True
                    break
        derived["_strong_search"] = strong
        print(f"[apilearn] {host}: search replay ok={ok} strong={strong} url={search_url[:110]}", flush=True)
        if not ok:
            return False
    if derived.get("stream"):
        ste = derived["stream"]
        surl = _fill(ste["url"], known)
        try:
            resp = await _request(ste["method"], surl, _fill(ste.get("body") or "", known),
                                   ste.get("content_type") or "", origin + "/")
        except Exception:
            resp = None
        if ste.get("html"):
            _found_h = False
            if resp is not None and resp.ok and resp.body:
                _txt_h = resp.text()
                for _u in re.findall(r"https?://[^\s\"'<>]+\.(?:m3u8|mp4)(?:\?[^\s\"'<>]*)?", _txt_h):
                    if not ste.get("host") or urllib.parse.urlsplit(_u).netloc == ste["host"]:
                        _found_h = True
                        break
                if not _found_h:
                    # An embed iframe is a found stream step too: the
                    # replay path resolves it to media next.
                    for _u in re.findall(r"(?is)<(?:iframe|embed)[^>]+src=[\"']([^\"']+)[\"']", _txt_h):
                        if re.search(r"(?i)embed|player|watch|stream", _u):
                            _found_h = True
                            break
            if _found_h:
                return True
            if derived.get("_strong_search"):
                print(f"[apilearn] {host}: html stream replay failed; keeping strong search+watch entry", flush=True)
                derived["stream"] = None
                return True
            print(f"[apilearn] {host}: html stream replay failed; not persisting", flush=True)
            return False
        payload = None
        if resp is not None and resp.ok and resp.body:
            try:
                payload = json.loads(resp.text())
            except Exception:
                payload = None
        if payload is None:
            if derived.get("_strong_search"):
                print(f"[apilearn] {host}: stream replay failed; keeping strong search+watch entry", flush=True)
                derived["stream"] = None
                return True
            print(f"[apilearn] {host}: stream replay failed; not persisting search-only entry", flush=True)
            return False
        found = find_stream_url(payload, set(snap.get("cand_urls") or []))
        # The stored path must still resolve (or the generic scan finds a URL).
        by_path = extract_path(payload, ste.get("path") or "")
        if not (isinstance(by_path, str) and by_path.startswith("http")) and not found:
            # Stream step not replayable plain (session/token-bound).
            # A search-only entry picks titles by fuzzy score alone and
            # demonstrably returns wrong shows — never persist it.
            if derived.get("_strong_search"):
                print(f"[apilearn] {host}: stream replay unproven; keeping strong search+watch entry", flush=True)
                derived["stream"] = None
                return True
            print(f"[apilearn] {host}: stream replay unproven; not persisting", flush=True)
            return False
    return bool(derived.get("stream") or derived.get("_strong_search"))


async def _home_search_template(origin: str) -> dict[str, Any] | None:
    """Derive a search template from the homepage's own search form
    (WordPress-style ?s= forms and friends)."""
    try:
        resp = await _request("GET", origin + "/", "", "", origin + "/")
    except Exception:
        return None
    if not resp.ok or not resp.body:
        return None
    text = resp.text()
    m = re.search(r"(?is)<form[^>]+action=[\"']([^\"']+)[\"'][^>]*>(.*?)</form>", text)
    if not m:
        return None
    pm = re.search(r"(?i)<input[^>]+name=[\"'](q|keyword|query|s|search)[\"']", m.group(2))
    if not pm:
        return None
    action = urllib.parse.urljoin(origin + "/", m.group(1))
    sep = "&" if "?" in action else "?"
    return {"method": "GET", "url": f"{action}{sep}{pm.group(1)}={{q}}",
            "body": "", "encoding": "plus", "content_type": ""}


async def learn_async(snap: dict[str, Any] | None) -> bool:
    """Derive + validate + persist a learned adapter for snap['host']."""
    if not snap:
        return False
    host = snap["host"]
    existing = get(host)
    if existing and int(existing.get("ok") or 0) > 0 and int(existing.get("fails") or 0) == 0:
        return False  # already validated and healthy
    try:
        derived = _derive(snap)
    except Exception as exc:
        print(f"[apilearn] {host}: derive error {type(exc).__name__}: {exc}", flush=True)
        return False
    if not derived or not (derived.get("search") or derived.get("stream")):
        print(f"[apilearn] {host}: nothing derivable (search={bool(derived and derived.get('search'))} stream={bool(derived and derived.get('stream'))})", flush=True)
        return False

    async def _try_validate(d: dict[str, Any]) -> bool:
        print(f"[apilearn] {host}: derived search={((d.get('search') or {}).get('url') or '')[:130]} stream={((d.get('stream') or {}).get('url') or '')[:130]} watch={(d.get('watch') or '')[:110]}", flush=True)
        try:
            return await asyncio.wait_for(_validate(d, snap), timeout=30.0)
        except Exception as exc:
            print(f"[apilearn] {host}: validation error {type(exc).__name__}: {exc}", flush=True)
            return False

    if not await _try_validate(derived):
        # Recorder-derived search may be a redirect artifact; retry
        # with the homepage's own search form template.
        home_t = await _home_search_template(f"https://{host}")
        if home_t and (derived.get("search") or {}).get("url") != home_t["url"]:
            retry = dict(derived)
            retry["search"] = home_t
            print(f"[apilearn] {host}: retrying with homepage-form search {home_t['url'][:130]}", flush=True)
            if await _try_validate(retry):
                derived = retry
            else:
                print(f"[apilearn] {host}: validation replay failed", flush=True)
                return False
        else:
            print(f"[apilearn] {host}: validation replay failed", flush=True)
            return False
    if not (derived.get("stream") or derived.get("_strong_search")):
        print(f"[apilearn] {host}: no proven stream template and no strong search; not persisting", flush=True)
        return False
    data = load_all()
    entry = data.get(host) if isinstance(data.get(host), dict) else {}
    if derived.get("search"):
        entry["search"] = derived["search"]
    if derived.get("stream"):
        entry["stream"] = derived["stream"]
    if derived.get("watch"):
        entry["watch"] = derived["watch"]
    if derived.get("embed"):
        entry["embed"] = derived["embed"]
    entry["fails"] = 0
    entry["ok"] = int(entry.get("ok") or 0) + 1
    entry["learned_at"] = time.time()
    data[host] = entry
    _save(data)
    print(f"[apilearn] {host}: learned adapter persisted (search={'yes' if derived.get('search') else 'no'}, stream={'yes' if derived.get('stream') else 'no'})", flush=True)
    return True


# --------------------------------------------------------------------------- #
# Runtime replay
# --------------------------------------------------------------------------- #

async def try_learned(pipe: Any, result: Any, resolver: Any, session: Any = None, recorder: Any = None,
                      extractor: Any = None, page: Any = None, run_mark: Any = None) -> bool:
    from . import api_first

    opts = pipe.options
    if not opts.site or not opts.query or opts.episodes:
        return False
    _o, host = api_first._origin(pipe)
    entry = get(host)
    if not entry:
        return False
    origin = f"https://{host}"
    title_q, ep = api_first.split_episode(opts.query or "")
    known: dict[str, Any] = {"ep": ep, "season": 1, "q": title_q}
    watch_url = ""
    item: dict[str, Any] = {}
    try:
        if entry.get("search"):
            se = entry["search"]
            surl = _fill(se["url"], known, se.get("encoding") or "plus")
            resp = await _request(se["method"], surl,
                                  _fill(se.get("body") or "", known, se.get("encoding") or "plus"),
                                  se.get("content_type") or "", origin + "/")
            if not resp.ok or not resp.body:
                raise ValueError("search replay failed")
            text = resp.text()
            items: list[dict[str, Any]] = []
            try:
                items = _items_of(json.loads(text))
            except Exception:
                items = []
            cands = []
            for i, it in enumerate(items):
                cands.append((it.get("url") or "", it.get("title") or "", i))
                if it.get("url"):
                    known.setdefault("slug", urllib.parse.urlsplit(it["url"]).path.rstrip("/").rsplit("/", 1)[-1])
            pick = api_first._pick(title_q, cands, host) if cands else None
            if pick is None and items:
                scored = []
                for i, it in enumerate(items):
                    s = score_result(title_q, title=it.get("title") or "", snippet="",
                                     url=it.get("url") or it.get("slug") or "", position=i, site_domain=host)
                    scored.append((s.score, it))
                scored.sort(key=lambda x: -x[0])
                if scored and scored[0][0] >= 1.0:
                    it = scored[0][1]
                    pick = (it.get("url") or "", it.get("title") or title_q, scored[0][0])
                    item = it
            if pick is None and not items:
                # SSR search page: mine anchors.
                anchors = []
                for idx, m in enumerate(re.finditer(r"(?is)<a[^>]+href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", text)):
                    href = urllib.parse.urljoin(resp.url or surl, m.group(1))
                    if href.split("#")[0] == surl.split("#")[0]:
                        continue
                    txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(2))).strip()
                    if not txt:
                        txt = re.sub(r"[-_]", " ", href.rstrip("/").rsplit("/", 1)[-1])
                    anchors.append((href, txt[:90], idx))
                pick = api_first._pick(title_q, anchors, host)
                if pick is None:
                    # Search results rendered by JS are absent from the
                    # plain-HTTP HTML, but the site's own sitemap (via
                    # robots.txt / standard locations) still names the
                    # real watch URL.  Prefer the exact episode number.
                    try:
                        from .sitemap import find_sitemap_urls as _find_sm

                        _hits = await _find_sm(origin, title_q, timeout=6.0, limit=20)
                    except Exception:
                        _hits = []
                    _best_sm = None
                    for _sc, _u in _hits:
                        _m = re.search(r"(?i)episode[-_ ]?0*(\d+)", _u)
                        _epn = int(_m.group(1)) if _m else None
                        _rank = (0 if _epn == ep else 1 if _epn is None else 2, -_sc)
                        if _best_sm is None or _rank < _best_sm[0]:
                            _seg = urllib.parse.urlsplit(_u).path.rstrip("/").rsplit("/", 1)[-1]
                            _best_sm = (_rank, (_u, re.sub(r"[-_]", " ", _seg), 2.0))
                    if _best_sm is not None:
                        pick = _best_sm[1]
            if pick is None:
                raise ValueError("no item picked")
            if not _title_matches(title_q, pick[1] or ""):
                raise ValueError(f"picked title {pick[1]!r} does not match query {title_q!r}")
            watch_url, name, score = pick
            if not item:
                for it in items:
                    if (it.get("url") or "") == watch_url:
                        item = it
                        break
            known["id"] = item.get("id") or known.get("id") or ""
            known["slug"] = item.get("slug") or known.get("slug") or ""
            # Prefer the raw field the stream template was learned with
            # (e.g. anilist_id), falling back to any numeric id field.
            try:
                raw_payload = json.loads(text)
            except Exception:
                raw_payload = None
            if raw_payload is not None:
                raw_match = _match_raw(raw_payload, title_q, name)
                if raw_match is not None:
                    id_key = (entry.get("stream") or {}).get("id_key") or ""
                    chosen_id = ""
                    if id_key and raw_match.get(id_key) not in (None, ""):
                        chosen_id = str(raw_match[id_key])
                    if not chosen_id:
                        for _k, v in _id_candidates(raw_match):
                            if v.isdigit():
                                chosen_id = v
                                break
                    if chosen_id:
                        known["id"] = chosen_id
            if not watch_url and entry.get("watch"):
                watch_url = _fill(entry["watch"], known)
            if not watch_url:
                raise ValueError("no watch url")
        elif entry.get("watch"):
            watch_url = _fill(entry["watch"], known)
            name = title_q
            score = 1.5
        else:
            return False

        if entry.get("stream"):
            ste = entry["stream"]
            surl = _fill(ste["url"], known)
            resp = await _request(ste["method"], surl, _fill(ste.get("body") or "", known),
                                  ste.get("content_type") or "", watch_url or (origin + "/"))
            if not resp.ok or not resp.body:
                raise ValueError("stream replay failed")
            if ste.get("html"):
                _txt_h = resp.text()
                _cands_h = re.findall(r"https?://[^\s\"'<>]+\.(?:m3u8|mp4)(?:\?[^\s\"'<>]*)?", _txt_h)
                url = next((u for u in _cands_h if not ste.get("host") or urllib.parse.urlsplit(u).netloc == ste["host"]), _cands_h[0] if _cands_h else "")
                if not url:
                    _emb_h = [u for u in re.findall(r"(?is)<(?:iframe|embed)[^>]+src=[\"']([^\"']+)[\"']", _txt_h)
                              if re.search(r"(?i)embed|player|watch|stream", u)]
                    url = _emb_h[0] if _emb_h else "" 
            else:
                payload = json.loads(resp.text())
                by_path = extract_path(payload, ste.get("path") or "")
                url = by_path if isinstance(by_path, str) and by_path.startswith("http") else None
                if not url:
                    found = find_stream_url(payload)
                    url = found[1] if found else ""
            if not url.startswith("http"):
                raise ValueError("no stream url in response")
            from .classify import kind_from_url

            if kind_from_url(url).is_direct_media:
                api_first._add_candidate(result, MediaCandidate(
                    url=url, kind=kind_from_url(url), source="api-learned", confidence=0.9,
                    ctx=HttpContext(user_agent=UA, referer=watch_url),
                    meta={"via": "api-learned"},
                ))
                result.chosen = SearchResult(url=watch_url, title=name, score=score, position=0)
                result.page_url = watch_url
            else:
                await api_first._embed_finish(pipe, result, resolver, session, recorder, extractor,
                                              page, run_mark, url, watch_url, name, score, surl)
            record_result(host, True)
            pipe._log(f"api-learned {host} stream replay succeeded")
            return True

        live = await pipe._http_shortcut(watch_url, origin + "/", resolver)
        if live:
            for c in live:
                api_first._add_candidate(result, c)
            result.chosen = SearchResult(url=watch_url, title=name, score=score, position=0)
            result.page_url = watch_url
            record_result(host, True)
            pipe._log(f"api-learned {host} shortcut succeeded")
            return True
        # Shortcut missed (embed is JS-injected): escalate to the
        # browser direct attempt on the learned watch URL, exactly
        # like the generic Tier-1b path does.
        if session is not None and recorder is not None and extractor is not None:
            def _has_media() -> bool:
                try:
                    from .classify import kind_from_url as _kfu

                    return any(_kfu(c.url).is_direct_media for c in (result.candidates or []))
                except Exception:
                    return False

            direct = False
            try:
                direct = await api_first._intercept_media(pipe, result, session, recorder, page, watch_url)
            except Exception:
                direct = False
            if direct and not _has_media():
                # e.g. a JS bundle from the resource timeline got picked
                # up as the "stream" — not playable media, keep trying.
                direct = False
            if not direct and entry.get("embed"):
                try:
                    emb = _fill(entry["embed"], known)
                    if emb.startswith("http") and "{" not in emb:
                        await api_first._embed_finish(
                            pipe, result, resolver, session, recorder, extractor, page, run_mark,
                            emb, watch_url, name, score, watch_url, watch_first=False, lean=True)
                        direct = _has_media()
                except Exception:
                    direct = False
            if not direct:
                try:
                    direct = await pipe._attempt_direct_url(
                        session, recorder, extractor, page, result, resolver, watch_url,
                        run_mark if run_mark is not None else recorder.network_mark(),
                    )
                except Exception:
                    direct = False
            if direct and not _has_media():
                direct = False
            if direct:
                if result.chosen is None:
                    result.chosen = SearchResult(url=watch_url, title=name, score=score, position=0)
                result.page_url = watch_url
                record_result(host, True)
                pipe._log(f"api-learned {host} watch direct attempt succeeded")
                return True
        if entry.get("embed"):
            embed_url = _fill(entry["embed"], known)
            if embed_url.startswith("http"):
                await api_first._embed_finish(pipe, result, resolver, session, recorder, extractor,
                                              page, run_mark, embed_url, watch_url, name, score, watch_url)
                record_result(host, True)
                return True
        raise ValueError("shortcut found no media")
    except Exception as exc:
        record_result(host, False)
        pipe._log(f"api-learned {host} failed: {type(exc).__name__}: {exc}")
        return False
