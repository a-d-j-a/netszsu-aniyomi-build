"""Optional site profiles.

A profile is *user configuration*, not code.  mediafinder works fully without
one - the heuristics discover everything at runtime - but a profile lets you
pin behaviour for a specific site when you want determinism.

    {
      "name": "example",
      "search_url": "https://example.com/search?q={query}",
      "search_input": "input[name='q']",
      "result_links": "article a[href]",
      "result_title": "h3",
      "exclude": ["/forum/"],
      "include": ["/video/"],
      "min_score": 0.25,
      "headers": {"X-Foo": "bar"}
    }
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class SiteProfile:
    name: str = ""
    search_url: str | None = None
    search_input: str | None = None
    search_button: str | None = None
    result_links: str | None = None
    result_title: str | None = None
    result_container: str | None = None
    wait_selector: str | None = None
    include: list[str] = field(default_factory=list)
    exclude: list[str] = field(default_factory=list)
    min_score: float = 0.0
    headers: dict[str, str] = field(default_factory=dict)
    # Extra arbitrary settings are preserved for forward compatibility.
    extra: dict[str, Any] = field(default_factory=dict)

    # ------------------------------------------------------------------ #

    @classmethod
    def load(cls, path: str | Path) -> "SiteProfile":
        path = Path(path).expanduser()
        text = path.read_text(encoding="utf-8")
        data: Any
        if path.suffix.lower() in (".yaml", ".yml"):
            try:
                import yaml  # type: ignore
            except ImportError as exc:
                raise RuntimeError(
                    "YAML profiles need PyYAML (pip install mediafinder[yaml]); "
                    "use a .json profile instead"
                ) from exc
            data = yaml.safe_load(text)
        else:
            data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError(f"profile {path} must contain an object")
        return cls.from_dict(data)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SiteProfile":
        known = {
            "name", "search_url", "search_input", "search_button", "result_links",
            "result_title", "result_container", "wait_selector", "include", "exclude",
            "min_score", "headers",
        }
        return cls(
            name=data.get("name", ""),
            search_url=data.get("search_url"),
            search_input=data.get("search_input"),
            search_button=data.get("search_button"),
            result_links=data.get("result_links"),
            result_title=data.get("result_title"),
            result_container=data.get("result_container"),
            wait_selector=data.get("wait_selector"),
            include=list(data.get("include", []) or []),
            exclude=list(data.get("exclude", []) or []),
            min_score=float(data.get("min_score", 0.0) or 0.0),
            headers=dict(data.get("headers", {}) or {}),
            extra={k: v for k, v in data.items() if k not in known},
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "search_url": self.search_url,
            "search_input": self.search_input,
            "search_button": self.search_button,
            "result_links": self.result_links,
            "result_title": self.result_title,
            "result_container": self.result_container,
            "wait_selector": self.wait_selector,
            "include": self.include,
            "exclude": self.exclude,
            "min_score": self.min_score,
            "headers": self.headers,
            **self.extra,
        }

    def save(self, path: str | Path) -> Path:
        path = Path(path).expanduser()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8")
        return path

    # ------------------------------------------------------------------ #

    def search_url_for(self, query: str) -> str | None:
        if not self.search_url:
            return None
        from urllib.parse import quote

        return self.search_url.replace("{query}", quote(query)).replace("%s", quote(query))

    def allows(self, url: str, title: str = "") -> bool:
        for pattern in self.exclude:
            try:
                if re.search(pattern, url, re.I):
                    return False
            except re.error:
                if pattern.lower() in url.lower():
                    return False
        if self.include:
            for pattern in self.include:
                try:
                    if re.search(pattern, url, re.I) or re.search(pattern, title, re.I):
                        return True
                except re.error:
                    if pattern.lower() in url.lower() or pattern.lower() in title.lower():
                        return True
            return False
        return True


__all__ = ["SiteProfile"]
