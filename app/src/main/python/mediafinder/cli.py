"""Command line interface."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys

from . import __version__
from .models import MediaCandidate, MediaKind
from .pipeline import MediaFinder, Options, RunResult
from .profile import SiteProfile

BANNER = r"""
 __  __       __ _ _           _
|  \/  | ___ |  _| | ___ ___ | |_ ___  _ __
| |\/| |/ _ \| |_| |/ __/ _ \| __/ _ \| '__|
| |  | |  __/|  _| | (_| (_) | ||  __/| |
|_|  |_|\___|_| |_|\___\___/ \__\___|_|

 dynamic media finder - no site-specific code required
"""


def _c(text: str, code: str) -> str:
    if not sys.stdout.isatty():
        return text
    return f"\033[{code}m{text}\033[0m"


def _dim(text: str) -> str:
    return _c(text, "2")


def _bold(text: str) -> str:
    return _c(text, "1")


def _green(text: str) -> str:
    return _c(text, "32")


def _yellow(text: str) -> str:
    return _c(text, "33")


def _cyan(text: str) -> str:
    return _c(text, "36")


def print_candidates(candidates: list[MediaCandidate], limit: int = 25) -> None:
    if not candidates:
        print(_dim("  (no media candidates found)"))
        return
    for candidate in candidates[:limit]:
        quality = f" {candidate.quality}" if candidate.quality else ""
        size = ""
        if candidate.size:
            size = f"  {_dim(f'{candidate.size/1_048_576:.1f} MiB')}"
        print(
            f"  {_green(candidate.summary())}{size}  {candidate.url}"
        )
        print(f"      {_dim('source=' + candidate.source)}")
    if len(candidates) > limit:
        print(_dim(f"  ... and {len(candidates) - limit} more"))


def print_result(result: RunResult) -> None:
    print()
    print(_bold("── results " + "─" * 52))
    for item in result.results[:8]:
        mark = _green("->") if result.chosen and item.url == result.chosen.url else "  "
        print(f" {mark} {item.score:5.2f}  {item.title[:64]}")
        print(f"      {_dim(item.url[:110])}")
        if item.reasons:
            print(f"      {_dim(', '.join(item.reasons[:6]))}")

    if result.page_url:
        print()
        print(_bold("page: ") + result.page_url)

    print()
    print(_bold("── media candidates " + "─" * 44))
    print_candidates(result.candidates)

    if result.best:
        print()
        print(_bold("── best " + "─" * 54))
        print(f"  kind      : {result.best.kind.value}")
        print(f"  quality   : {result.best.quality or 'unknown'}")
        print(f"  url       : {result.best.url}")
        if result.best.ctx.referer:
            print(f"  referer   : {result.best.ctx.referer}")
        if result.best.ctx.cookies:
            print(f"  cookies   : {', '.join(list(result.best.ctx.cookies)[:6])}")
        if result.best.meta:
            interesting = {
                k: v
                for k, v in result.best.meta.items()
                if k in ("variants", "segments", "duration", "encrypted", "variant_count", "selected", "codecs", "bandwidth")
            }
            if interesting:
                print(f"  meta      : {json.dumps(interesting, default=str)[:220]}")

    for download in result.downloads:
        print()
        print(_green("downloaded: ") + download["path"])
        print(f"  method    : {download['method']}  bytes: {download.get('bytes', 0)}")

    if result.notes:
        print()
        for note in result.notes:
            print(_dim("note: " + note))
    print()
    print(_dim(f"completed in {result.elapsed:.1f}s"))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mediafinder",
        description="Dynamically discover media URLs from any site: search, pick the right result, extract mp4/m3u8/mpd/embed.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
examples:
  mediafinder search --site https://example.com --query "the matrix" --download
  mediafinder search --site https://example.com --query "the matrix" --json out.json
  mediafinder extract --url https://example.com/watch/123 --download -o /tmp/vids
  mediafinder search --site https://example.com --query "x" --profile site.json
  mediafinder probe --url https://example.com/search?q=test
""",
    )
    parser.add_argument("--version", action="version", version=f"mediafinder {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p: argparse.ArgumentParser, *, with_target: bool = True) -> None:
        if with_target:
            p.add_argument("--site", help="site to search on")
            p.add_argument("--url", help="direct URL (skip search)")
            p.add_argument("--query", "-q", help="search query")
        p.add_argument("--profile", help="JSON/YAML site profile")
        p.add_argument("--download", action="store_true", help="download the result")
        p.add_argument("--out", "-o", default=".", help="download directory")
        p.add_argument("--max-height", type=int, default=None, help="maximum quality height (e.g. 1080)")
        p.add_argument("--prefer", default=None, help="preferred quality label (e.g. 720p)")
        p.add_argument("--format", default="any", choices=["mp4", "m3u8", "mpd", "embed", "any"],
                       help="only consider this kind of media")
        p.add_argument("--episodes", action="store_true",
                       help="enumerate every episode stream of the selected title")
        p.add_argument("--dry-run", action="store_true", help="discover only, never download")
        p.add_argument("--report", default=None, help="write a standalone HTML report")
        p.add_argument("--cookies", default=None, help="load cookies from a JSON file (bypasses bot walls)")
        p.add_argument("--export-cookies", default=None, help="save the session cookies to a JSON file")
        p.add_argument("--headful", action="store_true", help="show the browser window")
        p.add_argument("--proxy", default=None, help="proxy server URL")
        p.add_argument("--locale", default="en-US", help="browser locale")
        p.add_argument("--timeout", type=int, default=45_000, help="navigation timeout (ms)")
        p.add_argument("--json", dest="dump_json", default=None, help="write a JSON report")
        p.add_argument("--debug-probe", default=None, help="write raw DOM probe dumps to this directory")
        p.add_argument("--no-embed-follow", action="store_true", help="do not open embedded players")
        # The interactive app runs in fast mode.  Use the same default here
        # so a CLI search and a UI search are directly comparable.
        p.add_argument("--fast", action="store_true", help="fast search (default)")
        p.add_argument(
            "--thorough",
            action="store_true",
            help="slower, deeper search (a larger budget and more waits)",
        )
        p.add_argument(
            "--max-seconds",
            type=float,
            default=None,
            help="wall-clock ceiling for the whole run (default 120s fast / 300s thorough)",
        )
        p.add_argument("--verbose", "-v", action="store_true")

    p_search = sub.add_parser("search", help="search a site and extract media")
    common(p_search)

    p_extract = sub.add_parser("extract", help="extract media from a URL")
    common(p_extract, with_target=False)
    p_extract.add_argument("--url", required=True, help="page URL")

    p_probe = sub.add_parser("probe", help="diagnostics: show the discovered search box and results")
    common(p_probe, with_target=False)
    p_probe.add_argument("--url", required=True)
    p_probe.add_argument("--query", "-q", default="")

    p_profile = sub.add_parser("profile", help="save a reusable profile for a site")
    common(p_profile)
    p_profile.add_argument("--save", required=True, help="path to write the profile to")

    p_play = sub.add_parser("play", help="serve a local media folder with a touch-friendly player")
    p_play.add_argument("root", nargs="?", default=".", help="folder containing your media files")
    p_play.add_argument("--host", default="127.0.0.1")
    p_play.add_argument("--port", type=int, default=8787)
    p_play.add_argument("--no-browser", action="store_true")

    return parser


async def run_options(args: argparse.Namespace) -> RunResult:
    profile = SiteProfile.load(args.profile) if args.profile else None
    options = Options(
        site=getattr(args, "site", None),
        url=getattr(args, "url", None),
        query=getattr(args, "query", None),
        profile=profile,
        download=bool(getattr(args, "download", False)) and not getattr(args, "dry_run", False),
        download_dir=getattr(args, "out", "."),
        max_height=getattr(args, "max_height", None),
        prefer=getattr(args, "prefer", None),
        media_format=getattr(args, "format", None),
        episodes=bool(getattr(args, "episodes", False)),
        headless=not getattr(args, "headful", False),
        proxy=getattr(args, "proxy", None),
        locale=getattr(args, "locale", "en-US"),
        timeout_ms=getattr(args, "timeout", 45_000),
        follow_embeds=not getattr(args, "no_embed_follow", False),
        dump_json=getattr(args, "dump_json", None),
        debug_probe=getattr(args, "debug_probe", None),
        report=getattr(args, "report", None),
        cookies_file=getattr(args, "cookies", None),
        export_cookies=getattr(args, "export_cookies", None),
        fast=not bool(getattr(args, "thorough", False)),
        verbose=bool(getattr(args, "verbose", False)),
        max_seconds=getattr(args, "max_seconds", None),
    )

    def log(message: str) -> None:
        print(_dim(f"  {message}"))

    finder = MediaFinder(options, log=log)
    return await finder.run()


async def cmd_probe(args: argparse.Namespace) -> int:
    from .browser import BrowserSession
    from .search import SearchDriver

    async with BrowserSession(headless=not args.headful, proxy=args.proxy, locale=args.locale) as session:
        page = await session.new_page()
        await session.goto(page, args.url)
        driver = SearchDriver(page, base_url=args.url)
        probe = await driver.probe(args.query or "")
        print(_bold("search inputs:"))
        for item in (probe.get("inputs") or [])[:12]:
            flag = "visible" if item.get("visible") else "hidden "
            print(f"  {item.get('score', 0):6.1f}  {flag}  <{item.get('tag')}> {item.get('selector', '')[:90]}")
            print(f"          {item.get('placeholder', '')}  {item.get('name', '')}  {', '.join(item.get('reasons', [])[:5])}")
        print()
        print(_bold(f"results container: ") + (probe.get("container") or "(none)"))
        print(_bold(f"anchors: {probe.get('anchorCount', 0)}  strong: {probe.get('strongCount', 0)}"))
        print()
        for item in (probe.get("results") or [])[:15]:
            print(f"  {item.get('sim', 0):.2f}  {item.get('title', '')[:70]}")
            print(f"        {item.get('url', '')[:110]}")
    return 0


async def cmd_profile(args: argparse.Namespace) -> int:
    result = await run_options(args)
    profile = SiteProfile(name=args.site or "")
    if result.search_url:
        profile.search_url = result.search_url
    if result.search_input and result.search_input.selector:
        profile.search_input = result.search_input.selector
    if result.chosen:
        profile.result_links = "a[href]"
    path = profile.save(args.save)
    print(_green(f"profile written to {path}"))
    print_result(result)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if not getattr(args, "headful", False):
        print(BANNER)

    try:
        if args.command == "probe":
            return asyncio.run(cmd_probe(args))
        if args.command == "profile":
            return asyncio.run(cmd_profile(args))
        if args.command == "play":
            from .player.server import serve

            serve(
                args.root,
                host=args.host,
                port=args.port,
                open_browser=not args.no_browser,
            )
            return 0

        if args.command == "extract":
            if not args.url:
                parser.error("extract requires --url")
        if args.command == "search":
            if not args.site and not args.url:
                parser.error("search requires --site (or --url)")
            if not args.query and not args.url:
                parser.error("search requires --query")

        result = asyncio.run(run_options(args))
        print_result(result)

        if not result.candidates:
            return 2
        if args.download and not result.downloads:
            return 3
        return 0
    except KeyboardInterrupt:
        print("\ninterrupted")
        return 130
    except Exception as exc:
        print(_c(f"error: {exc}", "31"))
        if getattr(args, "verbose", False):
            import traceback

            traceback.print_exc()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
