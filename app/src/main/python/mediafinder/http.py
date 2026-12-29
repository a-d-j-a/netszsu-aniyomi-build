"""A tiny dependency-free HTTP client with the header replay we need.

Media CDNs are strict: many will 403 a request that does not carry the exact
Referer / Origin / User-Agent / cookies the browser used.  Every request made
here therefore carries the context captured from the browser session.
"""

from __future__ import annotations

import asyncio
import gzip
import os
import shutil
import ssl
import subprocess
import tempfile
import urllib.error
import urllib.request
import zlib
from dataclasses import dataclass, field

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


@dataclass
class HttpResponse:
    url: str
    status: int
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""
    error: str | None = None

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    @property
    def content_type(self) -> str:
        return self.headers.get("content-type", "")

    def text(self, encoding: str = "utf-8") -> str:
        raw = self.body
        enc = (self.headers.get("content-encoding") or "").lower()
        try:
            if enc == "gzip":
                raw = gzip.decompress(raw)
            elif enc == "deflate":
                raw = zlib.decompress(raw, -zlib.MAX_WBITS)
        except Exception:
            pass
        return raw.decode(encoding, errors="replace")


def _build_opener() -> urllib.request.OpenerDirector:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=ctx),
        urllib.request.HTTPRedirectHandler(),
    )
    opener.addheaders = []
    return opener


async def fetch(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    method: str = "GET",
    timeout: float = 30.0,
    max_bytes: int | None = None,
    data: bytes | None = None,
) -> HttpResponse:
    """Perform an HTTP request in a worker thread."""
    return await asyncio.to_thread(
        _fetch_sync, url, headers or {}, method, timeout, max_bytes, data
    )


def _fetch_sync(
    url: str,
    headers: dict[str, str],
    method: str,
    timeout: float,
    max_bytes: int | None,
    data: bytes | None,
) -> HttpResponse:
    hdrs = {"User-Agent": DEFAULT_UA}
    hdrs.update(headers)
    request = urllib.request.Request(url, data=data, method=method.upper())
    for key, value in hdrs.items():
        try:
            request.add_header(key, value)
        except Exception:
            pass
    opener = _build_opener()
    result: HttpResponse
    try:
        with opener.open(request, timeout=timeout) as response:
            body = response.read(max_bytes) if max_bytes else response.read()
            result = HttpResponse(
                url=response.geturl(),
                status=response.status,
                headers={k.lower(): v for k, v in response.headers.items()},
                body=body,
            )
    except urllib.error.HTTPError as exc:
        body = b""
        try:
            body = exc.read()
        except Exception:
            pass
        result = HttpResponse(
            url=url,
            status=exc.code,
            headers={k.lower(): v for k, v in (exc.headers or {}).items()},
            body=body,
            error=str(exc),
        )
    except Exception as exc:
        result = HttpResponse(url=url, status=0, error=str(exc))
    # Transport fingerprint fallback: some CDNs (Cloudflare JA3/JA4)
    # 403 Python's TLS ClientHello while curl's passes.  When the
    # urllib attempt looks blocked, retry the identical request via
    # the system curl (Termux builds; silently absent in embedded
    # builds, where the urllib result stands).
    if _looks_blocked(result):
        via_curl = _fetch_via_curl(url, hdrs, method, timeout, max_bytes, data)
        if via_curl is not None and via_curl.status != 0 and not _looks_blocked(via_curl):
            return via_curl
        if via_curl is not None and result.status == 0 and via_curl.status != 0:
            return via_curl
        via_bridge = _fetch_via_bridge(url, hdrs, method, timeout, max_bytes, data)
        if via_bridge is not None and via_bridge.status != 0 and not _looks_blocked(via_bridge):
            return via_bridge
        if via_bridge is not None and result.status == 0 and via_bridge.status != 0:
            return via_bridge
        try:
            import sys as _sys

            print(
                f"[http-fallback] exhausted url={url[:90]} urllib={result.status} "
                f"curl={via_curl.status if via_curl else None} "
                f"bridge={via_bridge.status if via_bridge else None}",
                file=_sys.stderr, flush=True,
            )
        except Exception:
            pass
    return result


