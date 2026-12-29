"""Embedded-build Playwright stub.

The standalone APK has no Chromium (Playwright's browser bundle is
~700MB and glibc-based, so it cannot ship inside an APK).  This stub
satisfies the engine's imports; attempting to launch a browser raises
RuntimeError, which the pipeline's browserless path handles by
running HTTP/API tiers only.
"""

__all__ = ["async_api"]
__mf_embedded_stub__ = True
