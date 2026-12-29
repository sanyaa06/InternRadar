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

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, ValidationError, field_validator

from app.config import settings
from app.services.company_evidence import is_product_lead
from app.services.radar_agent import AgentLedger, RadarGraph, ai_preflight, approved_context, context_fingerprint, local_discovery_plan, provider_ai_allowances, radar_ai_allowances
from app.services.daily_radar import RadarSettings, RadarStore, TrackerSignal, schedule, next_schedule, select_shortlist, contribution_report
from app.services.job_boards import BoardStore, POLICIES, CACHE_HOURS, board_reference
from app.services.company_relationships import CompanyRelationship
from app.services.company_category import CompanyCategory
from app.services.discovery import DiscoveryStore, Preferences, digest, manual_key, now
from app.services.research_profile import Profile
from app.services.company_research import Budget, ResearchOptions, ResearchService, career_research_sections, evidence_snapshot, evidence_based_suggestions
from app.services.company_grounding import public_config
from app.providers.research import ResearchProviderError, endpoints
from app.services.discovery_assisted import suggest_passages
from app.services.discovery_sources import Candidate, FetchLimits, ShowHN, SourceAdapter, public_link
from app.services.discovery_intent import EXPANSION_VERSION, normalize
from app.services.discovery_search import candidate_match, company_matches, query_limit, search_definition, search_result_view, targeted_catalog, web_batches
from app.services.discovery_web import configured_providers
from app.services.discovery_catalog import CATALOG, FEED, GRANTS_FEED, PROVIDER, CatalogSearch, FundingRSS, catalog_candidates, generate_queries, retrieve

BOARD_PROVIDER_IDS = tuple(POLICIES)
CHANNEL_SOURCES = {"search": PROVIDER, "event": "aipost-funding", "directory": "aipost-directory", "community": "show-hn", "grants": "aipost-grants"}


class ScanOptions(BaseModel):
    mode: Literal["quick", "balanced", "deep"] | None = None
    channels: list[Literal["search", "event", "directory", "community", "grants"]] | None = Field(None, max_length=5)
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


class CapturedAuthor(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    headline: str | None = Field(None, max_length=240)
    employer: str | None = Field(None, max_length=120)
    profile: str | None = Field(None, max_length=1000)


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
    captured_author: CapturedAuthor | None = None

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


async def execute(run, adapter: SourceAdapter | None = None, options: ScanOptions | None = None, radar_budget=None):
    async def scan():
        preferences = store.preferences()
        mode = (options.mode if options else None) or preferences.mode
        search_limit, company_limit, document_limit = MODE_LIMITS[mode]
        channels = ["community"] if adapter else list(dict.fromkeys(
            options.channels if options and options.channels is not None else preferences.channels))[:preferences.max_sources]
        source_choices = store.source_choices()
        if not adapter and not (options and options.channels is not None) and source_choices.get("aipost-grants", False):
            channels = list(dict.fromkeys([*channels, "grants"]))
        channels = [channel for channel in channels if source_choices.get(CHANNEL_SOURCES[channel], True)]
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
                        feed_key = digest("aipost-funding-v3" if channel == "event" else "aipost-grants-v1", catalog_version)
                        feed_stamp, cached_feed = (None, None) if refresh else store.cache_snapshot(feed_key, preferences.cache_hours)
                        if cached_feed is None:
                            body = await retrieve(GRANTS_FEED if channel == "grants" else FEED, preferences.catalog_max_bytes, preferences.timeout_seconds)
                            feed_stamp = now().isoformat()
                            cache_state = "live"
                            run["downloads"] += 1
                            run["retrieved_bytes"] += len(body)
                            candidates = FundingRSS.parse(body, catalog, 50, grants=channel == "grants")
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
                                         variants_cap=query_limit(search["original"], search_limit, preferences.search_budget),
                                         catalog=catalog or (), radar_budget=radar_budget,
                                         disabled_sources={source for source, enabled in source_choices.items() if not enabled})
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
                state = run["channels"][next((channel for channel, identifier in CHANNEL_SOURCES.items() if identifier == source), source)]
                state["accepted"] = state.get("accepted", 0) + 1
                state["duplicates"] = state.get("duplicates", 0) + int(duplicate)
                if source not in {"tavily", "gdelt-doc"}:
                    state["new_companies"] = state.get("new_companies", 0) + int(created)
                store.update_run(run)
        for source in ("tavily", "gdelt-doc"):
            if source in run["channels"]:
                run["channels"][source]["web_only_new_companies"] = len(web_created.get(source, set()) - local_companies)
        if adapter is None:
            await refresh_known_boards(run, source_choices)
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


