import asyncio
import csv
import io
import json
import os
import re
import sqlite3
import unicodedata
from dataclasses import asdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, ValidationError, field_validator

from app.config import settings
from app.services.discovery import DiscoveryStore, Preferences, digest, manual_key, now
from app.services.research_profile import Profile
from app.services.company_research import Budget, ResearchOptions, ResearchService, evidence_snapshot
from app.services.company_grounding import public_config
from app.providers.research import ResearchProviderError, endpoints
from app.services.discovery_assisted import suggest_passages
from app.services.discovery_sources import Candidate, FetchLimits, ShowHN, SourceAdapter, public_link
from app.services.discovery_intent import EXPANSION_VERSION, normalize
from app.services.discovery_search import candidate_match, company_matches, query_limit, search_definition, search_result_view, targeted_catalog, web_batches
from app.services.discovery_web import configured_providers
from app.services.discovery_catalog import CATALOG, FEED, PROVIDER, CatalogSearch, FundingRSS, catalog_candidates, generate_queries, retrieve

CHANNEL_SOURCES = {"search": PROVIDER, "event": "aipost-funding", "directory": "aipost-directory", "community": "show-hn"}


class ScanOptions(BaseModel):
    mode: Literal["quick", "balanced", "deep"] | None = None
    channels: list[Literal["search", "event", "directory", "community"]] | None = Field(None, max_length=4)
    query: str | None = Field(None, max_length=220)
    refresh: bool = False


MODE_LIMITS = {"quick": (1, 6, 10), "balanced": (4, 20, 25), "deep": (12, 40, 50)}

def require_local_client(request: Request):
    if request.url.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise HTTPException(403, "Discovery is only available on localhost.")
    origin = request.headers.get("origin")
    if origin and not re.fullmatch(r"chrome-extension://[a-p]{32}", origin):
        raise HTTPException(403, "Discovery requests must come from the extension or a local client.")


router = APIRouter(prefix="/api/v1/discovery", tags=["discovery"], dependencies=[Depends(require_local_client)])
settings_router = APIRouter(prefix="/api/v1", tags=["research settings"], dependencies=[Depends(require_local_client)])
store = DiscoveryStore(os.getenv("INTERNRADAR_DISCOVERY_DB", str(Path(settings.cache_db).with_name("internradar-discovery.sqlite3"))))


