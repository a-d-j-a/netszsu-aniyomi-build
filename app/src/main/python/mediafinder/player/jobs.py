"""Background jobs for the streaming app.

The engine is asynchronous (Playwright) while the app's HTTP server is
threaded, so each search runs in its own thread with a private event loop.
Log lines are exposed to the UI to make progress visible.
"""

from __future__ import annotations

import asyncio
import os
import threading
import time
from typing import Any, Callable

from .cache import TTLCache, make_key

# Signed CDN URLs expire in about a minute, so a cached result is only
# useful briefly - but that is exactly the window where users repeat a
# query or press "Play" twice.
RESULT_CACHE = TTLCache(ttl=45.0, max_entries=128)


class Cancelled(BaseException):
    """Raised inside a job to unwind the browser cleanly.

    It derives from ``BaseException`` on purpose: the engine has dozens of
    ``except Exception`` blocks around its steps, and a cancellation that
    one of them swallows would keep the search running (and the worker slot
    busy) long after the UI has moved on.
    """


class EngineWorker:
    """One Playwright browser, reused across searches.

    Launching Chromium costs several seconds.  A long-running app keeps a
    single driver and browser in a dedicated event-loop thread and creates a
    fresh private context for every job, which costs a fraction of that.
    """

    def __init__(self) -> None:
        self._loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self._pw: Any = None
        self._browser: Any = None
        # Chromium keeps every context it ever opened in its own caches.
        # After a few dozen searches that is hundreds of megabytes, and on
        # a small machine the browser is killed by the OOM reaper - taking
        # the app with it.  The browser is therefore recycled after a
        # number of jobs.
        self._jobs_since_restart = 0
        self._running = 0
        self._lock = asyncio.Lock()
        # At most two heavy browser jobs at once: more than that on a
        # phone CPU makes every job slower (context thrash), which is
        # exactly the "everything is slow" failure mode.  Excess jobs
        # queue here instead of piling onto the renderer.
        self._slots = asyncio.Semaphore(2)
        self._max_jobs_per_browser = 8
        self._thread = threading.Thread(target=self._run_loop, daemon=True)
        self._thread.start()
        self._ready.wait(timeout=10)

    def _run_loop(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._ready.set()
        self._loop.run_forever()

    async def _start(self) -> tuple[Any, Any]:
        if os.environ.get("MF_DISABLE_BROWSER") == "1":
            # No Chromium by design: jobs run browser-less (the
            # pipeline yields a null session; learned-site replay,
            # Tier-1b discovery and the VM carry the run).
            return None, None
        from playwright.async_api import async_playwright

        try:
            return await self._start_locked(async_playwright)
        except Exception:
            # Chromium unavailable (embedded stub / missing libs): run
            # browser-less instead of failing every job outright.
            self._pw = None
            self._browser = None
            return None, None

    async def _start_locked(self, async_playwright: Any) -> tuple[Any, Any]:
        async with self._lock:
            if self._pw is None:
                self._pw = await async_playwright().start()
            if self._browser is None:
                self._browser = await self._pw.chromium.launch(
                    headless=True,
                    args=[
                        "--autoplay-policy=no-user-gesture-required",
                        "--disable-blink-features=AutomationControlled",
                        "--disable-features=IsolateOrigins,site-per-process",
                        "--no-sandbox",
                        "--disable-dev-shm-usage",
                        "--mute-audio",
                        "--no-first-run",
                        "--no-default-browser-check",
                        "--disable-background-networking",
                        "--disable-background-timer-throttling",
                        "--disable-renderer-backgrounding",
                        "--disable-component-update",
                        "--disable-sync",
                        "--metrics-recording-only",
                    ],
                )
        return self._pw, self._browser

    async def _recycle(self) -> None:
        """Close the browser so the next job starts with a fresh one."""
        browser = self._browser
        self._browser = None
        if browser is None:
            return
        try:
            await browser.close()
        except Exception:
            pass

    def run(
        self,
        factory: Callable[..., Any],
        log: Callable[[str], None],
        payload: dict[str, Any],
        *,
        timeout: float | None = None,
        on_future: Callable[[Any], None] | None = None,
    ) -> Any:
        async def execute() -> Any:
            async with self._lock:
                self._running += 1
            try:
                pw, browser = await self._start()
                async with self._slots:
                    return await factory(log, payload, pw, browser)
            finally:
                recycle = False
                async with self._lock:
                    self._running -= 1
                    self._jobs_since_restart += 1
                    if (
                        self._running == 0
                        and self._jobs_since_restart >= self._max_jobs_per_browser
                    ):
                        self._jobs_since_restart = 0
                        recycle = True
                if recycle:
                    # Only when nothing else is running: the browser is
                    # shared by every job.
                    await self._recycle()

        future = asyncio.run_coroutine_threadsafe(execute(), self._loop)
        if on_future is not None:
            on_future(future)
        try:
            return future.result(timeout=timeout)
        except asyncio.TimeoutError:
            # The engine ignored its own deadline (a stalled socket can do
            # that).  Cancel the coroutine and give up: a stuck search must
            # not hold a worker slot forever.
            future.cancel()
            raise TimeoutError(f"search exceeded {timeout:.0f}s")

    def warmup(self) -> None:
        """Launch the browser now, in the background.

        Chromium takes several seconds to start, and nobody should have to
        pay for that on their *first* search.  The launch happens on a
        worker thread so the server is usable immediately.
        """

        def _go() -> None:
            try:
                asyncio.run_coroutine_threadsafe(self._start(), self._loop).result(
                    timeout=120
                )
            except Exception:
                pass

        threading.Thread(target=_go, daemon=True).start()

    def warm_sites(self, urls: list[str]) -> None:
        """Pre-load top site homepages so the first real search on each
        skips DNS/TLS/JS-boot latency.  Runs sequentially on the shared
        worker (one crawl at a time, like everything else here)."""
        def _go() -> None:
            for url in urls:
                if self._running > 0:
                    # Real user work arrived: warming must never stand
                    # in its way on this CPU.
                    break
                try:
                    self.run(_warm_one, lambda _m: None, url, timeout=30)
                except Exception:
                    pass

        threading.Thread(target=_go, daemon=True).start()


async def _warm_one(log, payload, pw=None, browser=None):
    """Visit one site homepage in a throwaway context (warm pool)."""
    if browser is None:
        return {}
    from ..browser import BrowserSession

    async with BrowserSession(headless=True, fast=True, pw=pw, browser=browser) as session:
        page = await session.new_page()
        try:
            await session.goto_raw(page, payload, timeout_ms=12000, retries=0)
            await asyncio.sleep(1.0)
        except Exception:
            pass
        finally:
            await session.close_page(page)
    return {}


class JobManager:
    # The UI searches several sites at once, so more than one search has to
    # be allowed to run.  Each one owns a private browser context, so a
    # handful in parallel is safe.
    def __init__(self, max_jobs: int = 6) -> None:
        self._jobs: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()
        self._counter = 0
        self.max_jobs = max_jobs
        self.worker = EngineWorker()

    def list(self) -> list[dict[str, Any]]:
        """Summarise every known job (diagnostics)."""
        with self._lock:
            return [
                {
                    "id": job["id"],
                    "status": job["status"],
                    "elapsed": round(
                        (job.get("finished") or time.monotonic()) - job["started"], 1
                    ),
                    "error": job.get("error"),
                }
                for job in self._jobs.values()
            ]

    def submit(
        self,
        coro_factory: Callable[..., Any],
        *args: Any,
        **kwargs: Any,
    ) -> str:
        with self._lock:
            running = sum(1 for j in self._jobs.values() if j["status"] == "running")
            if running >= self.max_jobs:
                raise RuntimeError("too many searches running")
            self._counter += 1
            job_id = f"job-{self._counter}"
            self._jobs[job_id] = {
                "id": job_id,
                "status": "running",
                "logs": [],
                "result": None,
                "error": None,
                # The monotonic clock: a system time adjustment must not
                # make a job look like it ran for hours.
                "started": time.monotonic(),
                "cancelled": False,
                "future": None,
            }
        thread = threading.Thread(
            target=self._run,
            args=(job_id, coro_factory, args, kwargs),
            daemon=True,
        )
        thread.start()
        return job_id

    def _hard_limit(self, args: tuple[Any, ...]) -> float:
        """The wall-clock ceiling for one job.

        The engine has its own soft deadline, but a stalled download or a
        site that never answers can overshoot it.  The server must never
        let a job hold a worker slot forever.
        """
        limit = 180.0
        for value in args:
            if isinstance(value, dict):
                budget = value.get("max_seconds")
                if isinstance(budget, (int, float)) and budget > 0:
                    limit = float(budget) + 90.0
                if value.get("episodes"):
                    limit = max(limit, 420.0)
                break
        return limit

    def _run(
        self,
        job_id: str,
        coro_factory: Callable[..., Any],
        args: tuple[Any, ...],
        kwargs: dict[str, Any],
    ) -> None:
        job = self._jobs[job_id]

        def log(message: str) -> None:
            if job["cancelled"]:
                raise Cancelled()
            job["logs"].append(message)
            if len(job["logs"]) > 400:
                job["logs"] = job["logs"][-200:]

        try:
            result = self.worker.run(
                coro_factory,
                log,
                *args,
                timeout=self._hard_limit(args),
                on_future=lambda future: job.__setitem__("future", future),
                **kwargs,
            )
            if job["cancelled"]:
                raise Cancelled()
            job["result"] = result
            job["status"] = "done"
        except Cancelled:
            job["status"] = "cancelled"
            job["error"] = "cancelled"
        except (TimeoutError, asyncio.CancelledError):
            job["status"] = "cancelled"
            job["error"] = "the search took too long and was stopped"
        except Exception as exc:
            job["status"] = "error"
            job["error"] = str(exc)
            job["logs"].append(f"error: {exc}")
        finally:
            job["finished"] = time.monotonic()

    def get(self, job_id: str) -> dict[str, Any] | None:
        job = self._jobs.get(job_id)
        if job is None:
            return None
        return {
            "id": job["id"],
            "status": job["status"],
            "logs": list(job["logs"]),
            "error": job["error"],
            "elapsed": round(
                (job.get("finished") or time.monotonic()) - job["started"], 1
            ),
            "result": job["result"] if job["status"] == "done" else None,
        }

    def cancel(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if job is None or job["status"] != "running":
            return False
        job["cancelled"] = True
        # Interrupt the coroutine straight away.  Waiting for the engine to
        # reach its next log line can take tens of seconds, and the slot it
        # occupies blocks every other search in the meantime.
        future = job.get("future")
        if future is not None:
            try:
                future.cancel()
            except Exception:
                pass
        return True


def cache_key_for(
    site: Any,
    url: Any,
    query: Any,
    max_height: Any,
    prefer: Any,
    media_format: Any,
    episodes: Any,
) -> str:
    """Build the cache key for a search from raw values.

    Single searches, batch entries and cache invalidation must all agree on
    the key, otherwise a batch could not reuse the result of a search that
    was just run.
    """
    return make_key(
        "search", site, url, query, max_height, prefer, media_format, episodes
    )


def search_cache_key(options: Any) -> str:
    """The cache key for a search, derived from its options."""
    return cache_key_for(
        options.site,
        options.url,
        options.query,
        options.max_height,
        options.prefer,
        options.media_format,
        options.episodes,
    )


async def engine_search(
    log: Callable[[str], None],
    payload: dict[str, Any],
    pw: Any = None,
    browser: Any = None,
) -> dict[str, Any]:
    """Run the mediafinder engine and return its JSON report."""
    from ..browser import BrowserSession
    from ..pipeline import MediaFinder, Options

    options = Options(
        site=payload.get("site") or None,
        url=payload.get("url") or None,
        query=payload.get("query") or None,
        download=bool(payload.get("download")),
        download_dir=str(payload.get("download_dir") or "."),
        max_height=payload.get("max_height"),
        prefer=payload.get("prefer"),
        media_format=payload.get("format"),
        episodes=bool(payload.get("episodes")),
        audio_lang=str(payload.get("audio_lang") or ""),
        fast=bool(payload.get("fast", True)),
        timeout_ms=int(payload.get("timeout", 45000)),
        follow_embeds=bool(payload.get("follow_embeds", True)),
        max_seconds=payload.get("max_seconds"),
        headless=True,
    )

    # A repeat of the same query is served from the cache: the answer is
    # only a few seconds old, and the streams in it are still alive.
    key = search_cache_key(options)
    if not payload.get("no_cache"):
        cached = RESULT_CACHE.get(key)
        if cached is not None:
            log("served from the result cache")
            return cached

    if browser is not None:
        # A private context per job keeps cookies and recorders isolated while
        # still avoiding the expensive browser launch.
        async with BrowserSession(headless=True, fast=True, pw=pw, browser=browser) as session:
            options.session = session
            result = await MediaFinder(options, log=log).run()
    else:
        result = await MediaFinder(options, log=log).run()
    report = result.to_dict()
    RESULT_CACHE.set(key, report)
    return report


def _entry_from_report(
    name: str,
    url: str,
    report: dict[str, Any],
    started: float,
    *,
    cached: bool = False,
) -> dict[str, Any]:
    """Flatten a full engine report into one batch row."""
    import time as _time

    best = dict(report.get("best") or {})
    # Batch rows flatten a full report; keep the report-level subtitle
    # tracks reachable on the best candidate (clients read
    # best.meta.subtitles, the pipeline keeps them at report level too).
    _subs = report.get("subtitles") or []
    if _subs:
        _meta = dict(best.get("meta") or {})
        if not _meta.get("subtitles"):
            _meta["subtitles"] = _subs
            best["meta"] = _meta
    # Carry the candidate list itself (trimmed): "best" is often an
    # iframe embed while a slower tier already found the direct
    # stream — native clients pick a playable kind from this list.
    _cands = []
    for _c in (report.get("candidates") or [])[:14]:
        if not isinstance(_c, dict):
            continue
        _cands.append({
            "url": _c.get("url") or "",
            "kind": _c.get("kind") or "",
            "quality": _c.get("quality"),
            "source": _c.get("source") or "",
            "confidence": _c.get("confidence"),
            "meta": _c.get("meta") or {},
        })
    return {
        "name": name,
        "url": url,
        "page": report.get("page_url") or "",
        "chosen": report.get("chosen"),
        "best": best,
        "candidates": _cands,
        "elapsed": round(_time.monotonic() - started, 1),
        "cached": cached,
        "error": None,
    }


async def batch_search(
    log: Callable[[str], None],
    payload: dict[str, Any],
    pw: Any = None,
    browser: Any = None,
) -> dict[str, Any]:
    """Run the engine over a user-selected list of sites.

    The sites are searched *concurrently*: a batch of five used to cost
    five times a single search, and now costs roughly one.
    """
    import time

    from ..browser import BrowserSession
    from ..pipeline import MediaFinder, Options

    query = str(payload.get("query") or "")
    candidates = payload.get("sites") or []
    limit = min(int(payload.get("limit", 5)), 25)
    sites = candidates[:limit]
    concurrency = max(1, min(int(payload.get("concurrency", 3)), 6))
    results: list[dict[str, Any]] = []
    log_lock = threading.Lock()

    def safe_log(message: str) -> None:
        with log_lock:
            log(message)

    async def one(site: Any) -> dict[str, Any]:
        url = str(site.get("url") or "") if isinstance(site, dict) else str(site)
        name = str(site.get("name") or url) if isinstance(site, dict) else url
        safe_log(f"=== {name} · {url} ===")
        started = time.monotonic()
        try:
            options = Options(
                site=url,
                query=query,
                download=False,
                fast=bool(payload.get("fast", True)),
                max_height=payload.get("max_height"),
                prefer=payload.get("prefer"),
                media_format=payload.get("format"),
                follow_embeds=bool(payload.get("follow_embeds", True)),
                audio_lang=str(payload.get("audio_lang") or ""),
                max_seconds=payload.get("max_seconds"),
                headless=True,
            )
            key = search_cache_key(options)

            # A site that was searched a moment ago (on its own, or in an
            # earlier batch) is answered from the cache instead of being
            # crawled again.
            if not payload.get("no_cache"):
                cached = RESULT_CACHE.get(key)
                if cached is not None:
                    safe_log(f"-> {name}: served from the result cache")
                    return _entry_from_report(name, url, cached, started, cached=True)

            if browser is not None:
                async with BrowserSession(
                    headless=True, fast=True, pw=pw, browser=browser
                ) as session:
                    options.session = session
                    report = (await MediaFinder(options, log=safe_log).run()).to_dict()
            else:
                report = (await MediaFinder(options, log=safe_log).run()).to_dict()
            RESULT_CACHE.set(key, report)
            safe_log(
                f"-> {name}: {len(report.get('candidates') or [])} candidates "
                f"({time.monotonic() - started:.1f}s)"
            )
            return _entry_from_report(name, url, report, started)
        except Exception as exc:
            safe_log(f"-> {name}: error {exc}")
            return {
                "name": name, "url": url, "error": str(exc),
                "elapsed": round(time.monotonic() - started, 1),
            }

    semaphore = asyncio.Semaphore(concurrency)

    async def guarded(site: Any) -> dict[str, Any]:
        async with semaphore:
            return await one(site)

    if payload.get("early"):
        # Native clients (AniYomi) want the first verified direct
        # stream NOW, not the slowest of 14 sites: collect entries as
        # they land and stop shortly after the first direct-media
        # best appears (small grace window for near-simultaneous
        # alternatives to join the pool).
        direct_kinds = {"mp4", "m3u8", "mpd", "webm", "audio"}

        def _has_direct(entry: dict[str, Any]) -> bool:
            best = entry.get("best") or {}
            return bool(best.get("url")) and best.get("kind") in direct_kinds

        tasks = [asyncio.create_task(guarded(s)) for s in sites]
        pending: set[asyncio.Task] = set(tasks)
        first_direct_at: float | None = None
        try:
            while pending:
                timeout = 30.0
                if first_direct_at is not None:
                    timeout = max(0.5, 5.0 - (time.monotonic() - first_direct_at))
                done, pending = await asyncio.wait(
                    pending, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
                )
                for task in done:
                    try:
                        entry = task.result()
                    except Exception:
                        continue
                    if isinstance(entry, dict):
                        results.append(entry)
                        if first_direct_at is None and _has_direct(entry):
                            first_direct_at = time.monotonic()
                            log(f"early-exit: direct stream found ({entry.get('name')}), wrapping up")
                if first_direct_at is not None and time.monotonic() - first_direct_at >= 5.0:
                    break
        finally:
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        return {"query": query, "sites": results}

    entries = await asyncio.gather(*(guarded(site) for site in sites))
    for entry in entries:
        if isinstance(entry, dict):
            results.append(entry)
    return {"query": query, "sites": results}


__all__ = [
    "JobManager",
    "engine_search",
    "batch_search",
    "cache_key_for",
    "search_cache_key",
    "Cancelled",
]
