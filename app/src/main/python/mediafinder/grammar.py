"""Learned per-host HTTP resolution templates ("site grammars").

The first time a title is resolved through the full browser pipeline on
a site, the run's network traffic usually reveals the site's own JSON
search API (the request that carried the query, whose JSON response
carried the results) and the watch/embed URL shapes.  Abstracting the
query and the title id out of those URLs gives a template that later
titles on the same host can resolve over plain HTTPS — no browser, no
SPA boot, no engagement ladder.  Anything the grammar can't resolve
falls straight back to the browser pipeline, and repeated failures
discard the grammar so a changed site layout re-learns cleanly.
"""

from __future__ import annotations

import json
import re
import time
import urllib.parse
from pathlib import Path
from typing import Any

from .util import normalize, slugify, url_domain

_LOCK_PATH = Path.home() / ".cache" / "mediafinder" / "grammars.json"


def _path() -> Path:
    _LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    return _LOCK_PATH


def load_all() -> dict[str, Any]:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def get(host: str) -> dict[str, Any] | None:
    entry = load_all().get(host)
    return entry if isinstance(entry, dict) else None


def _save(data: dict[str, Any]) -> None:
    try:
        _path().write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def record_failure(host: str) -> None:
    """Count a Tier-1 miss; drop the grammar after repeated misses."""
    if not host:
        return
    data = load_all()
    entry = data.get(host)
    if not isinstance(entry, dict):
        return
    entry["fails"] = int(entry.get("fails") or 0) + 1
    if entry["fails"] >= 3:
        data.pop(host, None)
    _save(data)


def record_success(host: str) -> None:
    if not host:
        return
    data = load_all()
    entry = data.get(host)
    if isinstance(entry, dict) and entry.get("fails"):
        entry["fails"] = 0
        _save(data)


# --------------------------------------------------------------------- #
# Template abstraction
# --------------------------------------------------------------------- #


def _find_query_span(text: str, query: str) -> tuple[int, int, str] | None:
    """Locate the query (in any common encoding) inside a URL/body."""
    if not text or not query:
        return None
    forms = [
        (urllib.parse.quote_plus(query), "plus"),
        (urllib.parse.quote(query, safe=""), "pct"),
        (query, "raw"),
        (slugify(query).replace(" ", "-"), "slug"),
        (slugify(query).replace(" ", "+"), "plus"),
    ]
    low = text.lower()
    for form, style in forms:
        if not form:
            continue
        idx = low.find(form.lower())
        if idx >= 0:
            return idx, idx + len(form), style
    return None


def _core_span(text: str, query: str):
    """Episode-stripped title-core span, zone-restricted like
    apilearn._q_span: query string, JSON/form body, or search path."""
    core = re.sub(r"(?i)\s*(?:episode|ep)\s*\d+.*$", "", query or "").strip()
    if not core or core == (query or ""):
        return None
    low = (text or "").lower()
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
    for form in (core, core.replace(" ", "+"), core.replace(" ", "-")):
        for zstart in zones:
            idx = low.find(form.lower(), zstart)
            if idx >= 0:
                return (idx, idx + len(form), "plus")
    return None


def _abstract_id(url: str, known_id: str) -> tuple[str, str]:
    """Replace the first plausible numeric id in a URL with {id}."""
    # ?id=12345 / &id=...
    m = re.search(r"([?&](?:id|tmdb_id|media_id|item_id)=)(\d{2,})", url)
    if m and (not known_id or m.group(2) == known_id or len(m.group(2)) >= 4):
        return url[: m.start(2)] + "{id}" + url[m.end(2):], m.group(2)
    # Path segments: /tv/1396/1/1, /movie/157336, /12345/
    parts = list(re.finditer(r"/(\d{2,})(?=[/?#]|$)", url))
    for match in parts:
        if known_id and match.group(1) != known_id:
            continue
        return url[: match.start(1)] + "{id}" + url[match.end(1):], match.group(1)
    if parts and not known_id:
        match = parts[0]
        return url[: match.start(1)] + "{id}" + url[match.end(1):], match.group(1)
    return url, known_id or ""


def _abstract_slug(url: str, title: str) -> str:
    slug = slugify(title or "").replace(" ", "-")
    if not slug:
        return url
    # Whole segment equal to the slug, or containing it.
    for match in re.finditer(r"[^/?&#]+", url):
        seg = match.group(0)
        if slug in seg.lower():
            return url[: match.start()] + "{slug}" + url[match.end():]
    return url


def _abstract_embed(url: str, known_id: str) -> str:
    """Abstract numeric path segments in an embed/API URL."""
    out = url
    # Drop volatile token params entirely — replaying a stale token is
    # worse than none (several providers mint a fresh one per embed
    # page load, and the bare endpoint often still answers).
    parsed = urllib.parse.urlsplit(out)
    if parsed.query:
        pairs = [
            (k, v) for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            if k.lower() not in ("token", "key", "expires", "signature", "auth", "t")
        ]
        out = urllib.parse.urlunsplit(
            (parsed.scheme, parsed.netloc, parsed.path,
             urllib.parse.urlencode(pairs), parsed.fragment)
        )
    # Query id first
    m = re.search(r"([?&](?:id|tmdb_id|media_id)=)(\d{2,})", out)
    if m:
        out = out[: m.start(2)] + "{id}" + out[m.end(2):]
        known_id = m.group(2)
    # Numeric path segments: first that equals the known id (or the
    # first numeric) becomes {id}; the next two become {season}/{ep}.
    counters = {"n": 0}

    def _repl(match: re.Match[str]) -> str:
        counters["n"] += 1
        if known_id and match.group(1) == known_id:
            return "/{id}"
        if counters["n"] == 1 and not known_id:
            return "/{id}"
        if counters["n"] == 1:
            return "/{id}"
        if counters["n"] == 2:
            return "/{season}"
        if counters["n"] == 3:
            return "/{ep}"
        return match.group(0)

    out = re.sub(r"/(\d{1,7})(?=[/?#]|$)", _repl, out)
    return out


