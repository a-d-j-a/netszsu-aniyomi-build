"""Data models shared across mediafinder."""

from __future__ import annotations

import time
from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any

from .util import replayable_headers


class MediaKind(str, Enum):
    """The kind of thing a candidate URL points at."""

    MP4 = "mp4"
    M3U8 = "m3u8"
    MPD = "mpd"
    WEBM = "webm"
    AUDIO = "audio"
    SUBTITLE = "subtitle"
    IMAGE = "image"
    EMBED = "embed"
    IFRAME = "iframe"
    UNKNOWN = "unknown"

    @property
    def is_manifest(self) -> bool:
        return self in (MediaKind.M3U8, MediaKind.MPD)

    @property
    def is_direct_media(self) -> bool:
        return self in (
            MediaKind.MP4,
            MediaKind.M3U8,
            MediaKind.MPD,
            MediaKind.WEBM,
            MediaKind.AUDIO,
        )


# --------------------------------------------------------------------------- #
# HTTP context
# --------------------------------------------------------------------------- #


@dataclass
class HttpContext:
    """Everything needed to replay a request outside the browser.

    A large number of media CDNs refuse requests that do not carry the exact
    Referer / Origin / User-Agent / cookies that the page used.  We therefore
    capture the browser's own request context and replay it verbatim.
    """

    user_agent: str = ""
    referer: str = ""
    origin: str = ""
    headers: dict[str, str] = field(default_factory=dict)
    cookies: dict[str, str] = field(default_factory=dict)

    def request_headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h: dict[str, str] = {}
        if self.user_agent:
            h["User-Agent"] = self.user_agent
        if self.referer:
            h["Referer"] = self.referer
        if self.origin:
            h["Origin"] = self.origin
        # The content encoding is negotiated by whoever performs the
        # request: replaying the browser's "gzip, br" would make the
        # server answer with a body this client cannot decode.  The
        # "Sec-Fetch-*" headers describe the browser's own relationship to
        # the page and are a lie once the request is replayed - hosts that
        # check them answer 403.
        for k, v in replayable_headers(self.headers).items():
            h[k] = v
        if self.cookies:
            h["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        if extra:
            h.update(extra)
        return h

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# --------------------------------------------------------------------------- #
# Candidates
# --------------------------------------------------------------------------- #


@dataclass
class MediaCandidate:
    """A discovered media (or embed) URL plus provenance and replay context.

    A single URL is often sighted by several channels at once (a direct file
    may also appear in JSON-LD and in the DOM).  ``source`` holds the
    strongest channel; ``sources`` holds every channel that found it.
    """

    url: str
    kind: MediaKind = MediaKind.UNKNOWN
    source: str = "unknown"
    sources: list[str] = field(default_factory=list)
    confidence: float = 0.5
    ctx: HttpContext = field(default_factory=HttpContext)
    mime: str | None = None
    quality: str | None = None
    width: int | None = None
    height: int | None = None
    duration: float | None = None
    size: int | None = None
    # Extra structured info, e.g. {"variants": [...]} for an HLS master.
    meta: dict[str, Any] = field(default_factory=dict)
    found_at: float = field(default_factory=time.time)

    def __post_init__(self) -> None:
        if not self.sources:
            self.sources = [self.source]

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["kind"] = self.kind.value
        return d

    def summary(self) -> str:
        bits = [f"{self.kind.value.upper():6}", f"{self.confidence:0.2f}", f"[{self.source}]"]
        if self.quality:
            bits.append(self.quality)
        if self.width and self.height:
            bits.append(f"{self.width}x{self.height}")
        if self.duration:
            bits.append(f"{self.duration:.0f}s")
        return " ".join(bits)


# --------------------------------------------------------------------------- #
# Search
# --------------------------------------------------------------------------- #


@dataclass
class SearchInput:
    """A discovered search affordance on a site."""

    selector: str
    tag: str = "input"
    input_type: str = ""
    name: str = ""
    placeholder: str = ""
    aria_label: str = ""
    score: float = 0.0
    visible: bool = True
    in_search_form: bool = False
    form_action: str = ""
    notes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class SearchResult:
    """A candidate result row discovered on a search-results page."""

    url: str
    title: str = ""
    snippet: str = ""
    position: int = 0
    score: float = 0.0
    reasons: list[str] = field(default_factory=list)
    container: str = ""
    thumbnail: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class Extraction:
    """Everything discovered on a single page."""

    url: str = ""
    final_url: str = ""
    title: str = ""
    candidates: list[MediaCandidate] = field(default_factory=list)
    iframes: list[str] = field(default_factory=list)
    frames_probed: int = 0
    notes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "url": self.url,
            "final_url": self.final_url,
            "title": self.title,
            "candidates": [c.to_dict() for c in self.candidates],
            "iframes": self.iframes,
            "frames_probed": self.frames_probed,
            "notes": self.notes,
        }


__all__ = [
    "Extraction",
    "HttpContext",
    "MediaCandidate",
    "MediaKind",
    "SearchInput",
    "SearchResult",
]