async def refresh_known_boards(run, choices):
    boards = BoardStore(store)
    instant = now()
    count = 0
    for row in boards.rows():
        provider = row["provider"]
        if not choices.get(provider, False):
            continue
        if row["attempted"] and datetime.fromisoformat(row["attempted"]) > instant - timedelta(hours=CACHE_HOURS):
            continue
        if count >= 3:
            break
        if count:
            await asyncio.sleep(1)
        counts = await boards.refresh(row["company"], instant)
        if not counts:
            continue
        count += counts.get("requests", 0)
        state = run["channels"].setdefault(provider, {"status": "completed", "boards": 0, "requests": 0, "candidates": 0})
        if provider not in run["sources"]:
            run["sources"].append(provider)
        state["boards"] += 1
        for key in ("retrieved", "accepted", "duplicates", "rejected", "requests", "cache_hits"):
            state[key] = state.get(key, 0) + counts.get(key, 0)
        if error := counts.get("error"):
            state.update(status="partial", error=error)
            run["errors"].append(f"{provider} board refresh failed ({error})")
        store.record_source(provider, counts.get("error"))


class BoardRegistration(BaseModel):
    url: str = Field(max_length=400)


@router.put("/companies/{company_id}/relationships")
def add_company_relationship(company_id: str, relationship: CompanyRelationship):
    find(store.companies(company_id))
    store.add_relationship(company_id, relationship)
    return find(store.companies(company_id))


@router.put("/companies/{company_id}/job-board")
def register_job_board(company_id: str, payload: BoardRegistration):
    find(store.companies(company_id))
    try:
        board = board_reference(payload.url)
        BoardStore(store).register(company_id, board)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    return find(store.companies(company_id))


@router.put("/source-management/{source_id}")
def set_managed_source(source_id: str, payload: Toggle):
    if source_id not in {*CHANNEL_SOURCES.values(), "tavily", "gdelt-doc", *BOARD_PROVIDER_IDS}:
        raise HTTPException(404, "Unknown automated discovery source.")
    store.set_source_choice(source_id, payload.enabled)
    return source_management()


@router.get("/source-management")
def source_management():
    choices = store.source_choices()
    recent = store.runs(limit=30)
    status = {item["id"]: item for item in store.source_status()}
    boards = BoardStore(store).rows()
    contributions = RadarStore(store).source_counts()
    results = []
    for source in dict.fromkeys([*CHANNEL_SOURCES.values(), "tavily", "gdelt-doc", *BOARD_PROVIDER_IDS]):
        key = next((channel for channel, value in CHANNEL_SOURCES.items() if value == source), source)
        snapshots = [run["channels"][key] for run in recent if key in run.get("channels", {})]
        latest = snapshots[0] if snapshots else {}
        automated_board = source in BOARD_PROVIDER_IDS
        available = bool(configured_providers()[source]) if source in {"tavily", "gdelt-doc"} else True
        results.append(status.get(source, {"id": source, "name": source.title()}) | {
            "enabled": choices.get(source, not automated_board and source != "aipost-grants"), "available": available,
            "diagnostics": latest,
            "contributions": contributions.get(source, 0),
            "credits": latest.get("requests") if source == "tavily" else 0,
            "boards": sum(row["provider"] == source for row in boards) if automated_board else None,
            "policy_url": POLICIES.get(source),
        })
    return results


def start(check_community=True, search=None):
    source = next(item for item in store.source_status() if item["id"] == "show-hn")
    last = source.get("last_attempt")
    if check_community and last and now() - datetime.fromisoformat(last) < timedelta(minutes=2):
        raise HTTPException(429, "Show HN was scanned recently. Wait two minutes between scans.")
    try:
        return store.new_run(search)
    except sqlite3.IntegrityError:
        raise HTTPException(409, "A discovery scan is already running.") from None