def fill(template: str, **values: Any) -> str:
    out = template
    for key, value in values.items():
        out = out.replace("{" + key + "}", str(value))
    return out


# --------------------------------------------------------------------- #
# Learning
# --------------------------------------------------------------------- #


def _json_items(obj: Any, out: list[dict[str, Any]] | None = None, depth: int = 0) -> list[dict[str, Any]]:
    if out is None:
        out = []
    if depth > 8:
        return out
    if isinstance(obj, dict):
        title = obj.get("title") or obj.get("name") or obj.get("title_en") or obj.get("original_name") or obj.get("label")
        if isinstance(title, dict):
            title = title.get("english") or title.get("romaji") or title.get("native") or ""
        idv = obj.get("id")
        if idv is None:
            idv = obj.get("anime_id") or obj.get("anilist_id") or obj.get("_id") or ""
        urlv = obj.get("watch_uri") or obj.get("url") or obj.get("link") or obj.get("href") or obj.get("path") or obj.get("permalink")
        slug = obj.get("slug") or obj.get("anime_id") or ""
        if isinstance(title, str) and title and (idv is not None and idv != "" or urlv or slug):
            out.append({
                "title": title,
                "id": str(idv) if idv is not None else "",
                "url": str(urlv) if urlv else "",
                "slug": str(slug) if slug else "",
                "media_type": str(obj.get("media_type") or obj.get("type") or ""),
            })
        for value in obj.values():
            _json_items(value, out, depth + 1)
    elif isinstance(obj, list):
        for item in obj:
            _json_items(item, out, depth + 1)
    return out


def learn(result: Any, recorder: Any, query: str) -> bool:
    """Derive (or refresh) the grammar for a host from a finished run."""
    if not query:
        return False
    chosen = getattr(result, "chosen", None)
    page_url = getattr(result, "page_url", "") or ""
    chosen_url = (chosen.url if chosen else "") or page_url
    host = url_domain(page_url or chosen_url or "")
    if not host:
        site = getattr(result, "site", "") or ""
        host = url_domain(site)
    if not host:
        return False

    # The numeric id of the chosen title, when the watch URL exposes one.
    _, known_id = _abstract_id(chosen_url, "")

    search_entry: dict[str, Any] | None = None
    try:
        bodies = recorder.json_bodies()
    except Exception:
        bodies = []
    qlow = query.lower()
    for resp in bodies:
        req = getattr(resp, "request", None)
        if req is None:
            continue
        try:
            payload = json.loads((resp.body or b"").decode("utf-8", "replace"))
        except Exception:
            continue
        items = _json_items(payload)
        if not items:
            continue
        # The response must actually be about this query.
        if not any(qlow in (it["title"] or "").lower() or (it["id"] and it["id"] == known_id) for it in items):
            continue
        url_template: str | None = None
        style = "plus"
        target = req.url or ""
        span = _find_query_span(target, query) or _core_span(target, query)
        if span:
            s, e, style = span
            url_template = target[:s] + "{q}" + target[e:]
        body_template = ""
        post_data = getattr(req, "post_data", "") or ""
        if post_data:
            bspan = _find_query_span(post_data, query) or _core_span(post_data, query)
            if bspan:
                s, e, _style = bspan
                body_template = post_data[:s] + "{q}" + post_data[e:]
                if url_template is None:
                    # Query lives only in the body; keep the bare URL.
                    url_template = target.split("?")[0]
        elif url_template is None:
            continue
        search_entry = {
            "method": (getattr(req, "method", "GET") or "GET").upper(),
            "url": url_template,
            "body": body_template,
            "encoding": style,
            "content_type": (req.headers or {}).get("content-type", ""),
        }
        break

    watch_template = ""
    if chosen_url:
        abstracted, _ = _abstract_id(chosen_url, known_id)
        watch_template = _abstract_slug(abstracted, getattr(chosen, "title", "") or query)

    embed_template = ""
    api_template = ""
    embed_cands = [
        c for c in (getattr(result, "candidates", []) or [])
        if c.kind.value in ("iframe", "embed")
        and c.url.startswith(("http://", "https://"))
        and url_domain(c.url) != host
    ]
    # Prefer the embed whose URL actually contains the chosen title's
    # id — sidebars carry embeds for *other* titles.
    embed_cands.sort(key=lambda c: (known_id and known_id in c.url, c.confidence), reverse=True)
    if embed_cands:
        abstracted = _abstract_embed(embed_cands[0].url, known_id)
        if "{id}" in abstracted:
            embed_template = abstracted
    if not embed_template:
        for cand in getattr(result, "candidates", []) or []:
            api_url = (cand.meta or {}).get("api") if isinstance(cand.meta, dict) else None
            if api_url:
                api_template = _abstract_embed(str(api_url), known_id)
                break

    if not search_entry and not watch_template and not embed_template and not api_template:
        return False

    data = load_all()
    entry = data.get(host) if isinstance(data.get(host), dict) else {}
    if search_entry:
        entry["search"] = search_entry
    if watch_template:
        entry["watch"] = watch_template
    if embed_template:
        entry["embed"] = embed_template
    if api_template:
        entry["api"] = api_template
    entry["fails"] = 0
    entry["learned_at"] = time.time()
    data[host] = entry
    _save(data)
    return True


__all__ = ["load_all", "get", "learn", "record_failure", "record_success", "fill", "_json_items"]
