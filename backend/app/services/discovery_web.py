"""Opt-in fixed-endpoint search adapters. Publisher URLs are evidence links only."""
import asyncio
import ipaddress
import json
import os
import re
from dataclasses import dataclass
from datetime import timezone
from email.utils import parsedate_to_datetime
from typing import Protocol
from urllib.parse import urlsplit

import httpx

from app.services.company_evidence import (
    INDIVIDUAL_PROJECT, PLATFORM_HOSTS, PUBLISHER_HOSTS, company_subject, discovery_excerpt,
    host_in, publisher_brand, substantive,
)
from app.services.discovery import now
from app.services.discovery_intent import as_date, normalize, topic_match
from app.services.discovery_sources import Candidate, public_link
from app.services.research_sources import public_addresses


@dataclass(frozen=True)
class SearchHit:
    title: str
    url: str
    excerpt: str
    retrieved: str
    published: str | None = None


class SearchProvider(Protocol):
    id: str
    version: str
    spacing: float

    async def search(self, query, limit, limits) -> list[SearchHit]: ...


class ProviderError(Exception):
    def __init__(self, message, status="failed", cooldown=0):
        super().__init__(message)
        self.status = status
        self.cooldown = cooldown


def retry_delay(value):
    try:
        delay = int(value)
    except (ValueError, TypeError):
        try:
            delay = int((parsedate_to_datetime(value) - now()).total_seconds())
        except (ValueError, TypeError, OverflowError):
            delay = 60
    return max(60, delay)


async def request_json(method, endpoint, limits, *, transport=None, headers=None, **options):
    host = urlsplit(endpoint).hostname
    try:
        async with asyncio.timeout(limits.timeout):
            url = endpoint
            extensions = {}
            if transport is None:
                addresses = [ipaddress.ip_address(value) for value in await public_addresses(host)]
                if not addresses or any(not value.is_global or value.is_multicast or value.is_reserved
                                        or (value.version == 6 and (value.sixtofour or value.teredo))
                                        for value in addresses):
                    raise ProviderError("Provider DNS did not resolve exclusively to public addresses.")
                address = addresses[0]
                url = endpoint.replace(host, f"[{address}]" if address.version == 6 else str(address), 1)
                extensions["sni_hostname"] = host
            request_headers = {"User-Agent": "InternRadar/0.1", "Host": host, "Accept": "application/json", **(headers or {})}
            async with httpx.AsyncClient(transport=transport, follow_redirects=False, trust_env=False,
                                         timeout=limits.timeout) as client:
                async with client.stream(method, url, headers=request_headers, extensions=extensions, **options) as response:
                    if response.status_code in {402, 432, 433}:
                        raise ProviderError("Provider rejected the request because of its plan or quota.", "budget-exhausted", 3600)
                    if response.status_code == 429:
                        raise ProviderError("Provider rate limit reached; respect its retry window.", "rate-limited",
                                            retry_delay(response.headers.get("Retry-After")))
                    if response.status_code in {401, 403}:
                        raise ProviderError("Provider rejected access. Check the API key, plan, or access restrictions.", "unavailable", 300)
                    response.raise_for_status()
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        data.extend(chunk)
                        if len(data) > limits.max_bytes:
                            raise ProviderError("Provider response exceeded the configured byte limit.")
                    return json.loads(data)
    except (httpx.HTTPError, OSError, ValueError, TimeoutError) as exc:
        raise ProviderError(f"Provider retrieval failed ({type(exc).__name__}).", cooldown=60) from None


def parse_hits(data, limit, *, title="title", excerpt="content", date="published_date"):
    if not isinstance(data, list):
        raise ProviderError("Provider returned an unexpected result format.")
    stamp = now().isoformat()
    records = []
    seen = set()
    for item in data[:limit]:
        if not isinstance(item, dict):
            continue
        url, label = item.get("url"), item.get(title)
        if not isinstance(url, str) or len(url) > 1000 or not isinstance(label, str) or not label.strip():
            continue
        try:
            public_link(url)
        except ValueError:
            continue
        host = urlsplit(url).hostname
        if host == "linkedin.com" or host.endswith(".linkedin.com") or url in seen:
            continue
        seen.add(url)
        description = item.get(excerpt)
        date_value = item.get(date)
        published = as_date(date_value)
        if published is None and isinstance(date_value, str):
            try:
                published = parsedate_to_datetime(date_value)
                if published.tzinfo is None:
                    published = published.replace(tzinfo=timezone.utc)
            except (TypeError, ValueError, OverflowError):
                pass
        records.append(SearchHit(label.strip()[:280], url, description.strip()[:2400] if isinstance(description, str) else "",
                                 stamp, published.isoformat() if published and published <= now() else None))
    return records


class Tavily:
    id = "tavily"
    version = "basic-v1"
    spacing = 1.0

    def __init__(self, key, transport=None):
        self.key = key
        self.transport = transport

    async def search(self, query, limit, limits, *, exclude_domains=()):
        data = await request_json("POST", "https://api.tavily.com/search", limits, transport=self.transport,
                                  headers={"Authorization": "Bearer " + self.key}, json={
                                      "query": query, "topic": "general", "search_depth": "basic", "auto_parameters": False,
                                      "max_results": limit, "include_answer": False, "include_raw_content": False,
                                      "include_images": False, "exclude_domains": list(dict.fromkeys(["linkedin.com", *exclude_domains])),
                                  })
        return parse_hits(data.get("results") if isinstance(data, dict) else None, limit)


