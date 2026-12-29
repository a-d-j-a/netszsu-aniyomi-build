"""Small helpers shared across modules."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Mapping
from urllib.parse import urljoin, urlsplit, urlunsplit

_WS_RE = re.compile(r"\s+")
_TAG_RE = re.compile(r"<[^>]+>")

# Headers that only make sense for the connection they were captured on.
#
# "Sec-Fetch-Site: same-origin" tells the server that the request came
# from the same origin as the page - which is true inside the browser but
# a lie when the request is replayed by the proxy or by the engine.  Hosts
# that check it answer 403, so these headers are dropped whenever a
# captured context is replayed outside the browser.  They are hints, not
# credentials: no host needs them to serve the file.
_CONTEXT_ONLY_HEADERS = frozenset(
    {
        "accept-encoding",
        "content-length",
        "host",
        "connection",
        "transfer-encoding",
        "content-type",
    }
)


def replayable_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """The captured headers that may be replayed outside the browser."""
    out: dict[str, str] = {}
    for key, value in headers.items():
        low = key.lower()
        if low in _CONTEXT_ONLY_HEADERS:
            continue
        if low.startswith("sec-fetch-"):
            continue
        out[key] = value
    return out


def clean_text(value: str | None) -> str:
    """Collapse whitespace and strip HTML tags from a string."""
    if not value:
        return ""
    value = _TAG_RE.sub(" ", value)
    value = value.replace("\u200b", "").replace("\xa0", " ")
    return _WS_RE.sub(" ", value).strip()


def strip_accents(value: str) -> str:
    """Remove diacritics so 'Pokémon' == 'Pokemon'."""
    nfkd = unicodedata.normalize("NFKD", value)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def normalize(value: str) -> str:
    """Aggressive normalisation used for fuzzy matching."""
    value = strip_accents(clean_text(value)).lower()
    return value


def slugify(value: str) -> str:
    value = strip_accents(value).lower()
    value = re.sub(r"[^a-z0-9]+", "-", value)
    return value.strip("-")


def url_domain(url: str) -> str:
    """The host of an http(s) URL.

    A browser error page (``chrome-error://chromewebdata/``) has a netloc,
    but it is not a web host: using it would send the search engine looking
    for ``site:chromewebdata`` instead of the site that was asked for.
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        return ""
    if parts.scheme and parts.scheme not in ("http", "https"):
        return ""
    host = parts.netloc.lower()
    return host[4:] if host.startswith("www.") else host


# Hosts that serve advertising, telemetry or social-sharing widgets.  A
# frame or an embed on one of them is never the player, no matter which
# site embeds it.  They are matched on the *host*, so a page whose path
# merely contains "share" is not caught.
NOISE_HOSTS = frozenset(
    {
        # advertising / telemetry
        "a-ads.com",
        "adsterra.com",
        "exoclick.com",
        "popcash.net",
        "doubleclick.net",
        "googlesyndication.com",
        "adservice.google.com",
        "adnxs.com",
        "amazon-adsystem.com",
        "criteo.com",
        "taboola.com",
        "outbrain.com",
        "adsafeprotected.com",
        "adscale.com",
        "pubmatic.com",
        "rubiconproject.com",
        "scorecardresearch.com",
        "quantserve.com",
        "hotjar.com",
        "clarity.ms",
        "google-analytics.com",
        "github.com",
        # social sharing / login
        "sharethis.com",
        "addthis.com",
        "po-share.net",
        "shareaholic.com",
        "facebook.com",
        "fbcdn.net",
        "twitter.com",
        "x.com",
        "t.me",
        "telegram.me",
        "pinterest.com",
        "linkedin.com",
        "reddit.com",
        "wa.me",
        "whatsapp.com",
        "vk.com",
        "ok.ru",
        "weibo.com",
    }
)


def is_noise_host(url: str) -> bool:
    """Is this URL served by an advertising or social-sharing widget?"""
    if not url:
        return False
    try:
        host = urlsplit(url).netloc.lower().split(":")[0]
    except ValueError:
        return False
    if not host:
        return False
    if host.startswith("www."):
        host = host[4:]
    if host in NOISE_HOSTS:
        return True
    return any(host.endswith("." + known) for known in NOISE_HOSTS)


# Host-label tokens that mark a host as an ad server whatever its name:
# ``static.a-ads.com``, ``ads.example.net``, ``adservice.foo.bar``.  This
# is deliberately matched on whole label tokens, so a media CDN whose
# name merely *contains* the letters (``adapters-cdn``, ``headstream``)
# is not caught.
_AD_HOST_TOKENS = frozenset(
    {
        "ads",
        "adservice",
        "adserver",
        "adnetwork",
        "adnxs",
        "adscale",
        "adsystem",
        "adsrvr",
        "adsterra",
        "adbuster",
        "doubleclick",
        "googlesyndication",
        "exoclick",
        "popcash",
        "popunder",
        "kboom",
    }
)


def looks_like_ad_url(url: str) -> bool:
    """Does this URL live on an advertising host?

    Ad banners are genuine playable media files, so without this check an
    ad that happened to play beats the real player in every ranking - and
    ``_has_verified`` would stop the crawl on an advertisement.  The match
    is on host-label tokens only: paths are ignored, so a stream served
    from ``/ads-trailer.mp4`` on a real CDN is not penalised.
    """
    if not url:
        return False
    if is_noise_host(url):
        return True
    try:
        host = urlsplit(url).netloc.lower().split("@")[-1].split(":")[0]
    except ValueError:
        return False
    if not host:
        return False
    tokens = set(re.split(r"[^a-z0-9]+", host)) - {""}
    return bool(tokens & _AD_HOST_TOKENS)


def url_path(url: str) -> str:
    try:
        return urlsplit(url).path
    except ValueError:
        return ""


def _fix_scheme_slashes(url: str) -> str:
    """Collapse ``https:///host`` to ``https://host``.

    Mined URLs occasionally arrive with a triple slash (a joins bug or
    a doubled separator in a page config); the empty host then makes
    every downstream fetch fail with "no host given".
    """
    return re.sub(r"^(https?)://{2,}", r"\1://", url, flags=re.I)


def absolutize(base: str, href: str) -> str:
    """Resolve ``href`` against ``base``; tolerate malformed URLs."""
    if not href:
        return ""
    href = href.strip()
    if href.startswith(("http://", "https://")):
        return _fix_scheme_slashes(href)
    if not base:
        return href
    try:
        return _fix_scheme_slashes(urljoin(base, href))
    except ValueError:
        return href


def strip_query(url: str) -> str:
    try:
        parts = urlsplit(url)
        return urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
    except ValueError:
        return url


def query_params(url: str) -> dict[str, str]:
    from urllib.parse import parse_qs

    try:
        return {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
    except ValueError:
        return {}


def truncate(value: str, limit: int = 300) -> str:
    value = clean_text(value)
    if len(value) <= limit:
        return value
    return value[: limit - 1].rstrip() + "…"


def unique_stable(items):
    """De-duplicate an iterable while preserving order."""
    seen = set()
    out = []
    for item in items:
        key = item if isinstance(item, (str, int, float, tuple)) else repr(item)
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


__all__ = [
    "absolutize",
    "clean_text",
    "is_noise_host",
    "looks_like_ad_url",
    "normalize",
    "query_params",
    "slugify",
    "strip_accents",
    "strip_query",
    "truncate",
    "unique_stable",
    "url_domain",
    "url_path",
]
