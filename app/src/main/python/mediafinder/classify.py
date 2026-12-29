"""Classify URLs and content types without any site-specific knowledge.

The rules here are protocol-level, not site-level: every streaming site on the
web ultimately speaks HLS, DASH or plain progressive HTTP.
"""

from __future__ import annotations

import re
from urllib.parse import parse_qs, unquote, urlsplit

from .models import MediaKind

# --------------------------------------------------------------------------- #
# Extension tables (protocol level)
# --------------------------------------------------------------------------- #

EXT_KIND: dict[str, MediaKind] = {
    "m3u8": MediaKind.M3U8,
    "m3u": MediaKind.M3U8,
    "mpd": MediaKind.MPD,
    "mp4": MediaKind.MP4,
    "m4v": MediaKind.MP4,
    "mov": MediaKind.MP4,
    "mkv": MediaKind.MP4,
    "webm": MediaKind.WEBM,
    "ogv": MediaKind.WEBM,
    "ogg": MediaKind.AUDIO,
    "oga": MediaKind.AUDIO,
    "mp3": MediaKind.AUDIO,
    "m4a": MediaKind.AUDIO,
    "aac": MediaKind.AUDIO,
    "wav": MediaKind.AUDIO,
    "flac": MediaKind.AUDIO,
    "vtt": MediaKind.SUBTITLE,
    "srt": MediaKind.SUBTITLE,
    "ass": MediaKind.SUBTITLE,
    "ssa": MediaKind.SUBTITLE,
    "ts": MediaKind.UNKNOWN,
    "m4s": MediaKind.UNKNOWN,
    "cmfv": MediaKind.MP4,
    "cmfa": MediaKind.AUDIO,
}

CONTENT_TYPE_KIND: tuple[tuple[str, MediaKind], ...] = (
    ("mpegurl", MediaKind.M3U8),
    ("x-mpegurl", MediaKind.M3U8),
    ("apple.mpegurl", MediaKind.M3U8),
    ("dash+xml", MediaKind.MPD),
    ("video/mp4", MediaKind.MP4),
    ("video/x-matroska", MediaKind.MP4),
    ("video/webm", MediaKind.WEBM),
    # A raw MPEG-TS segment is one *piece* of a playlist, not a stream:
    # no browser plays it on its own.
    ("video/mp2t", MediaKind.UNKNOWN),
    ("audio/mp4", MediaKind.AUDIO),
    ("audio/mpeg", MediaKind.AUDIO),
    ("audio/aac", MediaKind.AUDIO),
    ("audio/ogg", MediaKind.AUDIO),
    ("audio/wav", MediaKind.AUDIO),
    # Subtitle files.  A site that serves them may also label an HLS
    # subtitle rendition this way, which is exactly how they are found.
    ("text/vtt", MediaKind.SUBTITLE),
    ("application/x-subrip", MediaKind.SUBTITLE),
    ("application/ttml+xml", MediaKind.SUBTITLE),
    ("application/octet-stream", MediaKind.UNKNOWN),
)

IMAGE_EXT = {
    "jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "bmp", "ico", "jxl",
}

# Patterns that strongly suggest a media manifest even without an extension.
# Order matters: the first match wins.
MANIFEST_HINTS: tuple[tuple[str, MediaKind], ...] = (
    (".m3u8", MediaKind.M3U8),
    ("master.m3u8", MediaKind.M3U8),
    ("playlist.m3u8", MediaKind.M3U8),
    ("index.m3u8", MediaKind.M3U8),
    ("chunklist", MediaKind.M3U8),
    ("media.m3u8", MediaKind.M3U8),
    (".mpd", MediaKind.MPD),
    ("manifest.mpd", MediaKind.MPD),
)

# Files that look like manifests but are not (PWA manifests, app caches...).
NOT_MEDIA_SUFFIXES = {"webmanifest", "manifest", "appcache", "json", "xml", "html", "htm", "php", "asp", "aspx"}

# Tokens that mark a URL as pointing at a player/embed page.
EMBED_HINTS = (
    "/embed", "/embed/", "/player", "/player/", "/iframe", "/videoembed",
    "/watch?v=", "/e/", "/v/",
)

QUALITY_RE = re.compile(r"(?<![a-z0-9])(\d{3,4})[pi](?![a-z0-9])", re.I)
QUALITY_WORDS = {
    "4k": "2160p", "uhd": "2160p", "8k": "4320p", "fhd": "1080p",
    "fullhd": "1080p", "full-hd": "1080p", "hd": "720p", "sd": "480p",
}

# Heights a label may legitimately refer to.
KNOWN_HEIGHTS = (144, 240, 360, 480, 540, 720, 1080, 1440, 2160, 4320)

# Query parameters that name the quality explicitly.
QUALITY_QUERY_KEYS = ("quality", "height", "res", "resolution", "size", "label")


def _path_of(url: str) -> str:
    try:
        return unquote(urlsplit(url).path).lower()
    except ValueError:
        return ""


def suffix_of(url: str) -> str:
    """Return the lowercase file extension of a URL path (no dot)."""
    path = _path_of(url)
    name = path.rsplit("/", 1)[-1]
    if "." not in name:
        return ""
    return name.rsplit(".", 1)[-1]