def manual_search_allowance():
    prefs = store.preferences()
    choices = store.source_choices()
    if not (configured_providers().get("tavily") and choices.get("tavily", True)):
        return 0
    usage = store.provider_usage("tavily")
    return max(0, min(3, prefs.search_budget, prefs.web_daily_budget - usage["day"], prefs.web_monthly_budget - usage["month"]))


def radar_provider_status():
    service = ResearchService(store)
    provider_status = {}
    for provider, endpoint in endpoints().items():
        usage = service.usage(provider)
        provider_status[provider] = {"allowances": provider_ai_allowances(usage), "model": endpoint.model if endpoint.enabled else None,
                                     "remaining_requests": max(0, usage["budget"]["requests"] - usage["requests"]),
                                     "remaining_tokens": max(0, usage["budget"]["tokens"] - usage["reserved_or_reported"]),
                                     "cooldown_until": usage["cooldown_until"]}
    return provider_status



def radar_provider_consent(config, excerpt):
    fingerprint = context_fingerprint(excerpt)
    return {"gemini": bool(excerpt and config.approved_context == fingerprint),
            "groq": bool(excerpt and config.groq_approved_context == fingerprint)}


def radar_state():
    radar = RadarStore(store)
    config = radar.config()
    instant = now()
    day, _, _ = schedule(config, instant)
    shortlist = radar.read(day)
    companies = store.companies()
    products = [{key: company.get(key) for key in ("id", "name", "description", "source_url", "entity_type")}
                for company in companies if not company["dismissed"] and is_product_lead(company)]
    if shortlist:
        if shortlist["status"] == "running" and instant - datetime.fromisoformat(shortlist["started"]) > timedelta(minutes=6):
            shortlist["status"] = "interrupted"
        active = {company["id"]: company for company in companies if not company["dismissed"] and not company.get("radar_quarantine") and
                  company.get("entity_type", "company") == "company"}
        shortlist["recommendations"] = [row | {key: active[row["id"]][key] for key in ("watchlist", "category", "maturity")}
                                        for row in shortlist["recommendations"] if row["id"] in active]
    with store.connect() as db:
        archive = [dict(row) | {"recommendations": json.loads(row["recommendations"])} for row in db.execute(
            "SELECT generated,recommendations FROM daily_radar_archive WHERE day=? ORDER BY generated DESC LIMIT 5", (day,))]
    agent = AgentLedger(store)
    active = agent.latest(day) if radar_engine() == "langgraph" else None
    context = approved_context(store.profile())
    consent = radar_provider_consent(config, context)
    usage = agent.daily_usage(day)
    ai_allowances = radar_ai_allowances(usage, config, day)
    provider_status = radar_provider_status()
    return {"settings": config.model_dump(exclude={"approved_context", "groq_approved_context"}), "day": day, "shortlist": shortlist,
            "last_generated": radar.last_generated(), "next_run": next_schedule(config, instant, shortlist),
            "engine": radar_engine(), "agent": active, "usage": usage,
            "ai_allowances": ai_allowances, "manual_ai_estimate": ai_preflight(config, ai_allowances, provider_status, consent), "previous_shortlists": archive, "emerging_products": products[:10],
            "search_remaining": manual_search_allowance(),
            "search_usage": radar.search_usage(day),
            "automatic_search_remaining": radar.remaining(day, config.tavily_cap),
            "career_excerpt": context, "excerpt_hash": context_fingerprint(context),
            "consent_current": bool(context and config.approved_context == context_fingerprint(context)),
            "provider_status": provider_status,
            "provider_consent": consent}