class GdeltNews:
    id = "gdelt-doc"
    version = "article-list-v1"
    spacing = 15.0

    def __init__(self, transport=None):
        self.transport = transport

    async def search(self, query, limit, limits):
        # Limit query operators to a single safely quoted topic phrase.
        phrase = " ".join(normalize(query).split()[:7])
        data = await request_json("GET", "https://api.gdeltproject.org/api/v2/doc/doc", limits, transport=self.transport,
                                  params={"query": f'"{phrase}" sourcelang:english', "mode": "artlist",
                                          "format": "json", "maxrecords": max(5, limit), "timespan": "30d"})
        # GDELT's seendate is a monitoring timestamp, not a publication date.
        return parse_hits(data.get("articles", []) if isinstance(data, dict) else None, limit, excerpt="")


def configured_providers():
    key = os.getenv("TAVILY_API_KEY", "").strip()
    return {
        "tavily": Tavily(key) if key and os.getenv("INTERNRADAR_TAVILY_FREE_ONLY") == "1" else None,
        "gdelt-doc": GdeltNews() if os.getenv("INTERNRADAR_GDELT_ENABLED") == "1" else None,
    }


# Funding headlines can suggest a name, but new entities require independent body text.
NAMED_EVENT = re.compile(
    r"^(?P<name>[\w][\w .&'’+-]{1,65}?)\s+(?:has raised|raises|raised|secures|secured|closes|closed)\s+"
    r"(?:[$€£₹]|(?:USD|INR|GBP|EUR)\b|(?:a |its )?(?:pre.seed|seed|series [a-f]|funding)\b)",
    re.I,
)
NAMED_STARTUP = re.compile(
    r"^(?P<name>[\w][\w .&'’+-]{1,65}?)(?:,| is)\s+(?:an?|the)\s+[^.]{0,55}\b(?:startup|company)\b"
    r"(?!\s+(?:co[- ]?founder|founder|advisor|developer|engineer|employee|investor|report|list|directory))", re.I,
)
LIST_LIKE = re.compile(r"\b(?:top|best|how|why|startup|startups|companies|report|market|the|government|fund|by)\b", re.I)
OFFICIAL_PRODUCT_PATH = re.compile(r"^/(?:docs|developers?|api|products?|platform|solutions?)(?:/|$)", re.I)


def normalize_hit(hit, intent, known):
    combined = f"{hit.title}. {hit.excerpt}"
    parsed = urlsplit(hit.url)
    host = parsed.hostname.removeprefix("www.")
    if host_in(host, PLATFORM_HOSTS):
        return None, "platform, repository, profile, or product listing"
    if INDIVIDUAL_PROJECT.search(hit.excerpt):
        return None, "individual project"
    official = None if host_in(host, PUBLISHER_HOSTS) else known.get(("domain", host))
    if official and official.get("identity_review"):
        official = None
    title_event = NAMED_EVENT.match(hit.title)
    body_identity = NAMED_STARTUP.match(hit.excerpt) or NAMED_EVENT.match(hit.excerpt)
    name_hint = title_event or body_identity
    name = official["name"] if official else name_hint["name"].strip() if name_hint else None
    if not name or name[0].islower() or LIST_LIKE.search(name) or not any(char.isalpha() for char in name):
        return None, "unverified company identity" if topic_match(intent, combined) else "unrelated"
    by_name = known.get(("name", normalize(name)))
    if by_name and (by_name.get("identity_review") or not by_name.get("domain") or not by_name.get("website")):
        by_name = None
    if not official and publisher_brand(name, host):
        return None, "publisher identity"

    proof = discovery_excerpt(hit.excerpt, name, title=hit.title)
    if proof == hit.excerpt:
        # Use the sentence where the company is the subject, not a publisher, byline, or neighboring entity.
        statements = [part.strip() for part in re.split(r"(?<=[.!?])\s+|\n+", proof)]
        direct = [part for part in statements if company_subject(part, (name,)) and substantive(part)]
        proof = " ".join(direct) or (
            proof if official and OFFICIAL_PRODUCT_PATH.match(parsed.path) and substantive(proof) else "")
    if not proof and by_name and title_event and topic_match(intent, by_name.get("description", "")):
        # A headline can update an already matched company with corroborating library evidence.
        proof = hit.title
    body_supported = (body_identity and normalize(body_identity["name"]) == normalize(name)
                      and proof and normalize(proof) != normalize(hit.title))
    if not official and not by_name and not body_supported:
        return None, "unverified company identity"
    if not proof or not topic_match(intent, proof):
        return None, "unrelated" if proof else "unverified company identity"
    if not official and by_name and topic_match(intent, by_name.get("description", "")):
        official = by_name
    fields = ()
    stage = None
    if title_event and normalize(title_event["name"]) == normalize(name):
        fields = (("funding announcement", hit.url, hit.title),)
        if stage_match := re.search(r"\b(?:pre[- ]seed|seed|series [a-f])\b", hit.title, re.I):
            stage = stage_match[0].title()
    return Candidate(hit.url, name, hit.url, proof[:720], official.get("website") if official else None,
                     stage=stage, published=hit.published, source_title=hit.title, field_evidence=fields,
                     retrieved=hit.retrieved), "identified company"
