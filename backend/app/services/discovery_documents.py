"""Extract bounded, company-specific facts from published search snippets."""
import re
from dataclasses import asdict, dataclass, replace

from app.services.company_evidence import (
    INDIVIDUAL_PROJECT, LISTICLE, PLATFORM_HOSTS, PUBLISHER_HOSTS, host_in, hostname, publisher_brand, non_company_label, scoped_company_proof, DIRECTORY_DESCRIPTOR, generic_company_pitch,
)
from app.services.discovery_intent import PLACES, STAGES, constraints_match, location_matches, normalize, topic_match
from app.services.discovery_sources import Candidate, public_link
from app.services.discovery_web import NAMED_EVENT, NAMED_STARTUP, normalize_hit

MAX_ENTRIES = 20
HEADER = re.compile(r"^\s{0,3}#{1,6}\s+(.+?)\s*$")
ITEM = re.compile(r"^\s*(?:\d{1,3}[.)]|[-*•])\s+(.+)$")
LINK = re.compile(r"\[([^\]]+)\]\((https?://[^\s)]+)\)")
NAME = re.compile(r"[A-Z0-9][\w .&+'’/-]{1,69}\Z")
NOT_A_NAME = re.compile(
    r"^(?:top|best|list|about|other|why|how|key|looking|visit|read|learn|founded|headquarters|funding|"
    r"industr(?:y|ies)|sector|website|ceo|founder|location|source|company|startup|table|directory|"
    r"companies\b|the\b|government\b|news\b|categories|overview|conclusion|explore|stage|contact)\b", re.I,
)
PRODUCT_ONLY = re.compile(r"\b(?:side project|personal project|open.source repo(?:sitory)?|student project)\b", re.I)
PLACE_LABELS = {
    alias: ("Delhi NCR" if place == "delhi ncr" else alias.title())
    for place, aliases in PLACES.items() if place != "remote" for alias in aliases
}
PLACE_PATTERN = "|".join(re.escape(name) for name in sorted(PLACE_LABELS, key=len, reverse=True))
LOCATION_CLAIM = re.compile(
    rf"\b(?:based in|headquartered in|headquarters(?: is| are|:)?|h[xq] *:|location *:)\s+({PLACE_PATTERN})\b"
    rf"|\b({PLACE_PATTERN})[- ](?:based|headquartered)\b|\bhq[ :]+({PLACE_PATTERN})\b", re.I)
STAGE_CLAIM = re.compile(rf"\b({STAGES.replace('pre seed', 'pre[- ]seed')})\b", re.I)
SUBJECT = re.compile(
    r"^(?P<name>[A-Z0-9][\w .&'’+-]{1,69}?)\s+(?i:is an?|was founded|has raised|raises|raised|"
    r"builds|develops|operates|offers|provides)\b")
COMPANY_CONTEXT = re.compile(r"\b(?:companies|startups|startup directory|portfolio companies|company profiles)\b", re.I)
MENTIONS = re.compile(r"\b(?:companies|startups) such as ([^.;:]{3,150}?)(?= (?:build|operate|are|develop|include)\b|[.;]|$)", re.I)
DESCRIPTION = re.compile(r"\b(?:start[- ]?up|company|business|platform|provides|develops|builds|operates|"
                         r"founded|funding|software|solutions|marketplace|services|products?)\b", re.I)


@dataclass
class Entry:
    name: str
    excerpt: str
    location: str | None = None
    industry: str | None = None
    stage: str | None = None
    website: str | None = None
    structured: bool = False


def clean(value):
    return " ".join(re.sub(r"[*`]", "", LINK.sub(r"\1", value)).split())


def name_text(value):
    value = re.sub(r"\s*\[\.{3}\]$", "", clean(value)).strip(" :–—")
    if (value and NAME.fullmatch(value) and not NOT_A_NAME.search(value)
            and not re.match(r"^\d+\s*[.)]", value)
            and not re.search(r"\b(?:startups|companies|directory|ecosystem|region|top \d+)\b", value, re.I)):
        return value
    return None


def safe_website(value, source):
    if not value:
        return None
    if link := LINK.search(value):
        value = link[2]
    value = value.strip().rstrip("/")
    if not value.startswith(("https://", "http://")):
        if not re.fullmatch(r"(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+", value, re.I):
            return None
        value = "https://" + value
    try:
        url = public_link(value)
        host = hostname(url)
        if host and host != hostname(source) and not host_in(host, PLATFORM_HOSTS):
            return url
    except ValueError:
        pass
    return None


