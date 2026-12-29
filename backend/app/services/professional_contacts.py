import json
import re
import sqlite3
import unicodedata
from datetime import timedelta
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit
from uuid import uuid4

from pydantic import BaseModel, Field, field_validator

from app.services.company_evidence import hostname
from app.services.discovery import digest, now
from app.services.discovery_sources import public_link

EXTRACTION_VERSION = "contacts-v2"
EMAIL = re.compile(r"[a-z0-9.!#$%&'+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+", re.I)
GENERIC = re.compile(r"^(?:careers?|jobs?|hiring|recruit(?:ment|ing)?|talent|hr|people|join(?:us|ourteam)?|internships?|apply|workwithus|info|hello|contact|team|office|admin|sales|support|press|media|business)(?:[._+-].*)?$", re.I)
ROLES = r"(?:technical co[- ]?founder|co[- ]?founder|founder|chief technology officer|VP of engineering|vice president of engineering|chief executive officer|CTO|CEO|engineering lead|head of engineering|engineering manager|founding engineer|technical hiring manager|hiring manager|technical recruiter|recruitment (?:specialist|manager)|recruiter|talent acquisition(?: specialist| lead| manager)?|HR (?:manager|executive)|human resources (?:manager|executive)|people operations(?: manager)?|university recruiter|campus recruitment manager)"
ROLE_LINE = re.compile(r"^([^,|:–—]{3,80}?)(?:\s*[,|:–—]\s*|\s+-\s+)((?:(?:former|previous)\s+)?"+ROLES+r"(?:\s*(?:&|and|,)\s*"+ROLES+r")*)$", re.I)
ROLE_BEFORE = re.compile(r"^((?:(?:former|previous)\s+)?"+ROLES+r")\s*[:–—]\s*([^,|:–—]{3,80})$", re.I)
HISTORICAL = re.compile(r"\b(?:former|previous|previously|stepped down|left the company|until \d{4})\b", re.I)
PERSON_NAME = r"(?:[A-Z][^\W\d_.'’\-]*(?:[.'’\-][^\W\d_]+)*)(?:\s+[A-Z][^\W\d_.'’\-]*(?:[.'’\-][^\W\d_]+)*){1,4}"
NAMED_ROLE_NAME = r"(?:(?!is\b|its\b|and\b)[A-Z][^\W\d_.'’\-]*(?:[.'’\-][^\W\d_]+)*)(?:\s+(?!is\b|its\b|and\b)(?:[A-Z][^\W\d_.'’\-]*(?:[.'’\-][^\W\d_]+)*)){1,4}"
NAMED_ROLE = re.compile(r"(?<![A-Za-z])(?P<name>" + NAMED_ROLE_NAME + r")\s+(?:is\s+)?its\s+(?P<title>" + ROLES +
                        r"(?:\s*(?:&|and|,)\s*" + ROLES + r")*)\b", re.I)
NAMED_FOUNDERS = re.compile(r"\b(?:its|the company.s|the) (?:site|website|company) names?\s+(" + PERSON_NAME +
                           r"(?:\s*(?:,|and|&)\s*" + PERSON_NAME + r")*)\s+as (?:its|the company.s) founders?\b", re.I)
OBFUSCATED_EMAIL = re.compile(r"\b([a-z0-9.!#$%&'+/=?^_`{|}~-]+)\s*(?:\[at\]|\(at\)|\bat\b)\s*([a-z0-9-]+(?:\.[a-z0-9-]+)*?)\s*(?:\[dot\]|\(dot\)|\bdot\b)\s*([a-z]{2,63})\b", re.I)
NO_REPLY = re.compile(r"^(?:no[-_.]?reply|donotreply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|noreply)")


def email_channel_kind(email, label=""):
    local = re.split(r"[._+-]", email.partition("@")[0], maxsplit=1)[0].casefold()
    label = label.casefold()
    if local in {"legal", "privacy", "grievance", "dpo", "compliance", "abuse", "complaints"} or re.search(
            r"\b(?:legal|privacy|grievance|data protection|compliance|complaints?)\b", label):
        return "Legal or grievance email"
    if local in {"news", "newsroom", "editor", "editorial", "press", "media"} or re.search(
            r"\b(?:newsroom|editorial|editor|press inquiries|news tips)\b", label):
        return "Editorial email"
    if re.fullmatch(r"careers?|jobs?|hiring|recruit(?:ment|ing)?|talent|internships?|hr|apply", local) or re.search(
            r"\b(?:recruitment|recruiting|careers|talent acquisition|jobs)\s+(?:email|inbox|contact|enquiries|inquiries)\b", label):
        return "Recruitment email"
    if GENERIC.fullmatch(email.partition("@")[0]) or re.search(r"\b(?:corporate|business|general)\s+(?:contact|enquiries|inquiries|email)\b", label):
        return "Company email"
    return None


def normalize_published_emails(text):
    """Normalize only explicitly published address forms; never infer or guess addresses."""
    if not isinstance(text, str):
        return []
    values = [match.group(0).casefold() for match in EMAIL.finditer(text)]
    for match in OBFUSCATED_EMAIL.finditer(text):
        values.append(f"{match.group(1)}@{match.group(2)}.{match.group(3)}".casefold())
    return list(dict.fromkeys(value for value in values if not NO_REPLY.search(value.split("@", 1)[0])))


