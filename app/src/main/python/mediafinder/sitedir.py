"""Import a list of sites from an HTML directory.

This is deliberately generic: any page whose links carry ``data-link`` or
plain ``href`` values can be imported.  The importer never visits the sites
it finds - it just records them so the user can choose where to point the
engine.
"""

from __future__ import annotations

import html as html_module
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .http import fetch
from .util import is_noise_host

_LINK_RE = re.compile(r'<a\b[^>]*?data-link="([^"]+)"[^>]*>(.*?)</a>', re.I | re.S)
_PLAIN_RE = re.compile(r'<a\b[^>]*?href="(https?://[^"]+)"[^>]*>(.*?)</a>', re.I | re.S)
_TAG_RE = re.compile(r"<[^>]+>")


@dataclass
class SiteEntry:
    name: str
    url: str
    host: str = ""
    category: str = ""


def _title(fragment: str) -> str:
    text = _TAG_RE.sub(" ", fragment)
    text = html_module.unescape(text)
    return re.sub(r"\s+", " ", text).strip()[:80]


def _section_slice(page: str, sections: list[str]) -> str:
    """Keep only the named sections of a directory page.

    Directories such as everythingmoe group entries under explicit section
    ids (sec-anime, sec-manga, ...).  If none of the requested ids exist we
    return the whole page, so generic directories still work.
    """
    pieces: list[str] = []
    for section in sections:
        marker = f'id="{section}"'
        start = page.find(marker)
        if start < 0:
            continue
        tail = page[start + len(marker):]
        next_section = re.search(r'id="sec-[^"]+"', tail)
        end = start + len(marker) + next_section.start() if next_section else len(page)
        pieces.append(page[start:end])
    return "\n".join(pieces) if pieces else page


def parse_directory(
    page: str, *, base: str = "", sections: list[str] | None = None
) -> list[SiteEntry]:
    """Extract site entries from a directory page."""
    if sections:
        page = _section_slice(page, sections)
    out: list[SiteEntry] = []
    seen: set[str] = set()
    base_host = urlsplit(base).netloc.lower() if base else ""

    def add(url: str, title: str) -> None:
        url = html_module.unescape(url.strip())
        if url.startswith("//"):
            url = "https:" + url
        if not url.startswith(("http://", "https://")):
            return
        host = urlsplit(url).netloc.lower()
        if not host or host in seen:
            return
        # The directory's own pages (and any subdomains of it) are
        # navigation, not entries; ad/social/code-host widgets are
        # never stream sites either.  Without this, the first entries
        # of a directory import are its header links.
        if base_host and (host == base_host or host.endswith("." + base_host)):
            return
        if is_noise_host(url):
            return
        seen.add(host)
        out.append(SiteEntry(name=title or host, url=url, host=host, category="anime"))

    for pattern in (_LINK_RE, _PLAIN_RE):
        for match in pattern.finditer(page):
            add(match.group(1), _title(match.group(2)))
        if out:
            break
    return out


async def fetch_directory(
    url: str, *, timeout: float = 25.0, sections: list[str] | None = None
) -> list[SiteEntry]:
    response = await fetch(url, timeout=timeout)
    if not response.ok:
        raise RuntimeError(f"HTTP {response.status} fetching {url}")
    return parse_directory(response.text(), base=response.url, sections=sections)


# Sections of everythingmoe.com that are actually anime.
ANIME_SECTIONS = ["sec-anime", "sec-donghua"]


def _seed_from_assets(target: Path, name: str) -> None:
    """First run on a fresh install (embedded APK): the cache store is
    empty, so seed it from the bundled assets copy when present."""
    try:
        if target.is_file():
            return
        seed = Path(__file__).resolve().parent / "assets" / name
        if seed.is_file():
            target.write_bytes(seed.read_bytes())
    except Exception:
        pass


def store_path(mode: str = "anime") -> Path:
    """Per-mode site store: anime sites and live-action sites are
    different directories serving different catalogues, so they are
    kept in separate files and never searched interchangeably."""
    path = Path.home() / ".cache" / "mediafinder"
    path.mkdir(parents=True, exist_ok=True)
    name = "sites-live.json" if str(mode).lower() == "live" else "sites.json"
    target = path / name
    _seed_from_assets(target, name)
    return target


def load_sites(mode: str = "anime") -> list[dict[str, Any]]:
    try:
        data = json.loads(store_path(mode).read_text(encoding="utf-8"))
    except Exception:
        return []
    items = data.get("sites") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    return [item for item in items if isinstance(item, dict) and item.get("url")]


def save_sites(sites: list[dict[str, Any]], mode: str = "anime") -> list[dict[str, Any]]:
    unique: dict[str, dict[str, Any]] = {}
    for item in sites:
        url = str(item.get("url") or "")
        if url.startswith(("http://", "https://")):
            unique[urlsplit(url).netloc.lower()] = item
    out = list(unique.values())
    store_path(mode).write_text(
        json.dumps({"sites": out}, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return out


__all__ = [
    "SiteEntry", "parse_directory", "fetch_directory", "load_sites",
    "save_sites", "ANIME_SECTIONS",
]