def place_value(value):
    pieces = [normalize(piece) for piece in re.split(r"[,/;|]", value or "")]
    if pieces and pieces[0] in PLACE_LABELS:
        # Prefer the explicitly named city to trailing regional qualifiers.
        return PLACE_LABELS[pieces[0]]
    return None


def entries_from_tables(lines, source):
    columns = None
    for line in lines:
        if line.count("|") < 2:
            columns = None
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        keys = [normalize(cell) for cell in cells]
        if any(key in {"startup", "name", "company", "company name", "startup name", "organization"} for key in keys):
            columns = keys
            continue
        if not columns or len(cells) != len(columns) or not any(char.isalnum() for char in line):
            continue
        fields = dict(zip(columns, cells))
        label = next(fields[key] for key in columns if key in {"startup", "name", "company", "company name", "startup name", "organization"})
        explicit_industry = next((clean(value) for key, value in fields.items() if key in {"industry", "sector", "focus area", "category"} and clean(value)), None)
        glued = DIRECTORY_DESCRIPTOR.search(clean(label))
        if glued and not (hostname(source) in {"seedtable.com", "www.seedtable.com"} or
                          (explicit_industry and normalize(explicit_industry) == normalize(glued["descriptor"])) or
                          (not explicit_industry and {"stage", "score"} <= fields.keys())):
            glued = None
        name = name_text(clean(label)[:glued.start()] if glued else label)
        if not name:
            continue
        location = next((place_value(value) for key, value in fields.items()
                         if key in {"location", "headquarters", "hq", "based in", "city"} and place_value(value)), None)
        industry = next((clean(value) for key, value in fields.items()
                         if key in {"industry", "sector", "focus area", "category"} and clean(value)), None)
        industry = industry or (glued["descriptor"] if glued else None)
        stage = next((clean(value) for key, value in fields.items() if key in {"stage", "funding stage"}
                      and re.fullmatch(STAGES, normalize(value))), None)
        site = next((safe_website(value, source) for key, value in fields.items()
                     if key in {"website", "official website", "company website", "homepage"} and safe_website(value, source)), None)
        # Preserve header labels alongside cells so the geographic claim stays intelligible.
        excerpt = f"{name} · " + " · ".join(f"{key}: {clean(value)}" for key, value in fields.items()
                                            if value and value != label and re.search(r"\w", value))
        yield Entry(name, excerpt, location, industry, stage, site, structured=bool(location or industry or stage or site))


def facts_from_text(name, excerpt, source, structured=False):
    location = next((PLACE_LABELS.get(normalize(next(part for part in match.groups() if part)))
                     for match in LOCATION_CLAIM.finditer(excerpt)), None)
    stage_match = STAGE_CLAIM.search(excerpt) if re.search(r"\b(?:funding|raised|round|bootstrapped|stage)\b", excerpt, re.I) else None
    industry_match = re.search(r"\b(?:sector|industry|focus area)\s*:\s*([^.;|·]{2,75})", excerpt, re.I)
    website_match = re.search(r"\b(?:official website|company website|website)\s*:\s*(https?://[^\s,)]+)", excerpt, re.I)
    return Entry(name, excerpt, location, clean(industry_match[1]) if industry_match else None,
                 stage_match[0] if stage_match else None, safe_website(website_match[1].rstrip(".;"), source) if website_match else None,
                 structured)


def entries_from_sections(lines, source, company_context):
    active = None
    block = []

    def entry(name, lines):
        body = " ".join(lines)
        facts = [part for part in re.split(r"(?<=[.!?])\s+|\n+", body) if scoped_company_proof(name, part)]
        excerpt = " ".join(facts) if facts else f"{name} {body}".strip()
        return facts_from_text(name, excerpt, source, company_context and bool(facts))

    for line in [*lines, "# End of excerpt"]:
        heading = HEADER.match(line)
        item = ITEM.match(line)
        if heading or item or line.startswith("|"):
            if active:
                yield entry(active, block)
            active, block = None, []
            if not (heading or item):
                continue
            content = re.sub(r"^\d{1,3}[.)]\s+", "", (heading or item)[1])
            label, *description = re.split(r"\s*[–—:]\s+|\s+-\s+", content, maxsplit=1)
            active = name_text(label)
            if non_company_label(label):
                yield Entry(clean(label), "")
                active = None
            if active:
                block = [clean(part) for part in description]
                if block and re.match(r"^(?:builds?|develops?|offers?|provides?|operates?|makes?|serves?|raises?|raised)\b",
                                      block[0], re.I):
                    block[0] = f"{active} {block[0]}"
        elif active and line.strip():
            block.append(clean(line))
            if len(block) == 2:
                yield entry(active, block)
                active, block = None, []


