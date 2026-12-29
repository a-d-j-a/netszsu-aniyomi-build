"""A tiny local media server.

It serves a folder of video files (or streams you point it at) through a
touch-friendly web player.  No third-party Python packages are needed - just
the standard library - so it runs anywhere the CLI runs.

Features:
    * recursive library scan with series/season/episode parsing
    * HTTP range requests, so seeking works instantly
    * local HLS playlists served with their segments
    * playback progress saved per file
    * an optional proxy for remote HLS (gets around CORS on tokenized URLs)
"""

from __future__ import annotations

import argparse
import asyncio
import io
import json
import mimetypes
import os
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .. import anilist, cinemeta, itunes, sitedir, subcache, tvmaze
from ..http import DEFAULT_UA, HttpResponse, fetch_sync
from ..util import replayable_headers
from .jobs import JobManager, batch_search, engine_search

VIDEO_EXTENSIONS = {
    ".mp4", ".m4v", ".webm", ".mkv", ".mov", ".avi", ".ogv", ".ts",
    ".m3u8", ".mpd", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".wav",
}
HLS_EXTENSIONS = {".m3u8"}
SUBTITLE_EXTENSIONS = {".vtt", ".srt", ".ass", ".ssa"}

_URI_ATTR_RE = re.compile(r'(URI=")([^"]+)(")', re.I)

# --- proxy tuning -------------------------------------------------------- #
# A media CDN drops connections now and then: a reset socket, a truncated
# body, a gateway hiccup.  One retry usually fixes it, and hls.js only
# reports a failure to the user after it has retried the segment itself.
PROXY_ATTEMPTS = 3
PROXY_RETRY_DELAY = 0.5
PROXY_TIMEOUT = 45
PROXY_CHUNK = 64 * 1024
# A playlist or a subtitle is small and has to be rewritten, so it is read
# into memory.  A media segment is streamed through untouched.
PROXY_MAX_BUFFER = 8 * 1024 * 1024


def _build_opener() -> urllib.request.OpenerDirector:
    """An opener that mirrors the engine's own HTTP client.

    The engine deliberately does not verify TLS certificates - a fair number
    of anime CDNs serve a chain the system store rejects, and a refused
    certificate would abort a stream that works perfectly well in a browser.
    The proxy has to behave exactly like the engine, otherwise a URL the
    engine verified would fail again on the way to the player.
    """
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=context),
        urllib.request.HTTPRedirectHandler(),
    )
    opener.addheaders = []
    return opener


_OPENER = _build_opener()


class _CaseInsensitiveHeaders(dict):  # type: ignore[type-arg]
    """Dict with case-insensitive .get (engine headers are lowercased)."""

    def get(self, key: Any, default: Any = None) -> Any:  # type: ignore[override]
        return super().get(str(key).lower(), default)


class _FetchedResponse:
    """Adapt mediafinder.http.HttpResponse to the urllib-response shape
    _send_upstream expects (.status, .headers.get, .read(n))."""

    def __init__(self, resp: HttpResponse) -> None:
        self.status = resp.status
        self._url = resp.url
        self._bio = io.BytesIO(resp.body or b"")
        self.headers = _CaseInsensitiveHeaders(
            {str(k).lower(): v for k, v in (resp.headers or {}).items()}
        )

    def read(self, n: int = -1) -> bytes:
        return self._bio.read(n)

    def geturl(self) -> str:
        return self._url


def _row_limit(parsed: Any, default: int = 12) -> int:
    """Row-size query param for catalogue endpoints (clamped 1..30)."""
    try:
        value = int((urllib.parse.parse_qs(parsed.query).get("limit") or [default])[0])
    except (TypeError, ValueError):
        value = default
    return max(1, min(value, 30))


def _row_page(parsed: Any) -> int:
    """Catalogue page query param (clamped 0..5)."""
    try:
        value = int((urllib.parse.parse_qs(parsed.query).get("page") or ["0"])[0])
    except (TypeError, ValueError):
        value = 0
    return max(0, min(value, 5))


def _proxy_href(url: str, ctx_id: str) -> str:
    prefix = f"/pr/{ctx_id}/" if ctx_id else "/pr/"
    return prefix + urllib.parse.quote(url, safe="") + "/"


def _rewrite_hls(body: bytes, target: str, ctx_id: str) -> bytes:
    """Point every URL in a playlist back at the local proxy.

    hls.js honours an absolute URL in a manifest as-is, so the browser
    would fetch those segments directly - without the Referer, Origin and
    cookies the CDN insists on - and playback would fail with a network
    error.  Rewriting them keeps *every* request inside the proxy, where
    the captured context is replayed.
    """
    if b"#EXTM3U" not in body[:512]:
        return body
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError:
        return body

    def absolute(raw: str) -> str:
        if raw.startswith(("http://", "https://")):
            return raw
        return urllib.parse.urljoin(target, raw)

    def attr(match: re.Match[str]) -> str:
        return match.group(1) + _proxy_href(absolute(match.group(2)), ctx_id) + match.group(3)

    out: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            out.append(line)
        elif stripped.startswith("#"):
            # EXT-X-KEY and EXT-X-MAP carry a URI inside an attribute.
            out.append(_URI_ATTR_RE.sub(attr, line))
        else:
            out.append(_proxy_href(absolute(stripped), ctx_id))
    return "\n".join(out).encode("utf-8")

MIME_OVERRIDES = {
    ".m3u8": "application/vnd.apple.mpegurl",
    ".mpd": "application/dash+xml",
    ".mkv": "video/x-matroska",
    ".ts": "video/mp2t",
    ".vtt": "text/vtt",
    ".ass": "text/plain",
    ".ssa": "text/plain",
}

# A browser only renders WebVTT.  SubRip and SubStation files are common on
# anime sites, so they are converted on the fly instead of being served as
# text the player would refuse.
_SRT_TIME_RE = re.compile(
    r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})"
)


def _srt_to_vtt(text: str) -> str:
    """Convert SubRip to WebVTT."""
    out = ["WEBVTT", ""]
    for block in re.split(r"\r?\n\r?\n", text.strip()):
        lines = [line for line in block.splitlines() if line.strip()]
        if not lines:
            continue
        # Drop the SRT's numeric index line.
        if lines[0].strip().isdigit():
            lines = lines[1:]
        if not lines:
            continue
        stamp = None
        body_start = 0
        for index, line in enumerate(lines[:2]):
            if "-->" in line:
                stamp = _SRT_TIME_RE.sub(
                    lambda m: (
                        f"{int(m.group(1)):02d}:{m.group(2)}:{m.group(3)}."
                        f"{m.group(4).ljust(3, '0')}"
                        f" --> {int(m.group(5)):02d}:{m.group(6)}:{m.group(7)}."
                        f"{m.group(8).ljust(3, '0')}"
                    ),
                    line.strip(),
                )
                body_start = index + 1
                break
        if stamp is None:
            continue
        out.append(stamp)
        out.extend(line.strip() for line in lines[body_start:])
        out.append("")
    return "\n".join(out)


