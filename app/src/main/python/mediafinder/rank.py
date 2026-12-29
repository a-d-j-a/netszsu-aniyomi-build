"""Generic text relevance scoring for picking "the right result".

No site knowledge is used here.  The algorithm combines:

* token recall / precision against the query
* fuzzy (character-level) similarity, so typos and reordered words still match
* URL-slug similarity, because many sites put the title in the URL
* structural priors that hold true across the web (an item page beats a
  category page; a title containing "watch"/"video" beats a nav link)
* negative priors for links that are almost never the intended target
  (login, language switch, pagination, social sharing, ...)
"""

from __future__ import annotations

import difflib
import re
from dataclasses import dataclass

from .util import normalize, strip_accents, url_path, url_domain

# Words that carry no discriminating power in a title.
STOPWORDS: set[str] = {
    "a", "an", "the", "and", "or", "of", "in", "on", "at", "to", "for", "with",
    "by", "from", "is", "are", "was", "were", "be", "been", "it", "its", "this",
    "that", "these", "those", "full", "movie", "film", "video", "watch", "online",
    "free", "hd", "new", "best", "top", "site", "www", "com", "net", "org",
    "download", "stream", "player", "embed", "official", "video", "videos",
}

# Links that are essentially never "the result" the user wants.
NEGATIVE_URL_TOKENS = (
    "/login", "/signin", "/sign-in", "/register", "/signup", "/sign-up",
    "/account", "/profile", "/logout", "/privacy", "/terms", "/cookie",
    "/subscribe", "/donate", "/contact", "/about", "/careers", "/press",
    "/advertise", "/legal", "/faq", "/help", "/support",
)

NEGATIVE_TITLE_WORDS = {
    "login", "sign in", "signin", "register", "signup", "sign up", "log out",
    "logout", "privacy policy", "terms of service", "cookie policy", "contact us",
    "about us", "advertise", "newsletter", "subscribe", "donate", "next",
    "previous", "prev", "more", "home", "menu", "search", "sign", "log in",
    "skip to content", "toggle navigation", "share on", "follow us",
    "all rights reserved", "cookie", "privacy", "terms", "jobs", "careers",
    "404", "page not found", "access denied",
    # Social and chat links are never the title.
    "discord", "telegram", "twitter", "facebook", "instagram", "reddit",
    "tiktok", "whatsapp", "mastodon", "twitch", "t.me", "telegram.me",
    # Widgets that show a random item.
    "surprise me", "random", "shuffle",
}

# Multi-word noise labels, checked against the title's *token set* rather
# than as a substring.  "Privacy And Cookies Policy" does not contain the
# phrase "privacy policy", but it does contain every word of it.
NEGATIVE_TITLE_PHRASES = {
    "privacy policy", "terms of service", "cookie policy", "contact us",
    "about us", "sign in", "sign up", "log in", "log out", "skip to content",
    "toggle navigation", "share on", "follow us", "all rights reserved",
    "page not found", "access denied", "search results for", "view all",
    "see all", "show more", "load more", "browse all", "advanced search",
    "surprise me", "random title",
}

# A *derivative* of a title: a short extra, a recap, a preview.  When the
# query asks for the plain title ("nisekoi"), the series page is the better
# answer than the OVA page - but when the query asks for the derivative
# ("nisekoi ova"), it is the other way round.
DERIVATIVE_TOKENS = {
    "ova", "oad", "ona", "movie", "film", "special", "sp", "recap",
    "preview", "pv", "cm", "bonus", "extra", "compilation", "digest",
    "highlight", "clip", "trailer", "teaser",
}

# Multi-language equivalents of "login"/"register" style noise.
MULTILINGUAL_NOISE = {
    "einloggen", "anmelden", "registrieren", "connexion", "inscription",
    "iniciar sesión", "registrarse", "accedi", "registrati", "登录", "注册",
    "ログイン", "登録", "로그인", "회원가입", "вход", "регистрация",
    "iniciar sesión", "entrar", "cadastrar",
}

# Aggregate links that merely *contain* the query.  "All results for
# 'nisekoi'" scores a perfect phrase match, but it is a container, not the
# title the user asked for.  These are generic labels, not site knowledge.
NAV_LABEL_RE = re.compile(
    r"^(?:all\s+(?:results?|episodes?|videos?|movies?|shows?|anime)\b"
    r"|view\s+all\b"
    r"|see\s+all\b"
    r"|show\s+(?:all|more)\b"
    r"|load\s+more\b"
    r"|browse(?:\s+all)?\b"
    r"|search\s+results?\b"
    r"|results?\s+for\b"
    r"|return\s+(?:to\s+)?(?:home|back)\b"
    r"|go\s+back\b"
    r"|back\s+to\b"
    r"|skip\s+to\b"
    r"|(?:next|previous|prev)\s+page\b"
    r"|main\s+menu\b"
    r"|open\s+menu\b"
    r"|toggle\s+navigation\b"
    r"|\d+\s+results?\b)",
    re.I,
)

