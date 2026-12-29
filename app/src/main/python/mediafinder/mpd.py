"""A pragmatic MPEG-DASH manifest reader.

Extracts the base URL, adaptation sets and representations so we can pick the
best quality and know how to address segments.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urljoin
from xml.etree import ElementTree

_NS = {
    "mpd": "urn:mpeg:dash:schema:mpd:2011",
    "s": "urn:mpeg:dash:schema:mpd:2011",
}


def _tag(element: ElementTree.Element) -> str:
    return element.tag.split("}")[-1]


def _find_all(element: ElementTree.Element, name: str) -> list[ElementTree.Element]:
    return [el for el in element.iter() if _tag(el) == name]


def _find(element: ElementTree.Element, name: str) -> ElementTree.Element | None:
    for el in element.iter():
        if _tag(el) == name:
            return el
    return None


@dataclass
class Representation:
    id: str = ""
    bandwidth: int = 0
    resolution: tuple[int, int] | None = None
    codecs: str | None = None
    mime_type: str | None = None
    base_url: str = ""
    segment_template: dict[str, Any] = field(default_factory=dict)
    segment_list: list[str] = field(default_factory=list)
    init_url: str | None = None
    kind: str = "video"

    @property
    def height(self) -> int:
        return self.resolution[1] if self.resolution else 0

    def label(self) -> str:
        if self.resolution:
            return f"{self.resolution[1]}p"
        return f"{int(self.bandwidth / 1000)}kbps" if self.bandwidth else "unknown"


@dataclass
class DashManifest:
    base_url: str = ""
    duration: float = 0.0
    representations: list[Representation] = field(default_factory=list)
    is_live: bool = False

    def best(self, max_height: int | None = None) -> Representation | None:
        reps = [r for r in self.representations if r.kind == "video"] or self.representations
        if not reps:
            return None
        if max_height:
            fitting = [r for r in reps if r.height and r.height <= max_height]
            if fitting:
                return max(fitting, key=lambda r: (r.height, r.bandwidth))
        return max(reps, key=lambda r: (r.height, r.bandwidth))


def parse_mpd(text: str, base_url: str = "") -> DashManifest:
    manifest = DashManifest(base_url=base_url)
    if not text.strip():
        return manifest
    try:
        root = ElementTree.fromstring(text)
    except ElementTree.ParseError:
        return manifest

    mpd_base = ""
    base_el = _find(root, "BaseURL")
    if base_el is not None and base_el.text:
        mpd_base = base_el.text.strip()
    manifest.base_url = urljoin(base_url, mpd_base) if mpd_base else base_url

    duration = root.get("mediaPresentationDuration")
    if duration:
        manifest.duration = _parse_iso_duration(duration)
    manifest.is_live = root.get("type", "static") == "dynamic"

    for adaptation in _find_all(root, "AdaptationSet"):
        kind = (adaptation.get("mimeType") or adaptation.get("contentType") or "").lower()
        a_base = ""
        a_base_el = _find(adaptation, "BaseURL")
        if a_base_el is not None and a_base_el.text:
            a_base = a_base_el.text.strip()

        for rep in _find_all(adaptation, "Representation"):
            if _tag(rep) != "Representation":
                continue
            r_base = ""
            r_base_el = _find(rep, "BaseURL")
            if r_base_el is not None and r_base_el.text:
                r_base = r_base_el.text.strip()

            resolution = None
            if rep.get("width") and rep.get("height"):
                resolution = (int(rep.get("width")), int(rep.get("height")))
            elif adaptation.get("width") and adaptation.get("height"):
                resolution = (int(adaptation.get("width")), int(adaptation.get("height")))
            else:
                for sr in _find_all(rep, "SegmentTemplate"):
                    pass
                st = _find(rep, "SegmentTemplate") or _find(adaptation, "SegmentTemplate")
                if st is not None and st.get("width") and st.get("height"):
                    resolution = (int(st.get("width")), int(st.get("height")))

            rep_base = manifest.base_url
            if a_base:
                rep_base = urljoin(rep_base, a_base)
            if r_base:
                rep_base = urljoin(rep_base, r_base)

            template = _find(rep, "SegmentTemplate")
            if template is None:
                template = _find(adaptation, "SegmentTemplate")
            template_data: dict[str, Any] = {}
            init_url = None
            if template is not None:
                template_data = {
                    "media": template.get("media") or "",
                    "initialization": template.get("initialization") or "",
                    "startNumber": template.get("startNumber") or "1",
                    "duration": template.get("duration") or "",
                    "timescale": template.get("timescale") or "1",
                    "presentationTimeOffset": template.get("presentationTimeOffset") or "0",
                }
                if template_data["initialization"]:
                    init_url = urljoin(rep_base, template_data["initialization"])

            segments: list[str] = []
            seg_list = _find(rep, "SegmentList")
            if seg_list is None:
                seg_list = _find(adaptation, "SegmentList")
            if seg_list is not None:
                for seg in _find_all(seg_list, "SegmentURL"):
                    media = seg.get("media")
                    if media:
                        segments.append(urljoin(rep_base, media))

            if kind.startswith("video"):
                rkind = "video"
            elif kind.startswith("audio"):
                rkind = "audio"
            else:
                rkind = kind or "video"

            manifest.representations.append(
                Representation(
                    id=rep.get("id") or "",
                    bandwidth=int(rep.get("bandwidth") or 0),
                    resolution=resolution,
                    codecs=rep.get("codecs"),
                    mime_type=adaptation.get("mimeType"),
                    base_url=rep_base,
                    segment_template=template_data,
                    segment_list=segments,
                    init_url=init_url,
                    kind=rkind,
                )
            )

    return manifest


def segment_urls(rep: Representation, *, count: int = 0) -> list[str]:
    """Best-effort segment URL list for a representation."""
    if rep.segment_list:
        return list(rep.segment_list)
    template = rep.segment_template
    media = template.get("media")
    if not media:
        return []
    start = int(template.get("startNumber") or 1)
    timescale = int(template.get("timescale") or 1)
    duration = int(template.get("duration") or 0)
    total = count
    if not total and duration and timescale:
        # approximate: caller usually knows duration
        total = 0
    out = []
    for i in range(start, start + max(total, 0)):
        out.append(
            rep.base_url
            + media.replace("$Number$", str(i))
            .replace("$RepresentationID$", rep.id)
            .replace("$Bandwidth$", str(rep.bandwidth))
            .replace("$Time$", str((i - start) * duration))
        )
    return out


_ISO_RE = re.compile(r"^P(?:(?P<days>\d+)D)?T?(?:(?P<h>\d+)H)?(?:(?P<m>\d+)M)?(?:(?P<s>\d+(?:\.\d+)?)S)?$")


def _parse_iso_duration(value: str) -> float:
    m = _ISO_RE.match(value.strip())
    if not m:
        return 0.0
    parts = {k: float(v) if v else 0.0 for k, v in m.groupdict().items()}
    return (
        parts.get("days", 0) * 86400
        + parts.get("h", 0) * 3600
        + parts.get("m", 0) * 60
        + parts.get("s", 0)
    )


__all__ = ["DashManifest", "Representation", "parse_mpd", "segment_urls"]