async def refresh_radar_library(radar, config, day, profile, *, queries=None, started=None, cancelled=None, fresh=False, manual_start=None, manual_cap=3):
    """Run the shared discovery workflow before the local recommendation pass."""
    c = profile.career
    prefs = store.preferences()
    fields = [*(c.interests or prefs.interests)[:2], *profile.roles[:1], *profile.industries[:1],
              *(c.cities or c.countries or prefs.locations)[:1]]
    topic = (" ".join(fields) + " startups").strip() if fields else "early stage startups"
    run = start(check_community=False)
    if started:
        started(run["id"])
    if queries:
        topic = queries[0]
    history = radar.history(day, config.cooldown_days)
    library = store.companies()
    prior = select_shortlist(library, radar.tracker(), config, now(), profile, history)
    use_web = len(prior) < 10
    candidates = sorted((company for company in library if not company.get("website") and not company["dismissed"]
                         and company.get("technical_fit")), key=lambda company: -company["score"])
    # Address missing official identity first. Keep one broad query for sparse coverage.
    checks = [f'{company["name"][:100]} {company.get("location", "") or ""} official company website'
              for company in candidates[:2]]
    if fresh:
        run["radar_fresh_web"] = True
    if use_web or queries:
        run["radar_web_queries"] = queries or [*dict.fromkeys(checks), topic[:220]]
    cap = config.tavily_cap if manual_start is None else manual_cap
    await execute(run, options=ScanOptions(mode="balanced", query=topic[:220]),
                  radar_budget=(lambda: (use_web or bool(queries)) and not (cancelled and cancelled())
                                and radar.remaining(day, cap, manual_start) > 0,
                                lambda: radar.charge(day, cap, manual_start)))
    return run


async def generate_radar(radar, config, day, *, manual_cap=None):
    profile = store.profile()
    run = None
    status = "completed"
    try:
        flags = {"manual_start": radar.search_usage(day)["manual"], "manual_cap": manual_cap} if manual_cap is not None else {}
        run = await refresh_radar_library(radar, config, day, profile, **flags)
        status = "completed" if run["status"] == "completed" else "partial"
    except Exception:
        status = "partial"
    rows = select_shortlist(store.companies(), radar.tracker(), config, now(), profile,
                            radar.history(day, config.cooldown_days))
    radar.finish(day, now(), status, rows, run["id"] if run else None)


def radar_engine():
    return "legacy" if os.getenv("DAILY_RADAR_ENGINE") == "legacy" else "langgraph"


async def dispatch_radar(radar, config, day, mode=None, *, resume=False, action="generate", repeat=False, manual_cap=None, origin=None):
    async def legacy():
        if action == "generate":
            flags = {"manual_cap": manual_cap} if manual_cap is not None else {}
            await generate_radar(radar, config, day, **flags)
            return
        profile = store.profile()
        run = None
        companies = store.companies()
        status = "completed"
        if action == "discover":
            previous = [record["query"] for record in store.queries(12) if record["provider"] == "tavily"]
            queries = local_discovery_plan(profile, store.preferences(), day, previous)["planned_queries"]
            if queries:
                try:
                    run = await refresh_radar_library(radar, config, day, profile, queries=queries, fresh=True,
                                                      manual_start=radar.search_usage(day)["manual"], manual_cap=manual_cap)
                except HTTPException:
                    status = "partial"
            companies = [company for company in store.companies()
                         if run and company["id"] in store.new_company_ids(run["id"])]
        rows = select_shortlist(companies, radar.tracker(), config, now(), profile,
                                radar.history(day, config.cooldown_days), day=day,
                                all_time=radar.history(day), allow_repeat=repeat)
        radar.finish(day, now(), status, rows, run["id"] if run else None)

    if radar_engine() == "legacy":
        await legacy()
        return

    async def retrieve(date_key, queries, started, cancelled, *, fresh=False, manual_start=None, manual_cap=3):
        flags = {"fresh": fresh, "manual_start": manual_start, "manual_cap": manual_cap} if manual_start is not None else {}
        return await refresh_radar_library(radar, config, date_key, store.profile(),
                                           queries=queries, started=started, cancelled=cancelled, **flags)

    graph = RadarGraph(store, radar, retrieve)
    try:
        await graph.run(day, mode or config.mode, resume=resume, action=action, repeat=repeat, manual_cap=manual_cap, origin=origin)
    except (ImportError, OSError):
        if not resume:
            # Graph initialization failed before external work.
            ledger = AgentLedger(store)
            identifier = ledger.create(day, mode or config.mode, origin or "scheduled")
            await legacy()
            ledger.diagnostic(identifier, radar.read(day)["status"],
                              {"mode": "eco", "fallback": "Local graph initialization was unavailable"})


