"""Source-scoped identity and organization evidence from permitted public pages."""
import re
from urllib.parse import urljoin, urlsplit

from app.services.company_evidence import company_subject, hostname, official_root
from app.services.discovery_intent import normalize
from app.services.professional_contacts import ContactPage
from app.services.research_sources import Page
from html import unescape


def same_brand(domain, name):
    slug = lambda text: re.sub(r"[^a-z0-9]", "", normalize(text))
    return len(slug(name)) >= 4 and slug(hostname(domain).split(".")[0]) == slug(name)


def identity_leads(name, hits):
    """An exact brand root is a lead. Visiting it is required before it can become an identity."""
    sites = {}
    for hit in hits:
        root = official_root(hit.url)
        if root and same_brand(root, name) and company_subject(hit.title, (name,), title=True):
            sites.setdefault(hostname(root), (root, hit.url))
    return list(sites.values())


def page_lines(page):
    parser = ContactPage(page["html"])
    return parser, [" ".join(line.split()) for line in "".join(parser.text).splitlines() if line.strip()]


def page_links(source, parser):
    for href, label in parser.links:
        try:
            url = urljoin(source, href)
            if urlsplit(url).scheme in {"http", "https"}:
                yield url, label
        except ValueError:
            continue


def brand_proof(name, pages, *, known_domain=False):
    for page in pages:
        parser, lines = page_lines(page)
        path = urlsplit(page["url"]).path.rstrip("/")
        title = re.search(r"<title[^>]*>([^<]+)</title>", page["html"], re.I)
        if not path and title and (known_domain or same_brand(page["url"], name)):
            label = re.split(r"\s*(?:\||—| – | - )\s*", unescape(title[1]), maxsplit=1)[0]
            if normalize(label) == normalize(name):
                return {"url": page["url"], "quote": f"Official homepage title: {unescape(title[1])[:350]}"}
        for metadata in parser.metadata:
            nodes = metadata if isinstance(metadata, list) else [metadata]
            for node in nodes:
                for org in [node, *(node.get("@graph", []) if isinstance(node, dict) and isinstance(node.get("@graph"), list) else [])]:
                    if (isinstance(org, dict) and org.get("@type") in {
                        "Organization", "NewsMediaOrganization", "Corporation", "LocalBusiness"
                    } and isinstance(org.get("name"), str) and normalize(org["name"]) == normalize(name)):
                        return {"url": page["url"], "quote": f"Publisher metadata names {org['name']}."}
        for line in lines[:100]:
            if not company_subject(line, (name,), title=True):
                continue
            publisher = bool(re.search(r"/(?:publisher|ownership|masthead|about)", path))
            if (publisher and re.search(r"\b(?:publisher|publishes|operates|owned|founded|news|platform|company|website)\b", line, re.I)
                    or (known_domain or same_brand(page["url"], name)) and (not path and normalize(line) == normalize(name))):
                return {"url": page["url"], "quote": line[:420]}
    return None


def organization_links(name, pages, hits=()):
    relation = re.compile(r"\b(?:parent organization|parent company|owned by|operated by|published by)\s*:?\s*(?P<name>[\w &'’.-]{3,90})", re.I)
    migration = re.compile(r"\b(?:moved to|new official (?:website|domain)|now available at|official website is now)\b", re.I)
    parents, moves = {}, {}
    for page in pages:
        parser, lines = page_lines(page)
        links = list(page_links(page["url"], parser))
        links += [(hit.url, hit.title.split("|")[0].strip()) for hit in hits if official_root(hit.url)]
        for metadata in parser.metadata:
            if not isinstance(metadata, dict):
                continue
            nodes = metadata.get("@graph", [metadata])
            for org in nodes if isinstance(nodes, list) else []:
                if not isinstance(org, dict) or not isinstance(org.get("name"), str) or normalize(org["name"]) != normalize(name):
                    continue
                parent = org.get("parentOrganization")
                if not isinstance(parent, dict) or not isinstance(parent.get("name"), str):
                    continue
                root = official_root(parent.get("url"))
                if root and hostname(root) != hostname(page["url"]):
                    parents[hostname(root)] = {"name": parent["name"], "website": root, "url": page["url"],
                                               "quote": f"Publisher metadata lists {parent['name']} as the parent organization."}
        for index, line in enumerate(lines):
            # A link must be labelled and tied to the explicit relationship on the same official page.
            if match := relation.search(line):
                parent_name = re.split(r"\.(?=\s|$)", match["name"], maxsplit=1)[0].strip()
                if not parent_name and index + 1 < len(lines):
                    parent_name = lines[index + 1]
                for url, label in links:
                    root = official_root(url)
                    label_name = " ".join((label or "").split())
                    if (root and hostname(root) != hostname(page["url"]) and label_name and normalize(label_name) != normalize(name)
                            and (normalize(parent_name) == normalize(label_name) or same_brand(root, parent_name))):
                        parents[hostname(root)] = {"name": parent_name, "website": root, "url": page["url"], "quote": line[:420]}
            if migration.search(line):
                for url, label in links:
                    root = official_root(url)
                    if root and hostname(root) != hostname(page["url"]) and hostname(root) in line.casefold():
                        moves[hostname(root)] = {"website": root, "url": page["url"], "quote": line[:420]}
    return list(parents.values()), list(moves.values())


def useful_excerpts(pages):
    for page in pages:
        if not re.match(r"^/(?:about|publisher|ownership|masthead|products?|platform|solutions|docs|developers|api)", urlsplit(page["url"]).path):
            continue
        for quote in Page(page["html"]).excerpts():
            yield page["url"], quote


def listed_job_links(website, pages):
    for page in pages:
        parser, _ = page_lines(page)
        for url, label in page_links(page["url"], parser):
            if (hostname(url) == hostname(website) and re.search(r"/(?:jobs?|careers?|positions?)/[^/]+", urlsplit(url).path, re.I)
                    and re.search(r"\b(?:engineer|developer|intern(?:ship)?|technical|software|research)\b", label, re.I)):
                yield url, " ".join(label.split())[:200]