def _unwrap_png_ts(body: bytes) -> bytes | None:
    """Strip a prepended PNG header from a TS segment, if present.

    Some hosts serve .ts segments disguised with a PNG header so
    naive players choke.  The real TS stream starts at the first
    0x47 sync byte that repeats every 188 bytes (technique ported
    from the Back project's proxy).  Returns the unwrapped segment,
    or None when the body is not PNG-wrapped.
    """
    if len(body) < 380 or body[:4] != b"\x89PNG":
        return None
    limit = min(len(body) - 376, 2048)
    for i in range(max(0, limit)):
        if body[i] == 0x47 and body[i + 188] == 0x47 and body[i + 376] == 0x47:
            return body[i:] if i > 0 else None
    return None


def _looks_like_segment(url: str) -> bool:
    """URL shapes whose response must be fetched whole, then ranged.

    Playlists, proxy-token media and image-disguised segments cannot
    be range-fetched upstream: the proxy rewrites/unwraps them, so a
    byte range taken from the upstream body is meaningless (and a
    truncated PNG-wrapped segment stalls native HLS players, which
    do send Range requests).  Fetching whole and slicing the final
    representation keeps 206 semantics honest.
    """
    try:
        path = urllib.parse.urlsplit(url).path.lower()
    except Exception:
        path = (url or "").lower()
    return (
        "/proxy" in path
        or "segment" in path
        or path.endswith((".ts", ".m4s", ".aac", ".mp3", ".vtt", ".srt", ".ass", ".ssa",
                          ".m3u8", ".jpeg", ".jpg", ".png", ".webp", ".gif"))
    )


def _parse_range(value: str | None, total: int) -> tuple[int, int] | None:
    """Parse a single ``bytes=`` Range into (start, end_exclusive)."""
    if not value or total <= 0:
        return None
    m = re.match(r"bytes=(\d*)-(\d*)$", value.strip())
    if not m:
        return None
    a, b = m.groups()
    if a == "" and b == "":
        return None
    if a == "":
        n = int(b)
        if n <= 0:
            return None
        return (max(0, total - n), total)
    start = int(a)
    end = int(b) + 1 if b else total
    if start >= total:
        return (total, total)
    end = min(end, total)
    if end <= start:
        return None
    return (start, end)


def _is_subtitle_url(url: str, ctype: str) -> bool:
    """Does this URL point at a subtitle file?"""
    path = urllib.parse.urlsplit(url).path.lower()
    if path.endswith((".vtt", ".srt", ".ass", ".ssa")):
        return True
    return "text/vtt" in (ctype or "").lower() or "x-subrip" in (ctype or "").lower()


def _to_webvtt(data: bytes, ctype: str, url: str) -> tuple[bytes, str]:
    """Make sure a subtitle file is something a browser can render."""
    path = urllib.parse.urlsplit(url).path.lower()
    if path.endswith(".srt"):
        try:
            return _srt_to_vtt(data.decode("utf-8", "replace")).encode("utf-8"), "text/vtt"
        except Exception:
            return data, "text/vtt"
    if path.endswith((".ass", ".ssa")):
        # Advanced SubStation is not renderable in a browser.  It is still
        # better to serve the cues as plain text than to serve nothing.
        return data, "text/plain; charset=utf-8"
    if "text/vtt" in (ctype or "").lower() or path.endswith(".vtt"):
        return data, "text/vtt; charset=utf-8"
    return data, ctype

# Noragami S1, [SubsPlease] Noragami - 01 (1080p).mkv, S01E02 - Title.mp4 ...
_EPISODE_RE = re.compile(
    r"(?:(?P<series>[A-Za-z][A-Za-z0-9 ._'\-]{2,60}?))?"
    r"[\s._\-]*"
    r"(?:s(?:eason)?\s*(?P<season>\d{1,2}))?"
    r"[\s._\-]*"
    r"(?:e(?:p(?:isode)?)?\s*(?P<episode>\d{1,4})|(?P<ep2>\d{1,4}))",
    re.I,
)


@dataclass
class MediaItem:
    id: str
    name: str
    title: str
    path: str
    kind: str
    series: str = ""
    season: int | None = None
    episode: int | None = None
    size: int = 0
    subtitle: str = ""


def _title_from_filename(stem: str) -> tuple[str, str, int | None, int | None]:
    """Return (series, title, season, episode) guessed from a filename."""
    cleaned = re.sub(r"[\[(][^\])]*[\])]", " ", stem)
    cleaned = re.sub(r"[._]+", " ", cleaned)
    # "noragami-s1" / "Noragami Season 1" names a season, not an episode.
    season_match = re.match(r"^\s*(.+?)[\s._-]+s(?:eason)?\s*(\d{1,2})\s*$", cleaned, re.I)
    if season_match:
        return season_match.group(1).strip(" -_."), "", int(season_match.group(2)), None
    # "S01E02" / "Show Name S01E02 - Title": bind the S and E to the same
    # match so the season marker is never mistaken for the series name.
    season_episode = re.match(
        r"^\s*(?:(?P<series>[A-Za-z][\w .'\-]{1,60})[\s._-]+)?"
        r"s(?:eason)?\s*(?P<season>\d{1,2})[\s._-]*"
        r"e(?:p(?:isode)?)?\s*(?P<episode>\d{1,4})\b",
        cleaned,
        re.I,
    )
    if season_episode:
        series = (season_episode.group("series") or "").strip(" -_.")
        rest = cleaned[season_episode.end():].strip(" -_.")
        episode = int(season_episode.group("episode"))
        if not series:
            series = rest or "Other"
        return series, rest or f"Episode {episode}", int(season_episode.group("season")), episode
    match = _EPISODE_RE.search(cleaned)
    if not match:
        return cleaned.strip(), "", None, None
    series = (match.group("series") or "").strip(" -_.")
    episode = match.group("episode") or match.group("ep2")
    season = match.group("season")
    before = cleaned[: match.start()].strip(" -_.")
    after = cleaned[match.end():].strip(" -_.")
    if not series:
        series = before
    title = after or f"Episode {int(episode)}"
    return (
        series or "Other",
        title,
        int(season) if season else None,
        int(episode) if episode else None,
    )


