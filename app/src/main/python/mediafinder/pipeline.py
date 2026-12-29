"""The end-to-end pipeline.

    site + query
        -> discover search box -> type -> submit
        -> rank results -> click the best one
        -> extract media (network + DOM + shadow DOM + frames + structured data)
        -> follow embeds if needed
        -> resolve manifests to the best quality
        -> optionally download
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import urllib.parse
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from playwright.async_api import Page

from .browser import BrowserSession
from .download import download as download_media
from . import embed
from .extract import Extractor, merge_candidates
from .models import Extraction, HttpContext, MediaCandidate, MediaKind, SearchInput, SearchResult
from .network import NetworkRecorder, _response_page
from .profile import SiteProfile
from .resolve import Resolver
from .search import SearchDriver
from .searchengine import search_site
from .util import looks_like_ad_url, normalize, slugify, url_domain

LogFn = Callable[[str], None]

# When no search box could be used, the collected "results" are the site's
# own navigation links.  Only a link that really resembles the title is
# worth clicking.
FALLBACK_RESULT_SCORE = 0.5

# A genuine match scores well above 3; a wrong title that merely happens
# to share a few words scores below 1.  When the chosen result lands in
# between, the site's own search did not really answer the question and a
# search engine can do better.
MIN_CHOSEN_SCORE = 1.0

# Between the two there is a narrow "maybe" band.  A result in that band
# is not certainly the title the user asked for, but it is close enough
# that clicking it once is worth the time - a stream for the wrong show
# is worse than no stream, but a missing stream is worse still.
WEAK_MATCH_SCORE = 0.75


@dataclass
class Options:
    site: str | None = None
    url: str | None = None
    query: str | None = None
    profile: SiteProfile | None = None
    download: bool = False
    download_dir: str = "."
    max_height: int | None = None
    prefer: str | None = None
    media_format: str | None = None
    episodes: bool = False
    # Preferred audio line for anime sites that toggle Sub/Dub (or
    # EN/JP) on the watch page before the player mounts: "", "sub",
    # "dub", "en"/"english", "jp"/"japanese".
    audio_lang: str = ""
    headless: bool = True
    proxy: str | None = None
    locale: str = "en-US"
    timeout_ms: int = 45_000
    max_candidates: int = 40
    follow_embeds: bool = True
    embed_depth: int = 3
    dump_json: str | None = None
    debug_probe: str | None = None
    report: str | None = None
    cookies_file: str | None = None
    export_cookies: str | None = None
    fast: bool = False
    verbose: bool = False
    # A wall-clock ceiling for the whole run.  A site that keeps the engine
    # crawling through four search results and a dozen embeds must not hold
    # up a batch of other sites; after the budget the engine keeps what it
    # has.
    max_seconds: float | None = None
    # An externally owned BrowserSession lets a long-running service reuse a
    # single browser instead of paying the launch cost on every search.
    session: Any = None


@dataclass
class RunResult:
    query: str = ""
    site: str = ""
    search_input: SearchInput | None = None
    search_url: str = ""
    results: list[SearchResult] = field(default_factory=list)
    chosen: SearchResult | None = None
    page_url: str = ""
    extraction: Extraction | None = None
    candidates: list[MediaCandidate] = field(default_factory=list)
    best: MediaCandidate | None = None
    # The subtitle tracks the site offered, as {"url", "lang", "label"}.
    subtitles: list[dict[str, Any]] = field(default_factory=list)
    episodes: list[dict[str, Any]] = field(default_factory=list)
    # The player links that belong to the *chosen* title.  They are kept
    # apart from the candidate list because the candidate list also holds
    # the links of every other title that was seen on the way.
    episode_links: list[dict[str, str]] = field(default_factory=list)
    # Replay templates: the watch/player URL with its episode number
    # abstracted to {ep}.  The UI persists these per title so opening
    # episode N later is one direct page load instead of a fresh
    # search + engagement ladder.
    watch_template: dict[str, Any] | None = None
    player_template: str = ""
    downloads: list[dict[str, Any]] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    timings: dict[str, float] = field(default_factory=dict)
    elapsed: float = 0.0
    # The effective settings, so a CLI run and a UI run can be compared.
    options: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "query": self.query,
            "site": self.site,
            "search_url": self.search_url,
            "search_input": self.search_input.to_dict() if self.search_input else None,
            "results": [r.to_dict() for r in self.results],
            "chosen": self.chosen.to_dict() if self.chosen else None,
            "page_url": self.page_url,
            "candidates": [c.to_dict() for c in self.candidates],
            "best": self.best.to_dict() if self.best else None,
            "subtitles": self.subtitles,
            "episodes": self.episodes,
            "watch_template": self.watch_template,
            "player_template": self.player_template,
            "downloads": self.downloads,
            "notes": self.notes,
            "timings": {k: round(v, 2) for k, v in self.timings.items()},
            "options": self.options,
            "elapsed": round(self.elapsed, 2),
        }


def _merge_subtitles(
    existing: list[dict[str, Any]], found: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Merge subtitle tracks, keeping one entry per URL.

    A track that is already known is not added twice, but it keeps the
    richer label: the second sighting may know the language while the
    first only knew the file name.
    """
    out = list(existing)
    index = {entry.get("url"): entry for entry in out}
    for entry in found:
        url = entry.get("url")
        if not url:
            continue
        current = index.get(url)
        if current is None:
            out.append(entry)
            index[url] = entry
            continue
        for key in ("lang", "label", "source", "ctx"):
            if not current.get(key) and entry.get(key):
                current[key] = entry[key]
            elif (
                key == "label"
                and current.get(key)
                and entry.get(key)
                and _better_label(str(current[key]), str(entry[key]))
            ):
                current[key] = entry[key]
    return out


# A file name is not a language.  Sites that serve their subtitles from a
# proxy URL put a base64 blob in the path, and a readable name ("English
# [HorribleSubs]") is always the better label.
# A technical blob (base64, possibly with a dot-separated signature) is not
# a name.  Spaces are allowed because the UI turns "_" into a space on the
# way to the subtitle menu.
_JUNK_LABEL_RE = re.compile(r"^[A-Za-z0-9+/=]{14,}(?:[ .][A-Za-z0-9+/=]+)*$")


def _better_label(current: str, candidate: str) -> bool:
    """Is *candidate* a better name for the track than *current*?"""
    if not candidate:
        return False
    if _JUNK_LABEL_RE.match(current) and not _JUNK_LABEL_RE.match(candidate):
        return True
    # A generic "Subtitles" is what we guess from a file name; the name the
    # site published ("English [HorribleSubs]") is always more useful.
    if current.strip().lower() in ("subtitles", "subtitle", "cc", "sub"):
        return candidate.strip().lower() not in ("subtitles", "subtitle", "cc", "sub")
    # A bare language code ("en") is a guess; a proper name ("English") is
    # what the site itself called the track.
    if (
        len(candidate) > len(current)
        and re.fullmatch(r"[a-z]{2,3}", current, re.I)
    ):
        return True
    return False


def _slug_title(url: str) -> str:
    """A readable title for a URL that was found in a sitemap."""
    from urllib.parse import urlsplit

    segments = [s for s in urlsplit(url).path.split("/") if s]
    if not segments:
        return url
    last = segments[-1]
    if "." in last:
        last = last.rsplit(".", 1)[0]
    return last.replace("-", " ").replace("_", " ").strip() or url


def _title_ok_for_query(query: str, title: str) -> bool:
    """True when a search candidate's title plausibly IS the query.

    Search pages often list popular titles when the query matches
    nothing; without this floor the engine can settle on (and play) a
    completely different show.  A very strong structural score from
    the ranker (>= 2.0, set by the caller) overrides this check.
    """
    def toks(s: str) -> set[str]:
        return {t for t in re.findall(r"[a-z0-9]+", (s or "").lower())
                if t not in ("episode", "ep") and not t.isdigit()}

    q, t = toks(query), toks(title or "")
    if not q or not t:
        return True
    if len(q & t) / len(q) >= 0.5:
        return True
    import difflib

    return difflib.SequenceMatcher(None, " ".join(sorted(q)), " ".join(sorted(t))).ratio() >= 0.65


def _title_gate_ok(query: str, title: str, score: float) -> bool:
    """Pick gate: a strong structural score may override, otherwise
    the title needs real alpha tokens that match the query.  Junk
    titles with no alpha tokens ("1 1 ep") must never pass via the
    empty-token shortcut in _title_ok_for_query."""
    if score >= 2.0:
        return True
    toks = {t for t in re.findall(r"[a-z]+", (title or "").lower()) if t not in ("episode", "ep")}
    return bool(toks) and _title_ok_for_query(query, title)


def _page_key(url: str) -> str:
    """A URL reduced to the page it points at.

    Query strings and fragments change between two references to the very
    same page ("/watch/x?ref=1" and "/watch/x#player"), so the crawler
    compares pages, not URLs - otherwise it re-opens the page it is
    standing on.
    """
    if not url:
        return ""
    return url.split("#", 1)[0].split("?", 1)[0].rstrip("/").lower()


# How long one episode may take to resolve.  A page whose player never
# answers must not eat the budget of the whole series - but a player
# that needs ten seconds to fetch its manifest must not be cut off
# either, so the limit covers navigation, gestures, the media wait and
# the extraction.
EPISODE_TIMEOUT = 40.0

# Path words that say nothing about *which* title a URL belongs to.
_GENERIC_PATH_WORDS = frozenset(
    {
        "anime",
        "animes",
        "watch",
        "watching",
        "watched",
        "player",
        "play",
        "info",
        "title",
        "titles",
        "movie",
        "movies",
        "tv",
        "series",
        "episode",
        "episodes",
        "video",
        "videos",
        "detail",
        "details",
        "page",
        "show",
        "shows",
        "catalog",
        "browse",
        "search",
        "index",
        "home",
        "streaming",
        "stream",
        "media",
        "content",
    }
)


def _identity_segments(url: str) -> list[str]:
    """The path segments that identify *which* title a URL belongs to."""
    from urllib.parse import urlsplit

    out: list[str] = []
    for part in urlsplit(url or "").path.split("/"):
        if not part:
            continue
        low = part.lower()
        if low in _GENERIC_PATH_WORDS:
            continue
        if len(part) < 3:
            continue
        out.append(low)
    return out


def _belongs_to_title(link_url: str, title_url: str) -> bool:
    """Does this link point at an episode of the chosen title?

    A title page usually sits next to a list of *other* titles (a sidebar
    of related shows, a "more like this" row).  Their episode links look
    exactly like the chosen title's, so they are told apart by the part of
    the path that identifies the title - the opaque id or the slug.
    """
    identity = _identity_segments(title_url)
    if not identity:
        # Nothing identifies the title: accept the links, they are the
        # only ones that were found on its own page.
        return True
    from urllib.parse import urlsplit

    # The longest segment is the site's own id or full slug for the
    # title.  A short slug like "nisekoi" also appears in the URLs of
    # related titles ("nisekoi-ova"), so accepting *any* match would
    # follow every look-alike in the sidebar.
    longest = max(len(part) for part in identity)
    parts = [part for part in identity if len(part) >= max(3, longest - 2)]
    segments = [s.lower() for s in urlsplit(link_url or "").path.split("/") if s]
    for part in sorted(parts, key=len, reverse=True):
        for segment in segments:
            if segment == part:
                return True
            # "nisekoi-18897-episode-2" belongs to "nisekoi-18897".
            if segment.startswith(part) and segment[len(part):len(part) + 1] in "-_":
                return True
    return False


_EPISODE_NUMBER_RE = re.compile(r"(?<!\d)(\d{1,4})(?!\d)")


def _last_path_number(url: str) -> str:
    """The last standalone number in a URL's path (an episode number)."""
    from urllib.parse import urlsplit

    numbers = _EPISODE_NUMBER_RE.findall(urlsplit(url or "").path)
    return numbers[-1] if numbers else ""


def _episode_url_template(url: str) -> dict[str, Any] | None:
    """Abstract a URL's episode number into a ``{ep}`` template.

    ``https://kaa.lt/show-x/ep-1-aab983`` -> template
    ``https://kaa.lt/show-x/ep-{ep}-aab983`` with ``width`` preserving
    zero padding (``episode-01`` -> width 2).  Returns None when the
    URL carries no plausible episode number — an opaque id segment is
    not a replayable pattern.
    """
    if not url:
        return None
    scheme_end = url.find("://")
    host_end = url.find("/", scheme_end + 3) if scheme_end >= 0 else 0
    min_start = host_end if host_end >= 0 else 0

    def _make(match: re.Match[str]) -> dict[str, Any] | None:
        digits = match.group(2)
        try:
            ep = int(digits)
        except ValueError:
            return None
        if ep <= 0 or ep > 10000:
            return None
        start, end = match.span(2)
        return {
            "template": url[:start] + "{ep}" + url[end:],
            "ep": ep,
            "width": len(digits),
        }

    # Episode-ish segment: ep-1, episode/12, e03, ?ep=4 (word-bounded
    # so the "e" in a title slug can't fake a match).
    found = None
    for match in re.finditer(
        r"(?<![A-Za-z0-9])(?:episode|ep|e)([-_/=]?)(0*\d{1,4})(?=[-_/?&#]|$)",
        url,
    ):
        if match.start() < min_start:
            continue
        made = _make(match)
        if made:
            found = made
    if found:
        return found
    # Fallback: a bare trailing path segment number, /watch/12345/3.
    from urllib.parse import urlsplit

    path = urlsplit(url).path
    segments = [s for s in path.split("/") if s]
    if len(segments) >= 2 and segments[-1].isdigit():
        token = segments[-1]
        idx = url.rfind("/" + token)
        if idx >= min_start:
            ep = int(token)
            if 0 < ep <= 10000:
                return {
                    "template": url[: idx + 1] + "{ep}" + url[idx + 1 + len(token):],
                    "ep": ep,
                    "width": len(token),
                }
    return None


def _derive_player_url(template: str, link: str) -> str:
    """Rewrite a player URL for another episode of the same title.

    Many sites host the real player on its own light page and simply put
    the episode number in its path.  Once one episode has revealed that
    player, the other episodes can go straight there - which skips a
    heavy catalogue page and its whole SPA.  This is only a *candidate*:
    if it does not produce media, the caller opens the episode page as
    usual.
    """
    from urllib.parse import urlsplit, urlunsplit

    parts = urlsplit(template)
    segments = parts.path.split("/")
    positions = [i for i, s in enumerate(segments) if s.isdigit()]
    if not positions:
        return ""
    number = _last_path_number(link)
    if not number or number == segments[positions[-1]]:
        return ""
    index = positions[-1]
    segments[index] = number
    return urlunsplit(
        (parts.scheme, parts.netloc, "/".join(segments), parts.query, parts.fragment)
    )


def _follow_priority(candidate: MediaCandidate) -> int:
    """Order in which embed-ish candidates should be followed.

    An <iframe> is the real player and must win over a "watch this episode"
    link, which is usually just another page of the same site.
    """
    sources = candidate.sources or [candidate.source]
    if "iframe" in sources:
        return 0
    if "player-link" in sources:
        return 1
    if "embed" in sources:
        return 2
    return 3


def _merge_results(
    primary: list[SearchResult], secondary: list[SearchResult]
) -> list[SearchResult]:
    """Combine two result lists, keeping the first one's ranking."""
    out: list[SearchResult] = []
    seen: set[str] = set()
    for item in list(primary) + list(secondary):
        key = item.url.split("#")[0]
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    for index, item in enumerate(out):
        item.position = index
    return out


# Pages that mean "this host will not talk to us".  They are recognisable
# by their wording, which every bot-wall uses in some form.  Recognising
# them saves the whole budget: there is no point looking for the title on
# a page that is never going to render it.
#
# The strong markers are safe to look for anywhere on the page.  The weak
# ones only count in the title, because a normal page mentions them in
# passing ("this site uses a captcha for comments", "powered by Cloudflare").
_BLOCK_MARKERS = (
    "just a moment",
    "checking your browser",
    "attention required",
    "verify you are human",
    "are you a robot",
    "please enable javascript and cookies",
    "enable javascript and cookies to continue",
    "you have been blocked",
    "why have i been blocked",
    "ddos protection",
    "ray id",
)

# Only meaningful in the title of the page.
_BLOCK_TITLE_ONLY = (
    "access denied",
    "security check",
    "captcha",
    "cloudflare",
    "incapsula",
    "perimeterx",
    "datadome",
    "forbidden",
    "404 not found",
    "page not found",
)


async def _looks_blocked(page: Page, response: Any) -> str:
    """Is this page a bot wall?  Returns the reason, or an empty string."""
    status = 0
    try:
        status = int(getattr(response, "status", 0) or 0)
    except Exception:
        status = 0
    if status in (401, 403, 429, 503):
        return f"HTTP {status}"

    title = ""
    try:
        title = ((await page.title()) or "").lower()
    except Exception:
        title = ""
    for marker in _BLOCK_MARKERS + _BLOCK_TITLE_ONLY:
        if marker in title:
            return f"the page says “{marker}”"

    body = ""
    try:
        body = ((await page.inner_text("body", timeout=3000)) or "").lower()[:4000]
    except Exception:
        body = ""
    for marker in _BLOCK_MARKERS:
        if marker in body:
            return f"the page says “{marker}”"
    return ""

