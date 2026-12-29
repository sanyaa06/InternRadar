"""Bounded search and event normalization over AI Post India's published datasets."""
import asyncio
import ipaddress
import json
import re
import socket
from dataclasses import replace
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Protocol
from urllib.parse import urlsplit
from xml.etree import ElementTree

import httpx

from app.services.discovery_sources import Candidate, public_link

ORIGIN = "https://aipost.in"
CATALOG = "/data/companies.json"
FEED = "/feed/funding.xml"
GRANTS_FEED = "/feed/grants.xml"
PROVIDER = "aipost-search"
INDIAN_HUBS = ("bengaluru", "bangalore", "mumbai", "delhi", "gurgaon", "gurugram", "noida",
               "pune", "chennai", "hyderabad", "coimbatore", "ahmedabad", "kochi", "kolkata", "jaipur", "india")
EARLY_STAGE = re.compile(r"\b(?:bootstrapped|pre[- ]seed|seed|series a)\b", re.I)
NON_DISCOVERY = {"recent", "recently", "startup", "startups", "companies", "company", "indian", "india",
                 "funded", "funding", "early", "stage", "team", "employees", "small", "with", "from", "hiring",
                 "engineering", "engineers", "work", "remote", "outreach", "bootstrapped", "seed", "series", "pre", "up", "to"}
ALIASES = {"ml": ("machine learning",), "ai": ("artificial intelligence", "ai agents", "machine learning"),
           "backend": ("infrastructure", "api", "sdk"), "saas": ("software as a service", "platform"),
           "developer": ("sdk", "api", "infrastructure"), "fintech": ("financial services", "payments"),
           "document": ("documents", "ocr", "document processing"), "bengaluru": ("bangalore",)}


def safe_reference(value):
    try:
        return public_link(value) if isinstance(value, str) else None
    except ValueError:
        return None


async def retrieve(path: str, limit: int, timeout: int, transport=None) -> bytes:
    if path not in {CATALOG, FEED, GRANTS_FEED}:
        raise ValueError("Unknown published source path")
    async with asyncio.timeout(timeout):
        if transport is None:
            answers = await asyncio.get_running_loop().getaddrinfo("aipost.in", 443, type=socket.SOCK_STREAM)
            if not answers or any(not ipaddress.ip_address(row[4][0]).is_global for row in answers):
                raise ValueError("Source resolved to a non-public address")
        async with httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=timeout,
                                     transport=transport, headers={"User-Agent": "InternRadar/0.1"}) as client:
            async with client.stream("GET", ORIGIN + path) as response:
                response.raise_for_status()
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > limit:
                        raise ValueError("Published document exceeds configured size")
                return bytes(body)


def fact_entries(company, *keys):
    facts = company.get("facts")
    if not isinstance(facts, dict):
        return
    for key in keys:
        entries = facts.get(key)
        for entry in entries if isinstance(entries, list) else ():
            if not isinstance(entry, dict):
                continue
            source = entry.get("source")
            url = safe_reference(source.get("url")) if isinstance(source, dict) else None
            quote = entry.get("quote")
            value = entry.get("value")
            if url and isinstance(quote, str) and quote.strip() and isinstance(value, (str, int)):
                yield str(value), url, quote[:600]