def entries_from_directory(lines, source):
    fields = {}
    keys = r"company(?: name)?|startup(?: name)?|name|headquarters|location|hq|city|industry|sector|stage|funding stage|website"
    for line in [*lines, "Company:"]:
        if not (match := re.match(rf"^\s*[*-]*\s*({keys})\s*:\s*(.*?)\s*$", line, re.I)):
            continue
        key, value = match[1].casefold(), match[2]
        if key in {"company", "company name", "startup", "startup name", "name"}:
            if fields.get("name"):
                name = fields["name"]
                location = next((place_value(fields.get(key)) for key in ("headquarters", "location", "hq", "city")
                                 if place_value(fields.get(key))), None)
                stage = fields.get("funding stage") or fields.get("stage")
                if not re.fullmatch(STAGES, normalize(stage)):
                    stage = None
                industry = fields.get("industry") or fields.get("sector")
                website = safe_website(fields.get("website"), source)
                excerpt = " · ".join(f"{field}: {clean(value)}" for field, value in fields.items())
                yield Entry(name, excerpt, location, industry, stage, website, bool(location or industry or website or stage))
            fields = {"name": name_text(value)}
        elif fields.get("name") and value:
            fields[key] = value


def entries_from_article(lines, source):
    for line in lines:
        if line.startswith(("|", "#")) or ITEM.match(line):
            continue
        for text in re.split(r"(?<=[.!?])\s+|;\s+(?=[A-Z])", clean(line)):
            text = re.sub(r"^(?:for instance|for example|among others),[ ]+", "", text, flags=re.I)
            identity = NAMED_STARTUP.match(text) or NAMED_EVENT.match(text)
            hq = re.match(r"^(?:(?:Digital commerce|Technology|Software|Fintech) [a-z]+ )?"
                          r"(?P<name>[A-Z0-9][\w .&'’-]{1,55}?)\s*\((?:HQ|headquarters|based in)[: ]+(?P<place>[^)]+)\)", text, re.I)
            if hq and (hq_name := name_text(hq["name"])) and (place := place_value(hq["place"])):
                yield Entry(hq_name, text, location=place, structured=bool(DESCRIPTION.search(text) or
                           re.search(r"\b(?:acquires|operates|serves|owns|scales|employs)\b", text, re.I)))
            hint = identity or SUBJECT.match(text)
            if hint and (name := name_text(hint["name"])):
                entry = facts_from_text(name, text, source, bool(identity))
                if entry.location and re.search(r"\b(?:headquartered|hq|company|agency|incubator|lender|manufacturer|operator)\b", text, re.I):
                    entry.structured = True
                yield entry
            for mention in MENTIONS.finditer(text):
                for part in re.split(r",\s*|\s+and\s+", mention[1]):
                    if name := name_text(part):
                        yield Entry(name, f"{name} is mentioned in the source's company list.")


def document_type(hit, entries, known, table):
    host = hostname(hit.url)
    if host_in(host, PLATFORM_HOSTS):
        return "repository or developer profile" if host_in(host, {"github.com", "gitlab.com", "github.io", "bitbucket.org", "codeberg.org"}) else "community product"
    if INDIVIDUAL_PROJECT.search(hit.excerpt):
        return "community product"
    if table:
        return "structured company table"
    if re.search(r"\b(?:directory|portfolio)\b", hit.title, re.I) and entries:
        return "startup directory"
    if LISTICLE.search(hit.title) or len({normalize(entry.name) for entry in entries}) > 1 and (
            any(HEADER.match(line) or ITEM.match(line) for line in hit.excerpt.splitlines())):
        return "multi-company listicle"
    if NAMED_EVENT.match(hit.title):
        return "funding announcement"
    if ("domain", host) in known:
        return "individual company website"
    if len(entries) == 1 and entries[0].structured:
        return "company profile"
    return "news article" if entries or hit.excerpt else "unrelated document"


