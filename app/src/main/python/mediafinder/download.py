"""Downloading, with three strategies:

* progressive HTTP files (mp4/webm/audio) - streamed, resumable
* HLS - native segment downloader (AES-128 aware) or ffmpeg
* DASH - ffmpeg (segment maths is delegated to it)
"""

from __future__ import annotations

import asyncio
import shutil
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from .http import fetch
from .m3u8 import KeyInfo, Segment, parse_playlist, select_variant
from .models import MediaCandidate, MediaKind
from .util import slugify, url_path

ProgressFn = Callable[[str], None]


@dataclass
class DownloadResult:
    path: Path
    method: str
    bytes_written: int = 0
    quality: str | None = None
    note: str = ""


def ffmpeg_path() -> str | None:
    return shutil.which("ffmpeg")


def ffprobe_path() -> str | None:
    return shutil.which("ffprobe")


# --------------------------------------------------------------------------- #
# progressive HTTP
# --------------------------------------------------------------------------- #


async def _download_progressive(
    candidate: MediaCandidate, out_path: Path, progress: ProgressFn | None = None
) -> DownloadResult:
    headers = candidate.ctx.request_headers()
    existing = out_path.stat().st_size if out_path.exists() else 0

    request_headers = dict(headers)
    if existing:
        request_headers["Range"] = f"bytes={existing}-"

    response = await fetch(candidate.url, headers=request_headers, timeout=60.0)
    if response.status == 416 and existing:
        progress(f"already complete ({existing} bytes)")
        return DownloadResult(out_path, "http", existing, candidate.quality, "resumed-complete")
    if not response.ok and response.status != 206:
        raise RuntimeError(f"HTTP {response.status} for {candidate.url}: {response.error}")

    mode = "ab" if (existing and response.status == 206) else "wb"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    written = existing if mode == "ab" else 0
    with open(out_path, mode) as handle:
        handle.write(response.body)
        written += len(response.body)
    if progress:
        progress(f"wrote {written} bytes to {out_path}")
    return DownloadResult(out_path, "http", written, candidate.quality)


# --------------------------------------------------------------------------- #
# HLS
# --------------------------------------------------------------------------- #


def _decrypt_aes128(data: bytes, key: bytes, iv: bytes | None, sequence: int = 0) -> bytes:
    """Decrypt an AES-128-CBC HLS segment."""
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError(
            "AES-128 HLS needs the 'cryptography' package (pip install mediafinder[crypto]) "
            "or ffmpeg"
        ) from exc

    if iv is None:
        iv = sequence.to_bytes(16, "big")
    if len(iv) < 16:
        iv = iv.rjust(16, b"\x00")
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv[:16]))
    decryptor = cipher.decryptor()
    plain = decryptor.update(data) + decryptor.finalize()
    # Strip PKCS#7 padding.
    if plain:
        pad = plain[-1]
        if 0 < pad <= 16 and plain[-pad:] == bytes([pad]) * pad:
            plain = plain[:-pad]
    return plain


async def _fetch_key(key: KeyInfo, ctx_headers: dict[str, str], base_url: str) -> bytes | None:
    if not key.resolved_uri and not key.uri:
        return None
    url = key.resolved_uri or key.uri
    response = await fetch(url, headers=ctx_headers, timeout=30.0)
    if not response.ok:
        return None
    return response.body