def catalog_candidates(payload) -> list[Candidate]:
    if not isinstance(payload, dict) or not isinstance(payload.get("companies"), list):
        raise ValueError("Invalid company catalog format")
    candidates = []
    retrieved = datetime.now(timezone.utc).isoformat()
    for row in payload["companies"][:2500]:
        if not isinstance(row, dict) or row.get("status") in {"inactive", "acquired", "listed", "shut down"}:
            continue
        name, summary = row.get("name"), row.get("summary")
        source = safe_reference(row.get("url"))
        if not isinstance(name, str) or not name.strip() or not isinstance(summary, str) or not summary.strip() or not source:
            continue
        if re.search(r"\b(?:nonprofit|non-profit|government agency|public research institute)\b", summary.split(". ")[0], re.I):
            continue
        if urlsplit(source).hostname != "aipost.in" or not urlsplit(source).path.startswith("/companies/"):
            continue
        fields = {}
        evidence = []
        for output, keys in {
            "location": ("hq_city", "headquarters", "hq", "location", "city"),
            "stage": ("funding_stage", "stage"),
            "industry": ("sector", "industry"),
            "size": ("headcount", "team_size", "employees", "employee_count"),
        }.items():
            entry = next(fact_entries(row, *keys), None)
            if entry:
                value, url, quote = entry
                if output == "size" and not value.isdecimal():
                    continue
                fields[output] = int(value) if output == "size" else value[:180]
                evidence.append((output, url, quote))
        if re.search(r"\b(?:listed|publicly traded|acquired|subsidiary)\b", str(fields.get("stage", "")), re.I):
            continue
        # Catalog inclusion is not proof of an Indian location. Require an explicit location claim.
        if "location" not in fields:
            geo = re.search(r"\b(" + "|".join(INDIAN_HUBS) + r")[- ]based\b|\b(?:headquartered|based) in\s+(" +
                            "|".join(INDIAN_HUBS) + r")\b", summary, re.I)
            if geo:
                fields["location"] = (geo[1] or geo[2]).title()
                evidence.append(("location", source, geo[0]))
        links = row.get("links") if isinstance(row.get("links"), dict) else {}
        founders = row.get("founders")
        for person in founders[:8] if isinstance(founders, list) else ():
            if not isinstance(person, dict):
                continue
            person_name, role, quote = (person.get(key) for key in ("name", "role", "quote"))
            source_data = person.get("source")
            reference = safe_reference(source_data.get("url")) if isinstance(source_data, dict) else None
            if reference and all(isinstance(value, str) and value.strip() for value in (person_name, role, quote)):
                if person_name.casefold() in quote.casefold() and role.casefold() in quote.casefold():
                    evidence.append((f"Person: {person_name[:120]} | {role[:120]}", reference, quote[:600]))
        candidates.append(Candidate(source, name.strip()[:120], source, summary.strip()[:1500],
                                    safe_reference(links.get("website")), source_title=f"{name} · AI Post India",
                                    field_evidence=tuple(evidence), retrieved=retrieved, **fields))
    return candidates


class SearchProvider(Protocol):
    id: str

    def search(self, query: str, limit: int, excluded: set[str]) -> list[Candidate]: ...


class CatalogSearch:
    id = PROVIDER

    def __init__(self, candidates):
        self.candidates = candidates

    def search(self, query, limit, excluded):
        words = set(re.findall(r"[a-z][a-z0-9]{1,}", query.casefold())) - NON_DISCOVERY
        locations = {hub for hub in INDIAN_HUBS if re.search(r"\b" + hub + r"\b", query.casefold())}
        technical = words - locations
        specific_locations = locations - {"india"}
        if specific_locations:
            locations = specific_locations
        early = bool(EARLY_STAGE.search(query))
        team_limit = re.search(r"\b(?:team up to|under|up to)\s+(\d{1,5})\s+employees\b", query, re.I)
        max_team_size = int(team_limit[1]) if team_limit else None
        ranked = []
        for candidate in self.candidates:
            if candidate.url in excluded:
                continue
            location = (candidate.location or "").casefold()
            if locations and not any(hub in location or (hub == "india" and any(city in location for city in INDIAN_HUBS))
                                     or any(alias in location for alias in ALIASES.get(hub, ())) for hub in locations):
                continue
            text = f"{candidate.name} {candidate.excerpt} {candidate.industry or ''}".casefold()
            matches = sum(any(re.search(r"(?<!\w)" + re.escape(term) + r"(?!\w)", text)
                              for term in (word, *ALIASES.get(word, ()))) for word in technical)
            if technical and not matches:
                continue
            score = matches * 4 + int(bool(location)) * 2 + int(bool(early and EARLY_STAGE.search(candidate.stage or ""))) * 3
            if max_team_size and candidate.size is not None:
                score += 2 if candidate.size <= max_team_size else -2
            ranked.append((score, candidate))
        ranked.sort(key=lambda result: (-result[0], result[1].name.casefold()))
        return [replace(candidate, query=query) for _, candidate in ranked[:limit]]


