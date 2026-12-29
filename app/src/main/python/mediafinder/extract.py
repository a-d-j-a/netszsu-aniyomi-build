"""Extraction: fuse every observation channel into ranked media candidates.

Channels, in descending order of trustworthiness:

1. the browser actually requested it (network)
2. a player engine's API was handed it (runtime)
3. it is in the DOM / shadow DOM / inline script / structured data
4. it merely looks like media by URL shape (weakest, still useful)
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import replace
from typing import Any

from playwright.async_api import Frame, Page

from .classify import guess_quality, kind_from_url
from .models import Extraction, MediaCandidate, MediaKind
from .util import is_noise_host
from .network import NetworkRecorder
from .util import absolutize

# Confidence per discovery channel.
CONFIDENCE = {
    "network-response": 0.98,
    "network-request": 0.90,
    "player-api": 0.88,
    "video-element": 0.86,
    "post-message": 0.86,
    "socket-message": 0.86,
    "inline-script": 0.82,
    "sniffed-player": 0.80,
    "json-ld": 0.80,
    "json-api": 0.79,
    "meta": 0.78,
    "hook-setter": 0.78,
    "hook-attr": 0.76,
    "hook-fetch": 0.74,
    "hook-xhr": 0.74,
    "resource-timeline": 0.72,
    "player-link": 0.70,
    "dom-attr": 0.66,
    "srcdoc": 0.66,
    "srcdoc-script": 0.64,
    "iframe": 0.62,
    "embed": 0.60,
}

# Channels that prove the player is *live* right now.  A URL list mined from
# a script or a global config object is not proof: those lists are often
# pre-generated and expire within minutes.
LIVE_SOURCES = (
    "network-response",
    "network-request",
    "player-api",
    "video-element",
    "post-message",
    "socket-message",
)

# The same, but including a JSON API that the browser fetched *during this
# run*.  Such a document is generated on the spot, so its stream URLs are
# fresh - unlike a static list embedded in the page.
LIVE_SOURCES_WIDE = LIVE_SOURCES + ("json-api",)

# Only embed-ish URLs get the "embed" treatment even if they look like media.
IFRAME_SOURCES = {"iframe"}

# Media URLs embedded inside JSON string values.
_JSON_MEDIA_RE = re.compile(
    r"https?://[^\s\"'<>\\]+?\.(?:m3u8|mpd|mp4|m4v|webm|mov|m4a|mp3|aac)(?:\?[^\s\"'<>\\]*)?",
    re.I,
)

# Subtitle URLs embedded inside JSON string values.  A site that offers
# subtitles often keeps them in an API payload next to the stream URL.
_JSON_SUBTITLE_RE = re.compile(
    r"https?://[^\s\"'<>\\]+?\.(?:vtt|srt|ass|ssa)(?:\?[^\s\"'<>\\]*)?",
    re.I,
)

# A subtitle URL that is not a plain file: many sites serve them as an
# HLS playlist (a single-segment "media playlist" with the cues in it).
_SUBTITLE_URL_RE = re.compile(
    r"\.(?:vtt|srt|ass|ssa)(?:\?|$)|(?:subtitle|subtitles|caption|captions|"
    r"subs)[/_.-]",
    re.I,
)

# A WebVTT file that carries thumbnails, not dialogue.  Players use these
# to show a preview strip of the video, and they are not subtitles.
_THUMBNAIL_VTT_RE = re.compile(
    r"(?:thumbnail|sprite|preview|storyboard|scrub|chapters?)", re.I
)

# A script or a stylesheet is never a subtitle, whatever its name says.
# A player bundles files called "assSubtitles.js" and "ownSubtitles.js",
# and those are code - not dialogue.
_NOT_A_SUBTITLE_FILE_RE = re.compile(
    r"\.(?:js|mjs|cjs|css|map|json|wasm|png|jpe?g|gif|webp|avif|svg|ico|woff2?|"
    r"ttf|otf|eot|mp4|webm|mkv|avi|mov|m3u8|m3u|mpd|ts|m4s|m4v|aac|mp3|ogg|wav|flac)(?:\?|$)",
    re.I,
)

# Frames and widgets that are never the media we are after.
_NOISE_FRAME_RE = re.compile(
    r"(doubleclick|googlesyndication|adservice|adnxs|amazon-adsystem|"
    r"criteo|taboola|outbrain|adsafeprotected|adscale|pubmatic|rubiconproject|"
    r"scorecardresearch|quantserve|hotjar|clarity\.ms|google-analytics|"
    r"facebook\.net|connect\.facebook|"
    # Bot-challenge widgets: they are never a player.
    r"challenges\.cloudflare\.com|hcaptcha\.com|recaptcha|arkoselabs|"
    r"funcaptcha|geetest|poW|captcha-delivery)",
    re.I,
)

# How long a DOM probe may wait for a frame's renderer.  A busy player
# page can take tens of seconds to answer, and by then the answer is
# worthless: the stream has to be caught while it is being fetched.
PROBE_TIMEOUT = 5.0

# Widgets that are *interactive* but never carry the media.  Following a
# comment box wastes a navigation and, worse, makes the engine believe it
# has found a player.  The words are generic: no domain is special-cased.
_NON_PLAYER_RE = re.compile(
    r"(comment|comments|discussion|forum|reply|replies|chat|chatbox|"
    r"livechat|feedback|social|share|sharing|related|recommend|recommendation|"
    r"newsletter|subscribe|notification|notification[s]?-|"
    r"rating|review|review[s]?-|poll|survey|support|help|faq|"
    r"login|signin|signup|register|profile|account|"
    r"advertisement|adsbygoogle|sponsor)",
    re.I,
)


# Social-sharing and social-login widgets are never the player, no matter
# which site embeds them.  They are matched on the *host* (not on the URL
# text), so a page whose path merely contains "share" is not caught.
def _is_share_host(url: str) -> bool:
    """Is this URL a social-sharing widget?"""
    return is_noise_host(url)


def _is_non_player_widget(*values: str) -> bool:
    """Does this label describe a widget that cannot be the player?"""
    for value in values:
        if not value:
            continue
        if _NON_PLAYER_RE.search(value):
            return True
    return False


def _is_noise_frame(frame: Frame) -> bool:
    """Ad and telemetry frames never contain the media we are after."""
    try:
        url = frame.url or ""
    except Exception:
        return False
    if not url or url.startswith("about:"):
        return True
    if _NOISE_FRAME_RE.search(url):
        return True
    if _is_share_host(url):
        return True
    try:
        if _is_non_player_widget(frame.name or ""):
            return True
    except Exception:
        pass
    return False


def _is_subtitle_request(url: str) -> bool:
    """Does this URL point at a subtitle *file*?

    The player bundles code whose name mentions subtitles, so the file
    extension decides: a subtitle is a ``.vtt``, ``.srt``, ``.ass`` or
    ``.ssa`` file.  A request that has no extension at all is only
    accepted when its path clearly names a subtitle track.
    """
    path = url.split("?")[0].split("#")[0]
    if _NOT_A_SUBTITLE_FILE_RE.search(path):
        return False
    if re.search(r"\.(?:vtt|srt|ass|ssa)$", path, re.I):
        return True
    # No extension: a proxy that hides the real name still keeps the word
    # "subtitle" in its path.
    return bool(
        re.search(r"(?:subtitles?|captions?)[/_.-]", path, re.I)
        and not path.endswith((".js", ".json"))
    )


def _is_stream_url(url: str | None) -> bool:
    """Is this a URL the player can actually stream from?

    A ``blob:`` URL is not one: it is the handle a player keeps while it
    assembles the segments of a stream.  The manifest behind it is still
    out there, so the engine must keep looking for it - treating the blob
    as "the media is here" ends the wait one step too early.
    """
    if not url:
        return False
    if url.startswith(("blob:", "data:", "javascript:", "about:")):
        return False
    return True


def _is_noise_url(url: str) -> bool:
    """Is this URL a widget we should never open as a player?"""
    if not url:
        return True
    if _NOISE_FRAME_RE.search(url):
        return True
    return _is_share_host(url)


class Extractor:
    def __init__(
        self,
        recorder: NetworkRecorder,
        *,
        debug_dir: str | None = None,
        single_pass: bool = False,
    ) -> None:
        self.recorder = recorder
        self.debug_dir = debug_dir
        self.single_pass = single_pass
        self._probe_dump = 0
        # Set while probing: tells us whether another pass could help.
        self._saw_player = False
        self._saw_media_element = False

    async def _dump(self, data: dict[str, Any], label: str) -> None:
        """Persist raw probe output so the discovery process can be audited."""
        if not self.debug_dir:
            return
        try:
            from pathlib import Path

            directory = Path(self.debug_dir)
            directory.mkdir(parents=True, exist_ok=True)
            self._probe_dump += 1
            name = f"probe-{self._probe_dump:03d}-{label}.json"
            (directory / name).write_text(
                json.dumps(data, indent=2, default=str), encoding="utf-8"
            )
        except Exception:
            pass

    # ------------------------------------------------------------------ #

    async def extract(
        self, page: Page, *, interact: bool = True, since: Any = None
    ) -> Extraction:
        # Full header sets are collected after a request is registered,
        # which lets a response be attributed to its page immediately.
        # Finish those lookups before any candidate carries a context.
        try:
            await self.recorder.flush()
        except Exception:
            pass
        result = Extraction(url=page.url, final_url=page.url)
        try:
            result.title = await page.title()
        except Exception:
            result.title = ""

        # ---- 1. let lazy media load ------------------------------- #
        if interact:
            try:
                await page.evaluate("() => window.scrollTo(0, 0)")
            except Exception:
                pass
            self._saw_player = False
            self._saw_media_element = False
            await self._collect(page, result)

            # Players are frequently mounted *after* the first probe (a click
            # handler injects an iframe, or a lazy player boots on scroll).
            # Re-probe whenever the first pass did not already yield a direct
            # URL - this is what catches those late iframes.
            if self._needs_second_pass(result):
                # Nudge playback: many players only fetch the manifest on play.
                try:
                    await page.evaluate(
                        """
                        () => {
                          const vids = Array.from(document.querySelectorAll('video,audio'));
                          for (const v of vids) {
                            try { v.muted = true; const p = v.play(); if (p && p.catch) p.catch(()=>{}); } catch (e) {}
                          }
                        }
                        """
                    )
                except Exception:
                    pass
                # Wait for a *signal* (a player element, a late iframe or a
                # media request) instead of a blind sleep: the wait ends the
                # moment the player is there, which is usually far sooner.
                await self._wait_for_player_signal(page, timeout=0.7)
                await self._collect(page, result)
        else:
            await self._collect(page, result)

        # ---- 2. network ground truth ----------------------------- #
        # The recorder watches the whole context, so the reading is
        # scoped to *this* page.  The scope is the page's stable id, not
        # its URL: the URL changes while the page works (a redirect, a
        # hash route), and a URL-based scope would silently fall back to
        # "everything the recorder saw".
        await self._from_network(result, since, self.recorder.page_key(page))

        # ---- 4. rank + dedupe ------------------------------------- #
        result.candidates = self._finalize(result.candidates)
        result.notes.append(f"frames probed: {result.frames_probed}")
        return result

    # ------------------------------------------------------------------ #

    def _needs_second_pass(self, result: Extraction | None = None) -> bool:
        """Is another probe likely to find something the first one missed?

        A player can appear after the first pass, so absence of a direct
        media URL is the reliable signal - not whether we happened to see an
        iframe during that first pass.
        """
        if self.single_pass:
            return False
        if result is not None and self._has_media(result):
            return False
        return True

    async def _wait_for_player_signal(
        self, page: Page, *, timeout: float = 0.7
    ) -> bool:
        """Wait until a player element, a late iframe or a media request shows up.

        This replaces a fixed sleep.  A player that mounts in 80 ms ends the
        wait after 80 ms; one that never mounts costs exactly ``timeout``.
        """
        deadline = time.monotonic() + timeout
        while True:
            try:
                payload = await self._probe_frame(page.main_frame)
                if payload and (
                    payload.get("videos")
                    or payload.get("players")
                    or payload.get("iframes")
                ):
                    return True
            except Exception:
                pass
            try:
                if self.recorder.media_requests() or self.recorder.media_responses():
                    return True
            except Exception:
                pass
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.08)

    async def _collect(self, page: Page, result: Extraction) -> None:
        """Run the DOM probe in the main frame and in every sub-frame.

        Every frame is probed concurrently.  A player iframe usually exists
        before its engine has been configured, which is why the caller may
        run a second pass once the player has had time to boot.
        """
        frames: list[Frame] = [page.main_frame]
        try:
            frames.extend(page.frames)
        except Exception:
            pass

        seen_frames: set[int] = set()
        unique: list[Frame] = []
        for frame in frames:
            try:
                key = id(frame)
            except Exception:
                key = 0
            if key in seen_frames:
                continue
            seen_frames.add(key)
            if _is_noise_frame(frame):
                continue
            unique.append(frame)

        if not unique:
            return

        payloads = await asyncio.gather(
            *(self._probe_frame(frame) for frame in unique), return_exceptions=True
        )
        for frame, data in zip(unique, payloads):
            if isinstance(data, BaseException) or not data:
                continue
            result.frames_probed += 1
            await self._dump(data, f"frame{result.frames_probed}")
            self._from_probe(data, result, page.url)

        # The DOM is not the only source of truth for frames.  An iframe can
        # be created with an empty src and navigated later, which leaves no
        # attribute for the DOM probe to read.  Playwright still sees the
        # frame and its final URL, so record those directly as well.
        for frame in unique:
            if frame is page.main_frame:
                continue
            try:
                frame_url = frame.url or ""
            except Exception:
                continue
            if not frame_url or frame_url.startswith(
                ("about:", "chrome-extension:", "chrome-error:", "chrome://", "data:", "blob:", "file:")
            ):
                continue
            if _is_noise_frame(frame):
                continue
            resolved = absolutize(page.url, frame_url)
            if not resolved or resolved == page.url:
                continue
            result.candidates.append(
                MediaCandidate(
                    url=resolved,
                    kind=MediaKind.IFRAME,
                    source="frame-url",
                    confidence=CONFIDENCE["iframe"] - 0.02,
                    ctx=self.recorder.context_for(resolved),
                    meta={"frame_url": True},
                )
            )

    def _has_media(self, result: Extraction) -> bool:
        for candidate in result.candidates:
            if candidate.kind.is_direct_media and candidate.confidence >= 0.6:
                return True
        return False

    async def _probe_frame(self, frame: Frame) -> dict[str, Any] | None:
        """Ask a frame what it has, with a hard time limit.

        A player page is often busy: its main thread is assembling
        segments while the DOM probe wants to walk the document.  An
        unbounded evaluation would wait for the renderer, which can take
        tens of seconds - and the answer would arrive far too late to be
        useful anyway.
        """
        try:
            return await asyncio.wait_for(
                frame.evaluate(
                    "() => (window.__mfCollectMedia ? window.__mfCollectMedia() : null)"
                ),
                timeout=PROBE_TIMEOUT,
            )
        except Exception:
            return None

    async def wait_for_media(
        self,
        page: Page,
        *,
        timeout: float = 6.0,
        mark: tuple[int, int] | None = None,
        page_key: str = "",
    ) -> bool:
        """Poll until a player exposes a stream, rather than guessing a delay.

        Player engines configure themselves asynchronously.  A fixed sleep is
        either too short (miss the stream) or too long (waste time); polling
        a cheap signal stops as soon as the evidence appears.

        ``mark`` is a snapshot of the media counters taken before the
        interaction: only *new* media counts, so an unrelated page that
        already streamed something does not end the wait instantly.

        ``page_key`` scopes the wait to one page.  A dozen episode pages
        are open at the same time, and one page's stream must never end
        another page's wait - otherwise every episode resolves to
        whichever episode happened to finish first.

        The wait also ends early when the player has shown that its stream
        is out of reach - it fetched something that announces itself as a
        playlist but is not one (an encrypted manifest).  Waiting for a
        manifest after that is dead time.
        """
        deadline = time.monotonic() + timeout
        dead_ends = self.recorder.dead_end_count()
        key = page_key or self.recorder.page_key(page)
        while True:
            payload = await self._probe_frame(page.main_frame)
            if payload and self._probe_has_media(payload):
                return True
            # A player can fetch its manifest without ever exposing it to a
            # DOM/API probe.  The network recording is ground truth - but
            # only the traffic of *this* page, and only media that can
            # really be played: a poster or a ``blob:`` handle is not a
            # stream.
            try:
                if self.recorder.playable_media_for(key, mark):
                    return True
            except Exception:
                pass
            # The player asked for a playlist and got something else: the
            # stream is encrypted and cannot be reached by the engine.
            try:
                if self.recorder.dead_end_since(dead_ends, key):
                    return False
            except Exception:
                pass
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.2)

    @staticmethod
    def _probe_has_media(data: dict[str, Any]) -> bool:
        if any(
            _is_stream_url(v.get("currentSrc") or v.get("src"))
            for v in data.get("videos") or []
        ):
            return True
        if any(_urls_in(player.get("playlist") or []) for player in data.get("players") or []):
            return True
        for player in data.get("players") or []:
            if _is_stream_url(player.get("currentSrc") or player.get("src")):
                return True
            if player.get("sources"):
                return True
        return False

    # ------------------------------------------------------------------ #

    def _from_probe(self, data: dict[str, Any], result: Extraction, page_url: str) -> None:
        frame_url = data.get("url") or page_url
        ctx = self.recorder.context_for(frame_url)

        # media elements ------------------------------------------------
        if data.get("videos"):
            self._saw_media_element = True
        for video in data.get("videos") or []:
            for url in (video.get("currentSrc"), video.get("src")):
                if url:
                    result.candidates.append(
                        MediaCandidate(
                            url=absolutize(frame_url, url),
                            kind=kind_from_url(url),
                            source="video-element",
                            confidence=CONFIDENCE["video-element"],
                            ctx=ctx,
                            mime=video.get("type") or None,
                            duration=video.get("duration"),
                            width=video.get("width"),
                            height=video.get("height"),
                        )
                    )
            for source in video.get("sources") or []:
                url = source.get("src")
                if url:
                    result.candidates.append(
                        MediaCandidate(
                            url=absolutize(frame_url, url),
                            kind=kind_from_url(url),
                            source="video-element",
                            confidence=CONFIDENCE["video-element"] - 0.04,
                            ctx=ctx,
                            mime=source.get("type") or None,
                        )
                    )

        # generic DOM attributes ---------------------------------------
        for element in data.get("elements") or []:
            url = element.get("url")
            if not url or _is_noise_url(url):
                continue
            source = element.get("source") or "dom-attr"
            sources = list(element.get("sources") or [])
            if source not in sources:
                sources.append(source)
            confidence = max(
                (CONFIDENCE.get(name, 0.6) for name in sources),
                default=CONFIDENCE.get(source, 0.6),
            )
            # A serialized payload often declares the Origin/Referer that
            # the CDN requires.  Those headers are part of the sighting:
            # without them the URL answers 403 even though it is valid.
            declared_origin = element.get("origin") or ""
            declared_referer = element.get("referer") or ""
            if declared_origin or declared_referer:
                ctx = replace(ctx, origin=declared_origin, referer=declared_referer)
                confidence = max(confidence, CONFIDENCE.get("json-api", 0.79))
            result.candidates.append(
                MediaCandidate(
                    url=url,
                    kind=kind_from_url(url),
                    source=source,
                    sources=sources,
                    confidence=confidence,
                    ctx=ctx,
                    quality=guess_quality(url),
                )
            )

        # iframes / embeds ---------------------------------------------
        if data.get("iframes") or data.get("embeds"):
            self._saw_player = True
        for iframe in data.get("iframes") or []:
            src = iframe.get("src") or ""
            if not src:
                continue
            result.iframes.append(src)
            if _is_noise_url(src):
                continue
            # A comment box, a forum or a share widget is interactive but
            # never carries the stream.  Its label says so.
            if _is_non_player_widget(
                iframe.get("title", ""),
                iframe.get("id", ""),
                iframe.get("name", ""),
            ):
                continue
            result.candidates.append(
                MediaCandidate(
                    url=src,
                    kind=MediaKind.IFRAME,
                    source="iframe",
                    confidence=CONFIDENCE["iframe"],
                    ctx=ctx,
                    meta={"title": iframe.get("title", ""), "id": iframe.get("id", "")},
                )
            )
        for embed in data.get("embeds") or []:
            src = embed.get("src") or ""
            if not src:
                continue
            if _is_noise_url(src):
                continue
            result.candidates.append(
                MediaCandidate(
                    url=src,
                    kind=MediaKind.EMBED,
                    source="embed",
                    confidence=CONFIDENCE["embed"],
                    ctx=ctx,
                    meta={"type": embed.get("type", "")},
                )
            )

        # links to player/watch pages ----------------------------------
        for link in data.get("playerLinks") or []:
            url = link.get("url") or ""
            if not url:
                continue
            result.candidates.append(
                MediaCandidate(
                    url=url,
                    kind=MediaKind.EMBED,
                    source="player-link",
                    confidence=CONFIDENCE["player-link"],
                    ctx=ctx,
                    meta={"text": link.get("text", ""), "player_link": True},
                )
            )

        # meta / JSON-LD ------------------------------------------------
        for meta in data.get("metas") or []:
            if not meta.get("media"):
                continue
            content = meta.get("content") or ""
            result.candidates.append(
                MediaCandidate(
                    url=absolutize(frame_url, content),
                    kind=kind_from_url(content),
                    source="meta",
                    confidence=CONFIDENCE["meta"],
                    ctx=ctx,
                    quality=guess_quality(content),
                    meta={"key": meta.get("key", "")},
                )
            )

        # player API calls ---------------------------------------------
        for call in data.get("calls") or []:
            source = "player-api"
            args = call.get("args") or []
            for value in args:
                urls = _urls_in(value)
                for url in urls:
                    result.candidates.append(
                        MediaCandidate(
                            url=absolutize(frame_url, url),
                            kind=kind_from_url(url),
                            source=source,
                            confidence=CONFIDENCE[source],
                            ctx=ctx,
                            quality=guess_quality(url),
                            meta={"engine": call.get("engine", ""), "method": call.get("method", "")},
                        )
                    )

        # live player state ---------------------------------------------
        for player in data.get("players") or []:
            # A full JW Player playlist carries the config most sites hand to
            # the engine - mine it even when getPlaylistItem() is empty.
            for url in _urls_in(player.get("playlist") or []):
                result.candidates.append(
                    MediaCandidate(
                        url=absolutize(frame_url, url),
                        kind=kind_from_url(url),
                        source="player-api",
                        confidence=CONFIDENCE["player-api"] - 0.02,
                        ctx=ctx,
                        quality=guess_quality(url),
                        meta={"engine": player.get("engine", ""), "via": "playlist"},
                    )
                )
            for key in ("currentSrc", "src"):
                url = player.get(key)
                if url:
                    result.candidates.append(
                        MediaCandidate(
                            url=absolutize(frame_url, url),
                            kind=kind_from_url(url),
                            source="player-api",
                            confidence=CONFIDENCE["player-api"],
                            ctx=ctx,
                            meta={"engine": player.get("engine", "")},
                        )
                    )
            for source in player.get("sources") or []:
                url = source.get("src") or source.get("file") if isinstance(source, dict) else None
                if url:
                    result.candidates.append(
                        MediaCandidate(
                            url=absolutize(frame_url, url),
                            kind=kind_from_url(url),
                            source="player-api",
                            confidence=CONFIDENCE["player-api"] - 0.03,
                            ctx=ctx,
                            meta={"engine": player.get("engine", "")},
                        )
                    )

        # resource timeline ---------------------------------------------
        for resource in data.get("resources") or []:
            url = resource.get("url") or ""
            if not url or not kind_from_url(url).is_direct_media:
                continue
            result.candidates.append(
                MediaCandidate(
                    url=url,
                    kind=kind_from_url(url),
                    source="resource-timeline",
                    confidence=CONFIDENCE["resource-timeline"],
                    ctx=ctx,
                    size=resource.get("size") or None,
                )
            )

    # ------------------------------------------------------------------ #

    async def _from_network(
        self, result: Extraction, since: Any = None, page_key: str = ""
    ) -> None:
        """Add what the network showed.

        ``since`` scopes the reading to the traffic that appeared after a
        mark, ``page_key`` to the traffic of one page.  Without them the
        recorder - which watches the whole browser context - would hand
        every page the traffic of every other page that is open at the
        same time.
        """
        responses = self.recorder.media_responses_for(page_key, since)
        requests = self.recorder.media_requests_for(page_key, since)
        for response in responses:
            if response.status >= 400:
                continue
            ctx = self.recorder.context_for(response.url)
            ctx.cookies = await self.recorder.host_cookies(response.url)
            result.candidates.append(
                MediaCandidate(
                    url=response.url,
                    kind=response.kind,
                    source="network-response",
                    confidence=CONFIDENCE["network-response"],
                    ctx=ctx,
                    mime=response.content_type or None,
                    quality=guess_quality(response.url),
                    size=int(response.headers.get("content-length") or 0) or None,
                    meta={"status": response.status},
                )
            )

        seen = {c.url for c in result.candidates if c.source == "network-response"}
        for request in requests:
            if request.url in seen:
                continue
            ctx = request.context()
            ctx.cookies = await self.recorder.host_cookies(request.url)
            result.candidates.append(
                MediaCandidate(
                    url=request.url,
                    kind=kind_from_url(request.url),
                    source="network-request",
                    confidence=CONFIDENCE["network-request"],
                    ctx=ctx,
                    quality=guess_quality(request.url),
                    meta={"method": request.method, "resource_type": request.resource_type},
                )
            )

        await self._from_json_apis(result, since, page_key)

    async def _from_json_apis(
        self, result: Extraction, since: Any = None, page_key: str = ""
    ) -> None:
        """Mine JSON API payloads for media URLs.

        SvelteKit / Next.js / Nuxt / Remix style apps ship their catalogue -
        and frequently the stream URL itself - through a JSON endpoint.
        """
        bodies = self.recorder.json_bodies_for(page_key, since)
        for response in bodies:
            try:
                payload = json.loads(response.body.decode("utf-8", "replace"))
            except Exception:
                continue
            urls = _mine_json_ctx(payload)
            if not urls:
                continue
            ctx = self.recorder.context_for(response.url)
            ctx.cookies = await self.recorder.host_cookies(response.url)
            for url, declared_origin, declared_referer in urls:
                candidate_ctx = ctx
                if declared_origin or declared_referer:
                    candidate_ctx = replace(
                        ctx,
                        origin=declared_origin or ctx.origin,
                        referer=declared_referer or ctx.referer,
                    )
                result.candidates.append(
                    MediaCandidate(
                        url=url,
                        kind=kind_from_url(url),
                        source="json-api",
                        confidence=CONFIDENCE["json-api"],
                        ctx=candidate_ctx,
                        quality=guess_quality(url),
                        meta={"api": response.url[:200]},
                    )
                )

    # ------------------------------------------------------------------ #
    # subtitles
    # ------------------------------------------------------------------ #

    async def open_subtitle_menu(self, page: Page) -> int:
        """Open the site's own subtitle control and see what it loads.

        A player rarely fetches its subtitle tracks up front: they are
        requested when the viewer picks a language.  The only generic way
        to find them is therefore to *use* the control.

        Two shapes are handled, in order:

        1. a direct subtitles/captions/CC control;
        2. a player settings gear (Plyr/VJS-style) behind which a
           "Captions" row and then a language list live - clicking the
           first language is what finally fetches the track files.

        "Sub" alone is never matched: on many sites that label means the
        audio dub track, not dialogue captions.

        Returns the number of new network requests the interaction caused.
        """
        before = len(self.recorder.requests)
        # Hard cap: hunting through menus on a player that keeps its
        # controls in a closed shadow root otherwise burns 10s+ of every
        # search (measured: 13.8s on miruro) for zero subtitle gain.
        deadline = time.monotonic() + 5.0

        def _new_subtitle_request() -> bool:
            return any(
                _is_subtitle_request(r.url)
                for r in self.recorder.requests[before:]
            )

        async def _click_first(frame: Frame, pattern_src: str, timeout: float = 1.5) -> str:
            try:
                return await asyncio.wait_for(
                    frame.evaluate(
                        """
                        (src) => {
                            let re;
                            try { re = new RegExp(src, 'i'); } catch (e) { return ''; }
                            // Players increasingly live in shadow roots
                            // (custom elements); a plain querySelectorAll
                            // never sees their controls.
                            const roots = [];
                            let budget = 6000;
                            const walk = (root) => {
                                if (budget <= 0) return;
                                roots.push(root);
                                root.querySelectorAll('*').forEach((el) => {
                                    if (budget <= 0) return;
                                    budget -= 1;
                                    if (el.shadowRoot) walk(el.shadowRoot);
                                });
                            };
                            walk(document);
                            const nodes = roots.flatMap((r) =>
                                Array.from(r.querySelectorAll(
                                    'button, [role=button], [role=menuitem], a, li, label'
                                ))
                            );
                            for (const node of nodes) {
                                const label = [
                                    node.textContent || '',
                                    node.getAttribute('title') || '',
                                    node.getAttribute('aria-label') || '',
                                    node.getAttribute('data-plyr') || '',
                                    node.getAttribute('data-media-icon') || '',
                                    node.getAttribute('value') || '',
                                ].join(' ').trim();
                                if (!label || label.length > 48) continue;
                                if (!re.test(label)) continue;
                                node.scrollIntoView({ block: 'center' });
                                node.click();
                                return label;
                            }
                            return '';
                        }
                        """,
                        pattern_src,
                    ),
                    timeout=timeout,
                ) or ""
            except Exception:
                return ""

        async def _wait_more(seconds: float) -> None:
            steps = max(1, int(seconds / 0.25))
            for _ in range(steps):
                if time.monotonic() >= deadline:
                    return
                await asyncio.sleep(0.25)
                if _new_subtitle_request():
                    return

        frames: list[Frame] = [page.main_frame]
        try:
            frames.extend(page.frames)
        except Exception:
            pass
        usable = [f for f in frames if not _is_noise_frame(f)] or frames

        direct_src = r"subtit|caption|closed[\s-]*cap|^cc$|\bcc\b"
        for frame in usable:
            if await _click_first(frame, direct_src):
                await _wait_more(2.4)
                if _new_subtitle_request():
                    return len(self.recorder.requests) - before

        gear_src = r"settings|more (?:options|actions)"
        lang_src = (
            r"^(?:english|japanese|spanish|french|german|italian|portuguese|"
            r"korean|chinese|russian|arabic|hindi|dutch|polish|turkish|"
            r"vietnamese|thai|indonesian)\b"
        )
        for frame in usable[:3]:
            if time.monotonic() >= deadline:
                break
            if not await _click_first(frame, gear_src, timeout=1.5):
                continue
            await asyncio.sleep(0.7)
            await _click_first(frame, direct_src, timeout=1.5)
            await asyncio.sleep(0.7)
            await _click_first(frame, lang_src, timeout=1.5)
            await _wait_more(3.0)
            # One gear attempt is enough: if its menu yielded no subtitle
            # fetch, hunting through more frames only burns search time.
            break

        return len(self.recorder.requests) - before

    async def collect_subtitles(
        self, page: Page, *, since: Any = None
    ) -> list[dict[str, Any]]:
        """Find the subtitle tracks this page offers.

        Three generic channels, none of which knows anything about a
        particular site:

        1. ``<track>`` elements - the HTML5 way of declaring subtitles.
        2. subtitle files the browser actually fetched (``.vtt``, ``.srt``).
        3. subtitle URLs inside the JSON payloads the page fetched.

        The result is a list of ``{"url", "lang", "label", "default"}``
        records that the player can turn into real ``<track>`` elements.
        """
        found: list[dict[str, Any]] = []
        seen: set[str] = set()

        def add(
            url: str,
            lang: str = "",
            label: str = "",
            default: bool = False,
            source: str = "",
            ctx: Any = None,
        ) -> None:
            url = re.sub(r"^(https?)://+", r"\1://", (url or "").strip(), flags=re.I)
            if not url or url in seen:
                return
            if not url.startswith(("http://", "https://")):
                return
            # An image is never a subtitle, whatever the server called it.
            if kind_from_url(url) is MediaKind.IMAGE:
                return
            # A thumbnail sprite is a WebVTT file, but it carries pictures
            # of the video - not dialogue.
            if _THUMBNAIL_VTT_RE.search(url.split("?")[0].rsplit("/", 1)[-1]):
                return
            # A script or a stylesheet is never a subtitle, whatever its
            # name says.
            if _NOT_A_SUBTITLE_FILE_RE.search(url.split("?")[0]):
                return
            # A URL with no subtitle extension and no subtitle-ish path
            # segment is a page/product URL that happened to sit near a
            # "English (SRT)" label in some JSON blob — accepting it lets
            # a bogus default track shadow the real subtitle file.
            _spath = url.split("?", 1)[0]
            if not _SUBTITLE_URL_RE.search(_spath) and not re.search(
                r"(?i)(subtitle|caption|track|/subs?/)", _spath
            ):
                return
            seen.add(url)
            entry: dict[str, Any] = {
                "url": url,
                "lang": (lang or "").strip(),
                "label": (label or lang or "Subtitles").strip(),
                "default": bool(default),
                "source": source,
            }
            # A subtitle file is served by its own host, which usually
            # wants its *own* referer - not the video's.  The context of
            # the request that revealed the URL is the right one to
            # replay.
            if ctx is not None:
                try:
                    # A context captured from a fallback request often has
                    # no referer at all (fetch()-based players suppress
                    # it), and subtitle hosts commonly 403 referer-less
                    # requests while accepting the watch page's.  The page
                    # being collected is the referer that works generically.
                    if not getattr(ctx, "referer", "") and page is not None:
                        ctx = replace(ctx, referer=page.url)
                    entry["ctx"] = ctx.to_dict()
                except Exception:
                    pass
            found.append(entry)

        # ---- 1. <track> elements ------------------------------------ #
        # The player often lives in an iframe, and the iframe is what owns
        # the <track> elements, so every frame is asked.
        frames: list[Frame] = [page.main_frame]
        try:
            frames.extend(page.frames)
        except Exception:
            pass
        for frame in frames:
            try:
                tracks = await asyncio.wait_for(
                    frame.evaluate(
                        """
                        () => Array.from(document.querySelectorAll('track')).map((t) => ({
                            src: t.src || t.getAttribute('src') || '',
                            kind: t.kind || '',
                            srclang: t.srclang || '',
                            label: t.label || '',
                            default: t.default === true,
                        }))
                        """
                    ),
                    timeout=3.0,
                )
            except Exception:
                continue
            for track in tracks or []:
                if (track.get("kind") or "subtitles") not in ("subtitles", "captions"):
                    continue
                # The frame that owns the <track> is the one whose request
                # context the subtitle file expects.
                ctx = None
                try:
                    ctx = self.recorder.context_for(frame.url)
                except Exception:
                    ctx = None
                add(
                    track.get("src") or "",
                    track.get("srclang") or "",
                    track.get("label") or "",
                    bool(track.get("default")),
                    "dom-track",
                    ctx=ctx,
                )

        # ---- 2. subtitle files the browser fetched ------------------- #
        page_key = self.recorder.page_key(page)
        for response in self.recorder.subtitle_responses_for(page_key, since):
            if response.status >= 400:
                continue
            add(
                response.url,
                "",
                self._subtitle_label(response.url),
                source="network",
                ctx=self.recorder.context_for(response.url),
            )
        for request in self.recorder.requests:
            if request.page_key != page_key and page_key:
                continue
            # A request only counts when the *file* looks like a subtitle:
            # a script called "ownSubtitles.js" is code, not dialogue.
            if not _is_subtitle_request(request.url):
                continue
            if request.url in seen:
                continue
            add(
                request.url,
                "",
                self._subtitle_label(request.url),
                source="request",
                ctx=request.context(),
            )

        # ---- 3. subtitle URLs inside JSON payloads ------------------- #
        for response in self.recorder.json_bodies_for(page_key, since):
            try:
                payload = json.loads(response.body.decode("utf-8", "replace"))
            except Exception:
                continue
            # The subtitle is served by the API's own host, so the API's
            # request context is the one that fetches it successfully.
            ctx = self.recorder.context_for(response.url)
            for url, lang, label in _mine_json_subtitles(payload):
                add(url, lang, label, source="json-api", ctx=ctx)

        # ---- 4. the whole run ----------------------------------------- #
        # The player may live in a *separate* page: the engine follows an
        # embed into its own tab, and the embed's config - which carries
        # the subtitle list - is fetched there.  Page scoping would hide
        # it, so the run as a whole is searched as well.  The mark keeps
        # this to the traffic of this run.
        if since is not None:
            for response in self.recorder.responses_since(since):
                if response.kind is not MediaKind.SUBTITLE:
                    continue
                if response.status >= 400:
                    continue
                add(
                    response.url,
                    "",
                    self._subtitle_label(response.url),
                    source="network",
                    ctx=self.recorder.context_for(response.url),
                )
            for request in self.recorder.requests_since(since):
                if not _is_subtitle_request(request.url):
                    continue
                add(
                    request.url,
                    "",
                    self._subtitle_label(request.url),
                    source="request",
                    ctx=request.context(),
                )
            for response in self.recorder.json_bodies_since(since):
                try:
                    payload = json.loads(response.body.decode("utf-8", "replace"))
                except Exception:
                    continue
                ctx = self.recorder.context_for(response.url)
                for url, lang, label in _mine_json_subtitles(payload):
                    add(url, lang, label, source="json-api", ctx=ctx)

        # ---- 5. subtitle URLs in the frames' HTML --------------------- #
        # Many players never fetch subtitle files until the viewer picks a
        # language, but the track list is right there in the page: an
        # inline player config (``tracks: [{file: "…vtt", label: "English",
        # kind: "subtitles"}]``) or a framework data blob.  No channel
        # above sees it - it was never a network response - so scan the
        # rendered HTML of every frame (bounded, once per collect).
        for frame in frames:
            try:
                page_html = await asyncio.wait_for(frame.content(), timeout=4.0)
            except Exception:
                continue
            if not page_html:
                continue
            ctx = None
            try:
                ctx = self.recorder.context_for(frame.url)
            except Exception:
                ctx = None
            for url, lang, label in _mine_html_subtitles(page_html):
                add(url, lang, label, source="html", ctx=ctx)

        return found

    @staticmethod
    def _subtitle_label(url: str) -> str:
        """A readable name for a subtitle file, guessed from its name."""
        name = url.split("?")[0].rsplit("/", 1)[-1]
        name = name.rsplit(".", 1)[0]
        # A proxy URL hides the real name behind a base64 blob, sometimes
        # followed by a signature ("<base64>.<sig>").  Neither is a label.
        # Check the raw name *before* the separators become spaces: the
        # signature's dot survived the old check and leaked the blob into
        # the subtitle menu.
        if re.fullmatch(r"[A-Za-z0-9_\-+/=]{14,}(?:\.[A-Za-z0-9_\-+/=]{4,})*", name):
            return "Subtitles"
        name = re.sub(r"[-_+]+", " ", name).strip()
        words = {
            "en": "English",
            "eng": "English",
            "ja": "Japanese",
            "jp": "Japanese",
            "jpn": "Japanese",
            "es": "Spanish",
            "fr": "French",
            "de": "German",
            "pt": "Portuguese",
            "ru": "Russian",
            "ar": "Arabic",
            "hi": "Hindi",
            "it": "Italian",
            "ko": "Korean",
            "zh": "Chinese",
        }
        for token in re.split(r"[^A-Za-z]+", name):
            if token.lower() in words:
                return words[token.lower()]
        return name or "Subtitles"

    # ------------------------------------------------------------------ #

    def _finalize(self, candidates: list[MediaCandidate]) -> list[MediaCandidate]:
        """Deduplicate, merging provenance instead of discarding it.

        The same URL is frequently sighted by several channels (network,
        DOM, JSON-LD, meta tags, ...).  Dropping the weaker sightings would
        lose information - and sometimes the better *classification* - so we
        keep the strongest candidate and record every channel that saw it.
        """
        return merge_candidates(candidates)


def merge_candidates(
    *groups: list[MediaCandidate],
) -> list[MediaCandidate]:
    """Merge candidate lists, keeping one entry per URL.

    Every provenance channel that saw a URL is preserved, and the strongest
    classification wins.  This is what keeps repeated extraction passes from
    filling the report with the same stream over and over.
    """
    best: dict[str, MediaCandidate] = {}
    order: list[str] = []
    for group in groups:
        for candidate in group:
            if not candidate.url:
                continue
            key = candidate.url
            current = best.get(key)
            if current is None:
                best[key] = candidate
                order.append(key)
                continue

            if candidate.confidence > current.confidence:
                candidate.sources = _merge_sources(current.sources, candidate.sources)
                candidate.kind = _better_kind(current.kind, candidate.kind)
                if not candidate.ctx.headers:
                    candidate.ctx = current.ctx
                for field_name, value in current.meta.items():
                    candidate.meta.setdefault(field_name, value)
                best[key] = candidate
            else:
                current.sources = _merge_sources(current.sources, candidate.sources)
                current.kind = _better_kind(current.kind, candidate.kind)
                if not current.ctx.headers and candidate.ctx.headers:
                    current.ctx = candidate.ctx
                for field_name, value in candidate.meta.items():
                    current.meta.setdefault(field_name, value)
    ordered = sorted(best.values(), key=lambda c: -c.confidence)
    return ordered


def _merge_sources(a: list[str], b: list[str]) -> list[str]:
    merged: list[str] = []
    for item in list(a) + list(b):
        if item and item not in merged:
            merged.append(item)
    return merged


def _mine_json(payload: Any, depth: int = 0) -> list[str]:
    """Recursively pull media URLs out of a decoded JSON payload."""
    out: list[str] = []
    for url, _origin, _referer in _mine_json_ctx(payload, depth):
        out.append(url)
    return out


# Keys whose value is a request header set.
_HEADER_KEYS = {"headers", "header", "requestHeaders", "request_headers", "httpHeaders"}
_ORIGIN_KEYS = {"origin", "Origin", "ORIGIN"}
_REFERER_KEYS = {"referer", "Referer", "referrer", "Referrer", "REFERENCE", "refererPolicy"}


def _declared_headers(node: Any, depth: int = 0) -> tuple[str, str]:
    """Find the Origin/Referer a payload declares for its media.

    Provider configurations routinely ship the exact headers a CDN wants:
    ``{"headers": {"Origin": "...", "Referer": "..."}, "streams": [...]}``.
    Losing them turns a valid URL into a 403, so they are recovered
    structurally - without assuming any particular schema.
    """
    if depth > 6 or not isinstance(node, dict):
        return "", ""
    origin = ""
    referer = ""
    for key, value in node.items():
        if key in _ORIGIN_KEYS and isinstance(value, str):
            origin = value
        elif key in _REFERER_KEYS and isinstance(value, str):
            referer = value
        elif key in _HEADER_KEYS and isinstance(value, dict):
            for hkey, hvalue in value.items():
                if not isinstance(hvalue, str):
                    continue
                if str(hkey).lower() == "origin":
                    origin = hvalue
                elif str(hkey).lower() in ("referer", "referrer"):
                    referer = hvalue
    if origin or referer:
        return origin, referer
    for value in node.values():
        if isinstance(value, (dict, list)):
            origin, referer = _declared_headers(value, depth + 1)
            if origin or referer:
                return origin, referer
    return "", ""


def _mine_json_ctx(
    payload: Any, depth: int = 0, origin: str = "", referer: str = ""
) -> list[tuple[str, str, str]]:
    """Recursively pull media URLs (and their declared context) from JSON."""
    out: list[tuple[str, str, str]] = []
    if depth > 10:
        return out
    if isinstance(payload, str):
        for match in _JSON_MEDIA_RE.finditer(payload):
            out.append((match.group(0), origin, referer))
    elif isinstance(payload, list):
        for item in payload:
            out.extend(_mine_json_ctx(item, depth + 1, origin, referer))
    elif isinstance(payload, dict):
        own_origin, own_referer = _declared_headers(payload)
        if own_origin or own_referer:
            origin = own_origin or origin
            referer = own_referer or referer
        for value in payload.values():
            out.extend(_mine_json_ctx(value, depth + 1, origin, referer))
    return out


def _mine_json_subtitles(
    payload: Any, depth: int = 0
) -> list[tuple[str, str, str]]:
    """Recursively pull subtitle URLs (and their labels) out of JSON.

    The keys around the URL are what carry the language, so they are read
    on the way down and attached to the URL that is found there.
    """
    out: list[tuple[str, str, str]] = []
    if depth > 10:
        return out
    if isinstance(payload, str):
        seen_local: set[str] = set()
        for match in _JSON_SUBTITLE_RE.finditer(payload):
            seen_local.add(match.group(0))
            out.append((match.group(0), "", ""))
        # Extensionless subtitle endpoints (``/api/subtitles/en?id=…``,
        # ``/tracks/eng``): the path names a subtitle even though the URL
        # carries no file extension for the regex above to catch.
        for match in re.finditer(r"https?://[^\s\"'<>\\]+", payload):
            url = match.group(0)
            if url in seen_local:
                continue
            path = url.split("?", 1)[0]
            if _SUBTITLE_URL_RE.search(path) and not _NOT_A_SUBTITLE_FILE_RE.search(path):
                out.append((url, "", ""))
    elif isinstance(payload, list):
        for item in payload:
            out.extend(_mine_json_subtitles(item, depth + 1))
    elif isinstance(payload, dict):
        # A mapping that looks like a subtitle entry: take its language and
        # name, then look for the URL inside it.
        lang = ""
        label = ""
        for key in ("lang", "language", "srclang", "code", "locale"):
            value = payload.get(key)
            if isinstance(value, str) and value:
                lang = value
                break
        for key in ("label", "name", "title", "display_name"):
            value = payload.get(key)
            if isinstance(value, str) and value:
                label = value
                break
        # Entry-shaped dicts (a URL field next to a language/label) are
        # subtitle tracks even when the URL has no subtitle extension:
        # API providers routinely serve tracks from extensionless routes.
        if lang or label:
            for key in ("url", "file", "src", "href", "track", "link"):
                value = payload.get(key)
                if isinstance(value, str) and value.startswith(("http://", "https://")):
                    path = value.split("?", 1)[0]
                    if not _NOT_A_SUBTITLE_FILE_RE.search(path):
                        out.append((value.strip(), lang, label))
                    break
        for value in payload.values():
            for url, sub_lang, sub_label in _mine_json_subtitles(value, depth + 1):
                out.append((url, sub_lang or lang, sub_label or label))
    return out


_SUB_LANG_NAMES = {
    "english": "en", "eng": "en", "en": "en",
    "japanese": "ja", "jpn": "ja", "ja": "ja",
    "spanish": "es", "spa": "es", "es": "es",
    "french": "fr", "fra": "fr", "fr": "fr",
    "korean": "ko", "kor": "ko", "ko": "ko",
    "portuguese": "pt", "por": "pt", "pt": "pt",
    "arabic": "ar", "ara": "ar", "ar": "ar",
    "german": "de", "deu": "de", "de": "de",
    "italian": "it", "ita": "it", "it": "it",
    "russian": "ru", "rus": "ru", "ru": "ru",
    "chinese": "zh", "chi": "zh", "zho": "zh", "zh": "zh",
    "hindi": "hi", "hin": "hi", "hi": "hi",
}


def _mine_html_subtitles(page_html: str) -> list[tuple[str, str, str]]:
    """Subtitle URLs declared in a page's HTML/inline configs, with the
    language/label that sits next to them in the markup.

    Player configs put the track list in inline JSON
    (``{"file": "…/en.vtt", "label": "English", "kind": "subtitles"}``)
    that no network channel ever sees as a response body.  The label is
    recovered from a small window around each URL.
    """
    out: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    candidates: list[str] = []
    for match in _JSON_SUBTITLE_RE.finditer(page_html):
        candidates.append(match.group(0))
    for match in re.finditer(r"https?://[^\s\"'<>\\]+", page_html):
        url = match.group(0)
        path = url.split("?", 1)[0]
        if _SUBTITLE_URL_RE.search(path) and not _NOT_A_SUBTITLE_FILE_RE.search(path):
            candidates.append(url)
    def _nearest(window: str, url_at: int, pattern: str) -> str:
        # Config entries are written URL-first ({"file": url, "label": …}),
        # so the label belonging to this URL is the first match *after*
        # it; the previous entry's label sits just as close before it.
        matches = list(re.finditer(pattern, window))
        if not matches:
            return ""
        for m in matches:
            if m.start() >= url_at:
                return m.group(1).strip()
        return matches[-1].group(1).strip()

    for url in candidates:
        if url in seen:
            continue
        seen.add(url)
        i = page_html.find(url)
        start = max(0, i - 220) if i >= 0 else 0
        window = page_html[start: i + len(url) + 140] if i >= 0 else ""
        url_at = (i - start) if i >= 0 else 0
        label = _nearest(window, url_at, r'"(?:label|name|title)"\s*:\s*"([^"]{1,48})"')
        lang = _nearest(window, url_at, r'"(?:lang|language|srclang|code)"\s*:\s*"([^"]{1,12})"')
        if not lang:
            low = window.lower()
            # Same rule as labels: first language word at/after the URL,
            # otherwise the closest one before it.
            after: tuple[int, str] | None = None
            before: tuple[int, str] | None = None
            for name, code in _SUB_LANG_NAMES.items():
                for m in re.finditer(rf"\b{re.escape(name)}\b", low):
                    if m.start() >= url_at:
                        if after is None or m.start() < after[0]:
                            after = (m.start(), code)
                    elif before is None or m.start() > before[0]:
                        before = (m.start(), code)
            if after:
                lang = after[1]
            elif before:
                lang = before[1]
        if not label and lang:
            label = lang
        out.append((url, lang, label))
        if len(out) >= 40:
            break
    return out


# A concrete stream always beats a wrapper classification.  The same URL can
# be seen once as an <iframe> src and later as a player-engine source - it is
# a stream, not an embed.
_KIND_PRECEDENCE = {
    MediaKind.UNKNOWN: 0,
    MediaKind.IMAGE: 1,
    MediaKind.IFRAME: 2,
    MediaKind.EMBED: 3,
    MediaKind.AUDIO: 4,
    MediaKind.WEBM: 5,
    MediaKind.MP4: 6,
    MediaKind.MPD: 7,
    MediaKind.M3U8: 8,
}


def _better_kind(a: MediaKind, b: MediaKind) -> MediaKind:
    return a if _KIND_PRECEDENCE.get(a, 0) >= _KIND_PRECEDENCE.get(b, 0) else b


def _urls_in(value: Any, depth: int = 0) -> list[str]:
    """Pull anything that looks like a media URL out of a player argument.

    Player configs nest the stream several layers deep - for example
    ``{playlist: [{sources: [{file: '…/master.m3u8'}]}]}`` - so the traversal
    deliberately follows every plausible container key.
    """
    if depth > 7:
        return []
    out: list[str] = []
    if isinstance(value, str):
        if value.startswith("http") or value.startswith("//") or value.startswith("/"):
            if kind_from_url(value).is_direct_media or ".m3u8" in value.lower() or ".mpd" in value.lower():
                out.append(value)
    elif isinstance(value, list):
        for item in value:
            out.extend(_urls_in(item, depth + 1))
    elif isinstance(value, dict):
        for key, item in value.items():
            if key in (
                "file", "src", "url", "source", "sources", "type", "label",
                "tracks", "subtitles", "captions", "sub", "playlist",
                "playlistItem", "playlists", "config", "options", "settings",
                "media", "stream", "streams", "data", "manifest", "item",
            ):
                out.extend(_urls_in(item, depth + 1))
    return out


__all__ = ["CONFIDENCE", "Extractor", "merge_candidates"]
