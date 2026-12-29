"""VM-browser extraction (copied api-catcher VM under ``vm/``).

The VM files (vmbrowser.js / vmdom.js / vmnet.js / streamfind.js) are
copied verbatim from api-catcher; ``vm/vmextract.js`` is our thin
driver glue around them.  It loads a page/embed in the VM browser,
lets the page's own JS mint tokens / call source APIs, and harvests
media URLs from captured network activity — milliseconds-to-seconds
instead of a full Chromium boot.

The VM's network layer tunnels through a local capture proxy
(default 127.0.0.1:8888, api-catcher's proxy), which several
Cloudflare-gated origins require.  When that proxy (or node, or the
driver) is unavailable we return [] immediately — callers fail open
to the existing browser/HTTP paths at ~zero cost.

Kill-switch: ``MF_VM_DISABLE=1``.  Proxy port: ``MF_VM_PROXY``.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
from pathlib import Path
from typing import Any

_VM_DIR = Path(__file__).resolve().parent / "vm"
_DRIVER = _VM_DIR / "vmextract.js"
_PROXY_PORT = int(os.environ.get("MF_VM_PROXY", "8888") or "8888")


def _node() -> str | None:
    found = shutil.which("node")
    if found:
        return found
    for cand in (
        "/data/data/com.termux/files/usr/bin/node",
        str(Path.home() / "usr" / "bin" / "node"),
        str(Path.home() / ".local" / "bin" / "node"),
    ):
        if Path(cand).is_file():
            return cand
    return None


def vm_available() -> bool:
    return (
        not os.environ.get("MF_VM_DISABLE")
        and _DRIVER.is_file()
        and _node() is not None
    )


async def _proxy_up(port: int) -> bool:
    try:
        _r, w = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", port), timeout=1.2
        )
        try:
            w.close()
        except Exception:
            pass
        return True
    except Exception:
        return False


async def vm_resolve(url: str, timeout: float = 28.0) -> dict[str, list[dict[str, Any]]]:
    """Run the VM driver against ``url``.

    Returns {"candidates": [{url, via}, ...], "subtitles": [...], "traffic": [...]}.
    """
    empty: dict[str, list[dict[str, Any]]] = {"candidates": [], "subtitles": [], "traffic": []}
    if not url or not vm_available():
        return empty
    if not await _proxy_up(_PROXY_PORT):
        return empty
    node = _node()
    if node is None:
        return empty
    env = dict(os.environ)
    env["MF_VM_PROXY"] = str(_PROXY_PORT)
    env["MF_VM_TIMEOUT_MS"] = str(int(timeout * 1000))
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            node, str(_DRIVER), url,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        out, _err = await asyncio.wait_for(proc.communicate(), timeout=timeout + 20)
    except Exception:
        if proc is not None:
            try:
                proc.kill()
            except Exception:
                pass
        return empty
    text = (out or b"").decode("utf-8", "replace")
    for line in reversed(text.splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            data = json.loads(line)
        except Exception:
            continue
        cands = data.get("candidates") or []
        subs = data.get("subtitles") or []
        return {
            "candidates": [
                {"url": c["url"], "via": c.get("via") or "vm"}
                for c in cands
                if isinstance(c, dict) and str(c.get("url") or "").startswith(("http://", "https://"))
            ],
            "subtitles": [
                {"url": s["url"], "label": s.get("label") or "", "lang": s.get("lang") or ""}
                for s in subs
                if isinstance(s, dict) and str(s.get("url") or "").startswith(("http://", "https://"))
            ],
            "traffic": [
                {"url": t.get("url") or "", "method": t.get("method") or "GET",
                 "status": t.get("status") or 0, "contentType": t.get("contentType") or "",
                 "postData": t.get("postData") or "", "body": t.get("body") or ""}
                for t in (data.get("traffic") or [])
                if isinstance(t, dict) and str(t.get("url") or "").startswith(("http://", "https://"))
            ],
        }
    return empty


async def vm_learn(page_url: str, query: str, chosen_title: str = "",
                   cand_urls: list[str] | None = None, embed_urls: list[str] | None = None,
                   timeout: float = 75.0, host_override: str = "") -> bool:
    """Learn a replayable adapter from one VM browser run.

    The VM executes the page's own JS through the capture proxy; its
    API traffic (recorded at the NetLayer boundary by vmextract) is
    fed to apilearn exactly like Playwright recorder traffic, and
    only persists after plain-HTTPS replay validation.  Intended for
    the dacify/Flying-Colors class of sites where the VM is the
    reaching mechanism — not as a general wall bypass.
    """
    if not page_url or not query:
        return False
    out = await vm_resolve(page_url, timeout=timeout)
    traffic = out.get("traffic") or []
    if not traffic:
        return False
    from . import apilearn as _apilearn
    from .util import url_domain

    # The learned entry keys to the SITE being searched, not the
    # embed host the VM happened to load (dacify -> vidrift embed).
    host = host_override or url_domain(page_url)
    if not host:
        return False
    bodies = []
    requests = []
    for t in traffic:
        req = {"url": t["url"], "method": t["method"], "post_data": t.get("postData") or "",
               "content_type": "", "resource_type": "fetch"}
        requests.append(req)
        bodies.append({"url": t["url"], "status": t.get("status") or 0,
                       "content_type": t.get("contentType") or "",
                       "body": (t.get("body") or "").encode("utf-8", "replace")[:400_000],
                       "request": req})
    print(f"[vmengine] vm_learn {host}: {len(traffic)} traffic records", flush=True)
    snap = {
        "host": host, "query": query, "chosen_url": page_url,
        "chosen_title": chosen_title, "page_url": page_url,
        "bodies": bodies, "requests": requests,
        "cand_urls": list(cand_urls or []), "embed_urls": list(embed_urls or []),
    }
    try:
        _ok = await _apilearn.learn_async(snap)
        print(f"[vmengine] vm_learn {host}: learned={_ok}", flush=True)
        return _ok
    except Exception:
        return False
