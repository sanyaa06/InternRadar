"""Isolated FastAPI fixture process. The browser reaches it through a loopback-only proxy."""
import asyncio
import json
import os
import socket
import sys
from datetime import timedelta
from pathlib import Path

folder = Path(sys.argv[1]).resolve()
if not (folder / ".internradar-qa").is_file():
    raise SystemExit("A marked QA temporary directory is required")
for key, value in {
    "PYTHON_DOTENV_DISABLED": "1",
    "INTERNRADAR_DISCOVERY_DB": str(folder / "discovery.sqlite3"),
    "INTERNRADAR_CACHE_DB": str(folder / "cache.sqlite3"),
    "GEMINI_API_KEY": "synthetic",
    "GROQ_API_KEY": "synthetic",
    "RESEARCH_GEMINI_FREE_ONLY": "1",
    "RESEARCH_GROQ_FREE_ONLY": "1",
    "GROQ_MODEL": "openai/gpt-oss-20b",
}.items():
    os.environ[key] = value

import uvicorn
from fastapi import Request

from app.main import app
from app.providers.research import ResearchProviderError
from app.routers import contacts, discovery
from app.services import company_grounding, company_research, radar_agent
from app.services.daily_radar import RadarSettings, RadarStore
from app.services.discovery import Preferences, now
from app.services.discovery_sources import Candidate
from app.services.discovery_web import SearchHit
from app.services.research_profile import CareerDetails, Profile, Project

store = discovery.store
store.initialize()
if not store.profile().roles:
    store.profile(Profile(roles=["Backend engineer"], projects=[Project(name="Sample Ledger", technologies=["SQL"])],
                          career=CareerDetails(stage="Student", skills=["Python", "SQL"], cities=["Pune"],
                                               email="private-qa@example.invalid", onboarding_status="completed")))
    store.preferences(Preferences(web_daily_budget=12, web_monthly_budget=40))
    RadarStore(store).config(RadarSettings(mode="eco"))
    for name, host, stage, description in (
        ("Cedar Relay", "cedar-relay.example", "Seed", "Cedar Relay builds API testing software for developer teams."),
        ("Maple Ledger", "maple-ledger.example", "Series B", "Maple Ledger builds payment reconciliation software."),
        ("Harbor Trace", "harbor-trace.example", None, "Harbor Trace publishes distributed tracing software."),
    ):
        site = f"https://{host}/"
        store.upsert("manual", Candidate(host, name, site + "about", description, site, stage=stage))
    store.upsert("show-hn", Candidate("qa-product", "Trace sample", "https://trace-sample.example/", "I built a sample trace viewer."))

class FixtureSearch:
    id = "tavily"
    version = "qa-v1"
    spacing = 0

    async def search(self, query, limit, limits, **kwargs):
        record({"kind": "tavily", "query": query})
        return [SearchHit("Cedar Relay careers", "https://cedar-relay.example/careers",
                          "Cedar Relay is hiring engineers. Alex Sample is the Recruiter at Cedar Relay.",
                          now().isoformat())]

log_path = folder / "calls.jsonl"


def record(event):
    with log_path.open("a") as file:
        file.write(json.dumps(event) + "\n")


scenario = "success"

async def fake_generate(endpoint, prompt, *, schema=None, **flags):
    stage = (schema or {}).get("title", "Research")
    record({"kind": endpoint.name, "stage": stage,
                "private_field": "private-qa@example.invalid" in prompt,
                "profile_shared": "Backend engineer" in prompt})
    if endpoint.name == "gemini" and scenario in {"gemini503", "both_fail"}:
        raise ResearchProviderError("unavailable", "Synthetic HTTP 503", http_status=503)
    if endpoint.name == "groq" and scenario in {"groq_invalid", "both_fail"}:
        return "{ broken", {"total": 120}
    if stage == "Plan":
        return json.dumps({"themes": ["API testing"], "queries": ["API testing seed funding accelerator cohort"],
                           "geography": [], "categories": ["Startup"], "rationale": "Fixture", "sources": ["web"]}), {"total": 120}
    if stage == "Evaluations":
        rows = [{"company_id": str(index), "relevance": 2, "refs": ["E1"], "uncertainty": "low", "focus": ""}
                for index in range(1, 4)]
        if scenario == "groq_partial":
            rows.append({"company_id": "unknown", "relevance": 9, "refs": []})
        return json.dumps({"candidates": rows}), {"total": 120}
    return json.dumps({"items": [{"section": "product", "text": "Cedar Relay builds API testing software for developer teams.",
                                 "refs": ["S1"]}]}), {"total": 120}

async def fixture_pages(website, mode, *, contact_pages=False, **kwargs):
    if contact_pages:
        return [{"url": website + "team", "html": "<h2>Alex Sample</h2><p>Recruiter</p>"}]
    return [{"url": website, "quote": "Cedar Relay builds API testing software for developer teams."}]

company_grounding.configured_providers = lambda: {"tavily": FixtureSearch(), "gdelt-doc": None}
discovery.configured_providers = company_grounding.configured_providers
contacts.collect_pages = fixture_pages
company_grounding.collect_pages = fixture_pages
company_research.collect_pages = fixture_pages
company_research.generate = fake_generate
_original_graph = discovery.RadarGraph

class FixtureGraph(_original_graph):
    def __init__(self, store, radar, retrieve, **kwargs):
        async def fixture_retrieve(day, queries, started, cancelled, **flags):
            run = store.new_run()
            started(run["id"])
            await FixtureSearch().search((queries or ["fixture discovery"])[0], 1, None)
            if scenario == "restart":
                record({"kind": "checkpoint", "stage": "retrieval"})
                await asyncio.Event().wait()
            title = "Quartz Fixture"
            store.upsert("manual", Candidate(title, title, "https://quartz-fixture.example/about",
                "Quartz Fixture builds searchable API logs for engineers.", "https://quartz-fixture.example", stage="Seed"),
                run_id=run["id"])
            run.update(status="completed", discovered=1)
            store.update_run(run)
            return run
        super().__init__(store, radar, fixture_retrieve, runner=fake_generate)

discovery.RadarGraph = FixtureGraph

@app.get("/qa/state")
def inspect():
    return {"calls": [json.loads(row) for row in log_path.read_text().splitlines()] if log_path.exists() else [], "companies": [{"id": row["id"], "name": row["name"]} for row in store.companies()]}

@app.post("/qa/scenario")
async def set_scenario(request: Request):
    global scenario
    payload = await request.json()
    scenario = payload.get("scenario", "success")
    radar = RadarStore(store)
    config = radar.config()
    if scenario == "cooldown":
        usage = company_research.ResearchService(store)
        endpoint = discovery.endpoints()["gemini"]
        reservation = usage.reserve(endpoint, 1, "synthetic cooldown fixture")
        usage.record(reservation, "rate_limited", {"cooldown_until": (now() + timedelta(hours=1)).isoformat()})
    if "attempts" in payload:
        config.ai_requests = payload["attempts"]
        radar.config(config)
    return {"scenario": scenario}

# Prevent accidental provider, Gmail, website, or DNS-driven outbound connections.
def reject_outbound(event, arguments):
    if event in {"socket.connect", "socket.getaddrinfo", "socket.sendto"}:
        raise PermissionError("Outbound network is disabled in QA")
sys.addaudithook(reject_outbound)

listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen()
print(f"QA_PORT={listener.getsockname()[1]}", flush=True)
uvicorn.Server(uvicorn.Config(app, lifespan="off", log_level="warning")).run(sockets=[listener])
