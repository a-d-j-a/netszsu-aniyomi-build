"""Cinemeta (Stremio) catalogue client for real movies & TV series.

Free, keyless JSON API backing the Stremio add-on catalogue.  Used for
title search and detail/episodes in Movies & Shows mode, where TVmaze
covers series and (via the iTunes chart) movies need a searchable
catalogue.  Items are normalised to the common UI shape; ids are the
IMDb ids prefixed with ``cm`` (``cmtt0816692``) so they cannot collide
with AniList numeric ids or TVmaze ``tv`` ids.
"""

from __future__ import annotations

import datetime
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

API = "https://v3-cinemeta.strem.io"


def _cache_path() -> Path:
    base = Path.home() / ".cache" / "mediafinder"
    base.mkdir(parents=True, exist_ok=True)
    return base / "cinemeta.json"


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
        headers={"User-Agent": "mediafinder/1.0", "Accept": "application/json"},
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


def _year(value: Any) -> int | None:
    text = str(value or "")
    return int(text[:4]) if text[:4].isdigit() else None


def normalise_meta(meta: Any, today: str | None = None) -> dict[str, Any]:
    """One Cinemeta catalogue entry (list or detail shape) to UI shape."""
    if not isinstance(meta, dict) or not meta.get("id"):
        return {}
    mtype = str(meta.get("type") or "series")
    is_movie = mtype == "movie"
    rating = meta.get("imdbRating")
    try:
        score = int(round(float(rating) * 10)) if rating is not None else None
    except (TypeError, ValueError):
        score = None
    item: dict[str, Any] = {
        "id": "cm" + str(meta["id"]),
        "cmId": str(meta["id"]),
        "title": meta.get("name") or "Unknown",
        "romaji": "",
        "native": "",
        "english": meta.get("name") or "",
        "cover": meta.get("poster") or "",
        "color": "",
        "banner": meta.get("background") or "",
        "episodes": 0,
        "airedEpisodes": 0,
        "nextEpisode": None,
        "description": (meta.get("description") or "").strip(),
        "genres": meta.get("genres") or [],
        "score": score,
        "popularity": 0,
        "format": "MOVIE" if is_movie else "TV",
        "status": "FINISHED" if is_movie else "",
        "year": _year(meta.get("releaseYear") or meta.get("released") or meta.get("releaseInfo")),
        "season": None,
        "synonyms": [],
        "link": f"https://www.imdb.com/title/{meta['id']}/",
    }
    videos = meta.get("videos")
    if isinstance(videos, list) and videos:
        today_str = today or datetime.date.today().isoformat()
        numbered = [
            v for v in videos
            if isinstance(v, dict) and int(v.get("season") or 0) >= 1
        ]
        aired = [
            v for v in numbered
            if v.get("released") and str(v["released"])[:10] <= today_str
        ]
        item["episodes"] = len(numbered)
        item["airedEpisodes"] = len(aired)
        item["nextEpisode"] = len(aired) + 1 if len(aired) < len(numbered) else None
        item["status"] = "RELEASING" if len(aired) < len(numbered) else "FINISHED"
        item["episodesList"] = [
            {
                "season": v.get("season"),
                "number": v.get("episode") if v.get("episode") is not None else v.get("number"),
                "name": v.get("name") or v.get("title") or "",
                "airdate": str(v.get("released") or v.get("firstAired") or "")[:10],
                "runtime": None,
            }
            for v in numbered
        ]
    return item


def _metas(data: Any) -> list[dict[str, Any]]:
    metas = data.get("metas") if isinstance(data, dict) else None
    if not isinstance(metas, list):
        return []
    return [normalise_meta(m) for m in metas if isinstance(m, dict) and m.get("name")]


def top(mtype: str = "movie", limit: int = 25) -> list[dict[str, Any]]:
    kind = "movie" if str(mtype).lower() == "movie" else "series"
    data = _get(f"{API}/catalog/{kind}/top.json?skip=0", ttl=86400)
    return _metas(data)[: max(1, min(limit, 30))]


def search(query: str, mtype: str = "movie", limit: int = 20) -> list[dict[str, Any]]:
    q = (query or "").strip()
    if not q:
        return []
    kind = "movie" if str(mtype).lower() == "movie" else "series"
    # The public instance ignores ?search= query params (it returns the
    # chart); the Stremio-protocol path form actually filters.
    url = f"{API}/catalog/{kind}/top/search=" + urllib.parse.quote(q, safe="") + ".json"
    data = _get(url, ttl=3600)
    return _metas(data)[: max(1, min(limit, 30))]


def by_id(raw_id: Any) -> dict[str, Any]:
    text = str(raw_id or "")
    imdb_id = text[2:] if text.startswith("cm") else text
    if not imdb_id.startswith("tt"):
        return {}
    # The meta type is needed for the URL; series and movie namespaces
    # are disjoint, so try series first (most carry videos), then movie.
    for mtype in ("series", "movie"):
        data = _get(f"{API}/meta/{mtype}/{urllib.parse.quote(imdb_id)}.json", ttl=86400)
        meta = data.get("meta") if isinstance(data, dict) else None
        if isinstance(meta, dict) and meta.get("id"):
            return normalise_meta(meta)
    return {}
