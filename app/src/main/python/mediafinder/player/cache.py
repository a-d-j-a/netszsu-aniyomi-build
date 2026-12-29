"""A tiny TTL cache for engine results.

Signed CDN URLs expire within a minute or two, so a cached result is only
useful for a short while - but that is exactly the window in which a user
tries the same query twice, switches tabs, or presses "Play" again after
the player asked for a refresh.  Serving the cached answer turns a 30
second search into an instant one.

The cache is deliberately simple: a dictionary, a timestamp and a lock.
"""

from __future__ import annotations

import threading
import time
from typing import Any, Hashable


class TTLCache:
    """Thread-safe cache with a per-entry lifetime."""

    def __init__(self, *, ttl: float = 40.0, max_entries: int = 128) -> None:
        self.ttl = ttl
        self.max_entries = max_entries
        self._entries: dict[Hashable, tuple[float, Any]] = {}
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    def get(self, key: Hashable) -> Any | None:
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                self.misses += 1
                return None
            stamp, value = entry
            if (time.monotonic() - stamp) > self.ttl:
                self._entries.pop(key, None)
                self.misses += 1
                return None
            self.hits += 1
            return value

    def set(self, key: Hashable, value: Any) -> None:
        with self._lock:
            if len(self._entries) >= self.max_entries:
                self._evict_locked()
            self._entries[key] = (time.monotonic(), value)

    def _evict_locked(self) -> None:
        """Drop the oldest entries until there is room again."""
        now = time.monotonic()
        stale = [k for k, (stamp, _v) in self._entries.items() if (now - stamp) > self.ttl]
        for key in stale:
            self._entries.pop(key, None)
        if len(self._entries) >= self.max_entries:
            ordered = sorted(self._entries.items(), key=lambda kv: kv[1][0])
            for key, _value in ordered[: max(1, len(ordered) // 4)]:
                self._entries.pop(key, None)

    def invalidate(self, key: Hashable) -> None:
        with self._lock:
            self._entries.pop(key, None)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "entries": len(self._entries),
                "hits": self.hits,
                "misses": self.misses,
                "ttl": self.ttl,
            }


def make_key(*parts: Any) -> tuple:
    """A hashable cache key from arbitrary values."""
    key: list[Any] = []
    for part in parts:
        if part is None:
            key.append("")
        elif isinstance(part, (str, int, float, bool)):
            key.append(part)
        else:
            key.append(str(part))
    return tuple(key)


__all__ = ["TTLCache", "make_key"]
