"""Network observation.

This is the most reliable signal in the whole system.  Whatever markup a site
uses, it *must* request its media from somewhere.  Recording every request and
response gives us:

* the exact media URL (including expiring tokens)
* the exact headers/cookies the browser used, so we can replay the request
* manifests (m3u8/mpd) whose body we can then parse for quality variants
"""

from __future__ import annotations

import asyncio
import re
import time
import weakref
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from playwright.async_api import BrowserContext, Request, Response

from .classify import is_media_url, kind_from_content_type, kind_from_url
from .http import DEFAULT_UA
from .models import HttpContext, MediaKind

# Body types worth keeping: small, text-ish, and useful for parsing.
INTERESTING_TYPES = (
    "mpegurl",
    "dash+xml",
    "application/json",
    "application/xml",
    "text/xml",
    "text/vtt",
)

MAX_BODY_BYTES = 4 * 1024 * 1024

# A URL whose *path* says it is a playlist.  When the body of such a
# response turns out not to be one, the player is serving an encrypted or
# obfuscated manifest - the stream is not reachable by the engine, and
# waiting longer for it is dead time.
_MANIFESTISH_URL_RE = re.compile(
    # The word must be a whole path segment, optionally followed by a
    # playlist extension or one opaque token segment.  Elsewhere it is a
    # branch name in a CDN URL (".../repo@master/jw/hls.js") or an HTML
    # page ("playlist.html"), neither of which is a playlist.
    r"(?:^|/)(?:master|manifest|playlist)(?:\.(?:m3u8?|mpd))?(?:/[^/.?#]+)?(?=$|[?#])"
    r"|\.m3u8?(?=$|[?#])"
    r"|\.mpd(?=$|[?#])",
    re.I,
)

# A web app manifest is called "manifest.json" or "manifest.webmanifest".
# It describes the PWA - icons, colours, the start URL - and is not a
# playlist.  A page that fetches one has not run into a dead end, and
# treating it as one stops the engine's wait before the real manifest
# has even been requested.
_WEB_APP_MANIFEST_RE = re.compile(
    r"/(?:manifest(?:\.webmanifest|\.json)|browserconfig\.xml)$", re.I
)


def _looks_like_manifest_url(url: str) -> bool:
    try:
        path = urlsplit(url).path
    except Exception:
        return False
    if _WEB_APP_MANIFEST_RE.search(path):
        return False
    return bool(_MANIFESTISH_URL_RE.search(path))


# The media kinds a player can actually serve.  Anything else (a poster, a
# subtitle, an audio track of a commentary video) is a side-show.
PLAYABLE_KINDS = (MediaKind.M3U8, MediaKind.MPD, MediaKind.MP4, MediaKind.WEBM)


def _is_playable(record: Any) -> bool:
    """Could somebody play this URL outside the browser?

    A ``blob:`` URL is the browser's own handle for a MediaSource it
    assembles internally: it cannot be fetched, so it is not a stream.
    """
    url = getattr(record, "url", "") or ""
    if not url.startswith(("http://", "https://")):
        return False
    kind = getattr(record, "kind", MediaKind.UNKNOWN)
    if kind in PLAYABLE_KINDS:
        return True
    # A request carries no content type yet, so the URL is the only
    # evidence there is.
    return kind_from_url(url) in PLAYABLE_KINDS


@dataclass
class RequestRecord:
    url: str
    method: str
    resource_type: str
    headers: dict[str, str] = field(default_factory=dict)
    frame_url: str = ""
    post_data: str = ""
    # The page that owns the frame which made the request.  It is what
    # tells apart the traffic of two pages that are open at the same time.
    page_url: str = ""
    page_key: str = ""
    is_media: bool = False
    kind: MediaKind = MediaKind.UNKNOWN

    def context(self, *, base: str = "") -> HttpContext:
        headers = dict(self.headers)
        # A request that was captured without its user agent (the browser
        # hides it on some requests) is still replayable: a plain browser
        # agent is better than none, because hosts that check it answer
        # 403 to an anonymous request.
        user_agent = headers.get("user-agent") or DEFAULT_UA
        return HttpContext(
            user_agent=user_agent,
            referer=headers.get("referer", base),
            origin=headers.get("origin", ""),
            headers={k: v for k, v in headers.items() if k.lower() not in ("host", "content-length")},
        )