def normalized(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def clean_person_name(name):
    words = name.split()
    if words and normalized(words[0]).rstrip(".") in {"dr", "mr", "mrs", "ms", "prof"}:
        words = words[1:]
    half = len(words) // 2
    if half >= 2 and len(words) % 2 == 0 and normalized(" ".join(words[:half])) == normalized(" ".join(words[half:])):
        words = words[:half]
    return " ".join(words)


def valid_name(name):
    words = name.split()
    return 2 <= len(words) <= 6 and all(re.fullmatch(r"[^\W\d_][^\W\d_.'’\-]*\.?", word) and word[0].isupper() for word in words)


def safe_url(value):
    try:
        return public_link(value) if value else None
    except (ValueError, TypeError):
        return None


def profile_url(value):
    value = safe_url(value)
    if not value:
        return None
    url = urlsplit(value)
    host = (url.hostname or "").removeprefix("www.")
    path = url.path.rstrip("/")
    if host == "linkedin.com" and re.fullmatch(r"/in/[a-z0-9%_-]+", path, re.I):
        return "https://www.linkedin.com" + path
    if host == "github.com" and re.fullmatch(r"/[a-z\d][a-z\d-]{0,38}", path, re.I) and path.casefold() not in {
        "/about", "/contact", "/login", "/features", "/orgs", "/topics", "/marketplace", "/settings", "/explore",
    }:
        return "https://github.com" + path
    return None


def category(title):
    for kind, pattern in (
        ("Technical co-founder", r"technical co[- ]?founder"),
        ("CTO", r"\bcto\b|chief technology officer|VP of engineering|vice president of engineering"),
        ("Engineering manager", r"engineering (?:manager|lead)|head of engineering|technical hiring manager|hiring manager"),
        ("Founding engineer", r"founding engineer"),
        ("Talent acquisition", r"talent acquisition|people operations|campus recruitment|university recruiter"),
        ("Recruiter", r"technical recruiter|recruitment (?:specialist|manager)|recruiter|human resources|\bHR\b"),
        ("CEO", r"\bceo\b|chief executive officer"),
        ("Co-founder", r"co[- ]?founder"),
        ("Founder", r"\bfounder\b"),
    ):
        if re.search(pattern, title, re.I):
            return kind
    return "Other professional contact"


class ContactInput(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    title: str = Field("", max_length=180)
    email: str = Field("", max_length=254)
    linkedin: str = Field("", max_length=500)
    github: str = Field("", max_length=500)
    source: str = Field("", max_length=500)
    notes: str = Field("", max_length=6000)

    @field_validator("name", "title", "email", "linkedin", "github", "source", "notes", mode="before")
    @classmethod
    def trim(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("email")
    @classmethod
    def email_format(cls, value):
        if value and not EMAIL.fullmatch(value):
            raise ValueError("Enter a published professional email address")
        return value

    @field_validator("linkedin", "github")
    @classmethod
    def profile_format(cls, value, info):
        if not value:
            return value
        url = profile_url(value)
        expected = "linkedin.com" if info.field_name == "linkedin" else "github.com"
        if not url or (urlsplit(url).hostname or "").removeprefix("www.") != expected:
            raise ValueError("Enter a direct professional profile URL")
        return url


def person(name, title, quote, url, *, profiles=(), emails=(), published=None):
    name = clean_person_name(name)
    history = "Historical" if HISTORICAL.search(quote + " " + title) else "Current as sourced" if re.search(
        r"\b(?:current(?:ly)?|serves as|is (?:the |a )?)\b", quote, re.I) else "Unconfirmed"
    evidence = {"quote": quote[:600], "url": url, "title": title, "status": history, "published": published,
                "profiles": list(profiles), "emails": list(emails)}
    return {"name": name, "title": title, "category": category(title), "role_status": history,
            "profiles": list(profiles), "emails": list(emails), "evidence": [evidence]}


def extract_existing(company, reports):
    found = []
    seen = set()
    rows = list(company.get("evidence", []))
    for report in reports:
        by_ref = {item["id"]: item for item in report.get("evidence", [])}
        for item in report.get("people", []):
            source = by_ref.get(item.get("ref"))
            if source:
                rows.append({"field": f"Person: {item['name']} | {item['role']}", "url": source["url"],
                             "excerpt": source["quote"], "published": next(iter(source.get("dates", [])), None)})
    for row in rows:
        field, quote, url = row.get("field", ""), row.get("excerpt", ""), safe_url(row.get("url"))
        if not url:
            continue
        if field.startswith("Person: "):
            name, _, title = field.removeprefix("Person: ").partition(" | ")
        elif field == "founder" and (match := ROLE_LINE.fullmatch(quote.strip().rstrip("."))):
            name, title = match.groups()
        elif company.get("name") and field == "description":
            if not re.search(r"\b(?:testimonials?|customer stories|client representatives)\b", quote, re.I):
                for match in NAMED_ROLE.finditer(quote):
                    name, title = match["name"], match["title"]
                    clause = match[0]
                    key = (normalized(name), normalized(title), url, clause)
                    if valid_name(name) and key not in seen:
                        found.append(person(name, title, clause, url, published=row.get("published")))
                        seen.add(key)
                for match in NAMED_FOUNDERS.finditer(quote):
                    for name in re.split(r",\s*|\s+and\s+|\s+&\s+", match[1], flags=re.I):
                        key = (normalized(name), "founder", url, match[0])
                        if valid_name(name.strip()) and key not in seen:
                            found.append(person(name.strip(), "Founder", match[0], url, published=row.get("published")))
                            seen.add(key)
            founding = re.search(r"\b" + re.escape(company["name"]) + r"\s+(?:was\s+)?founded by\s+(.{3,130}?)(?:\s+in \d{4}|[.;]|$)",
                                 quote, re.I)
            if founding:
                for name in re.split(r",\s*|\s+and\s+|\s+&\s+", founding[1]):
                    if valid_name(name.strip()):
                        key = (normalized(name), "founder", url, quote)
                        if key not in seen:
                            item = person(name.strip(), "Founder", quote, url, published=row.get("published"))
                            item["role_status"] = "Historical"
                            item["evidence"][0]["status"] = "Historical"
                            found.append(item)
                            seen.add(key)
            continue
        else:
            continue
        if name and title and normalized(name) in normalized(quote) and normalized(title) in normalized(quote):
            key = (normalized(name), normalized(title), url, quote)
            if key not in seen:
                found.append(person(name, title, quote, url, published=row.get("published")))
                seen.add(key)
    return found


def extract_search_contacts(company, bundle):
    """Accept explicit name-role-company statements; contact data remains subject to source checks."""
    names = [company["name"], *company.get("aliases", [])]
    brand = r"(?:" + "|".join(re.escape(name) for name in sorted(set(names), key=len, reverse=True) if name) + r")"
    role = r"(?i:(?:(?:former|previous)\s+)?"+ROLES+r"(?:\s*(?:&|and)\s*"+ROLES+r")*)"
    end = r"(?=$|[.,;!?:|]|\s+(?i:said|told|speaks|and))"
    role_after = re.compile(r"(?P<name>" + PERSON_NAME + r")(?:\s*[,–—|]\s*|\s+(?i:is|serves as|was)\s+)"
                            r"(?i:(?:the |a )?)(?P<role>" + role + r")\s+(?i:of|at|for)\s+(?i:" + brand + r")" + end)
    role_before = re.compile(r"(?i:" + brand + r")(?:['’]s)?\s+(?P<role>" + role + r")"
                             r"(?:\s*[:–—,]\s*|\s+)(?P<name>" + PERSON_NAME + r")" + end)
    founders = re.compile(r"(?i:" + brand + r"\s+(?:was\s+)?founded by\s+)(?P<names>" + PERSON_NAME +
                          r"(?:\s*(?:,|&|and)\s*" + PERSON_NAME + r")*)" + end)
    contacts, channels = [], []
    company_host = hostname(bundle["website"])
    seen = set()
    for hit in bundle["hits"]:
        quote = " ".join(hit.excerpt.split())
        # Keep the original clause as evidence, never cross title/excerpt boundaries.
        for text in (hit.title, quote):
            for pattern in (role_after, role_before, founders):
                for match in pattern.finditer(text):
                    if re.search(r"\b(?:rumou?red|may be|reportedly|could be|candidate for|not affiliated)\b", text, re.I):
                        continue
                    parts = match.groupdict()
                    names_ = [parts["name"]] if parts.get("name") else re.split(r"\s*(?:,|&| and )\s*", parts["names"])
                    for name in names_:
                        title = parts.get("role") or "Founder"
                        key = (normalized(name), normalized(title), hit.url)
                        if not valid_name(name) or key in seen:
                            continue
                        seen.add(key)
                        proof, profiles = match[0], ()
                        if company_host and hostname(hit.url) == company_host and pattern is not founders:
                            labelled = re.match(r"[.;,|]\s*(?:professional profile|linkedin|github)\s*:\s*(https://[^\s<>]+)",
                                                text[match.end():], re.I)
                            if labelled and (url := profile_url(labelled[1].rstrip(".,;)"))):
                                profiles = (url,)
                                proof += labelled[0]
                        item = person(name, title, proof, hit.url, profiles=profiles, published=hit.published)
                        if pattern is founders:
                            item["role_status"] = item["evidence"][0]["status"] = "Historical"
                        item["evidence"][0]["retrieved"] = hit.retrieved
                        contacts.append(item)
        for email in normalize_published_emails(quote):
            local, _, domain = email.rpartition("@")
            if NO_REPLY.search(local):
                continue
            company_associated = any(re.search(re.escape(name), quote, re.I) for name in names if name)
            kind = email_channel_kind(email)
            if kind and company_associated and ((company_host and domain.casefold() == company_host) or
                                                (kind == "Recruitment email" and company_host and hostname(hit.url) == company_host)):
                channels.append({"value": email, "url": hit.url, "quote": quote[:600], "kind": kind})
        if company_host and hostname(hit.url) == company_host:
            lines = {"evidence": [{"url": hit.url, "excerpt": quote}]}
            channels.extend(extract_existing_channels({"website": bundle["website"], **lines}, []))
            if re.match(r"^/(?:careers?|jobs|contact(?:-us)?)/?$", urlsplit(hit.url).path, re.I) and quote:
                kind = "Careers page" if re.match(r"^/(?:careers?|jobs)", urlsplit(hit.url).path, re.I) else "Company contact page"
                channels.append({"value": hit.url, "url": hit.url, "quote": quote[:450], "kind": kind})
    return contacts, channels


def extract_existing_channels(company, reports):
    website = safe_url(company.get("website"))
    if not website:
        return []
    host = (urlsplit(website).hostname or "").removeprefix("www.")
    rows = [(item.get("url"), item.get("excerpt")) for item in company.get("evidence", [])]
    rows += [(item.get("url"), item.get("quote")) for report in reports for item in report.get("evidence", [])]
    result = []
    for source, quote in rows:
        if not isinstance(quote, str) or not safe_url(source) or (urlsplit(source).hostname or "").removeprefix("www.") != host:
            continue
        for email in normalize_published_emails(quote):
            local, _, domain = email.rpartition("@")
            if NO_REPLY.search(local):
                continue
            kind = email_channel_kind(email)
            if kind and (domain.casefold() == host or kind != "Company email" or re.search(
                    r"\b(?:contact|business|corporate|enquiries|inquiries)\b", quote, re.I)):
                result.append({"value": email, "url": source, "quote": quote[:600], "kind": kind})
    return result


class ContactPage(HTMLParser):
    """Collect visible lines, named links, mailto links and Organization JSON-LD."""

    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.text, self.links, self.metadata = [], [], []
        self.hidden = None
        self.json_text = None
        self.anchor = None
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if self.hidden:
            return
        if tag in {"script", "style", "template", "noscript", "svg"}:
            self.hidden = tag
            if tag == "script" and (attrs.get("type") or "").split(";")[0] == "application/ld+json":
                self.json_text = []
            return
        if tag in {"p", "div", "section", "article", "li", "br", "h1", "h2", "h3", "h4"}:
            self.text.append("\n")
        if tag == "a" and attrs.get("href"):
            self.anchor = [attrs["href"], attrs.get("aria-label") or attrs.get("title") or "", []]

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden:
                if self.json_text is not None:
                    try:
                        self.metadata.append(json.loads("".join(self.json_text)))
                    except (ValueError, RecursionError):
                        pass
                    self.json_text = None
                self.hidden = None
            return
        if tag == "a" and self.anchor:
            self.links.append((self.anchor[0], " ".join(self.anchor[2]).strip() or self.anchor[1]))
            self.anchor = None
        if tag in {"p", "div", "li", "h1", "h2", "h3", "h4"}:
            self.text.append("\n")

    def handle_data(self, data):
        if self.json_text is not None:
            self.json_text.append(data)
        if not self.hidden:
            self.text.append(data)
            if self.anchor:
                self.anchor[2].append(data)


def extract_official(company, pages):
    contacts, channels = [], []
    host = (urlsplit(company.get("website") or "").hostname or "").removeprefix("www.")

    def business_email(value, label=""):
        if not isinstance(value, str):
            return None
        value = unquote(value.removeprefix("mailto:").split("?")[0]).strip().casefold()
        if not EMAIL.fullmatch(value) or NO_REPLY.search(value.split("@", 1)[0]):
            return None
        domain = value.rpartition("@")[2]
        local = value.split("@", 1)[0]
        if host and (domain == host or domain.endswith("." + host)):
            return value
        kind = email_channel_kind(value, label)
        if kind and (kind != "Company email" or bool(label.strip())):
            return value
        return None

    def channel(value, source, quote, kind):
        channels.append({"value": value, "url": source, "quote": quote[:600], "kind": kind})

    def nodes(value):
        for node in value if isinstance(value, list) else [value]:
            if isinstance(node, dict):
                yield node
                if isinstance(node.get("@graph"), list):
                    yield from (item for item in node["@graph"] if isinstance(item, dict))

    for page in pages:
        source = page["url"]
        parser = ContactPage(page["html"])
        people = []
        company_names = {normalized(company["name"]), *(normalized(alias) for alias in company.get("aliases", []))}
        for metadata in parser.metadata:
            for org in nodes(metadata):
                if org.get("@type") not in ("Organization", "Corporation", "LocalBusiness"):
                    continue
                if not isinstance(org.get("name"), str) or normalized(org["name"]) not in company_names:
                    continue
                for relation in ("founder", "employee"):
                    related = org.get(relation, [])
                    for entry in related if isinstance(related, list) else [related]:
                        if not isinstance(entry, dict) or entry.get("@type") != "Person":
                            continue
                        name, title = entry.get("name"), entry.get("jobTitle") or ("Founder" if relation == "founder" else "")
                        if not isinstance(name, str) or not valid_name(name) or not isinstance(title, str) or category(title) == "Other professional contact":
                            continue
                        references = entry.get("sameAs", [])
                        profiles = [url for item in (references if isinstance(references, list) else [references])
                                    if isinstance(item, str) and (url := profile_url(item))]
                        email = business_email(entry.get("email"))
                        kind = email_channel_kind(email) if email else None
                        individual = [email] if email and not kind else []
                        if email and not individual:
                            channel(email, source, f"Published organization channel: {email}", kind)
                        quote = f"{org['name']} lists {name} as {title} in its structured website metadata."
                        if profiles or individual:
                            quote += " Listed channels: " + ", ".join(profiles + individual)
                        people.append(person(name, title, quote, source, profiles=profiles, emails=individual))
        # Explicit name/title lines on organization pages. Ignore adjacent testimonial content.
        path = urlsplit(source).path
        if re.match(r"^/(?:about(?:-us)?|team|leadership|publisher-information|ownership-information|masthead)(?:/|$)", path, re.I):
            lines = [" ".join(line.split()).rstrip(".") for line in "".join(parser.text).splitlines() if line.strip()]
            testimonial = False
            team_section = bool(re.match(r"^/(?:team|leadership)(?:/|$)", path, re.I))
            for index, line in enumerate(lines):
                founder = re.fullmatch(r"(?:Founder|Co-founder)\s*:\s*(.{3,80})", line, re.I)
                if founder and valid_name(founder[1]) and not testimonial:
                    people.append(person(founder[1], line.partition(":")[0], line, source))
                if re.search(r"\b(?:testimonials?|customer stories|what (?:our )?customers say|client reviews)\b", line, re.I):
                    testimonial = True
                if re.fullmatch(r"(?:our )?(?:team|founders|leadership)", line, re.I):
                    testimonial = False
                    team_section = True
                if testimonial:
                    continue
                match = ROLE_LINE.fullmatch(line)
                before = ROLE_BEFORE.fullmatch(line)
                if team_section and (match or before):
                    name, title = match.groups() if match else before.groups()[::-1]
                    if valid_name(name):
                        people.append(person(name, title, line, source))
                elif (team_section and valid_name(line) and index + 1 < len(lines)
                      and (pair := ROLE_LINE.fullmatch(line + ": " + lines[index + 1]))):
                    people.append(person(pair[1], pair[2], line + "\n" + lines[index + 1], source))
        unique_people = {}
        for item in people:
            unique_people.setdefault(normalized(item["name"]), []).append(item)
        for href, label in parser.links:
            if href.startswith("mailto:") and (email := business_email(href, label)):
                kind = email_channel_kind(email, label)
                recipient = unique_people.get(normalized(label), [])
                if recipient and len({normalized(item["title"]) for item in recipient}) == 1 and not kind:
                    recipient[0]["emails"].append(email)
                    recipient[0]["evidence"][0]["emails"].append(email)
                    recipient[0]["evidence"][0]["quote"] += f" A mailto link labelled {label} lists {email}."
                elif kind:
                    channel(email, source, f"{label or 'Published mailto link'}: {email}", kind)
                continue
            if (url := profile_url(href)):
                matches = unique_people.get(normalized(label), [])
                if matches and len({normalized(item["title"]) for item in matches}) == 1:
                    matches[0]["profiles"].append(url)
                    matches[0]["evidence"][0]["profiles"].append(url)
                    matches[0]["evidence"][0]["quote"] += f" A professional profile link labelled {label} lists {url}."
                continue
            try:
                target = safe_url(urljoin(source, href))
            except ValueError:
                continue
            if target and (urlsplit(target).hostname or "").removeprefix("www.") == host:
                kind = "Careers page" if re.match(r"^/(careers?|jobs)(/|$)", urlsplit(target).path, re.I) else (
                    "Company contact page" if re.match(r"^/contact(?:-us)?(/|$)", urlsplit(target).path, re.I) else None)
                if kind:
                    channel(target, source, label or urlsplit(target).path, kind)
        attached = {email.casefold() for item in people for email in item["emails"]}
        for line in "".join(parser.text).splitlines():
            for email in normalize_published_emails(line):
                label = line.partition(email)[0][-100:] if email in line else line[:100]
                email = business_email(email, label)
                if email and email.casefold() not in attached and (kind := email_channel_kind(email, label)):
                    channel(email, source, " ".join(line.split()), kind)
        contacts.extend(people)
    return contacts, channels


def rank_contact(contact, company, target_roles=()):
    title = contact["title"]
    kind = category(title)
    size = company.get("size")
    try:
        size = int(size) if size is not None else None
    except (TypeError, ValueError):
        size = None
    stage = (company.get("stage") or "").casefold()
    base = {"Technical co-founder": 60, "CTO": 58, "Founder": 44, "Co-founder": 46,
            "Founding engineer": 55, "Engineering manager": 56, "Engineering lead": 54,
            "Talent acquisition": 50, "Recruiter": 52, "CEO": 38,
            "Hiring manager": 58, "University recruiter": 48}.get(kind, 18)
    score = base
    reasons = [f"{kind} role relevance"]
    if contact.get("origin") == "Captured hiring-post author":
        score += 24
        reasons.append("Authored the captured hiring post")
    if company.get("category") in {"Big Tech", "Established enterprise"} or company.get("maturity") == "mature":
        if kind in {"Recruiter", "Talent acquisition", "University recruiter", "Hiring manager"}:
            score += 18
            reasons.append("Recruitment route for an established organization")
        elif kind in {"Founder", "Technical co-founder", "CTO"}:
            score -= 20
    if size is not None and size <= 10:
        if kind in {"Technical co-founder", "CTO", "Founding engineer", "Founder", "Co-founder"}:
            score += 12
            reasons.append("Leadership or founding engineering is a practical first route in a very small startup")
        if kind in {"Recruiter", "Talent acquisition"}:
            score += 4
    elif size is not None and size <= 50:
        if kind in {"CTO", "Engineering manager", "Engineering lead", "Technical co-founder", "Recruiter", "Talent acquisition"}:
            score += 10
            reasons.append("Role matches a small-to-growing startup outreach structure")
    elif size is not None and size <= 200:
        if kind in {"Recruiter", "Talent acquisition", "Engineering manager", "Hiring manager", "University recruiter"}:
            score += 12
            reasons.append("Recruitment or engineering management is likely actionable at this team size")
    elif size is not None:
        if kind in {"Recruiter", "Talent acquisition", "University recruiter", "Hiring manager"}:
            score += 14
            reasons.append("Recruitment channel is prioritized for a larger company")
    else:
        if kind in {"Technical co-founder", "CTO", "Recruiter", "Talent acquisition", "Engineering manager", "Hiring manager"}:
            score += 6
            reasons.append("Useful fallback because company size is unknown")
    if stage in {"pre-seed", "seed", "bootstrapped"} and kind in {"Technical co-founder", "CTO", "Founder", "Co-founder", "Founding engineer"}:
        score += 6
    matches = [role for role in target_roles if role.strip() and role.casefold() in title.casefold()]
    if matches:
        score += 6
        reasons.append("Title matches a preferred role")
    if contact.get("emails"):
        score += 12
        reasons.append("Published professional email available")
    elif contact.get("profiles"):
        score += 8
        reasons.append("Source-backed professional profile available")
    published = [item["published"][:10] for item in contact.get("evidence", []) if item.get("published")]
    latest = max(published, default=None)
    freshness = "Undated"
    if latest:
        if (now() - timedelta(days=365)).date().isoformat() <= latest <= now().date().isoformat():
            freshness = "Within the last year"
            score += 6
        else:
            freshness = "Needs a current-role check"
            score -= 8
    if contact["role_status"] == "Historical":
        score -= 30
        reasons.append("Historical role; verify present affiliation")
    if contact.get("outreach") == "Contacted":
        score -= 12
        reasons.append("Outreach already recorded")
    missing = [label for key, label in (("emails", "Professional email"), ("profiles", "Professional profile"))
               if not contact.get(key)]
    if size is None:
        missing.append("Company size")
    if contact["role_status"] != "Current as sourced":
        missing.append("Confirmed current role")
    return {"category": kind, "score": max(0, min(100, score)), "reasons": reasons, "missing": missing,
            "freshness": freshness, "outreach_angle":
                "Mention one relevant project and propose a small test, integration, or prototype when appropriate."}


def fingerprints(contact):
    return {digest(key, normalized(value)) for key, values in (
        ("title", [contact["title"], *(item["title"] for item in contact["evidence"])]),
        ("profile", contact["profiles"]), ("email", contact["emails"]),
    ) for value in values if value}


def conflicting_profiles(left, right):
    for host in ("www.linkedin.com", "github.com"):
        a = {url for url in left if urlsplit(url).hostname == host}
        b = {url for url in right if urlsplit(url).hostname == host}
        if a and b and not a & b:
            return True
    return False


def unique_contact_evidence(items):
    return list({digest(item): item for item in items}.values())


def corroborates(left, right):
    return bool(set(left["profiles"]) & set(right["profiles"]) or
                {value.casefold() for value in left["emails"]} & {value.casefold() for value in right["emails"]} or
                normalized(left["title"]) == normalized(right["title"]) and (
                    {item["url"] for item in left["evidence"] if item["url"]} &
                    {item["url"] for item in right["evidence"] if item["url"]}
                ))


class ContactStore:
    def __init__(self, store):
        self.store = store

    def list(self, company, saved=False):
        with self.store.connect() as db:
            rows = db.execute("SELECT data FROM professional_contacts WHERE company=? AND deleted=0", (company["id"],)).fetchall()
            channels = [json.loads(row["data"]) for row in db.execute(
                "SELECT data FROM company_contact_channels WHERE company=?", (company["id"],))]
            parents = [item for item in company.get("relationships", []) if item["kind"] == "Parent organization"]
            for parent in parents:
                possible = [row for row in db.execute("SELECT id,name FROM companies WHERE id<>?", (company["id"],))
                            if normalized(row["name"]) == normalized(parent["name"])]
                if len(possible) != 1:
                    continue
                for row in db.execute("SELECT data FROM company_contact_channels WHERE company=?", (possible[0]["id"],)):
                    channel = json.loads(row["data"])
                    if channel["kind"] in {"Recruitment email", "Careers page"}:
                        channels.append(channel | {"organization": parent["name"], "relationship_source": parent["source_url"]})
        roles = self.store.profile().roles
        contacts = []
        for row in rows:
            contact = json.loads(row["data"])
            if not saved or contact["saved"]:
                contacts.append(contact | rank_contact(contact, company, roles))
        contacts.sort(key=lambda item: (-item["score"], item["name"].casefold()))
        # Retain historical rows and linked IDs while suppressing evidenced accessibility duplicates.
        suppressed = set()
        for contact in contacts:
            clean = clean_person_name(contact["name"])
            if normalized(clean) == normalized(contact["name"]):
                continue
            canonical = next((item for item in contacts if normalized(item["name"]) == normalized(clean)
                              and corroborates(item, contact) and not conflicting_profiles(item["profiles"], contact["profiles"])), None)
            if canonical and not (contact["saved"] or contact["user_corrections"] or contact.get("notes") or
                                  contact.get("outreach") != "Not contacted"):
                canonical["evidence"] = unique_contact_evidence(canonical["evidence"] + contact["evidence"])
                if "role_status" not in canonical["user_corrections"] and canonical["role_status"] == "Unconfirmed":
                    canonical["role_status"] = contact["role_status"]
                for field in ("profiles", "emails"):
                    if field not in canonical["user_corrections"]:
                        canonical[field] = list(dict.fromkeys(canonical[field] + contact[field]))
                suppressed.add(contact["id"])
        contacts = [item for item in contacts if item["id"] not in suppressed]
        return {"contacts": contacts, "channels": channels,
                "latest_run": next(iter(self.runs(company["id"], kind="discovery")), None),
                "latest_analysis": next(iter(self.runs(company["id"], kind="analysis")), None)}

    @staticmethod
    def from_row(row):
        return json.loads(row["data"]) if row else None

    def persist(self, company_id, candidates, channels, *, checked_at=None):
        stamp = checked_at or now().isoformat()
        created = 0
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for candidate in candidates:
                key = digest(normalized(candidate["name"]))
                rows = db.execute("SELECT * FROM professional_contacts WHERE company=? AND name_key=?", (company_id, key)).fetchall()
                matches = []
                for row in rows:
                    old = self.from_row(row)
                    if row["deleted"]:
                        if set(old.get("fingerprints", [])) & fingerprints(candidate):
                            matches.append(row)
                        continue
                    if conflicting_profiles(old["profiles"], candidate["profiles"]):
                        continue
                    # Exact name plus a corroborating title, profile or published email.
                    if (corroborates(old, candidate) or (normalized(old["title"]) and normalized(old["title"]) == normalized(candidate["title"]) and not candidate.get("origin")) or
                        any(item["title"] and normalized(item["title"]) == normalized(candidate["title"]) and item["url"] in {e["url"] for e in candidate["evidence"]} for item in old["evidence"]) or
                        set(old["profiles"]) & set(candidate["profiles"]) or
                        {value.casefold() for value in old["emails"]} & {value.casefold() for value in candidate["emails"]}):
                        matches.append(row)
                if matches and any(row["deleted"] for row in matches):
                    continue
                if len(matches) > 1:
                    continue
                row = matches[0] if matches else None
                if row:
                    prior = self.from_row(row)
                    merged = dict(prior)
                    corrected = prior["user_corrections"]
                    for field in ("profiles", "emails"):
                        if field not in corrected:
                            merged[field] = list(dict.fromkeys(prior[field] + candidate[field]))
                    known = {digest(item) for item in prior["evidence"]}
                    merged["evidence"] = prior["evidence"] + [item for item in candidate["evidence"] if digest(item) not in known]
                    if "role_status" not in corrected and prior["role_status"] != candidate["role_status"]:
                        merged["role_status"] = "Unconfirmed"
                    merged["last_checked"] = max(stamp, prior["last_checked"])
                    db.execute("UPDATE professional_contacts SET data=? WHERE id=?", (json.dumps(merged), row["id"]))
                else:
                    contact_id = uuid4().hex
                    data = dict(candidate, id=contact_id, company_id=company_id, schema_version=1, first_discovered=stamp, last_checked=stamp,
                                saved=False, notes="", outreach="Not contacted", user_corrections={},
                                origin=candidate.get("origin", "Source-backed"))
                    db.execute("INSERT INTO professional_contacts(id,company,name_key,data) VALUES(?,?,?,?)",
                               (contact_id, company_id, key, json.dumps(data)))
                    created += 1
            for channel in channels:
                key = digest(company_id, channel["value"].casefold(), channel["url"], channel["kind"])
                db.execute("INSERT OR IGNORE INTO company_contact_channels VALUES(?,?,?)",
                           (key, company_id, json.dumps(dict(channel, id=key))))
        return created

    def manual(self, company_id, payload):
        stamp = now().isoformat()
        contact_id = uuid4().hex
        data = dict(id=contact_id, company_id=company_id, schema_version=1, name=payload.name, title=payload.title,
                    category=category(payload.title), role_status="Unconfirmed", profiles=list(filter(None, [payload.linkedin, payload.github])),
                    emails=[payload.email] if payload.email else [], evidence=[], first_discovered=stamp,
                    last_checked=stamp, notes=payload.notes, saved=True, outreach="Not contacted", origin="User supplied")
        data["user_corrections"] = {key: data[key] for key in ("name", "title", "profiles", "emails")} | {"source": payload.source}
        key = digest(normalized(payload.name))
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for row in db.execute("SELECT * FROM professional_contacts WHERE company=? AND name_key=? AND deleted=0", (company_id, key)):
                existing = self.from_row(row)
                if (normalized(existing["title"]) == normalized(payload.title) or
                        set(existing["profiles"]) & set(data["profiles"]) or set(existing["emails"]) & set(data["emails"])):
                    raise ValueError("A matching contact exists. Edit the existing contact.")
            db.execute("INSERT INTO professional_contacts(id,company,name_key,data) VALUES(?,?,?,?)",
                       (contact_id, company_id, key, json.dumps(data)))
        return data

    def update(self, contact_id, updates=None, delete=False):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM professional_contacts WHERE id=? AND deleted=0", (contact_id,)).fetchone()
            if not row:
                return None
            data = self.from_row(row)
            if delete:
                db.execute("UPDATE professional_contacts SET deleted=1,data=? WHERE id=?",
                           (json.dumps({"fingerprints": sorted(fingerprints(data))}), contact_id))
                return data
            for key, value in (updates or {}).items():
                if data.get(key) == value:
                    continue
                if key in {"name", "title", "profiles", "emails", "source", "role_status"}:
                    data["user_corrections"][key] = value
                data[key] = value
            # Preserve the original name key so discovery cannot recreate a manually corrected contact.
            db.execute("UPDATE professional_contacts SET data=? WHERE id=?", (json.dumps(data), contact_id))
            return data

    def merge(self, contact_id, duplicate_id):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            keep = db.execute("SELECT * FROM professional_contacts WHERE id=? AND deleted=0", (contact_id,)).fetchone()
            duplicate = db.execute("SELECT * FROM professional_contacts WHERE id=? AND deleted=0", (duplicate_id,)).fetchone()
            if not keep or not duplicate or keep["company"] != duplicate["company"] or contact_id == duplicate_id:
                raise ValueError("Choose two distinct contacts from the same company.")
            data, other = self.from_row(keep), self.from_row(duplicate)
            for field in ("profiles", "emails"):
                if field not in data["user_corrections"]:
                    data[field] = list(dict.fromkeys(data[field] + other[field]))
            data["evidence"] += [item for item in other["evidence"] if item not in data["evidence"]]
            data["merged_ids"] = list(dict.fromkeys(data.get("merged_ids", []) + other.get("merged_ids", []) + [duplicate_id]))
            data["saved"] = data["saved"] or other["saved"]
            if other["outreach"] == "Contacted":
                data["outreach"] = "Contacted"
            if other["notes"] and other["notes"] not in data["notes"]:
                data["notes"] = "\n\n".join(filter(None, [data["notes"], other["notes"]]))
            db.execute("UPDATE professional_contacts SET data=? WHERE id=?", (json.dumps(data), contact_id))
            db.execute("UPDATE professional_contacts SET deleted=1,data=? WHERE id=?",
                       (json.dumps({"fingerprints": sorted(fingerprints(other))}), duplicate_id))
            return data

    def runs(self, company=None, run_id=None, kind=None):
        with self.store.connect() as db:
            cutoff = (now() - timedelta(minutes=4)).isoformat()
            for row in db.execute("SELECT id,data FROM contact_runs WHERE status='running' AND started<?", (cutoff,)).fetchall():
                stale = self.from_row(row) | {"status": "interrupted", "progress": "Previous contact job interrupted"}
                db.execute("UPDATE contact_runs SET status='interrupted',data=? WHERE id=? AND status='running'",
                           (json.dumps(stale), row["id"]))
            if run_id:
                rows = db.execute("SELECT data FROM contact_runs WHERE id=?", (run_id,)).fetchall()
            else:
                rows = db.execute("SELECT data FROM contact_runs WHERE company=? AND kind=? ORDER BY started DESC LIMIT 10",
                                  (company, kind)).fetchall()
        return [self.from_row(row) for row in rows]

    def start(self, company, kind):
        latest = self.runs(company, kind=kind)
        if latest and latest[0]["status"] == "running":
            return latest[0], False
        run = {"id": uuid4().hex, "company_id": company, "kind": kind, "started": now().isoformat(), "status": "running",
               "progress": "Queued", "sources": [], "errors": [], "contacts_found": 0, "created": 0, "cache_hits": 0,
               "pages_retrieved": 0, "emails_extracted": 0, "emails_accepted": 0, "emails_rejected": 0,
               "email_rejections": [], "missing": [], "ai_requests": 0, "recommendations": []}
        try:
            with self.store.connect() as db:
                db.execute("INSERT INTO contact_runs VALUES (?,?,?,?,?,?)",
                           (run["id"], company, kind, run["started"], run["status"], json.dumps(run)))
        except sqlite3.IntegrityError:
            latest = self.runs(company, kind=kind)
            if latest and latest[0]["status"] == "running":
                return latest[0], False
            raise
        return run, True

    def save_run(self, run):
        with self.store.connect() as db:
            db.execute("UPDATE contact_runs SET status=?,data=? WHERE id=? AND status='running'",
                       (run["status"], json.dumps(run), run["id"]))