async def scheduled_radar():
    radar = RadarStore(store)
    config = radar.config()
    instant = now()
    day, due, target = schedule(config, instant)
    if radar_engine() == "langgraph":
        for candidate in (day, (datetime.fromisoformat(day).date() - timedelta(days=1)).isoformat()):
            active = AgentLedger(store).latest(candidate)
            if active and active["status"] == "running":
                await dispatch_radar(radar, config, candidate, active["mode"], resume=True)
                return
    if not config.enabled:
        return
    if not due:
        latest_due = target - timedelta(days=1)
        if not config.enabled_since or config.enabled_since > latest_due:
            return
        day = latest_due.date().isoformat()
    recent = store.runs(limit=1)
    if recent and recent[0]["status"] == "running":
        return
    if radar.claim(day, instant, "scheduled"):
        await dispatch_radar(radar, config, day)


@router.get("/daily-radar/summary")
def daily_radar_summary():
    radar = RadarStore(store)
    day, _, _ = schedule(radar.config(), now())
    shortlist = radar.read(day)
    if not shortlist:
        return {"count": 0, "running": False}
    eligible = {company["id"] for company in store.companies()
                if not company["dismissed"] and company.get("entity_type", "company") == "company"}
    return {"count": sum(row["id"] in eligible for row in shortlist["recommendations"]),
            "running": shortlist["status"] == "running"}


@router.get("/daily-radar")
def get_daily_radar():
    return radar_state()


@router.put("/daily-radar/settings")
def set_daily_radar_settings(payload: RadarSettings):
    RadarStore(store).config(payload, now())
    return radar_state()


@router.put("/daily-radar/tracker")
def sync_daily_radar_tracker(payload: list[TrackerSignal] = Body(max_length=5000)):
    RadarStore(store).tracker(payload)
    return {"ok": True}


class RadarConsent(BaseModel):
    provider: Literal["gemini", "groq"] = "gemini"
    excerpt_hash: str | None = Field(None, max_length=64)


@router.put("/daily-radar/consent")
def set_radar_consent(payload: RadarConsent):
    excerpt = approved_context(store.profile())
    if payload.excerpt_hash and (not excerpt or context_fingerprint(excerpt) != payload.excerpt_hash):
        raise HTTPException(409, "Career excerpt changed. Review it again before approving.")
    RadarStore(store).approve(payload.excerpt_hash, payload.provider)
    return radar_state()


@router.post("/daily-radar")
def start_daily_radar(background: BackgroundTasks, refresh: bool = False,
                      action: Literal["generate", "refresh", "discover"] | None = None, repeat: bool = False,
                      max_credits: int | None = Query(None, ge=0, le=3),
                      mode: Literal["eco", "smart", "deep"] | None = None, require_ai_consent: bool = False):
    radar = RadarStore(store)
    config = radar.config()
    instant = now()
    day, _, _ = schedule(config, instant)
    action = action or ("refresh" if refresh else "generate")
    if require_ai_consent and action != "refresh" and (mode or config.mode) != "eco":
        excerpt = approved_context(store.profile())
        consent = radar_provider_consent(config, excerpt)
        if not any(consent.values()):
            raise HTTPException(409, "Approve the current career excerpt for an AI provider, or continue in Eco.")
        budgets = radar_ai_allowances(AgentLedger(store).daily_usage(day), config, day)
        estimate = ai_preflight(config, budgets, radar_provider_status(), consent)
        if not estimate["max_attempts"]:
            raise HTTPException(409, " ".join([*estimate["warnings"], "You can continue in Eco."]))

    manual_cap = manual_search_allowance() if action in {"discover", "generate"} else None
    if manual_cap is not None and max_credits is not None:
        manual_cap = min(manual_cap, max_credits)
    if action == "discover" and not manual_cap:
        raise HTTPException(409, "Fresh discovery needs an enabled Tavily provider with search credits remaining. You can refresh from the saved library.")
    active = AgentLedger(store).latest(day) if radar_engine() == "langgraph" else None
    if (not active or active["status"] not in {"running", "paused"}) and radar.claim(day, instant, "refresh" if action != "generate" else "generate"):
        mode = mode or config.mode
        background.add_task(dispatch_radar, radar, config, day, mode, action=action, repeat=repeat, manual_cap=manual_cap, origin="manual")
    return radar_state()