@dataclass
class ResponseRecord:
    url: str
    status: int
    content_type: str
    headers: dict[str, str] = field(default_factory=dict)
    kind: MediaKind = MediaKind.UNKNOWN
    is_media: bool = False
    body: bytes | None = None
    request: RequestRecord | None = None
    # The page that owns the request behind the response.
    page_key: str = ""


def _response_page(response: ResponseRecord) -> str:
    """The page that owns the request behind a response."""
    if response.page_key:
        return response.page_key
    if response.request is None:
        return ""
    return response.request.page_key


class NetworkRecorder:
    """Attaches to a BrowserContext and records requests/responses."""

    def __init__(self, context: BrowserContext, *, collect_bodies: bool = True) -> None:
        self.context = context
        self.collect_bodies = collect_bodies
        self.requests: list[RequestRecord] = []
        self.responses: list[ResponseRecord] = []
        # Responses that *should* have been a playlist but were not: the
        # player served an encrypted or obfuscated manifest.  Waiting for
        # media after such a response is pointless.
        self.dead_ends: list[ResponseRecord] = []
        self._seen_urls: set[str] = set()
        self._lock = asyncio.Lock()
        # Indexes so that context lookups do not scan every request.
        self._url_index: dict[str, RequestRecord] = {}
        self._host_index: dict[str, RequestRecord] = {}
        # A stable id for every page.  A page's *URL* changes while it is
        # working (a redirect, a hash route, an ad frame), so the URL
        # cannot identify the owner of a request - the page object can.
        self._page_keys: weakref.WeakKeyDictionary[Any, str] = (
            weakref.WeakKeyDictionary()
        )
        self._page_counter = 0
        # The request record behind every Playwright request object, so a
        # response can be attributed to the page that asked for it.
        self._request_records: weakref.WeakKeyDictionary[Any, RequestRecord] = (
            weakref.WeakKeyDictionary()
        )
        # The full header set is collected *after* a request is registered,
        # so a response can be attributed before it arrives.  Extraction
        # must wait for these upgrades or the replay context will be
        # missing the Origin a CDN needs.
        self._pending_headers: set[asyncio.Task] = set()
        # Per-host cookie cache (timestamp, jar).
        self._cookie_cache: dict[str, tuple[float, dict[str, str]]] = {}
        self._cookie_ttl: float = 3.0
        # Monotonic timestamp of the last observed network activity.  Used to
        # wait for "quiet" instead of Playwright's networkidle, which never
        # fires on sites that poll analytics.
        self.last_activity: float = time.monotonic()
        self.activity_count: int = 0

    def _touch(self) -> None:
        self.last_activity = time.monotonic()
        self.activity_count += 1

    def touch(self) -> None:
        """Mark the start of a new navigation.

        The idle clock must restart when we navigate, otherwise the settle
        that follows returns instantly (the *previous* page was idle).
        """
        self._touch()

    def idle_for(self) -> float:
        """Seconds since the last network activity."""
        return time.monotonic() - self.last_activity

    # ------------------------------------------------------------------ #

    def attach(self) -> "NetworkRecorder":
        self.context.on("request", self._on_request)
        self.context.on("response", self._on_response)
        return self

    # ------------------------------------------------------------------ #

    def page_key(self, page: Any) -> str:
        """A stable id for a page.

        The recorder watches a whole browser context, so several pages are
        open at the same time - a dozen episode pages, a batch of embeds.
        Each of them must only see *its own* traffic, otherwise every
        episode resolves to the same stream.

        A page's URL is not an identity: it changes while the page works
        (a redirect, a hash route, an ad frame), and two pages can show
        the same URL.  The page object is the identity, so the id is
        derived from it and kept in a weak map - a closed page does not
        keep the recorder alive.
        """
        if page is None:
            return ""
        try:
            key = self._page_keys.get(page)
        except TypeError:
            # Not weak-referenceable: fall back to the identity.
            return f"p{id(page):x}"
        if key is None:
            self._page_counter += 1
            key = f"p{self._page_counter}"
            try:
                self._page_keys[page] = key
            except TypeError:
                return f"p{id(page):x}"
        return key

    async def _on_request(self, request: Request) -> None:
        self._touch()
        url = request.url
        kind = kind_from_url(url)
        # Build and register the record *before* any await.  The response
        # can arrive while we are still collecting the full header set,
        # and an unregistered request leaves its response unattributed -
        # which makes every open page see everybody else's streams.
        # The synchronous header property is the cheap first view.
        try:
            headers = dict(request.headers)
        except Exception:
            headers = {}
        # Service Worker requests have no associated frame and accessing
        # request.frame raises - never let that break the recorder.
        frame_url = ""
        page_url = ""
        page_key = ""
        try:
            frame = request.frame
            if frame is not None:
                frame_url = frame.url
                try:
                    page = frame.page
                except Exception:
                    page = None
                if page is not None:
                    page_key = self.page_key(page)
                    try:
                        page_url = page.url
                    except Exception:
                        page_url = ""
        except Exception:
            frame_url = ""
        record = RequestRecord(
            url=url,
            method=request.method,
            resource_type=request.resource_type,
            headers={k.lower(): v for k, v in headers.items() if not k.startswith(":")},
            frame_url=frame_url,
            page_url=page_url,
            page_key=page_key,
        )
        record.kind = kind
        record.is_media = is_media_url(url, headers.get("content-type"))
        # Small POST bodies on API-ish traffic: needed to learn search
        # API templates (e.g. {"query": "..."}) from a browser run.
        if (request.method or "").upper() not in ("GET", "HEAD"):
            try:
                pd = request.post_data
                if pd and len(pd) <= 8192 and (
                    request.resource_type in ("fetch", "xhr") or "/api/" in url.lower()
                ):
                    record.post_data = pd
            except Exception:
                pass
        try:
            self._request_records[request] = record
        except TypeError:
            pass
        async with self._lock:
            self.requests.append(record)
            self._url_index[url] = record
            try:
                self._host_index[urlsplit(url).netloc] = record
            except Exception:
                pass

        # The synchronous view omits ``origin`` and ``accept``, which
        # many CDNs require.  Player traffic gets the complete view, but
        # only after the record is registered: scripts, images and
        # styles - the bulk of a page - never pay the round trip.
        low = url.lower()
        needs_all = (
            kind in PLAYABLE_KINDS
            or request.resource_type in ("media", "fetch", "xhr")
            or "/api/" in low
            or "m3u8" in low
            or "mpd" in low
        )
        if needs_all:
            async def upgrade(record=record, request=request) -> None:
                try:
                    full = await request.all_headers()
                except Exception:
                    return
                if full:
                    record.headers = {
                        k.lower(): v for k, v in full.items() if not k.startswith(":")
                    }
                    record.is_media = is_media_url(record.url, full.get("content-type"))

            task = asyncio.create_task(upgrade())
            self._pending_headers.add(task)
            task.add_done_callback(self._pending_headers.discard)

    async def flush(self) -> None:
        """Wait for the full header sets before any context is read."""
        pending = list(self._pending_headers)
        if pending:
            try:
                await asyncio.wait(pending, timeout=3.0)
            except Exception:
                pass

    async def _on_response(self, response: Response) -> None:
        self._touch()
        # See ``_on_request``: the synchronous property saves a round trip
        # to the browser for every response.
        try:
            headers = dict(response.headers)
        except Exception:
            try:
                headers = await response.all_headers()
            except Exception:
                headers = {}
        # HTTP/2 pseudo-headers (":authority", ":path", ...) are not real
        # headers and must never be replayed.
        headers = {
            k.lower(): v
            for k, v in headers.items()
            if not k.startswith(":") and k.lower() not in ("content-length", "host")
        }
        content_type = headers.get("content-type", "")
        url = response.url
        kind = kind_from_content_type(content_type)
        if kind is MediaKind.UNKNOWN:
            kind = kind_from_url(url)
        record = ResponseRecord(
            url=url,
            status=response.status,
            content_type=content_type,
            headers=headers,
            kind=kind,
            is_media=is_media_url(url, content_type),
        )
        # Attribute the response to the page that asked for it.  Without
        # this the response cannot be scoped to a page, and every open
        # page would see every other page's streams.
        request_record = self._record_for_response(response)
        if request_record is not None:
            record.request = request_record
            record.page_key = request_record.page_key
        async with self._lock:
            self.responses.append(record)

        if self.collect_bodies:
            await self._maybe_collect_body(response, record)
            await self._maybe_manifest_body(response, record)

    def _record_for_response(self, response: Response) -> RequestRecord | None:
        """The request record behind a response, if it is known.

        Playwright hands out the same ``Request`` object for the request
        event and for ``response.request``, so the lookup is exact.  The
        URL fallback covers the rare case where the response arrives
        before the request handler has finished.
        """
        try:
            request = response.request
        except Exception:
            request = None
        if request is not None:
            try:
                found = self._request_records.get(request)
            except TypeError:
                found = None
            if found is not None:
                return found
        url = response.url
        for record in reversed(self.requests):
            if record.url == url:
                return record
        return None

    async def _maybe_manifest_body(self, response: Response, record: ResponseRecord) -> None:
        """Re-classify a response whose *body* is a manifest.

        Plenty of players serve the playlist with the wrong content type -
        ``text/plain`` or ``application/octet-stream`` are common - and some
        give it a URL with no extension at all.  The body is the ground
        truth: a response that starts with ``#EXTM3U`` *is* an HLS
        playlist, whatever the server called it.

        The body is only fetched when it could plausibly be one.  Fetching
        every text response means downloading every script and every
        stylesheet of every page - megabytes per page, and the navigation
        crawls to a halt while the recorder waits for them.
        """
        if record.kind is not MediaKind.UNKNOWN:
            return
        ct = record.content_type.lower()
        if not (
            ct.startswith(("text/", "application/"))
            or ct == ""
        ):
            return
        if not self._could_be_manifest(record.url, ct):
            return
        try:
            length = int(record.headers.get("content-length", "0") or 0)
        except Exception:
            length = 0
        if length > MAX_BODY_BYTES:
            return
        body = record.body
        if not body:
            try:
                body = await response.body()
            except Exception:
                return
            if not body or len(body) > MAX_BODY_BYTES:
                return
            record.body = body
        head = body[:4096].lstrip()
        if head.startswith(b"#EXTM3U"):
            record.kind = MediaKind.M3U8
            record.is_media = True
            if not record.content_type:
                record.content_type = "application/vnd.apple.mpegurl"
        elif head.startswith(b"<?xml") and b"<MPD" in body[:8192]:
            record.kind = MediaKind.MPD
            record.is_media = True
        elif _looks_like_manifest_url(record.url) and 200 <= record.status < 300:
            # The URL says "playlist", the server answered successfully and
            # the body is not one: the player serves an encrypted manifest.
            # No amount of waiting will turn it into a stream.
            #
            # An error status is *not* a dead end: a 403 means an expired
            # token or a rejected context.  Treating that as "the player
            # is unreadable" would stop the engine from trying the next
            # search result, which may still be playable.
            async with self._lock:
                self.dead_ends.append(record)

    @staticmethod
    def _could_be_manifest(url: str, content_type: str) -> bool:
        """Is this response worth fetching to see whether it is a manifest?

        A playlist is worth sniffing when the URL says so, when the server
        says so, or when the URL says nothing at all - an opaque path is
        exactly what a tokenised playlist looks like.  A URL that clearly
        points at a script, a style sheet or a page is never one.
        """
        ct = content_type.lower()
        if any(t in ct for t in ("mpegurl", "dash+xml", "m3u8", "mpd")):
            return True
        if _looks_like_manifest_url(url):
            return True
        if url.startswith("blob:"):
            return False
        # Scripts, styles, fonts and images are never playlists, and they
        # are the bulk of a page's bytes.
        if any(
            t in ct
            for t in (
                "javascript",
                "ecmascript",
                "css",
                "font",
                "image",
                "video",
                "audio",
                "octet-stream",
            )
        ):
            return False
        try:
            path = urlsplit(url).path
        except Exception:
            return False
        last = path.rsplit("/", 1)[-1].lower()
        if "." in last:
            # An extension: a script, a style sheet, an image...
            return False
        # No extension: could be anything, but it is also what an opaque
        # playlist URL looks like.
        return True

    async def _maybe_collect_body(self, response: Response, record: ResponseRecord) -> None:
        """Pull small, parseable bodies (manifests, JSON APIs) for analysis.

        JSON bodies matter a lot: modern single-page apps (SvelteKit, Next.js,
        Nuxt, Remix...) fetch their catalogue - and often the stream URL
        itself - from a JSON endpoint rather than embedding it in the HTML.
        """
        ct = record.content_type.lower()
        interesting = any(t in ct for t in INTERESTING_TYPES)
        is_json_url = record.url.lower().endswith(".json") or "__data" in record.url.lower()
        is_subtitle_url = record.url.split("?", 1)[0].lower().endswith(
            (".vtt", ".srt", ".ass", ".ssa")
        )
        if not interesting and not is_json_url and not is_subtitle_url:
            return
        try:
            length = int(record.headers.get("content-length", "0") or 0)
        except ValueError:
            length = 0
        if length > MAX_BODY_BYTES:
            return
        try:
            body = await response.body()
        except Exception:
            return
        if body and len(body) <= MAX_BODY_BYTES:
            record.body = body

    # ------------------------------------------------------------------ #

    def media_requests(self) -> list[RequestRecord]:
        return [r for r in self.requests if r.is_media]

    def media_responses(self) -> list[ResponseRecord]:
        return [r for r in self.responses if r.is_media]

    def media_mark(self) -> tuple[int, int]:
        """A snapshot of the media counters.

        Waiting for "some media request" is useless once an earlier page
        already produced one - the wait would end immediately.  Taking a
        mark before the interaction and comparing afterwards asks the right
        question: did *this* interaction produce media?
        """
        return (len(self.media_requests()), len(self.media_responses()))

    def media_since(self, mark: tuple[int, int]) -> bool:
        """Has new media been seen since ``mark`` was taken?"""
        requests, responses = self.media_mark()
        return requests > mark[0] or responses > mark[1]

    def dead_end_count(self) -> int:
        """How many unplayable "manifest" responses have been seen?"""
        return len(self.dead_ends)

    def dead_end_since(self, count: int, page_key: str = "") -> bool:
        """Has a new dead end appeared since ``count`` was taken?

        ``page_key`` scopes the answer to one page: a dozen episode
        pages are open at the same time, and one page's broken player
        must not stop the others from waiting.
        """
        fresh = self.dead_ends[count:]
        if not page_key:
            return bool(fresh)
        return any(
            _response_page(record) in ("", page_key) for record in fresh
        )

    def manifests(self) -> list[ResponseRecord]:
        return [
            r
            for r in self.responses
            if r.kind in (MediaKind.M3U8, MediaKind.MPD) and r.body
        ]

    def requests_for(self, url: str) -> list[RequestRecord]:
        return [r for r in self.requests if r.url == url]

    def context_for(self, url: str) -> HttpContext:
        """Best replay context for a URL, taken from the request that fetched it.

        The lookup is indexed: a linear scan over every request would be
        quadratic once a page makes a few hundred requests.
        """
        record = self._url_index.get(url)
        if record is not None:
            return record.context()
        # Fall back to the most recent request to the same host.
        host = urlsplit(url).netloc
        record = self._host_index.get(host)
        if record is not None:
            return record.context()
        for req in reversed(self.requests):
            if req.url == url:
                return req.context()
        for req in reversed(self.requests):
            if urlsplit(req.url).netloc == host:
                return req.context()
        return HttpContext()

    def json_bodies(self) -> list[ResponseRecord]:
        """Responses whose body looks like JSON (including SvelteKit data)."""
        return self._json_bodies(self.responses)

    @staticmethod
    def _json_bodies(responses: list[ResponseRecord]) -> list[ResponseRecord]:
        out = []
        for response in responses:
            if not response.body:
                continue
            ct = response.content_type.lower()
            head = response.body[:64].lstrip()
            if "json" in ct or head[:1] in (b"{", b"["):
                out.append(response)
        return out

    # ------------------------------------------------------------------ #
    # per-page scoping
    # ------------------------------------------------------------------ #

    def network_mark(self) -> tuple[int, int]:
        """A snapshot of the raw request/response counters.

        The recorder watches the whole browser context, so several pages
        that are open at the same time all see each other's traffic.  A
        mark makes it possible to ask for "what did *this* page fetch" -
        which is what the episode collector needs, where a dozen player
        pages are open at once.
        """
        return (len(self.requests), len(self.responses))

    def media_responses_since(self, mark: tuple[int, int]) -> list[ResponseRecord]:
        return [r for r in self.responses[mark[1]:] if r.is_media]

    def media_requests_since(self, mark: tuple[int, int]) -> list[RequestRecord]:
        return [r for r in self.requests[mark[0]:] if r.is_media]

    def json_bodies_since(self, mark: tuple[int, int]) -> list[ResponseRecord]:
        return self._json_bodies(self.responses[mark[1]:])

    def requests_since(self, mark: tuple[int, int]) -> list[RequestRecord]:
        """Every request made since the mark, whatever it was."""
        return self.requests[mark[0]:]

    def responses_since(self, mark: tuple[int, int]) -> list[ResponseRecord]:
        """Every response received since the mark, whatever it was."""
        return self.responses[mark[1]:]

    # ------------------------------------------------------------------ #

    def subtitle_responses_for(
        self, page_key: str, mark: tuple[int, int] | None = None
    ) -> list[ResponseRecord]:
        """The subtitle files this page loaded.

        Subtitles are a side-show of the stream, not the stream itself, so
        they are recorded separately from the playable media.  A site that
        offers them either serves them as ``.vtt``/``.srt`` files or as
        another HLS playlist referenced by ``#EXT-X-MEDIA``.
        """
        pool = self.responses[mark[1]:] if mark else self.responses
        if not page_key:
            return [r for r in pool if r.kind is MediaKind.SUBTITLE]
        scoped = [
            r for r in pool
            if r.kind is MediaKind.SUBTITLE and _response_page(r) == page_key
        ]
        if scoped:
            return scoped
        if not self._knows_page(page_key):
            return [r for r in pool if r.kind is MediaKind.SUBTITLE]
        return []

    def media_responses_for(
        self, page_key: str, mark: tuple[int, int] | None = None
    ) -> list[ResponseRecord]:
        """The media responses that *this* page produced.

        Two pages that are open at the same time - a dozen episode pages,
        or a batch of embeds - would otherwise hand each other their
        streams, and every episode would resolve to the same one.

        ``page_key`` is the stable id of the page (see ``page_key``), not
        its URL: the URL changes while the page works.
        """
        pool = self.media_responses_since(mark) if mark else self.media_responses()
        if not page_key:
            return pool
        scoped = [r for r in pool if _response_page(r) == page_key]
        if scoped:
            return scoped
        fallback = self._unattributed_fallback(pool, page_key)
        if fallback:
            return fallback
        if not self._knows_page(page_key):
            # The recorder could not attribute anything to this page (it
            # was opened before the recorder was attached): fall back.
            return pool
        return []

    def _unattributed_fallback(
        self, pool: list[Any], page_key: str
    ) -> list[Any]:
        """Media that no page claims, used only when it cannot be misread.

        A service-worker request has no frame, so it cannot be attributed
        to a page.  Such traffic is only safe to use when no *other* page
        has media of its own - otherwise it could be somebody else's
        stream.
        """
        unattributed = [r for r in pool if not _response_page(r)]
        if not unattributed:
            return []
        for record in pool:
            owner = _response_page(record)
            if owner and owner != page_key:
                return []
        return unattributed

    def media_requests_for(
        self, page_key: str, mark: tuple[int, int] | None = None
    ) -> list[RequestRecord]:
        pool = self.media_requests_since(mark) if mark else self.media_requests()
        if not page_key:
            return pool
        scoped = [r for r in pool if r.page_key == page_key]
        if scoped:
            return scoped
        fallback = self._unattributed_fallback(pool, page_key)
        if fallback:
            return fallback
        if not self._knows_page(page_key):
            return pool
        return []

    def playable_media_for(
        self, page_key: str, mark: tuple[int, int] | None = None
    ) -> list[Any]:
        """Media this page fetched that somebody could actually play.

        A player fetches plenty of things that are not the stream: a
        poster, a preview, a ``blob:`` handle for a MediaSource the
        browser assembles internally.  None of them can be played by
        anybody else, so none of them may end the engine's wait - and a
        stream that was found in the markup but never fetched is not
        proof that the player can reach it either.
        """
        out: list[Any] = []
        for response in self.media_responses_for(page_key, mark):
            if _is_playable(response):
                out.append(response)
        for request in self.media_requests_for(page_key, mark):
            if _is_playable(request):
                out.append(request)
        return out

    def json_bodies_for(
        self, page_key: str, mark: tuple[int, int] | None = None
    ) -> list[ResponseRecord]:
        pool = self.json_bodies_since(mark) if mark else self.json_bodies()
        if not page_key:
            return pool
        scoped = [r for r in pool if _response_page(r) == page_key]
        if scoped:
            return scoped
        fallback = self._unattributed_fallback(pool, page_key)
        if fallback:
            return fallback
        if not self._knows_page(page_key):
            return pool
        return []

    def _knows_page(self, page_key: str) -> bool:
        """Has the recorder seen any request of this page?"""
        return any(r.page_key == page_key for r in self.requests)

    async def cookies(self) -> dict[str, str]:
        try:
            cookies = await self.context.cookies()
        except Exception:
            return {}
        return {c["name"]: c["value"] for c in cookies}

    async def host_cookies(self, url: str) -> dict[str, str]:
        """Cookies that apply to ``url`` (falling back to the full jar).

        Every call is a round trip to the browser, and a page can produce
        dozens of candidates, so the result is cached per host for a short
        while.
        """
        host = urlsplit(url).netloc
        cached = self._cookie_cache.get(host)
        if cached is not None and (time.monotonic() - cached[0]) < self._cookie_ttl:
            return cached[1]

        try:
            cookies = await self.context.cookies([url])
        except Exception:
            cookies = []
        out = {
            c["name"]: c["value"]
            for c in cookies
            if c.get("domain", "").lstrip(".") in host
            or host.endswith(c.get("domain", "").lstrip("."))
        }
        if not out:
            out = await self.cookies()
        self._cookie_cache[host] = (time.monotonic(), out)
        return out

    def summary(self) -> dict[str, Any]:
        by_kind: dict[str, int] = {}
        for r in self.media_responses():
            by_kind[r.kind.value] = by_kind.get(r.kind.value, 0) + 1
        return {
            "requests": len(self.requests),
            "responses": len(self.responses),
            "media_responses": len(self.media_responses()),
            "manifests": len(self.manifests()),
            "by_kind": by_kind,
        }


__all__ = ["NetworkRecorder", "RequestRecord", "ResponseRecord"]