# The same idea, but for labels that only *end* with the phrase
# ("Nisekoi - All Episodes").
NAV_LABEL_ANY_RE = re.compile(
    r"\b(?:view|see|show|browse)\s+all\b"
    r"|\ball\s+(?:results?|episodes?)\b"
    r"|\bload\s+more\b",
    re.I,
)

# A filter-reset button is not a search result.
_RESET_LABEL_RE = re.compile(
    r"^(?:reset|clear)\s+(?:search\s+)?(?:filters?|search)?\s*$", re.I
)

# A title that is nothing but a year is a fragment of an item, not the item.
_YEAR_ONLY_RE = re.compile(r"^\s*(?:19|20)\d{2}\s*$")

# Card titles often start with the button that links to the item:
# "Watch now A Record of a Mortal's Journey to Infinity".  Only multi-word
# labels are stripped, so a title that merely starts with "Watch" (or
# "Play") survives.
ACTION_PREFIX_RE = re.compile(
    r"^\s*(?:watch now|play now|stream now|view now|read more|watch full|"
    r"watch episode|play episode|watch online|watch free|play free|"
    r"download now|free download|continue watching)\b[\s:–-]*",
    re.I,
)


def strip_action_prefix(title: str) -> str:
    """Remove a leading "Watch now"-style label from a card title."""
    if not title:
        return title
    stripped = ACTION_PREFIX_RE.sub("", title, count=1).strip()
    return stripped if len(stripped) >= 3 else title


# Separators and decoration that a layout leaves at the end of a title.
_TRAILING_NOISE_RE = re.compile(r"[\s:·|\-–—_.,]+$")

# Words that are part of an image file name rather than the title: a card
# that links its cover image leaks "cover" or "poster" into the text.
_IMAGE_WORD_RE = re.compile(
    r"\s+(?:cover|poster|thumb|thumbnail|banner|image|img|full|hd|fhd)\s*$",
    re.I,
)


def clean_title(title: str) -> str:
    """Trim the decoration a page layout leaves around a title."""
    if not title:
        return title
    out = _TRAILING_NOISE_RE.sub("", title).strip()
    # Only drop an image word when something is left behind.
    trimmed = _IMAGE_WORD_RE.sub("", out).strip()
    if len(trimmed) >= 3:
        out = trimmed
    return out or title.strip()


def _edit_distance(a: str, b: str, *, limit: int) -> int:
    """Levenshtein distance, abandoned as soon as it exceeds ``limit``."""
    if a == b:
        return 0
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        current = [i]
        row_best = i
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            value = min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + cost,
            )
            current.append(value)
            if value < row_best:
                row_best = value
        if row_best > limit:
            return limit + 1
        previous = current
    return previous[-1]


POSITIVE_URL_TOKENS = (
    "/video/", "/videos/", "/watch", "/episode", "/movie/", "/film/",
    "/stream/", "/play/", "/media/", "/embed/", "/clip/", "/item/", "/post/",
)

POSITIVE_TITLE_WORDS = (
    "episode", "season", "trailer", "official video", "full movie", "part 1",
    "part 2", "hd", "1080p", "720p", "4k",
)

_TOKEN_RE = re.compile(r"[a-z0-9]+", re.I)
_QUALITY_RE = re.compile(r"\b(\d{3,4})[pi]\b|\b(4k|8k|uhd|fhd|hd|sd)\b", re.I)
_QUALITY_ALIAS_RE = re.compile(r"^(\d{3,4})[pi]$")


def tokenize(value: str, *, keep_stopwords: bool = False) -> list[str]:
    if not value:
        return []
    value = strip_accents(value).lower()
    tokens = _TOKEN_RE.findall(value)
    if keep_stopwords:
        return tokens
    out = [t for t in tokens if t not in STOPWORDS and len(t) > 1]
    # Keep numeric tokens (years, resolutions, episode numbers).
    out += [t for t in tokens if t.isdigit() and t not in out]
    # "1080p" should also satisfy a query that says "1080".
    for token in list(tokens):
        m = _QUALITY_ALIAS_RE.match(token)
        if m and m.group(1) not in out:
            out.append(m.group(1))
    return out


@dataclass
class ScoredText:
    score: float
    reasons: list[str]


