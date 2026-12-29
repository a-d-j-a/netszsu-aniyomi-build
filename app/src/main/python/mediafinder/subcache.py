"""Server-side cache of subtitle bodies captured by the browser.

Several subtitle CDNs bind file URLs to the browser session that
generated them: replaying the captured headers from the proxy earns a
403 no matter the header set.  But the engine's own browser already
*fetched* those files during the run (the network recorder keeps small
VTT/SRT bodies), so the engine stores them here and the player reads
them back from the local server instead of the CDN.
"""

from __future__ import annotations

import hashlib
import threading
import time

_TTL = 1800.0
_MAX = 300
_lock = threading.Lock()
_store: dict[str, tuple[bytes, str, float]] = {}


def key_for(url: str) -> str:
    return hashlib.md5(url.encode("utf-8")).hexdigest()


def store(url: str, body: bytes, content_type: str = "text/vtt") -> str:
    """Cache a subtitle body under its source URL; returns the local URL."""
    key = key_for(url)
    with _lock:
        _store[key] = (body, content_type or "text/vtt", time.time())
        if len(_store) > _MAX:
            oldest = sorted(_store.items(), key=lambda kv: kv[1][2])[: len(_store) - _MAX]
            for old_key, _ in oldest:
                _store.pop(old_key, None)
    return f"/api/subcache/{key}"


def fetch(key: str) -> tuple[bytes, str] | None:
    with _lock:
        entry = _store.get(key)
        if entry is None:
            return None
        body, content_type, ts = entry
        if time.time() - ts > _TTL:
            _store.pop(key, None)
            return None
        return body, content_type