async def _download_hls_native(
    candidate: MediaCandidate,
    out_path: Path,
    *,
    max_height: int | None = None,
    prefer: str | None = None,
    progress: ProgressFn | None = None,
    concurrency: int = 8,
    live_seconds: float = 300.0,
) -> DownloadResult:
    headers = candidate.ctx.request_headers()
    response = await fetch(candidate.url, headers=headers, timeout=30.0)
    if not response.ok:
        raise RuntimeError(f"could not fetch playlist: HTTP {response.status}")

    playlist = parse_playlist(response.text(), response.url)
    if playlist.is_master and playlist.variants:
        chosen = select_variant(playlist, max_height=max_height, prefer=prefer)
        if chosen is None:
            raise RuntimeError("master playlist has no usable variant")
        progress(f"selected variant {chosen.label()} ({chosen.resolved})")
        variant_response = await fetch(chosen.resolved, headers=headers, timeout=30.0)
        playlist = parse_playlist(variant_response.text(), variant_response.url)
        candidate.quality = chosen.label()
        candidate.width = chosen.width or None
        candidate.height = chosen.height or None

    if not playlist.segments:
        raise RuntimeError("playlist contains no segments")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    is_live = not playlist.endlist
    if is_live:
        progress("live playlist detected - following it for up to "
                 f"{live_seconds:.0f}s")

    keys_cache: dict[str, bytes | None] = {}
    is_mp4_segments = bool(playlist.segments and playlist.segments[0].init)

    # Pre-fetch init segment (fMP4).
    init_bytes = b""
    init_url = playlist.segments[0].init if playlist.segments else None
    if init_url:
        init_response = await fetch(init_url, headers=headers, timeout=30.0)
        if init_response.ok:
            init_bytes = init_response.body

    semaphore = asyncio.Semaphore(concurrency)
    written = 0
    downloaded: set[str] = set()
    deadline = time.monotonic() + live_seconds
    handle = open(out_path, "wb")
    try:
        if init_bytes:
            handle.write(init_bytes)
            written += len(init_bytes)

        while True:
            pending = [s for s in playlist.segments if s.resolved not in downloaded]
            if pending:
                results: list[bytes | None] = [None] * len(pending)

                async def grab(index: int, segment: Segment) -> None:
                    async with semaphore:
                        try:
                            seg_response = await fetch(
                                segment.resolved or segment.uri, headers=headers, timeout=45.0
                            )
                        except Exception:
                            seg_response = None
                        if seg_response is None or not seg_response.ok:
                            results[index] = None
                            return
                        data = seg_response.body
                        if segment.key and segment.key.method.upper() == "AES-128":
                            key_uri = segment.key.resolved_uri or segment.key.uri or ""
                            if key_uri not in keys_cache:
                                keys_cache[key_uri] = await _fetch_key(
                                    segment.key, headers, candidate.url
                                )
                            key = keys_cache[key_uri]
                            if key:
                                iv = None
                                if segment.key.iv:
                                    raw = segment.key.iv
                                    try:
                                        iv = bytes.fromhex(
                                            raw[2:] if raw.lower().startswith("0x") else raw
                                        )
                                    except ValueError:
                                        iv = None
                                try:
                                    data = _decrypt_aes128(data, key, iv, segment.sequence)
                                except Exception:
                                    results[index] = None
                                    return
                        results[index] = data

                await asyncio.gather(
                    *(grab(i, s) for i, s in enumerate(pending))
                )
                for segment, chunk in zip(pending, results):
                    downloaded.add(segment.resolved)
                    if chunk is None:
                        continue
                    handle.write(chunk)
                    written += len(chunk)
                progress(f"downloaded {len(downloaded)} segments ({written} bytes)")

            if not is_live:
                break
            if time.monotonic() > deadline:
                progress("live capture window finished")
                break
            await asyncio.sleep(max(2.0, playlist.target_duration or 4.0))
            refresh = await fetch(candidate.url, headers=headers, timeout=30.0)
            if not refresh.ok:
                break
            playlist = parse_playlist(refresh.text(), refresh.url)
            if playlist.endlist:
                is_live = False
    finally:
        handle.close()

    progress(f"wrote {written} bytes")
    return DownloadResult(
        out_path,
        "hls-live" if is_live else "hls-native",
        written,
        candidate.quality,
        "encrypted" if any(s.key and s.key.method != "NONE" for s in playlist.segments) else "",
    )


