"""A complete-enough HLS (RFC 8216) parser.

Supports master playlists (variant selection), media playlists (segment
lists), AES-128 keys, fMP4 initialisation segments, byte ranges and
discontinuities - everything needed to actually fetch the stream.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urljoin

_ATTR_RE = re.compile(r'([A-Za-z0-9_-]+)=("[^"]*"|[^,]*)')
_RES_RE = re.compile(r"^(\d+)x(\d+)$")


def parse_attributes(text: str) -> dict[str, str]:
    """Parse an HLS attribute list: ``KEY=VALUE,KEY="value"``."""
    out: dict[str, str] = {}
    for key, value in _ATTR_RE.findall(text or ""):
        value = value.strip()
        if value.startswith('"') and value.endswith('"'):
            value = value[1:-1]
        out[key.upper()] = value
    return out


@dataclass
class KeyInfo:
    method: str = "NONE"
    uri: str | None = None
    iv: str | None = None
    key_format: str | None = None
    resolved_uri: str | None = None


@dataclass
class Segment:
    uri: str
    duration: float = 0.0
    title: str = ""
    key: KeyInfo | None = None
    init: str | None = None
    byte_range: tuple[int, int] | None = None
    discontinuity: bool = False
    resolved: str = ""
    sequence: int = 0


@dataclass
class Variant:
    uri: str
    bandwidth: int = 0
    average_bandwidth: int = 0
    resolution: tuple[int, int] | None = None
    codecs: str | None = None
    frame_rate: float | None = None
    audio_group: str | None = None
    subtitle_group: str | None = None
    name: str | None = None
    resolved: str = ""
    is_iframe: bool = False
    # An ``#EXT-X-MEDIA`` audio rendition, recorded as a variant so the
    # playlist shape stays uniform.  It is *not* a playable video level:
    # handing it to a player as the stream gives sound without picture,
    # and handing a sibling video variant over without it gives picture
    # without sound.
    is_audio: bool = False
    language: str = ""
    default: bool = False

    @property
    def height(self) -> int:
        return self.resolution[1] if self.resolution else 0

    @property
    def width(self) -> int:
        return self.resolution[0] if self.resolution else 0

    def label(self) -> str:
        if self.resolution:
            return f"{self.resolution[1]}p"
        if self.bandwidth:
            return f"{int(self.bandwidth / 1000)}kbps"
        return "unknown"


@dataclass
class SubtitleTrack:
    """An alternate subtitle rendition declared by a master playlist."""

    uri: str = ""
    resolved: str = ""
    language: str = ""
    label: str = ""
    group: str = ""
    default: bool = False
    forced: bool = False


@dataclass
class Playlist:
    is_master: bool = False
    variants: list[Variant] = field(default_factory=list)
    subtitles: list[SubtitleTrack] = field(default_factory=list)
    segments: list[Segment] = field(default_factory=list)
    target_duration: float = 0.0
    media_sequence: int = 0
    endlist: bool = False
    playlist_type: str | None = None
    session_keys: list[KeyInfo] = field(default_factory=list)
    base_url: str = ""
    independent_segments: bool = False
    version: int = 0

    @property
    def duration(self) -> float:
        return sum(s.duration for s in self.segments)

    def variants_by_height(self) -> list[Variant]:
        return sorted(self.variants, key=lambda v: (v.height, v.bandwidth), reverse=True)


def _resolve(base: str, ref: str) -> str:
    if not ref:
        return ""
    try:
        return urljoin(base, ref)
    except ValueError:
        return ref


def parse_playlist(text: str, base_url: str = "") -> Playlist:
    """Parse an HLS playlist body."""
    pl = Playlist(base_url=base_url)
    if not text:
        return pl

    lines = [ln.strip() for ln in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    current_key: KeyInfo | None = None
    current_init: str | None = None
    pending_variant: dict[str, Any] | None = None
    pending_duration = 0.0
    pending_title = ""
    pending_discontinuity = False
    pending_byterange: tuple[int, int] | None = None
    seq = 0

    for raw in lines:
        if not raw:
            continue

        if raw.startswith("#EXTM3U"):
            pl.is_master = "#EXT-X-STREAM-INF" in text
            continue
        if raw.startswith("#EXT-X-VERSION:"):
            try:
                pl.version = int(raw.split(":", 1)[1])
            except ValueError:
                pass
            continue
        if raw.startswith("#EXT-X-TARGETDURATION:"):
            try:
                pl.target_duration = float(raw.split(":", 1)[1])
            except ValueError:
                pass
            continue
        if raw.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                pl.media_sequence = int(raw.split(":", 1)[1])
            except ValueError:
                pass
            continue
        if raw.startswith("#EXT-X-PLAYLIST-TYPE:"):
            pl.playlist_type = raw.split(":", 1)[1].strip()
            continue
        if raw.startswith("#EXT-X-INDEPENDENT-SEGMENTS"):
            pl.independent_segments = True
            continue
        if raw.startswith("#EXT-X-ENDLIST"):
            pl.endlist = True
            continue

        if raw.startswith("#EXT-X-STREAM-INF:"):
            attrs = parse_attributes(raw.split(":", 1)[1])
            pending_variant = attrs
            continue

        if raw.startswith("#EXT-X-I-FRAME-STREAM-INF:"):
            attrs = parse_attributes(raw.split(":", 1)[1])
            uri = attrs.get("URI", "")
            if uri:
                pl.variants.append(
                    Variant(
                        uri=uri,
                        resolved=_resolve(base_url, uri),
                        bandwidth=int(attrs.get("BANDWIDTH", 0) or 0),
                        resolution=_parse_resolution(attrs.get("RESOLUTION")),
                        codecs=attrs.get("CODECS"),
                        name=attrs.get("VIDEO"),
                        is_iframe=True,
                    )
                )
            continue

        if raw.startswith("#EXT-X-MEDIA:"):
            # Alternate renditions (audio/subtitles).  Audio is recorded as
            # a variant; subtitles are kept separately so the player can
            # offer them as tracks instead of trying to play them as video.
            attrs = parse_attributes(raw.split(":", 1)[1])
            kind = attrs.get("TYPE", "").upper()
            if kind == "AUDIO" and attrs.get("URI"):
                pl.variants.append(
                    Variant(
                        uri=attrs["URI"],
                        resolved=_resolve(base_url, attrs["URI"]),
                        bandwidth=0,
                        name=attrs.get("NAME"),
                        audio_group=attrs.get("GROUP-ID"),
                        is_audio=True,
                        language=attrs.get("LANGUAGE", ""),
                        default=attrs.get("DEFAULT", "").upper() == "YES",
                    )
                )
            elif kind == "SUBTITLES":
                uri = attrs.get("URI", "")
                pl.subtitles.append(
                    SubtitleTrack(
                        uri=uri,
                        resolved=_resolve(base_url, uri) if uri else "",
                        language=attrs.get("LANGUAGE", ""),
                        label=attrs.get("NAME", ""),
                        group=attrs.get("GROUP-ID", ""),
                        default=attrs.get("DEFAULT", "").upper() == "YES",
                        forced=attrs.get("FORCED", "").upper() == "YES",
                    )
                )
            continue

        if raw.startswith("#EXT-X-KEY:") or raw.startswith("#EXT-X-SESSION-KEY:"):
            attrs = parse_attributes(raw.split(":", 1)[1])
            key = KeyInfo(
                method=attrs.get("METHOD", "NONE").upper(),
                uri=attrs.get("URI"),
                iv=attrs.get("IV"),
                key_format=attrs.get("KEYFORMAT"),
            )
            key.resolved_uri = _resolve(base_url, key.uri) if key.uri else None
            if raw.startswith("#EXT-X-SESSION-KEY:"):
                pl.session_keys.append(key)
                if current_key is None or current_key.method == "NONE":
                    current_key = key
            else:
                current_key = key
            continue

        if raw.startswith("#EXT-X-MAP:"):
            attrs = parse_attributes(raw.split(":", 1)[1])
            uri = attrs.get("URI", "")
            current_init = _resolve(base_url, uri) if uri else None
            continue

        if raw.startswith("#EXT-X-BYTERANGE:"):
            value = raw.split(":", 1)[1]
            try:
                if "@" in value:
                    length, offset = value.split("@", 1)
                    pending_byterange = (int(length), int(offset))
                else:
                    pending_byterange = (int(value), -1)
            except ValueError:
                pending_byterange = None
            continue

        if raw.startswith("#EXTINF:"):
            value = raw.split(":", 1)[1]
            dur_text = value.split(",", 1)[0]
            try:
                pending_duration = float(dur_text)
            except ValueError:
                pending_duration = 0.0
            pending_title = value.split(",", 1)[1] if "," in value else ""
            continue

        if raw.startswith("#EXT-X-DISCONTINUITY"):
            pending_discontinuity = True
            continue

        if raw.startswith("#"):
            continue

        # A URI line.
        if pending_variant is not None:
            attrs = pending_variant
            pl.is_master = True
            pl.variants.append(
                Variant(
                    uri=raw,
                    resolved=_resolve(base_url, raw),
                    bandwidth=int(attrs.get("BANDWIDTH", 0) or 0),
                    average_bandwidth=int(attrs.get("AVERAGE-BANDWIDTH", 0) or 0),
                    resolution=_parse_resolution(attrs.get("RESOLUTION")),
                    codecs=attrs.get("CODECS"),
                    frame_rate=_parse_float(attrs.get("FRAME-RATE")),
                    audio_group=attrs.get("AUDIO"),
                    subtitle_group=attrs.get("SUBTITLES"),
                    name=attrs.get("VIDEO") or attrs.get("NAME"),
                )
            )
            pending_variant = None
            continue

        pl.segments.append(
            Segment(
                uri=raw,
                resolved=_resolve(base_url, raw),
                duration=pending_duration,
                title=pending_title,
                key=current_key,
                init=current_init,
                byte_range=pending_byterange,
                discontinuity=pending_discontinuity,
                sequence=seq,
            )
        )
        seq += 1
        pending_duration = 0.0
        pending_title = ""
        pending_discontinuity = False
        pending_byterange = None

    return pl


def _parse_resolution(value: str | None) -> tuple[int, int] | None:
    if not value:
        return None
    m = _RES_RE.match(value.strip())
    if not m:
        return None
    return int(m.group(1)), int(m.group(2))


def _parse_float(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return float(value)
    except ValueError:
        return None


def select_variant(
    playlist: Playlist,
    *,
    max_height: int | None = None,
    prefer: str | None = None,
) -> Variant | None:
    """Pick the best variant from a master playlist."""
    candidates = [v for v in playlist.variants if not v.is_iframe]
    if not candidates:
        return None
    if prefer:
        wanted = prefer.lower()
        for v in candidates:
            if v.label().lower() == wanted or (wanted == "best" and v is max(candidates, key=lambda x: (x.height, x.bandwidth))):
                return v
        for v in candidates:
            if wanted in v.label().lower() or (v.name and wanted in v.name.lower()):
                return v
    if max_height:
        fitting = [v for v in candidates if v.height and v.height <= max_height]
        if fitting:
            return max(fitting, key=lambda x: (x.height, x.bandwidth))
        candidates = [v for v in candidates if v.height] or candidates
    return max(candidates, key=lambda x: (x.height, x.bandwidth or x.average_bandwidth))


__all__ = [
    "KeyInfo",
    "Playlist",
    "Segment",
    "Variant",
    "parse_attributes",
    "parse_playlist",
    "select_variant",
]