class MediaLibrary:
    """Scans a directory and exposes a stable JSON representation."""

    def __init__(self, root: Path) -> None:
        self.root = root.expanduser().resolve()
        self.items: list[MediaItem] = []
        self.progress: dict[str, dict[str, Any]] = {}
        self.state_file = self.root / ".mediafinder-player.json"
        self._load_state()
        self.scan()

    def _load_state(self) -> None:
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
            progress = data.get("progress")
            if isinstance(progress, dict):
                self.progress = progress
        except Exception:
            pass

    def save_state(self) -> None:
        try:
            self.state_file.write_text(
                json.dumps({"progress": self.progress}, indent=2), encoding="utf-8"
            )
        except Exception:
            pass

    def scan(self) -> list[MediaItem]:
        self.items = []
        if not self.root.exists():
            return self.items
        subs: dict[str, str] = {}
        videos: list[Path] = []
        for path in sorted(self.root.rglob("*")):
            if not path.is_file() or path.name.startswith("."):
                continue
            ext = path.suffix.lower()
            if ext in SUBTITLE_EXTENSIONS:
                subs[path.stem.lower()] = str(path.relative_to(self.root))
            elif ext in VIDEO_EXTENSIONS:
                videos.append(path)

        for path in videos:
            rel = path.relative_to(self.root).as_posix()
            series, title, season, episode = _title_from_filename(path.stem)
            # A folder like "Noragami S1" is a common way to group a season.
            if season is None:
                for parent in reversed(path.relative_to(self.root).parents):
                    match = re.search(r"(?:s|season)\s*(\d{1,2})", parent.name, re.I)
                    if match:
                        season = int(match.group(1))
                        break
            if series in ("", "Other"):
                parts = [p.name for p in path.relative_to(self.root).parents if p.name]
                if parts:
                    series, _, fallback_season, _ = _title_from_filename(parts[-1])
                    season = season or fallback_season
            subtitle = ""
            for key, value in subs.items():
                if key == path.stem.lower() or key.startswith(path.stem.lower() + "."):
                    subtitle = value
                    break
            self.items.append(
                MediaItem(
                    id=urllib.parse.quote(rel, safe=""),
                    name=path.name,
                    title=title or path.stem,
                    path=rel,
                    kind="hls" if path.suffix.lower() in HLS_EXTENSIONS else "file",
                    series=series,
                    season=season,
                    episode=episode,
                    size=path.stat().st_size,
                    subtitle=subtitle,
                )
            )

        self.items.sort(
            key=lambda i: (
                i.series.lower(),
                i.season or 0,
                i.episode or 0,
                i.name.lower(),
            )
        )
        return self.items

    def as_dict(self) -> dict[str, Any]:
        return {
            "root": str(self.root),
            "items": [asdict(item) for item in self.items],
            "progress": self.progress,
        }

    def resolve(self, rel: str) -> Path | None:
        """Resolve a requested relative path, refusing to escape the root."""
        try:
            decoded = urllib.parse.unquote(rel)
            target = (self.root / decoded).resolve()
        except Exception:
            return None
        try:
            target.relative_to(self.root)
        except ValueError:
            return None
        return target if target.is_file() else None


def _merge_query(url: str, extra_query: str) -> str:
    """Add the parameters of ``extra_query`` to ``url`` that it lacks.

    A signed master playlist carries its token in the query string, and the
    relative variants it points at must inherit it.  The variant may have a
    query of its own, so the parameters are merged by name instead of
    appending one string to the other.
    """
    if not extra_query:
        return url
    parts = urllib.parse.urlsplit(url)
    base = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    known = {key for key, _ in base}
    inherited = [
        (key, value)
        for key, value in urllib.parse.parse_qsl(extra_query, keep_blank_values=True)
        if key not in known
    ]
    if not inherited:
        return url
    query = urllib.parse.urlencode(base + inherited)
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, query, parts.fragment))


def _site_stats_path() -> Path:
    path = Path.home() / ".cache" / "mediafinder" / "site_stats.json"
    try:
        if not path.is_file():
            path.parent.mkdir(parents=True, exist_ok=True)
            seed = Path(__file__).resolve().parent.parent / "assets" / "site_stats.json"
            if seed.is_file():
                path.write_bytes(seed.read_bytes())
    except Exception:
        pass
    return path


