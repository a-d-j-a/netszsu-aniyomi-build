"""Browser session management.

Everything here is deliberately generic: a realistic browser fingerprint, the
two injection scripts, and helpers for the interactions mediafinder needs
(typing, clicking, scrolling, waiting, autoplay).
"""

from __future__ import annotations

import asyncio
import random
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from playwright.async_api import (
    Browser,
    BrowserContext,
    Frame,
    Page,
    Playwright,
    async_playwright,
)

from .util import is_noise_host

ASSETS = Path(__file__).parent / "assets"

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# A small pool of realistic UA strings so repeated runs do not all look alike.
USER_AGENTS = [
    DEFAULT_UA,
    (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
    ),
    (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) "
        "Gecko/20100101 Firefox/132.0"
    ),
]

# How long an in-page gesture may wait for the renderer.  A busy player
# page can take tens of seconds to answer, and by then the answer is
# worthless: the stream has to be caught while it is being fetched.
EVAL_TIMEOUT = 5.0

# A click does not need the renderer's full attention: a gesture that is
# not handled within a couple of seconds was never going to be.
GESTURE_TIMEOUT = 2.5

STEALTH_JS = """
Object.defineProperty(navigator, 'webdriver', {get: () => undefined});
Object.defineProperty(navigator, 'plugins', {get: () => [1, 2, 3, 4, 5]});
Object.defineProperty(navigator, 'languages', {get: () => ['en-US', 'en']});
if (!window.chrome) { window.chrome = {runtime: {}}; }
const origQuery = window.navigator.permissions && window.navigator.permissions.query;
if (origQuery) {
  window.navigator.permissions.query = (params) =>
    params && params.name === 'notifications'
      ? Promise.resolve({state: Notification.permission})
      : origQuery.call(window.navigator.permissions, params);
}
"""

# Network failures that are worth another attempt.  A dropped connection or
# a stalled response is not a dead site - it happens on every network now
# and then, and without a retry it throws away a whole search.
_TRANSIENT_MARKERS = (
    "err_connection_reset",
    "err_connection_closed",
    "err_connection_aborted",
    "err_connection_failed",
    "err_timed_out",
    "err_network_changed",
    "err_empty_response",
    "err_socket_not_connected",
    "err_name_not_resolved",
    "err_internet_disconnected",
    "timeout",
    "timed out",
    "target closed",
    "connection reset",
    "connection refused",
    "temporary failure",
    "eof occurred",
    "socket hang up",
    "broken pipe",
)


def _is_transient(exc: BaseException) -> bool:
    """Is this failure worth retrying?"""
    text = f"{type(exc).__name__}: {exc}".lower()
    if any(marker in text for marker in _TRANSIENT_MARKERS):
        return True
    # Playwright's own timeout error.
    name = type(exc).__name__.lower()
    return "timeouterror" in name