def extract_document(hit, intent, known):
    lines = hit.excerpt.splitlines()
    # Recognize lists and tables before falling back to single-company page handling.
    tables = list(entries_from_tables(lines, hit.url))
    directory = list(entries_from_directory(lines, hit.url))
    sections = list(entries_from_sections(lines, hit.url, bool(COMPANY_CONTEXT.search(hit.title))))
    articles = list(entries_from_article(lines, hit.url))
    entries = [*tables, *directory, *sections, *articles]
    kind = document_type(hit, entries, known, bool(tables))
    if directory and kind not in {"structured company table", "community product", "repository or developer profile"}:
        kind = "startup directory"
    if kind in {"community product", "repository or developer profile"}:
        return kind, [], [], [{"reason": "source is a platform or individual project"}]
    candidates, review, rejected = [], [], []
    single, reason = normalize_hit(hit, intent, known)
    if single and kind not in {"structured company table", "startup directory", "multi-company listicle"} and len({normalize(e.name) for e in entries}) < 2:
        match = facts_from_text(single.name, single.excerpt, single.url, True)
        entries = [match]
    seen = set()
    entries.sort(key=lambda entry: (not bool(entry.location), not entry.structured, -len(entry.excerpt)))
    for entry in entries:
        identity = normalize(entry.name)
        if non_company_label(entry.name):
            if normalize(entry.name) == normalize(hit.title.split("|")[0]):
                continue
            rejected.append({"name": entry.name, "reason": "generic heading or descriptive fragment"})
            continue
        if identity in seen or len(seen) >= MAX_ENTRIES:
            continue
        seen.add(identity)
        entry.excerpt = entry.excerpt[:500]
        host = hostname(hit.url)
        publisher = known.get(("domain", host))
        if publisher_brand(entry.name, host) and (host_in(host, PUBLISHER_HOSTS)
                                                   or not publisher or publisher.get("identity_review")):
            rejected.append({"name": entry.name, "reason": "publisher identity"})
            continue
        if PRODUCT_ONLY.search(entry.excerpt) or INDIVIDUAL_PROJECT.search(entry.excerpt):
            rejected.append({"name": entry.name, "reason": "community product"})
            continue
        match = topic_match(intent, entry.excerpt)
        if not match:
            rejected.append({"name": entry.name, "reason": "unrelated to requested topic"})
            continue
        known_company = known.get(("name", identity)) or {}
        if known_company.get("identity_review"):
            known_company = {}
        location = entry.location or known_company.get("location")
        if single and single.name == entry.name and len(entries) < 2:
            entry.stage = entry.stage or single.stage
        required = intent["mandatory"]
        if required.get("location") and location and not location_matches(required["location"], location):
            rejected.append({"name": entry.name, "reason": "location outside requested geography"})
            continue
        fields = {"location": location, "stage": entry.stage or known_company.get("stage"),
                  "remote": known_company.get("remote"), "size": known_company.get("size")}
        # Funding dates and active hiring are verified at the final combined-evidence stage.
        static_intent = intent | {"mandatory": {k: v for k, v in required.items() if k not in {"hiring", "recency_days"}}}
        missing_reason = None
        if not (entry.structured or known_company or single and normalize(single.name) == identity):
            missing_reason = "company identity needs verification"
        elif not constraints_match(static_intent, fields):
            missing_reason = "required company facts need verification"
        if intent.get("radar_evidence") and generic_company_pitch(entry.excerpt):
            rejected.append({"name": entry.name, "reason": "Promotional excerpt lacks a concrete product claim"})
            continue
        if intent.get("radar_evidence") and kind == "multi-company listicle":
            if not entry.website:
                missing_reason = "Listicle mention requires independent company identity evidence"
            elif not scoped_company_proof(entry.name, entry.excerpt):
                missing_reason = "Listicle mention lacks a company-specific claim"
        if missing_reason:
            review.append(asdict(entry) | {"reason": missing_reason, "confidence": "needs verification"})
            continue
        website = entry.website or known_company.get("website") or (single.website if single and single.name == entry.name else None)
        # One source URL may describe many companies. Known verified geography disambiguates like names.
        place = normalize(location)
        canonical = next((key for key, aliases in PLACES.items() if place in aliases), place)
        identity_key = f"named:{identity}:{canonical}" if location else f"{hit.url}#{identity}"
        # Keep the established single-company source identity and funding evidence for old records.
        base = single if single and single.name == entry.name else Candidate(identity_key, entry.name, hit.url, entry.excerpt)
        fields_evidence = list(base.field_evidence)
        if entry.location:
            fields_evidence.append(("location", hit.url, entry.excerpt))
        candidates.append(replace(base, excerpt=entry.excerpt, website=website,
                                  location=entry.location, industry=entry.industry or base.industry,
                                  stage=entry.stage or base.stage, published=hit.published, retrieved=hit.retrieved,
                                  source_title=hit.title, field_evidence=tuple(fields_evidence), scoped_excerpt=True))
    if not entries and single and not non_company_label(single.name):
        candidates.append(single)
    if not candidates and not review and not rejected:
        rejected.append({"reason": reason})
        if kind == "news article" and reason == "unrelated":
            kind = "unrelated document"
    return kind, candidates, review, rejected
