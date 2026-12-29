"""Generic site search: find the box, type the query, pick and click a result.

Nothing here knows anything about any particular website.  The search input is
located by scoring every input on the page, the result list is located by
finding the deepest DOM container that holds most of the query-matching links,
and the final choice is made by a relevance model that combines text
similarity with structural priors.
"""

from __future__ import annotations

import asyncio
import re
import random
import time
from typing import Any
from urllib.parse import quote, urljoin

from playwright.async_api import Page

from .models import SearchInput, SearchResult
from .rank import score_result
from .util import url_domain

# Minimum confidence before we trust an input as "the search box".
INPUT_SCORE_THRESHOLD = 28
# Fallback threshold for a plain text input inside a form.
FALLBACK_INPUT_SCORE = 8

SEARCH_PARAM_NAMES = ("q", "query", "s", "keyword", "keywords", "term", "terms", "search", "text", "search_query", "searchQuery")


class SearchDriver:
    """Drives the on-site search flow."""

    def __init__(
        self,
        page: Page,
        *,
        base_url: str = "",
        log: Any = None,
    ) -> None:
        self.page = page
        self.base_url = base_url
        self.domain = url_domain(base_url)
        self.last_probe: dict[str, Any] = {}
        self.last_probe_at: float = 0.0
        self.last_probe_query: str = ""
        self._log = log or (lambda _message: None)

    # ------------------------------------------------------------------ #
    # discovery
    # ------------------------------------------------------------------ #

    async def probe(self, query: str = "", *, light: bool = False) -> dict[str, Any]:
        """Run the DOM probe.

        ``light`` skips the expensive per-result work (snippets, thumbnails,
        selectors) and is used while polling for results to appear.
        """
        try:
            if light:
                data = await self.page.evaluate(
                    "(q) => (window.__mfSearchCount ? window.__mfSearchCount(q) : null)", query
                )
            else:
                data = await self.page.evaluate(
                    "(q) => window.__mfSearchProbe ? window.__mfSearchProbe(q, false) : null", query
                )
        except Exception:
            data = None
        self.last_probe = data or {}
        self.last_probe_at = time.monotonic()
        self.last_probe_query = query
        return self.last_probe

    async def press_enter(self, *, timeout: float = 3.0) -> bool:
        """Press Enter, but do not wait for a busy renderer forever.

        Playwright waits until the renderer has processed the key event.  A
        page that is busy loading its next route can take tens of seconds
        for that, and the search has already been submitted by then.
        """
        try:
            await asyncio.wait_for(
                self.page.keyboard.press("Enter"), timeout=timeout
            )
            return True
        except Exception:
            return False

    async def type_text(self, text: str, *, timeout: float = 10.0) -> bool:
        """Type with real key events, with a time limit."""
        try:
            await asyncio.wait_for(
                self.page.keyboard.type(text, delay=random.randint(18, 45)),
                timeout=timeout,
            )
            return True
        except Exception:
            return False

    async def evaluate(self, expression: str, arg: Any = None, *, timeout: float = 3.0) -> Any:
        """``page.evaluate`` with a hard time limit.

        A page whose main thread is stuck (a long synchronous script, a
        blocked request) makes a single evaluation take many seconds.  The
        engine must not wait for it: the answer is "the page is busy", and
        the next step is tried instead.
        """
        try:
            coro = (
                self.page.evaluate(expression, arg)
                if arg is not None
                else self.page.evaluate(expression)
            )
            return await asyncio.wait_for(coro, timeout=timeout)
        except Exception:
            return None

    def _cached_probe(self, query: str, *, max_age: float = 2.0) -> dict[str, Any] | None:
        """Reuse a recent probe instead of walking the DOM again."""
        if not self.last_probe:
            return None
        if self.last_probe_query != query:
            return None
        if (time.monotonic() - self.last_probe_at) > max_age:
            return None
        if self.last_probe.get("light"):
            return None
        # A different page means a different DOM.
        try:
            if self.last_probe.get("url") != self.page.url:
                return None
        except Exception:
            return None
        return self.last_probe

    def _best_input(self, probe: dict[str, Any]) -> SearchInput | None:
        inputs = probe.get("inputs") or []
        if not inputs:
            return None
        visible = [i for i in inputs if i.get("visible") and _is_typeable(i)]
        for candidate in visible:
            if candidate.get("score", 0) >= INPUT_SCORE_THRESHOLD:
                return _to_search_input(candidate)
        for candidate in visible:
            if candidate.get("score", 0) >= FALLBACK_INPUT_SCORE:
                return _to_search_input(candidate)
        return None

    async def find_search_inputs(self, query: str = "") -> list[SearchInput]:
        """Every plausible search box on the page, best first.

        Real sites often expose more than one search field (a site-wide one,
        a section one, a third-party widget...).  Rather than trusting a
        single score we hand the caller an ordered list so it can retry.

        Only *typeable* elements qualify: a button that opens a search
        dialog is handled by :meth:`open_search_ui` instead.
        """
        probe = await self.probe(query)
        inputs = probe.get("inputs") or []
        out: list[SearchInput] = []
        for candidate in inputs:
            if not candidate.get("visible"):
                continue
            if not _is_typeable(candidate):
                continue
            score = candidate.get("score", 0)
            if score < FALLBACK_INPUT_SCORE:
                continue
            out.append(_to_search_input(candidate))
        out.sort(key=lambda i: -i.score)
        return out

    async def open_search_ui(self, query: str = "") -> bool:
        """Click a search opener so a hidden search field appears.

        Single-page apps frequently render only an icon or a combobox button
        until the user interacts with it - and the field may only appear
        after the click triggers a route change.
        """
        try:
            info = await self.page.evaluate(
                "() => (window.__mfClickSearchOpener ? window.__mfClickSearchOpener() : null)"
            )
        except Exception:
            return False
        if not info or not info.get("clicked"):
            return False

        # Wait for the field to show up; the click may navigate.
        deadline = time.monotonic() + 7.0
        while time.monotonic() < deadline:
            try:
                ready = await self.page.evaluate(
                    "() => (window.__mfSearchFieldReady ? window.__mfSearchFieldReady() : null)"
                )
                if ready:
                    return True
            except Exception:
                pass
            await asyncio.sleep(0.25)
        return True

    async def wait_for_search_ui(self, query: str = "", *, timeout: float = 9.0) -> bool:
        """Wait until the page exposes a search box or a search opener.

        A single-page app serves its shell almost immediately and renders
        the real header a second later.  Worse, some sites perform a
        *delayed* client-side redirect to their new domain and only then
        show a search box.  Deciding "this site has no search box" before
        that happens is how the engine falls back to a search engine even
        though the site had a perfectly good search box all along.
        """
        deadline = time.monotonic() + timeout
        while True:
            try:
                ready = await self.page.evaluate(
                    "() => (window.__mfSearchUiReady ? window.__mfSearchUiReady() : null)"
                )
                if ready:
                    return True
            except Exception:
                # A navigation destroyed the context; the new document gets
                # its own chance.
                pass
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.25)

    async def find_search_inputs_with_opener(self, query: str = "") -> list[SearchInput]:
        """Find inputs, opening the search UI first if that is what it takes."""
        await self.wait_for_search_ui(query)
        inputs = await self.find_search_inputs(query)
        if inputs and inputs[0].score >= INPUT_SCORE_THRESHOLD:
            return inputs
        if await self.open_search_ui(query):
            opened = await self.find_search_inputs(query)
            if opened:
                return opened
            # The click may have opened the field on a new document; give
            # the app one more chance to render it.
            await asyncio.sleep(0.6)
            opened = await self.find_search_inputs(query)
            if opened:
                return opened
        return inputs

    async def find_search_input(self, query: str = "") -> SearchInput | None:
        probe = await self.probe(query)
        return self._best_input(probe)

    async def guess_search_url(self, query: str) -> str | None:
        """Fallback when the page has no usable search box.

        Looks for any form action or link that looks like a search endpoint and
        builds a query URL from it.  Completely generic.
        """
        try:
            info = await self.page.evaluate(
                """
                () => {
                  const out = {actions: [], links: []};
                  for (const f of document.querySelectorAll('form')) {
                    const a = f.getAttribute('action') || '';
                    const input = f.querySelector('input[name]');
                    if (a) out.actions.push({action: a, name: input ? input.getAttribute('name') : '', method: (f.getAttribute('method')||'get').toLowerCase()});
                  }
                  for (const a of document.querySelectorAll('a[href]')) {
                    const h = a.getAttribute('href') || '';
                    if (/search|find|buscar|recherche|suche/i.test(h)) out.links.push(h);
                  }
                  return out;
                }
                """
            )
        except Exception:
            return None
        if not info:
            return None

        base = self.base_url or (self.page.url or "")
        candidates: list[tuple[int, str]] = []

        for item in info.get("actions", []):
            action = item.get("action", "")
            if not action or item.get("method", "get") != "get":
                continue
            if not re_search(action):
                continue
            score = 2
            name = item.get("name") or ""
            if name.lower() in SEARCH_PARAM_NAMES:
                score += 3
            candidates.append((score, urljoin(base, action)))

        for link in info.get("links", [])[:10]:
            if not re_search(link):
                continue
            candidates.append((1, urljoin(base, link)))

        if not candidates:
            return None
        candidates.sort(key=lambda x: -x[0])
        action = candidates[0][1]
        separator = "&" if "?" in action else "?"
        for param in SEARCH_PARAM_NAMES:
            return f"{action}{separator}{param}={quote(query)}"
        return None

    # ------------------------------------------------------------------ #
    # interaction
    # ------------------------------------------------------------------ #

    async def submit_query(
        self,
        query: str,
        *,
        input_info: SearchInput | None = None,
        budget: float = 14.0,
    ) -> bool:
        """Type ``query`` into the discovered search box and submit it.

        ``budget`` bounds the time spent waiting for the results page.
        """
        started = time.monotonic()
        try:
            self._submit_start_url = self.page.url
        except Exception:
            self._submit_start_url = ""
        # The caller has usually just probed the page, so the answer is
        # still fresh - re-probing is one of the most expensive steps.
        probe = self._cached_probe(query) or await self.probe(query)
        inputs = probe.get("inputs") or []
        chosen = input_info
        if chosen is None:
            chosen = self._best_input(probe)

        index = None
        if chosen is not None:
            for item in inputs:
                if item.get("selector") == chosen.selector:
                    index = item.get("index")
                    break
        if index is None and inputs:
            index = inputs[0].get("index")

        _base_strong = 0
        try:
            _base_strong = int((await self._probe_light(query)).get("strongCount") or 0)
        except Exception:
            _base_strong = 0

        typed = False
        if index is not None:
            # Focus through JS so even a closed-shadow-root input works, then
            # type with real keyboard events for maximum site compatibility.
            try:
                await self.evaluate(
                    "(i) => window.__mfFocusSearch && window.__mfFocusSearch(i)", index
                )
                await asyncio.sleep(0.15)
                await self.type_text(query)
                typed = True
            except Exception:
                typed = False

        if not typed:
            # Fallback: pure in-page synthetic events.
            if index is not None:
                await self.evaluate(
                    "([i, q]) => { window.__mfTypeSearch && window.__mfTypeSearch(i, q); }",
                    [index, query],
                )
                typed = True

        if not typed:
            return False
        self._log(
            f"  typed the query in {time.monotonic() - started:.1f}s"
        )

        # SPA dropdowns fire their search API on a debounce after the
        # last keystroke.  Poll briefly for suggestion growth; when it
        # appears, ArrowDown+Enter selects the top suggestion (the
        # keyboard contract every combobox implements) instead of
        # submitting the raw box, which many sites clear or ignore.
        _dropdown = False
        _dl = time.monotonic() + 2.0
        while time.monotonic() < _dl:
            await asyncio.sleep(0.25)
            try:
                if int((await self._probe_light(query)).get("strongCount") or 0) > _base_strong:
                    _dropdown = True
                    break
            except Exception:
                pass
        if _dropdown:
            self._log("  search suggestions appeared - selecting top suggestion")
            try:
                await self.page.keyboard.press("ArrowDown")
            except Exception:
                pass
            await asyncio.sleep(0.3)
            await self.press_enter()
        else:
            await asyncio.sleep(0.6)
            if not await self.press_enter():
                if index is not None:
                    await self.evaluate(
                        "(i) => window.__mfSubmitSearch && window.__mfSubmitSearch(i)", index
                    )

        # The wait is split: the first part watches for the results, the
        # second part is the retry.  A site that swallows the first Enter
        # (the value is not committed yet) or that never received the text
        # would otherwise cost the whole budget and return the *landing
        # page's* links as if they were the results.
        first = max(1.0, budget * 0.6)
        await self._wait_for_results(query, budget=first)
        if not await self._results_ready(query):
            try:
                _now_url = self.page.url or ""
            except Exception:
                _now_url = ""
            if _now_url and _now_url != getattr(self, "_submit_start_url", "") and "search" not in _now_url.lower():
                # The submit navigated somewhere that is not a search
                # page (e.g. a suggestion took us to a watch page):
                # retyping here would search the wrong page entirely.
                self._log("  submit navigated away from search - not retrying")
            else:
                self._log("  the search box did not produce results - retrying")
                await self._ensure_query(index, query)
                await self._wait_for_results(query, budget=max(1.0, budget - first))
        # Title-only second chance: many site indexes match titles,
        # not "Title Episode N" strings, so a full-query submit can
        # legitimately land on an empty search page while the title
        # core hits immediately.
        _core_q = re.sub(r"(?i)\s*(?:episode|ep)\s*\d+.*$", "", query or "").strip()
        if _core_q and _core_q != query and not await self._results_ready(query):
            try:
                _now_url = self.page.url or ""
            except Exception:
                _now_url = ""
            if _now_url == getattr(self, "_submit_start_url", "") or "search" in _now_url.lower():
                try:
                    self._log(f"  retrying search with title only: {_core_q!r}")
                    _probe2 = await self.probe(_core_q)
                    _inputs2 = _probe2.get("inputs") or []
                    _idx2 = _inputs2[0].get("index") if _inputs2 else index
                    if _idx2 is not None:
                        await self.evaluate(
                            "(i) => window.__mfFocusSearch && window.__mfFocusSearch(i)", _idx2
                        )
                    await asyncio.sleep(0.15)
                    await self.page.keyboard.press("Control+a")
                    await self.page.keyboard.press("Backspace")
                    await self.type_text(_core_q)
                    await asyncio.sleep(0.6)
                    if not await self.press_enter() and _idx2 is not None:
                        await self.evaluate(
                            "(i) => window.__mfSubmitSearch && window.__mfSubmitSearch(i)", _idx2
                        )
                    await self._wait_for_results(_core_q, budget=max(2.0, budget * 0.5))
                except Exception:
                    pass
        try:
            self._log(f"  the page is now {self.page.url}")
        except Exception:
            pass
        self._log(
            f"  waited for the results in {time.monotonic() - started:.1f}s"
        )
        return True

    async def _results_ready(self, query: str) -> bool:
        """Are there query-matching links on the page?

        A single *strong* (query-matching) link is a result: some pages
        report strong matches without counting them in the wider result
        pool, and requiring both burned the full retry budget before
        giving up on pages that had already answered.
        """
        counts = await self._probe_light(query)
        if int(counts.get("strongCount") or 0) >= 1:
            return True
        # A pile of homepage cards is not a search result: the wider
        # result count only counts when the submit actually navigated
        # (or a dropdown replaced the page content, changing the URL).
        try:
            changed = bool(self.page.url) and self.page.url != getattr(self, "_submit_start_url", "")
        except Exception:
            changed = False
        return changed and int(counts.get("resultCount") or 0) >= 3

    async def _ensure_query(self, index: Any, query: str) -> None:
        """Make sure the search box really holds the query, then submit.

        Two things go wrong in practice: the text never lands (the focus
        was lost) or the site swallows the first Enter (a framework
        replaced the input while it was being typed into).  Both are
        answered by re-focusing the box, putting the text back if it is
        missing, and submitting the element itself instead of the keyboard.
        """
        if index is not None:
            try:
                await self.evaluate(
                    "(i) => window.__mfFocusSearch && window.__mfFocusSearch(i)", index
                )
            except Exception:
                pass
        value = ""
        if index is not None:
            value = await self.evaluate(
                "(i) => { const el = window.__mfSearchInput && window.__mfSearchInput(i);"
                " return el ? (el.value || '') : ''; }",
                index,
            ) or ""
        self._log(f"  the search box holds {value!r}")
        if not value or query.lower() not in value.lower():
            # The text never landed: put it there with synthetic events.
            if index is not None:
                await self.evaluate(
                    "([i, q]) => { window.__mfTypeSearch && window.__mfTypeSearch(i, q); }",
                    [index, query],
                )
        # Submit the element itself: a form submit, or a synthetic Enter on
        # the box.  It does not depend on where the keyboard focus is.
        if index is not None:
            await self.evaluate(
                "(i) => window.__mfSubmitSearch && window.__mfSubmitSearch(i)", index
            )
        await self.press_enter()

    async def _wait_for_results(self, query: str, *, budget: float = 14.0) -> None:
        """Wait for the results page to appear (SPA-aware).

        Deliberately *not* using Playwright's ``networkidle``: on sites that
        poll analytics it never fires and simply burns the whole timeout.
        Instead we poll a cheap, count-only probe until query-matching links
        show up.

        The deadline is a *wall-clock* deadline (the monotonic clock), not a
        count of sleeps: on a busy page a single probe can take seconds, and
        counting sleeps would let the wait run for minutes.

        When the site performs a full page navigation the budget is reset:
        the new document deserves its own chance to render.  The reset is
        however bounded by ``budget`` - a page that keeps rewriting its own
        URL (tracking parameters, hash routes, ad frames) would otherwise
        extend the wait forever.
        """
        hard_deadline = time.monotonic() + budget
        deadline = hard_deadline
        step = 0.25
        best = 0
        best_results = 0
        last_url = ""
        try:
            last_url = self.page.url
        except Exception:
            pass
        while time.monotonic() < deadline:
            counts = await self._probe_light(query)
            strong = int(counts.get("strongCount") or 0)
            results = int(counts.get("resultCount") or 0)
            if strong > best:
                best = strong
            if results > best_results:
                best_results = results
            if strong >= 1 and results >= 1:
                # Give lazy content a moment to settle.
                await asyncio.sleep(0.25)
                return
            if strong >= 1:
                # Query-matching links exist even though the wider pool
                # disagrees: the results have arrived, so do not sit out
                # the whole budget waiting for a second counter.
                await asyncio.sleep(0.25)
                return
            try:
                url = self.page.url
            except Exception:
                url = last_url
            if url and url != last_url:
                last_url = url
                deadline = min(time.monotonic() + budget, hard_deadline)
            await asyncio.sleep(step)
        if best == 0:
            # Last resort: the site may render results after a scroll.
            try:
                await self.page.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
                await asyncio.sleep(1.0)
                await self.page.evaluate("() => window.scrollTo(0, 0)")
            except Exception:
                pass

    async def _probe_light(self, query: str) -> dict[str, Any]:
        """The cheap count-only probe, with a hard time limit.

        A page whose main thread is stuck would otherwise make one poll
        take the whole budget.
        """
        data = await self.evaluate(
            "(q) => (window.__mfSearchCount ? window.__mfSearchCount(q) : null)",
            query,
            timeout=2.0,
        )
        return data or {}

    # ------------------------------------------------------------------ #
    # results
    # ------------------------------------------------------------------ #

    async def collect_results(
        self, query: str, *, limit: int = 30, max_age: float = 2.5
    ) -> list[SearchResult]:
        # A full probe that just ran is still valid - re-running it is one
        # of the most expensive steps in the whole pipeline.
        probe = self._cached_probe(query, max_age=max_age)
        if probe is None:
            probe = await self.probe(query)
        raw = probe.get("results") or []
        # Results rendered inside a frame (same-origin widgets, SPA
        # sub-applications) are invisible to the main-frame probe:
        # when the main frame has nothing plausible, probe frames too.
        if not raw or max((float(r.get("sim") or 0) for r in raw), default=0) < 0.25:
            try:
                for _fr in list(self.page.frames)[1:]:
                    try:
                        _fd = await _fr.evaluate(
                            "(q) => window.__mfSearchProbe ? window.__mfSearchProbe(q, false) : null", query
                        )
                    except Exception:
                        continue
                    for _r in ((_fd or {}).get("results") or []):
                        if _r.get("url"):
                            raw.append(_r)
            except Exception:
                pass
        container = probe.get("container", "")
        site = self.domain or url_domain(self.page.url)

        results: list[SearchResult] = []
        for item in raw:
            url = item.get("url") or ""
            if not url:
                continue
            title = item.get("title") or ""
            snippet = item.get("snippet") or ""
            scored = score_result(
                query,
                title=title,
                snippet=snippet,
                url=url,
                position=len(results),
                site_domain=site,
            )
            results.append(
                SearchResult(
                    url=url,
                    title=title,
                    snippet=snippet,
                    position=len(results),
                    score=scored.score,
                    reasons=scored.reasons,
                    container=container,
                    thumbnail=item.get("thumbnail") or None,
                )
            )

        # Same URL can appear twice (thumbnail link + title link).
        # Same URL can appear twice (thumbnail link + title link):
        # keep whichever entry scored better (clean title beats the
        # mashed badge text of its duplicate).
        _by_url: dict[str, SearchResult] = {}
        for r in results:
            key = r.url.split("#")[0]
            if key not in _by_url or r.score > _by_url[key].score:
                _by_url[key] = r
        deduped: list[SearchResult] = list(_by_url.values())

        deduped.sort(key=lambda r: -r.score)
        for i, r in enumerate(deduped):
            r.position = i
        return deduped[:limit]

    # ------------------------------------------------------------------ #
    # clicking
    # ------------------------------------------------------------------ #

    async def click_result(
        self, result: SearchResult, *, timeout_ms: int = 30_000
    ) -> Page:
        """Click a result and return the page that ends up showing it.

        ``timeout_ms`` bounds the direct-navigation fallback, so a slow
        site cannot eat the whole run's budget.
        """
        context = self.page.context
        new_pages: list[Page] = []

        def _on_page(page: Page) -> None:
            new_pages.append(page)

        context.on("page", _on_page)
        try:
            clicked = False
            # 1. In-page click (pierces shadow DOM, including closed roots).
            try:
                clicked = bool(
                    await self.page.evaluate(
                        "(u) => window.__mfClickUrl ? window.__mfClickUrl(u) : false",
                        result.url,
                    )
                )
            except Exception:
                clicked = False

            # 2. Playwright locator fallback (pierces open shadow roots).
            if not clicked and result.container:
                try:
                    locator = self.page.locator(f"{result.container} a").filter(has_text=result.title[:60]) if result.title else None
                    if locator and await locator.count() > 0:
                        await locator.first.click(timeout=5000)
                        clicked = True
                except Exception:
                    pass

            if not clicked:
                try:
                    await self.page.goto(
                        result.url,
                        wait_until="domcontentloaded",
                        timeout=max(5000, timeout_ms),
                    )
                    clicked = True
                except Exception:
                    pass

            # Give the navigation a moment to start; the caller settles the
            # destination page properly afterwards.
            await asyncio.sleep(0.7)
        finally:
            try:
                context.remove_listener("page", _on_page)
            except Exception:
                pass

        if new_pages:
            page = new_pages[-1]
            try:
                await page.wait_for_load_state("domcontentloaded", timeout=10_000)
            except Exception:
                pass
            return page

        # Same-tab navigation: follow it.
        try:
            await self.page.wait_for_load_state("domcontentloaded", timeout=10_000)
        except Exception:
            pass
        return self.page


