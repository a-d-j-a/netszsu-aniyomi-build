"""Resolution: turn a discovered URL into the best playable stream.

* an HLS master playlist is fetched and its variants enumerated
* the best variant is chosen according to the quality policy
* a DASH manifest is parsed for representations
* a media URL is verified to be reachable with the captured request context
"""

from __future__ import annotations

import asyncio
import re
import urllib.parse
import time
from typing import Any

from .http import fetch
from .m3u8 import parse_playlist, select_variant
from .models import MediaCandidate, MediaKind
from .mpd import parse_mpd
from .util import looks_like_ad_url

DEFAULT_MAX_HEIGHT = 1080

# The MIME types a transport stream is served with.  A segment is a piece
# of a playlist, never a stream of its own.
_TS_CONTENT_TYPES = ("video/mp2t", "video/mpeg", "application/octet-stream")


def _is_ts_segment(response: Any) -> bool:
    """Does this response look like a raw MPEG-TS segment?"""
    ctype = ""
    try:
        ctype = (response.headers.get("content-type") or "").lower()
    except Exception:
        ctype = ""
    if any(t in ctype for t in _TS_CONTENT_TYPES):
        return True
    # A transport stream starts with 0x47 every 188 bytes.  A file that
    # follows that pattern is a segment whatever the server called it.
    body = response.body or b""
    if len(body) < 188:
        return False
    return body[:1] == b"\x47" and body[188:189] == b"\x47"


# Codec families that carry sound, as they appear in an HLS ``CODECS``
# attribute (``avc1.640028,mp4a.40.2``).  A variant whose CODECS list has
# none of these *and* whose master offers audio only as a separate
# rendition is a silent video stream: playable, verified, and useless.
_AUDIO_CODEC_HINTS = (
    "mp4a",
    "mp3",
    "opus",
    "vorbis",
    "ac-3",
    "ec-3",
    "eac3",
    "dtse",
    "dtshd",
    "flac",
    "aac",
    "atmos",
)


def _codecs_have_audio(codecs: str | None) -> bool:
    if not codecs:
        return False
    low = codecs.lower()
    return any(hint in low for hint in _AUDIO_CODEC_HINTS)


