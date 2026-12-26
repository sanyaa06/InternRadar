"""Keep company-specific text from publisher excerpts and discovery snippets."""
import re
from urllib.parse import urlsplit

from app.services.discovery_sources import public_link

LISTICLE = re.compile(r"\b(?:top|best|leading|list of|to watch)\b.{0,90}\b(?:startups|companies|vendors)\b|"
                      r"\b(?:startups|companies|vendors)\b.{0,38}\bto watch\b", re.I)
NAVIGATION = re.compile(r"^(?:home\b|skip to\b|sign (?:up|in)\b|cookie\b|privacy policy\b|terms of use\b|"
                        r"read more\b|menu\b|related articles\b|subscribe\b|table of contents\b|explore .{0,60}:$)", re.I)
CLAIM = re.compile(r"\b(?:builds?|offers?|develops?|provides?|launched|raised|released|founded|makes?|"
                   r"supports?|powers?|uses?|announc\w+|hiring|open roles?|works?|serves?|"
                   r"is|are|enable[sd]?|helps?|allows?|include[sd]?|based|chief|founder|cto|engineer(?:ing)? lead)\b", re.I)


def named(text, name):
    return bool(name and re.search(r"(?<!\w)" + re.escape(name) + r"(?!\w)", text, re.I))


def company_subject(text, names, *, title=False):
    boundary = r"\s*[,.:;–—|\-]" if title else ","
    return any(re.search(
        r'^\s*[*“"]*' + re.escape(name) +
        r"(?:\s+(?:Pvt\.? Ltd\.?|Inc\.?|Ltd\.?|LLC))?(?=" + boundary + r"|\s+(?:"
        r"builds?|offers?|develops?|provides?|launch(?:es|ed)|rais(?:es|ed)|secur(?:es|ed)|closed|released|"
        r"makes?|supports?|powers?|uses?|announc\w+|hiring|is|was|enables?|helps?|allows?|serves?|sells?)\b|$)",
        text, re.I) for name in names)


def substantive(text):
    return len(text) >= 30 and bool(CLAIM.search(text)) and not NAVIGATION.search(text) and not LISTICLE.search(text)


def company_excerpt(value, names, *, contextual=False, title=""):
    """Return compact, verbatim lines or a single same-company passage."""
    raw = str(value or "")[:2800]
    names = tuple(name for name in names if name)
    lines = re.split(r"\n+|(?<=\s)(?=#{1,6}\s)", raw)
    is_list = bool(LISTICLE.search(title) or any(LISTICLE.search(line) for line in lines))
    selected = []
    section_level = None
    for raw_line in lines:
        line = " ".join(raw_line.split()).strip()
        if not line:
            continue
        if heading := re.match(r"^(#{1,6})\s+(.+)", line):
            if len(heading[1]) <= (section_level or 7):
                section_level = len(heading[1]) if any(named(heading[2], name) for name in names) else None
            continue
        if line.startswith("|"):
            first_cell = line.split("|")[1].strip().strip("*")
            if first_cell and any(first_cell.casefold() == name.casefold() for name in names) and len(line) >= 35:
                selected.append(line)
            continue
        if NAVIGATION.search(line):
            continue
        if section_level is not None and substantive(line):
            selected.append(line)
        elif is_list or contextual or len(lines) > 1:
            for sentence in re.split(r"(?<=[.!?])\s+", line):
                if substantive(sentence) and company_subject(sentence, names):
                    selected.append(sentence)
        elif len(line) >= 12 and not LISTICLE.search(line):
            selected.append(line)
    return " ".join(dict.fromkeys(selected))[:420]


def official_root(value):
    try:
        parsed = urlsplit(public_link(value))
    except (TypeError, ValueError, AttributeError):
        return None
    host = (parsed.hostname or "").removeprefix("www.")
    if (parsed.scheme != "https" or parsed.port not in {None, 443} or not host or parsed.query
            or parsed.path.rstrip("/") not in {"", "/en", "/en-us"}):
        return None
    if any(host == suffix or host.endswith("." + suffix) for suffix in (
        "linkedin.com", "github.com", "facebook.com", "x.com", "twitter.com", "crunchbase.com", "medium.com",
        "substack.com", "aipost.in", "wikipedia.org", "notion.site", "linktr.ee",
    )):
        return None
    return f"https://{parsed.netloc}/"


def hostname(value):
    return (urlsplit(value or "").hostname or "").removeprefix("www.")


PLATFORM_HOSTS = {
    "github.com", "github.io", "gitlab.com", "bitbucket.org", "codeberg.org", "huggingface.co",
    "medium.com", "substack.com", "dev.to", "producthunt.com", "linkedin.com", "youtube.com", "youtu.be",
    "pypi.org", "npmjs.com", "stackoverflow.com", "reddit.com", "notion.site",
}
PUBLISHER_HOSTS = {
    "aipost.in", "inc42.com", "yourstory.com", "techcrunch.com", "forbes.com", "reuters.com", "bloomberg.com",
    "analyticsindiamag.com", "economictimes.indiatimes.com", "news.ycombinator.com",
}
LIST_MARKUP = re.compile(r"(?:^|\n)#{1,6}\s|(?:^|\n)\s*\|[^\n]+\|")
INDIVIDUAL_PROJECT = re.compile(
    r"\b(?:i (?:built|made|created|developed|launched)|my (?:side|personal|weekend|student) project|"
    r"personal portfolio|hobby project|developer profile|open.source repository|fork of)\b", re.I)
PUBLISHER_BRAND = re.compile(r"[^a-z0-9]")


def host_in(host, domains):
    return any(host == domain or host.endswith("." + domain) for domain in domains)


def publisher_brand(name, host):
    if not host:
        return False
    labels = host.split(".")[:-1]
    return PUBLISHER_BRAND.sub("", name.casefold()) in {
        PUBLISHER_BRAND.sub("", part.casefold()) for part in labels if len(part) > 3
    }


def discovery_excerpt(text, name, aliases=(), title=""):
    """Project listicle text onto the named company, leaving ordinary text intact."""
    value = text or ""
    if LISTICLE.search(title or "") or LISTICLE.search(value.splitlines()[0] if value else "") or LIST_MARKUP.search(value):
        return company_excerpt(value, (name, *aliases), title=title or "")
    return value


def identity_review_reason(company):
    """Detect legacy web-only identities without changing records or their associations."""
    sources = set(company.get("sources", []))
    if not sources or not sources <= {"tavily", "gdelt-doc"}:
        return None
    host = hostname(company.get("source_url"))
    domain = hostname(company.get("website")) or company.get("domain") or ""
    if host_in(host, PLATFORM_HOSTS) or host_in(domain, PLATFORM_HOSTS):
        return "The source is a platform profile, repository, or product listing. Verify the company identity."
    if (host_in(host, PUBLISHER_HOSTS) and (domain == host or publisher_brand(company["name"], host))) or (
            domain != host and publisher_brand(company["name"], host)
            and re.search(r"/(?:news|articles?|stories|blog)(?:/|$)", company.get("source_url") or "", re.I)):
        return "The saved name or website identifies the publisher. Verify the company separately."
    if INDIVIDUAL_PROJECT.search(company.get("description") or ""):
        return "The evidence describes an individual project. Verify whether a company operates it."
    return None