class ManualCompany(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    source_url: str = Field(max_length=1000)
    excerpt: str = Field(min_length=10, max_length=4000)
    website: str | None = Field(None, max_length=1000)
    location: str | None = Field(None, max_length=100)
    stage: str | None = Field(None, max_length=80)
    size: int | None = Field(None, ge=1, le=1000000)
    published: date | None = None
    company_status: str | None = Field(None, max_length=80)
    industry: str | None = Field(None, max_length=100)
    founded: int | None = Field(None, ge=1800, le=2100)
    founder: str | None = Field(None, max_length=160)
    remote: str | None = Field(None, max_length=100)

    @field_validator("source_url", "website")
    @classmethod
    def validate_url(cls, value):
        return public_link(value) if value else value

    @field_validator("name", "excerpt")
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError("Use a non-empty value")
        return value.strip()

    @field_validator("published")
    @classmethod
    def publication_not_in_future(cls, value):
        if value and value > now().date():
            raise ValueError("Publication date cannot be in the future")
        return value


class Toggle(BaseModel):
    enabled: bool


class Notes(BaseModel):
    notes: str = Field(max_length=6000)


class ImportFile(BaseModel):
    format: Literal["csv", "json"]
    content: str = Field(min_length=1, max_length=250_000)


class ImportBatch(BaseModel):
    records: list[ManualCompany] = Field(min_length=1, max_length=100)


async def execute(run, adapter: SourceAdapter | None = None, options: ScanOptions | None = None):
    async def scan():
        preferences = store.preferences()
        mode = (options.mode if options else None) or preferences.mode
        search_limit, company_limit, document_limit = MODE_LIMITS[mode]
        channels = ["community"] if adapter else list(dict.fromkeys(
            options.channels if options and options.channels is not None else preferences.channels))[:preferences.max_sources]
        query = options.query.strip() if options and options.query else ""
        if query and not run.get("search_id"):
            store.attach_search(run, search_definition(query, query_limit(query, search_limit, preferences.search_budget)))
        search = store.search_for_run(run["id"]) if run.get("search_id") else None
        intent = search["intent"] if search else None
        refresh = bool(options and options.refresh)
        if mode == "quick" and not adapter and not search:
            channels = channels[:1]
        run.update(mode=mode, channels={}, searches=0, downloads=0, retrieved_bytes=0, ai_deferred=0)
        limits = FetchLimits(min(document_limit, preferences.max_documents), preferences.concurrency, preferences.max_bytes, preferences.timeout_seconds)
        catalog = None
        catalog_error = None
        catalog_version = None
        seen_sources = {item["id"]: item for item in store.source_status()}
        batches = {}
        provenance = {}
        catalog_fetched = None
        catalog_cached = False
        for channel in channels:
            source = CHANNEL_SOURCES[channel]
            run["sources"].append(source)
            run["channels"][channel] = {"status": "running", "candidates": 0}
            store.update_run(run)
            if channel == "search" and not preferences.search_budget:
                run["channels"][channel]["status"] = "budget-exhausted"
                store.update_run(run)
                continue
            try:
                state = run["channels"][channel]
                cache_state = "live"
                if channel == "community":
                    key = digest("show-hn-v2", str(limits.documents), str(limits.max_bytes))
                    stamp, cached = (None, None) if adapter or refresh else store.cache_snapshot(key, preferences.cache_hours)
                    if cached is not None:
                        candidates = [Candidate(**item) for item in cached]
                        cache_state = "cached"
                        run["cache_hits"] += 1
                    else:
                        last = seen_sources[source].get("last_attempt")
                        if not adapter and last and now() - datetime.fromisoformat(last) < timedelta(minutes=2):
                            state["status"] = "rate-limited"
                            run["errors"].append("Show HN cooldown: wait two minutes or reuse a normal cached search.")
                            store.update_run(run)
                            continue
                        candidates, failures = await (adapter or ShowHN(limits)).scan()
                        stamp = now().isoformat()
                        if failures:
                            message = f"{failures} Show HN item requests failed"
                            run["errors"].append(message)
                            store.record_source(source, message)
                            state["status"] = "partial" if candidates else "failed"
                        elif not adapter:
                            store.discovery_cache(key, preferences.cache_hours, [asdict(item) for item in candidates])
                    state.update(retrieved=stamp, documents=len(candidates))
                    if intent:
                        candidates = [item for item in candidates if candidate_match(intent, item)]
                else:
                    if catalog_error:
                        raise RuntimeError("Published catalog unavailable")
                    if catalog is None:
                        try:
                            catalog_fetched, cached = (None, None) if refresh else store.cache_snapshot(
                                "aipost-catalog-v4", preferences.cache_hours)
                            if cached is None:
                                body = await retrieve(CATALOG, preferences.catalog_max_bytes, preferences.timeout_seconds)
                                catalog_fetched = now().isoformat()
                                run["downloads"] += 1
                                run["retrieved_bytes"] += len(body)
                                parsed = catalog_candidates(json.loads(body))
                                cached = {"version": digest(body.decode()), "candidates": [asdict(item) for item in parsed]}
                                store.discovery_cache("aipost-catalog-v4", preferences.cache_hours, cached)
                            else:
                                catalog_cached = True
                                run["cache_hits"] += 1
                            catalog = [Candidate(**item) for item in cached["candidates"]]
                            catalog_version = cached["version"]
                        except Exception as exc:
                            catalog_error = type(exc).__name__
                            raise
                    cache_state = "cached" if catalog_cached else "live"
                    state.update(retrieved=catalog_fetched, documents=1)
                    if channel == "search":
                        previous = [row["query"] for row in store.queries(100)]
                        covered, recent = store.research_context()
                        queries = generate_queries(preferences, previous, recent, covered, options.query if options else None)
                        provider = CatalogSearch(catalog)
                        candidates = []
                        query_cap = min(search_limit, preferences.search_budget)
                        dedup = set()
                        for query in queries[:query_cap]:
                            cap = min(company_limit, preferences.candidates_per_query)
                            key = digest("catalog-query-v5", EXPANSION_VERSION, catalog_version, normalize(query),
                                         repr(intent), str(cap), "offset=0")
                            _, cached = (None, None) if refresh else store.cache_snapshot(key, preferences.cache_hours)
                            if cached is None:
                                found = targeted_catalog(catalog, intent, cap) if intent else provider.search(query, cap, set())
                                store.discovery_cache(key, preferences.cache_hours, [asdict(item) for item in found])
                                status = "executed"
                            else:
                                found = [Candidate(**item) for item in cached]
                                status = "cached"
                                run["cache_hits"] += 1
                            run["searches"] += 1
                            store.record_query(run["id"], query, PROVIDER, status, [
                                {"name": item.name, "url": item.url, "excerpt": item.excerpt[:220], "title": item.source_title}
                                for item in found])
                            for item in found:
                                if item.url not in dedup:
                                    candidates.append(item)
                                    dedup.add(item.url)
                    elif channel == "directory":
                        directory_query = " ".join(preferences.interests[:4]) + " India"
                        directory = (targeted_catalog(catalog, intent, company_limit) if intent else
                                     CatalogSearch(catalog).search(directory_query, company_limit, set()))
                        candidates = [Candidate(**(asdict(item) | {"query": None})) for item in directory]
                    else:
                        feed_key = digest("aipost-funding-v3", catalog_version)
                        feed_stamp, cached_feed = (None, None) if refresh else store.cache_snapshot(feed_key, preferences.cache_hours)
                        if cached_feed is None:
                            body = await retrieve(FEED, preferences.catalog_max_bytes, preferences.timeout_seconds)
                            feed_stamp = now().isoformat()
                            cache_state = "live"
                            run["downloads"] += 1
                            run["retrieved_bytes"] += len(body)
                            candidates = FundingRSS.parse(body, catalog, 50)
                            store.discovery_cache(feed_key, preferences.cache_hours, [asdict(item) for item in candidates])
                        else:
                            cache_state = "cached"
                            candidates = [Candidate(**item) for item in cached_feed]
                            run["cache_hits"] += 1
                        state.update(retrieved=feed_stamp, documents=1)
                        if intent:
                            summaries = {item.key: item for item in catalog}
                            candidates.sort(key=lambda item: not (candidate_match(intent, item) or
                                                                   candidate_match(intent, summaries.get(item.key, item))))
                        candidates = candidates[:limits.documents]
                channel_state = run["channels"][channel]
                if channel_state["status"] == "running":
                    channel_state["status"] = "completed"
                    if cache_state == "live":
                        store.record_source(source)
                channel_state["cache"] = cache_state
                channel_state["candidates"] = len(candidates)
                batches[source] = [(candidate, cache_state) for candidate in candidates]
            except Exception as exc:
                error = f"{source} retrieval failed ({catalog_error or type(exc).__name__})"
                run["channels"][channel]["status"] = "failed"
                run["errors"].append(error)
                store.record_source(source, error)
                if channel == "search" and preferences.search_budget:
                    covered, recent = store.research_context()
                    for query in generate_queries(preferences, recent=recent, covered=covered,
                                                  custom=options.query if options else None)[:min(search_limit, preferences.search_budget)]:
                        store.record_query(run["id"], query, PROVIDER, "failed", [{"error": error}])
            store.update_run(run)
        if search:
            external = await web_batches(store, run, search, options, preferences, limits, channels,
                                         variants_cap=query_limit(search["original"], search_limit, preferences.search_budget), catalog=catalog or ())
            batches = {**external, **batches}
            store.update_run(run)
        web_created = {}
        local_companies = set()
        # Rotate through channels so a single busy feed cannot consume the entire candidate budget.
        for index in range(max(map(len, batches.values()), default=0)):
            for source, candidates in batches.items():
                if index >= len(candidates) or run["processed"] >= min(company_limit, preferences.max_companies):
                    continue
                candidate, cache_state = candidates[index]
                company_id, created, count, duplicate = store.upsert(source, candidate, run_id=run["id"])
                provenance.setdefault(company_id, {})[candidate.url] = {
                    "source": source, "cache": cache_state, "retrieved": candidate.retrieved or now().isoformat(),
                }
                run["processed"] += 1
                run["discovered" if created else "updated"] += 1
                if source in {"tavily", "gdelt-doc"}:
                    if created:
                        run["channels"][source]["new_companies"] += 1
                        web_created.setdefault(source, set()).add(company_id)
                else:
                    local_companies.add(company_id)
                run["signals"] += count
                run["duplicates"] += int(duplicate)
                store.update_run(run)
        for source in ("tavily", "gdelt-doc"):
            if source in run["channels"]:
                run["channels"][source]["web_only_new_companies"] = len(web_created.get(source, set()) - local_companies)
        if search:
            company_matches(store, run, search, provenance)
        state_list = list(run["channels"].values())
        run["documents_retrieved"] = sum(state.get("documents", 0) for state in state_list)
        successful = any(state["status"] in {"completed", "partial"} for state in state_list)
        if run["errors"]:
            return "partial" if successful or run.get("relevant") else "failed"
        return "completed"

    try:
        # Leave headroom inside the database lease even if multiple provider calls stall.
        async with asyncio.timeout(240):
            run["status"] = await scan()
    except asyncio.CancelledError:
        run["status"] = "interrupted"
        raise
    except Exception as exc:
        run["status"] = "partial" if run["processed"] else "failed"
        run["errors"].append(f"Discovery stopped ({type(exc).__name__})")
    finally:
        run.update(completed=now().isoformat(), partial_success=run["status"] == "partial")
        store.update_run(run)


def start(check_community=True, search=None):
    source = next(item for item in store.source_status() if item["id"] == "show-hn")
    last = source.get("last_attempt")
    if check_community and last and now() - datetime.fromisoformat(last) < timedelta(minutes=2):
        raise HTTPException(429, "Show HN was scanned recently. Wait two minutes between scans.")
    try:
        return store.new_run(search)
    except sqlite3.IntegrityError:
        raise HTTPException(409, "A discovery scan is already running.") from None


async def scheduler():
    while True:
        try:
            preferences = store.preferences()
            recent = store.runs(limit=1)
            if preferences.scheduled and (
                not recent or recent[0]["status"] == "interrupted" or
                now() - datetime.fromisoformat(recent[0]["started"]) >= timedelta(hours=preferences.interval_hours)
            ):
                await execute(start(check_community=False))
        except (HTTPException, sqlite3.Error):
            pass
        await asyncio.sleep(60)


@router.get("/sources")
def sources():
    providers = configured_providers()
    return [
        source | {"minimum_scan_interval_seconds": 120, "minimum_request_spacing_seconds": 0.3}
        if source["id"] == "show-hn" else source | {"enabled": bool(providers[source["id"]])}
        if source["id"] in providers else source for source in store.source_status()
    ]


@router.get("/preferences", response_model=Preferences)
def preferences():
    return store.preferences()


@router.put("/preferences", response_model=Preferences)
def save_preferences(payload: Preferences):
    return store.preferences(payload)


@router.post("/scan", status_code=202)
async def scan(background: BackgroundTasks, options: ScanOptions | None = None):
    query = options.query.strip() if options and options.query else ""
    definition = None
    if query:
        prefs = store.preferences()
        limit = query_limit(query, MODE_LIMITS[options.mode or prefs.mode][0], prefs.search_budget)
        definition = search_definition(query, limit)
        intent = definition["intent"]
        if not (intent["concepts"] or intent["keywords"] or intent["mandatory"].keys() - {"exclude"}):
            raise HTTPException(422, "Enter a technical topic, industry, or specific company constraint.")
        if any(len(part) > 80 for part in intent["mandatory"].get("exclude", [])):
            raise HTTPException(422, "Use short terms for exclusions.")
    run = start(check_community=False, search=definition)
    background.add_task(execute, run, options=options)
    return run


@router.get("/search/status")
def search_status():
    providers = configured_providers()
    prefs = store.preferences()
    return {"providers": [
        {"id": PROVIDER, "available": True, "scope": "AI Post India published catalog"},
        {"id": "tavily", "available": bool(providers["tavily"]), "scope": "General web search via Tavily Basic",
         "reason": "Tavily is off. Configure a confirmed free-only key for general web search.",
         "usage": store.provider_usage("tavily"), "daily_limit": prefs.web_daily_budget, "monthly_limit": prefs.web_monthly_budget},
        {"id": "gdelt-doc", "available": bool(providers["gdelt-doc"]), "scope": "GDELT Project news headlines",
         "reason": "GDELT DOC is optional and off by default; live access could not be established in development."},
        {"id": "gemini-google-search", "available": False, "reason": "Gemini grounding is disabled for startup search."},
    ], "ai_enabled": False, "usage": "Search uses zero Gemini or Groq tokens."}

@router.get("/queries")
def queries(limit: int = Query(30, ge=1, le=100), run_id: str | None = Query(None, max_length=40)):
    return store.queries(limit, run_id=run_id)


class SuggestCompanies(BaseModel):
    document_index: int = Field(ge=0, le=99)
    provider: Literal["auto", "groq", "gemini"] = "auto"


@router.post("/queries/{query_id}/suggest-companies")
async def suggest_companies(query_id: str, payload: SuggestCompanies):
    document = store.query_document(query_id, payload.document_index)
    if not document:
        raise HTTPException(404, "Search document not found.")
    try:
        return await suggest_passages(store, document, payload.provider)
    except ResearchProviderError as exc:
        raise HTTPException(429 if exc.code in {"budget", "cooldown", "rate_limited"} else 409, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None


@router.get("/runs")
def runs(limit: int = Query(20, ge=1, le=100), offset: int = Query(0, ge=0)):
    return store.runs(limit=limit, offset=offset)


@router.get("/runs/{run_id}")
def run_details(run_id: str):
    return find(store.runs(run_id)) | {"search": store.search_for_run(run_id)}


def find(items):
    if not items:
        raise HTTPException(404, "Record not found")
    return items[0]


@router.get("/companies")
def companies(q: str = Query("", max_length=160), watchlist: bool = False, dismissed: bool = False,
              internship: bool = False, limit: int = Query(25, ge=1, le=100), offset: int = Query(0, ge=0),
              review: bool = False, search_id: str | None = Query(None, max_length=40), new_run_id: str | None = Query(None, max_length=40),
              sort: str | None = Query(None, pattern="^(relevance|search_priority|score|recent|freshness|name|technical_fit|opportunity_signals|outreach_suitability)$"), location: str = Query("", max_length=80),
              stage: str = Query("", max_length=80), min_score: int = Query(0, ge=0, le=100), researched: bool = False):
    preferences = store.preferences()
    query = q.strip().casefold()
    if search_id and new_run_id:
        raise HTTPException(422, "Select one search or discovery run.")
    results = store.search_results(search_id) if search_id else None
    if search_id and results is None:
        raise HTTPException(404, "Search not found.")
    if new_run_id and not store.runs(new_run_id):
        raise HTTPException(404, "Discovery run not found.")
    ids = set(results) if results is not None else store.new_company_ids(new_run_id) if new_run_id else None
    rows = [
        company | (results[company["id"]] if results is not None else {})
        for company in (store.companies() if ids != set() else [])
        if (ids is None or company["id"] in ids)
        and (review or (bool(company["dismissed"]) if dismissed else not company["dismissed"] or not preferences.exclude_dismissed))
        and (not search_id or not company.get("identity_review"))
        and (not review or company.get("identity_review"))
        and (not watchlist or company["watchlist"])
        and (not internship or company["confirmed_internship"])
        and (not researched or company["has_research"])
        and company["score"] >= min_score
        and (not stage or stage.casefold() == (company.get("stage") or "").casefold())
        and (not location or location.casefold() in (company.get("location") or "").casefold())
        and query in " ".join([company["name"], company["description"], company.get("industry") or "", *company.get("aliases", []), *company.get("domains", [])]).casefold()
    ]
    if search_id and rows and (intent := store.search_intent(search_id)):
        rows = [row | result for row in rows if (result := search_result_view(row, results[row["id"]], intent)) is not None]
    sort = sort or ("relevance" if search_id else "score")
    if sort in {"relevance", "search_priority"} and search_id:
        first, second = ("query_relevance", "search_rank") if sort == "relevance" else ("search_rank", "query_relevance")
        rows.sort(key=lambda item: (-item[first], -item[second], item["name"].casefold(), item["id"]))
    elif sort == "freshness":
        rows.sort(key=lambda item: (item.get("search_published") or (item.get("verified", "") if not search_id else ""),
                                    item.get("search_rank", item["score"]), item["id"]), reverse=True)
    elif sort == "name":
        rows.sort(key=lambda item: item["name"].casefold())
    elif sort == "recent":
        rows.sort(key=lambda item: item["first_seen"], reverse=True)
    elif sort in {"technical_fit", "opportunity_signals", "outreach_suitability"}:
        rows.sort(key=lambda item: (item[sort] if item[sort] is not None else -1, item["score"]), reverse=True)
    else:
        rows.sort(key=lambda item: (
            item["score"],
            bool(preferences.prioritize_lesser_known and item.get("size") and item["size"] <= preferences.max_team_size),
            item["first_seen"],
        ), reverse=True)
    return {"total": len(rows), "items": [{key: value for key, value in item.items() if key != "evidence"}
                                          for item in rows[offset:offset + limit]], "offset": offset}


@router.post("/companies/import", status_code=201)
def import_company(payload: ManualCompany):
    # Manual provenance URLs are references only. No user-supplied URL is fetched.
    name_key = " ".join(unicodedata.normalize("NFKC", payload.name).casefold().split())
    website_host = (urlsplit(payload.website).hostname or "").removeprefix("www.") if payload.website else None
    existing_id = None
    for company in store.companies():
        names = [company["name"], *company.get("aliases", [])]
        if any(" ".join(unicodedata.normalize("NFKC", name).casefold().split()) == name_key for name in names):
            existing_id = company["id"]
            break
        if website_host and ((company.get("domain") or "").removeprefix("www.") == website_host):
            existing_id = company["id"]
            break
    candidate = Candidate(manual_key(payload.name, payload.source_url), payload.name, payload.source_url, payload.excerpt,
                          payload.website, payload.location, payload.stage, payload.size,
                          datetime.combine(payload.published, datetime.min.time(), tzinfo=timezone.utc).isoformat() if payload.published else None,
                          company_status=payload.company_status, industry=payload.industry, founded=payload.founded,
                          founder=payload.founder, remote=payload.remote)
    if existing_id:
        store.add_manual_source(existing_id, candidate)
        company_id = existing_id
        created = False
    else:
        company_id, created, _, _ = store.upsert("manual", candidate)
    company = find(store.companies(company_id))
    return company | {"id": company_id, "created": created}


@router.post("/companies/import/preview")
def preview_import(payload: ImportFile):
    try:
        if payload.format == "json":
            rows = json.loads(payload.content)
        else:
            rows = [{key: value for key, value in row.items() if key and value not in ("", None)}
                    for row in csv.DictReader(io.StringIO(payload.content, newline=""))]
    except (ValueError, csv.Error):
        raise HTTPException(422, "Could not parse the selected file.") from None
    if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        raise HTTPException(422, "Import a list of 1–100 company records.")
    records, errors, seen = [], [], set()
    for index, row in enumerate(rows, 1):
        try:
            record = ManualCompany.model_validate(row)
        except ValidationError as exc:
            errors.append({"row": index, "fields": [".".join(map(str, error["loc"])) for error in exc.errors()]})
            continue
        key = manual_key(record.name, record.source_url)
        if key not in seen:
            records.append(record)
            seen.add(key)
    return {"records": records, "errors": errors, "duplicates": len(rows) - len(records) - len(errors)}


@router.post("/companies/import/batch", status_code=201)
def import_batch(payload: ImportBatch):
    ids = []
    for row in payload.records:
        ids.append(import_company(row)["id"])
    return {"processed": len(ids), "companies": len(set(ids)), "ids": list(dict.fromkeys(ids))}


@router.get("/companies/{company_id}")
def company_details(company_id: str):
    return find(store.companies(company_id))


@router.get("/companies/{company_id}/signals")
def company_signals(company_id: str):
    return company_details(company_id)["signals"]


def mark(company_id, key, value):
    if not store.mark(company_id, key, value):
        raise HTTPException(404, "Company not found")
    return company_details(company_id)


@router.post("/companies/{company_id}/watchlist")
def watchlist(company_id: str, payload: Toggle):
    return mark(company_id, "watchlist", payload.enabled)


@router.post("/companies/{company_id}/dismiss")
def dismiss(company_id: str, payload: Toggle):
    return mark(company_id, "dismissed", payload.enabled)


@router.put("/companies/{company_id}/notes")
def notes(company_id: str, payload: Notes):
    return mark(company_id, "notes", payload.notes)


@settings_router.get("/profile")
def technical_profile():
    profile = store.profile()
    return {"profile": profile, "excerpt_hash": digest(profile.research_excerpt)}


@settings_router.put("/profile")
def update_profile(payload: Profile):
    profile = store.profile(payload)
    return {"profile": profile, "excerpt_hash": digest(profile.research_excerpt)}


@settings_router.get("/ai/providers")
def research_providers():
    return [{"provider": name, "model": endpoint.model, "configured": bool(endpoint.key and endpoint.model),
             "free_only_confirmed": endpoint.approved, "available": endpoint.enabled} for name, endpoint in endpoints().items()]


@settings_router.get("/ai/usage")
def research_usage():
    service_ = ResearchService(store)
    return {name: service_.usage(name) for name in endpoints()}


@settings_router.put("/ai/usage/{provider}")
def research_budget(provider: Literal["gemini", "groq"], budget: Budget):
    return ResearchService(store).budget(provider, budget)


@router.get("/companies/{company_id}/research")
def company_research(company_id: str):
    company = company_details(company_id)
    research = ResearchService(store)
    reports = research.reports(company_id)
    selected = (reports[0] if reports else None)
    latest = next((report for report in reports if report.items and report.status in {"completed", "partial"}), None)
    return {"current": research.view(selected, company) if selected else None,
            "cached": research.view(latest, company) if latest else None,
            "grounding": public_config(company, store) | {"stored_excerpts": len(evidence_snapshot(company))}}


@router.post("/companies/{company_id}/research", status_code=202)
async def start_research(company_id: str, payload: ResearchOptions, background: BackgroundTasks):
    company = company_details(company_id)
    research = ResearchService(store)
    try:
        report, selected, excerpt, cache = research.prepare(company, payload)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    if selected:
        background.add_task(research.run, report, selected, excerpt)
    return {"report": research.view(report, company), "cache": cache}


@router.get("/research/{research_id}")
def research_progress(research_id: str):
    research = ResearchService(store)
    report = find(research.reports(research_id=research_id))
    return research.view(report, company_details(report.company_id))