def kind_from_content_type(content_type: str | None) -> MediaKind:
    if not content_type:
        return MediaKind.UNKNOWN
    ct = content_type.split(";")[0].strip().lower()
    for token, kind in CONTENT_TYPE_KIND:
        if token in ct:
            return kind
    if ct.startswith("video/"):
        return MediaKind.MP4
    if ct.startswith("audio/"):
        return MediaKind.AUDIO
    if ct.startswith("image/"):
        return MediaKind.IMAGE
    if ct in ("text/html", "application/xhtml+xml"):
        return MediaKind.UNKNOWN
    return MediaKind.UNKNOWN


def kind_from_url(url: str) -> MediaKind:
    """Best-effort media kind for a URL based on its shape."""
    if not url:
        return MediaKind.UNKNOWN
    low = url.lower()
    if low.startswith("blob:"):
        return MediaKind.UNKNOWN
    ext = suffix_of(url)
    if ext in EXT_KIND:
        return EXT_KIND[ext]
    if ext in IMAGE_EXT:
        return MediaKind.IMAGE
    if ext in NOT_MEDIA_SUFFIXES:
        # e.g. "manifest.webmanifest" - a PWA manifest, not a DASH one.
        if ext not in ("manifest",):
            return MediaKind.UNKNOWN
    # Manifest hints anywhere in the URL (query strings included).
    for hint, kind in MANIFEST_HINTS:
        if hint in low:
            return kind
    path = _path_of(url)
    if path.endswith("/playlist") or path.endswith("/master"):
        return MediaKind.M3U8
    # Query-string embedded media (e.g. ?url=foo.m3u8&token=...)
    from urllib.parse import parse_qs

    try:
        params = parse_qs(urlsplit(url).query)
    except ValueError:
        params = {}
    for values in params.values():
        for value in values:
            v = value.lower()
            if ".m3u8" in v:
                return MediaKind.M3U8
            if ".mpd" in v:
                return MediaKind.MPD
            if ".mp4" in v:
                return MediaKind.MP4
    return MediaKind.UNKNOWN


def is_media_url(url: str, content_type: str | None = None) -> bool:
    """True when the URL/content-type pair looks like playable media."""
    kind = kind_from_url(url)
    if kind in (
        MediaKind.M3U8, MediaKind.MPD, MediaKind.MP4, MediaKind.WEBM, MediaKind.AUDIO,
    ):
        return True
    ct_kind = kind_from_content_type(content_type)
    if ct_kind.is_direct_media:
        return True
    if kind == MediaKind.UNKNOWN and content_type:
        ct = content_type.split(";")[0].strip().lower()
        if ct.startswith(("video/", "audio/")):
            return True
    return False


def is_manifest_url(url: str) -> bool:
    return kind_from_url(url) in (MediaKind.M3U8, MediaKind.MPD)


def is_embed_url(url: str) -> bool:
    low = url.lower()
    path = _path_of(url)
    if any(h in path for h in ("/embed", "/player", "/iframe", "/videoembed")):
        return True
    if "/watch?" in low and ("v=" in low or "id=" in low):
        return True
    return False


def guess_quality(url: str) -> str | None:
    """Pull a quality label (1080p, 720p...) out of a URL or filename.

    Only the *meaningful* parts of the URL are inspected: the path and the
    few query parameters that name a quality.  A signed URL carries a
    random token in its query string, and a plain substring search there
    finds "sd" or "hd" by pure chance - which used to label a 720p stream
    as 480p and pick the wrong variant.
    """
    if not url:
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    path = unquote(parts.path).lower()
    query = unquote(parts.query).lower()

    m = QUALITY_RE.search(path)
    if m:
        value = int(m.group(1))
        if value in KNOWN_HEIGHTS:
            return f"{value}p"

    # A path segment that is exactly a known height: /720/index.m3u8
    for segment in re.split(r"[^a-z0-9]+", path):
        if segment.isdigit() and int(segment) in KNOWN_HEIGHTS:
            return f"{int(segment)}p"

    # Word labels, but only as whole tokens - never as a substring.
    tokens = set(re.split(r"[^a-z0-9]+", path))
    tokens.update(re.split(r"[^a-z0-9]+", query))
    for word, label in QUALITY_WORDS.items():
        if word in tokens:
            return label

    # Query parameters that name the quality explicitly.
    for key, values in parse_qs(query).items():
        if key.lower() not in QUALITY_QUERY_KEYS:
            continue
        for value in values:
            v = value.strip().lower().removesuffix("p")
            if v.isdigit() and int(v) in KNOWN_HEIGHTS:
                return f"{int(v)}p"
            if v in QUALITY_WORDS:
                return QUALITY_WORDS[v]
    return None


def quality_rank(quality: str | None) -> int:
    if not quality:
        return 0
    m = re.match(r"(\d{3,4})p", quality)
    return int(m.group(1)) if m else 0


__all__ = [
    "CONTENT_TYPE_KIND",
    "EXT_KIND",
    "guess_quality",
    "is_embed_url",
    "is_manifest_url",
    "is_media_url",
    "kind_from_content_type",
    "kind_from_url",
    "quality_rank",
    "suffix_of",
]