def _fetch_via_bridge(
    url: str,
    headers: dict[str, str],
    method: str,
    timeout: float,
    max_bytes: int | None,
    data: bytes | None,
) -> HttpResponse | None:
    """Embedded builds: retry through the Android OkHttp stack via the
    Chaquopy Java bridge (no curl binary in the APK sandbox).  Import
    fails fast on desktop/Termux CPython, where curl already ran."""
    try:
        from java import jclass

        bridge = jclass(
            "eu.kanade.tachiyomi.source.anime.netszsu.NetszsuHttpBridge"
        )
    except Exception as exc:
        try:
            import sys as _sys

            print(f"[http-bridge] unavailable: {exc}", file=_sys.stderr, flush=True)
        except Exception:
            pass
        return None
    flat: list[str] = []
    for key, value in headers.items():
        flat += [str(key), str(value)]
    try:
        res = bridge.fetch(
            url,
            (method or "GET").upper(),
            flat,
            data,
            int(timeout * 1000),
            int(max_bytes or 0),
        )
    except Exception:
        return None
    if res is None:
        return None
    try:
        status = int(res[0])
        final_url = str(res[1])
        flat_resp = [str(x) for x in res[2]]
        body = bytes(res[3])
    except Exception:
        return None
    hdrs: dict[str, str] = {}
    for i in range(0, len(flat_resp) - 1, 2):
        hdrs[flat_resp[i].lower()] = flat_resp[i + 1]
    try:
        import sys as _sys

        print(f"[http-bridge] {status} url={final_url[:90]} bytes={len(body)}", file=_sys.stderr, flush=True)
    except Exception:
        pass
    return HttpResponse(url=final_url, status=status, headers=hdrs, body=body)


def _looks_blocked(resp: HttpResponse) -> bool:
    # status 0 = transport failure in the primary stack (e.g. embedded
    # CPython outbound TLS/DNS broken): the fallback transports exist
    # precisely for that, so they get their chance here too.
    if resp.status in (0, 403, 429):
        return True
    head = (resp.body or b"")[:4096].lower()
    return (
        b"just a moment" in head
        or b"challenges.cloudflare" in head
        or b"cf-challenge" in head
        or b"attention required" in head
    )


_CURL_PATH: str | None = None
_CURL_CHECKED = False


def _curl_path() -> str | None:
    global _CURL_PATH, _CURL_CHECKED
    if not _CURL_CHECKED:
        _CURL_CHECKED = True
        if os.environ.get("MF_NO_CURL_FALLBACK") == "1":
            _CURL_PATH = None
        else:
            _CURL_PATH = shutil.which("curl")
    return _CURL_PATH


def _fetch_via_curl(
    url: str,
    headers: dict[str, str],
    method: str,
    timeout: float,
    max_bytes: int | None,
    data: bytes | None,
) -> HttpResponse | None:
    curl = _curl_path()
    if not curl:
        return None
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".hdr")
    tmp.close()
    args = [
        curl, "-sS", "-k", "-L", "--max-redirs", "10",
        "-m", str(max(1.0, timeout)),
        "--dump-header", tmp.name,
        "-w", "\n__MF_TRAILER__:%{http_code}:%{url_effective}",
    ]
    if (method or "GET").upper() != "GET":
        args += ["-X", method.upper()]
    if data:
        args += ["--data-binary", "@-"]
    for key, value in headers.items():
        args += ["-H", f"{key}: {value}"]
    if max_bytes:
        args += ["--max-filesize", str(max_bytes)]
        args[-1] = str(max_bytes + 1)  # tolerate one byte over, trim below
    args.append(url)
    raw_hdrs = ""
    try:
        proc = subprocess.run(
            args,
            input=data if data else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=timeout + 10,
        )
        out = proc.stdout or b""
        try:
            raw_hdrs = open(tmp.name, "rb").read().decode(errors="replace")
        except Exception:
            raw_hdrs = ""
    except Exception:
        return None
    finally:
        try:
            os.unlink(tmp.name)
        except Exception:
            pass
    marker = b"\n__MF_TRAILER__:"
    idx = out.rfind(marker)
    if idx < 0:
        return None
    body = out[:idx]
    trailer = out[idx + len(marker):].decode(errors="replace").strip()
    parts = trailer.split(":", 1)
    try:
        status = int(parts[0])
    except Exception:
        return None
    final_url = parts[1] if len(parts) > 1 else url
    hdrs: dict[str, str] = {}
    # Last header block wins (redirect hops precede it).
    blocks = raw_hdrs.replace("\r\n", "\n").split("\n\n")
    for block in blocks:
        if not block.strip():
            continue
        hdrs = {}
        for line in block.splitlines()[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()
    if max_bytes and len(body) > max_bytes:
        body = body[:max_bytes]
    return HttpResponse(url=final_url, status=status, headers=hdrs, body=body)


async def fetch_text(url: str, *, headers: dict[str, str] | None = None, timeout: float = 30.0) -> tuple[int, str]:
    response = await fetch(url, headers=headers, timeout=timeout)
    return response.status, response.text()


def fetch_sync(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    method: str = "GET",
    timeout: float = 30.0,
    max_bytes: int | None = None,
    data: bytes | None = None,
) -> HttpResponse:
    """Synchronous fetch with the same fallback transports (curl /
    Android bridge) as the async path.  Used by the player proxy,
    which runs on handler threads."""
    return _fetch_sync(url, headers or {}, method, timeout, max_bytes, data)


__all__ = ["DEFAULT_UA", "HttpResponse", "fetch", "fetch_sync", "fetch_text"]
