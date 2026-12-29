"""AniList metadata client.

AniList has a public GraphQL API and needs no key.  We use it only to put
human-friendly titles, cover art and episode counts next to the media the
engine discovers - the matching is fuzzy, so nothing here is site-specific.

Responses are cached on disk: metadata changes rarely, and AniList rate-limits
requests.
"""

from __future__ import annotations

import difflib
import html
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

API = "https://graphql.anilist.co"

MEDIA_FIELDS = """
  id
  title { romaji english native }
  coverImage { large extraLarge color }
  bannerImage
  episodes
  nextAiringEpisode { episode }
  description
  genres
  averageScore
  popularity
  format
  status
  seasonYear
  season
  synonyms
"""

QUERIES = {
    "search": f"""
      query ($search: String, $limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(search: $search, type: ANIME, sort: SEARCH_MATCH) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "popular": f"""
      query ($limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(sort: POPULARITY_DESC, type: ANIME) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "trending": f"""
      query ($limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(sort: TRENDING_DESC, type: ANIME) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "airing": f"""
      query ($limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(type: ANIME, status: RELEASING, sort: POPULARITY_DESC) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "top": f"""
      query ($limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(type: ANIME, sort: SCORE_DESC) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "upcoming": f"""
      query ($limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(type: ANIME, status: NOT_YET_RELEASED, sort: POPULARITY_DESC) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "movies": f"""
      query ($limit: Int) {{
        Page(page: 1, perPage: $limit) {{
          media(type: ANIME, format: MOVIE, sort: POPULARITY_DESC) {{ {MEDIA_FIELDS} }}
        }}
      }}
    """,
    "id": f"""
      query ($id: Int) {{
        Media(id: $id, type: ANIME) {{ {MEDIA_FIELDS} }}
      }}
    """,
}

_TTL = {
    "search": 7 * 86400,
    "id": 14 * 86400,
    "trending": 3600,
    "popular": 3600,
    "airing": 3600,
    "top": 86400,
    "upcoming": 3600,
    "movies": 86400,
}


def _cache_path() -> Path:
    base = Path.home() / ".cache" / "mediafinder"
    base.mkdir(parents=True, exist_ok=True)
    return base / "anilist.json"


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


def _query(kind: str, variables: dict[str, Any]) -> Any:
    # The field selection is part of the key: changing MEDIA_FIELDS must
    # not keep serving cached responses that lack the new fields.
    key = f"{kind}#fields2:{json.dumps(variables, sort_keys=True)}"
    cache = _load_cache()
    entry = cache.get(key)
    if isinstance(entry, dict) and time.time() - entry.get("ts", 0) < _TTL.get(kind, 86400):
        return entry.get("data")

    payload = json.dumps({"query": QUERIES[kind], "variables": variables}).encode("utf-8")
    request = urllib.request.Request(
        API,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "mediafinder/1.0",
        },
    )
    # AniList allows ~30 requests/minute/IP.  A burst of searches and
    # detail lookups exhausts that bucket and the API answers 429 with
    # a Retry-After; failing instantly made the UI hang on empty rails
    # for a full minute.  Honour the header (briefly) and retry.
    data = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                data = json.loads(response.read().decode("utf-8"))
            break
        except urllib.error.HTTPError as exc:
            if exc.code == 429 and attempt < 2:
                retry_after = exc.headers.get("Retry-After") if exc.headers else None
                try:
                    wait = float(retry_after) if retry_after else 2.0 * (attempt + 1)
                except (TypeError, ValueError):
                    wait = 2.0 * (attempt + 1)
                time.sleep(min(max(wait, 0.5), 15.0))
                continue
            return None
        except Exception:
            return None
    if data is None:
        return None

    result = data.get("data") or {}
    value = result.get("Page", {}).get("media") if kind != "id" else result.get("Media")
    # Never cache a failure: a transient API error would stick for a week.
    if value is None:
        return None
    cache[key] = {"ts": time.time(), "data": value}
    _save_cache(cache)
    return value


def _clean_description(value: str | None) -> str:
    if not value:
        return ""
    text = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    return html.unescape(text).strip()


def normalise(value: Any) -> dict[str, Any]:
    """Trim a GraphQL media node to the fields the UI needs."""
    if not isinstance(value, dict):
        return {}
    title = value.get("title") or {}
    cover = value.get("coverImage") or {}
    next_ep = value.get("nextAiringEpisode") or {}
    next_number = next_ep.get("episode") if isinstance(next_ep, dict) else None
    total = value.get("episodes") or 0
    # ``episodes`` on a releasing show is the *planned* total, including
    # episodes that have not aired yet.  The next unaired number is what
    # tells the UI how many episodes actually exist today - listing the
    # rest would offer streams that cannot exist.
    if value.get("status") == "RELEASING" and isinstance(next_number, int) and next_number > 1:
        aired = next_number - 1
    elif value.get("status") == "RELEASING":
        aired = 0
    else:
        aired = total
    return {
        "id": value.get("id"),
        "title": (
            title.get("english")
            or title.get("romaji")
            or title.get("native")
            or "Unknown"
        ),
        "romaji": title.get("romaji") or "",
        "native": title.get("native") or "",
        "english": title.get("english") or "",
        "cover": cover.get("extraLarge") or cover.get("large") or "",
        "color": cover.get("color") or "",
        "banner": value.get("bannerImage") or "",
        "episodes": total,
        "airedEpisodes": aired,
        "nextEpisode": next_number,
        "description": _clean_description(value.get("description")),
        "genres": value.get("genres") or [],
        "score": value.get("averageScore"),
        "popularity": value.get("popularity") or 0,
        "format": value.get("format") or "",
        "status": value.get("status") or "",
        "year": value.get("seasonYear"),
        "season": value.get("season"),
        "synonyms": value.get("synonyms") or [],
    }


def search(query: str, *, limit: int = 8) -> list[dict[str, Any]]:
    """Search AniList for anime matching ``query``."""
    if not query or not query.strip():
        return []
    data = _query("search", {"search": query.strip(), "limit": min(limit, 30)})
    if not isinstance(data, list):
        return []
    return [normalise(item) for item in data]


def by_id(media_id: int | str) -> dict[str, Any]:
    try:
        value = int(media_id)
    except (TypeError, ValueError):
        return {}
    return normalise(_query("id", {"id": value}))


def trending(*, limit: int = 12) -> list[dict[str, Any]]:
    data = _query("trending", {"limit": min(limit, 30)})
    return [normalise(item) for item in data] if isinstance(data, list) else []


def popular(*, limit: int = 12) -> list[dict[str, Any]]:
    data = _query("popular", {"limit": min(limit, 30)})
    return [normalise(item) for item in data] if isinstance(data, list) else []


def airing(*, limit: int = 12) -> list[dict[str, Any]]:
    data = _query("airing", {"limit": min(limit, 30)})
    return [normalise(item) for item in data] if isinstance(data, list) else []


def top(*, limit: int = 12) -> list[dict[str, Any]]:
    data = _query("top", {"limit": min(limit, 30)})
    return [normalise(item) for item in data] if isinstance(data, list) else []


def upcoming(*, limit: int = 12) -> list[dict[str, Any]]:
    data = _query("upcoming", {"limit": min(limit, 30)})
    return [normalise(item) for item in data] if isinstance(data, list) else []


def movies(*, limit: int = 12) -> list[dict[str, Any]]:
    data = _query("movies", {"limit": min(limit, 30)})
    return [normalise(item) for item in data] if isinstance(data, list) else []


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip()


def similarity(title: str, media: dict[str, Any]) -> float:
    """How well does a local/library title match an AniList entry?"""
    needle = _slug(title)
    if not needle:
        return 0.0
    names = [media.get("title", ""), media.get("romaji", ""), media.get("native", "")]
    names.extend(media.get("synonyms") or [])
    best = 0.0
    for name in names:
        candidate = _slug(name)
        if not candidate:
            continue
        if candidate == needle:
            return 1.0
        if needle in candidate or candidate in needle:
            best = max(best, 0.85)
        tokens = set(candidate.split())
        query_tokens = set(needle.split())
        if tokens and query_tokens:
            overlap = len(tokens & query_tokens) / max(1, len(query_tokens))
            fuzzy = difflib.SequenceMatcher(None, needle, candidate).ratio()
            best = max(best, overlap * 0.7 + fuzzy * 0.3)
    return best


def best_match(title: str, *, limit: int = 5) -> dict[str, Any] | None:
    """Find the AniList entry that best matches a guessed series name."""
    cleaned = re.sub(r"[\[(][^\])]*[\])]", " ", title)
    cleaned = re.sub(r"\bs\s*\d{1,2}\s*e\s*\d{1,4}\b", " ", cleaned, flags=re.I)
    cleaned = re.sub(r"\b(?:s|season)\s*\d+|\b(?:e|ep|episode)\s*\d+\b", " ", cleaned, flags=re.I)
    cleaned = re.sub(r"\b(?:1080p|720p|2160p|4k|bluray|web|dvdrip)\b", " ", cleaned, flags=re.I)
    # Bare episode numbers ("Noragami - 01") are noise for a metadata lookup.
    cleaned = re.sub(r"\b\d{1,4}\b", " ", cleaned)
    cleaned = _slug(cleaned)
    if len(cleaned) < 3:
        return None
    candidates = search(cleaned, limit=limit)
    if not candidates:
        return None
    ranked = sorted(candidates, key=lambda m: -similarity(cleaned, m))
    return ranked[0] if ranked and similarity(cleaned, ranked[0]) >= 0.35 else None


__all__ = ["search", "by_id", "trending", "popular", "best_match", "similarity", "normalise"]