class _NullContext:
    """Stand-in when the browser cannot launch: enough surface for the
    recorder/extractor so plain-HTTP tiers can still run and learn."""

    def on(self, *args: Any, **kwargs: Any) -> None:
        pass

    def set_default_timeout(self, *args: Any, **kwargs: Any) -> None:
        pass

    def set_default_navigation_timeout(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def new_page(self, *args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("browser unavailable")

    async def goto(self, *args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("browser unavailable")

    async def cookies(self, *args: Any, **kwargs: Any) -> list:
        return []

    async def add_cookies(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def set_extra_http_headers(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def route(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def add_init_script(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def close(self, *args: Any, **kwargs: Any) -> None:
        pass


class _NullSession:
    def __init__(self) -> None:
        self.context = _NullContext()
        self.recorder: Any = None

    async def new_page(self, *args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("browser unavailable")

    async def close_page(self, *args: Any, **kwargs: Any) -> None:
        pass


class MediaFinder:
    def __init__(self, options: Options, log: LogFn | None = None) -> None:
        self.options = options
        self.log = log or (lambda _msg: None)
        # The monotonic clock, not the wall clock: a system time
        # adjustment (NTP, a suspend/resume) must not shorten or stretch
        # the run's budget.
        self._t0 = time.monotonic()
        # The wall-clock ceiling.  Fast mode is meant to be interactive, so
        # it gets a tighter budget; a thorough run may spend longer.
        if options.max_seconds is None:
            base = 120.0 if options.fast else 300.0
            # Collecting every episode resolves one stream *per episode*,
            # so it is a bigger job than finding a single one and needs a
            # bigger budget.
            options.max_seconds = base * (2.5 if options.episodes else 1.0)
        self._deadline = self._t0 + options.max_seconds
        # The second chance (sitemap + search engine) is the most valuable
        # thing the engine does for a site whose own search is broken, so
        # it is allowed to overrun the primary budget a little - but only
        # a little.
        self._grace = 30.0 if options.fast else 60.0

    def _out_of_time(self) -> bool:
        """Has the run used up its wall-clock budget?"""
        return time.monotonic() >= self._deadline

    def _remaining(self) -> float:
        """Seconds left in the run's budget (never negative)."""
        return max(0.0, self._deadline - time.monotonic())

    def _log(self, message: str) -> None:
        """Log with an elapsed-time stamp so slow phases are obvious."""
        self.log(f"[{time.monotonic() - self._t0:6.1f}s] {message}")

    async def _timed(self, result: RunResult, name: str, func: Any, *args: Any, **kwargs: Any) -> Any:
        """Run a phase and record how long it took.

        The breakdown is what turns "the engine is slow" into "the engine
        spent nine seconds waiting for a manifest on a dead CDN", so it is
        part of every report.
        """
        started = time.monotonic()
        try:
            return await func(*args, **kwargs)
        finally:
            elapsed = time.monotonic() - started
            previous = result.timings.get(name, 0.0)
            result.timings[name] = round(previous + elapsed, 3)
            self._log(f"phase {name}: {elapsed:.1f}s")

    # ------------------------------------------------------------------ #

    async def _phase(self, result: RunResult, name: str, func: Any, *args: Any, **kwargs: Any) -> Any:
        """A timed phase that cannot kill the run: log and continue with
        whatever earlier phases already found (or the next phase)."""
        try:
            return await self._timed(result, name, func, *args, **kwargs)
        except Exception as exc:
            self._log(f"phase {name} failed ({type(exc).__name__}: {exc}) - continuing")
            return False

    @asynccontextmanager
    async def _session_scope(self, opts: Options):
        """Own the browser unless the caller supplied a reusable session."""
        if opts.session is not None:
            yield opts.session
            return
        if os.environ.get("MF_DISABLE_BROWSER") == "1":
            # Chromium disabled by design (Termux/embedded builds): the
            # HTTP tiers, learned replay and the VM carry the run.  Never
            # even attempt a launch here.
            yield _NullSession()
            return
        bs = BrowserSession(
            headless=opts.headless,
            proxy=opts.proxy,
            locale=opts.locale,
            timeout_ms=opts.timeout_ms,
            fast=opts.fast,
        )
        try:
            session = await bs.__aenter__()
        except Exception as exc:
            # A browser that will not launch must not void the plain-HTTP
            # tiers (and the learning they feed): run browser-less.
            self._log(f"browser unavailable ({type(exc).__name__}: {exc}) - HTTP tiers only")
            try:
                await bs.__aexit__()
            except Exception:
                pass
            yield _NullSession()
            return
        try:
            yield session
        finally:
            await bs.__aexit__()

    async def run(self) -> RunResult:
        started = time.monotonic()
        opts = self.options
        result = RunResult(query=opts.query or "", site=opts.site or "")
        self._subtitle_menu_done = False
        result.options = {
            "fast": opts.fast,
            "max_seconds": opts.max_seconds,
            "timeout_ms": opts.timeout_ms,
            "max_height": opts.max_height,
            "format": opts.media_format,
            "follow_embeds": opts.follow_embeds,
            "episodes": opts.episodes,
        }

        async with self._session_scope(opts) as session:
            recorder = NetworkRecorder(session.context).attach()
            session.recorder = recorder
            # Everything from here on belongs to this run.  The mark lets
            # the subtitle search look at the whole run - including the
            # pages that were opened to follow an embed - without ever
            # seeing the traffic of another run.
            run_mark = recorder.network_mark()
            extractor = Extractor(
                recorder, debug_dir=opts.debug_probe, single_pass=opts.fast
            )
            # A dead CDN must not hold up the whole run, so the patience
            # depends on the mode: fast mode gives a manifest less time to
            # answer than a thorough one.
            resolver = Resolver(timeout=6.0 if opts.fast else 10.0)

            if opts.cookies_file:
                await self._load_cookies(session, opts.cookies_file)

            try:
                page = await session.new_page()
            except Exception as exc:
                self._log(f"browser page unavailable ({type(exc).__name__}) - HTTP tiers only")
                page = None
            if page is not None and opts.profile and opts.profile.headers:
                await session.context.set_extra_http_headers(opts.profile.headers)

            tier1_used = False
            _grammar_used = False
            if opts.url:
                await self._attempt_direct_url(
                    session, recorder, extractor, page, result, resolver, opts.url, run_mark
                )
            else:
                found = False
                if not opts.episodes:
                    found = await self._phase(result, "api-first", self._api_first_entry, result, resolver, session if page is not None else None, recorder, extractor, page, run_mark)
                    tier1_used = found
                if not found and not opts.episodes:
                    found = await self._phase(result, "http-tier1", self._http_tier1, result, resolver, session if page is not None else None, recorder, extractor, page, run_mark)
                    tier1_used = found
                    _grammar_used = bool(found)
                if not found:
                    found = await self._phase(result, "http-tier1b", self._http_tier1_generic, result, resolver, session if page is not None else None, recorder, extractor, page, run_mark)
                    tier1_used = found
                if not found and page is not None:
                    await self._phase(
                        result, "search", self._search_and_open,
                        session, recorder, extractor, page, result, resolver,
                    )

            # Resolve manifests -> best playable stream.
            if result.candidates:
                self._log(f"resolving {len(result.candidates)} candidates")
                try:
                    result.candidates = await self._timed(
                        result, "resolve", resolver.expand_all,
                        result.candidates,
                        max_height=opts.max_height,
                        prefer=opts.prefer,
                        limit=opts.max_candidates,
                    )
                except Exception as exc:
                    self._log(f"resolve failed ({type(exc).__name__}: {exc}) - keeping unexpanded candidates")

            result.candidates = self._filter_format(result.candidates)

            # An HLS master declares its subtitle renditions with
            # ``#EXT-X-MEDIA``.  They belong to the stream, so they are
            # collected from every resolved candidate.
            for candidate in result.candidates:
                for entry in (candidate.meta or {}).get("subtitles") or []:
                    if not entry.get("url"):
                        continue
                    result.subtitles = _merge_subtitles(
                        result.subtitles,
                        [
                            {
                                "url": entry.get("url"),
                                "lang": entry.get("lang") or "",
                                "label": entry.get("label") or entry.get("lang") or "Subtitles",
                                "default": bool(entry.get("default")),
                                "source": "hls-master",
                            }
                        ],
                    )
            if result.subtitles:
                self._log(f"  {len(result.subtitles)} subtitle track(s) available")

            # A sighting is not proof the URL still works: tokenised links
            # expire within minutes.  Probe the strongest candidates before
            # choosing one, so a dead direct file cannot beat a live stream.
            try:
                result.candidates = await self._timed(
                    result, "verify", self._verify_candidates,
                    resolver, result.candidates, limit=12, notes=result.notes,
                )
            except Exception as exc:
                self._log(f"verify failed ({type(exc).__name__}: {exc}) - keeping unverified candidates")

            best = await resolver.best(
                result.candidates, max_height=opts.max_height, prefer=opts.prefer
            )
            result.best = best

            if _grammar_used and not (best is not None and (best.meta or {}).get("verified")):
                # The grammar replayed and produced candidates, but
                # none survived verification (stale template / site
                # redesign): penalize it so repeated misses retire it
                # instead of wasting a phase on every run.
                try:
                    from . import grammar as _g2

                    _gh = url_domain(opts.site or "")
                    if _gh:
                        _g2.record_failure(_gh)
                        self._log("tier1 grammar streams did not verify - recorded failure")
                except Exception:
                    pass

            result.watch_template = _episode_url_template(result.page_url)

            # Tier-1 accepted only with subtitles when the user wants
            # the sub line: sidecar-only sites (KAA) carry no manifest
            # subtitles, so a fast subtitle-less result would strand
            # sub viewers.  Dub preference accepts Tier-1 as-is.
            if tier1_used and not opts.episodes:
                _best = result.best
                _have_subs = bool(result.subtitles) or bool((_best.meta or {}).get("subtitles") if _best else False)
                _want_subs = (opts.audio_lang or "sub").lower() not in ("dub", "en", "english")
                # Api-first adapters vouch for their result from the
                # site's own API (they attach subs/chapters when the
                # API carries them); the hunt exists for scraped
                # template (grammar) results that strand sub viewers.
                _src = (_best.source or "") if _best else ""
                _authoritative = _src.startswith(("api-first", "vm-", "embed-extractor"))
                if _want_subs and not _have_subs and _authoritative:
                    self._log("tier1 api-first result has no manifest subtitles - accepting as-is")
                if page is not None and _want_subs and not _have_subs and not _authoritative:
                    # Snapshot the verified tier-1 result: the hunt is a
                    # bonus for subtitle tracks, never a replacement
                    # unless it produces something verified and playable.
                    _snap_cands = list(result.candidates)
                    _snap_best = result.best
                    _snap_subs = list(result.subtitles)
                    _snap_page = result.page_url
                    _snap_search = result.search_url
                    self._log("tier1 result has no subtitles - running browser search for tracks")
                    # The hunt is a bonus, not the product: cap it so a
                    # slow search can never bury a verified tier-1
                    # stream (measured 58s of wandering for nothing).
                    _hunt_timed_out = False
                    try:
                        await asyncio.wait_for(
                            self._timed(
                                result, "search", self._search_and_open,
                                session, recorder, extractor, page, result, resolver,
                            ),
                            timeout=15.0,
                        )
                    except (asyncio.TimeoutError, TimeoutError):
                        _hunt_timed_out = True
                        self._log("subtitle hunt timed out - keeping tier-1 result")
                    except Exception as _hunt_exc:
                        _hunt_timed_out = True
                        self._log(f"subtitle hunt failed ({type(_hunt_exc).__name__}) - keeping tier-1 result")
                    _accepted = False
                    if result.candidates and not _hunt_timed_out:
                        expanded = await resolver.expand_all(
                            result.candidates, max_height=opts.max_height, prefer=opts.prefer
                        )
                        _nb = await resolver.best(
                            expanded, max_height=opts.max_height, prefer=opts.prefer
                        )
                        if (
                            _nb is not None
                            and (_nb.meta or {}).get("verified")
                            and _nb.kind.is_direct_media
                        ):
                            result.candidates = expanded
                            result.best = _nb
                            result.watch_template = _episode_url_template(result.page_url)
                            _accepted = True
                    if not _accepted:
                        result.candidates = _snap_cands
                        result.best = _snap_best
                        result.subtitles = _snap_subs
                        result.page_url = _snap_page
                        result.search_url = _snap_search
                        self._log("subtitle hunt found nothing better - keeping tier-1 result")

            if opts.episodes:
                # The episode phase is the point of the request, and it
                # comes *after* the search has spent its budget.  It
                # therefore gets an allowance of its own: one stream per
                # episode, opened a few at a time.
                extra = min(300.0, 30.0 + 8.0 * max(1, len(result.episode_links)))
                self._deadline = max(
                    self._deadline, time.monotonic() + extra
                )
                self._log(f"episode phase: {extra:.0f}s of budget")
                result.episodes = await self._collect_episodes(
                    session, extractor, resolver, result, best
                )

            if opts.download and best is not None:
                self._log(f"downloading {best.url}")
                try:
                    dl = await download_media(
                        best,
                        out_dir=opts.download_dir,
                        max_height=opts.max_height,
                        prefer=opts.prefer,
                        progress=self.log,
                    )
                    result.downloads.append(
                        {
                            "path": str(dl.path),
                            "method": dl.method,
                            "bytes": dl.bytes_written,
                            "quality": dl.quality,
                            "note": dl.note,
                        }
                    )
                except Exception as exc:
                    result.notes.append(f"download failed: {exc}")
                    self._log(f"download failed: {exc}")

            # The elapsed time is part of the report, so it has to be
            # measured before the report is written.
            result.elapsed = time.monotonic() - started

            if opts.dump_json:
                Path(opts.dump_json).expanduser().parent.mkdir(parents=True, exist_ok=True)
                Path(opts.dump_json).expanduser().write_text(
                    json.dumps(result.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8"
                )
                self._log(f"wrote {opts.dump_json}")

            if opts.report:
                from .report import write_report

                path = write_report(result.to_dict(), opts.report)
                self._log(f"wrote {path}")

            if opts.export_cookies:
                await self._export_cookies(session, opts.export_cookies)

        # Learn/refresh this host's HTTP grammar from the run's traffic
        # so the next title here can skip the browser entirely.
        try:
            from . import grammar as _gram

            _best_playable = result.best is not None and result.best.kind in (
                MediaKind.M3U8, MediaKind.MPD, MediaKind.MP4, MediaKind.WEBM
            )
            # Learn even when the player wall beat the stream harvest:
            # a run that settled on the correct title page still proved
            # the site's search + watch URLs, and apilearn only persists
            # them after a plain-HTTPS replay proves the search strong.
            _page_title_ok = bool(result.page_url) and _title_ok_for_query(
                opts.query or "",
                (result.chosen.title if result.chosen else "") or _slug_title(result.page_url or ""),
            )
            if _best_playable or (_page_title_ok and result.candidates):
                _gram.learn(result, recorder, opts.query or "")
            if _best_playable or _page_title_ok:
                # Also auto-discover a replayable API adapter for this
                # host (search + stream-step calls) in the background;
                # validated by replay before anything is persisted.
                try:
                    import threading as _threading

                    from . import apilearn as _apilearn

                    _snap = _apilearn.prepare(result, recorder, opts.query or "")
                    if _snap is not None and _snap["host"] not in _apilearn._LEARNING:
                        _apilearn._LEARNING.add(_snap["host"])

                        def _learn_bg(_snap=_snap):
                            try:
                                asyncio.run(_apilearn.learn_async(_snap))
                            except Exception:
                                pass
                            finally:
                                _apilearn._LEARNING.discard(_snap["host"])

                        _threading.Thread(target=_learn_bg, daemon=True).start()
                    # VM-sourced win (dacify class): also learn from a
                    # dedicated VM run's API traffic, in the background.
                    _best_src = (result.best.source or "") if result.best else ""
                    _best_via = (((result.best.meta or {}).get("via") or "") if result.best else "")
                    if _best_playable and result.page_url and ("vm" in _best_src or "vm" in _best_via):
                        try:
                            from . import vmengine as _vmeng

                            _vm_page = result.page_url
                            _vm_chosen_title = result.chosen.title if result.chosen else ""
                            _vm_cands = [c.url for c in (result.candidates or []) if getattr(c, "url", "")]
                            _vm_embeds = [c.url for c in (result.candidates or [])
                                          if getattr(c, "kind", None) is not None and getattr(c.kind, "value", "") in ("iframe", "embed")]

                            def _vm_learn_bg(_u=_vm_page, _t=_vm_chosen_title, _c=_vm_cands, _e=_vm_embeds):
                                try:
                                    asyncio.run(_vmeng.vm_learn(_u, opts.query or "", _t, _c, _e, host_override=url_domain(opts.site or "")))
                                except Exception:
                                    pass

                            _threading.Thread(target=_vm_learn_bg, daemon=True).start()
                        except Exception:
                            pass
                except Exception:
                    pass
        except Exception:
            pass

        # Cache browser-fetched subtitle bodies locally: several CDNs
        # bind subtitle URLs to the generating browser session (403 for
        # every replayed header set), but the recorder already captured
        # the files during this run.  Rewrite those entries to the
        # local subcache so playback never re-fetches the CDN.
        try:
            from . import subcache

            body_by_url: dict[str, str] = {}
            for rec in recorder.responses:
                if rec.kind is MediaKind.SUBTITLE and rec.body:
                    body_by_url[rec.url] = subcache.store(
                        rec.url, rec.body, rec.content_type or "text/vtt"
                    )
            if body_by_url:
                def _rewrite_subs(entries: Any) -> None:
                    for entry in entries or []:
                        u = entry.get("url") or ""
                        if u in body_by_url:
                            entry["src_url"] = u
                            entry["url"] = body_by_url[u]

                _rewrite_subs(result.subtitles)
                for cand in result.candidates:
                    _rewrite_subs((cand.meta or {}).get("subtitles"))
                if result.best is not None:
                    _rewrite_subs((result.best.meta or {}).get("subtitles"))
                for ep in result.episodes:
                    _rewrite_subs(ep.get("subtitles"))
                    _rewrite_subs((ep.get("meta") or {}).get("subtitles"))
                self._log(f"cached {len(body_by_url)} subtitle file(s) locally")
        except Exception:
            pass

        result.elapsed = time.monotonic() - started
        return result

    def _filter_format(self, candidates: list[MediaCandidate]) -> list[MediaCandidate]:
        """Honour --format: keep only the requested kind of media."""
        wanted = (self.options.media_format or "any").lower()
        if wanted in ("", "any"):
            return candidates
        mapping = {
            "mp4": (MediaKind.MP4, MediaKind.WEBM),
            "m3u8": (MediaKind.M3U8,),
            "mpd": (MediaKind.MPD,),
            "embed": (MediaKind.EMBED, MediaKind.IFRAME),
        }
        kinds = mapping.get(wanted)
        if not kinds:
            return candidates
        kept = [c for c in candidates if c.kind in kinds]
        return kept or candidates

    async def _verify_candidates(
        self,
        resolver: Resolver,
        candidates: list[MediaCandidate],
        *,
        limit: int = 12,
        notes: list[str] | None = None,
    ) -> list[MediaCandidate]:
        """Drop dead links before ranking, keeping provenance on the live ones.

        Manifests were already fetched during expansion, but direct files are
        only *sighted*.  A signed MP4 that now returns 403 must not be chosen
        over an m3u8 that is still reachable.
        """
        if not candidates:
            return candidates
        # The checks run concurrently, so a larger batch costs the same
        # wall-clock time - and it catches the case where the first few
        # candidates are dead but a later one is alive.
        ordered = sorted(candidates, key=lambda c: -c.confidence)[:limit]
        to_check = [
            c for c in ordered
            if c.url.startswith(("http://", "https://"))
            and (
                c.kind in (MediaKind.MP4, MediaKind.WEBM, MediaKind.M3U8, MediaKind.MPD)
                # Extensionless endpoint from a player config/API: the
                # verifier sniffs the body and promotes real manifests.
                or (c.kind is MediaKind.UNKNOWN and c.confidence >= 0.75)
            )
            # A candidate that already answered is known to be alive.
            and not c.meta.get("verified")
        ]
        if not to_check:
            return candidates

        async def check(candidate: MediaCandidate) -> MediaCandidate | None:
            try:
                if not await resolver.verify(candidate):
                    return None
                if candidate.meta.get("unplayable"):
                    return None
                candidate.meta["verified"] = True
                candidate.meta["verified_at"] = time.time()
                return candidate
            except Exception:
                return None

        checked = await asyncio.gather(*(check(c) for c in to_check))
        live_urls = {c.url for c in checked if c is not None}
        dead = {c.url for c in to_check if c.url not in live_urls}
        self._log(
            f"verified {len(live_urls)}/{len(to_check)} streams "
            f"({len(dead)} expired or unreachable)"
        )
        if not live_urls:
            # Nothing was reachable.  Say so loudly: a URL that is merely
            # *known* to exist is not a playable stream, and reporting it as
            # one is how the player ends up showing a network error.
            # (A candidate verified earlier still counts as playable.)
            if not any(c.meta.get("verified") for c in candidates):
                self._log("no candidate verified - every known URL is expired")
                if notes is not None:
                    notes.append(
                        "no candidate could be verified: every discovered URL "
                        "answered 403/404 (tokens expired or a header is missing)"
                    )
            return candidates
        # Keep unverified candidates (iframes, embeds, other hosts) for
        # completeness, but the ranked "best" comes from what is reachable.
        return [c for c in candidates if c.url not in dead]

    async def _load_cookies(self, session: BrowserSession, path: str) -> None:
        """Load cookies exported from a previous (possibly headful) session."""
        try:
            data = json.loads(Path(path).expanduser().read_text(encoding="utf-8"))
        except Exception as exc:
            self._log(f"could not read cookies: {exc}")
            return
        cookies = data.get("cookies") if isinstance(data, dict) else data
        if not isinstance(cookies, list):
            return
        prepared = []
        for cookie in cookies:
            if not isinstance(cookie, dict) or "name" not in cookie:
                continue
            item = {
                "name": cookie["name"],
                "value": cookie.get("value", ""),
                "domain": cookie.get("domain", ""),
                "path": cookie.get("path", "/"),
            }
            if cookie.get("expires", -1) not in (None, -1):
                item["expires"] = cookie["expires"]
            if cookie.get("httpOnly"):
                item["httpOnly"] = True
            if cookie.get("secure"):
                item["secure"] = True
            prepared.append(item)
        if not prepared:
            return
        try:
            await session.context.add_cookies(prepared)
            self._log(f"loaded {len(prepared)} cookies")
        except Exception as exc:
            self._log(f"could not load cookies: {exc}")

    async def _export_cookies(self, session: BrowserSession, path: str) -> None:
        try:
            cookies = await session.context.cookies()
            target = Path(path).expanduser()
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(
                json.dumps({"cookies": cookies}, indent=2), encoding="utf-8"
            )
            self._log(f"wrote {len(cookies)} cookies to {target}")
        except Exception as exc:
            self._log(f"could not export cookies: {exc}")

    def _remember_episode_links(
        self,
        result: RunResult,
        attempt_candidates: list[MediaCandidate],
        chosen: SearchResult,
    ) -> None:
        """Keep the player links that belong to the title we settled on.

        The candidate list holds every player link that was seen, including
        the ones of the *other* titles listed next to the chosen one.  Only
        the links that share the title's identifier are episodes of it.
        """
        links: list[dict[str, str]] = []
        seen: set[str] = set()
        for candidate in attempt_candidates:
            sources = candidate.sources or [candidate.source]
            if "player-link" not in sources:
                continue
            url = candidate.url
            if not url or url in seen:
                continue
            if not _belongs_to_title(url, chosen.url):
                continue
            seen.add(url)
            links.append({"url": url, "text": candidate.meta.get("text", "") or ""})
        result.episode_links = links

    async def _collect_episodes(
        self,
        session: BrowserSession,
        extractor: Extractor,
        resolver: Resolver,
        result: RunResult,
        best: MediaCandidate | None,
    ) -> list[dict[str, Any]]:
        """Enumerate every episode stream belonging to the selected title.

        Episodes are the player links that share the title's identifier, so
        this works without knowing anything about the site's URL scheme.
        The pages are opened concurrently - a 24 episode series used to cost
        24 sequential page loads.
        """
        links = [
            c
            for c in result.candidates
            if "player-link" in (c.sources or []) or c.source == "player-link"
        ]
        # The links that were found on the chosen title's own page are the
        # trustworthy ones: the generic list also holds the episode links
        # of every *other* title that was listed next to it.
        if result.episode_links:
            wanted = {item["url"] for item in result.episode_links}
            links = [c for c in links if c.url in wanted]
        elif result.chosen is None and result.page_url:
            # No title was settled on: the generic candidate list also
            # holds other titles' player links (homepage rails).  Only
            # links belonging to the settled page may be enumerated;
            # with none, there is nothing trustworthy to walk.
            links = [c for c in links if _belongs_to_title(c.url, result.page_url)]
        if not links:
            return []
        # Episode links arrive in DOM order, which on many sites is
        # newest-first (or paginated).  The UI addresses episodes by
        # number (eps[ep - 1], queue index), so sort by the episode
        # number parsed from the link text / URL before resolving.
        def _ep_number(link: MediaCandidate) -> int:
            text = str(link.meta.get("text", "") or "")
            match = re.search(r"(?i)(?:episode|ep|e)\D{0,3}(\d{1,4})", text)
            if match:
                return int(match.group(1))
            # Only trust a URL number when it sits in an episode-ish
            # segment; trailing digits of opaque ids/tokens (a player
            # token ending "...aab983") are not episode numbers.
            from urllib.parse import urlsplit

            match = re.search(
                r"(?i)(?:episode|ep|e)[-_]?(\d{1,4})(?:$|[-_/])",
                urlsplit(link.url or "").path,
            )
            return int(match.group(1)) if match else 1 << 30

        # Bare-number links ("1", "2", …) are episode rails on some
        # sites and pagination on others.  A run of at least eight is
        # an episode list; a handful is a pager — drop those so the
        # resolver does not spend its budget on page 2 of the catalogue.
        def _is_bare_number_link(c: MediaCandidate) -> bool:
            text = str(c.meta.get("text", "") or "").strip()
            if not re.fullmatch(r"\d{1,4}", text):
                return False
            return not re.search(
                r"(?i)(episode|/ep[-_]|ep=|e=\d)", c.url or ""
            )

        bare_ids = {id(c) for c in links if _is_bare_number_link(c)}
        if bare_ids and len(bare_ids) < 8:
            links = [c for c in links if id(c) not in bare_ids]
            if not links:
                return []

        links.sort(key=_ep_number)

        async def _walk_episodes() -> list[dict[str, Any]]:
            """Fallback enumeration for SPA players with no episode URLs:
            open the watch page and walk its own Next button, resolving
            the stream at each stop.  Slower than links, but it is the
            only enumeration those sites expose."""
            remaining = self._remaining()
            cap = max(1, min(24, int(remaining / 12)))
            page = await session.new_page(referer=result.page_url)
            walked: list[dict[str, Any]] = []

            async def _entry_for(ep: int, found: list[MediaCandidate]) -> dict[str, Any] | None:
                expanded = await resolver.expand_all(
                    found, max_height=self.options.max_height, limit=8
                )
                ep_best = await resolver.best(expanded)
                if not ep_best or not ep_best.url:
                    return None
                return {
                    "page": page.url,
                    "label": f"Episode {ep}",
                    "epNum": ep,
                    "url": ep_best.url,
                    "kind": ep_best.kind.value,
                    "quality": ep_best.quality,
                    "height": ep_best.height,
                    "width": ep_best.width,
                    "meta": ep_best.meta,
                    "ctx": ep_best.ctx.to_dict(),
                }

            async def _click_next() -> bool:
                # JS dispatch first: player overlays intercept physical
                # clicks (hit-target checks time out), while el.click()
                # reaches the SPA's own handler directly.
                try:
                    clicked = await page.evaluate(
                        """() => {
                          const els = [...document.querySelectorAll('button, a, [role="button"]')];
                          const el = els.find(e =>
                            /^\\s*(next|next episode)\\s*$/i.test(e.textContent || '') &&
                            !e.disabled &&
                            !String(e.className || '').includes('disabled'));
                          if (!el) return false;
                          el.scrollIntoView({block: 'center'});
                          el.click();
                          return true;
                        }"""
                    )
                    if clicked:
                        return True
                except Exception:
                    pass
                candidates = [
                    page.locator("button, a, [role='button']").filter(
                        has_text=re.compile(r"^\s*(next|next episode)\s*$", re.I)
                    ),
                    page.locator("[aria-label*='next' i]"),
                ]
                for loc in candidates:
                    try:
                        if await loc.count() == 0:
                            continue
                        first = loc.first
                        if await first.is_disabled():
                            return False
                        await first.click(timeout=5000)
                        return True
                    except Exception:
                        continue
                return False

            try:
                await session.goto_raw(
                    page, result.page_url, timeout_ms=15_000, retries=0
                )
                await session.engage_frames(page)
                await session.press_play(page)
                failures = 0
                for ep in range(1, cap + 1):
                    if self._out_of_time():
                        break
                    mark = extractor.recorder.network_mark()
                    await extractor.wait_for_media(
                        page,
                        timeout=15.0,
                        mark=mark,
                        page_key=extractor.recorder.page_key(page),
                    )
                    found = await extractor.extract(page, interact=False, since=mark)
                    # Episode 1 already has a resolved, verified stream
                    # from the search phase — prefer it over re-extracting.
                    entry = None
                    if ep == 1 and best is not None:
                        entry = await _entry_for(ep, [best])
                    if entry is None:
                        entry = await _entry_for(ep, found.candidates)
                    if entry is not None:
                        # Per-episode external tracks (page-level .vtt
                        # files are not in the manifest meta).  Only
                        # collect when the manifest gave us none.
                        if not (entry.get("meta") or {}).get("subtitles"):
                            try:
                                ep_subs = await extractor.collect_subtitles(page, since=mark)
                                if ep_subs:
                                    entry["subtitles"] = ep_subs
                            except Exception:
                                pass
                        walked.append(entry)
                        failures = 0
                    else:
                        failures += 1
                        if failures >= 3:
                            break
                    if ep >= cap:
                        break
                    clicked = await _click_next()
                    self._log(f"    walk: next after episode {ep} -> {clicked}")
                    if not clicked:
                        break
                    try:
                        await page.wait_for_load_state("domcontentloaded", timeout=8000)
                    except Exception:
                        pass
                    await asyncio.sleep(1.0)
                    await session.engage_frames(page)
                    await session.press_play(page)
            except Exception as exc:
                self._log(f"    episode walk failed: {exc}")
            finally:
                await session.close_page(page)
            return walked

        if len(links) < 2:
            walked = await _walk_episodes()
            if walked:
                return walked

        self._log(f"enumerating {len(links)} episode links")
        episodes: list[dict[str, Any]] = []

        # Episode pages are heavy single-page apps.  Opening several at
        # once makes every player boot more slowly, so that two pages
        # together take longer than the same two one after the other.
        # One at a time is both faster overall and reliable: an episode
        # then sees its own manifest instead of a neighbour's.
        remaining = self._remaining()
        workers = 1
        limit = max(1, min(24, int(remaining / 12)))
        limit = min(limit, len(links))
        semaphore = asyncio.Semaphore(workers)

        # A page layout that yields no stream for one episode will not
        # yield one for the next twenty.  Stop after a short streak of
        # failures instead of grinding through a long series.
        consecutive_failures = 0
        max_failures = 3

        def label(url: str) -> str:
            from urllib.parse import urlsplit

            parts = [p for p in urlsplit(url).path.split("/") if p]
            return parts[-1][-42:] if parts else url[-42:]

        # One episode has already revealed the site's real player page.
        # If its URL carries an episode number in the path, the same
        # player can be reused for every other episode by substituting
        # that number - without loading the heavy catalogue page again.
        player_template = ""
        site_host = url_domain(result.page_url)
        for candidate in sorted(
            result.candidates, key=lambda c: -_follow_priority(c)
        ):
            sources = candidate.sources or [candidate.source]
            if candidate.kind not in (MediaKind.IFRAME, MediaKind.EMBED):
                continue
            if "player-link" in sources:
                # That is the catalogue's own episode page - the heavy
                # thing we are trying to skip.
                continue
            if not candidate.url.startswith(("http://", "https://")):
                continue
            if site_host and url_domain(candidate.url) == site_host:
                continue
            if _last_path_number(candidate.url):
                player_template = candidate.url
                break
        if player_template:
            result.player_template = player_template
            self._log(f"player template: {player_template[:90]}")

        def _has_live(candidates: list[MediaCandidate]) -> bool:
            """Did the player really fetch a *playable* stream URL?

            A ``blob:`` URL is not one: it is the MediaSource object a
            player creates while it assembles a stream, and nobody can
            play it.  The manifest behind it is still out there, so the
            search has to go on.
            """
            from .extract import LIVE_SOURCES_WIDE

            live = set(LIVE_SOURCES_WIDE)
            for candidate in candidates:
                sources = candidate.sources or [candidate.source]
                if not any(s in live for s in sources):
                    continue
                if not candidate.url.startswith(("http://", "https://")):
                    continue
                if candidate.kind in (
                    MediaKind.M3U8,
                    MediaKind.MPD,
                    MediaKind.MP4,
                    MediaKind.WEBM,
                ):
                    return True
            return False

        async def resolve_page(page: Any, mark: Any) -> list[MediaCandidate]:
            """Start the player on a page and return what it produced."""
            started = time.monotonic()
            await session.engage_frames(page)
            await session.press_play(page)
            self._log(
                f"    gestures: {time.monotonic() - started:.1f}s"
            )
            started = time.monotonic()
            # A player on an episode page fetches its configuration first
            # and its manifest later.  When two pages are open at once that
            # can take close to twenty seconds; the wait ends the moment a
            # playable stream is fetched, so a generous ceiling costs
            # nothing on a fast site.
            await extractor.wait_for_media(
                page,
                timeout=25.0,
                mark=mark,
                page_key=extractor.recorder.page_key(page),
            )
            self._log(
                f"    media wait: {time.monotonic() - started:.1f}s"
            )
            started = time.monotonic()
            nested = await extractor.extract(page, interact=False, since=mark)
            self._log(
                f"    extract: {time.monotonic() - started:.1f}s "
                f"({len(nested.candidates)} candidates)"
            )
            # The player often lives one hop away: an iframe that hosts the
            # real player.  Follow it when the page itself produced no live
            # media, or the episode would resolve to a placeholder.
            if not _has_live(nested.candidates):
                embeds = [
                    c
                    for c in nested.candidates
                    if c.kind in (MediaKind.IFRAME, MediaKind.EMBED)
                ][:2]
                for entry in embeds:
                    started = time.monotonic()
                    sub = await session.new_page(referer=page.url)
                    try:
                        await session.goto_raw(
                            sub, entry.url, timeout_ms=10_000, retries=0
                        )
                        await session.engage_frames(sub)
                        await session.press_play(sub)
                        await extractor.wait_for_media(
                            sub,
                            timeout=12.0,
                            mark=mark,
                            page_key=extractor.recorder.page_key(sub),
                        )
                        deeper = await extractor.extract(
                            sub, interact=False, since=mark
                        )
                        nested.candidates = merge_candidates(
                            nested.candidates, deeper.candidates
                        )
                        if _has_live(nested.candidates):
                            break
                    except Exception:
                        pass
                    finally:
                        await session.close_page(sub)
                    self._log(
                        f"    embed: {time.monotonic() - started:.1f}s"
                    )
            return nested.candidates

        async def one(link: MediaCandidate) -> dict[str, Any]:
            nonlocal consecutive_failures
            async with semaphore:
                if consecutive_failures >= max_failures:
                    return {"page": link.url, "error": "skipped after repeated failures"}
                if self._out_of_time():
                    # The run's budget is spent: starting another
                    # navigation would only delay the answer.
                    return {"page": link.url, "error": "out of time"}
                # Every episode page is open at the same time, so the
                # network reading has to be scoped: without the mark, all
                # of them would see each other's traffic and resolve to
                # the same episode.
                mark = extractor.recorder.network_mark()
                page = await session.new_page(referer=result.page_url)
                started = time.monotonic()
                try:
                    found: list[MediaCandidate] = []
                    current = _last_path_number(link.url)
                    template_number = _last_path_number(player_template)
                    # The episode the engine just watched already has its
                    # stream: do not load its page a second time.
                    if (
                        best is not None
                        and best.url.startswith(("http://", "https://"))
                        and best.kind in (
                            MediaKind.M3U8, MediaKind.MPD, MediaKind.MP4, MediaKind.WEBM
                        )
                        and current
                        and current == template_number
                    ):
                        found = [best]
                        self._log("    already resolved on the watch page")
                    derived = (
                        _derive_player_url(player_template, link.url)
                        if player_template else ""
                    )
                    if derived and not found:
                        # The light player page boots in a fraction of the
                        # time the catalogue app takes.  Try it first.
                        try:
                            await session.goto_raw(
                                page, derived, timeout_ms=12_000, retries=0
                            )
                            await session.engage_frames(page)
                            await session.press_play(page)
                            hit = await extractor.wait_for_media(
                                page,
                                timeout=15.0,
                                mark=mark,
                                page_key=extractor.recorder.page_key(page),
                            )
                            if hit:
                                nested = await extractor.extract(
                                    page, interact=False, since=mark
                                )
                                if _has_live(nested.candidates):
                                    found = nested.candidates
                        except Exception:
                            found = []
                        if found:
                            self._log(f"    light player: {time.monotonic() - started:.1f}s")
                    if not found:
                        # Either there is no reusable player page or it did
                        # not answer: open the episode page as usual.
                        if derived:
                            mark = extractor.recorder.network_mark()
                        await session.goto_raw(
                            page,
                            link.url,
                            timeout_ms=int(
                                max(6000, min(12_000, self._remaining() * 1000))
                            ),
                            retries=0,
                        )
                        self._log(f"    nav: {time.monotonic() - started:.1f}s")
                        found = await asyncio.wait_for(
                            resolve_page(page, mark), timeout=EPISODE_TIMEOUT
                        )
                    expanded = await resolver.expand_all(
                        found, max_height=self.options.max_height, limit=8
                    )
                    episode_best = await resolver.best(expanded)
                    self._log(
                        f"  episode {label(link.url)}: "
                        f"{episode_best.kind.value if episode_best else 'none'} "
                        f"in {time.monotonic() - started:.1f}s"
                    )
                    if episode_best and episode_best.url:
                        consecutive_failures = 0
                    else:
                        consecutive_failures += 1
                    parsed_ep = _ep_number(link)
                    entry_subs = []
                    if episode_best is not None and not (episode_best.meta or {}).get("subtitles"):
                        try:
                            entry_subs = await extractor.collect_subtitles(page, since=mark)
                        except Exception:
                            entry_subs = []
                    return {
                        "page": link.url,
                        "label": link.meta.get("text", ""),
                        "epNum": parsed_ep if parsed_ep < (1 << 30) else None,
                        "url": episode_best.url if episode_best else None,
                        "kind": episode_best.kind.value if episode_best else None,
                        "quality": episode_best.quality if episode_best else None,
                        "height": episode_best.height if episode_best else None,
                        "width": episode_best.width if episode_best else None,
                        # Variant metadata (parent master, audio
                        # renditions, manifest subtitles): without it the
                        # player loads a silent variant directly and
                        # loses this episode's subtitle tracks.
                        "meta": episode_best.meta if episode_best else {},
                        "subtitles": entry_subs,
                        # The player must replay the same Referer/Origin/cookies
                        # the browser used, or the CDN answers 403.
                        "ctx": episode_best.ctx.to_dict() if episode_best else None,
                    }
                except Exception as exc:
                    consecutive_failures += 1
                    self._log(
                        f"  episode {label(link.url)}: "
                        f"failed after {time.monotonic() - started:.1f}s"
                    )
                    return {"page": link.url, "error": str(exc)}
                finally:
                    await session.close_page(page)

        outcomes = await asyncio.gather(
            *(one(link) for link in links[:limit]), return_exceptions=True
        )
        for link, outcome in zip(links[:limit], outcomes):
            if isinstance(outcome, BaseException):
                episodes.append({"page": link.url, "error": str(outcome)})
            else:
                episodes.append(outcome)
        return episodes

    # ------------------------------------------------------------------ #

    async def _engage_deep(
        self,
        session: BrowserSession,
        extractor: Extractor,
        result: RunResult,
        page: Page,
        dead_mark: int | None = None,
    ) -> Page:
        """Run the interaction ladder and keep whatever it reveals.

        Players hide behind a surprising number of layers, and each layer
        needs a different generic gesture:

        1. an obvious "Watch now" / "Play" trigger in the document
        2. play-like triggers inside the *frames* (the button usually lives
           next to the player, not above it)
        3. the page's own "Watch now" entry point
        4. an item in a server/source/quality list
        5. ordinary links that point at a player page ("Episode 1")
        6. asking the media elements themselves to start playing

        Each rung is only climbed when the previous one produced no live
        media, so the common case stays fast.

        Two rules keep the ladder from burning time:

        * Rungs 1 and 2 are both "press play" gestures, so they are pressed
          together and then waited on once - two one-second waits in a row
          are two seconds of dead time on every page.
        * A player that fetched a "playlist" which turned out not to be one
          is serving an encrypted manifest.  No wait can fix that, so the
          ladder stops there instead of running out the clock.
        """
        target = page
        # Only media seen *after* this point counts: an earlier page may
        # already have streamed something, and that must not end the wait.
        try:
            mark = extractor.recorder.media_mark()
            # The baseline for the dead-end counter is taken *before* the
            # page was opened, so a player that served an unreadable
            # playlist while loading is noticed too.
            dead_ends = (
                dead_mark
                if dead_mark is not None
                else extractor.recorder.dead_end_count()
            )
        except Exception:
            mark = None
            dead_ends = 0

        # A player page behind a bot wall (a "Just a moment…" challenge)
        # will sit there forever: every wait burns budget and every
        # harvest finds nothing.  Detect it once, give a self-solving
        # challenge a few seconds and one reload, then stop climbing.
        wall_state = {"retried": False, "dead": False}

        async def harvest() -> None:
            # One probe pass, not two: the ladder harvests after *every*
            # rung, and a second pass over a heavy page (every frame,
            # every inline script) costs seconds that are better spent
            # waiting for the player.  A player that mounts late is caught
            # by the next rung's harvest anyway.
            started = time.monotonic()
            if wall_state["dead"]:
                return
            try:
                wall = await _looks_blocked(target, None)
            except Exception:
                wall = ""
            if wall:
                if not wall_state["retried"]:
                    wall_state["retried"] = True
                    self._log(
                        f"  player page is a bot wall ({wall}) - "
                        "waiting, then reloading once"
                    )
                    await asyncio.sleep(5.0)
                    try:
                        await target.reload(
                            wait_until="domcontentloaded", timeout=15_000
                        )
                    except Exception:
                        pass
                    await session.wait_for_frames(
                        target, timeout_ms=2000, settle_ms=250
                    )
                    try:
                        wall = await _looks_blocked(target, None)
                    except Exception:
                        wall = ""
                if wall:
                    wall_state["dead"] = True
                    self._log("  still walled - stopping engagement here")
                    return
            extraction = await extractor.extract(target, interact=False)
            result.candidates = merge_candidates(result.candidates, extraction.candidates)
            result.extraction = extraction
            result.page_url = target.url
            self._log(
                f"  harvest: {time.monotonic() - started:.1f}s "
                f"({len(extraction.candidates)} candidates)"
            )

        def dead_end() -> bool:
            """Has the player shown that its stream is out of reach?"""
            if wall_state["dead"]:
                return True
            try:
                return extractor.recorder.dead_end_since(dead_ends)
            except Exception:
                return False

        async def wait(seconds: float) -> bool:
            """Wait for media, but never past the run's budget."""
            budget = min(seconds, self._remaining())
            if budget < 0.3:
                return False
            return await extractor.wait_for_media(
                target,
                timeout=budget,
                mark=mark,
                page_key=extractor.recorder.page_key(target),
            )

        # Audio line first: sites with a Sub/Dub (or EN/JP) toggle swap
        # the whole player/server set when it is clicked, so it has to
        # happen before any play gesture harvests the wrong line.
        if getattr(self.options, "audio_lang", ""):
            try:
                clicked = await session.click_audio_toggle(target, self.options.audio_lang)
                self._log(f"audio toggle ({self.options.audio_lang}) -> {clicked}")
                if clicked:
                    await asyncio.sleep(1.2)
                    await harvest()
            except Exception as exc:
                self._log(f"audio toggle failed: {exc}")

        # --- rungs 1 + 2: the play gestures ------------------------- #
        # The trigger in the document and the trigger inside the player
        # frame are the same gesture seen from two sides; pressing both and
        # waiting once is much faster than waiting after each.
        clicked, new_target = await session.engage_player(page)
        if clicked:
            target = new_target
            self._log("pressed a watch/play trigger")
        started = time.monotonic()
        hits = await session.engage_frames(target)
        if hits:
            self._log(f"pressed {hits} in-frame player triggers")
        self._log(f"  in-frame triggers: {time.monotonic() - started:.1f}s")
        if clicked or hits:
            await session.wait_for_frames(target, timeout_ms=1500, settle_ms=250)
            await wait(2.0)
            await harvest()
            if self._has_strong_media(result.candidates):
                return target
        if dead_end():
            self._log("the player served an unreadable playlist - stopping")
            return target

        # --- rung 3: the page's own "Watch now" entry point ---------- #
        if await session.click_primary_watch(target):
            self._log("followed the page's watch entry point")
            await asyncio.sleep(0.25)
            await session.wait_for_frames(target, timeout_ms=1500, settle_ms=250)
            await wait(2.5)
            await harvest()
            if self._has_strong_media(result.candidates):
                return target
        if dead_end():
            self._log("the player served an unreadable playlist - stopping")
            return target

        # --- rung 4: pick a server / source -------------------------- #
        started = time.monotonic()
        hits = await session.click_source_items(target)
        self._log(f"  source items: {time.monotonic() - started:.1f}s")
        if hits:
            self._log(f"picked {hits} source items")
            await wait(1.5)
            await harvest()
            if self._has_strong_media(result.candidates):
                return target
        if dead_end():
            self._log("the player served an unreadable playlist - stopping")
            return target

        # --- patient wait ------------------------------------------- #
        # A player can mount five seconds after navigation and fetch its
        # manifest five seconds later.  This is the wait that actually
        # catches it - it ends the moment a media response shows up.
        #
        # It is skipped when the page shows no sign of a player at all:
        # nothing will arrive, and waiting would be pure dead time.
        if await session.has_player_trace(target):
            self._log("waiting for the player to fetch its media")
            await wait(session.media_timeout_ms / 1000)
            await harvest()
            if self._has_strong_media(result.candidates):
                return target
        if dead_end():
            self._log("the player served an unreadable playlist - stopping")
            return target

        # --- rung 5: links that point at a player page --------------- #
        # Reached only when nothing above produced strong media.  This
        # used to be gated on "no player on the page", but advertising
        # iframes made that test true on ordinary detail pages - exactly
        # the pages whose "Watch Now" / episode link is the way in - so
        # the rung never ran there.  With no strong media yet, following
        # the best watch/episode link can only help: the ladder returns
        # as soon as any rung produces a live stream.
        if True:
            hits = await session.click_watch_links(target)
            if hits:
                self._log(f"followed {hits} player links")
                await asyncio.sleep(0.25)
                await session.wait_for_frames(target, timeout_ms=1500, settle_ms=250)
                await wait(3.0)
                await harvest()
                if self._has_strong_media(result.candidates):
                    return target

        # --- rung 6: make the media elements play -------------------- #
        await session.press_play(target)
        await wait(2.5)
        await harvest()
        if self._has_strong_media(result.candidates):
            return target

        # --- rung 7: one long wait for slow-booting players ---------- #
        # The ladder's short waits catch eager players.  A player that
        # mounts late (slow CDN token/config fetch) gets exactly one
        # long wait here, and only when the page shows a player trace
        # and something plausible was already harvested.
        if not dead_end():
            try:
                _trace = await session.has_player_trace(target)
            except Exception:
                _trace = False
            _plausible = [
                c for c in result.candidates
                if c.kind in (MediaKind.M3U8, MediaKind.MPD, MediaKind.MP4, MediaKind.WEBM, MediaKind.IFRAME, MediaKind.EMBED)
            ]
            if _trace and _plausible:
                self._log("slow player suspected - one long wait")
                await wait(10.0)
                await harvest()
        return target

    async def _search_and_open(
        self,
        session: BrowserSession,
        recorder: NetworkRecorder,
        extractor: Extractor,
        page: Page,
        result: RunResult,
        resolver: Resolver | None = None,
    ) -> None:
        if session is None or page is None or isinstance(session, _NullSession):
            return None
        opts = self.options
        query = opts.query or ""
        site = opts.site or ""

        if not site:
            raise ValueError("either --site or --url is required")

        self._log(f"opening {site}")
        # ``site`` may be a bare host ("dacify.net") from the API;
        # browsers need a scheme or navigation fails outright.
        landing_url = site if "://" in site else f"https://{site}"
        landed = True
        blocked = ""
        try:
            landing_response = await self._timed(
                result,
                "landing",
                session.goto,
                page,
                landing_url,
                # The landing page is the one page the user cares about, so
                # it gets a decent timeout - but not an unlimited one.
                timeout_ms=int(max(10_000, min(25_000, self._remaining() * 1000))),
                retries=1,
            )
            self._log("landing page settled")
            blocked = await _looks_blocked(page, landing_response)
            if blocked:
                self._log(f"  the site is blocking us ({blocked})")
                result.notes.append(
                    f"the site refused the request ({blocked}); "
                    "it may require a login or block this network"
                )
                # A wall on one host form is often not a wall on the
                # other: try the www/bare twin (and plain http) before
                # giving up on the site's own pages.
                _host = url_domain(landing_url)
                _variants: list[str] = []
                if _host:
                    if _host.startswith("www."):
                        _variants.append(f"https://{_host[4:]}/")
                    else:
                        _variants.append(f"https://www.{_host}/")
                    _variants.append(f"http://{_host}/")
                for _v in _variants:
                    if _v == landing_url:
                        continue
                    try:
                        _resp = await session.goto(page, _v, timeout_ms=10_000, retries=0)
                        if not await _looks_blocked(page, _resp):
                            self._log(f"  alternate host worked: {_v}")
                            landing_url = _v
                            blocked = ""
                            break
                    except Exception:
                        continue
                if blocked:
                    self._log("  alternate host forms are blocked too")
            if not blocked:
                await session.dismiss_overlays(page)
                self._log("overlays dismissed")
        except Exception as exc:
            # A landing page that does not load is not the end of the
            # search: the sitemap and the search engine can still find the
            # page.  The engine degrades instead of failing outright.
            landed = False
            self._log(f"  the landing page did not load: {exc}")
            result.notes.append(
                "the site's landing page did not load; "
                "the page was looked up another way"
            )

        driver = SearchDriver(page, base_url=landing_url, log=self._log)

        # --- perform the search ------------------------------------- #
        profile = opts.profile
        searched = False
        used_engine = False
        results: list[SearchResult] = []
        results_stale = True

        if landed and profile and profile.search_url:
            target = profile.search_url_for(query)
            self._log(f"profile search url: {target}")
            await session.goto(page, target)
            result.search_url = target
            searched = True
        elif landed:
            inputs: list[SearchInput] = []
            if profile and profile.search_input:
                pinned = await self._input_from_selector(page, profile.search_input)
                if pinned:
                    self._log(f"profile input: {profile.search_input}")
                    inputs = [pinned]
            if not inputs:
                inputs = await self._timed(
                    result, "find_search", driver.find_search_inputs_with_opener, query
                )
                self._log("search inputs probed")
            if inputs:
                result.search_input = inputs[0]
                self._log(f"{len(inputs)} candidate search boxes; trying them in order")
            else:
                self._log("no search box found on the landing page")

            # The search phase gets one shared budget.  A site with four
            # candidate search boxes must not be able to spend four times
            # the patience on a broken form.
            search_budget = 14.0 if opts.fast else 20.0
            search_deadline = time.monotonic() + search_budget
            for attempt, search_input in enumerate(inputs[:4]):
                self._log(
                    f"search box #{attempt + 1}: <{search_input.tag}> score={search_input.score:.0f} "
                    f"({', '.join(search_input.notes[:4])})"
                )
                remaining = search_deadline - time.monotonic()
                if attempt and remaining <= 1.0:
                    self._log("  out of search time - not trying more boxes")
                    break
                typed = await self._timed(
                    result,
                    "submit",
                    driver.submit_query,
                    query,
                    input_info=search_input,
                    budget=max(3.0, remaining),
                )
                if not typed:
                    self._log("  typing failed")
                    continue
                self._log("  query submitted")
                await session.settle(page, quiet_ms=400)
                self._log("  results page settled")
                results = await self._timed(
                    result, "collect", driver.collect_results, query
                )
                self._log(f"  collected {len(results)} results")
                results_stale = False
                if self._is_relevant_results(page, results, site):
                    searched = True
                    break
                self._log("  this search box did not lead to a relevant results page")
                try:
                    await page.go_back(wait_until="domcontentloaded", timeout=25_000)
                    await session.settle(page, quiet_ms=400)
                except Exception:
                    break

            if not searched:
                # No usable search box: ask a search engine for the site's
                # own pages using the "site:" operator.  The *final* domain
                # is used, because a site may redirect to a different one.
                engine_results = await self._engine_candidates(
                    session, driver, page, site, query, result
                )
                if engine_results:
                    searched = True
                    used_engine = True
                    results = _merge_results(engine_results, results)
                    results_stale = False

            if not searched:
                guessed = await driver.guess_search_url(query)
                if guessed:
                    self._log(f"guessed search url: {guessed}")
                    await session.goto(page, guessed)
                    result.search_url = guessed
                    searched = True
        elif not landed:
            # The landing page never rendered, so there is no search box to
            # use.  The search engine still knows the site's own URLs.
            engine_results = await self._engine_candidates(
                session, driver, page, site, query, result
            )
            if engine_results:
                searched = True
                used_engine = True
                results = _merge_results(engine_results, results)
                results_stale = False

        if results_stale:
            # The results were collected before the last navigation, so the
            # page may still be rendering.  Give it one short settle - but
            # only then: a redundant full settle costs seconds.
            await session.settle(page)
        result.page_url = page.url

        # --- collect + rank results ---------------------------------- #
        if results_stale or not results:
            results = await driver.collect_results(query)
        def _has_plausible(items: list) -> bool:
            return any(
                r.score >= 2.0 or _title_ok_for_query(query, r.title or "") for r in items
            )

        if not results or not _has_plausible(results):
            # SPA search pages fetch and render results seconds after
            # the navigation settles (measured ~6s on real sites):
            # poll-recollect with fresh probes instead of trusting the
            # first post-navigation snapshot.
            _rc_seconds = 8.0
            try:
                if "search" in (page.url or "").lower():
                    _rc_seconds = 18.0
            except Exception:
                pass
            _rc_deadline = time.monotonic() + _rc_seconds
            _try = 0
            while time.monotonic() < _rc_deadline and not self._out_of_time():
                try:
                    await session.settle(page)
                    # Virtualized lists render rows as they scroll
                    # into view: scroll on every attempt, not just once.
                    await page.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
                    if _try == 2:
                        # Soft (SPA) navigation can leave a stale shell
                        # that never fetches: reloading in place keeps
                        # the router state that caused it, so load the
                        # search URL in a FRESH page (full document) and
                        # continue the hunt there.
                        try:
                            _cur = page.url or ""
                            if _cur and "search" in _cur.lower():
                                _old_page = page
                                _np = await session.new_page(referer=_cur)
                                await session.goto(_np, _cur, timeout_ms=15_000, retries=0)
                                await session.settle(_np)
                                page = _np
                                driver = SearchDriver(page, base_url=landing_url, log=self._log)
                                result.page_url = page.url
                                try:
                                    await session.close_page(_old_page)
                                except Exception:
                                    pass
                        except Exception:
                            pass
                    await asyncio.sleep(2.0)
                    results = await driver.collect_results(query, max_age=0)
                    _try += 1
                    if results and _has_plausible(results):
                        results_stale = False
                        break
                except Exception:
                    break
        if profile:
            results = [r for r in results if profile.allows(r.url, r.title)]
        result.results = results

        if results:
            self._log(f"{len(results)} candidate results; top:")
            for r in results[:5]:
                self._log(f"  {r.score:5.2f}  {r.title[:70]}  <- {r.url[:90]}")

        # Media may already be on the results page (grid previews).
        extraction = await extractor.extract(page)
        result.extraction = extraction
        result.candidates = list(extraction.candidates)
        # Remembered so it can be given back if the results turn out to be
        # for a *different* title: a preview video on a search page is not
        # an answer to "find me nisekoi".
        preview_urls = {c.url for c in extraction.candidates}

        # --- click the best result ----------------------------------- #
        ordered = [r for r in results if profile is None or profile.allows(r.url, r.title)]
        if not searched:
            # Without a working search box the "results" are the site's own
            # navigation links.  Only something that actually looks like the
            # title is worth clicking - otherwise the engine wanders into a
            # category page and reports whatever it finds there.
            strong = [r for r in ordered if r.score >= FALLBACK_RESULT_SCORE]
            if strong:
                ordered = strong
            elif ordered:
                self._log(
                    "no search box and no result resembles the title; "
                    "trying the best link anyway"
                )
        if not ordered and result.candidates:
            self._log("no result link to click, but media was already present")
        elif not ordered:
            self._log("the site returned no links to click")

        # When *nothing* the site's own search returned resembles the title,
        # clicking through those links is a waste of the whole budget: they
        # lead to other shows.  The sitemap and the search engine know the
        # site's real page URLs, so they go first - and the site's own
        # results are the fallback, not the first choice.
        plausible = [r for r in ordered if r.score >= MIN_CHOSEN_SCORE]
        hold_back = not plausible and bool(ordered)
        held_results = list(ordered)
        if hold_back:
            self._log(
                "the site's own search returned nothing that resembles the "
                "title - looking for the real page first"
            )
            ordered = []
            if result.candidates:
                self._log(
                    "media was already present on the results page - "
                    "keeping it while looking for the real page"
                )

        best_score = 0.0
        found = False

        async def attempt_results(
            candidates: list[SearchResult], *, deadline: float | None = None
        ) -> bool:
            """Open the given results until one of them yields a stream."""
            nonlocal best_score
            limit = deadline if deadline is not None else self._deadline
            max_attempts = 6
            # De-duplicate by the *page*, not by title.  The same show is
            # often listed several times - different uploads, mirrors or
            # servers with different URLs - and the first upload failing
            # says nothing about the second: they are different players.
            # The old title-based skip also wasted its attempt budget on
            # skipped entries, so a page of near-identical titles got one
            # real try.  Only the same page key is a true duplicate, and
            # skipped entries do not consume the attempt budget.
            tried_pages: set[str] = set()
            attempted = 0
            for candidate_result in candidates:
                if attempted >= max_attempts:
                    break
                if attempted and time.monotonic() >= limit:
                    self._log("out of time - keeping what was found")
                    break
                page_key = _page_key(candidate_result.url or "")
                if page_key and page_key in tried_pages:
                    continue
                # Never settle on an unrelated title: a search page that
                # lists popular titles instead of matches can otherwise
                # "succeed" with the wrong show entirely.
                if not _title_ok_for_query(query, candidate_result.title) and candidate_result.score < 2.0:
                    self._log(f"skipping unrelated result: {candidate_result.title[:60]}")
                    continue
                # Retries are for plausible titles only.  A genre/category
                # link that merely contains the query word cannot hold the
                # player, and costs a whole navigation to find out.
                if attempted and candidate_result.score < MIN_CHOSEN_SCORE:
                    continue
                # A bare year / single character is a filter chip, not a
                # title - unless the URL slug itself carries the query.
                t_norm = normalize(candidate_result.title or "")
                if attempted and (
                    re.fullmatch(r"(?:19|20)\d{2}", t_norm) or len(t_norm) <= 1
                ):
                    slug_norm = normalize(_slug_title(candidate_result.url or ""))
                    query_tokens = set(normalize(query).split())
                    if not (query_tokens & set(slug_norm.split())):
                        continue
                if page_key:
                    tried_pages.add(page_key)
                attempt = attempted
                attempted += 1
                if attempt == 0:
                    self._log(f"clicking: {candidate_result.title[:70]}")
                else:
                    self._log(f"retrying with next result: {candidate_result.title[:70]}")
                if candidate_result.score > best_score:
                    best_score = candidate_result.score
                # "chosen" is the result the engine *settled* on.  It is
                # only committed once an attempt actually produced media,
                # so a failed retry cannot overwrite a good answer with the
                # name of the last thing that was tried.
                pending_chosen = candidate_result
                # The baseline for the dead-end counter: a player that
                # served an unreadable playlist while this page loaded is
                # noticed by the interaction ladder.
                try:
                    dead_mark = recorder.dead_end_count()
                except Exception:
                    dead_mark = None
                # Everything from here on belongs to *this* attempt.  The
                # subtitle search uses the mark, so a track of a previous
                # attempt (a different title) cannot leak into the result.
                attempt_mark = recorder.network_mark()

                shortcut = []
                if attempt == 0:
                    shortcut = await self._timed(
                        result, "http-shortcut", self._http_shortcut,
                        candidate_result.url, page.url, resolver,
                    )
                if shortcut:
                    result.candidates = merge_candidates(result.candidates, shortcut)
                    result.chosen = candidate_result
                    result.page_url = candidate_result.url
                    return True

                target_page = await self._timed(
                    result,
                    "click",
                    driver.click_result,
                    candidate_result,
                    # The navigation gets only what is left of the budget.
                    timeout_ms=int(max(8000, min(20_000, self._remaining() * 1000))),
                )
                self._log("  result clicked")
                # A wall can also appear on the detail page: the front page
                # is served but the content is not.
                try:
                    wall = await _looks_blocked(target_page, None)
                except Exception:
                    wall = ""
                if wall:
                    # One walled upload must not end the search: another
                    # result (or a second-chance source) may be served.
                    # Abandon this attempt - the attempt cap bounds the
                    # cost if the whole host is walled.
                    self._log(f"  the page is a bot wall ({wall}) - next result")
                    result.notes.append(
                        f"the site refused the request ({wall}); "
                        "it may require a login or block this network"
                    )
                    if target_page is not page:
                        await session.close_page(target_page)
                        try:
                            await page.bring_to_front()
                        except Exception:
                            pass
                    else:
                        try:
                            await page.go_back(
                                wait_until="domcontentloaded", timeout=15_000
                            )
                            await session.settle(page, quiet_ms=300)
                        except Exception:
                            pass
                    continue
                await session.dismiss_overlays(target_page)
                await session.auto_scroll(target_page, rounds=2, pause_ms=130)
                await session.wait_for_frames(target_page, timeout_ms=3000, settle_ms=300)
                await session.settle(target_page, quiet_ms=400)
                self._log("  detail page settled")

                extraction = await self._timed(
                    result, "extract", extractor.extract, target_page
                )
                self._log(f"  extracted {len(extraction.candidates)} candidates")
                result.page_url = target_page.url
                result.extraction = extraction

                # Work on a *fresh* list for this attempt: the checks below
                # ("did this page produce live media?") must only see what this
                # attempt found.  The findings of earlier attempts are kept
                # separately, because a later attempt must never throw away a
                # stream an earlier one already discovered.
                accumulated = result.candidates
                result.candidates = list(extraction.candidates)
                try:
                    # A sighting in the markup is not proof the player can
                    # play it.  Run the gesture ladder unless a stream has
                    # already answered a live request.
                    if not self._has_verified(result.candidates):
                        player_page = await self._timed(
                            result, "engage", self._engage_deep,
                            session, extractor, result, target_page, dead_mark,
                        )
                        if player_page is not target_page:
                            await session.close_page(target_page)
                            target_page = player_page

                    # The media may live one hop away (an iframe player, or a
                    # "/watch/..." page linked from this one).
                    await self._timed(
                        result, "embeds", self._maybe_follow_embeds,
                        session, extractor, result, resolver,
                    )
                finally:
                    attempt_candidates = result.candidates
                    result.candidates = merge_candidates(
                        accumulated, attempt_candidates
                    )

                # The subtitle tracks the site offers.  They are collected
                # after the interaction ladder, because a site often only
                # loads them when its own subtitle control is used.
                try:
                    subs = await self._timed(
                        result, "subtitles",
                        extractor.collect_subtitles, target_page, since=attempt_mark,
                    )
                except Exception:
                    subs = []
                if subs:
                    self._log(f"  found {len(subs)} subtitle track(s)")
                    result.subtitles = _merge_subtitles(result.subtitles, subs)
                if not subs and not getattr(self, "_subtitle_menu_done", False) and not result.subtitles:
                    self._subtitle_menu_done = True
                    try:
                        await self._timed(
                            result, "subtitle-menu",
                            extractor.open_subtitle_menu, target_page,
                        )
                    except Exception:
                        pass
                    try:
                        subs2 = await self._timed(
                            result, "subtitles",
                            extractor.collect_subtitles, target_page, since=attempt_mark,
                        )
                    except Exception:
                        subs2 = []
                    if subs2:
                        result.subtitles = _merge_subtitles(result.subtitles, subs2)

                # A verified stream is playable - there is nothing better to
                # look for, so the crawl stops here.
                if self._has_verified(result.candidates):
                    result.chosen = pending_chosen
                    self._remember_episode_links(
                        result, attempt_candidates, pending_chosen
                    )
                    return True
                if self._has_strong_media(result.candidates):
                    # A sighting is not proof the URL still works.  Signed
                    # links expire in minutes, and a site often puts one
                    # dead stream on the right page while another result
                    # still plays.  Verify before settling, otherwise the
                    # crawl stops on the first dead candidate.
                    if resolver is None or await self._confirm_live_candidate(
                        resolver, result
                    ):
                        result.chosen = pending_chosen
                        self._remember_episode_links(
                            result, attempt_candidates, pending_chosen
                        )
                        return True
                    self._log("the page's streams are dead - trying the next result")
                # The site's player served a playlist it could not read.
                # That used to stop the crawl on the spot ("same player,
                # same result"), but uploads on one site routinely run on
                # different servers/players - an encrypted or token-dead
                # manifest on the first upload says nothing about the
                # second.  Log it and fall through to the next result;
                # the attempt cap bounds the cost.
                try:
                    # Only a dead end on *this* page says anything about this
                    # attempt.  A broken widget on the landing page must not
                    # stop the engine from trying the next search result.
                    if recorder.dead_end_since(
                        dead_mark or 0, extractor.recorder.page_key(target_page)
                    ):
                        urls = [
                            r.url[:100]
                            for r in recorder.dead_ends[dead_mark or 0:]
                            if extractor.recorder.page_key(target_page)
                            in (r.page_key, _response_page(r))
                        ]
                        self._log(f"  dead ends: {urls[:3]}")
                        self._log(
                            "this page's player serves unreadable playlists - "
                            "trying the next result"
                        )
                except Exception:
                    pass

                # The click did not lead anywhere useful: try the next result.
                if target_page is not page:
                    await session.close_page(target_page)
                    try:
                        await page.bring_to_front()
                    except Exception:
                        pass
            # Nothing worked.  Keep the best-scoring link as the answer so
            # the report names the most plausible page rather than the last
            # one that was tried.
            if result.chosen is None and candidates:
                plausible = [c for c in candidates
                             if _title_ok_for_query(query, c.title) or c.score >= 2.0]
                if plausible:
                    result.chosen = max(plausible, key=lambda r: r.score)
            return False

        found = await attempt_results(ordered)

        # Second chance.  Either the site's own search found nothing usable,
        # or what it found does not really resemble the title (a broken
        # search box, a listing page instead of an item page, a player that
        # needs a different route).
        #
        # Three different mechanisms are tried, in order of precision:
        #
        #   1. the site's sitemap - the URLs in it describe themselves, so
        #      the title can be found by matching the URL slug.  It costs
        #      one plain HTTP request.
        #   2. the site's WordPress API - a documented standard, so it can
        #      be asked about any site; it answers with the real titles
        #      and their real URLs.
        #   3. a search engine - it knows the site's real page URLs, and
        #      those often work where the site's own search does not.
        #
        # The sitemap and the WordPress API are tried even when the search
        # engine was already used (a site without a search box is *always*
        # driven through the engine), because they are completely
        # different sources of truth.
        weak_match = best_score < MIN_CHOSEN_SCORE
        if blocked and not found:
            # The site is not talking to us.  Its pages cannot be opened, so
            # no stream can be found - but the sitemap and the WordPress API
            # are plain HTTP and are often served without a challenge.  They
            # answer the only question that still matters: *does this site
            # carry the title at all?*
            self._log("the site is blocking us - checking its index only")
            sitemap_urls, wp_urls = await asyncio.gather(
                self._sitemap_candidates(site, query, result),
                self._wordpress_candidates(site, query, result),
                return_exceptions=True,
            )
            carries = bool(sitemap_urls or wp_urls)
            if carries:
                result.notes.append(
                    "the site carries this title, but it refused to serve "
                    "the page; a login or a different network may be needed"
                )
            else:
                result.notes.append(
                    "the site refused the request and its index does not "
                    "list this title either"
                )
        elif (not found or weak_match) and opts.follow_embeds:
            if weak_match and found:
                self._log(
                    "the site's own search returned a different title - "
                    "looking for the real page"
                )
            else:
                self._log(
                    "the site's own search led to no stream - "
                    "looking for the real page"
                )

            # The second chance gets a grace period on top of the primary
            # budget: it is the last chance to find the right page.
            grace_deadline = self._deadline + self._grace

            if time.monotonic() < grace_deadline:
                # The sitemap and the WordPress API are independent plain
                # HTTP lookups, so they run together: one round of
                # requests, not two.
                sitemap_urls, wp_urls = await asyncio.gather(
                    self._sitemap_candidates(site, query, result),
                    self._wordpress_candidates(site, query, result),
                    return_exceptions=True,
                )
                if isinstance(sitemap_urls, BaseException):
                    sitemap_urls = []
                if isinstance(wp_urls, BaseException):
                    wp_urls = []
                # The sitemap is the more precise of the two, so it is
                # tried first; the WordPress answers are the backup.
                for extra in (list(sitemap_urls)[:3], list(wp_urls)[:3]):
                    if found or not extra:
                        continue
                    previous_chosen = result.chosen
                    if await attempt_results(extra, deadline=grace_deadline):
                        found = True
                    else:
                        result.chosen = previous_chosen

            if not found and not used_engine and time.monotonic() < grace_deadline:
                _site_url = site if "://" in site else f"https://{site}"
                engine_domain = url_domain(page.url) or url_domain(_site_url)
                # The browser-driven search engine is a full navigation, so
                # it gets only what is left of the grace period.
                engine_budget = min(14.0, max(3.0, grace_deadline - time.monotonic()))
                try:
                    engine_results = await search_site(
                        engine_domain,
                        query,
                        session=session,
                        browser_timeout=engine_budget,
                    )
                except Exception as exc:
                    engine_results = []
                    self._log(f"  engine lookup failed: {exc}")
                already = {r.url for r in results}
                fresh = [r for r in engine_results if r.url not in already]
                if fresh:
                    self._log(f"  engine returned {len(fresh)} new pages")
                    result.search_url = f"site:{engine_domain} {query}"
                    result.results = list(results) + fresh
                    previous_chosen = result.chosen
                    if await attempt_results(fresh[:3], deadline=grace_deadline):
                        found = True
                    else:
                        # Nothing better was found: keep what we had.  The
                        # candidates are merged as we go, so they survive.
                        result.chosen = previous_chosen
            elif not found and used_engine:
                self._log("  the search engine was already tried")

        # The site's own results were held back because none of them looked
        # like the title.  If neither the sitemap nor the search engine
        # found anything, a result in the narrow "maybe" band is still
        # worth one attempt - but a clearly different title is not: a
        # stream for the wrong show is worse than no stream at all.
        if hold_back and not found:
            maybe = [r for r in held_results if r.score >= WEAK_MATCH_SCORE]
            if maybe:
                self._log("  falling back to the site's own results")
                if await attempt_results(
                    maybe[:1], deadline=self._deadline + self._grace
                ):
                    found = True
            else:
                self._log(
                    "  the site's own results are a different title - "
                    "not playing them"
                )

        # Say plainly when the site's own search did not have the title.
        # A stream for a different show is not an answer, and the user
        # deserves to know which one they got.
        if best_score < MIN_CHOSEN_SCORE:
            if found:
                result.notes.append(
                    "the site's own search did not return this title; "
                    "the closest match it offered was used"
                )
            else:
                result.notes.append(
                    "this site does not seem to carry the requested title; "
                    "no matching page was found"
                )
                # The only media the engine saw was a preview on a search
                # page that lists other shows.  Offering it as "best" would
                # be answering a different question, so it is given back.
                strays = [
                    c for c in result.candidates if c.url in preview_urls
                ]
                if strays and len(strays) == len(result.candidates):
                    self._log(
                        "  the only media was a preview of another title - "
                        "not offering it"
                    )
                    result.candidates = []

    async def _engine_candidates(
        self,
        session: BrowserSession,
        driver: SearchDriver,
        page: Page,
        site: str,
        query: str,
        result: RunResult,
    ) -> list[SearchResult]:
        """Ask a search engine for the site's own pages.

        The engine's list *is* the result list; the links on the page it
        leads to are a bonus, not a replacement.  This is the only way into
        a site whose own search box does not exist (or never rendered).
        """
        _site_url = site if "://" in site else f"https://{site}"
        engine_domain = url_domain(page.url) or url_domain(_site_url)
        self._log(f"falling back to a search engine (site:{engine_domain} query)")
        # The engine lookup gets what is left of the run's budget, so a
        # slow engine can never overrun it.
        left = self._remaining()
        if left < 3.0:
            self._log("  no time left for a search-engine lookup")
            return []
        try:
            engine_results = await search_site(
                engine_domain,
                query,
                session=session,
                timeout=min(6.0, max(2.0, left / 3)),
                browser_timeout=min(12.0, max(2.0, left / 2)),
            )
        except Exception as exc:
            engine_results = []
            self._log(f"  engine lookup failed: {exc}")
        if not engine_results:
            return []
        self._log(f"  engine returned {len(engine_results)} results")
        result.search_url = f"site:{engine_domain} {query}"
        target = engine_results[0].url
        self._log(f"  opening {target}")
        try:
            await session.goto(
                page,
                target,
                timeout_ms=int(max(8000, min(20_000, self._remaining() * 1000))),
                retries=1,
            )
        except Exception as exc:
            self._log(f"  could not open {target}: {exc}")
            return engine_results
        # The engine's list *is* the result list; the links on the page we
        # just opened are a bonus, not a replacement.
        try:
            page_results = await driver.collect_results(query)
        except Exception:
            page_results = []
        return _merge_results(engine_results, page_results)

    async def _wordpress_candidates(
        self, site: str, query: str, result: RunResult
    ) -> list[SearchResult]:
        """Ask the site's WordPress API about the title.

        WordPress is a standard and its REST endpoint is the same on every
        site, so this works without knowing anything about the site.  It
        costs one plain HTTP request and answers with the real titles and
        their real URLs.
        """
        from .wordpress import find_wordpress_urls

        try:
            matches = await find_wordpress_urls(site, query, timeout=4.0, limit=5)
        except Exception:
            return []
        if not matches:
            return []
        self._log(f"  wordpress api: {len(matches)} matching URLs")
        out: list[SearchResult] = []
        for score, url in matches:
            out.append(
                SearchResult(
                    url=url,
                    title=_slug_title(url),
                    snippet="",
                    position=len(out),
                    score=score,
                    reasons=["wordpress-api"],
                )
            )
        result.notes.append(f"wordpress api: {len(out)} matching URLs")
        return out

    async def _sitemap_candidates(
        self, site: str, query: str, result: RunResult
    ) -> list[SearchResult]:
        """Look the title up in the site's sitemap.

        A sitemap is a standard, and the URLs in it describe themselves, so
        a query can be matched against the URL slug without knowing anything
        about the site.  This rescues sites whose own search box does not
        work, and it costs one plain HTTP request instead of a browser
        navigation.
        """
        from .sitemap import find_sitemap_urls

        try:
            matches = await find_sitemap_urls(
                site, query, timeout=5.0, limit=5, max_documents=8
            )
        except Exception:
            return []
        if not matches:
            return []
        self._log(f"  sitemap: {len(matches)} matching URLs")
        out: list[SearchResult] = []
        for score, url in matches:
            out.append(
                SearchResult(
                    url=url,
                    title=_slug_title(url),
                    snippet="",
                    position=len(out),
                    score=score,
                    reasons=["sitemap"],
                )
            )
        result.notes.append(f"sitemap: {len(out)} matching URLs")
        return out

    def _is_relevant_results(
        self, page: Page, results: list[SearchResult], site: str
    ) -> bool:
        """Did the search actually land on a sensible results page?

        A search box can silently send us to a completely different service
        (many homepages embed a third-party widget).  We treat that as a
        failure and try the next candidate input.
        """
        if not results:
            return False
        page_domain = url_domain(page.url)
        site_domain = url_domain(site)
        if page_domain and site_domain:
            same_site = page_domain == site_domain or page_domain.endswith("." + site_domain) or site_domain.endswith("." + page_domain)
            if not same_site:
                # Different site entirely - only accept if the results are
                # overwhelmingly relevant.
                return bool(results and results[0].score > 1.2)
        return True

    async def _input_from_selector(self, page: Page, selector: str) -> SearchInput | None:
        try:
            locator = page.locator(selector).first
            if await locator.count() == 0:
                return None
            await locator.wait_for(state="attached", timeout=5000)
        except Exception:
            return None
        return SearchInput(selector=selector, score=100.0, notes=["profile"])

    # ------------------------------------------------------------------ #

    async def _maybe_follow_embeds(
        self,
        session: BrowserSession,
        extractor: Extractor,
        result: RunResult,
        resolver: Resolver | None = None,
    ) -> None:
        """Follow embedded players and player pages to reach the media.

        Two patterns are handled:

        * a page whose only media is inside an <iframe> (cross-origin players)
        * an "info"/"details" page that links to a "/watch/..." player page

        Both are pursued *in parallel*: the browser opens several candidate
        embeds at once and the embed pages are additionally probed over
        plain HTTP, which costs a fraction of a navigation.  A bounded
        budget keeps a site with dozens of episode links from turning one
        search into a multi-minute crawl.
        """
        if not self.options.follow_embeds:
            return
        # A weak sighting (a tokenised URL mined from JSON or an inline
        # script) is not proof that the player has been found.  Keep looking
        # through iframes unless a strong observation already produced a
        # playable stream.
        if self._has_strong_media(result.candidates):
            return
        # The engagement harvest often already captured the real stream
        # (e.g. a player API response from inside the iframe).  Verify
        # those sightings first — a live one makes following the embed
        # in a fresh page pure waste.
        if resolver is not None and await self._confirm_live_candidate(resolver, result):
            return
        seen_urls: set[str] = set()
        if result.page_url:
            seen_urls.add(_page_key(result.page_url))

        # A bounded budget keeps a site with dozens of episode links from
        # turning one search into a multi-minute crawl.  The global
        # wall-clock budget can end it earlier - but never before the
        # current attempt had a fair chance to finish.
        # (Everything is measured on the monotonic clock, so a system time
        # adjustment cannot stretch the crawl.)
        remaining = self._remaining()
        budget_deadline = time.monotonic() + min(45.0, max(4.0, remaining))
        budget = 6

        for _round in range(max(1, self.options.embed_depth)):
            if budget <= 0 or time.monotonic() > budget_deadline:
                return
            pending = [
                c
                for c in result.candidates
                if c.kind in (MediaKind.IFRAME, MediaKind.EMBED)
                and _page_key(c.url) not in seen_urls
                and not c.meta.get("visited")
                # Ad/popunder frames are the most common iframe on these
                # pages and are never the player: following them burns
                # the embed budget on banner slots.
                and not looks_like_ad_url(c.url)
                # An info page sits next to a row of related titles whose
                # episode links look exactly like the chosen one's.
                # Following them is a whole navigation wasted on a
                # different show, so only links that carry this title's
                # identity are worth a visit.
                and (
                    "player-link" not in (c.sources or [c.source])
                    or _belongs_to_title(c.url, result.page_url)
                )
            ]
            if not pending:
                return
            # Player pages and iframes are followed in priority order:
            #   1. an <iframe> pointing at another host - that IS the player
            #   2. a "/watch/..." style link
            #   3. an <embed> element
            pending.sort(key=lambda c: (_follow_priority(c), -c.confidence))

            # Only ever chase one player-link per round: episode lists
            # contain dozens of near-identical links.
            batch: list[MediaCandidate] = []
            player_links = 0
            for candidate in pending:
                sources = candidate.sources or [candidate.source]
                if "player-link" in sources:
                    if player_links:
                        continue
                    player_links += 1
                batch.append(candidate)
                if len(batch) >= 3:
                    break

            if not batch:
                return
            for candidate in batch:
                candidate.meta["visited"] = True
                seen_urls.add(_page_key(candidate.url))
            budget -= len(batch)
            self._log(
                "following " + ", ".join(f"{c.source}:{c.url[:70]}" for c in batch)
            )

            # HTTP first: most widget players publish the manifest URL
            # in their page HTML, so a sub-second probe often makes the
            # browser follow unnecessary.  Verified probe hits (a real
            # range fetch answered) stop the crawl right here; the
            # browser path only runs when the probe finds nothing live.
            found = await self._probe_embeds_over_http(result, batch)
            if found:
                result.candidates = merge_candidates(result.candidates, found)
                result.notes.append(
                    f"http embed probe -> {len(found)} candidates"
                )
                if resolver is not None:
                    async def _probe_check(cand: MediaCandidate) -> bool:
                        try:
                            if await resolver.verify(cand) and not cand.meta.get("unplayable"):
                                cand.meta["verified"] = True
                                cand.meta["verified_at"] = time.time()
                                return True
                        except Exception:
                            pass
                        return False

                    live = [
                        c for c in found
                        if c.kind.is_direct_media and c.url.startswith(("http://", "https://"))
                    ]
                    results = await asyncio.gather(
                        *(_probe_check(c) for c in live[:4]),
                        return_exceptions=True,
                    )
                    if any(r is True for r in results):
                        self._log("http embed probe confirmed a live stream")
                        return
            await self._follow_embeds_parallel(
                session, extractor, result, batch
            )

            if self._has_strong_media(result.candidates):
                return

            # The embed produced *something*.  If it is a real stream, the
            # crawl can stop right here instead of trying the next search
            # result - that is often a whole navigation saved.
            if resolver is not None and await self._confirm_live_candidate(
                resolver, result
            ):
                return

    async def _confirm_live_candidate(
        self, resolver: Resolver, result: RunResult
    ) -> bool:
        """Verify the best stream found so far, right now.

        Verification is cheap (one HEAD/GET per candidate) compared with
        opening another search result, and it answers the only question
        that matters: *is this actually playable?*  A candidate that
        answers is marked as verified and the crawl stops.
        """
        from .extract import LIVE_SOURCES_WIDE

        candidates = [
            c
            for c in result.candidates
            if c.kind.is_direct_media
            and c.url.startswith(("http://", "https://"))
            and not c.meta.get("verified")
            and not c.meta.get("unplayable")
            and not looks_like_ad_url(c.url)
            and any(
                token in source
                for source in (c.sources or [c.source])
                for token in LIVE_SOURCES_WIDE
            )
        ]
        if not candidates:
            return False
        candidates.sort(key=lambda c: -c.confidence)

        async def check(candidate: MediaCandidate) -> bool:
            try:
                if not await resolver.verify(candidate):
                    return False
                # A bare TS segment answers too, but it is not playable
                # on its own, so it must not stop the crawl.
                if candidate.meta.get("unplayable"):
                    return False
                candidate.meta["verified"] = True
                candidate.meta["verified_at"] = time.time()
                return True
            except Exception:
                return False

        results = await asyncio.gather(
            *(check(c) for c in candidates[:5]), return_exceptions=True
        )
        if any(r is True for r in results):
            self._log("confirmed a live stream - stopping the search")
            return True
        return False

    async def _http_shortcut(
        self, url: str, referer: str, resolver: Resolver | None
    ) -> list[MediaCandidate]:
        """Skip the browser when the watch page is plain HTTP.

        Many catalogue/watch pages are server-rendered enough that the
        player iframe (or even the manifest itself) sits in the initial
        HTML.  One GET plus the embed probe then replaces a navigation,
        an engagement ladder and a browser embed-follow — when every
        candidate it finds actually verifies live.
        """
        if not url.startswith(("http://", "https://")) or resolver is None:
            return []
        from urllib.parse import urljoin

        from .classify import guess_quality, kind_from_url
        from .http import fetch as http_fetch
        from .models import HttpContext

        ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
        )
        try:
            resp = await http_fetch(
                url,
                headers={"User-Agent": ua, "Referer": referer or url},
                timeout=5.0,
                max_bytes=2_000_000,
            )
        except Exception:
            return []
        if not resp.ok or not resp.body:
            return []
        final = resp.url or url
        text = resp.text()
        ctx = HttpContext(user_agent=ua, referer=final)
        found: list[MediaCandidate] = []
        for media_url in embed.mine_media_urls(text, final):
            kind = kind_from_url(media_url)
            if kind.is_direct_media and not looks_like_ad_url(media_url):
                found.append(MediaCandidate(
                    url=media_url, kind=kind, source="http-shortcut",
                    confidence=0.88, ctx=ctx, quality=guess_quality(media_url),
                    meta={"via": "http-shortcut"},
                ))
        iframes: list[MediaCandidate] = []
        for match in re.finditer(r'(?i)<iframe[^>]+src=["\']([^"\']+)["\']', text):
            src = urljoin(final, match.group(1).replace("&amp;", "&"))
            if src.startswith(("http://", "https://")) and not looks_like_ad_url(src):
                iframes.append(MediaCandidate(
                    url=src, kind=MediaKind.IFRAME, source="iframe",
                    confidence=0.7, ctx=ctx,
                ))
        # Embed URLs often hide in the page's serialized payload
        # (e.g. a servers[] list with a "src" per player) rather than
        # in an actual <iframe> tag — the SPA injects the frame later.
        norm_text = embed._normalize(text)
        for match in re.finditer(r'\bsrc\s*:\s*"(https?://[^"]+)"', norm_text):
            src = match.group(1)
            if (
                url_domain(src) != url_domain(final)
                and re.search(r"(?i)(embed|player|iframe|watch|stream)", src)
                and not looks_like_ad_url(src)
                and src not in [c.url for c in iframes]
            ):
                iframes.append(MediaCandidate(
                    url=src, kind=MediaKind.IFRAME, source="iframe",
                    confidence=0.7, ctx=ctx,
                ))
        if iframes:
            found.extend(await embed.probe_embeds(iframes[:3], timeout=3.5, limit=3))
        if not found:
            return []

        async def _check(cand: MediaCandidate) -> MediaCandidate | None:
            try:
                if await resolver.verify(cand) and not cand.meta.get("unplayable"):
                    cand.meta["verified"] = True
                    cand.meta["verified_at"] = time.time()
                    return cand
            except Exception:
                pass
            return None

        # Proxy-shaped URLs (…/proxy?u=<opaque>) carry no extension but
        # often ARE manifests; verify() sniff-promotes #EXTM3U heads, so
        # let UNKNOWN proxy candidates through the gate and let
        # verification decide.
        def _is_proxy_shaped(cand) -> bool:
            u = (cand.url or "").lower()
            return "/proxy" in u or "proxy?" in u or "?u=" in u

        direct = [c for c in found if c.kind.is_direct_media or _is_proxy_shaped(c)][:6]
        checked = await asyncio.gather(
            *(_check(c) for c in direct), return_exceptions=True
        )
        live = [c for c in checked if c is not None]
        if live:
            self._log(f"http shortcut -> {len(live)} live candidates")
        return live

    async def _attempt_direct_url(
        self, session, recorder, extractor, page, result, resolver, url, run_mark
    ) -> bool:
        """Browser attempt on one concrete page (watch or embed URL).
        Extract, HTTP-shortcut, engage ladder, embed follow, subtitle
        collection — the full flow, minus any site search.  Used for
        direct-url jobs and as the Tier-1 escalation when HTTP
        resolution found the right page but not a live stream.
        """
        if session is None or page is None or isinstance(session, _NullSession):
            return False
        self._log(f"opening {url}")
        try:
            dead_mark = recorder.dead_end_count()
        except Exception:
            dead_mark = None
        await session.goto(page, url)
        result.page_url = page.url
        extraction = await extractor.extract(page)
        result.extraction = extraction
        result.candidates = list(extraction.candidates)
        if not self._has_strong_media(result.candidates):
            shortcut = await self._timed(
                result, "http-shortcut", self._http_shortcut,
                result.page_url, result.page_url, resolver,
            )
            if shortcut:
                result.candidates = merge_candidates(result.candidates, shortcut)
        if not self._has_strong_media(result.candidates):
            player_page = await self._engage_deep(
                session, extractor, result, page, dead_mark
            )
            if player_page is not page:
                await session.close_page(page)
                page = player_page
        await self._maybe_follow_embeds(session, extractor, result, resolver)
        # Collect first: players that already fetched their
        # tracks during engagement don't need the menu ritual
        # (up to 5s).  Open the menu only when collection is empty.
        try:
            subs = await self._timed(
                result, "subtitles",
                extractor.collect_subtitles, page, since=run_mark,
            )
        except Exception:
            subs = []
        if subs:
            self._log(f"found {len(subs)} subtitle track(s)")
            result.subtitles = _merge_subtitles(result.subtitles, subs)
        if not subs and not getattr(self, "_subtitle_menu_done", False) and not result.subtitles:
            self._subtitle_menu_done = True
            try:
                await self._timed(
                    result, "subtitle-menu", extractor.open_subtitle_menu, page
                )
            except Exception:
                pass
            try:
                subs2 = await self._timed(
                    result, "subtitles",
                    extractor.collect_subtitles, page, since=run_mark,
                )
            except Exception:
                subs2 = []
            if subs2:
                result.subtitles = _merge_subtitles(result.subtitles, subs2)
        return self._has_strong_media(result.candidates)

    async def _api_first_entry(self, result: RunResult, resolver: Resolver, session=None, recorder=None, extractor=None, page=None, run_mark=None) -> bool:
        """API-first resolution (api_first module): ask the site's own
        API for search + stream links before any UI driving.  Host
        matched, so unmatched sites fall through at zero cost."""
        from . import api_first

        return await api_first.try_all(
            self, result, resolver, session, recorder, extractor, page, run_mark
        )

    async def _http_tier1(self, result: RunResult, resolver: Resolver, session=None, recorder=None, extractor=None, page=None, run_mark=None) -> bool:
        """Tier-1 resolution from a learned site grammar (plain HTTPS).

        Search API (learned template) -> pick the result -> watch page
        or embed/API template -> verify a live manifest.  On any miss
        the grammar records a failure (dropped after three) and the
        caller falls back to the full browser pipeline untouched.
        """
        opts = self.options
        if not opts.site or not opts.query or opts.episodes:
            return False
        from . import grammar as gram
        from .http import fetch as http_fetch
        from .rank import score_result

        host = url_domain(opts.site)
        entry = gram.get(host) if host else None
        if not entry or not entry.get("search"):
            return False
        search = entry["search"]
        ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
        )
        origin = f"https://{host}" if host else opts.site
        enc = search.get("encoding") or "plus"
        method = (search.get("method") or "GET").upper()

        def _qval_for(q: str) -> str:
            if enc == "plus":
                return urllib.parse.quote_plus(q)
            if enc == "pct":
                return urllib.parse.quote(q, safe="")
            if enc == "slug":
                return slugify(q).replace(" ", "-")
            return q

        # Full query first, then the episode-stripped title core:
        # many search indexes match titles only, and a miss on the
        # full string must not retire a working grammar.
        _core_t1 = re.sub(r"(?i)\s*(?:episode|ep)\s*\d+.*$", "", opts.query or "").strip()
        _query_variants = [opts.query]
        if _core_t1 and _core_t1 != opts.query:
            _query_variants.append(_core_t1)

        best_item = None
        best_score = -1.0
        best_idx = 0
        resp = None
        search_url = ""
        _watch_for = None
        for _qv in _query_variants:
            qval = _qval_for(_qv)
            search_url = (search.get("url") or "").replace("{q}", qval)
            if not search_url.startswith(("http://", "https://")):
                continue
            headers = {"User-Agent": ua, "Accept": "application/json", "Referer": origin + "/"}
            body: bytes | None = None
            if method != "GET":
                body_tpl = search.get("body") or ""
                if body_tpl.startswith("{"):
                    fill_val = json.dumps(_qv, ensure_ascii=False)[1:-1]
                else:
                    fill_val = urllib.parse.quote_plus(_qv)
                body = body_tpl.replace("{q}", fill_val).encode("utf-8")
                headers["Content-Type"] = search.get("content_type") or "application/json"
            try:
                _resp = await http_fetch(
                    search_url, headers=headers, method=method, data=body,
                    timeout=8.0, max_bytes=2_000_000,
                )
            except Exception:
                continue
            if not _resp.ok or not _resp.body:
                continue
            try:
                payload = json.loads(_resp.text())
            except Exception:
                continue
            items = gram._json_items(payload)
            if not items:
                continue
            resp = _resp

            def _watch_for(it: dict, _resp=_resp, _surl=search_url) -> str:
                if it.get("url"):
                    return urllib.parse.urljoin(_resp.url or _surl, it["url"])
                tpl = entry.get("watch") or ""
                if not tpl:
                    return ""
                return gram.fill(
                    tpl,
                    id=it.get("id") or "",
                    slug=slugify(it.get("title") or "").replace(" ", "-"),
                )

            _scored_items = []
            for idx, it in enumerate(items):
                wurl = _watch_for(it)
                scored = score_result(
                    opts.query, title=it.get("title") or "", snippet="",
                    url=wurl, position=idx, site_domain=host,
                )
                _scored_items.append((scored.score, idx, it))
            _scored_items.sort(key=lambda c: -c[0])
            for _sc, _idx, _it in _scored_items:
                # Same floor as every other path: a loud score from URL or
                # position priors must not beat the title gate (a studio
                # page is not the show).
                if _sc < MIN_CHOSEN_SCORE or not _title_gate_ok(opts.query, _it.get("title") or "", _sc):
                    continue
                # The item's own URL must belong to the item: browse
                # payloads mix entities, and a title/URL mismatch means
                # the stream would be another show's.
                _wurl_c = _watch_for(_it)
                if _wurl_c:
                    _stop_toks = {"episode", "ep", "no", "de", "wa", "the", "a", "an", "of", "and", "to"}
                    _it_toks = {t for t in re.findall(r"[a-z]+", (_it.get("title") or "").lower()) if t not in _stop_toks and len(t) > 1}
                    _slug_raw = urllib.parse.urlsplit(_wurl_c).path.lower().replace("-", " ").replace("_", " ")
                    _slug_toks = {t for t in re.findall(r"[a-z]+", _slug_raw)
                                  if t not in _stop_toks | {"watch", "series", "anime", "movies", "movie", "tv", "episodes", "sub", "dub"} and len(t) > 1}
                    if _it_toks and _slug_toks and not (_it_toks & _slug_toks):
                        continue
                best_score, best_idx, best_item = _sc, _idx, _it
                break
            if best_item is not None:
                break
        if best_item is None:
            gram.record_failure(host)
            return False
        watch_url = _watch_for(best_item)
        live: list[MediaCandidate] = []
        if watch_url:
            live = await self._http_shortcut(watch_url, resp.url or search_url, resolver)
        if not live and entry.get("api"):
            api_url = gram.fill(
                entry["api"], id=best_item.get("id") or "", season="1", ep="1",
                slug=slugify(best_item.get("title") or "").replace(" ", "-"),
            )
            if api_url.startswith(("http://", "https://")):
                try:
                    aresp = await http_fetch(
                        api_url, headers={"User-Agent": ua, "Referer": watch_url or (origin + "/")},
                        timeout=8.0, max_bytes=2_000_000,
                    )
                    if aresp.ok and aresp.body:
                        from .classify import kind_from_url

                        cctx = HttpContext(user_agent=ua, referer=aresp.url or api_url)
                        cands = []
                        for mu in embed.mine_media_urls(aresp.text(), aresp.url or api_url):
                            kind = kind_from_url(mu)
                            if kind.is_direct_media and not looks_like_ad_url(mu):
                                cands.append(MediaCandidate(
                                    url=mu, kind=kind, source="http-tier1-api",
                                    confidence=0.89, ctx=cctx, meta={"via": "http-tier1-api"},
                                ))

                        async def _chk(cand: MediaCandidate) -> MediaCandidate | None:
                            try:
                                if await resolver.verify(cand) and not cand.meta.get("unplayable"):
                                    cand.meta["verified"] = True
                                    return cand
                            except Exception:
                                pass
                            return None

                        checked = await asyncio.gather(
                            *(_chk(c) for c in cands[:6]), return_exceptions=True
                        )
                        live = [c for c in checked if c is not None]
                except Exception:
                    pass
        if not live and entry.get("embed"):
            embed_url = gram.fill(
                entry["embed"], id=best_item.get("id") or "", season="1", ep="1",
                slug=slugify(best_item.get("title") or "").replace(" ", "-"),
            )
            media_type = (best_item.get("media_type") or "").lower()
            if media_type in ("tv", "movie"):
                embed_url = embed_url.replace("/tv/{id}", f"/{media_type}/{{id}}").replace(
                    "/movie/{id}", f"/{media_type}/{{id}}"
                )
                embed_url = gram.fill(embed_url, id=best_item.get("id") or "")
            if embed_url.startswith(("http://", "https://")):
                live = await self._http_shortcut(embed_url, watch_url or (origin + "/"), resolver)
        if not live and session is not None and watch_url:
            # HTTP found the right page but no live stream (JS player):
            # hand the watch URL to the browser direct attempt instead
            # of re-running the whole search.
            direct = await self._attempt_direct_url(
                session, recorder, extractor, page, result, resolver,
                watch_url, run_mark if run_mark is not None else recorder.network_mark(),
            )
            if direct:
                live = result.candidates
        if not live:
            gram.record_failure(host)
            return False
        # Sidecar subtitle files (KAA-style .srt/API tracks) are not in
        # the manifest — mine the watch page payload for them so Tier-1
        # results carry subtitles like browser results do.
        if not result.subtitles:
            # Sidecar tracks live on the watch page payload (KAA-style
            # servers[]) or on the embed page itself (vidrift-style
            # /api/subtitles/... listings).  Mine both.
            try:
                from .extract import _mine_html_subtitles

                pages_to_mine: list[str] = []
                if watch_url:
                    pages_to_mine.append(watch_url)
                for cand in live:
                    ep = (cand.meta or {}).get("embed_page")
                    if ep and ep not in pages_to_mine:
                        pages_to_mine.append(ep)
                mined_subs: list[dict[str, Any]] = []
                for page_url in pages_to_mine:
                    try:
                        wresp = await http_fetch(
                            page_url,
                            headers={"User-Agent": ua, "Referer": page_url},
                            timeout=8.0,
                            max_bytes=2_000_000,
                        )
                    except Exception:
                        continue
                    if not wresp.ok or not wresp.body:
                        continue
                    wtext = wresp.text()
                    for (u, lg, lb) in _mine_html_subtitles(wtext):
                        mined_subs.append({"url": u, "lang": lg, "label": lb or lg or "Subtitles", "default": False})
                    # Relative subtitle endpoints in JSON payloads
                    # ("/api/subtitles/tv/1396/1/1/en-2" style).
                    for m in re.finditer(r'["\'](/[^"\']*subtitles?[^"\']*)["\']', embed._normalize(wtext)):
                        abs_u = urllib.parse.urljoin(wresp.url or page_url, m.group(1))
                        mined_subs.append({"url": abs_u, "lang": "", "label": "Subtitles", "default": False})
                    # Clean-fetch context for these (embed-page referer),
                    # matching how the player itself would request them.
                    for entry_s in mined_subs:
                        entry_s.setdefault("ctx", HttpContext(user_agent=ua, referer=page_url).to_dict())
                if mined_subs:
                    result.subtitles = _merge_subtitles(result.subtitles, mined_subs)
            except Exception:
                pass
        result.chosen = SearchResult(
            url=watch_url or best_item.get("url") or "",
            title=best_item.get("title") or "",
            score=best_score,
            position=best_idx,
        )
        result.page_url = watch_url or (resp.url or search_url)
        result.search_url = resp.url or search_url
        result.candidates = merge_candidates(result.candidates, live)
        gram.record_success(host)
        self._log(f"tier1 http resolve -> {len(live)} live candidates")
        return True

    async def _http_anikoto_chain(self, result: RunResult, resolver: Resolver, session=None, recorder=None, extractor=None, page=None, run_mark=None) -> bool:
        """AniKoto-family AJAX chain (search -> episodes -> servers ->
        stream link), all plain HTTPS, then a browser direct attempt
        on the resulting embed URL (megaplay manifests are JS-gated).
        Probed cheaply: sites without the endpoint skip in one GET."""
        opts = self.options
        if not opts.site or not opts.query or opts.episodes or session is None:
            return False
        from .http import fetch as http_fetch
        from .rank import score_result

        site = opts.site if "://" in opts.site else "https://" + opts.site
        host = url_domain(site)
        if not host:
            return False
        origin = f"https://{host}"
        ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
        )
        xh = {"User-Agent": ua, "X-Requested-With": "XMLHttpRequest", "Accept": "application/json"}
        try:
            sresp = await http_fetch(
                f"{origin}/ajax/anime/search?keyword=" + urllib.parse.quote_plus(opts.query),
                headers={**xh, "Referer": origin + "/"}, timeout=8.0, max_bytes=1_000_000,
            )
        except Exception:
            return False
        if not sresp.ok or not sresp.body:
            return False
        try:
            payload = json.loads(sresp.text())
        except Exception:
            return False
        items_html = (payload.get("result") or {}).get("html") or ""
        if not items_html:
            return False
        cands: list[tuple[str, str, int]] = []
        for idx, m in enumerate(re.finditer(r"(?is)<a[^>]+href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", items_html)):
            href = urllib.parse.urljoin(sresp.url or origin, m.group(1))
            txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(2))).strip()
            if not txt:
                txt = re.sub(r"[-_]", " ", href.rstrip("/").rsplit("/", 1)[-1])
            cands.append((href, txt[:90], idx))
        _scored_cands = []
        for (u, title_c, pos) in cands:
            scored = score_result(opts.query, title=title_c, snippet="", url=u, position=pos, site_domain=host)
            _scored_cands.append((u, title_c, scored.score))
        _scored_cands.sort(key=lambda c: -c[2])
        best = None
        for _cand in _scored_cands:
            if _cand[2] >= MIN_CHOSEN_SCORE and _title_gate_ok(opts.query, _cand[1], _cand[2]):
                best = _cand
                break
        if best is None:
            return False
        watch_url, watch_title, watch_score = best

        async def _get_json(u: str) -> Any:
            try:
                r = await http_fetch(u, headers={**xh, "Referer": watch_url}, timeout=8.0, max_bytes=2_000_000)
            except Exception:
                return None
            if not r.ok or not r.body:
                return None
            try:
                return json.loads(r.text())
            except Exception:
                return None

        # Anime numeric id from the watch page (data-id on the info block).
        anime_id = ""
        try:
            wresp = await http_fetch(watch_url, headers={"User-Agent": ua, "Referer": origin + "/"}, timeout=8.0, max_bytes=2_000_000)
            if wresp.ok and wresp.body:
                ids_seen = list(dict.fromkeys(re.findall(r'data-id="(\d+)"', wresp.text())))
                for cand_id in ids_seen[:3]:
                    ep_payload = await _get_json(f"{origin}/ajax/episode/list/{cand_id}")
                    ep_html = (ep_payload or {}).get("result") or ""
                    if ep_html and "data-ids=" in ep_html:
                        anime_id = cand_id
                        break
        except Exception:
            pass
        if not anime_id:
            return False
        ep_payload = await _get_json(f"{origin}/ajax/episode/list/{anime_id}")
        ep_html = (ep_payload or {}).get("result") or ""
        ep_ids = re.findall(r'data-ids="([^"]+)"', ep_html)
        if not ep_ids:
            return False
        srv_payload = await _get_json(f"{origin}/ajax/server/list?servers=" + urllib.parse.quote(ep_ids[0], safe=""))
        srv_html = (srv_payload or {}).get("result") or ""
        if not srv_html:
            return False
        want_dub = (opts.audio_lang or "sub").lower() in ("dub", "en", "english")
        groups: dict[str, list[str]] = {}
        parts = re.split(r'data-type="(sub|dub)"', srv_html)
        # parts alternates: [pre, type, segment, type, segment, ...]
        for i in range(1, len(parts) - 1, 2):
            groups.setdefault(parts[i], []).extend(re.findall(r'data-link-id="([^"]+)"', parts[i + 1]))
        ordered = (groups.get("dub") or []) + (groups.get("sub") or []) if want_dub else (groups.get("sub") or []) + (groups.get("dub") or [])
        if not ordered:
            ordered = re.findall(r'data-link-id="([^"]+)"', srv_html)
        if not ordered:
            return False
        get_payload = await _get_json(f"{origin}/ajax/server?get=" + urllib.parse.quote(ordered[0], safe=""))
        embed_url = ((get_payload or {}).get("result") or {}).get("url") or ""
        if not embed_url.startswith(("http://", "https://")):
            return False
        # The megaplay embed only mounts inside its watch page (direct
        # embed loads are bot-gated), so the browser attempt goes to
        # the watch URL; the engage ladder's audio toggle (data-type
        # server groups) selects the requested line there.
        direct = await self._attempt_direct_url(
            session, recorder, extractor, page, result, resolver,
            watch_url, run_mark if run_mark is not None else recorder.network_mark(),
        )
        if not direct:
            return False
        result.chosen = SearchResult(url=watch_url, title=watch_title, score=watch_score, position=0)
        result.search_url = sresp.url or ""
        self._log("anikoto chain -> watch direct attempt succeeded")
        return True

    async def _http_kotoplay_chain(self, result: RunResult, resolver: Resolver, session=None, recorder=None, extractor=None, page=None, run_mark=None) -> bool:
        """KotoPlay chain: suggest API -> watch page (chapter id) ->
        /data/servers?chapter= -> megaplay embed -> browser direct
        attempt (megaplay manifests are token-gated in JS)."""
        opts = self.options
        if not opts.site or not opts.query or opts.episodes or session is None:
            return False
        from .http import fetch as http_fetch
        from .rank import score_result

        site = opts.site if "://" in opts.site else "https://" + opts.site
        host = url_domain(site)
        if not host:
            return False
        origin = f"https://{host}"
        ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
        )
        try:
            sresp = await http_fetch(
                f"{origin}/data/suggest?q=" + urllib.parse.quote_plus(opts.query),
                headers={"User-Agent": ua, "Accept": "application/json", "Referer": origin + "/"},
                timeout=8.0, max_bytes=1_000_000,
            )
        except Exception:
            return False
        if not sresp.ok or not sresp.body:
            return False
        try:
            payload = json.loads(sresp.text())
        except Exception:
            return False
        items = (payload.get("anime") or []) if isinstance(payload, dict) else []
        if not items:
            return False
        best = None
        for idx, it in enumerate(items):
            if not isinstance(it, dict):
                continue
            title_c = it.get("title") or ""
            slug_c = it.get("slug") or ""
            scored = score_result(opts.query, title=title_c or slug_c.replace("-", " "), snippet="", url=slug_c, position=idx, site_domain=host)
            if best is None or scored.score > best[2]:
                best = (it, title_c or slug_c, scored.score)
        if best is None or best[2] < MIN_CHOSEN_SCORE:
            return False
        item, watch_title, watch_score = best
        slug = item.get("slug") or ""
        watch_url = f"{origin}/watch/{slug}" if slug else ""
        if not watch_url:
            return False
        # Chapter id for episode 1 from the watch page SSR payload.
        chapter_id = ""
        try:
            wresp = await http_fetch(watch_url, headers={"User-Agent": ua, "Referer": origin + "/"}, timeout=8.0, max_bytes=2_000_000)
            if wresp.ok and wresp.body:
                m = re.search(r'data-id="(\d+)"', wresp.text())
                chapter_id = m.group(1) if m else ""
        except Exception:
            pass
        if not chapter_id:
            return False
        try:
            srv_resp = await http_fetch(
                f"{origin}/data/servers?chapter={chapter_id}",
                headers={"User-Agent": ua, "Accept": "application/json", "Referer": watch_url},
                timeout=8.0, max_bytes=1_000_000,
            )
        except Exception:
            return False
        if not srv_resp.ok or not srv_resp.body:
            return False
        try:
            srv_data = json.loads(srv_resp.text())
        except Exception:
            return False
        servers = srv_data.get("servers") or {}
        want_dub = (opts.audio_lang or "sub").lower() in ("dub", "en", "english")
        ordered_keys = ["dub", "sub"] if want_dub else ["sub", "dub"]
        embed_url = ""
        for key in ordered_keys:
            lst = servers.get(key) or []
            if lst and isinstance(lst[0], dict) and lst[0].get("link"):
                embed_url = lst[0]["link"]
                break
        if not embed_url.startswith(("http://", "https://")):
            return False
        direct = await self._attempt_direct_url(
            session, recorder, extractor, page, result, resolver,
            watch_url, run_mark if run_mark is not None else recorder.network_mark(),
        )
        if not direct:
            return False
        result.chosen = SearchResult(url=watch_url, title=watch_title, score=watch_score, position=0)
        result.search_url = sresp.url or ""
        self._log("kotoplay chain -> watch direct attempt succeeded")
        return True

    async def _http_tier1_generic(self, result: RunResult, resolver: Resolver, session=None, recorder=None, extractor=None, page=None, run_mark=None) -> bool:
        """Tier-1b: generic HTTP search (SSR forms + common JSON APIs).

        Tries, in order: the homepage's own search form, a few SSR
        search URL patterns, and a short list of common JSON search
        endpoints.  Results are scored with the same ranker as the
        browser path, then the watch page goes through the HTTP
        shortcut (direct media / embed probe).  Strict gates keep this
        to a few seconds on SPA sites, where it simply falls through
        to the browser pipeline.
        """
        opts = self.options
        if not opts.site or not opts.query or opts.episodes:
            return False
        from . import grammar as gram
        from .http import fetch as http_fetch
        from .rank import score_result

        site = opts.site if "://" in opts.site else "https://" + opts.site
        host = url_domain(site)
        if not host:
            return False
        origin = f"{urllib.parse.urlsplit(site).scheme or 'https'}://{host}"
        ua = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
        )
        deadline = time.monotonic() + 16.0
        query = opts.query
        slug = slugify(query).replace(" ", "-")

        async def _get(u: str, timeout: float = 6.0):
            if time.monotonic() > deadline:
                return None
            try:
                return await http_fetch(
                    u, headers={"User-Agent": ua, "Accept": "text/html,application/json;q=0.9,*/*;q=0.6"},
                    timeout=timeout, max_bytes=2_000_000,
                )
            except Exception:
                return None

        home = await _get(origin + "/")
        if home is None or not home.ok:
            return False
        home_text = home.text()
        anchor_count = home_text.lower().count("<a ")
        form_match = re.search(
            r"(?is)<form[^>]+action=[\"']([^\"']+)[\"'][^>]*>(.*?)</form>", home_text
        )
        form_param = ""
        form_action = ""
        if form_match:
            inner = form_match.group(2)
            pm = re.search(r"(?i)<input[^>]+name=[\"'](q|keyword|query|s|search)[\"']", inner)
            if pm:
                form_action = form_match.group(1)
                form_param = pm.group(1)
        # Gate: only spend Tier-1 time on sites that look SSR/API-driven.
        # Livewire/Laravel search is session-bound morphdom — never
        # replayable over plain HTTP, so don't even try there.
        if "livewire" in home_text.lower():
            return False
        if anchor_count < 25 and not form_param:
            # A JS-shell homepage has few anchors and no SSR form, but
            # its JSON search API is exactly what Tier-1b can replay:
            # fall through to the discovered endpoints below instead of
            # bailing.  The SSR loop stays gated on each search page's
            # own anchor count, so this costs only a few fast fetches.
            pass

        search_urls: list[str] = []
        if form_action and form_param:
            action_abs = urllib.parse.urljoin(origin + "/", form_action)
            sep = "&" if "?" in action_abs else "?"
            search_urls.append(action_abs + sep + f"{form_param}=" + urllib.parse.quote_plus(query))
        json_urls: list[str] = []

        # Discovery, not pattern guessing: candidate endpoints come
        # from the site's own homepage markup and its JavaScript
        # bundles (quoted route strings).  A URL only becomes a
        # template when the site itself links a search-ish path or
        # declares a search parameter on it.
        def _templated(u: str) -> str | None:
            try:
                parts = urllib.parse.urlsplit(u)
            except Exception:
                return None
            path_q = (parts.path or "") + "?" + (parts.query or "")
            if not re.search(r"(?i)search|find|suggest|browse|catalog", path_q):
                return None
            qs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
            for i, (k, _v) in enumerate(qs):
                if k.lower() in ("q", "query", "keyword", "search", "s", "k", "term", "title"):
                    qs[i] = (k, "{q}")
                    enc = urllib.parse.urlencode(qs, quote_via=urllib.parse.quote_plus).replace("%7Bq%7D", "{q}")
                    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, enc, ""))
            for ph in ("{}", "{query}", "${query}", "%s"):
                if ph in u:
                    return u.replace(ph, "{q}")
            if re.search(r"(?i)(search|find|suggest|browse)(/|$)", parts.path or ""):
                sep2 = "&" if parts.query else "?"
                return u + sep2 + "q={q}"
            return None

        _seen_t: set[str] = set()

        def _add_template(t: str | None) -> None:
            if not t or t in _seen_t:
                return
            _seen_t.add(t)
            filled = t.replace("{q}", urllib.parse.quote_plus(query))
            if re.search(r"(?i)/api/|suggest|wp-json|\.json", urllib.parse.urlsplit(t).path or ""):
                if len(json_urls) < 6:
                    json_urls.append(filled)
            elif len(search_urls) < 8:
                search_urls.append(filled)

        for _m in re.finditer(r"(?is)(?:href|action|data-[a-z0-9-]*)=[\"']([^\"']+)[\"']", home_text):
            _u = urllib.parse.urljoin(origin + "/", _m.group(1))
            if url_domain(_u) == host:
                _add_template(_templated(_u))

        _script_srcs: list[str] = []
        for _m in re.finditer(r"(?is)<script[^>]+src=[\"']([^\"']+)[\"']", home_text):
            _u = urllib.parse.urljoin(origin + "/", _m.group(1))
            if url_domain(_u) == host and _u not in _script_srcs:
                _script_srcs.append(_u)
        # Route-split SPAs load search code in chunks that only the
        # search page references: mine one discovered search page's
        # bundles as a second discovery level.
        for _spu in [u for u in search_urls if "search" in u.lower()][:1]:
            if time.monotonic() > deadline - 6:
                break
            _r = await _get(_spu, timeout=5.0)
            if _r is None or not _r.ok or not _r.body:
                continue
            for _m in re.finditer(r"(?is)<script[^>]+src=[\"']([^\"']+)[\"']", _r.text()):
                _u = urllib.parse.urljoin(origin + "/", _m.group(1))
                if url_domain(_u) == host and _u not in _script_srcs:
                    _script_srcs.append(_u)
        for _su in _script_srcs[:5]:
            if time.monotonic() > deadline - 4:
                break
            _resp = await _get(_su, timeout=4.0)
            if _resp is None or not _resp.ok or not _resp.body:
                continue
            for _m in re.finditer(r"[\"']([^\"'\s]{3,160})[\"']", _resp.text()):
                _cand = _m.group(1)
                if not re.search(r"(?i)search|suggest|browse|find|lookup", _cand) and "keyword=" not in _cand and "query=" not in _cand:
                    continue
                if _cand.startswith(("http://", "https://", "/")):
                    _u = urllib.parse.urljoin(origin + "/", _cand)
                    if url_domain(_u) == host:
                        _add_template(_templated(_u))
            if len(json_urls) >= 6:
                break

        def _score_pick(cands: list[tuple[str, str, int]]) -> tuple[str, str, float] | None:
            scored_all: list[tuple[str, str, float]] = []
            for (url_c, title_c, pos) in cands:
                scored = score_result(query, title=title_c, snippet="", url=url_c, position=pos, site_domain=host)
                scored_all.append((url_c, title_c, scored.score))
            scored_all.sort(key=lambda c: -c[2])
            for cand in scored_all:
                if cand[2] < MIN_CHOSEN_SCORE:
                    break
                # Same floor as the browser path: a high structural
                # score may override, a matching title may not be
                # skipped for a louder unrelated link.
                if _title_gate_ok(query, cand[1], cand[2]):
                    return cand
            return None

        async def _try_watch(watch_url: str, title: str, score: float, search_url_used: str) -> bool:
            _snap_cands = list(result.candidates)
            _snap_chosen = result.chosen
            _snap_page = result.page_url
            _snap_search = result.search_url
            _snap_eps = list(result.episode_links)

            def _off_title(final_url: str) -> bool:
                if _title_gate_ok(query, title, score):
                    return False
                # All path segments (minus pure numbers): the last
                # segment alone is often just an episode number.
                _segs = [seg for seg in urllib.parse.urlsplit(final_url or watch_url).path.split("/") if seg and not seg.isdigit()]
                _slug_t = " ".join(re.sub(r"[-_]+", " ", seg) for seg in _segs)
                return not _title_gate_ok(query, _slug_t, score)

            live = await self._http_shortcut(watch_url, search_url_used, resolver)
            if not live:
                if session is not None and recorder is not None and page is not None:
                    direct = await self._attempt_direct_url(
                        session, recorder, extractor, page, result, resolver,
                        watch_url, run_mark if run_mark is not None else recorder.network_mark(),
                    )
                    if direct:
                        if _off_title(result.page_url or watch_url):
                            # The direct attempt wandered onto another
                            # title's page (sidebar/preview players):
                            # its media is not an answer to this query.
                            self._log(f"tier1b rejected off-title page: {(result.page_url or watch_url)[:110]}")
                            result.candidates = _snap_cands
                            result.chosen = _snap_chosen
                            result.page_url = _snap_page
                            result.search_url = _snap_search
                            result.episode_links = _snap_eps
                            return False
                        result.chosen = SearchResult(url=watch_url, title=title, score=score, position=0)
                        result.search_url = search_url_used
                        self._log("tier1b direct attempt succeeded")
                        return True
                return False
            if _off_title(watch_url):
                self._log(f"tier1b rejected off-title page: {watch_url[:110]}")
                return False
            result.chosen = SearchResult(url=watch_url, title=title, score=score, position=0)
            result.page_url = watch_url
            result.search_url = search_url_used
            result.candidates = merge_candidates(result.candidates, live)
            self._log(f"tier1b http resolve -> {len(live)} live candidates")
            return True

        if not form_param:
            # JSON APIs first (fast, structured), discovered from the
            # site's own JS.  Full query first, then the title core:
            # many JSON search indexes match titles only.
            async def _try_json_urls(urls: list[str]) -> bool:
                for ju in urls:
                    if time.monotonic() > deadline:
                        break
                    resp = await _get(ju, timeout=5.0)
                    if resp is None or not resp.ok or not resp.body:
                        continue
                    try:
                        payload = json.loads(resp.text())
                    except Exception:
                        continue
                    items = gram._json_items(payload)
                    if not items:
                        continue
                    scored: list[tuple[str, str, int]] = []
                    for idx, it in enumerate(items):
                        wurl = urllib.parse.urljoin(resp.url or ju, it["url"]) if it.get("url") else ""
                        scored.append((wurl, it.get("title") or "", idx))
                    pick = _score_pick([(u, t, i) for (u, t, i) in scored if u])
                    if pick is None and items:
                        top = max(items, key=lambda it: score_result(query, title=it.get("title") or "", snippet="", url=it.get("slug") or "", position=0, site_domain=host).score)
                        tslug = top.get("slug") or slugify(top.get("title") or query).replace(" ", "-") or slug
                        # No URL fields in the JSON: use a watch link the
                        # site itself published on its homepage (discovered
                        # href carrying the item's slug), never a guessed path.
                        _wurl = ""
                        for _m in re.finditer(r"(?is)<a[^>]+href=[\"']([^\"']+)[\"']", home_text):
                            if tslug and tslug in _m.group(1):
                                _wurl = urllib.parse.urljoin(origin + "/", _m.group(1))
                                break
                        if _wurl and await _try_watch(_wurl, top.get("title") or query, 1.5, ju):
                            return True
                        continue
                    if pick and await _try_watch(pick[0], pick[1], pick[2], ju):
                        return True
                return False

            if await _try_json_urls(json_urls):
                return True
            _core_j = re.sub(r"(?i)\s*(?:episode|ep)\s*\d+.*$", "", query or "").strip()
            if _core_j and _core_j != query and time.monotonic() < deadline:
                _full_j = urllib.parse.quote_plus(query)
                _core_e = urllib.parse.quote_plus(_core_j)
                _retry_j = [u.replace(_full_j, _core_e) for u in json_urls if _full_j in u]
                if _retry_j and await _try_json_urls(_retry_j):
                    return True

        # SSR search pages.
        for su in search_urls:
            if time.monotonic() > deadline:
                break
            resp = await _get(su, timeout=6.0)
            if resp is None or not resp.ok or not resp.body:
                continue
            text = resp.text()
            if len(text) < 8_000 and text.lower().count("<a ") < 10:
                continue
            cands: list[tuple[str, str, int]] = []
            for idx, m in enumerate(re.finditer(r"(?is)<a[^>]+href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", text)):
                href = urllib.parse.urljoin(resp.url or su, m.group(1))
                # A link back to this very search page (its slug text is
                # the query itself) must never be picked as a result.
                if href.split("#")[0] == su.split("#")[0]:
                    continue
                txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(2))).strip()
                if not txt:
                    seg = href.rstrip("/").rsplit("/", 1)[-1]
                    txt = re.sub(r"[-_]", " ", seg)
                cands.append((href, txt[:90], idx))
            pick = _score_pick(cands)
            if pick and await _try_watch(pick[0], pick[1], pick[2], su):
                return True
        # Title-only retry: many site indexes match titles, not
        # "Title Episode N" strings, so the full-query SSR pass can
        # legitimately come back empty while the title core hits.
        _core_q = re.sub(r"(?i)\s*(?:episode|ep)\s*\d+.*$", "", query or "").strip()
        if _core_q and _core_q != query:
            _full_enc = urllib.parse.quote_plus(query)
            _core_enc = urllib.parse.quote_plus(_core_q)
            _retry_urls = [u.replace(_full_enc, _core_enc) for u in search_urls if _full_enc in u]
            if _retry_urls:
                deadline = max(deadline, time.monotonic() + 6.0)
                for su in _retry_urls:
                    if time.monotonic() > deadline:
                        break
                    resp = await _get(su, timeout=6.0)
                    if resp is None or not resp.ok or not resp.body:
                        continue
                    text = resp.text()
                    if len(text) < 8_000 and text.lower().count("<a ") < 10:
                        continue
                    cands = []
                    for idx, m in enumerate(re.finditer(r"(?is)<a[^>]+href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>", text)):
                        href = urllib.parse.urljoin(resp.url or su, m.group(1))
                        if href.split("#")[0] == su.split("#")[0]:
                            continue
                        txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(2))).strip()
                        if not txt:
                            seg = href.rstrip("/").rsplit("/", 1)[-1]
                            txt = re.sub(r"[-_]", " ", seg)
                        cands.append((href, txt[:90], idx))
                    pick = _score_pick(cands)
                    if pick and await _try_watch(pick[0], pick[1], pick[2], su):
                        return True
        return False

    async def _probe_embeds_over_http(
        self, result: RunResult, batch: list[MediaCandidate]
    ) -> list[MediaCandidate]:
        """Fetch the embed pages directly and mine their bodies.

        A widget page normally contains the manifest URL in its own HTML, so
        a plain GET is enough - and it is far cheaper and more reliable than
        driving a browser to it.

        Both <iframe> players and <embed>/player-page candidates are
        probed: the player of a site is regularly published as a plain URL
        in a ``data-`` attribute rather than in an iframe, and such a
        widget page carries its manifest just as well.
        """
        targets = [
            c for c in batch if c.kind in (MediaKind.IFRAME, MediaKind.EMBED)
        ]
        if not targets:
            return []
        try:
            return await embed.probe_embeds(targets, timeout=5.0, limit=4)
        except Exception:
            return []

    async def _follow_embeds_parallel(
        self,
        session: BrowserSession,
        extractor: Extractor,
        result: RunResult,
        batch: list[MediaCandidate],
    ) -> None:
        """Open several embed candidates at once and merge what they reveal."""

        async def follow(candidate: MediaCandidate) -> list[MediaCandidate]:
            # Several embeds are opened at the same time, so the network
            # reading has to be scoped to this embed.
            mark = extractor.recorder.network_mark()
            page = await session.new_page(
                referer=candidate.ctx.referer or result.page_url or ""
            )
            try:
                # No settle here: with several pages loading at once the
                # shared idle clock never goes quiet.  The media wait below
                # is the readiness signal that matters.
                #
                # An embed is a secondary page: it gets a short navigation
                # timeout and no retries, because a player host that does
                # not answer must not eat the run's budget.
                await session.goto_raw(
                    page,
                    candidate.url,
                    timeout_ms=int(max(6000, min(15_000, self._remaining() * 1000))),
                    retries=0,
                )
                # A player host that walls us off is not going to produce a
                # stream: stop here instead of waiting for one.
                try:
                    wall = await _looks_blocked(page, None)
                except Exception:
                    wall = ""
                if wall:
                    self._log(f"  the player host is a bot wall ({wall})")
                    return []
                await session.dismiss_overlays(page)
                await session.wait_for_frames(page, timeout_ms=2500, settle_ms=300)

                clicked, player_page = await session.engage_player(page)
                if clicked and player_page is not page:
                    await session.wait_for_frames(
                        player_page, timeout_ms=2500, settle_ms=300
                    )
                    await session.close_page(page)
                    page = player_page

                # An embed often shows a Play button that must be pressed
                # before the player fetches its manifest.  It may also open
                # the real player in a new tab.
                await session.engage_frames(page)
                await session.click_source_items(page)
                await session.press_play(page)
                # Be patient: the player can mount several seconds after the
                # navigation and fetch its manifest a few seconds later.
                if await session.has_player_trace(page):
                    # Embed players are slower to mount than first-party
                    # ones (nested iframes, ads settling); the session's
                    # short media timeout starves them.  Give the embed
                    # its own patient window, bounded by the run budget.
                    budget = min(12.0, max(0.5, self._remaining()))
                    await extractor.wait_for_media(
                        page,
                        timeout=budget,
                        mark=mark,
                        page_key=extractor.recorder.page_key(page),
                    )
                nested = await extractor.extract(page, since=mark)
                # Second pass: several embed players mount their source
                # list only after the first play attempt settles (ad
                # frames first, player second).  One more gesture round
                # catches those without re-navigating.
                def _has_live(cands: list[MediaCandidate]) -> bool:
                    return any(
                        c.kind in (
                            MediaKind.M3U8,
                            MediaKind.MPD,
                            MediaKind.MP4,
                            MediaKind.WEBM,
                        )
                        and c.url.startswith(("http://", "https://"))
                        for c in cands
                    )

                if not _has_live(nested.candidates):
                    try:
                        await session.click_source_items(page)
                        await session.engage_frames(page)
                        await session.press_play(page)
                        budget2 = min(10.0, max(0.5, self._remaining()))
                        await extractor.wait_for_media(
                            page,
                            timeout=budget2,
                            mark=mark,
                            page_key=extractor.recorder.page_key(page),
                        )
                        deeper = await extractor.extract(page, since=mark)
                        nested.candidates = merge_candidates(
                            nested.candidates, deeper.candidates
                        )
                    except Exception:
                        pass
                return nested.candidates
            except Exception:
                return []
            finally:
                await session.close_page(page)

        outcomes = await asyncio.gather(
            *(follow(candidate) for candidate in batch), return_exceptions=True
        )
        for candidate, outcome in zip(batch, outcomes):
            if isinstance(outcome, BaseException) or not outcome:
                continue
            result.candidates = merge_candidates(result.candidates, outcome)
            result.notes.append(
                f"{candidate.source} {candidate.url[:120]} -> {len(outcome)} candidates"
            )

    def _has_usable_media(self, candidates: list[MediaCandidate]) -> bool:
        for candidate in candidates:
            if candidate.kind.is_direct_media and candidate.confidence >= 0.6:
                return True
        return False

    def _has_strong_media(self, candidates: list[MediaCandidate]) -> bool:
        """Did a player or the network actually produce a stream?

        A list of tokenised URLs mined from an inline script (or from a global
        config object) is a *weak* sighting: those URLs are often
        pre-generated and expire quickly.  It must not stop us from pressing
        Play and observing the real player.
        """
        from .extract import LIVE_SOURCES

        for candidate in candidates:
            if not candidate.kind.is_direct_media or candidate.confidence < 0.85:
                continue
            # An asset that is not a playable stream, or a video served by
            # an ad host, must never stop the crawl: both answer live
            # requests and would otherwise be mistaken for the player.
            if candidate.meta.get("unplayable") or looks_like_ad_url(candidate.url):
                continue
            sources = candidate.sources or [candidate.source]
            for source in sources:
                if any(token in source for token in LIVE_SOURCES):
                    return True
        return False

    def _has_verified(self, candidates: list[MediaCandidate]) -> bool:
        """Do we already hold a stream that answered a live request?

        A verified candidate is, by definition, playable - there is nothing
        better to look for, so the crawl can stop.  Advertising assets and
        bare playlist segments answer live requests too, so they do not
        count: they are playable *files*, but not the stream asked for.
        """
        return any(
            c.meta.get("verified")
            and not c.meta.get("unplayable")
            and not looks_like_ad_url(c.url)
            for c in candidates
        )

    def _has_live_media(self, candidates: list[MediaCandidate]) -> bool:
        """Is there a stream that a *live* channel produced?

        This is the "is it worth crawling further?" question, and it is
        deliberately a little wider than :meth:`_has_strong_media`: a JSON
        API that the browser fetched during this run generated its URLs on
        the spot, so they are as fresh as a network response.
        """
        from .extract import LIVE_SOURCES_WIDE

        for candidate in candidates:
            if not candidate.kind.is_direct_media:
                continue
            sources = candidate.sources or [candidate.source]
            for source in sources:
                if any(token in source for token in LIVE_SOURCES_WIDE):
                    return True
        return False

    # ------------------------------------------------------------------ #

    def learn_profile(self, result: RunResult) -> SiteProfile:
        """Build a reusable profile from what the heuristics discovered."""
        profile = SiteProfile(name="")
        if result.site:
            profile.search_url = result.search_url or None
        if result.search_input and result.search_input.selector:
            profile.search_input = result.search_input.selector
        if result.chosen:
            profile.result_links = "a[href]"
        return profile


__all__ = ["MediaFinder", "Options", "RunResult"]