@router.post("/daily-radar/cancel")
def cancel_daily_radar():
    radar = RadarStore(store)
    day, _, _ = schedule(radar.config(), now())
    agent = AgentLedger(store)
    active = agent.latest(day)
    if active and active["status"] == "running":
        agent.cancel(active["id"])
    return radar_state()


@router.post("/daily-radar/resume")
def resume_daily_radar(background: BackgroundTasks):
    radar = RadarStore(store)
    config = radar.config()
    day, _, _ = schedule(config, now())
    active = AgentLedger(store).latest(day)
    if radar_engine() == "langgraph" and active and active["status"] in {"paused", "running"}:
        if active["status"] == "paused":
            radar.resume(day, now())
        background.add_task(dispatch_radar, radar, config, day, active["mode"], resume=True)
    return radar_state()


async def scheduler():
    while True:
        try:
            await scheduled_radar()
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


@router.post("/companies/{company_id}/contribution")
def company_contribution(company_id: str):
    company = find(store.companies(company_id))
    evidence = evidence_snapshot(company)
    profile = store.profile()
    key = digest("contribution-v1", company_id, json.dumps(evidence, sort_keys=True),
                 str(company["confirmed_internship"]), profile.model_dump_json())
    report = store.discovery_cache(key, 48)
    if report is not None:
        return report | {"cached": True}
    report = contribution_report(company, profile, evidence, evidence_based_suggestions(evidence, []))
    store.discovery_cache(key, 48, report)
    return report | {"cached": False}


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
              stage: str = Query("", max_length=80), min_score: int = Query(0, ge=0, le=100), researched: bool = False, category: CompanyCategory | None = None):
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
    counts = {}
    for item in rows:
        counts[item["category"]] = counts.get(item["category"], 0) + 1
    if category:
        rows = [item for item in rows if item["category"] == category]
    return {"category_counts": counts, "total": len(rows), "items": [{key: value for key, value in item.items() if key != "evidence"}
                                          for item in rows[offset:offset + limit]], "offset": offset}


class CategoryOverride(BaseModel):
    category: CompanyCategory | None = None


@router.put("/companies/{company_id}/category")
def set_company_category(company_id: str, payload: CategoryOverride):
    if not store.set_company_category(company_id, payload.category):
        raise HTTPException(404, "Company not found")
    return find(store.companies(company_id))


@router.get("/company-categories")
def company_categories():
    return {company["id"]: company["category"] for company in store.companies()}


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
    if author := payload.captured_author:
        from app.services.professional_contacts import ContactStore, clean_person_name, person, profile_url, valid_name

        source = urlsplit(payload.source_url)
        name = clean_person_name(author.name)
        if valid_name(name) and (source.hostname or "").removeprefix("www.") == "linkedin.com" and source.path.startswith(("/feed/update/", "/posts/")):
            profile = profile_url(author.profile) if author.profile else None
            same_employer = bool(author.employer and normalize(author.employer) == normalize(payload.name))
            quote = f"{name} authored this captured post."
            if same_employer and author.headline:
                quote += f" Captured headline: {author.headline}."
            lead = person(name, author.headline or "" if same_employer else "", quote, payload.source_url,
                          profiles=(profile,) if profile else (), published=payload.published.isoformat() if payload.published else None)
            lead["origin"] = "Captured hiring-post author"
            lead["role_status"] = lead["evidence"][0]["status"] = "Unconfirmed"
            ContactStore(store).persist(company_id, [lead], [])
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
    return {"profile": profile, "excerpt_hash": digest(profile.research_excerpt),
            "research_sections": career_research_sections(profile)}


class CareerUpdate(BaseModel):
    profile: Profile
    revision: str = Field(max_length=64)


@settings_router.get("/career-profile")
def career_profile():
    profile, revision, existing = store.career_snapshot()
    return {"profile": profile, "revision": revision, "existing": existing}


@settings_router.put("/career-profile")
def save_career_profile(payload: CareerUpdate):
    try:
        profile, revision, existing = store.career_snapshot(payload.profile, payload.revision)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    return {"profile": profile, "revision": revision, "existing": existing}


@settings_router.put("/profile")
def update_profile(payload: Profile):
    profile = store.profile(payload)
    return {"profile": profile, "excerpt_hash": digest(profile.research_excerpt),
            "research_sections": career_research_sections(profile)}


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
