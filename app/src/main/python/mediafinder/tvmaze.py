"""TVmaze metadata client for the Movies & Shows (live-action) mode.

TVmaze is a free, keyless API for TV data.  Responses are normalised to
exactly the shape the AniList client produces, so the UI has one item
model regardless of which catalogue a title came from.  ``id`` values are
prefixed (``tv169``) so they can never collide with AniList's numeric ids
in the same caches/maps.

Like the AniList client, responses are cached on disk - metadata changes
rarely and the API rate-limits.
"""

from __future__ import annotations

import datetime
import html as html_module
import json
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

API = "https://api.tvmaze.com"


def _cache_path() -> Path:
    base = Path.home() / ".cache" / "mediafinder"
    base.mkdir(parents=True, exist_ok=True)
    return base / "tvmaze.json"


def _load_cache() -> dict[str, Any]:
    try:
        return json.loads(_cache_path().read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_cache(cache: dict[str, Any]) -> None:
    try:
        _cache_path().write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def _get(url: str, ttl: float = 3600.0) -> Any:
    cache = _load_cache()
    entry = cache.get(url)
    if isinstance(entry, dict) and time.time() - float(entry.get("ts", 0)) < ttl:
        return entry.get("data")
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": "mediafinder/1.0",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            data = json.loads(response.read().decode("utf-8"))
    except Exception:
        return None
    if data is None:
        return None
    cache[url] = {"ts": time.time(), "data": data}
    _save_cache(cache)
    return data


def _clean_summary(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    text = re.sub(r"<[^>]+>", " ", text)
    return html_module.unescape(text).strip()


def normalise(show: Any, episodes: Any = None, today: str | None = None) -> dict[str, Any]:
    """Trim a TVmaze show object to the UI's common item shape.

    ``episodes`` is the embedded episode list (only the by-id detail
    fetch asks for it); with it, aired/planned counts and the episode
    list itself are computed exactly the way the UI expects them:
    season >= 1 episodes with an airdate today or earlier have aired.
    """
    if not isinstance(show, dict) or not show.get("id"):
        return {}
    image = show.get("image") or {}
    premiered = str(show.get("premiered") or "")
    year = int(premiered[:4]) if premiered[:4].isdigit() else None
    rating = (show.get("rating") or {}).get("average")
    status_raw = str(show.get("status") or "")
    status = (
        "RELEASING" if status_raw == "Continuing"
        else "FINISHED" if status_raw == "Ended"
        else status_raw.upper()
    )
    item: dict[str, Any] = {
        "id": "tv" + str(show["id"]),
        "tvId": show["id"],
        "title": show.get("name") or "Unknown",
        "romaji": "",
        "native": "",
        "english": show.get("name") or "",
        "cover": image.get("original") or image.get("medium") or "",
        "color": "",
        "banner": "",
        "episodes": 0,
        "airedEpisodes": 0,
        "nextEpisode": None,
        "description": _clean_summary(show.get("summary")),
        "genres": show.get("genres") or [],
        "score": int(round(rating * 10)) if isinstance(rating, (int, float)) else None,
        "popularity": show.get("weight") or 0,
        "format": "TV",
        "status": status,
        "year": year,
        "season": premiered[:10] or None,
        "synonyms": show.get("aliases") or [],
    }
    if isinstance(episodes, list):
        today_str = today or datetime.date.today().isoformat()
        numbered = [
            ep for ep in episodes
            if isinstance(ep, dict) and int(ep.get("season") or 0) >= 1
        ]
        aired = [
            ep for ep in numbered
            if ep.get("airdate") and str(ep["airdate"]) <= today_str
        ]
        item["episodes"] = len(numbered)
        item["airedEpisodes"] = len(aired)
        item["nextEpisode"] = len(aired) + 1 if len(aired) < len(numbered) else None
        item["episodesList"] = [
            {
                "season": ep.get("season"),
                "number": ep.get("number"),
                "name": ep.get("name") or "",
                "airdate": ep.get("airdate") or "",
                "runtime": ep.get("runtime"),
            }
            for ep in numbered
        ]
    return item


def popular(limit: int = 12, page: int = 0) -> list[dict[str, Any]]:
    """Top-rated shows from one catalogue page (stable classics first)."""
    data = _get(API + f"/shows?page={max(0, min(page, 5))}", ttl=86400)
    if not isinstance(data, list):
        return []

    def _rating(show: Any) -> float:
        r = (show.get("rating") or {}).get("average") if isinstance(show, dict) else None
        return float(r) if isinstance(r, (int, float)) else 0.0

    ranked = sorted(
        (s for s in data if isinstance(s, dict) and s.get("name")),
        key=_rating,
        reverse=True,
    )
    return [normalise(s) for s in ranked[: max(1, min(limit, 30))]]


def schedule(limit: int = 12) -> list[dict[str, Any]]:
    """Shows airing today, in schedule order, de-duplicated."""
    data = _get(API + "/schedule", ttl=1800)
    if not isinstance(data, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[Any] = set()
    for entry in data:
        if not isinstance(entry, dict):
            continue
        show = (entry.get("_embedded") or {}).get("show") or {}
        sid = show.get("id")
        if not sid or sid in seen:
            continue
        seen.add(sid)
        out.append(normalise(show))
        if len(out) >= max(1, min(limit, 30)):
            break
    return out


def search(query: str, limit: int = 20) -> list[dict[str, Any]]:
    q = (query or "").strip()
    if not q:
        return []
    data = _get(API + "/search/shows?q=" + urllib.parse.quote(q), ttl=3600)
    if not isinstance(data, list):
        return []
    out: list[dict[str, Any]] = []
    for hit in data:
        show = hit.get("show") if isinstance(hit, dict) else None
        if isinstance(show, dict) and show.get("name"):
            out.append(normalise(show))
        if len(out) >= max(1, min(limit, 30)):
            break
    return out


def by_id(tv_id: Any) -> dict[str, Any]:
    try:
        numeric = int(str(tv_id).removeprefix("tv"))
    except (TypeError, ValueError):
        return {}
    data = _get(f"{API}/shows/{numeric}?embed[]=episodes", ttl=86400)
    if not isinstance(data, dict):
        return {}
    embedded = data.get("_embedded") or {}
    episodes = embedded.get("episodes") if isinstance(embedded, dict) else None
    return normalise(data, episodes if isinstance(episodes, list) else None)