class Resolver:
    def __init__(self, *, timeout: float = 10.0) -> None:
        # A manifest that does not answer within ten seconds is not worth
        # waiting for - a dead CDN must not hold up the whole run.
        self.timeout = timeout

    # ------------------------------------------------------------------ #

    async def expand(
        self,
        candidate: MediaCandidate,
        *,
        max_height: int | None = None,
        prefer: str | None = None,
    ) -> list[MediaCandidate]:
        """Expand a candidate into concrete, quality-annotated candidates."""
        if candidate.kind is MediaKind.M3U8:
            return await self._expand_hls(candidate, max_height=max_height, prefer=prefer)
        if candidate.kind is MediaKind.MPD:
            return await self._expand_dash(candidate, max_height=max_height)
        if candidate.kind is MediaKind.UNKNOWN:
            # Opaque proxy URLs (no extension, no .m3u8 suffix) often
            # hide a master playlist; sniff once here so variant
            # expansion - including broken-variant demotion - applies.
            try:
                headers = candidate.ctx.request_headers()
                resp = await fetch(candidate.url, headers=headers, timeout=self.timeout, max_bytes=262144)
                if resp.ok and resp.body and resp.body.lstrip().startswith(b"#EXTM3U"):
                    candidate.kind = MediaKind.M3U8
                    return await self._expand_hls(candidate, max_height=max_height, prefer=prefer, _response=resp)
            except Exception:
                pass
        return [candidate]

    async def _expand_hls(
        self,
        candidate: MediaCandidate,
        *,
        max_height: int | None,
        prefer: str | None,
        _response: Any = None,
    ) -> list[MediaCandidate]:
        headers = candidate.ctx.request_headers()
        response = _response
        if response is None:
            response = await fetch(candidate.url, headers=headers, timeout=self.timeout)
        if not response.ok or not response.body:
            return [candidate]

        # The manifest answered - that *is* the verification, so the
        # candidate does not have to be fetched a second time later.
        candidate.meta["verified"] = True
        candidate.meta["verified_at"] = time.time()

        text = response.text()
        playlist = parse_playlist(text, response.url)
        subtitles = [
            {
                "url": t.resolved or t.uri,
                "lang": t.language,
                "label": t.label or t.language,
                "default": t.default,
                "forced": t.forced,
            }
            for t in playlist.subtitles
            if t.resolved or t.uri
        ]
        out: list[MediaCandidate] = []

        if playlist.is_master and playlist.variants:
            # Separate audio renditions belong to the master, not to any
            # single variant URL.  Record them on each variant they apply
            # to so a consumer handing one variant URL to a player can
            # tell "this one is silent on its own" from "this one is
            # muxed" - and can fall back to the master (``parent``),
            # where the player attaches the audio itself.
            audio_renditions = [v for v in playlist.variants if v.is_audio]

            def _audio_meta(variant: Any) -> tuple[list[dict[str, Any]], bool]:
                renditions = [
                    a
                    for a in audio_renditions
                    if variant.audio_group and a.audio_group == variant.audio_group
                ]
                meta_list = [
                    {
                        "url": a.resolved or a.uri,
                        "name": a.name or a.language or "Audio",
                        "lang": a.language,
                        "default": a.default,
                        "group": a.audio_group or "",
                    }
                    for a in renditions
                ]
                # Sound is present when the segments themselves carry it
                # (an audio codec in CODECS) or when this variant's group
                # names a rendition.  A master with no separate audio at
                # all is muxed by construction.
                has_audio = bool(renditions) or _codecs_have_audio(variant.codecs) or not audio_renditions
                return meta_list, has_audio

            for variant in playlist.variants_by_height():
                if variant.is_iframe or variant.is_audio:
                    continue
                audio_meta, has_audio = _audio_meta(variant)
                out.append(
                    MediaCandidate(
                        url=variant.resolved or variant.uri,
                        kind=MediaKind.M3U8,
                        source=f"{candidate.source}+hls-variant",
                        confidence=candidate.confidence,
                        ctx=candidate.ctx,
                        quality=variant.label(),
                        width=variant.width or None,
                        height=variant.height or None,
                        meta={
                            "bandwidth": variant.bandwidth,
                            "codecs": variant.codecs,
                            "frame_rate": variant.frame_rate,
                            "variant_count": len(playlist.variants),
                            "parent": candidate.url,
                            "subtitles": subtitles,
                            "audio": audio_meta,
                            "has_audio": has_audio,
                            "video_only": not has_audio,
                        },
                    )
                )
            if out:
                broken = await self._broken_variants(candidate, headers, playlist)
                if broken:
                    kept = [c for c in out if c.url not in broken]
                    if kept:
                        out = kept
                chosen = select_variant(playlist, max_height=max_height, prefer=prefer)
                if broken and chosen is not None and (chosen.resolved or chosen.uri) in broken:
                    chosen = None
                if chosen is not None:
                    for item in out:
                        if item.url == (chosen.resolved or chosen.uri):
                            item.confidence = min(0.99, item.confidence + 0.03)
                            item.meta["selected"] = True
                elif out:
                    out[0].confidence = min(0.99, out[0].confidence + 0.03)
                    out[0].meta["selected"] = True
                return out

        # Media playlist: annotate the original candidate.
        encrypted = any(s.key and s.key.method not in ("NONE", "") for s in playlist.segments)
        candidate.meta.update(
            {
                "is_master": False,
                "segments": len(playlist.segments),
                "duration": playlist.duration,
                "target_duration": playlist.target_duration,
                "encrypted": encrypted,
                "live": not playlist.endlist,
                "subtitles": subtitles,
            }
        )
        if playlist.duration:
            candidate.duration = playlist.duration
        if encrypted:
            candidate.meta["key_method"] = next(
                (s.key.method for s in playlist.segments if s.key), "UNKNOWN"
            )
        return [candidate]

    async def _broken_variants(self, candidate: MediaCandidate, headers: dict, playlist: Any) -> set[str]:
        """Variant URLs whose early segments are placeholder images.

        Some proxy providers mint segment tokens that answer with a
        72-byte WebP spacer for missing origin segments (deterministic
        per index): playback stalls at the first one.  Probe the top
        variants (image-disguised media only - plain .ts/.m4s masters
        skip probing at zero cost) and report the broken ones so
        selection demotes them.  Fail-open: inconclusive counts healthy.
        """
        broken: set[str] = set()
        probed = 0
        for v in playlist.variants_by_height():
            if v.is_iframe or v.is_audio:
                continue
            vurl = v.resolved or v.uri
            if not vurl:
                continue
            low = vurl.lower()
            if "/proxy" not in low and not re.search(r"\.(jpe?g|png|webp|gif)(\?|$)", low):
                continue
            if probed >= 3:
                break
            probed += 1
            if await self._variant_has_placeholder(headers, vurl):
                broken.add(vurl)
            else:
                break  # highest healthy variant found; lower ones unneeded
        return broken

    async def _variant_has_placeholder(self, headers: dict, variant_url: str) -> bool:
        try:
            resp = await fetch(variant_url, headers=headers, timeout=self.timeout)
            if not resp.ok or not resp.body:
                return False
            pl = parse_playlist(resp.text(), resp.url)
            segs = [s for s in pl.segments if (s.resolved or s.uri)]
            if len(segs) < 4:
                return False

            async def _probe(seg: Any) -> bool:
                u = seg.resolved or seg.uri
                try:
                    r = await fetch(u, headers={**headers, "Range": "bytes=0-2047"}, timeout=self.timeout, max_bytes=4096)
                except Exception:
                    return False
                if not (r.ok or r.status == 206):
                    return False
                body = r.body or b""
                if body[:4] == b"RIFF":
                    return True
                cl = (r.headers or {}).get("content-length") or ""
                if cl.isdigit() and int(cl) > 8192:
                    return False
                ct = ((r.headers or {}).get("content-type") or "").lower()
                if ct.startswith("image/") and len(body) < 4096:
                    if body[4:8] == b"ftyp":
                        return False
                    for i in range(max(0, min(len(body) - 376, 2048))):
                        if body[i] == 0x47 and body[i + 188] == 0x47 and body[i + 376] == 0x47:
                            return False
                    return True
                return False

            idxs = [i for i in (0, 1, 2, 3, 7, 10) if i < len(segs)]
            results = await asyncio.gather(*[_probe(segs[i]) for i in idxs])
            return any(results)
        except Exception:
            return False

    async def _expand_dash(
        self, candidate: MediaCandidate, *, max_height: int | None
    ) -> list[MediaCandidate]:
        headers = candidate.ctx.request_headers()
        response = await fetch(candidate.url, headers=headers, timeout=self.timeout)
        if not response.ok or not response.body:
            return [candidate]
        candidate.meta["verified"] = True
        candidate.meta["verified_at"] = time.time()
        manifest = parse_mpd(response.text(), response.url)
        out: list[MediaCandidate] = []
        for rep in manifest.representations:
            out.append(
                MediaCandidate(
                    url=candidate.url,
                    kind=MediaKind.MPD,
                    source=f"{candidate.source}+dash-rep",
                    confidence=candidate.confidence,
                    ctx=candidate.ctx,
                    quality=rep.label(),
                    width=rep.resolution[0] if rep.resolution else None,
                    height=rep.resolution[1] if rep.resolution else None,
                    meta={
                        "representation_id": rep.id,
                        "bandwidth": rep.bandwidth,
                        "codecs": rep.codecs,
                        "mime": rep.mime_type,
                        "duration": manifest.duration,
                    },
                )
            )
        if out:
            best = manifest.best(max_height)
            if best is not None:
                for item in out:
                    if item.meta.get("representation_id") == best.id:
                        item.confidence = min(0.99, item.confidence + 0.03)
                        item.meta["selected"] = True
        else:
            candidate.meta["dash_duration"] = manifest.duration
        return out or [candidate]

    # ------------------------------------------------------------------ #

    async def verify(self, candidate: MediaCandidate) -> bool:
        """Check that the URL is actually fetchable with the captured context."""
        headers = candidate.ctx.request_headers({"Range": "bytes=0-1023"})
        response = await fetch(
            candidate.url, headers=headers, method="GET", timeout=self.timeout, max_bytes=2048
        )
        if response.ok or response.status in (206, 302, 301):
            # The URL is not always honest about what it serves.  A file
            # whose name ends in .mp4 may actually be an HLS playlist;
            # if the player is given the wrong kind it waits forever.
            body = response.body or b""
            head = body[:512].lstrip()
            if head.startswith(b"#EXTM3U"):
                candidate.kind = MediaKind.M3U8
                candidate.mime = "application/vnd.apple.mpegurl"
                return True
            # A raw MPEG-TS segment is a *piece* of a playlist, not a
            # stream.  Handing it to a player gives "not supported"
            # (Chrome cannot play MPEG-TS at all), so it is marked as
            # unplayable instead of being passed off as a video file.
            if body[:1] == b"\x47" and _is_ts_segment(response):
                candidate.meta["unplayable"] = "segment"
                candidate.kind = MediaKind.UNKNOWN
                return True
            # An extensionless URL that answers with HTML/JSON is a
            # page or an API envelope, not a stream — don't let the
            # sniff-verify promote it into a playable answer.
            if candidate.kind is MediaKind.UNKNOWN and head[:1] in (b"<", b"{", b"["):
                return False
            return True
        # Some CDNs answer a range request to a *manifest* with an error
        # (a playlist has no byte range).  A plain request is the natural
        # second try.
        if "range" in {k.lower() for k in headers}:
            plain = candidate.ctx.request_headers()
            response = await fetch(
                candidate.url,
                headers=plain,
                method="GET",
                timeout=self.timeout,
                max_bytes=2048,
            )
            if response.ok or response.status in (206, 302, 301):
                return True
            # Third try: some CDNs 403 bare probes but answer a
            # browser-shaped fetch (Origin + Accept present).
            try:
                _parts = urllib.parse.urlsplit(candidate.url)
                _h3 = dict(plain)
                _h3["Origin"] = f"{_parts.scheme}://{_parts.netloc}"
                _h3["Accept"] = "*/*"
                r3 = await fetch(
                    candidate.url, headers=_h3, method="GET",
                    timeout=self.timeout, max_bytes=2048,
                )
                return r3.ok or r3.status in (206, 302, 301)
            except Exception:
                return False
        return False

    # ------------------------------------------------------------------ #

    async def expand_all(
        self,
        candidates: list[MediaCandidate],
        *,
        max_height: int | None = None,
        prefer: str | None = None,
        limit: int = 40,
    ) -> list[MediaCandidate]:
        """Expand the most promising candidates into concrete variants.

        Candidates are expanded strongest-first so that a low-ranked but
        perfectly good stream is never squeezed out of the budget, and the
        network round-trips run concurrently - expanding forty manifests
        sequentially is several seconds of pure waiting.
        """
        ordered = sorted(candidates, key=lambda c: -c.confidence)
        budget = max(1, limit)
        head = ordered[:budget]
        rest = ordered[budget:]

        seen: set[str] = set()
        unique: list[MediaCandidate] = []
        for candidate in head:
            if candidate.url in seen:
                continue
            seen.add(candidate.url)
            unique.append(candidate)

        if not unique:
            return list(ordered)

        async def _expand_one(candidate: MediaCandidate) -> list[MediaCandidate]:
            try:
                return await asyncio.wait_for(
                    self.expand(candidate, max_height=max_height, prefer=prefer),
                    timeout=self.timeout + 2.0,
                )
            except Exception:
                return [candidate]

        results = await asyncio.gather(
            *(_expand_one(candidate) for candidate in unique),
            return_exceptions=True,
        )

        out: list[MediaCandidate] = []
        for candidate, result in zip(unique, results):
            if isinstance(result, BaseException):
                out.append(candidate)
            else:
                out.extend(result)
        out.extend(rest)
        return out

    async def best(
        self,
        candidates: list[MediaCandidate],
        *,
        max_height: int | None = None,
        prefer: str | None = None,
        allow_manifest: bool = True,
    ) -> MediaCandidate | None:
        """Pick the single best candidate from an already-expanded list.

        Selection policy:

        * when a quality constraint is given (``prefer`` / ``max_height``) the
          manifest that encodes quality wins, because a direct file cannot be
          re-graded afterwards;
        * otherwise a plain progressive file is preferred - it is simpler and
          needs no segment assembly;
        * a URL the *player* really fetched beats one that was merely found
          in the page.  A site that shows a placeholder video ("this video
          is unavailable") next to the real player would otherwise have its
          placeholder chosen, because a direct file normally outranks a
          manifest.
        """
        from .classify import quality_rank
        from .extract import LIVE_SOURCES_WIDE

        if not candidates:
            return None
        pool = list(candidates)
        # A ``blob:`` URL is the browser's own handle for a MediaSource it
        # is assembling; it cannot be played or fetched by anybody else.
        # Keep such a sighting if it is the *only* one, but never let it
        # outrank a real HTTP stream.
        http_pool = [
            c for c in pool if c.url.startswith(("http://", "https://"))
        ]
        if http_pool:
            pool = http_pool
        # A raw media segment (a piece of a playlist) cannot be played on
        # its own.  It is kept in the report - the provenance is useful -
        # but it never becomes the answer while a real stream exists.
        playable_pool = [c for c in pool if not c.meta.get("unplayable")]
        if playable_pool:
            pool = playable_pool
        live_sources = set(LIVE_SOURCES_WIDE)

        if not allow_manifest:
            direct = [
                c for c in pool if c.kind in (MediaKind.MP4, MediaKind.WEBM, MediaKind.AUDIO)
            ]
            if direct:
                pool = direct

        # An audio-only track is a fallback, never the answer: a page that
        # offers a video stream as well must be played as video.  (YouTube's
        # DASH manifests expose the audio rendition separately, and picking
        # it produces a player that shows nothing but sound.)
        if any(c.kind is not MediaKind.AUDIO for c in pool):
            pool = [c for c in pool if c.kind is not MediaKind.AUDIO]
        # An unverified unknown-kind URL (a mined fragment, a truncated
        # host) must not outrank a stream that actually answered.
        if any(c.meta.get("verified") for c in pool):
            known = [c for c in pool if c.kind is not MediaKind.UNKNOWN or c.meta.get("verified")]
            if known:
                pool = known

        constrained = bool(max_height or prefer)

        def _is_fragment(candidate: MediaCandidate) -> bool:
            """A bare init segment or media fragment is not a playable file."""
            if candidate.meta.get("unplayable"):
                return True
            path = candidate.url.lower().split("?", 1)[0].split("#", 1)[0]
            return (
                path.endswith(".m4s")
                or path.endswith("/init.mp4")
                or "/init.mp4?" in candidate.url.lower()
                or "-init.mp4" in path
            )

        def score(candidate: MediaCandidate) -> tuple:
            # An advertising asset is a real, playable, often verified
            # file - which is exactly why it must lose to everything
            # else: it outranks an unverified manifest on every other
            # axis.  ``not_ad`` sits right after ``playable`` so no ad
            # can ever be "best" while a real stream exists.
            not_ad = 0 if looks_like_ad_url(candidate.url) else 1
            # Site intro stings, logos and promo clips are real, verified,
            # playable files — and they autoplay on page load, so they
            # arrive with top confidence.  They are never the movie.
            _path_tokens = {
                tok for tok in re.split(r"[^a-z0-9]+", candidate.url.lower()) if tok
            }
            not_junk = 0 if _path_tokens & {
                "intro", "logo", "promo", "trailer", "teaser",
                "preview", "sting", "bumper", "sizzle",
            } else 1
            # A silent-but-verified variant must lose to a stream that
            # carries sound, even at lower quality: picture without
            # audio is not an answer to "play this".
            has_audio = 0 if candidate.meta.get("video_only") else 1
            is_direct = 1 if candidate.kind in (MediaKind.MP4, MediaKind.WEBM, MediaKind.AUDIO) else 0
            selected = 1 if candidate.meta.get("selected") else 0
            quality = quality_rank(candidate.quality)
            playable = 0 if _is_fragment(candidate) else 1
            # A URL that answered a live request is worth more than one
            # that merely looks right: tokens expire in minutes.
            verified = 1 if candidate.meta.get("verified") else 0
            # A URL the player itself fetched is worth more than one that
            # was only found in the markup: the latter is often a
            # placeholder or an unrelated asset.
            live = (
                1
                if any(s in live_sources for s in (candidate.sources or [candidate.source]))
                else 0
            )
            if constrained:
                return (
                    playable,
                    not_ad,
                    has_audio,
                    verified,
                    live,
                    not_junk,
                    selected,
                    quality,
                    candidate.confidence,
                    is_direct,
                )
            return (
                playable,
                not_ad,
                has_audio,
                verified,
                live,
                not_junk,
                selected,
                quality,
                candidate.confidence,
                is_direct,
            )

        return max(pool, key=score)


__all__ = ["DEFAULT_MAX_HEIGHT", "Resolver"]
