"""Bounded reads of employer-confirmed, documented public job boards."""
import asyncio
import json
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from urllib.parse import urlsplit

import httpx

from app.services.discovery_sources import FetchLimits, public_link

CACHE_HOURS = 12
TITLE = re.compile(r"\b(?:engineer(?:ing)?|developer|software|programmer|data scientist|machine learning|devops|sre)\b", re.I)
INTERN = re.compile(r"\b(?:intern(?:s|ship)?|co-op)\b", re.I)
FULL_TIME = re.compile(r"\bfull[ -]?time\b", re.I)
BOARD_HOSTS = {
    "boards.greenhouse.io": "greenhouse", "job-boards.greenhouse.io": "greenhouse",
    "jobs.lever.co": "lever", "jobs.eu.lever.co": "lever-eu", "jobs.ashbyhq.com": "ashby",
}
POLICIES = {
    "greenhouse": "https://docs.greenhouse.io/job-board.html",
    "lever": "https://github.com/lever/postings-api",
    "ashby": "https://developers.ashbyhq.com/docs/public-job-posting-api",
}


@dataclass(frozen=True)
class Board:
    provider: str
    slug: str
    url: str

    @property
    def source(self):
        return self.provider.removesuffix("-eu")

    @property
    def api_url(self):
        base = {
            "greenhouse": "https://boards-api.greenhouse.io/v1/boards/{slug}/jobs",
            "lever": "https://api.lever.co/v0/postings/{slug}?mode=json",
            "lever-eu": "https://api.eu.lever.co/v0/postings/{slug}?mode=json",
            "ashby": "https://api.ashbyhq.com/posting-api/job-board/{slug}",
        }
        return base[self.provider].format(slug=self.slug)


def board_reference(url):
    parsed = urlsplit(public_link(url))
    provider = BOARD_HOSTS.get(parsed.hostname)
    match = re.fullmatch(r"/([a-zA-Z0-9][a-zA-Z0-9_-]{0,99})/?", parsed.path)
    if parsed.scheme != "https" or not provider or not match or parsed.query or parsed.fragment:
        raise ValueError("Use the employer's public Greenhouse, Lever or Ashby board homepage.")
    return Board(provider, match[1], parsed.geturl())


def normalize(board, payload):
    rows = payload if board.source == "lever" else payload.get("jobs") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        raise ValueError("Unrecognized public board response.")
    jobs = {}
    invalid = 0
    for row in rows:
        if not isinstance(row, dict) or (board.source == "ashby" and row.get("isListed") is not True):
            invalid += 1
            continue
        title = row.get("text") if board.source == "lever" else row.get("title")
        url = row.get({"greenhouse": "absolute_url", "lever": "hostedUrl", "ashby": "jobUrl"}[board.source])
        if not isinstance(title, str) or not title.strip() or not isinstance(url, str):
            invalid += 1
            continue
        try:
            parsed = urlsplit(public_link(url))
            parts = parsed.path.strip("/").split("/")
            is_same_board = BOARD_HOSTS.get(parsed.hostname) == board.provider and parts[0].casefold() == board.slug.casefold()
            is_greenhouse_id = (board.source == "greenhouse" and type(row.get("id")) is int and row["id"] > 0)
            if parsed.scheme != "https" or len(parts) < 2 or not is_same_board:
                if not is_greenhouse_id:
                    raise ValueError("Unverified job link")
                url = f"https://job-boards.greenhouse.io/{board.slug}/jobs/{row['id']}"
            else:
                url = parsed._replace(query="", fragment="").geturl()
        except ValueError:
            invalid += 1
            continue
        categories = row.get("categories") if isinstance(row.get("categories"), dict) else {}
        commitment = row.get("employmentType") or categories.get("commitment") or ""
        location = row.get("location") or categories.get("location")
        if isinstance(location, dict):
            location = location.get("name")
        combined = f"{title} {commitment}"
        kind = ("Active advertised internship" if INTERN.search(combined)
                else "Active full-time engineering role" if TITLE.search(title) and FULL_TIME.search(combined)
                else "General hiring activity")
        jobs[url] = {"title": title.strip()[:240], "url": url, "kind": kind,
                     "location": location[:160] if isinstance(location, str) else None}
    # Keep a bounded local snapshot and prefer actionable roles if a board is large.
    ordered = sorted(jobs.values(), key=lambda job: job["kind"])
    return ordered[:100], {"retrieved": len(rows), "accepted": min(100, len(jobs)),
                           "duplicates": len(rows) - invalid - len(jobs), "rejected": invalid,
                           "omitted": max(0, len(jobs) - 100)}