class BrowserSession:
    """Owns the Playwright browser/context and the injected runtime."""

    def __init__(
        self,
        *,
        headless: bool = True,
        user_agent: str | None = None,
        locale: str = "en-US",
        timezone: str = "America/New_York",
        viewport: tuple[int, int] = (1440, 900),
        proxy: str | None = None,
        slow_mo: int = 0,
        timeout_ms: int = 45_000,
        fast: bool = False,
        pw: Playwright | None = None,
        browser: Browser | None = None,
    ) -> None:
        # A long-running service can share one Playwright driver and browser
        # across many sessions; each session still gets a private context.
        self._shared_pw = pw
        self._shared_browser = browser
        self.headless = headless
        self.user_agent = user_agent or random.choice(USER_AGENTS)
        self.locale = locale
        self.timezone = timezone
        self.viewport = viewport
        self.proxy = proxy
        self.slow_mo = slow_mo
        self.timeout_ms = timeout_ms
        # Fast mode trades thoroughness for latency: shorter settling,
        # fewer scroll rounds, single-pass probing.
        self.fast = fast
        self.quiet_ms = 220 if fast else 450
        # Hard ceiling for a single settle.  Sites that poll analytics never
        # go idle, so an unbounded wait is pure dead time.
        self.settle_timeout_ms = 1200 if fast else 2200
        # How long we are willing to wait for a framework to render.
        self.content_timeout_ms = 3500 if fast else 6500
        self.scroll_rounds = 1 if fast else 2
        # How long we are willing to wait for a *live* media response.
        # A player can mount five seconds after navigation and fetch its
        # manifest five seconds later, so this has to be generous - but it
        # is a deadline, not a sleep: the wait ends the moment the media
        # response shows up.
        self.media_timeout_ms = 6000 if fast else 14000

        self._pw: Playwright | None = None
        self._browser: Browser | None = None
        self.context: BrowserContext | None = None
        self.pages: list[Page] = []
        # Optional NetworkRecorder used for activity-based settling.
        self.recorder: Any = None

    # ------------------------------------------------------------------ #
    # lifecycle
    # ------------------------------------------------------------------ #

    async def __aenter__(self) -> "BrowserSession":
        if self._shared_pw is not None:
            self._pw = self._shared_pw
        else:
            self._pw = await async_playwright().start()
        launch_kwargs: dict[str, Any] = {
            "headless": self.headless,
            "slow_mo": self.slow_mo,
            "args": [
                "--autoplay-policy=no-user-gesture-required",
                "--disable-blink-features=AutomationControlled",
                "--disable-features=IsolateOrigins,site-per-process",
                "--no-sandbox",
                "--disable-dev-shm-usage",
                "--mute-audio",
                # Trim the browser's own background chatter - it only slows
                # startup down and pollutes the network recording.
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-background-timer-throttling",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--disable-client-side-phishing-detection",
                "--disable-component-update",
                "--disable-sync",
                "--metrics-recording-only",
                "--safebrowsing-disable-auto-update",
            ],
        }
        if self.proxy:
            launch_kwargs["proxy"] = {"server": self.proxy}

        if self._shared_browser is not None:
            self._browser = self._shared_browser
        else:
            self._browser = await self._pw.chromium.launch(**launch_kwargs)
        self.context = await self._browser.new_context(
            user_agent=self.user_agent,
            locale=self.locale,
            timezone_id=self.timezone,
            viewport={"width": self.viewport[0], "height": self.viewport[1]},
            ignore_https_errors=True,
            java_script_enabled=True,
            service_workers="allow",
            # NOTE: no context-wide "Upgrade-Insecure-Requests" header.
            # Chromium adds it to top-level navigations by itself.  Forcing
            # it on *every* request makes cross-origin subresource loads
            # (player scripts, widget bundles) trigger a CORS preflight
            # that most hosts do not allow - which silently stops the
            # player from ever mounting.
            extra_http_headers={
                "Accept-Language": f"{self.locale},en;q=0.9",
            },
        )
        self.context.set_default_timeout(self.timeout_ms)
        self.context.set_default_navigation_timeout(self.timeout_ms)

        if self.fast:
            await self.context.route("**/*", self._fast_route)

        await self.context.add_init_script(STEALTH_JS)
        await self.context.add_init_script(path=str(ASSETS / "inject.js"))
        await self.context.add_init_script(path=str(ASSETS / "probe.js"))
        return self

    async def _fast_route(self, route: Any) -> None:
        """Drop font and known ad/tracker requests in fast mode.

        Poster/cover images are deliberately kept: on cover-first
        catalogue cards the image (and its alt) is how a result is
        identified, and blocking it can blind the extractor.  Ad and
        tracker hosts (any resource type) plus webfonts are pure cost
        on every navigation, so they go.
        """
        try:
            req = route.request
            if req.resource_type == "font" or is_noise_host(req.url):
                await route.abort()
                return
        except Exception:
            pass
        try:
            await route.continue_()
        except Exception:
            pass

    async def __aexit__(self, *exc: Any) -> None:
        for page in list(self.pages):
            try:
                await page.close()
            except Exception:
                pass
        self.pages.clear()
        if self.context:
            await self.context.close()
        if self._browser and self._shared_browser is None:
            await self._browser.close()
        if self._pw and self._shared_pw is None:
            await self._pw.stop()

    # ------------------------------------------------------------------ #
    # pages
    # ------------------------------------------------------------------ #

    async def new_page(self, *, referer: str = "") -> Page:
        assert self.context is not None, "BrowserSession must be used as a context manager"
        page = await self.context.new_page()
        if referer:
            try:
                await page.set_extra_http_headers({"Referer": referer})
            except Exception:
                pass
        self.pages.append(page)
        return page

    async def close_page(self, page: Page) -> None:
        try:
            await page.close()
        except Exception:
            pass
        if page in self.pages:
            self.pages.remove(page)

    # ------------------------------------------------------------------ #
    # page utilities
    # ------------------------------------------------------------------ #

    async def goto(
        self,
        page: Page,
        url: str,
        *,
        wait: str = "domcontentloaded",
        timeout_ms: int | None = None,
        retries: int = 2,
    ) -> Any:
        """Navigate and wait for the page to settle."""
        response = await self._navigate(
            page, url, wait=wait, timeout_ms=timeout_ms, retries=retries
        )
        # A navigation is network activity: reset the idle clock so that the
        # settle that follows actually waits for the *new* page to load
        # instead of returning instantly because the previous page was idle.
        if self.recorder is not None:
            try:
                self.recorder.touch()
            except Exception:
                pass
        await self.settle(page)
        return response

    async def _navigate(
        self,
        page: Page,
        url: str,
        *,
        wait: str = "domcontentloaded",
        retries: int = 2,
        timeout_ms: int | None = None,
    ) -> Any:
        """Navigate, retrying the transient network failures.

        A dropped connection or a stalled response is not a dead site: it
        happens on every network now and then, and without a retry it
        throws away a whole search.  Only the genuinely transient errors are
        retried - a 404 or a refused connection is a real answer and is
        passed straight through.

        ``timeout_ms`` overrides the session's navigation timeout; a
        secondary page (an embed, a player frame) is worth much less time
        than the page the user asked for.
        """
        limit = self.timeout_ms if timeout_ms is None else timeout_ms
        last: Exception | None = None
        for attempt in range(retries + 1):
            started = time.monotonic()
            try:
                return await page.goto(url, wait_until=wait, timeout=limit)
            except Exception as exc:
                last = exc
                if not _is_transient(exc) or attempt >= retries:
                    raise
                # A timeout means "the server is slow", not "the connection
                # was flaky": retrying it just spends another timeout.  Only
                # a *fast* failure is worth another attempt.
                if time.monotonic() - started > 5.0:
                    raise
                # A short backoff: the server may still be closing the old
                # connection.
                await asyncio.sleep(0.8 * (attempt + 1))
        raise last  # pragma: no cover - unreachable

    async def goto_raw(
        self,
        page: Page,
        url: str,
        *,
        wait: str = "domcontentloaded",
        timeout_ms: int | None = None,
        retries: int = 2,
    ) -> Any:
        """Navigate without waiting for the page to settle.

        Used when several pages are opened at once: the shared idle clock
        never goes quiet while all of them are loading, so a settle would
        always burn its full timeout.  Readiness is handled by the media
        wait that follows instead.
        """
        response = await self._navigate(
            page, url, wait=wait, timeout_ms=timeout_ms, retries=retries
        )
        if self.recorder is not None:
            try:
                self.recorder.touch()
            except Exception:
                pass
        return response

    async def settle(
        self,
        page: Page,
        *,
        quiet_ms: int | None = None,
        timeout_ms: int | None = None,
        use_networkidle: bool = False,
        want_media: bool = False,
    ) -> bool:
        """Wait for the page to become quiet *and* usable - in one loop.

        The previous implementation chained four waits (load event, network
        quiet, content, network quiet again), so every navigation paid the
        worst case of all of them.  The conditions are independent, so they
        are evaluated together and the wait ends as soon as *all* of them
        are satisfied.

        ``want_media`` makes the wait media-aware: the moment the recorder
        sees a media request the page has done its job, so we return at once
        instead of waiting for the network to fall silent.
        """
        quiet_ms = self.quiet_ms if quiet_ms is None else quiet_ms
        timeout_ms = self.settle_timeout_ms if timeout_ms is None else timeout_ms
        quiet_s = quiet_ms / 1000

        if use_networkidle:
            try:
                await page.wait_for_load_state("networkidle", timeout=timeout_ms)
            except Exception:
                pass

        deadline = time.monotonic() + timeout_ms / 1000
        content_deadline = max(deadline, time.monotonic() + self.content_timeout_ms / 1000)
        content_ok = False
        while True:
            now = time.monotonic()
            if now >= deadline and content_ok:
                break
            if now >= content_deadline:
                break
            if want_media and self._media_seen():
                return True
            if not content_ok:
                content_ok = await self._has_content(page)
                if content_ok and want_media:
                    # Content is ready; give the player a moment to mount but
                    # do not wait for full network silence.
                    await asyncio.sleep(0.05)
                    continue
            recorder = self.recorder
            idle = recorder.idle_for() if recorder is not None else quiet_s
            if content_ok and idle >= quiet_s:
                return True
            await asyncio.sleep(0.05)
        return content_ok

    def _media_seen(self) -> bool:
        """Has the browser already asked for media?"""
        recorder = self.recorder
        if recorder is None:
            return False
        try:
            return bool(recorder.media_requests() or recorder.media_responses())
        except Exception:
            return False

    async def _has_content(self, page: Page) -> bool:
        """Does the current document look like a rendered page?"""
        state = await self._eval(
            page,
            """
            () => {
              const b = document.body;
              if (!b) return {els: 0, text: 0, media: 0};
              let text = 0;
              for (const n of b.childNodes) {
                if (n.nodeType === 3) text += n.nodeValue.length;
                else if (n.nodeType === 1 && n.tagName !== 'SCRIPT' && n.tagName !== 'STYLE') {
                  text += (n.textContent || '').length;
                }
              }
              return {
                els: document.querySelectorAll('*').length,
                text: text,
                media: document.querySelectorAll('video,audio,iframe,canvas').length,
              };
            }
            """,
        )
        if not state:
            return False
        els = int(state.get("els") or 0)
        text = int(state.get("text") or 0)
        media = int(state.get("media") or 0)
        return text > 0 or els >= 12 or media > 0

    async def _wait_for_content(
        self, page: Page, *, timeout_ms: int = 10_000
    ) -> bool:
        """Wait until the document has something in it.

        Returns ``True`` when the page looks usable.  A document with fewer
        than a dozen elements and no text is an empty shell - the framework
        has not rendered yet.
        """
        deadline = time.monotonic() + timeout_ms / 1000
        while True:
            if await self._has_content(page):
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.2)

    async def _wait_quiet(
        self, page: Page, *, quiet_ms: int = 700, timeout_ms: int = 3500
    ) -> None:
        """Wait until no request has been observed for ``quiet_ms``.

        The wait is bounded: a site that keeps a heartbeat running never
        becomes quiet, and waiting for it is wasted time.
        """
        recorder = self.recorder
        deadline = time.monotonic() + timeout_ms / 1000
        quiet_s = quiet_ms / 1000
        while time.monotonic() < deadline:
            if recorder is not None and recorder.idle_for() >= quiet_s:
                return
            await asyncio.sleep(0.08)

    async def auto_scroll(self, page: Page, *, rounds: int | None = None, pause_ms: int = 220) -> None:
        """Scroll to trigger lazy-loaded media and infinite-scroll results."""
        if rounds is None:
            rounds = self.scroll_rounds
        height = await self._eval(
            page, "() => document.body ? document.body.scrollHeight : 0"
        )
        height = int(height or 0)
        viewport = self.viewport[1]
        if height <= viewport * 1.2:
            return  # nothing below the fold
        for i in range(rounds):
            await self._eval(page, "() => window.scrollBy(0, window.innerHeight * 0.9)")
            await page.wait_for_timeout(pause_ms)
            new_height = await self._eval(
                page, "() => document.body ? document.body.scrollHeight : 0"
            )
            new_height = int(new_height or 0)
            if new_height <= height and i >= 1:
                break
            height = new_height
        await self._eval(page, "() => window.scrollTo(0, 0)")

    async def trigger_playback(self, page: Page) -> list[str]:
        """Ask every media element to start playing so the CDN request fires."""
        started = await self._eval(
            page,
            """
            () => {
              const started = [];
              const vids = Array.from(document.querySelectorAll('video,audio'));
              for (const v of vids) {
                try {
                  v.muted = true;
                  v.playsInline = true;
                  const p = v.play();
                  if (p && p.then) p.then(() => started.push(v.currentSrc || v.src)).catch(() => {});
                  else started.push(v.currentSrc || v.src);
                } catch (e) {}
              }
              return started;
            }
            """,
        )
        return list(started or [])

    async def dismiss_overlays(self, page: Page) -> None:
        """Nudge common consent/overlay elements out of the way."""
        await self._eval(
            page,
            """
            () => {
              const sels = [
                'button[id*="accept" i]', 'button[class*="accept" i]',
                'button[id*="consent" i]', 'button[class*="consent" i]',
                'button[id*="agree" i]', 'button[class*="agree" i]',
                'button[aria-label*="accept" i]', 'button[aria-label*="agree" i]',
                '[id*="cookie" i] button', '[class*="cookie" i] button',
              ];
              for (const s of sels) {
                for (const el of document.querySelectorAll(s)) {
                  const t = (el.innerText || '').trim().toLowerCase();
                  if (t.length < 40 && /accept|agree|consent|allow|ok|got it/i.test(t)) {
                    el.click();
                    break;
                  }
                }
              }
            }
            """,
        )

    async def wait_for_frames(self, page: Page, *, timeout_ms: int = 4500, settle_ms: int = 400) -> int:
        """Wait until the set of frames stops growing.

        Player iframes are often created *after* a click, so probing the page
        immediately can miss them entirely.
        """
        deadline = time.monotonic() + timeout_ms / 1000
        last: tuple[str, ...] | None = None
        stable_since = time.monotonic()
        count = 0
        while time.monotonic() < deadline:
            try:
                frames = list(page.frames)
                count = len(frames)
                # A frame can exist for seconds as about:blank, then navigate
                # to the real player.  Wait for the URLs to settle too.
                signature = tuple(sorted((f.url or "") for f in frames))
            except Exception:
                signature = ()
            if signature != last:
                last = signature
                stable_since = time.monotonic()
            elif (time.monotonic() - stable_since) * 1000 >= settle_ms:
                return count
            await asyncio.sleep(0.2)
        return count

    async def _eval(
        self,
        target: Any,
        expression: str,
        arg: Any = None,
        *,
        timeout: float = EVAL_TIMEOUT,
    ) -> Any:
        """Evaluate in a page or a frame, with a hard time limit.

        A player page is often busy: its renderer is assembling segments
        while the engine asks it a question.  Playwright waits for the
        renderer, so an unbounded evaluation can take tens of seconds -
        and the answer arrives far too late to change anything.  The
        engine answers "the page is busy" instead and moves on.
        """
        try:
            coro = (
                target.evaluate(expression, arg)
                if arg is not None
                else target.evaluate(expression)
            )
            return await asyncio.wait_for(coro, timeout=timeout)
        except Exception:
            return None

    async def engage_player(self, page: Page) -> tuple[bool, Page]:
        """Press a "Watch now" / "Play" trigger to reveal the player.

        Many sites show no media whatsoever until such a button is pressed.
        Returns ``(clicked, page)`` where the page is the one showing the
        player (possibly a newly opened tab).
        """
        context = page.context
        new_pages: list[Page] = []

        def _on_page(new_page: Page) -> None:
            new_pages.append(new_page)

        context.on("page", _on_page)
        try:
            info = await self._eval(
                page,
                "() => (window.__mfClickTrigger ? window.__mfClickTrigger() : null)",
            )
        finally:
            try:
                context.remove_listener("page", _on_page)
            except Exception:
                pass

        if not info or not info.get("clicked"):
            return False, page

        # Give the player a moment to mount, but not a fixed long nap.
        await asyncio.sleep(0.5)
        if new_pages:
            target = new_pages[-1]
            try:
                await target.wait_for_load_state("domcontentloaded", timeout=20_000)
            except Exception:
                pass
            return True, target
        return True, page

    async def engage_frames(self, page: Page, *, include_main: bool = False) -> int:
        """Click the best play-like trigger inside *every* sub-frame.

        The player usually lives in a sub-frame, and the button that starts
        it is in that same frame - clicking only the top document misses it
        entirely.

        The main frame is skipped by default: the document-level trigger is
        handled separately, and clicking it twice can follow a *different*
        title (sidebars repeat the same "Watch now" label for every related
        entry).

        Advertising and social frames are skipped: they are never the
        player, and probing them costs a navigation each.

        Exactly *one* control is pressed per frame: a player that renders a
        play and a pause control would otherwise be started and immediately
        paused again.

        The frames are handled *concurrently*: a busy frame waits for the
        renderer, and doing that one after the other turns a page with a
        handful of frames into a page with a handful of five-second stalls.
        """
        try:
            frames = list(page.frames)
        except Exception:
            return 0
        main = page.main_frame
        targets: list[Frame] = []
        for frame in frames:
            if not include_main and frame is main:
                continue
            try:
                if is_noise_host(frame.url or ""):
                    continue
            except Exception:
                pass
            targets.append(frame)
        if not targets:
            return 0

        async def press(frame: Frame) -> int:
            info = await self._eval(
                frame,
                "() => (window.__mfClickTrigger ? window.__mfClickTrigger() : null)",
                timeout=GESTURE_TIMEOUT,
            )
            return 1 if info and info.get("clicked") else 0

        results = await asyncio.gather(
            *(press(frame) for frame in targets), return_exceptions=True
        )
        return sum(int(r) for r in results if isinstance(r, int))

    async def click_watch_links(self, page: Page, *, pattern: str = "", limit: int = 2) -> int:
        """Follow ordinary links that point at a player page.

        Plenty of sites expose the player through a plain link ("Episode 1",
        "Server 2", "Watch in HD") instead of a button.  The links are
        matched on their URL, which is what identifies them.
        """
        info = await self._eval(
            page,
            "(args) => (window.__mfClickWatchLinks ? window.__mfClickWatchLinks(args.p, args.n) : null)",
            {"p": pattern, "n": limit},
        )
        return int(info.get("clicked") or 0) if info else 0

    async def click_primary_watch(self, page: Page) -> int:
        """Follow the page's own "Watch now" / "Play episode" entry point.

        A details page links to its player explicitly; following that link
        is far more reliable than guessing which of the many links on the
        page happens to be a player.
        """
        info = await self._eval(
            page,
            "() => (window.__mfClickPrimaryWatch ? window.__mfClickPrimaryWatch() : null)",
        )
        return 1 if info and info.get("clicked") else 0

    async def click_source_items(self, page: Page, *, limit: int = 3) -> int:
        """Pick an item from a server/source/quality list.

        Many players render a list of servers and mount nothing until one of
        them is chosen.  The items carry data attributes rather than URLs,
        so they have to be recognised by meaning, not by shape.
        """
        info = await self._eval(
            page,
            "(n) => (window.__mfClickSourceItems ? window.__mfClickSourceItems(n) : null)",
            limit,
        )
        return int(info.get("clicked") or 0) if info else 0

    async def has_player(self, page: Page) -> bool:
        """Does the page already show a player (element or frame)?"""
        try:
            frames = list(page.frames)
        except Exception:
            frames = []
        if len(frames) > 1:
            return True
        count = await self._eval(
            page,
            "() => document.querySelectorAll('video,audio,iframe,object,embed').length",
        )
        return int(count or 0) > 0

    async def has_player_trace(self, page: Page) -> bool:
        """Is there *any* sign that a player is about to appear?

        A page with no media element, no frame and no player-ish custom
        element will not grow one - waiting for a manifest there is pure
        dead time.  A custom element such as ``<strmcx-embed>`` counts,
        because players routinely mount into one several seconds later.
        """
        try:
            found = await self._eval(
                page,
                """
                () => {
                  if (document.querySelector('video,audio,iframe,object,embed')) return true;
                  const nodes = document.querySelectorAll('*');
                  for (const el of nodes) {
                    const tag = (el.tagName || '').toLowerCase();
                    if (tag.indexOf('-') >= 0 &&
                        /(player|stream|video|media|embed|hls|dash|jw|plyr|vidstack)/.test(tag)) {
                      return true;
                    }
                    const attrs = el.attributes;
                    for (let i = 0; i < attrs.length; i++) {
                      const n = attrs[i].name.toLowerCase();
                      if (/^(src|data-src|data-url|data-file|data-source|data-video|data-stream|data-manifest|data-playlist|data-embed-url|data-player)$/.test(n)) {
                        return true;
                      }
                    }
                  }
                  return false;
                }
                """,
            )
        except Exception:
            return True
        # A page that does not answer is a page that may be busy: assume
        # that a player is about to appear rather than skipping the wait.
        if found is None:
            return True
        return bool(found)

    async def click_audio_toggle(self, page: Page, lang: str) -> bool:
        """Click a Sub/Dub-style audio toggle on a watch page.

        Anime sites commonly expose EN/JP (or Sub/Dub) buttons that swap
        the player server set between the dubbed and subtitled lines.
        The choice is made by visible label only — exact short labels
        win over substring matches, and nothing is clicked unless a
        plausible toggle exists.
        """
        want = (lang or "").strip().lower()
        if want in ("dub", "en", "eng", "english"):
            want = "dub"
        elif want in ("sub", "jp", "jpn", "japanese", "ja"):
            want = "sub"
        else:
            return False
        try:
            return bool(await self._eval(
                page,
                """(want) => {
                  // Server groups tagged by line (data-type=sub|dub) win
                  // over label guessing: click their first server entry.
                  const grouped = document.querySelector(`[data-type="${want}"] li, [data-type="${want}"] a, [data-type="${want}"] button`);
                  if (grouped) { grouped.click(); return true; }
                  const exact = want === 'dub'
                    ? /^\s*(en|eng|english|dub)\s*$/i
                    : /^\s*(jp|jpn|japanese|sub)\s*$/i;
                  const loose = want === 'dub'
                    ? /(english|\bdub\b)/i
                    : /(japanese|\bsub\b|subtitle)/i;
                  const els = [...document.querySelectorAll('button, a, [role="button"], li')];
                  let best = null, bestScore = -1;
                  for (const el of els) {
                    const label = ((el.getAttribute('aria-label') || '') + ' ' +
                      (el.title || '') + ' ' + (el.textContent || '')).trim().replace(/\s+/g, ' ');
                    if (!label || label.length > 40) continue;
                    let score = -1;
                    if (exact.test(label)) score = 10;
                    else if (loose.test(label)) score = 5;
                    if (score > bestScore) { best = el; bestScore = score; }
                  }
                  if (!best) return false;
                  best.click();
                  return true;
                }""",
                want,
            ))
        except Exception:
            return False

    async def press_play(self, page: Page) -> int:
        """Ask every media element (in every frame) to start playing."""
        try:
            frames = list(page.frames)
        except Exception:
            frames = [page]

        async def press(frame: Frame) -> int:
            count = await self._eval(
                frame,
                """
                () => {
                  let n = 0;
                  const vids = Array.from(document.querySelectorAll('video,audio'));
                  for (const v of vids) {
                    try {
                      v.muted = true;
                      v.playsInline = true;
                      const p = v.play();
                      if (p && p.then) p.then(() => { n++; }).catch(() => {});
                      else n++;
                    } catch (e) {}
                  }
                  return n;
                }
                """,
                timeout=GESTURE_TIMEOUT,
            )
            return int(count or 0)

        results = await asyncio.gather(
            *(press(frame) for frame in frames), return_exceptions=True
        )
        return sum(int(r) for r in results if isinstance(r, int))


@asynccontextmanager
async def browser_session(**kwargs: Any):
    session = BrowserSession(**kwargs)
    async with session as s:
        yield s


__all__ = ["BrowserSession", "browser_session", "DEFAULT_UA", "USER_AGENTS"]