def re_search(value: str) -> bool:
    """Does this URL/action look like a search endpoint?"""
    low = (value or "").lower()
    return any(
        token in low
        for token in (
            "search", "buscar", "suche", "suchen", "recherche", "cerca",
            "ricerca", "find", "q=", "query=", "keyword", "поиск", "搜索", "検索",
        )
    )


def _is_typeable(candidate: dict[str, Any]) -> bool:
    """Can this element actually receive typed text?

    A <button> - even one labelled "Search" - is a trigger, not a field.
    The probe marks the real text fields explicitly; older payloads fall
    back to inspecting the tag.
    """
    if "typeable" in candidate:
        return bool(candidate.get("typeable"))
    tag = (candidate.get("tag") or "").lower()
    return tag in ("input", "textarea")


def _to_search_input(candidate: dict[str, Any]) -> SearchInput:
    return SearchInput(
        selector=candidate.get("selector", ""),
        tag=candidate.get("tag", "input"),
        input_type=candidate.get("type", ""),
        name=candidate.get("name", ""),
        placeholder=candidate.get("placeholder", ""),
        aria_label=candidate.get("ariaLabel", ""),
        score=candidate.get("score", 0.0),
        visible=True,
        in_search_form=bool(candidate.get("formAction")),
        form_action=candidate.get("formAction", ""),
        notes=candidate.get("reasons", []),
    )


__all__ = ["SearchDriver", "INPUT_SCORE_THRESHOLD", "SEARCH_PARAM_NAMES"]
