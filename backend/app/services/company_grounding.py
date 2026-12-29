"""Explicit, bounded public company search. Shared by research and contact discovery."""
import asyncio
import re
from datetime import datetime
from urllib.parse import urlsplit
from dataclasses import asdict

import httpx

from app.services.company_evidence import company_excerpt, company_subject, hostname, named, official_root, substantive
from app.services.discovery import digest, now
from app.services.discovery_intent import CONCEPTS, normalize
from app.services.discovery_sources import FetchLimits
from app.services.research_sources import collect_pages
from app.services.company_evidence import PLATFORM_HOSTS, PUBLISHER_HOSTS, host_in
from app.services.discovery_web import ProviderError, SearchHit, configured_providers

VERSION = "company-grounding-v1"
QUICK_LIMIT = 2
DEEP_LIMIT = 4
CONTACT_LIMIT = 2
CONTACT_EMAIL_LIMIT = 2
CONTACT_EXTENDED_LIMIT = 4


def context(company):
    return (company["name"], *company.get("aliases", []))


def public_config(company, store=None):
    provider = configured_providers().get("tavily")
    configured = bool(provider)
    prefs = store.preferences() if store else None
    return {"available": configured, "quick_limit": QUICK_LIMIT, "deep_limit": DEEP_LIMIT,
            "contact_limit": CONTACT_LIMIT, "email_limit": CONTACT_EMAIL_LIMIT,
            "extended_limit": CONTACT_EXTENDED_LIMIT, "official_website": official_root(company.get("website")),
            "daily_limit": prefs.web_daily_budget if prefs else None,
            "monthly_limit": prefs.web_monthly_budget if prefs else None}


def search_plan(company, purpose):
    brand = re.sub(r'["\x00-\x1f]+', " ", company["name"]).strip()[:120]
    target = f'"{brand}"'
    size = company.get("size")
    try:
        size = int(size) if size is not None else None
    except (TypeError, ValueError):
        size = None
    if purpose not in {"contacts", "email"}:
        return [
            f"{target} official website product company founders",
            f"{target} product technical docs funding engineering careers CTO",
            f"{target} official API documentation engineering technology",
            f"{target} funding announcement growth company background",
            f"{target} open engineering positions careers internships",
            f"{target} founders CTO engineering leadership company team",
        ]
    large = (size is not None and size > 200 or company.get("category") in {"Big Tech", "Established enterprise"}
             or company.get("maturity") == "mature")
    if large and purpose == "contacts":
        return [f"{target} official careers early career university campus recruitment",
                f"{target} campus recruiter early careers talent acquisition professional profile",
                f"{target} technical recruitment engineering hiring manager",
                f"{target} official recruitment careers contact"]
    if purpose == "email":
        if size is not None and size >= 51:
            role_queries = [
                f"{target} careers email internship recruitment",
                f"{target} talent acquisition technical recruiter email",
                f"site:{hostname(company.get('website'))} careers email" if hostname(company.get('website')) else f"{target} official careers contact email",
            ]
        else:
            role_queries = [
                f"{target} careers recruitment email",
                f"{target} founder CTO HR recruiter email",
                f"{target} official website contact email",
            ]
    else:
        role_queries = [
            f"{target} technical co-founder CTO founder engineering lead",
            f"{target} founder engineering team contact",
            f"{target} careers HR recruiter talent acquisition",
            f"{target} recruitment email internship application",
        ]
        if size is not None and size <= 50:
            role_queries += [
                f"{target} CTO engineering manager technical founder",
                f"{target} talent acquisition recruiter HR manager",
                f"{target} engineering hiring manager recruitment email",
                f"{target} internship careers contact",
            ]
        elif size is not None and size <= 200:
            role_queries += [
                f"{target} technical recruiter talent acquisition",
                f"{target} engineering hiring manager HR manager",
                f"{target} university campus recruitment internship",
                f"{target} careers email official contact",
            ]
        elif size is not None:
            role_queries += [
                f"{target} university recruitment technical recruiter",
                f"{target} talent acquisition engineering hiring manager",
                f"{target} official internship careers email",
                f"{target} campus recruitment contact",
            ]
        if purpose == "contacts":
            role_queries.insert(0, f"{target} official website product company founders")
            role_queries.insert(1, f"{target} official careers early-career technical recruiter engineering team professional profiles")
    return role_queries


def distinctive_topic(text):
    normalized = f" {normalize(text)} "
    return {key for key, groups in CONCEPTS.items() if key != "artificial intelligence"
            and any(f" {term} " in normalized for term in (*groups[0], *groups[1]))}


def resolve_website(company, hits):
    website = official_root(company.get("website"))
    if website:
        return website, None
    supported = website_candidates(company, hits)
    return supported[0] if len(supported) == 1 else (None, None)


