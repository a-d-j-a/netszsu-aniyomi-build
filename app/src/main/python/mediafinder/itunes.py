"""iTunes Search/RSS client for real movies & TV shows.

TVmaze (the other live-action source) is television only.  The iTunes
Search API is free and keyless and covers both feature films and TV
shows with artwork, descriptions and - for shows - per-episode data via
lookup.  Items are normalised to the same shape the AniList/TVmaze
clients produce; ids are prefixed ``it`` so they cannot collide with
AniList's numeric ids or TVmaze's ``tv`` ids in the UI's caches.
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

API = "https://itunes.apple.com"


def _cache_path() -> Path:
    base = Path.home() / ".cache" / "mediafinder"
    base.mkdir(parents=True, exist_ok=True)
    return base / "itunes.json"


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


def _clean(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    text = re.sub(r"<[^>]+>", " ", text)
    return html_module.unescape(text).strip()


def _artwork(url: Any) -> str:
    """Upscale an iTunes artwork URL from its 100px thumbnail."""
    if not isinstance(url, str):
        return ""
    return re.sub(r"/\d+x\d+bb\.(jpg|png)$", r"/600x600bb.\1", url)


def _year(date_text: Any) -> int | None:
    text = str(date_text or "")
    return int(text[:4]) if text[:4].isdigit() else None


def _base_item(numeric_id: Any) -> dict[str, Any]:
    return {
        "id": "it" + str(numeric_id),
        "itId": numeric_id,
        "romaji": "",
        "native": "",
        "english": "",
        "color": "",
        "banner": "",
        "episodes": 0,
        "airedEpisodes": 0,
        "nextEpisode": None,
        "popularity": 0,
        "season": None,
        "synonyms": [],
    }


def normalise_rss_entry(entry: Any, fmt: str) -> dict[str, Any]:
    """One entry from an iTunes RSS chart feed (top movies / top tv)."""
    if not isinstance(entry, dict):
        return {}
    try:
        numeric_id = entry["id"]["attributes"]["im:id"]
    except Exception:
        return {}
    title = ((entry.get("im:name") or {}).get("label") or "").strip()
    if not title:
        return {}
    images = entry.get("im:image") or []
    cover = ""
    if isinstance(images, list) and images:
        cover = _artwork(images[-1].get("label"))
    category = (((entry.get("category") or {}).get("attributes") or {}).get("term") or "")
    release = ((entry.get("im:releaseDate") or {}).get("label") or "")
    item = _base_item(numeric_id)
    item.update({
        "title": title,
        "english": title,
        "cover": cover,
        "description": _clean(((entry.get("summary") or {}).get("label") or "")),
        "genres": [category] if category else [],
        "score": None,
        "format": fmt,
        "status": "FINISHED" if fmt == "MOVIE" else "",
        "year": _year(release),
        "link": "",
    })
    return item


def normalise_search_result(result: Any) -> dict[str, Any]:
    """One result from the iTunes Search API (movie track or TV collection)."""
    if not isinstance(result, dict):
        return {}
    kind = str(result.get("kind") or result.get("collectionType") or "")
    numeric_id = result.get("trackId") or result.get("collectionId")
    if not numeric_id:
        return {}
    is_movie = kind == "feature-movie"
    title = (result.get("trackName") or result.get("collectionName") or "").strip()
    if not title:
        return {}
    item = _base_item(numeric_id)
    item.update({
        "title": title,
        "english": title,
        "cover": _artwork(result.get("artworkUrl100")),
        "description": _clean(result.get("longDescription") or result.get("shortDescription")),
        "genres": [result["primaryGenreName"]] if result.get("primaryGenreName") else [],
        "score": None,
        "format": "MOVIE" if is_movie else "TV",
        "status": "FINISHED" if is_movie else "",
        "year": _year(result.get("releaseDate")),
        "link": result.get("trackViewUrl") or result.get("collectionViewUrl") or "",
    })
    return item


def episodes_from_lookup(results: Any, today: str | None = None) -> tuple[list[dict[str, Any]], int, int]:
    """(episodesList, airedCount, totalCount) from a tvEpisode lookup.

    The first result is the collection itself; the rest are episodes.
    Season 0 (specials) is excluded from the numbered list, matching
    the UI's aired-episode numbering.
    """
    if not isinstance(results, list):
        return [], 0, 0
    today_str = today or datetime.date.today().isoformat()
    eps: list[dict[str, Any]] = []
    for r in results:
        if not isinstance(r, dict) or r.get("wrapperType") != "episode":
            continue
        season = r.get("seasonNumber")
        if not isinstance(season, int) or season < 1:
            continue
        release = str(r.get("releaseDate") or "")
        eps.append({
            "season": season,
            "number": r.get("episodeNumber"),
            "name": r.get("trackName") or "",
            "airdate": release[:10],
            "runtime": None,
        })
    aired = sum(1 for ep in eps if ep["airdate"] and ep["airdate"] <= today_str)
    return eps, aired, len(eps)


def _rss_top(feed_url: str, fmt: str, limit: int) -> list[dict[str, Any]]:
    data = _get(feed_url, ttl=86400)
    entries = (((data or {}).get("feed") or {}).get("entry")) if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return []
    out = [normalise_rss_entry(e, fmt) for e in entries]
    return [i for i in out if i.get("title")][: max(1, min(limit, 30))]


def top_movies(limit: int = 25) -> list[dict[str, Any]]:
    return _rss_top(API + "/us/rss/topmovies/limit=25/json", "MOVIE", limit)


def top_tv(limit: int = 25) -> list[dict[str, Any]]:
    return _rss_top(API + "/us/rss/toptvshows/limit=25/json", "TV", limit)


def search(query: str, media: str = "movie", limit: int = 20) -> list[dict[str, Any]]:
    q = (query or "").strip()
    if not q:
        return []
    entity = "movie" if str(media).lower() == "movie" else "tvShow"
    url = (
        API + "/search?term=" + urllib.parse.quote(q)
        + f"&media={entity}&entity={entity}&limit={max(1, min(limit, 30))}"
    )
    data = _get(url, ttl=3600)
    results = data.get("results") if isinstance(data, dict) else None
    if not isinstance(results, list):
        return []
    out = [normalise_search_result(r) for r in results]
    return [i for i in out if i.get("title")]


def by_id(raw_id: Any) -> dict[str, Any]:
    text = str(raw_id or "")
    numeric = text[2:] if text.startswith("it") else text
    if not numeric.isdigit():
        return {}
    url = API + "/lookup?id=" + urllib.parse.quote(numeric)
    data = _get(url, ttl=86400)
    results = data.get("results") if isinstance(data, dict) else None
    if not isinstance(results, list) or not results:
        return {}
    item = normalise_search_result(results[0])
    if not item:
        return {}
    # TV collection: fetch its episodes for the numbered list.
    is_tv = (results[0].get("wrapperType") == "collection"
             and str(results[0].get("collectionType") or "").lower() == "tvshow")
    if is_tv:
        ep_url = API + "/lookup?id=" + urllib.parse.quote(numeric) + "&entity=tvEpisode"
        ep_data = _get(ep_url, ttl=86400)
        ep_results = ep_data.get("results") if isinstance(ep_data, dict) else None
        eps, aired, total = episodes_from_lookup(ep_results)
        item["episodes"] = total
        item["airedEpisodes"] = aired
        item["nextEpisode"] = aired + 1 if aired < total else None
        item["episodesList"] = eps
        item["status"] = "RELEASING" if aired < total else "FINISHED"
    return item