def _load_site_stats() -> dict[str, Any]:
    """Remember which stream sites actually worked, across app restarts."""
    try:
        data = json.loads(_site_stats_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_site_stats(data: dict[str, Any]) -> None:
    try:
        path = _site_stats_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except Exception:
        pass


class PlayerHandler(BaseHTTPRequestHandler):
    server_version = "mediafinder-player/1.0"
    # HTTP/1.1 keep-alive: every response path sets Content-Length.
    # HTTP/1.0 close-per-request made OkHttp pooled-connection reuse
    # fail with "unexpected end of stream" (constant resets, worse
    # under load on the embedded Chaquopy runtime).
    protocol_version = "HTTP/1.1"

    @property
    def library(self) -> MediaLibrary:
        return self.server.library  # type: ignore[attr-defined]

    @property
    def asset_dir(self) -> Path:
        return Path(__file__).parent / "assets"

    def log_message(self, fmt: str, *args: Any) -> None:
        # Keep the terminal usable; only log errors.
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(fmt, *args)

    # ------------------------------------------------------------------ #

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        if self.path.startswith("/backend/"):
            self.path = self.path[len("/backend"):] or "/"
        elif self.path == "/backend":
            self.path = "/"
        parsed = urllib.parse.urlsplit(self.path)
        # Keep the path percent-encoded: /media/<id> decodes exactly once in
        # library.resolve(), and the /pr/ proxy needs its encoded base URL.
        path = parsed.path
        try:
            v2_index = self.asset_dir / "assets-v2" / "index.html"
            if path in ("/", "/index.html", "/v2", "/v2/"):
                # App UI v2 (mf-app-v2) is the main UI; falls back to the
                # classic netsu UI if the v2 bundle is absent.
                self._send_file(v2_index if v2_index.is_file() else self.asset_dir / "netsu.html")
            elif path in ("/netsu", "/netsu.html", "/classic-ui"):
                self._send_file(self.asset_dir / "netsu.html")
            elif path in ("/classic", "/classic.html"):
                self._send_file(self.asset_dir / "index.html")
            elif path.startswith("/v2/"):
                name = path[len("/v2/"):] or "index.html"
                if ".." in name.split("/"):
                    self._error(403, "forbidden")
                    return
                self._send_file(self.asset_dir / "assets-v2" / name)
            elif path in ("/app.css", "/core.js", "/app.js", "/views2.js", "/player.js"):
                self._send_file(self.asset_dir / "assets-v2" / path[1:])
            elif path.startswith("/vendor/"):
                name = path[len("/vendor/"):]
                if ".." in name.split("/"):
                    self._error(403, "forbidden")
                    return
                self._send_file(self.asset_dir / "assets-v2" / "vendor" / name)
            elif path in ("/v3", "/v3/", "/v3/index.html"):
                self._send_file(self.asset_dir / "assets-v3" / "index.html")
            elif path.startswith("/v3/"):
                name = path[len("/v3/"):] or "index.html"
                if ".." in name.split("/"):
                    self._error(403, "forbidden")
                    return
                self._send_file(self.asset_dir / "assets-v3" / name)
            elif path in ("/aniyomi", "/aniyomi/", "/aniyomi/index.html"):
                self._send_file(self.asset_dir / "assets-aniyomi" / "index.html")
            elif path.startswith("/aniyomi/"):
                name = path[len("/aniyomi/"):] or "index.html"
                if ".." in name.split("/"):
                    self._error(403, "forbidden")
                    return
                self._send_file(self.asset_dir / "assets-aniyomi" / name)
            elif path.startswith("/assets/"):
                name = path[len("/assets/"):]
                if "/" in name or ".." in name:
                    self._error(403, "forbidden")
                    return
                self._send_file(self.asset_dir / name)
            elif path == "/api/library":
                self.library.scan()
                self._json(self.library.as_dict())
            elif path == "/api/progress":
                self._json({"progress": self.library.progress})
            elif path == "/api/sites":
                mode = (urllib.parse.parse_qs(parsed.query).get("mode") or ["anime"])[0]
                self._json({"sites": sitedir.load_sites(mode)})
            elif path == "/api/sites/stats":
                self._json({"stats": self.server.site_stats})  # type: ignore[attr-defined]
            elif path == "/api/cache":
                # Cache statistics: the UI shows them and offers a way to
                # drop the entries whose signed URLs have expired.
                from .jobs import RESULT_CACHE

                self._json({"ok": True, "stats": RESULT_CACHE.stats()})
            elif path in ("/api/anilist", "/api/anilist/search"):
                query = (urllib.parse.parse_qs(parsed.query).get("q") or [""])[0]
                limit = int((urllib.parse.parse_qs(parsed.query).get("limit") or ["8"])[0])
                self._json({"items": anilist.search(query, limit=limit)})
            elif path == "/api/anilist/trending":
                self._json({"items": anilist.trending(limit=_row_limit(parsed))})
            elif path == "/api/anilist/popular":
                self._json({"items": anilist.popular(limit=_row_limit(parsed))})
            elif path == "/api/anilist/airing":
                self._json({"items": anilist.airing(limit=_row_limit(parsed))})
            elif path == "/api/anilist/top":
                self._json({"items": anilist.top(limit=_row_limit(parsed))})
            elif path == "/api/anilist/upcoming":
                self._json({"items": anilist.upcoming(limit=_row_limit(parsed))})
            elif path == "/api/anilist/movies":
                self._json({"items": anilist.movies(limit=_row_limit(parsed))})
            elif path == "/api/anilist/match":
                name = (urllib.parse.parse_qs(parsed.query).get("name") or [""])[0]
                self._json({"item": anilist.best_match(name) or {}})
            elif path.startswith("/api/anilist/id/"):
                self._json({"item": anilist.by_id(path[len("/api/anilist/id/"):])})
            elif path == "/api/tvmaze/popular":
                self._json({"items": tvmaze.popular(limit=_row_limit(parsed), page=_row_page(parsed))})
            elif path == "/api/tvmaze/schedule":
                self._json({"items": tvmaze.schedule(limit=_row_limit(parsed))})
            elif path == "/api/tvmaze/search":
                qs = urllib.parse.parse_qs(parsed.query)
                query_text = (qs.get("q") or [""])[0]
                try:
                    limit = int((qs.get("limit") or ["20"])[0])
                except ValueError:
                    limit = 20
                self._json({"items": tvmaze.search(query_text, limit=limit)})
            elif path.startswith("/api/tvmaze/id/"):
                self._json({"item": tvmaze.by_id(path[len("/api/tvmaze/id/"):])})
            elif path == "/api/itunes/topmovies":
                self._json({"items": itunes.top_movies(limit=_row_limit(parsed))})
            elif path == "/api/itunes/toptv":
                self._json({"items": itunes.top_tv(limit=_row_limit(parsed))})
            elif path == "/api/itunes/search":
                qs = urllib.parse.parse_qs(parsed.query)
                query_text = (qs.get("q") or [""])[0]
                media = (qs.get("media") or ["movie"])[0]
                try:
                    limit = int((qs.get("limit") or ["20"])[0])
                except ValueError:
                    limit = 20
                self._json({"items": itunes.search(query_text, media=media, limit=limit)})
            elif path.startswith("/api/itunes/id/"):
                self._json({"item": itunes.by_id(path[len("/api/itunes/id/"):])})
            elif path == "/api/cinemeta/top":
                qs = urllib.parse.parse_qs(parsed.query)
                mtype = (qs.get("type") or ["movie"])[0]
                self._json({"items": cinemeta.top(mtype, limit=_row_limit(parsed))})
            elif path == "/api/cinemeta/search":
                qs = urllib.parse.parse_qs(parsed.query)
                query_text = (qs.get("q") or [""])[0]
                mtype = (qs.get("type") or ["movie"])[0]
                try:
                    limit = int((qs.get("limit") or ["20"])[0])
                except ValueError:
                    limit = 20
                self._json({"items": cinemeta.search(query_text, mtype, limit=limit)})
            elif path.startswith("/api/cinemeta/id/"):
                self._json({"item": cinemeta.by_id(path[len("/api/cinemeta/id/"):])})
            elif path == "/api/image":
                url = (urllib.parse.parse_qs(parsed.query).get("url") or [""])[0]
                self._image(url)
            elif path == "/api/jobs":
                self._json({"jobs": self.server.jobs.list()})  # type: ignore[attr-defined]
            elif path.startswith("/api/job/"):
                job_id = path[len("/api/job/"):]
                job = self.server.jobs.get(job_id)  # type: ignore[attr-defined]
                if job is None:
                    self._error(404, "unknown job")
                else:
                    self._json(job)
            elif path.startswith("/api/subcache/"):
                self._subcache(path.rsplit("/", 1)[-1])
            elif path.startswith("/api/proxy"):
                query = urllib.parse.parse_qs(parsed.query)
                self._proxy(query)
            elif path.startswith("/pr/"):
                # Path-form proxy: /pr/[ctx-id/]<encoded base url>/<relative>
                # Relative HLS segment URLs resolve against this prefix and
                # are stitched back onto the real base URL by the server.
                remainder = path[4:]
                parts = remainder.split("/", 1)
                ctx = None
                ctx_id = ""
                if parts[0].startswith("ctx-"):
                    ctx_id = parts[0]
                    ctx = self.server.stream_contexts.get(ctx_id)  # type: ignore[attr-defined]
                    parts = (parts[1] if len(parts) > 1 else "").split("/", 1)
                if not parts[0]:
                    self._error(400, "missing base url")
                    return
                base_url = urllib.parse.unquote(parts[0])
                if len(parts) > 1 and parts[1]:
                    target = urllib.parse.urljoin(base_url, parts[1])
                    # hls.js may append a query to a relative segment; keep it.
                    if parsed.query:
                        target += ("&" if "?" in target else "?") + parsed.query
                    # A signed master URL often carries its token only in the
                    # query.  Relative variants must inherit it - and they
                    # may carry a query of their own, so the parameters are
                    # merged rather than appended wholesale.
                    base_query = urllib.parse.urlsplit(base_url).query
                    if base_query:
                        target = _merge_query(target, base_query)
                else:
                    target = base_url
                self._proxy_url(target, ctx, ctx_id)
            elif path.startswith("/media/"):
                rel = path[len("/media/"):]
                target = self.library.resolve(rel)
                if target is None:
                    self._error(404, "not found")
                    return
                self._send_file(target, ranged=True)
            elif path.startswith("/") and path.lower().endswith(
                (".ico", ".png", ".jpg", ".jpeg", ".gif", ".css", ".js",
                 ".svg", ".txt", ".html", ".json", ".map", ".woff", ".woff2")
            ):
                # Browser chrome (favicon, styles) resolved against the
                # app origin — never a stream segment; don't proxy it.
                self._error(404, "not found")
            elif path.startswith("/"):
                # A playlist can name segments root-relative ("/cdn/x.ts").
                # hls.js resolves those against the app origin, not the CDN,
                # so send them back to the stream host of the active context.
                ctx = None
                with self.server.context_lock:  # type: ignore[attr-defined]
                    ids = list(self.server.stream_contexts)[::-1]  # type: ignore[attr-defined]
                for ctx_id in ids:
                    candidate_ctx = self.server.stream_contexts.get(ctx_id)  # type: ignore[attr-defined]
                    if candidate_ctx and candidate_ctx.get("_base"):
                        ctx = candidate_ctx
                        break
                if not ctx:
                    self._error(404, "not found")
                    return
                target = urllib.parse.urljoin(ctx["_base"], path)
                if parsed.query:
                    target += "?" + parsed.query
                self._proxy_url(target, ctx)
            else:
                self._error(404, "not found")
        except BrokenPipeError:
            pass
        except Exception as exc:
            try:
                self._error(500, str(exc))
            except Exception:
                pass

    def do_POST(self) -> None:
        if self.path.startswith("/backend/"):
            self.path = self.path[len("/backend"):] or "/"
        elif self.path == "/backend":
            self.path = "/"
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b"{}"
            data = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            data = {}

        if path == "/api/stream/context":
            ctx = data.get("ctx") if isinstance(data.get("ctx"), dict) else {}
            ctx["_base"] = str(data.get("url") or "")
            with self.server.context_lock:  # type: ignore[attr-defined]
                self.server.context_counter += 1  # type: ignore[attr-defined]
                ctx_id = f"ctx-{self.server.context_counter}"
                self.server.stream_contexts[ctx_id] = ctx  # type: ignore[attr-defined]
                if len(self.server.stream_contexts) > 60:  # type: ignore[attr-defined]
                    oldest = next(iter(self.server.stream_contexts))  # type: ignore[attr-defined]
                    self.server.stream_contexts.pop(oldest, None)  # type: ignore[attr-defined]
            self._json({"id": ctx_id})
            return
        if path == "/api/sites/stats":
            site = str(data.get("site") or "").strip()
            if site:
                stats = self.server.site_stats  # type: ignore[attr-defined]
                entry = stats.get(site) or {"ok": 0, "fail": 0, "last": 0}
                if data.get("ok"):
                    entry["ok"] = int(entry.get("ok") or 0) + 1
                    entry["last"] = time.time() * 1000
                    elapsed = data.get("elapsed")
                    if isinstance(elapsed, (int, float)) and elapsed > 0:
                        prev = float(entry.get("avg") or 0)
                        entry["avg"] = round(
                            elapsed if prev <= 0 else 0.7 * prev + 0.3 * float(elapsed), 1
                        )
                else:
                    entry["fail"] = int(entry.get("fail") or 0) + 1
                stats[site] = entry
                _save_site_stats(stats)
            self._json({"ok": True})
            return
        if path == "/api/sites/import":
            mode = str(data.get("mode") or "anime")
            source = str(data.get("url") or "").strip()
            if source:
                # Anime imports keep the everythingmoe section slicing;
                # live-action imports parse the whole directory page.
                if data.get("sections"):
                    sections = list(data.get("sections") or [])
                elif mode == "live":
                    sections = None
                else:
                    sections = list(sitedir.ANIME_SECTIONS)
                try:
                    found = asyncio.run(
                        sitedir.fetch_directory(source, sections=sections)
                    )
                except Exception as exc:
                    self._error(502, str(exc))
                    return
            else:
                raw = data.get("sites") or []
                found = [
                    sitedir.SiteEntry(
                        name=str(item.get("name") or item.get("url") or ""),
                        url=str(item.get("url") or ""),
                        host=urllib.parse.urlsplit(str(item.get("url") or "")).netloc.lower(),
                    )
                    for item in raw if isinstance(item, dict)
                ]
            saved = sitedir.save_sites(
                [asdict(x) for x in found] + sitedir.load_sites(mode), mode
            )
            self._json({"ok": True, "count": len(saved)})
            return
        if path == "/api/pack/import":
            # Provider-pack import: the Termux side learns sites with
            # Chromium/VM and ships api-pack.zip; the app imports it
            # here.  Validated by apply_pack (hashes + backups), then
            # this server restarts itself on the new code.
            import base64 as _b64
            import subprocess as _sp
            import tempfile as _tf
            import zipfile as _zip

            raw_b64 = str(data.get("zip_b64") or "")
            if not raw_b64 or len(raw_b64) > 12_000_000:
                self._error(400, "pack zip missing or too large")
                return
            try:
                blob = _b64.b64decode(raw_b64)
                tmpdir = _tf.mkdtemp(prefix="pack-import-")
                zpath = os.path.join(tmpdir, "pack.zip")
                Path(zpath).write_bytes(blob)
                with _zip.ZipFile(zpath) as zf:
                    bad = zf.testzip()
                    if bad:
                        raise ValueError(f"corrupt zip entry: {bad}")
                    zf.extractall(tmpdir)
                pack_dir = tmpdir
                if not os.path.isfile(os.path.join(pack_dir, "provider-pack.json")):
                    cand = [d for d in Path(tmpdir).iterdir()
                            if d.is_dir() and (d / "provider-pack.json").is_file()]
                    if not cand:
                        raise ValueError("no provider-pack.json in zip")
                    pack_dir = str(cand[0])
                target_dir = str(Path(__file__).resolve().parent.parent)
                tools = str(Path.home() / ".local" / "share" / "mediafinder-api-tools" / "apply_pack.py")
                env = dict(os.environ)
                env["PYTHONPATH"] = str(Path.home() / ".local" / "share" / "mediafinder-env") + os.pathsep + env.get("PYTHONPATH", "")
                proc = _sp.run(
                    [sys.executable, tools, pack_dir, target_dir],
                    capture_output=True, text=True, timeout=120, env=env,
                )
                out = ((proc.stdout or "")[-1500:] + (proc.stderr or "")[-500:]).strip()
                if proc.returncode != 0:
                    self._json({"ok": False, "error": out or "apply failed"})
                    return
                port = self.server.server_address[1]
                script = str(Path.home() / ("start-api.sh" if port == 8792 else "start-mediafinder.sh"))
                logf = str(Path.home() / ("mediafinder-api-server.log" if port == 8792 else "mediafinder-server.log"))
                _sp.Popen(
                    ["bash", "-c", f"sleep 1.5; kill {os.getpid()} 2>/dev/null; sleep 1; nohup {script} >>{logf} 2>&1 &"],
                    start_new_session=True, stdout=_sp.DEVNULL, stderr=_sp.DEVNULL,
                )
                self._json({"ok": True, "restarting": True, "output": out[-800:]})
                return
            except Exception as exc:
                self._error(400, f"pack import failed: {exc}")
                return
        if path == "/api/batch":
            query = str(data.get("query") or "").strip()
            sites = data.get("sites") or []
            if not query or not sites:
                self._error(400, "query and sites are required")
                return
            job_id = self.server.jobs.submit(  # type: ignore[attr-defined]
                batch_search,
                {
                    "query": query,
                    "sites": sites,
                    "limit": int(data.get("limit", 5)),
                    "fast": bool(data.get("fast", True)),
                    "max_height": data.get("max_height"),
                    "prefer": data.get("prefer"),
                    "format": data.get("format"),
                    "concurrency": int(data.get("concurrency", 3)),
                    "early": bool(data.get("early", False)),
                    "no_cache": bool(data.get("no_cache", False)),
                    "audio_lang": str(data.get("audio_lang") or ""),
                    "max_seconds": data.get("max_seconds"),
                },
            )
            self._json({"job": job_id})
            return
        if path == "/api/cache":
            # The result cache keeps signed URLs alive for a short while.
            # A user can drop it explicitly when a stream has expired.
            action = str(data.get("action") or "clear")
            from .jobs import RESULT_CACHE, cache_key_for

            if action == "clear":
                RESULT_CACHE.clear()
            elif action == "invalidate":
                key = cache_key_for(
                    str(data.get("site") or ""),
                    str(data.get("url") or ""),
                    str(data.get("query") or ""),
                    data.get("max_height"),
                    data.get("prefer"),
                    data.get("format"),
                    bool(data.get("episodes")),
                )
                RESULT_CACHE.invalidate(key)
            self._json({"ok": True, "stats": RESULT_CACHE.stats()})
            return
        if path == "/api/search":
            site = str(data.get("site") or "").strip()
            url = str(data.get("url") or "").strip()
            query = str(data.get("query") or "").strip()
            if not (site or url) or (not url and not query):
                self._error(400, "a site+query or a url is required")
                return
            try:
                job_id = self.server.jobs.submit(  # type: ignore[attr-defined]
                    engine_search,
                    {
                        "site": site,
                        "url": url,
                        "query": query,
                        "fast": bool(data.get("fast", True)),
                        "max_height": data.get("max_height"),
                        "prefer": data.get("prefer"),
                        "format": data.get("format"),
                        "episodes": bool(data.get("episodes")),
                        "audio_lang": str(data.get("audio_lang") or ""),
                        "no_cache": bool(data.get("no_cache", False)),
                    "audio_lang": str(data.get("audio_lang") or ""),
                        "max_seconds": data.get("max_seconds"),
                        "download": bool(data.get("download")),
                        "download_dir": str(self.library.root),
                    },
                )
            except RuntimeError as exc:
                # A busy worker is a normal condition, not a server fault.
                # The UI retries; the terminal stays free of tracebacks.
                self._json({"error": str(exc), "busy": True}, status=429)
                return
            self._json({"job": job_id})
            return
        if path.startswith("/api/job/") and path.endswith("/cancel"):
            job_id = path[len("/api/job/"):-len("/cancel")]
            self._json({"ok": self.server.jobs.cancel(job_id)})  # type: ignore[attr-defined]
            return
        if path == "/api/progress":
            item_id = str(data.get("id") or "")
            position = data.get("position")
            duration = data.get("duration")
            if item_id and isinstance(position, (int, float)):
                self.library.progress[item_id] = {
                    "position": float(position),
                    "duration": float(duration or 0),
                }
                self.library.save_state()
            self._json({"ok": True})
            return
        if path == "/api/warm":
            mode = str(data.get("mode") or "")
            urls = _warm_urls(self.server.site_stats, mode if mode in ("anime", "live") else None)  # type: ignore[attr-defined]
            queued = self.server.warm_sites_async(urls)  # type: ignore[attr-defined]
            self._json({"ok": True, "warming": queued})
            return
        if path == "/api/scan":
            self.library.scan()
            self._json({"ok": True, "count": len(self.library.items)})
            return
        self._error(404, "not found")

    # ------------------------------------------------------------------ #

    def _json(self, payload: Any, *, status: int = 200) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def _error(self, status: int, message: str) -> None:
        data = json.dumps({"error": message}).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def _send_file(self, path: Path, *, ranged: bool = False) -> None:
        if not path.is_file():
            self._error(404, "not found")
            return
        size = path.stat().st_size
        ctype = MIME_OVERRIDES.get(path.suffix.lower())
        if not ctype:
            ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"

        start, end = 0, size - 1
        status = 200
        range_header = self.headers.get("Range") if ranged else None
        if range_header:
            match = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
            if match:
                first, last = match.group(1), match.group(2)
                if first:
                    start = int(first)
                    if last:
                        end = min(int(last), size - 1)
                elif last:
                    # suffix range: last N bytes
                    start = max(0, size - int(last))
                if start > end or start >= size:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.end_headers()
                    return
                status = 206

        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        # The UI changes often; a stale cached page would keep an old bug
        # alive after the server has been fixed.
        self.send_header(
            "Cache-Control", "no-store" if path.suffix.lower() == ".html" else "no-cache"
        )
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()

        if self.command == "HEAD":
            return
        with open(path, "rb") as handle:
            handle.seek(start)
            remaining = length
            while remaining > 0:
                chunk = handle.read(min(64 * 1024, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _image(self, url: str) -> None:
        """Cache and proxy cover art so the browser can show it freely."""
        if not url.startswith(("http://", "https://")):
            self._error(400, "bad image url")
            return
        cache = self.server.image_cache  # type: ignore[attr-defined]
        data = cache.get(url)
        if data is None:
            # Many image CDNs hotlink-protect: first try bare, then with
            # the image's own origin as Referer (what a browser sends
            # when the cover is embedded on a same-origin page).
            parsed = urllib.parse.urlsplit(url)
            origin = f"{parsed.scheme}://{parsed.netloc}/"
            header_sets = [
                {"User-Agent": "Mozilla/5.0"},
                {"User-Agent": "Mozilla/5.0", "Referer": origin,
                 "Accept": "image/avif,image/webp,image/*,*/*;q=0.8"},
            ]
            last_exc = None
            for hdrs in header_sets:
                try:
                    request = urllib.request.Request(url, headers=hdrs)
                    with urllib.request.urlopen(request, timeout=15) as response:
                        data = response.read()
                    last_exc = None
                    break
                except Exception as exc:  # noqa: BLE001 - retry then 502
                    last_exc = exc
            if data is None:
                self._error(502, str(last_exc))
                return
            if len(cache) > 200:
                cache.clear()
            cache[url] = data
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def _subcache(self, key: str) -> None:
        """Serve a subtitle body captured by the engine browser."""
        got = subcache.fetch(key or "")
        if got is None:
            self._error(404, "not found")
            return
        body, ctype = got
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, max-age=600")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _proxy(self, query: dict[str, list[str]]) -> None:
        """Fetch a remote URL for the player (avoids CORS headaches)."""
        ctx_id = (query.get("ctx") or [""])[0]
        ctx = self.server.stream_contexts.get(ctx_id) if ctx_id else None  # type: ignore[attr-defined]
        self._proxy_url((query.get("url") or [""])[0], ctx, ctx_id)

    def _proxy_url(
        self, url: str, ctx: dict[str, Any] | None = None, ctx_id: str = ""
    ) -> None:
        url = re.sub(r"^(https?)://+", r"\1://", url or "", flags=re.I)
        if not url.startswith(("http://", "https://")):
            self._error(400, "only http(s) URLs are supported")
            return
        range_header = self.headers.get("Range")

        # Replay the exact context the engine captured from the browser.
        # CDNs frequently 403 without the right Referer / Origin / cookies.
        headers: dict[str, str] = {}
        if ctx:
            headers.update(
                {k.lower(): str(v) for k, v in replayable_headers(
                    ctx.get("headers") or {}
                ).items()}
            )
            ua = ctx.get("user_agent") or headers.get("user-agent")
            referer = ctx.get("referer") or headers.get("referer")
            origin = ctx.get("origin") or headers.get("origin")
            cookies = ctx.get("cookies") or {}
            if cookies:
                headers["cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
        else:
            ua = self.headers.get("User-Agent", "Mozilla/5.0")
            referer = self.headers.get("Referer")
            origin = None
        # A request without a user agent looks like a script, and hosts
        # that serve media only to browsers answer 403.
        if not ua:
            ua = DEFAULT_UA
        if ua:
            headers["user-agent"] = str(ua)
        if referer:
            headers["referer"] = str(referer)
        if origin:
            headers["origin"] = str(origin)
        # Segment-like responses are fetched whole and ranged after
        # rewrite/unwrap (see _looks_like_segment); everything else
        # (e.g. a plain MP4 being seeked) forwards Range upstream.
        if range_header and not _looks_like_segment(url):
            headers["range"] = range_header

        # Fetch through the engine HTTP stack (fetch_sync), NOT raw
        # urllib: CDNs that fingerprint-block CPython TLS (403) pass
        # via the curl / Android-OkHttp bridge fallbacks the engine
        # already verified this URL with.  A proxy that re-verifies
        # with a weaker transport than the engine is useless.
        last_error = ""
        for attempt in range(1, PROXY_ATTEMPTS + 1):
            resp = fetch_sync(url, headers=headers, timeout=PROXY_TIMEOUT)
            if resp.status == 0:
                # Transport failure: safe to retry.
                last_error = resp.error or "transport failure"
                if attempt < PROXY_ATTEMPTS:
                    time.sleep(PROXY_RETRY_DELAY * attempt)
                    continue
                self._log_error(f"upstream failure for {url}: {last_error}")
                self._error(502, last_error)
                return
            # A gateway error or a rate limit is worth another try: the
            # very same URL works a second later.
            if resp.status in (429, 500, 502, 503, 504) and attempt < PROXY_ATTEMPTS:
                time.sleep(PROXY_RETRY_DELAY * attempt)
                continue
            # A subtitle file is often served by a host that refuses the
            # video's referer.  One plain retry without the captured
            # context is worth it: it is the difference between a working
            # subtitle track and no subtitles at all.
            if resp.status in (401, 403) and _is_subtitle_url(
                url, resp.headers.get("content-type", "")
            ):
                # Some subtitle hosts refuse the video's captured
                # headers but *require* the page Referer; others
                # refuse any referer.  Try referer-preserving first,
                # then the fully plain retry.
                if self._proxy_subtitle_plain(
                    url,
                    headers,
                    referer=headers.get("referer") or None,
                    origin=headers.get("origin") or None,
                ):
                    return
                if self._proxy_subtitle_plain(url, headers):
                    return
            if resp.status >= 400:
                # Surface the real status so the UI can say "expired /
                # forbidden" instead of retrying forever.
                self._log_error(f"upstream HTTP {resp.status} for {url}")
                self._error(resp.status, f"upstream HTTP {resp.status}")
                return
            self._send_upstream(_FetchedResponse(resp), url, ctx_id)
            return

    def _proxy_subtitle_plain(
        self,
        url: str,
        headers: dict[str, str],
        referer: str | None = None,
        origin: str | None = None,
    ) -> bool:
        """Fetch a refused subtitle without the captured context.

        Subtitles live on another host than the video and frequently reject
        the video's captured headers.  A plain retry is the difference
        between a working subtitle track and no subtitles at all; keeping
        the page Referer/Origin (but dropping cookies and captured
        headers) covers hosts that require the referer to serve the file.
        """
        plain_headers = {"User-Agent": headers.get("user-agent", DEFAULT_UA)}
        if referer:
            plain_headers["Referer"] = referer
        if origin:
            plain_headers["Origin"] = origin
        resp = fetch_sync(url, headers=plain_headers, timeout=PROXY_TIMEOUT)
        if resp.status == 0 or resp.status >= 400:
            self._log_error(f"subtitle retry failed for {url}: HTTP {resp.status}")
            return False
        data = resp.body or b""
        ctype = resp.headers.get("content-type", "text/vtt")
        data, ctype = _to_webvtt(data, ctype, url)
        self.send_response(resp.status or 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)
        return True

    def _send_upstream(
        self, response: Any, url: str, ctx_id: str
    ) -> None:
        """Relay an upstream response to the player.

        Playlists and subtitles are read into memory because their content
        has to be rewritten.  A media segment is streamed through in chunks:
        buffering a six megabyte segment for every parallel request is what
        made the player stall on a small machine.
        """
        ctype = response.headers.get("Content-Type", "application/octet-stream")
        status = getattr(response, "status", 200) or 200
        content_range = response.headers.get("Content-Range")
        length_header = response.headers.get("Content-Length")

        head = response.read(PROXY_CHUNK)
        is_playlist = head[:512].lstrip().startswith(b"#EXTM3U")
        is_subtitle = _is_subtitle_url(url, ctype)
        client_range = self.headers.get("Range")
        seg_like = _looks_like_segment(url)
        low_url = url.lower()
        png_wrapped = head[:4] == b"\x89PNG" and (
            ".ts" in low_url or "segment" in low_url or ctype.startswith("image/"))

        if is_playlist or is_subtitle or png_wrapped or (client_range and seg_like):
            body = head + response.read()
            if is_playlist:
                if len(body) > PROXY_MAX_BUFFER:
                    body = body[:PROXY_MAX_BUFFER]
                # Every URL in a playlist must come back through this proxy:
                # hls.js uses absolute segment URLs verbatim, which would make
                # the browser fetch them without the context.
                body = _rewrite_hls(body, url, ctx_id)
            if is_subtitle:
                if len(body) > PROXY_MAX_BUFFER:
                    body = body[:PROXY_MAX_BUFFER]
                # A subtitle file must be something a browser can render.
                body, ctype = _to_webvtt(body, ctype, url)
            # Hybrid PNG-wrapped TS segments: unwrap before relaying.
            if png_wrapped and not is_playlist and not is_subtitle:
                unwrapped = _unwrap_png_ts(body)
                if unwrapped is not None:
                    body = unwrapped
                    ctype = "video/mp2t"
            # Range requests (native HLS players send them per segment)
            # are sliced from the final representation served here, so
            # Content-Range always describes the bytes actually sent.
            if client_range and seg_like and not is_playlist and not is_subtitle:
                parsed = _parse_range(client_range, len(body))
                if parsed is not None:
                    start, end = parsed
                    if start >= len(body):
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{len(body)}")
                        self.send_header("Access-Control-Allow-Origin", "*")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    chunk = body[start:end]
                    self.send_response(206)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end - 1}/{len(body)}")
                    self.send_header("Content-Length", str(len(chunk)))
                    self.end_headers()
                    if self.command != "HEAD":
                        self.wfile.write(chunk)
                    return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
            return

        # A media segment: pass the bytes straight through.
        total: int | None = None
        if length_header and length_header.isdigit():
            total = int(length_header)
        if seg_like and total is not None and 0 < total <= 24 * 1024 * 1024:
            # Buffer the whole segment before answering: upstream resets
            # mid-body otherwise reach the player as truncated fragments,
            # which it can only skip past. A short read raises here,
            # before any header is sent, so the caller's retry loop
            # simply re-fetches the segment.
            body = head + response.read()
            if len(body) < total:
                raise ConnectionError(f"truncated segment {len(body)}/{total} for {url}")
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Accept-Ranges", "bytes")
            if content_range:
                self.send_header("Content-Range", content_range)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
            return
        if total is None:
            # Unknown length (a chunked upstream): the body has to be
            # measured before the headers can be sent.
            body = head + response.read()
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Accept-Ranges", "bytes")
            if content_range:
                self.send_header("Content-Range", content_range)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
            return

        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Accept-Ranges", "bytes")
        if content_range:
            self.send_header("Content-Range", content_range)
        self.send_header("Content-Length", str(total))
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            self.wfile.write(head)
            while True:
                chunk = response.read(PROXY_CHUNK)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            # The player aborted the segment (it seeked away or switched
            # source).  Nothing left to do.
            pass

    def _log_error(self, message: str) -> None:
        """Make an upstream failure visible in the server log.

        The access log only shows the status code; a 502 without a reason
        is impossible to diagnose.
        """
        try:
            sys.stderr.write(f"[proxy] {message}\n")
            sys.stderr.flush()
        except Exception:
            pass


def _warm_urls(stats: dict, mode: str | None = None, per_mode: int = 3) -> list[str]:
    """Top sites by track record, for the background warm pool."""
    modes = [mode] if mode in ("anime", "live") else ["anime", "live"]
    out: list[str] = []
    for m in modes:
        entries = sitedir.load_sites(m)
        def _score(e: dict) -> int:
            st = stats.get(e.get("url", "")) or {}
            return int(st.get("ok") or 0) * 3 - int(st.get("fail") or 0)

        ranked = sorted(entries, key=lambda e: -_score(e))
        for e in ranked[:per_mode]:
            u = e.get("url") or ""
            if u and u not in out:
                out.append(u)
    return out


class PlayerServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    # Default listen backlog (5) overflows under poll bursts on the
    # embedded runtime, resetting connections; 128 absorbs them.
    request_queue_size = 128

    def __init__(self, address: tuple[str, int], library: MediaLibrary) -> None:
        self.library = library
        self.jobs = JobManager()
        # Start Chromium in the background: the first search should not pay
        # for the browser launch.
        self.jobs.worker.warmup()
        self.image_cache: dict[str, bytes] = {}
        # Which stream sites actually produced a playable stream.  Persisted
        # so "Auto" still picks a working server after a restart.
        self.site_stats = _load_site_stats()
        self._warm_inflight: set[str] = set()
        self.warm_sites_async(_warm_urls(self.site_stats))
        # Request contexts captured by the engine, keyed by ctx-N.  The
        # player registers one before loading a discovered stream.
        self.stream_contexts: dict[str, dict[str, Any]] = {}
        self.context_counter = 0
        self.context_lock = threading.Lock()
        super().__init__(address, PlayerHandler)


    def warm_sites_async(self, urls: list[str]) -> list[str]:
        """Kick off background homepage warming for sites not already in
        flight.  Returns the URLs actually queued."""
        todo = []
        for u in urls:
            if u and u not in self._warm_inflight:
                self._warm_inflight.add(u)
                todo.append(u)
        if todo:
            def _go() -> None:
                try:
                    self.jobs.worker.warm_sites(todo)
                finally:
                    for u in todo:
                        self._warm_inflight.discard(u)

            threading.Thread(target=_go, daemon=True).start()
        return todo


def serve(
    root: str | Path,
    *,
    host: str = "127.0.0.1",
    port: int = 8787,
    open_browser: bool = True,
) -> None:
    """Start the player server and block until interrupted."""
    library = MediaLibrary(Path(root))
    server = PlayerServer((host, port), library)
    url = f"http://{host}:{port}/"
    print(f"\n  mediafinder player: {url}")
    print(f"  library: {library.root}  ({len(library.items)} items)")
    print("  Ctrl+C to stop\n")
    if open_browser:
        import webbrowser

        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    finally:
        library.save_state()
        server.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local touch-friendly media player")
    parser.add_argument("root", nargs="?", default=".", help="directory with your media files")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args(argv)
    serve(args.root, host=args.host, port=args.port, open_browser=not args.no_browser)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
