"""mediafinder - dynamic, site-agnostic media URL discovery.

The whole package is built on one principle: *don't guess the site's markup,
observe what the site actually does*.  Every discovery mechanism here is
site-agnostic:

* network observation  (what URLs does the browser actually request?)
* DOM observation      (media elements, shadow roots, srcdoc, data-* attributes)
* structured data      (JSON-LD VideoObject, OpenGraph, twitter:player)
* runtime API probes   (hls.js, dash.js, Shaka, JW Player, Video.js, ...)
* inline-code mining   (manifest URLs embedded in inline <script> blocks)
* self-discovery       (the search box and results list are found by scoring,
                        not by hardcoded selectors)

Nothing in this package contains a site-specific selector.
"""

from .models import (
    Extraction,
    MediaCandidate,
    MediaKind,
    SearchInput,
    SearchResult,
)

__version__ = "1.0.0"
__all__ = [
    "Extraction",
    "MediaCandidate",
    "MediaKind",
    "SearchInput",
    "SearchResult",
    "__version__",
]
