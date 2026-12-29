import asyncio
import ipaddress
import json
import re
import socket
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Protocol
from urllib.parse import urlsplit

import httpx

API = "https://hacker-news.firebaseio.com/v0"
SOURCES = (
    {"id": "aipost-search", "name": "AI Post India · targeted catalog search", "url": "https://aipost.in/developers/", "type": "search", "enabled": True},
    {"id": "aipost-funding", "name": "AI Post India · funding RSS", "url": "https://aipost.in/feed/funding.xml", "type": "event", "enabled": True},
    {"id": "aipost-grants", "name": "AI Post India · grants RSS", "url": "https://aipost.in/feed/grants.xml", "type": "event", "enabled": False},
    {"id": "aipost-directory", "name": "AI Post India · company directory", "url": "https://aipost.in/companies/", "type": "directory", "enabled": True},
    {"id": "show-hn", "name": "Show HN", "url": "https://news.ycombinator.com/show", "type": "documented-api", "enabled": True},
    {"id": "tavily", "name": "Tavily web search", "url": "https://tavily.com/", "type": "documented-api", "enabled": False},
    {"id": "gdelt-doc", "name": "The GDELT Project news search", "url": "https://www.gdeltproject.org/", "type": "documented-api", "enabled": False},
    {"id": "manual", "name": "Manual source import", "url": None, "type": "manual", "enabled": True},
    {"id": "yc-india", "name": "YC India directory", "url": "https://www.ycombinator.com/companies/location/india", "type": "manual", "enabled": False},
    {"id": "blume-discovery", "name": "Blume Discovery Portfolio", "url": "https://blume.vc/discovery", "type": "manual", "enabled": False},
    {"id": "blume-portfolio", "name": "Blume Portfolio", "url": "https://blume.vc/startups", "type": "manual", "enabled": False},
)


def public_link(value: str) -> str:
    url = urlsplit(value)
    hostname = url.hostname or ""
    if (url.scheme not in {"http", "https"} or url.username or url.password or
            url.port not in {None, 80, 443} or not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", hostname, re.I) or
            hostname.endswith((".local", ".internal", ".localhost", ".test", ".invalid")) or
            any(ord(char) <= 32 or char == "\\" for char in value)):
        raise ValueError("Expected a public HTTP or HTTPS URL")
    return value


@dataclass(frozen=True)
class Candidate:
    key: str
    name: str
    url: str
    excerpt: str
    website: str | None = None
    location: str | None = None
    stage: str | None = None
    size: int | None = None
    published: str | None = None
    product_launch: bool = False
    company_status: str | None = None
    industry: str | None = None
    founded: int | None = None
    founder: str | None = None
    remote: str | None = None
    source_title: str | None = None
    query: str | None = None
    field_evidence: tuple[tuple[str, str, str], ...] = ()
    retrieved: str | None = None
    scoped_excerpt: bool = False


@dataclass(frozen=True)
class FetchLimits:
    documents: int = 20
    concurrent: int = 2
    max_bytes: int = 128_000
    timeout: float = 8
    spacing: float = 0.3


class SourceAdapter(Protocol):
    id: str
    source_type: str
    access_policy: str
    cache_hours: int | None
    request_limit: str

    async def scan(self) -> tuple[list[Candidate], int]: ...


