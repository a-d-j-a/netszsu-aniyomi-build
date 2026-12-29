"""Stub replacements for playwright.async_api (embedded build).

Only names the engine imports are provided.  Launching a browser
raises RuntimeError; the pipeline catches it and runs browserless.
"""

from __future__ import annotations


class Browser:
    pass


class BrowserContext:
    pass


class Frame:
    pass


class Page:
    pass


class Playwright:
    pass


class Request:
    pass


class Response:
    pass


class _Chromium:
    async def launch(self, *args, **kwargs):
        raise RuntimeError("Playwright Chromium is unavailable in the embedded build")

    async def launch_persistent_context(self, *args, **kwargs):
        raise RuntimeError("Playwright Chromium is unavailable in the embedded build")


class _PlaywrightImpl(Playwright):
    def __init__(self):
        self.chromium = _Chromium()


class _AsyncPlaywright:
    async def __aenter__(self):
        return _PlaywrightImpl()

    async def __aexit__(self, *exc):
        return False

    async def start(self):
        return _PlaywrightImpl()

    async def stop(self):
        return None


def async_playwright():
    return _AsyncPlaywright()
