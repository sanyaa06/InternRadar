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


def non_company_label(name):
    """Identify headings and sentence fragments before checking positive identity evidence."""
    label = " ".join(re.findall(r"\w+", name.casefold()))
    return bool(not label or "?" in name or re.fullmatch(
        r"(?:faq(?:s)?|frequently asked questions|about(?: us)?|conclusion|key takeaways|"
        r"overview|definition|introduction|summary|finally|this|next|for the rest|read more|funding rounds?)", label
    ) or re.match(r"^(?:(?:an?|the|this|these|those)\s+|(?:what|which|when|where|why|how)\s+|"
                  r"(?:top|best)\s+(?:\d+\s+)?(?:startups|companies)|(?:recent|latest)\s+funding)", label))


def scoped_company_proof(name, excerpt):
    if non_company_label(name):
        return False
    # The caller's synthetic heading prefix is insufficient. Require a named claim.
    return any(company_subject(part, (name,)) and substantive(part) and
               not re.match(rf"^\s*{re.escape(name)}\s+(?:what|why|how|when|where)\b", part, re.I)
               for part in re.split(r"(?<=[.!?])\s+|\n+", excerpt))


WEB_DISCOVERY_SOURCES = {"tavily", "gdelt-doc"}
PRODUCT_ENTITIES = {"emerging product", "independent developer project", "open-source project"}
GENERIC_PITCH = re.compile(
    r"\b(?:pushing the boundaries|cutting[- ]edge|revolutionizing|transforming industries|"
    r"innovative solutions|leverag(?:es|ing) (?:the power of )?(?:ai|artificial intelligence))\b", re.I
)
PRODUCT_DETAIL = re.compile(
    r"\b(?:builds?|develops?|offers?|provides?|sells?|operates?|automates?|enables?|"
    r"deploys?|monitors?|detects?|processes?|designed for|used by)\b", re.I
)
EXCHANGE = r"(?:NYSE|Nasdaq|HKEX|Hong Kong Stock Exchange|London Stock Exchange|BSE|NSE)"
PUBLIC_LISTING = (
    rf"(?:(?:is|was) (?:a )?publicly (?:listed|traded)\b|"
    rf"(?:(?:is|was) (?:listed|traded)|trades) on (?:the )?{EXCHANGE}\b|"
    rf"\(\s*{EXCHANGE}\s*:\s*[A-Z0-9]{{1,10}}\s*\))"
)


def generic_company_pitch(text):
    plain_claim = re.fullmatch(
        r"[^.!?]{2,80}\s+is (?:an? )?(?:AI|artificial intelligence|technology|software) "
        r"(?:company|start[- ]?up|business)[.!?]?",
        text.strip(), re.I,
    )
    return bool(plain_claim or GENERIC_PITCH.search(text) and not PRODUCT_DETAIL.search(text))


def listed_company_evidence(company, evidence):
    names = (company["name"], *company.get("aliases", []))
    domain = hostname(company.get("website")) or company.get("domain") or ""
    for item in evidence:
        host = hostname(item["url"])
        if not host or not (host_in(host, {domain}) or host_in(host, PUBLISHER_HOSTS | {
            "sec.gov", "nyse.com", "nasdaq.com", "hkex.com.hk", "londonstockexchange.com"
        })):
            continue
        for sentence in re.split(r"(?<=[.!?])\s+|\n", item["excerpt"]):
            if any(re.match(
                rf'^\s*[*“"]*{re.escape(name)}(?:\s+(?:Inc\.?|Ltd\.?|PLC))?\s+{PUBLIC_LISTING}',
                sentence, re.I,
            ) for name in names):
                return item["url"]
    return None


def is_product_lead(company):
    return company.get("entity_type") in PRODUCT_ENTITIES and company.get("maturity") != "mature"


def radar_source_issue(company):
    sources = set(company.get("sources", []))
    if sources and sources <= WEB_DISCOVERY_SOURCES:
        if generic_company_pitch(company.get("description") or ""):
            return "Web evidence is promotional and lacks a concrete product claim"
        if not company.get("website") and LISTICLE.search(company.get("source_title") or ""):
            return "Listicle mention lacks independent company identity evidence"
    return None


def radar_identity_issue(company):
    if company.get("identity_review"):
        return company["identity_review"]
    if non_company_label(company["name"]):
        return "Name is an article heading or descriptive fragment"
    if (hostname(company.get("source_url")) in {"seedtable.com", "www.seedtable.com"}
            and DIRECTORY_DESCRIPTOR.search(company["name"]) and not company.get("website")):
        return "Directory industry may have been concatenated with the company name"
    if company.get("website"):
        return None
    sources = set(company.get("sources", []))
    if sources and sources <= WEB_DISCOVERY_SOURCES and not (
        scoped_company_proof(company["name"], company.get("description") or "") or
        any(field.get("excerpt", "").startswith(company["name"] + " · ") for field in company.get("evidence", []))
    ):
        return "Web-only record lacks positive company-specific evidence"
    return None


DIRECTORY_DESCRIPTOR = re.compile(
    r"(?<=[a-z0-9])(?P<descriptor>Manufacturing|Agricultural technology|Medical imaging|Software as a service\b.*|"
    r"Electric vehicle manufacturing|E-commerce|Financial technology|Financial services|Online marketplace|"
    r"Logistics software|Healthcare technology|Enterprise software|Industrial automation)$"
)


def company_entity(company):
    sources = set(company.get("sources", []))
    if sources != {"show-hn"} or company.get("maturity") in {"early", "growing", "mature"}:
        return "company"
    description = company.get("description") or ""
    if re.search(r"\bopen[- ]source\b", description, re.I):
        return "open-source project"
    if INDIVIDUAL_PROJECT.search(description):
        return "independent developer project"
    return "emerging product"