class ShowHN:
    id = "show-hn"
    source_type = "documented-api"
    access_policy = "Public Firebase API for published Show HN stories"
    cache_hours = None  # Uses the configured shared discovery cache lifetime.
    request_limit = "Bounded per scan with a two-minute source cooldown"

    def __init__(self, limits: FetchLimits, transport=None):
        self.limits = limits
        self.transport = transport
        self.gate = asyncio.Lock()
        self.next_request = 0.0

    async def get(self, client: httpx.AsyncClient, path: str):
        if not re.fullmatch(r"/(?:showstories|item/[1-9]\d*)\.json", path):
            raise ValueError("Invalid source path")
        for attempt in range(2):
            async with self.gate:
                await asyncio.sleep(max(0, self.next_request - time.monotonic()))
                self.next_request = time.monotonic() + self.limits.spacing
            try:
                async with asyncio.timeout(self.limits.timeout):
                    async with client.stream("GET", API + path) as response:
                        response.raise_for_status()
                        body = bytearray()
                        async for chunk in response.aiter_bytes():
                            body.extend(chunk)
                            if len(body) > self.limits.max_bytes:
                                raise ValueError("Source document exceeded the byte limit")
                        return json.loads(body)
            except (httpx.TransportError, TimeoutError):
                if attempt:
                    raise
        raise RuntimeError("Source request exhausted retries")

    @staticmethod
    def parse(item) -> Candidate | None:
        if not isinstance(item, dict) or item.get("type") != "story" or item.get("deleted") or item.get("dead"):
            return None
        title, url, item_id = item.get("title"), item.get("url"), item.get("id")
        if not isinstance(title, str) or not isinstance(url, str) or type(item_id) is not int:
            return None
        match = re.fullmatch(r"Show HN:\s*([\w][\w .&'-]{0,38})\s+(?:–|—|-|:)\s+(.{8,})", title, re.I)
        if not match:
            return None
        if re.search(r"\b(?:side project|hobby project|personal tool|weekend project|toy project)\b", title, re.I):
            return None
        try:
            website = public_link(url)
            host = urlsplit(website).hostname or ""
            if any(host == domain or host.endswith("." + domain) for domain in (
                "github.com", "gitlab.com", "youtube.com", "youtu.be", "linkedin.com", "substack.com", "medium.com",
                "news.ycombinator.com", "vercel.app", "netlify.app", "pages.dev", "github.io", "notion.site",
            )):
                return None
            published = datetime.fromtimestamp(item["time"], timezone.utc).isoformat()
        except (ValueError, KeyError, TypeError, OSError, OverflowError):
            return None
        if urlsplit(website).path not in {"", "/"}:
            return None
        commercial = re.search(r"\b(?:paid plans?|paying customers?|for businesses|for enterprise customers)\b", title, re.I)
        source_url = f"https://news.ycombinator.com/item?id={item_id}"
        return Candidate(str(item_id), match[1].strip(), f"https://news.ycombinator.com/item?id={item_id}",
                         title[:1000], website, published=published, product_launch=True,
                         company_status="Commercial product claim; company unverified" if commercial else None,
                         field_evidence=(("Commercial product claim", source_url, commercial[0]),) if commercial else ())

    async def scan(self):
        if self.transport is None:
            # Only the documented HTTPS origin is contacted. Story URLs are stored as links.
            addresses = await asyncio.wait_for(asyncio.get_running_loop().getaddrinfo(
                "hacker-news.firebaseio.com", 443, type=socket.SOCK_STREAM), self.limits.timeout)
            if not addresses or any(not ipaddress.ip_address(row[4][0]).is_global for row in addresses):
                raise ValueError("Discovery API resolved to a non-public address")
        async with httpx.AsyncClient(transport=self.transport, follow_redirects=False, trust_env=False,
                                     timeout=self.limits.timeout, headers={"User-Agent": "InternRadar/0.1"}) as client:
            ids = await self.get(client, "/showstories.json")
            if not isinstance(ids, list):
                raise ValueError("Invalid Show HN response")
            semaphore = asyncio.Semaphore(self.limits.concurrent)

            async def read(item_id):
                async with semaphore:
                    return self.parse(await self.get(client, f"/item/{item_id}.json"))

            results = await asyncio.gather(*(read(item) for item in ids[:self.limits.documents]
                                             if type(item) is int and item > 0), return_exceptions=True)
        return [item for item in results if isinstance(item, Candidate)], sum(isinstance(item, Exception) for item in results)