def website_candidates(company, hits):
    names = context(company)
    description = company_excerpt(company.get("description"), names, title=company.get("source_title") or "")
    identity_hints = " ".join([description, company.get("industry") or ""])
    topics = distinctive_topic(identity_hints)
    brands = {re.sub(r"[^a-z0-9]", "", normalize(name)) for name in names}
    supported = {}
    for hit in hits:
        site = official_root(hit.url)
        if not site or not company_subject(hit.title, names, title=True):
            continue
        host = hostname(site)
        label = re.sub(r"[^a-z0-9]", "", host.partition(".")[0])
        if len(label) < 4 or label not in brands or not substantive(hit.excerpt):
            continue
        trusted_link = next((other for other in hits if hostname(other.url) != host
                             and any(named(other.excerpt, name) for name in names)
                             and re.search(r"(?<![\w@.-])(?:https?://)?(?:www\.)?" + re.escape(host) + r"(?![\w.-])",
                                           other.excerpt, re.I)), None)
        corroborated_topic = topics & distinctive_topic(hit.title + " " + hit.excerpt)
        if trusted_link or corroborated_topic:
            supported.setdefault(host, (site, {"url": hit.url,
                "corroboration": trusted_link.url if trusted_link else company.get("source_url"), "retrieved": hit.retrieved}))
    return list(supported.values())


def domain_leads(company, hits):
    brands = {re.sub(r"[^a-z0-9]", "", normalize(name)) for name in context(company)}
    roots = {}
    for hit in hits:
        parsed = urlsplit(hit.url)
        host = hostname(hit.url)
        if host_in(host, PLATFORM_HOSTS | PUBLISHER_HOSTS):
            continue
        root = re.sub(r"^(?:careers|jobs)\.", "", host)
        if parsed.scheme != "https" or root.partition(".")[0] not in brands:
            continue
        observed = parsed.hostname if host == root else root
        for candidate in (observed, parsed.hostname):
            if site := official_root(f"https://{candidate}/"):
                roots.setdefault(site, hit.url)
    return roots


async def corroborate_leads(store, company, hits, output):
    leads = domain_leads(company, hits)
    for site, source in list(leads.items())[:2]:
        key = digest("branded-domain-proof-v1", site, context(company))
        proof = store.discovery_cache(key, 24)
        if proof is None:
            try:
                pages = await collect_pages(site, "quick")
                proof = next(({"url": page["url"], "corroboration": source, "retrieved": now().isoformat()}
                              for page in pages if substantive(page["quote"]) and
                              (company_subject(page["quote"], context(company)) or
                               any(named(page.get("title", ""), name) for name in context(company)) and
                               any(named(page["quote"], name) for name in context(company)))), {})
            except (ValueError, TimeoutError, OSError, httpx.HTTPError):
                proof = {}
            store.discovery_cache(key, 24, proof)
        output.setdefault("identity_checks", []).append({"url": site, "result": "Corroborated" if proof else "No company-specific official-page proof"})
        if proof:
            return site, proof
    return None, None