class PublicBoardAdapter:
    source_type = "documented-api"
    cache_hours = CACHE_HOURS
    access_policy = "Employer-confirmed board; public GET only; no redirects or applications."
    request_limit = "At most one refresh per board per 12 hours."

    def __init__(self, board, limits=None, transport=None):
        self.board = board
        self.id = board.source
        self.limits = limits or FetchLimits(max_bytes=512_000)
        self.transport = transport

    async def scan(self, etag=None):
        headers = {"User-Agent": "InternRadar/0.1", "Accept": "application/json"}
        if etag:
            headers["If-None-Match"] = etag
        async with asyncio.timeout(self.limits.timeout):
            async with httpx.AsyncClient(transport=self.transport, follow_redirects=False, trust_env=False) as client:
                async with client.stream("GET", self.board.api_url, headers=headers) as response:
                    if response.status_code == 304:
                        return None, etag, {"cache_hits": 1, "requests": 1}
                    response.raise_for_status()
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > self.limits.max_bytes:
                            raise ValueError("Job board response exceeds byte limit.")
                    jobs, counts = normalize(self.board, json.loads(body))
                    return jobs, response.headers.get("etag"), counts | {"requests": 1}


class BoardStore:
    def __init__(self, store):
        self.store = store

    def register(self, company_id, board):
        with self.store.connect() as db:
            db.execute("""INSERT INTO discovery_boards(company, provider, board_url) VALUES (?,?,?)
                          ON CONFLICT(company) DO UPDATE SET provider=excluded.provider, board_url=excluded.board_url,
                          etag=NULL, refreshed=NULL, attempted=NULL, jobs='[]', historical='[]', diagnostics='{}'
                          WHERE discovery_boards.board_url<>excluded.board_url""", (company_id, board.source, board.url))

    def rows(self, company_id=None):
        with self.store.connect() as db:
            if company_id:
                return [dict(row) for row in db.execute("SELECT * FROM discovery_boards WHERE company=?", (company_id,))]
            return [dict(row) for row in db.execute("SELECT * FROM discovery_boards ORDER BY attempted, company")]

    async def refresh(self, company_id, instant, adapter_type=PublicBoardAdapter):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM discovery_boards WHERE company=?", (company_id,)).fetchone()
            if not row:
                return None
            if row["attempted"] and datetime.fromisoformat(row["attempted"]) > instant - timedelta(hours=CACHE_HOURS):
                return {"cache_hits": 1, "requests": 0}
            attempt = instant.isoformat()
            db.execute("UPDATE discovery_boards SET attempted=? WHERE company=?", (attempt, company_id))
        try:
            jobs, etag, counts = await adapter_type(board_reference(row["board_url"])).scan(row["etag"])
        except (ValueError, httpx.HTTPError, TimeoutError) as failure:
            counts = {"error": type(failure).__name__, "requests": 1}
            with self.store.connect() as db:
                db.execute("UPDATE discovery_boards SET diagnostics=? WHERE company=? AND attempted=? AND board_url=?",
                           (json.dumps(counts), company_id, attempt, row["board_url"]))
            return counts
        previous = {job["url"]: job for job in json.loads(row["jobs"])}
        if jobs is None:
            jobs = list(previous.values())
        urls = {job["url"] for job in jobs}
        historical = {job["url"]: job for job in json.loads(row["historical"]) if job["url"] not in urls}
        for url, job in previous.items():
            if url not in urls:
                historical[url] = job
        for job in jobs:
            job["first_seen"] = previous.get(job["url"], {}).get("first_seen", attempt)
        with self.store.connect() as db:
            db.execute("""UPDATE discovery_boards SET etag=?, refreshed=?, jobs=?, historical=?, diagnostics=?
                          WHERE company=? AND attempted=? AND board_url=?""",
                       (etag, attempt, json.dumps(jobs), json.dumps(list(historical.values())[-100:]),
                        json.dumps(counts), company_id, attempt, row["board_url"]))
        return counts


def board_evidence(row, instant):
    if not row:
        return None
    current = json.loads(row["jobs"])
    recent = bool(row["refreshed"] and datetime.fromisoformat(row["refreshed"]) > instant - timedelta(hours=36))
    active = current if recent else []
    historic = json.loads(row["historical"]) + ([] if recent else current)
    status = active[0]["kind"] if active else "Historical hiring evidence" if historic else "No verified vacancy"
    return {"provider": row["provider"], "board_url": row["board_url"], "last_refresh": row["refreshed"],
            "status": status, "jobs": active, "historical": historic[-10:], "diagnostics": json.loads(row["diagnostics"])}