def generate_queries(preferences, previous=(), recent=(), covered=(), custom=None):
    if custom:
        return [" ".join(custom.split())]
    interests = sorted(preferences.interests, key=lambda interest: sum(interest.casefold() in value.casefold() for value in covered))
    recent_topics = [interest for interest in interests if any(interest.casefold() in value.casefold() for value in recent)]
    interests = list(dict.fromkeys(interests[:2] + recent_topics + interests)) or ["developer tools"]
    locations = preferences.locations or ["India"]
    stages = [stage for stage in preferences.stages if stage.strip()] or ["early stage"]
    dated = date.today().year
    proposed = [
        f"{interest} startups {location} {stages[index % len(stages)]} {dated} team up to {preferences.max_team_size} employees"
        for index, interest in enumerate(interests) for location in locations
    ]
    history = {query: index for index, query in enumerate(previous)}
    return sorted(dict.fromkeys(proposed), key=lambda query: -history.get(query, len(history)))


class FundingRSS:
    id = "aipost-funding"
    source_type = "event"

    @staticmethod
    def parse(body, catalog, limit, *, grants=False):
        if b"<!DOCTYPE" in body.upper() or b"<!ENTITY" in body.upper():
            raise ValueError("RSS declarations are unsupported")
        root = ElementTree.fromstring(body)
        if root.tag != "rss" or root.find("channel") is None:
            raise ValueError("Expected a published RSS channel")
        results = []
        for item in root.findall("./channel/item")[:limit]:
            title = (item.findtext("title") or "").strip()
            url = safe_reference(item.findtext("link"))
            if not url or urlsplit(url).hostname != "aipost.in":
                continue
            if grants and not re.search(r"\bgrant\b", title, re.I):
                continue
            verbs = (r"receives|received|awarded|wins|won|secures|secured" if grants else
                     r"raises|raised|has raised|secures|secured|closes|closed")
            # Resolve exactly one known company and require an actual award or funding event.
            matches = [candidate for candidate in catalog if re.match(
                re.escape(candidate.name) + rf"(?:['’]s)?\s+(?:{verbs})\b",
                title, re.I)]
            if len(matches) != 1 or re.search(r"\b(?:in talks|plans to|reportedly seeking|fund launches|grant applications|to apply|opens applications)\b", title, re.I):
                continue
            candidate = matches[0]
            try:
                published = parsedate_to_datetime(item.findtext("pubDate")).astimezone(timezone.utc).isoformat()
            except (TypeError, ValueError, OverflowError):
                published = None
            stage = None if grants else EARLY_STAGE.search(title)
            evidence = (*candidate.field_evidence, ("grant announcement" if grants else "funding announcement", url, title[:450]))
            if stage:
                evidence += (("stage", url, title[:450]),)
            amount = re.search(r"(?:USD\s*|INR\s*|US\$\s*|\$\s*|₹\s*|Rs\.?\s*)[\d,.]+\s*(?:million|billion|crore|lakh|m\b|bn\b)", title, re.I)
            if amount:
                evidence += (("Reported grant amount" if grants else "Reported funding amount", url, amount[0]),)
            results.append(replace(candidate, url=url, excerpt=title[:450], published=published,
                                   source_title=title[:450], stage=stage[0].title() if stage else candidate.stage,
                                   field_evidence=evidence, retrieved=datetime.now(timezone.utc).isoformat()))
        return results