def text_similarity(query: str, target: str) -> ScoredText:
    """Similarity between a query and a candidate string (0..1)."""
    reasons: list[str] = []
    q_raw = normalize(query)
    t_raw = normalize(target)
    if not q_raw or not t_raw:
        return ScoredText(0.0, reasons)

    q_tokens = tokenize(q_raw)
    t_tokens = tokenize(t_raw)
    if not q_tokens:
        q_tokens = _TOKEN_RE.findall(q_raw)

    score = 0.0

    # 1. Exact phrase containment is the strongest signal.
    if q_raw and len(q_raw) > 2 and q_raw in t_raw:
        score += 0.55
        reasons.append("phrase")

    # 1b. Squashed equality: word boundaries differ between catalogue
    # titles and site listings ("dandadan" vs "Dan Da Dan",
    # "shingeki no kyojin" as one slug).  The letters are identical,
    # so the token-overlap path below must not reject the match.
    q_squash = re.sub(r"[^a-z0-9]+", "", q_raw)
    t_squash = re.sub(r"[^a-z0-9]+", "", t_raw)
    if len(q_squash) > 3 and q_squash == t_squash:
        score += 0.55
        reasons.append("squashed-phrase")
    elif len(q_squash) > 4 and (q_squash in t_squash or t_squash in q_squash):
        score += 0.4
        reasons.append("squashed-substring")

    # 2. Token overlap.
    if q_tokens:
        qset = set(q_tokens)
        tset = set(t_tokens)
        overlap = qset & tset
        recall = len(overlap) / len(qset)
        precision = len(overlap) / len(tset) if tset else 0.0
        score += 0.45 * recall + 0.15 * precision
        if overlap:
            reasons.append("tokens:" + ",".join(sorted(overlap)))

        # 3. Fuzzy matching for near-misses (typos, plural, hyphenation).
        #    A *typo* is one edit; two edits in a seven-letter word is a
        #    different word.  Without the edit budget "nisekoi" matches
        #    "isekai" and the engine plays the wrong title.
        fuzzy = 0.0
        for qt in qset:
            best = 0.0
            budget = 1 if len(qt) <= 8 else 2
            for tt in tset:
                if abs(len(tt) - len(qt)) > max(4, len(qt) // 2):
                    continue
                ratio = difflib.SequenceMatcher(None, qt, tt).ratio()
                if ratio <= 0.72:
                    continue
                if _edit_distance(qt, tt, limit=budget) > budget:
                    continue
                if ratio > best:
                    best = ratio
            fuzzy = max(fuzzy, best)
        if fuzzy > 0.72:
            score += 0.2 * fuzzy
            reasons.append(f"fuzzy:{fuzzy:.2f}")

    # 4. Character-level similarity of the whole strings.
    ratio = difflib.SequenceMatcher(None, q_raw, t_raw).ratio()
    if ratio > 0.62:
        score += 0.15 * ratio

    return ScoredText(min(score, 1.6), reasons)


def _quality_tokens(value: str) -> set[str]:
    return {m.group(0).lower() for m in _QUALITY_RE.finditer(value or "")}


def score_result(
    query: str,
    *,
    title: str,
    snippet: str,
    url: str,
    position: int = 0,
    site_domain: str = "",
) -> ScoredText:
    """Combined relevance score for one search result."""
    reasons: list[str] = []
    score = 0.0

    # "Watch now A Record of a Mortal's Journey to Infinity" is a card
    # whose link text starts with a button label.  Score the title itself.
    title = strip_action_prefix(title or "")
    title = clean_title(title)

    title_sim = text_similarity(query, title)
    score += 1.6 * title_sim.score
    reasons += title_sim.reasons

    # Exact-title dominance: a result whose whole title IS the query
    # must beat spin-offs/documentaries that merely contain the query
    # phrase ("Breaking Bad" vs "No Half Measures: Creating the Final
    # Season of Breaking Bad").  Token recall alone scores those
    # equally, and snippet/id priors then pick the wrong show.
    q_norm = normalize(query)
    t_norm = normalize(title)
    if q_norm and t_norm:
        if t_norm == q_norm:
            score += 1.2
            reasons.append("exact-title")
        elif re.sub(r"[^a-z0-9]+", "", q_norm) == re.sub(r"[^a-z0-9]+", "", t_norm):
            score += 1.0
            reasons.append("exact-title-squashed")

    if snippet:
        snip_sim = text_similarity(query, snippet)
        score += 0.45 * snip_sim.score
        if snip_sim.reasons:
            reasons.append("snippet")

    # URL slug often mirrors the title.
    slug = re.sub(r"[-_/]+", " ", url_path(url))
    slug_sim = text_similarity(query, slug)
    score += 0.6 * slug_sim.score
    if slug_sim.reasons:
        reasons.append("slug")

    low_url = url.lower()
    low_title = (title or "").lower()

    # Domain consistency: the site we asked should not link to a random domain.
    if site_domain and url_domain(url):
        if url_domain(url) == site_domain:
            score += 0.12
            reasons.append("same-domain")
        else:
            score -= 0.25
            reasons.append("off-domain")

    # Structural priors.
    if any(tok in low_url for tok in POSITIVE_URL_TOKENS):
        score += 0.18
        reasons.append("item-url")
    if any(word in low_title for word in POSITIVE_TITLE_WORDS):
        score += 0.08
        reasons.append("media-title")
    if re.search(r"/\d{4,}(?:\D|$)", low_url):
        score += 0.10
        reasons.append("numeric-id")

    # Quality tokens in the query should be present in the title/url.
    q_quality = _quality_tokens(query)
    if q_quality:
        if _quality_tokens(title) & q_quality or _quality_tokens(url) & q_quality:
            score += 0.2
            reasons.append("quality")
        else:
            score -= 0.12
            reasons.append("quality-missing")

    # Negative priors.
    if any(tok in low_url for tok in NEGATIVE_URL_TOKENS):
        score -= 0.9
        reasons.append("utility-url")
    stripped_title = re.sub(r"[\s\-_/]+", " ", low_title).strip()
    if any(bad in stripped_title for bad in NEGATIVE_TITLE_WORDS):
        score -= 0.8
        reasons.append("utility-title")
    if any(bad in stripped_title for bad in MULTILINGUAL_NOISE):
        score -= 0.6
        reasons.append("noise-title")

    # The same labels, but matched against the title's token set so that
    # "Privacy And Cookies Policy" is caught as the privacy policy it is.
    title_tokens = set(re.findall(r"[a-z0-9]+", low_title))
    for phrase in NEGATIVE_TITLE_PHRASES:
        phrase_tokens = set(phrase.split())
        if phrase_tokens and phrase_tokens <= title_tokens:
            score -= 0.8
            reasons.append("utility-title")
            break

    # "All results for 'nisekoi'" contains the query perfectly, but it is a
    # container that lists many titles - clicking it lands on a listing
    # page, not on the title the user asked for.
    if NAV_LABEL_RE.match(stripped_title) or NAV_LABEL_ANY_RE.search(stripped_title):
        score -= 1.0
        reasons.append("nav-label")

    # A bare year is a fragment of an item (the season badge), not a title.
    if _YEAR_ONLY_RE.match(title or ""):
        score -= 0.5
        reasons.append("fragment-title")

    # A filter-reset button is not a result either.
    if _RESET_LABEL_RE.match(stripped_title):
        score -= 1.0
        reasons.append("nav-label")

    # A derivative of the title ("Nisekoi OVA") is a worse answer for a
    # plain query than the series page itself.  When the query names the
    # derivative, the penalty does not apply.
    title_tokens = set(re.findall(r"[a-z0-9]+", low_title))
    query_tokens = set(re.findall(r"[a-z0-9]+", normalize(query).lower()))
    derivative = {
        token
        for token in title_tokens
        if any(
            token == word or (token.startswith(word) and len(token) <= len(word) + 4)
            for word in DERIVATIVE_TOKENS
        )
    }
    if derivative and not (derivative & query_tokens):
        # A long snippet on an OVA card can otherwise outscore the real
        # series: the snippet bonus is worth 0.45, so a token penalty
        # must be larger than that to settle the comparison.
        score -= 0.8
        reasons.append("derivative-title")

    # The site's own homepage is never the answer to a title search.  It
    # shows up constantly when a search box could not be used and the
    # engine fell back to the site's navigation links.
    if not url_path(url).strip("/"):
        score -= 1.2
        reasons.append("homepage")

    # Position prior: earlier is better, but weakly (a good match at #7 can
    # still beat a junk match at #1).
    score += 0.30 / (1.0 + position * 0.25)

    # Very short titles are usually navigation labels rather than content.
    if len(title.strip()) < 4:
        score -= 0.4
        reasons.append("short-title")

    return ScoredText(score, reasons)


__all__ = [
    "NEGATIVE_TITLE_WORDS",
    "NEGATIVE_URL_TOKENS",
    "POSITIVE_TITLE_WORDS",
    "POSITIVE_URL_TOKENS",
    "ScoredText",
    "STOPWORDS",
    "score_result",
    "text_similarity",
    "tokenize",
]
