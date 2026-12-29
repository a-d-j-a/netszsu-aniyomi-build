"""A self-contained HTML report.

Useful when you want to hand the findings to somebody else, or to inspect
the request headers that a particular stream needs.
"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

_CSS = """
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin:0; padding:2rem; background:#0d0f14; color:#e6e8ee;
       font:15px/1.55 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
h1 { font-size:1.5rem; margin:0 0 .25rem; }
h2 { font-size:1.05rem; margin:2rem 0 .75rem; color:#9aa4bf; text-transform:uppercase;
     letter-spacing:.08em; font-size:.78rem; }
.sub { color:#79839b; margin-bottom:1.5rem; }
table { width:100%; border-collapse:collapse; font-size:.88rem; }
th { text-align:left; color:#79839b; font-weight:600; padding:.45rem .6rem;
     border-bottom:1px solid #232838; font-size:.74rem; text-transform:uppercase; }
td { padding:.5rem .6rem; border-bottom:1px solid #171b26; vertical-align:top; }
tr:hover td { background:#131722; }
code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.8rem;
       word-break:break-all; color:#8fd3ff; }
.tag { display:inline-block; padding:.1rem .45rem; border-radius:4px; font-size:.68rem;
       font-weight:700; letter-spacing:.04em; text-transform:uppercase; }
.m3u8 { background:#1d3b2a; color:#7ee2a8; } .mp4 { background:#2a2f45; color:#a9b6ff; }
.mpd { background:#3a2a1d; color:#ffc48a; } .unknown { background:#242833; color:#8790a5; }
.embed,.iframe { background:#3a1d38; color:#ff9fe0; } .subtitle,.audio { background:#1d3340; color:#7fd6ff; }
.meta { color:#79839b; font-size:.76rem; margin-top:.2rem; }
.best { border:1px solid #2d6a4a; border-radius:10px; padding:1rem 1.1rem; background:#101a15; }
.best code { color:#b9f6cf; font-size:.86rem; }
pre { background:#0a0c11; border:1px solid #1c2130; border-radius:8px; padding:.9rem;
      overflow:auto; font-size:.76rem; color:#aeb6c8; }
button { background:#1d2434; color:#cfe0ff; border:1px solid #2c3549; border-radius:6px;
         padding:.3rem .7rem; cursor:pointer; font-size:.75rem; }
button:hover { background:#263049; }
.score { color:#ffc48a; font-variant-numeric:tabular-nums; }
"""


def _tag(kind: str) -> str:
    return f'<span class="tag {html.escape(kind)}">{html.escape(kind)}</span>'


def write_report(report: dict[str, Any], path: str | Path) -> Path:
    """Render a report dictionary to a standalone HTML file."""
    path = Path(path).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)

    best = report.get("best") or {}
    candidates = report.get("candidates") or []
    results = report.get("results") or []

    rows = []
    for candidate in candidates[:80]:
        sources = ", ".join(candidate.get("sources") or [])
        quality = candidate.get("quality") or ""
        rows.append(
            "<tr>"
            f"<td>{_tag(candidate.get('kind', 'unknown'))}</td>"
            f"<td class='score'>{candidate.get('confidence', 0):.2f}</td>"
            f"<td>{html.escape(str(quality))}</td>"
            f"<td><code>{html.escape(candidate.get('url', ''))}</code>"
            f"<div class='meta'>{html.escape(sources)}</div></td>"
            "</tr>"
        )

    result_rows = []
    for item in results[:40]:
        result_rows.append(
            "<tr>"
            f"<td class='score'>{item.get('score', 0):.2f}</td>"
            f"<td>{html.escape(item.get('title', ''))}</td>"
            f"<td><code>{html.escape(item.get('url', ''))}</code></td>"
            "</tr>"
        )

    timing_rows = []
    timings = report.get("timings") or {}
    for name, seconds in sorted(
        timings.items(), key=lambda kv: -float(kv[1] or 0)
    ):
        timing_rows.append(
            "<tr>"
            f"<td>{html.escape(str(name))}</td>"
            f"<td class='score'>{float(seconds or 0):.2f}</td>"
            "</tr>"
        )

    best_block = ""
    if best:
        ctx = best.get("ctx") or {}
        headers = ctx.get("headers") or {}
        best_block = (
            "<div class='best'>"
            f"<div>{_tag(best.get('kind', 'unknown'))} "
            f"<strong>{html.escape(str(best.get('quality') or 'unknown quality'))}</strong></div>"
            f"<div><code>{html.escape(best.get('url', ''))}</code></div>"
            f"<div class='meta'>referer: {html.escape(str(ctx.get('referer', '')))}</div>"
            "</div>"
        )

    page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>mediafinder report - {html.escape(str(report.get('query', '')))}</title>
<style>{_CSS}</style></head><body>
<h1>mediafinder report</h1>
<div class="sub">query <code>{html.escape(str(report.get('query', '')))}</code>
 &middot; site {html.escape(str(report.get('site', '')))}
 &middot; {report.get('elapsed', 0)}s</div>

<h2>Best</h2>
{best_block or '<div class="meta">no candidate resolved</div>'}

<h2>Search results</h2>
<table><thead><tr><th>score</th><th>title</th><th>url</th></tr></thead>
<tbody>{''.join(result_rows) or '<tr><td colspan="3" class="meta">none</td></tr>'}</tbody></table>

<h2>Media candidates ({len(candidates)})</h2>
<table><thead><tr><th>kind</th><th>conf</th><th>quality</th><th>url / sources</th></tr></thead>
<tbody>{''.join(rows) or '<tr><td colspan="4" class="meta">none</td></tr>'}</tbody></table>

<h2>Timing</h2>
<table><thead><tr><th>phase</th><th>seconds</th></tr></thead>
<tbody>{''.join(timing_rows) or '<tr><td colspan="2" class="meta">none</td></tr>'}</tbody></table>

<h2>Request headers for the best candidate</h2>
<pre>{html.escape(json.dumps(best.get('ctx') or {}, indent=2))}</pre>

<p><button onclick="navigator.clipboard.writeText(document.querySelector('.best code')?.textContent||'')">
copy best URL</button></p>
</body></html>
"""
    path.write_text(page, encoding="utf-8")
    return path


__all__ = ["write_report"]