async def collect_grounding(store, company, purpose, cap, *, queries=None, allow_live=None, charge=None,
                            exclude_domains=(), accept_url=None, diagnostics=False, verify_leads=False, sufficient=None):
    provider = configured_providers().get("tavily")
    identity_key = digest("corroborated-company-domain-v1", company.get("id"), context(company))
    verified = store.discovery_cache(identity_key, 24) if verify_leads else None
    output = {"credits": 0, "cache_hits": 0, "queries": [], "warnings": [], "sources": [], "hits": [],
              "website": official_root(company.get("website")) or (verified or {}).get("website"),
              "website_evidence": (verified or {}).get("evidence")}
    if not provider:
        output["warnings"].append("Tavily web search is unavailable. Check the free-only search configuration.")
        return output
    prefs = store.preferences()
    limits = FetchLimits(documents=6, concurrent=1, max_bytes=prefs.max_bytes, timeout=min(prefs.timeout_seconds, 8))
    queries = (search_plan(company, purpose) if queries is None else queries)[:cap]
    hits = {}
    live = 0
    for query in queries:
        rejected = []
        parts = (VERSION, provider.id, provider.version, normalize(query), limits.documents, "page=0")
        key = digest(*parts, exclude_domains) if exclude_domains else digest(*parts)
        _, cached = store.cache_snapshot(key, prefs.cache_hours)
        if cached is None:
            if allow_live and not allow_live():
                output["queries"].append({"query": query, "status": "investigation-budget-exhausted"})
                output["warnings"].append("Investigation search allowance exhausted.")
                break
            if live:
                await asyncio.sleep(provider.spacing)
            elif allow_live:
                state = store.provider_usage(provider.id)
                if state["next_request"] and not state["reason"]:
                    delay = (datetime.fromisoformat(state["next_request"]) - now()).total_seconds()
                    if 0 < delay <= provider.spacing:
                        await asyncio.sleep(delay)
            blocked = store.reserve_provider_request(provider.id, prefs.web_daily_budget, prefs.web_monthly_budget, provider.spacing)
            if blocked:
                output["queries"].append({"query": query, "status": blocked})
                output["warnings"].append("Tavily free search budget exhausted." if blocked == "budget-exhausted"
                                          else "Tavily provider cooldown is active.")
                break
            live += 1
            output["credits"] += 1
            if charge:
                charge()
            try:
                values = (await provider.search(query, limits.documents, limits, exclude_domains=exclude_domains)
                          if exclude_domains else await provider.search(query, limits.documents, limits))
                if accept_url:
                    rejected = [{"url": hit.url, "reason": "Restricted or unsupported source"} for hit in values if not accept_url(hit.url)]
                    values = [hit for hit in values if accept_url(hit.url)]
                cached = [asdict(hit) for hit in values]
                store.discovery_cache(key, prefs.cache_hours, cached)
                store.record_source(provider.id)
            except ProviderError as exc:
                output["queries"].append({"query": query, "status": exc.status})
                output["warnings"].append(f"Tavily: {exc}")
                if exc.cooldown:
                    store.provider_cooldown(provider.id, exc.cooldown, str(exc))
                store.record_source(provider.id, str(exc))
                break
            status = "live"
        else:
            output["cache_hits"] += 1
            status = "cached"
        entry = {"query": query, "status": status, "results": len(cached) + len(rejected)}
        if diagnostics:
            entry["sources"] = [{"url": item["url"], "title": item["title"]} for item in cached
                                if not accept_url or accept_url(item["url"])]
            entry["rejected"] = rejected
        output["queries"].append(entry)
        for payload in cached:
            if accept_url and not accept_url(payload["url"]):
                continue
            previous = hits.get(payload["url"])
            if previous is None or len(payload["excerpt"]) > len(previous.excerpt):
                hits[payload["url"]] = SearchHit(**payload)
        if sufficient:
            website = output["website"] or resolve_website(company, hits.values())[0]
            if website and sufficient(company, {"website": website, "hits": list(hits.values())}):
                output["stop_reason"] = "A sourced professional profile or recruitment route was found."
                break
    output["hits"] = list(hits.values())
    output["sources"] = list(hits)
    if not output["website"]:
        output["website"], output["website_evidence"] = resolve_website(company, hits.values())
    if not output["website"] and verify_leads:
        output["website"], output["website_evidence"] = await corroborate_leads(store, company, hits.values(), output)
    if output["website"] and output["website_evidence"] and verify_leads and not verified:
        store.discovery_cache(identity_key, 24, {"website": output["website"], "evidence": output["website_evidence"]})
    if not output["website"]:
        output["warnings"].append("An official company website could not be corroborated.")
    return output


def web_evidence(company, bundle):
    site = hostname(bundle["website"])
    evidence = []
    for hit in bundle["hits"]:
        official = bool(site and hostname(hit.url) == site)
        quote = company_excerpt(hit.excerpt, context(company), contextual=not official, title=hit.title)
        if not quote or (not quote.startswith("|") and not substantive(quote)):
            continue
        fields = ["Official site search excerpt" if official else "Company-specific independent search excerpt"]
        path = urlsplit(hit.url).path.casefold()
        if re.search(r"/(?:careers?|jobs?|jobdetail|vacancies)(?:/|$)", path):
            fields.append("Evidence type: Job description")
        if re.search(r"interview (?:questions?|preparation|prep)|top \d+ (?:startups|companies)", hit.title, re.I):
            fields.append("Evidence type: Low-quality overview source")
        if re.search(r"\b(?:raised|raises|secured|secures|closed)\s+(?:(?:US)?[$₹€£]|(?:USD|INR)\s|(?:a |its )?(?:seed|series [a-f]|funding))", quote, re.I):
            fields.append("Growth: Published funding wording")
        if (official and re.match(r"^/(?:careers?|jobs)(?:/|$)", urlsplit(hit.url).path, re.I)
                and re.search(r"\b(?:now hiring|we are hiring|applications are open for)\b.{0,100}\b(?:interns?|engineers?|developers?)\b", quote, re.I)
                and not re.search(r"\b(?:closed|expired|previously|not hiring|no longer)\b", quote, re.I)):
            fields.append("Hiring: Company careers search excerpt (opening status unverified)")
        evidence.append({"url": hit.url, "quote": quote, "fields": fields,
                         "source_kind": "Company-reported" if official else "Independent search result",
                         "dates": [hit.published] if hit.published else [], "retrieved": hit.retrieved})
    return sorted(evidence, key=lambda item: (item["source_kind"] != "Company-reported", item["url"]))