def _ffmpeg_headers(candidate: MediaCandidate) -> str:
    headers = candidate.ctx.request_headers()
    lines = []
    for key in ("Referer", "Origin", "User-Agent", "Cookie", "Authorization"):
        value = headers.get(key)
        if value:
            lines.append(f"{key}: {value}")
    return "\r\n".join(lines)


async def _download_with_ffmpeg(
    candidate: MediaCandidate,
    out_path: Path,
    *,
    progress: ProgressFn | None = None,
    extra_args: list[str] | None = None,
) -> DownloadResult:
    binary = ffmpeg_path()
    if not binary:
        raise RuntimeError("ffmpeg is not available")

    cmd = [binary, "-hide_banner", "-loglevel", "error", "-y"]
    header_blob = _ffmpeg_headers(candidate)
    if header_blob:
        cmd += ["-headers", header_blob]
    cmd += ["-i", candidate.url]
    cmd += extra_args or ["-c", "copy", "-movflags", "+faststart"]
    cmd.append(str(out_path))

    progress(f"ffmpeg: {' '.join(cmd[:6])} ...")
    process = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    if process.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({process.returncode}): {stderr.decode('utf-8', 'replace')[-800:]}")
    size = out_path.stat().st_size if out_path.exists() else 0
    return DownloadResult(out_path, "ffmpeg", size, candidate.quality)


# --------------------------------------------------------------------------- #
# entry point
# --------------------------------------------------------------------------- #


def guess_filename(candidate: MediaCandidate) -> str:
    name = url_path(candidate.url).rsplit("/", 1)[-1]
    name = name.split("?")[0].strip()
    if not name or "." not in name:
        name = "video"
    stem, ext = name.rsplit(".", 1)
    stem = slugify(stem) or "video"
    ext = ext.lower()
    if ext in ("m3u8", "mpd"):
        ext = "mp4"
    if candidate.quality:
        stem = f"{stem}_{candidate.quality}"
    return f"{stem}.{ext}"


async def download(
    candidate: MediaCandidate,
    *,
    out_dir: str | Path = ".",
    filename: str | None = None,
    max_height: int | None = None,
    prefer: str | None = None,
    use_ffmpeg: bool = True,
    progress: ProgressFn | None = None,
) -> DownloadResult:
    """Download a candidate to disk."""
    out_dir = Path(out_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    name = filename or guess_filename(candidate)
    out_path = out_dir / name

    if candidate.kind is MediaKind.M3U8:
        if use_ffmpeg and ffmpeg_path():
            try:
                return await _download_with_ffmpeg(candidate, out_path, progress=progress)
            except Exception as exc:
                if progress:
                    progress(f"ffmpeg failed ({exc}); falling back to native HLS downloader")
        return await _download_hls_native(
            candidate, out_path, max_height=max_height, prefer=prefer, progress=progress
        )

    if candidate.kind is MediaKind.MPD:
        if use_ffmpeg and ffmpeg_path():
            return await _download_with_ffmpeg(candidate, out_path, progress=progress)
        raise RuntimeError("DASH downloads require ffmpeg")

    if candidate.kind in (MediaKind.MP4, MediaKind.WEBM, MediaKind.AUDIO):
        try:
            return await _download_progressive(candidate, out_path, progress=progress)
        except Exception as exc:
            if use_ffmpeg and ffmpeg_path():
                if progress:
                    progress(f"direct download failed ({exc}); trying ffmpeg")
                return await _download_with_ffmpeg(candidate, out_path, progress=progress)
            raise

    raise RuntimeError(f"cannot download kind {candidate.kind.value}")


def probe_duration(path: str | Path) -> float | None:
    binary = ffprobe_path()
    if not binary:
        return None
    try:
        result = subprocess.run(
            [binary, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        value = result.stdout.strip()
        return float(value) if value else None
    except Exception:
        return None


__all__ = [
    "DownloadResult",
    "download",
    "ffmpeg_path",
    "ffprobe_path",
    "guess_filename",
    "probe_duration",
]
