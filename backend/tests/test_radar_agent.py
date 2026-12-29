import json

import pytest

from app.providers.research import Endpoint
from app.services.daily_radar import RadarSettings, RadarStore
from app.services.discovery import DiscoveryStore, now
from app.services.discovery_sources import Candidate
from app.services.radar_agent import AgentLedger, RadarGraph, approved_context, context_fingerprint, validate_plan, validate_scores
from app.services.research_profile import CareerDetails, Profile

PLAN = {
    "themes": ["Developer tools", "Workflow automation"], "queries": ["Developer tools seed funding Pune", "Workflow software accelerator cohort India"],
    "geography": ["India"], "categories": ["Startup"], "rationale": "Explore adjacent sectors", "sources": ["catalog", "web"],
}


def fake_endpoints():
    return {"gemini": Endpoint("gemini", "gemini-test", "fake", True),
            "groq": Endpoint("groq", "openai/gpt-oss-20b", "fake", True)}


@pytest.fixture
def workspace(tmp_path):
    store = DiscoveryStore(tmp_path / "library.sqlite3")
    store.initialize()
    radar = RadarStore(store)
    radar.config(RadarSettings(mode="smart"))
    profile = Profile(roles=["Backend engineer"], career=CareerDetails(full_name="Private Person", email="private@example.com",
                                                                      cities=["Pune"], skills=["SQL"], interests=["API"]))
    store.profile(profile)
    excerpt = approved_context(profile)
    radar.approve(context_fingerprint(excerpt))
    return store, radar, excerpt


def test_validate_plan_and_reject_source_operators_and_equivalent_queries():
    raw = PLAN | {"queries": ["Developer tools startups Pune", "linkedin hiring Pune", "site:bad.example Pune", "Workflow startups India"]}
    assert validate_plan(json.dumps(raw), ["developer tools startups pune"], 1)["queries"] == ["Workflow startups India"]
    assert validate_scores(json.dumps({"candidates": [
        {"company_id": "1", "relevance": 3, "refs": ["E1"], "uncertainty": "low"},
        {"company_id": "ghost", "relevance": 3, "refs": ["E1"], "uncertainty": "low"},
        {"company_id": "1", "relevance": 3, "refs": ["made up"], "uncertainty": "low"},
    ]}), {"1": {"E1"}}) == {"scores": {"1": 3}, "focuses": {}, "rejected": 2, "evaluation_count": 1,
                          "deterministic_count": 0, "validation_reasons": {"unsupported_candidate_id": 1, "duplicate_candidate_id": 1}}


def candidate(store, name="Synthetic Labs"):
    return store.upsert("manual", Candidate("synthetic", name, "https://example.com/about",
                                            f"{name} builds unified API integrations for developers.",
                                            "https://example.com", "Pune", "Seed"))[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["eco", "smart"])
async def test_graph_executes_on_shared_evidence_without_live_services(workspace, mode):
    store, radar, excerpt = workspace
    instant = now()
    day = instant.date().isoformat()
    radar.claim(day, instant, "generate")
    calls, scans = [], []
    radar.approve(context_fingerprint(excerpt), "groq")

    async def provider(_endpoint, prompt, **kwargs):
        assert excerpt.splitlines()[0] in prompt
        assert "Private Person" not in prompt and "private@example.com" not in prompt
        kind = kwargs["schema"]["title"]
        calls.append(kind)
        assert _endpoint.name == ("gemini" if kind == "Plan" else "groq")
        if kind == "Evaluations":
            assert kwargs["groq_json_mode"] is True
        if kind == "Plan":
            return json.dumps(PLAN), {"total": 180}
        return json.dumps({"candidates": [{"company_id": "1", "relevance": 3, "refs": ["E1"], "uncertainty": "low"}]}), {"total": 240}

    async def retrieve(_day, queries, started, cancelled):
        assert not cancelled()
        run = store.new_run()
        started(run["id"])
        candidate(store)
        scans.append(queries)
        run.update(status="completed", completed=now().isoformat(), discovered=int(len(scans) == 1))
        store.update_run(run)
        return run

    graph = RadarGraph(store, radar, retrieve, runner=provider,
                       providers=fake_endpoints)
    await graph.run(day, mode)
    item, = radar.read(day)["recommendations"]
    assert item["name"] == "Synthetic Labs"
    diagnostics = AgentLedger(store).latest(day)["diagnostics"]
    assert diagnostics["mode"] == mode
    assert diagnostics["verified"] == 1
    assert diagnostics["recommendations"] == 1
    assert radar.read(day)["tavily_credits"] == 0
    assert len(scans) == 2
    assert scans[0] != scans[1]
    assert calls == (["Plan", "Evaluations"] if mode == "smart" else [])
    assert AgentLedger(store).daily_usage(day)["reported_tokens"] == (420 if mode == "smart" else 0)


@pytest.mark.asyncio
async def test_restart_recovers_uncertain_retrieval_and_cancellation_preserves_budget(workspace):
    store, radar, _ = workspace
    day = now().date().isoformat()
    radar.claim(day, now(), "generate")
    calls = []

    async def interrupted(_day, _queries, started, _cancelled):
        run = store.new_run()
        started(run["id"])
        candidate(store)
        calls.append(run["id"])
        raise __import__("asyncio").CancelledError

    graph = RadarGraph(store, radar, interrupted, providers=lambda: {})
    with pytest.raises(__import__("asyncio").CancelledError):
        await graph.run(day, "eco")
    before = AgentLedger(store).latest(day)
    AgentLedger(store).cancel(before["id"])
    await graph.run(day, "eco", resume=True)
    assert AgentLedger(store).latest(day)["status"] == "paused"
    assert len(radar.read(day)["recommendations"]) == 1
    restarted = RadarGraph(store, radar, interrupted, providers=lambda: {})
    await restarted.run(day, "eco", resume=True)
    after = AgentLedger(store).latest(day)
    assert after["id"] == before["id"]
    assert after["status"] == "partial"
    assert after["diagnostics"]["recovered"]
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_missing_consent_or_exhausted_request_budget_cannot_trigger_ai(workspace):
    store, radar, _ = workspace
    day = now().date().isoformat()
    radar.claim(day, now(), "generate")
    radar.approve(None)

    async def retrieve(_day, _queries, started, _cancelled):
        run = store.new_run()
        started(run["id"])
        candidate(store)
        run.update(status="completed")
        store.update_run(run)
        return run

    async def prohibited(*_args, **_kwargs):
        pytest.fail("Unapproved provider call")

    graph = RadarGraph(store, radar, retrieve, runner=prohibited,
                       providers=lambda: {"gemini": Endpoint("gemini", "synthetic-model", "fake", True)})
    await graph.run(day, "smart")
    agent = AgentLedger(store)
    assert agent.latest(day)["diagnostics"]["mode"] == "eco"
    assert agent.daily_usage(day)["ai_requests"] == 0
    radar.approve(context_fingerprint(approved_context(store.profile())))
    radar.config(RadarSettings(mode="smart", ai_tokens=0))
    assert radar.claim(day, now(), "refresh")
    await graph.run(day, "smart")
    assert "budget" in agent.latest(day)["diagnostics"]["fallback"]
    assert agent.daily_usage(day)["ai_requests"] == 0


@pytest.mark.asyncio
async def test_official_review_uses_named_source_evidence_only(workspace, monkeypatch):
    from app.services import radar_agent

    store, radar, _ = workspace
    day = now().date().isoformat()
    radar.claim(day, now(), "generate")

    async def pages(url, mode):
        assert (url, mode) == ("https://demo.example.com", "quick")
        return [{"url": url + "/about", "quote": "Demo Labs is an Indian startup building API tools for developers."}]

    monkeypatch.setattr(radar_agent, "collect_pages", pages)
    graph = RadarGraph(store, radar, None)
    run_id = graph.ledger.create(day, "deep")
    queue = {"demo labs": {"name": "Demo Labs", "website": "https://demo.example.com/"},
             "platform": {"name": "Platform", "website": "https://www.linkedin.com/company/platform/"}}
    state = {"run_id": run_id, "day": day, "mode": "deep", "retrievals": []}
    assert await graph.check_official_leads(state, queue, []) == 1
    row, = store.companies()
    assert row["category"] == "Startup"
    assert row.get("location") is None
    assert row["website"] == "https://demo.example.com"
    assert "platform" in queue


def test_daily_radar_api_defaults_to_eco_and_rejects_stale_approval(workspace, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.routers import discovery

    store, radar, _ = workspace
    monkeypatch.setattr(discovery, "store", store)
    monkeypatch.setenv("DAILY_RADAR_ENGINE", "langgraph")
    monkeypatch.setattr(discovery, "configured_providers", lambda: {"tavily": None})
    radar.config(RadarSettings())
    app = FastAPI()
    app.include_router(discovery.router)
    client = TestClient(app, base_url="http://localhost")
    calls = []

    async def retrieve(_radar, _settings, day, _profile, *, queries, started, cancelled, **budget):
        assert not cancelled()
        assert queries and len(queries) == 1
        run = store.new_run()
        started(run["id"])
        candidate(store)
        calls.append(day)
        run.update(status="completed")
        store.update_run(run)
        return run

    monkeypatch.setattr(discovery, "refresh_radar_library", retrieve)
    base = "/api/v1/discovery/daily-radar"
    preview = client.get(base).json()
    assert preview["settings"]["mode"] == "eco"
    assert calls == []
    assert client.put(f"{base}/consent", json={"excerpt_hash": "stale"}).status_code == 409
    assert client.post(base).status_code == 200
    assert client.post(base).status_code == 200
    state = client.get(base).json()
    assert len(calls) == 1
    assert state["agent"]["status"] == "completed"
    assert state["usage"]["ai_requests"] == 0
    assert state["shortlist"]["recommendations"][0]["name"] == "Synthetic Labs"


@pytest.mark.asyncio
async def test_refresh_excludes_same_day_results_and_archives_previous_shortlist(workspace):
    store, radar, _ = workspace
    stamp = now()
    day = stamp.date().isoformat()
    radar.claim(day, stamp, "generate")
    first = candidate(store)
    radar.finish(day, now(), "completed", [{"id": first, "name": "Synthetic Labs"}])
    assert radar.claim(day, now(), "refresh")

    async def external(*args, **kwargs):
        pytest.fail("Library refresh reached external retrieval")

    graph = RadarGraph(store, radar, external, runner=external, providers=lambda: {})
    await graph.run(day, "eco", action="refresh")
    assert radar.read(day)["recommendations"][0]["id"] == first
    assert AgentLedger(store).latest(day)["diagnostics"]["shortlist_preserved"]
    assert first in radar.history(day, 21)
    assert AgentLedger(store).latest(day)["diagnostics"]["previous_recommendations_excluded"] == 1


def test_local_plan_rotates_personalized_queries_without_repeating(workspace):
    from app.services.radar_agent import local_discovery_plan

    store, _, _ = workspace
    prior = local_discovery_plan(store.profile(), store.preferences(), "2026-12-28", [])
    later = local_discovery_plan(store.profile(), store.preferences(), "2026-12-29", prior["planned_queries"])
    assert later["planned_queries"]
    assert not set(prior["planned_queries"]) & set(later["planned_queries"])
    assert any("Pune" in query for query in prior["planned_queries"])
    assert any("Pune" not in query for query in prior["planned_queries"])


def test_discover_reports_exhausted_search_budget(workspace, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.routers import discovery

    store, radar, _ = workspace
    radar.config(RadarSettings(tavily_cap=0))
    from app.services.discovery import Preferences
    store.preferences(Preferences(web_daily_budget=0))
    monkeypatch.setattr(discovery, "store", store)
    monkeypatch.setattr(discovery, "configured_providers", lambda: {"tavily": object()})
    app = FastAPI()
    app.include_router(discovery.router)
    result = TestClient(app, base_url="http://localhost").post("/api/v1/discovery/daily-radar?action=discover")
    assert result.status_code == 409
    assert "search credits" in result.json()["detail"]
    assert not radar.read(now().date().isoformat())


def test_article_headings_require_positive_company_evidence():
    from app.services.discovery_documents import extract_document
    from app.services.discovery_intent import parse_intent
    from app.services.discovery_web import SearchHit

    hit = SearchHit(title="Top startups in enterprise software", url="https://publisher.example.com/startups",
        excerpt="""## Frequently Asked Questions
What is an early-stage startup? Early stage startups can raise pre-seed funding.
## About Us
We write about seed funding.
## Conclusion
Enterprise software startups are growing.
## Key Takeaways
Investors look for strong founders.
## Top Startups
Startups can be bootstrapped.
## Recent Funding
Funding rounds can include seed and pre-seed stages.
## Cedar Labs
Cedar Labs builds workflow automation software for enterprise customers based in Bengaluru.""",
        retrieved="2026-12-28T08:00:00+00:00", published=None)
    _, candidates, review, _ = extract_document(hit, parse_intent("enterprise software startups"), {})
    assert [row.name for row in candidates] == ["Cedar Labs"]
    assert not review


def test_manual_search_uses_global_headroom_after_automatic_allowance(workspace, monkeypatch):
    from app.routers import discovery
    from app.services.discovery import Preferences

    store, radar, _ = workspace
    monkeypatch.setattr(discovery, "store", store)
    monkeypatch.setattr(discovery, "configured_providers", lambda: {"tavily": object()})
    store.preferences(Preferences(web_daily_budget=5, web_monthly_budget=5))
    stamp = now()
    day = stamp.date().isoformat()
    radar.claim(day, stamp, "generate")
    for _ in range(3):
        assert store.reserve_provider_request("tavily", 5, 5, 0) is None
        assert radar.charge(day, 3)
    assert not radar.charge(day, 3)
    assert discovery.manual_search_allowance() == 2
    baseline = radar.search_usage(day)["manual"]
    assert radar.remaining(day, 2, baseline) == 2
    for _ in range(2):
        assert store.reserve_provider_request("tavily", 5, 5, 0) is None
        assert radar.charge(day, 2, baseline)
    assert not radar.charge(day, 2, baseline)
    assert not radar.charge(day, 3)
    assert discovery.manual_search_allowance() == 0
    assert radar.search_usage(day) == {"automatic": 3, "manual": 2}
    assert radar.read(day)["tavily_credits"] == 5


def test_exploration_accepts_unknown_hiring_work_mode_and_location_mismatch(workspace):
    from app.services.daily_radar import select_shortlist

    store, _, _ = workspace
    base = store.companies(candidate(store))[0]
    profile = store.profile()
    overseas = base | {"location": "Oslo", "remote": None, "technical_fit": 25, "confirmed_internship": False}
    unknown = base | {"id": "unknown", "name": "Other Instruments", "domain": "instruments.example.com",
                      "location": None, "remote": None, "category": "Unknown", "technical_fit": None,
                      "confirmed_internship": False}
    rows = select_shortlist([overseas, unknown], [], RadarSettings(), now(), profile)
    assert {row["recommendation_type"] for row in rows} == {"adjacent", "exploratory"}
    assert all(row["remote"] is None and not row["confirmed_internship"] for row in rows)
    assert not select_shortlist([overseas, unknown], [], RadarSettings(required_location=True), now(), profile)
    assert [row["id"] for row in select_shortlist([unknown, overseas], [], RadarSettings(strict_startup_categories=True),
                                                   now(), profile)] == [overseas["id"]]
    profile.career.work_modes = ["Remote"]
    assert not select_shortlist([overseas, unknown], [], RadarSettings(required_work_mode=True), now(), profile)


@pytest.mark.asyncio
async def test_gemini_generation_uses_structured_output_without_grounding_tools():
    import httpx
    from app.providers.research import generate

    def handle(request):
        body = json.loads(request.content)
        assert request.url.host == "generativelanguage.googleapis.com"
        assert "tools" not in body
        assert body["generationConfig"]["responseMimeType"] == "application/json"
        return httpx.Response(200, json={
            "candidates": [{"content": {"parts": [{"text": json.dumps(PLAN)}]}}],
            "usageMetadata": {"promptTokenCount": 30, "candidatesTokenCount": 20, "totalTokenCount": 50},
        })

    raw, tokens = await generate(Endpoint("gemini", "gemini-2.5-flash", "fake", True), "Synthetic task",
                                 transport=httpx.MockTransport(handle))
    assert json.loads(raw) == PLAN
    assert tokens == {"input": 30, "output": 20, "total": 50}


@pytest.mark.asyncio
async def test_partial_ai_reports_successful_plan_and_truncated_evaluation(workspace):
    from app.providers.research import ResearchProviderError

    store, radar, _ = workspace
    radar.approve(context_fingerprint(approved_context(store.profile())), "groq")
    day = now().date().isoformat()
    radar.claim(day, now(), "generate")

    async def run(_day, _queries, started, _cancelled):
        scan = store.new_run()
        started(scan["id"])
        candidate(store)
        scan.update(status="completed")
        store.update_run(scan)
        return scan

    async def gemini(_endpoint, _prompt, *, schema, **_):
        if schema["title"] == "Plan":
            return json.dumps(PLAN), {"total": 120}
        raise ResearchProviderError("truncated", "Gemini reached its output token limit.",
                                    http_status=200, tokens={"total": 650, "output": 500})

    graph = RadarGraph(store, radar, run, runner=gemini,
                       providers=fake_endpoints)
    await graph.run(day, "smart")
    ledger = AgentLedger(store)
    diagnostics = ledger.latest(day)["diagnostics"]
    assert diagnostics["execution"] == "AI-assisted planning"
    assert "output token limit" in diagnostics["fallback"]
    assert diagnostics["provider_attempts"][-1]["http_status"] == 200
    assert ledger.daily_usage(day)["reported_tokens"] == 770
    assert len(radar.read(day)["recommendations"]) == 1


def test_directory_glued_fields_and_show_hn_leads_are_separated(workspace):
    from app.services.discovery_documents import extract_document
    from app.services.discovery_intent import parse_intent
    from app.services.discovery_web import SearchHit

    store, _, _ = workspace
    hit = SearchHit("Startup directory", "https://directory.example.com/startups",
                    "| Company | Location | Stage | Score |\n"
                    "| --- | --- | --- | --- |\n| Terra WorksManufacturing | Pune | Series B | 40 |",
                    now().isoformat())
    _, rows, _, _ = extract_document(hit, parse_intent("startups in pune"), {})
    assert [(row.name, row.industry) for row in rows] == [("Terra Works", "Manufacturing")]
    source = Candidate("launch", "Orbit Draft", "https://news.ycombinator.com/item?id=123",
                       "Show HN: Orbit Draft builds a technical document editor.", "https://draft.example.com", product_launch=True)
    identifier, *_ = store.upsert("show-hn", source)
    assert store.companies(identifier)[0]["entity_type"] == "emerging product"
    store.upsert("manual", Candidate("org", "Orbit Draft", "https://draft.example.com/about",
                                    "Orbit Draft is a company that builds a document platform.", "https://draft.example.com"))
    assert store.companies(identifier)[0]["entity_type"] == "company"


def test_maturity_mix_is_flexible_and_exploration_is_independent(workspace):
    from collections import Counter
    from app.services.daily_radar import select_shortlist

    store, radar, _ = workspace
    base = store.companies(candidate(store))[0]
    rows = []
    for index, maturity in enumerate(["early"] * 4 + ["growing"] * 4 + ["mature", "unknown"]):
        rows.append(base | {"id": str(index), "name": f"Verified Labs {index}", "domain": f"lab-{index}.example.com",
                            "maturity": maturity, "technical_fit": 0 if maturity == "early" else 40})
    selected = select_shortlist(rows, [], radar.config(), now(), store.profile())
    assert Counter(company["maturity"] for company in selected) == {"early": 4, "growing": 4, "mature": 1, "unknown": 1}
    assert any(row["maturity"] == "early" and row["recommendation_type"] == "exploratory" for row in selected)
    assert len(select_shortlist(rows[:4], [], radar.config(), now(), store.profile())) == 4


@pytest.mark.asyncio
@pytest.mark.parametrize(("gemini_ok", "groq_ok", "outcome"), [
    (True, True, "Full dual-provider AI discovery"),
    (True, False, "AI-assisted planning"),
    (False, True, "AI-assisted evaluation"),
    (False, False, "Eco"),
])
async def test_dual_provider_outcomes_are_independent(workspace, gemini_ok, groq_ok, outcome):
    from app.providers.research import ResearchProviderError

    store, radar, excerpt = workspace
    radar.approve(context_fingerprint(excerpt), "groq")
    day = now().date().isoformat()
    radar.claim(day, now(), "generate")
    calls = []

    async def request(endpoint, prompt, *, schema, **kwargs):
        calls.append(endpoint.name)
        assert excerpt.splitlines()[0] in prompt
        if endpoint.name == "gemini":
            if not gemini_ok:
                raise ResearchProviderError("unavailable", "Provider returned HTTP 503.", http_status=503)
            return json.dumps(PLAN), {"total": 100}
        if not groq_ok:
            return "incomplete json", {"total": 45}
        return json.dumps({"candidates": [{"company_id": "1", "relevance": 3, "refs": ["E1"]}]}), {"total": 120}

    async def retrieve(_day, _queries, started, _cancelled):
        run = store.new_run()
        started(run["id"])
        candidate(store)
        run.update(status="completed")
        store.update_run(run)
        return run

    graph = RadarGraph(store, radar, retrieve, runner=request, providers=fake_endpoints)
    await graph.run(day, "smart")
    assert calls == ["gemini", "groq"]
    ledger = AgentLedger(store)
    diagnostics = ledger.latest(day)["diagnostics"]
    assert diagnostics["execution"] == outcome
    assert diagnostics["valid_evaluations"] == int(groq_ok)
    assert diagnostics["deterministic_evaluations"] == int(not groq_ok)
    assert ledger.daily_usage(day)["ai_requests"] == 2
    if not gemini_ok:
        assert diagnostics["provider_attempts"][0]["http_status"] == 503
    if not groq_ok:
        assert diagnostics["provider_attempts"][1]["error"] == "malformed_json"
    assert len(radar.read(day)["recommendations"]) == 1


def test_evaluation_accepts_independent_rows_and_rejects_bad_shapes():
    from app.services.radar_agent import StructuredOutputError

    good = {"company_id": "a", "relevance": 2, "refs": ["E1"]}
    rows = [good, good, good | {"company_id": "b", "relevance": "2"},
            good | {"company_id": "ghost"}, good | {"company_id": "b", "uncertainty": "certain"},
            {"company_id": "b"}, good | {"company_id": "b", "refs": ["invalid"]}]
    result = validate_scores("```json\n" + json.dumps({"candidates": rows}) + "\n```", {"a": {"E1"}, "b": {"E1"}})
    assert result["scores"] == {"a": 2}
    assert result["rejected"] == 6
    assert result["deterministic_count"] == 1
    assert set(result["validation_reasons"]) == {"duplicate_candidate_id", "int_type", "unsupported_candidate_id",
                                                "literal_error", "missing", "unsupported_evidence_reference"}
    with pytest.raises(StructuredOutputError, match="no structured"):
        validate_scores("   ", {})
    with pytest.raises(StructuredOutputError, match="malformed JSON"):
        validate_scores('{"candidates": [', {})
    with pytest.raises(StructuredOutputError, match="bounded candidates"):
        validate_scores("[]", {})


def test_provider_consent_is_independent(workspace):
    store, radar, excerpt = workspace
    graph = RadarGraph(store, radar, None)
    fingerprint = context_fingerprint(excerpt)
    state = {"consent_ref": fingerprint, "provider_roles": {"plan": "gemini", "evaluate": "groq"}}
    assert graph.profile_context(state, "plan") == excerpt
    assert graph.profile_context(state, "evaluate") == ""
    radar.approve(fingerprint, "groq")
    radar.approve(None, "gemini")
    assert graph.profile_context(state, "plan") == ""
    assert graph.profile_context(state, "evaluate") == excerpt
    profile = store.profile()
    profile.roles = ["New role"]
    store.profile(profile)
    assert graph.profile_context(state, "evaluate") == ""


def test_ledger_rejects_second_attempt_for_the_same_provider(workspace):
    store, _, _ = workspace
    ledger = AgentLedger(store)
    day = now().date().isoformat()
    identifier = ledger.create(day, "smart")
    assert ledger.reserve(identifier, day, "plan", 30, provider="gemini", request_cap=2, token_cap=120)
    assert not ledger.reserve(identifier, day, "duplicate", 30, provider="gemini", request_cap=2, token_cap=120)
    assert ledger.reserve(identifier, day, "evaluate", 30, provider="groq", request_cap=2, token_cap=120)
    assert ledger.daily_usage(day)["origins"] == {"scheduled": 2}
    assert ledger.daily_usage(day)["uncertain_tokens"] == 60


@pytest.mark.asyncio
async def test_groq_transport_separates_reasoning_and_reports_truncation():
    import httpx
    from app.providers.research import ResearchProviderError, generate

    endpoint = Endpoint("groq", "openai/gpt-oss-20b", "fake", True)
    bodies = []

    def transport(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={
            "choices": [{"finish_reason": "length" if len(bodies) == 2 else "stop",
                         "message": {"reasoning": "ignored", "content": '{"candidates":[]}'}}],
            "usage": {"completion_tokens": 45, "total_tokens": 95},
        })

    client = httpx.MockTransport(transport)
    raw, usage = await generate(endpoint, "Synthetic structured request", transport=client)
    assert raw == '{"candidates":[]}' and usage.finish_reason == "stop"
    assert bodies[0]["response_format"]["type"] == "json_schema"
    assert bodies[0]["include_reasoning"] is False
    with pytest.raises(ResearchProviderError) as failure:
        await generate(endpoint, "Synthetic structured request", transport=client, groq_json_mode=True)
    assert failure.value.code == "truncated"
    assert failure.value.finish_reason == "length"
    assert failure.value.tokens["total"] == 95
    assert bodies[1]["response_format"] == {"type": "json_object"}


@pytest.mark.asyncio
async def test_dual_provider_recovery_does_not_repeat_planner(workspace):
    import asyncio

    store, radar, excerpt = workspace
    radar.approve(context_fingerprint(excerpt), "groq")
    day = now().date().isoformat()
    radar.claim(day, now(), "generate")
    calls = []

    async def provider(endpoint, _prompt, **_):
        calls.append(endpoint.name)
        return ((json.dumps(PLAN), {}) if endpoint.name == "gemini" else
                (json.dumps({"candidates": [{"company_id": "1", "relevance": 3, "refs": ["E1"]},
                                           {"company_id": "ghost", "relevance": 2, "refs": ["E1"]}]}), {}))

    async def retrieve(_day, _queries, started, _cancelled):
        run = store.new_run()
        started(run["id"])
        candidate(store)
        store.update_run(run | {"status": "completed"})
        raise asyncio.CancelledError

    graph = RadarGraph(store, radar, retrieve, runner=provider, providers=fake_endpoints)
    with pytest.raises(asyncio.CancelledError):
        await graph.run(day, "smart", origin="manual")
    await graph.run(day, "smart", resume=True)
    assert calls == ["gemini", "groq"]
    status = AgentLedger(store).latest(day)["diagnostics"]
    assert status["valid_evaluations"] == status["rejected_evaluations"] == 1
    assert status["evaluation_rejection_reasons"] == {"unsupported_candidate_id": 1}
    assert status["recovered"]
    assert AgentLedger(store).daily_usage(day)["origins"] == {"manual": 2}


def test_sourced_public_company_stays_out_of_emerging_products(workspace):
    from app.services.company_evidence import is_product_lead

    store, _, _ = workspace
    official = "https://packet-workshop.example.com"
    identifier, *_ = store.upsert("show-hn", Candidate(
        "launch", "Packet Workshop", official + "/investors",
        "Packet Workshop is publicly listed on the NYSE and builds deployment software.", official,
        stage="Seed",
    ))
    company = store.companies(identifier)[0]
    assert company["maturity"] == "mature"
    assert company["category"] == "Established enterprise"
    assert company["entity_type"] == "company"
    assert not is_product_lead(company)
    assert is_product_lead({"entity_type": "independent developer project", "maturity": "unknown"})
    assert not is_product_lead({"entity_type": "unverified startup lead", "maturity": "unknown"})


def test_radar_plan_rejects_generic_and_fame_based_queries():
    raw = PLAN | {"queries": ["AI startup companies", "Top AI startup funding", "API testing accelerator cohort India"]}
    assert validate_plan(json.dumps(raw), [], 3, require_angle=True)["queries"] == ["API testing accelerator cohort India"]


def test_customer_listing_does_not_establish_vendor_maturity(workspace):
    store, _, _ = workspace
    official = "https://packet-workshop.example.com"
    identifier, *_ = store.upsert("manual", Candidate(
        "vendor", "Packet Workshop", official,
        "Packet Workshop builds deployment software for publicly listed companies.", official,
    ))
    assert store.companies(identifier)[0]["maturity"] == "unknown"


@pytest.mark.asyncio
async def test_radar_reports_persistent_attempt_budget_without_spending(workspace):
    from app.services.radar_agent import Plan

    store, radar, excerpt = workspace
    day = now().date().isoformat()
    fingerprint = context_fingerprint(excerpt)
    radar.approve(fingerprint, "gemini")
    ledger = AgentLedger(store)
    for provider, tokens in (("groq", 1974), ("gemini", 2341)):
        previous = ledger.create(day, "smart")
        assert ledger.reserve(previous, day, "plan", tokens, request_cap=2, token_cap=5000, provider=provider)
        ledger.record(previous, "plan", "failed", {"provider": provider})

    async def prohibited(*args, **kwargs):
        pytest.fail("A blocked stage must not call the provider")

    graph = RadarGraph(store, radar, prohibited, runner=prohibited,
                       providers=lambda: {"gemini": Endpoint("gemini", "synthetic", "fake", True)})
    run_id = ledger.create(day, "smart")
    state = {"run_id": run_id, "day": day, "consent_ref": fingerprint}
    _, message = await graph.ai(state, "plan", "test", Plan, lambda _: {})
    assert "Daily Radar scheduled daily attempts budget" in message
    assert "0 remaining" in message and "2 of 2 already accounted" in message and "Resets at" in message
    assert ledger.operation(run_id, "plan")["status"] == "blocked"
    assert ledger.daily_usage(day)["ai_tokens"] == 4315


def test_ai_allowances_distinguish_provider_cooldown_requests_and_tokens():
    from app.services.radar_agent import allowance_block, provider_ai_allowances

    usage = {"requests": 4, "reserved_or_reported": 950, "budget": {"requests": 4, "tokens": 1000},
             "cooldown_until": "2026-12-29T01:00:00+00:00"}
    assert "cooldown active" in allowance_block(provider_ai_allowances(usage), 100, "Gemini shared daily")
    usage["cooldown_until"] = None
    assert "attempts budget" in allowance_block(provider_ai_allowances(usage), 100, "Gemini shared daily")
    usage["requests"] = 3
    assert "50 remaining, 100 required" in allowance_block(provider_ai_allowances(usage), 100, "Gemini shared daily")


def test_scheduled_and_manual_attempts_share_only_the_combined_ceiling(workspace):
    store, _, _ = workspace
    ledger = AgentLedger(store)
    day = now().date().isoformat()
    settings = RadarSettings()

    def attempt(origin, stage="plan"):
        run = ledger.create(day, "smart", origin)
        rejection = {}
        accepted = ledger.reserve(run, day, stage, 100, provider="gemini", settings=settings, rejection=rejection)
        return accepted, rejection.get("reason", "")

    assert all(attempt("scheduled")[0] for _ in range(2))
    assert "scheduled daily" in attempt("scheduled")[1]
    assert all(attempt("manual")[0] for _ in range(4))
    assert "combined daily" in attempt("manual")[1]
    assert ledger.daily_usage(day)["origins"] == {"scheduled": 2, "manual": 4}


def test_manual_limit_reserves_scheduled_capacity_and_enforces_per_run_limit(workspace):
    store, _, _ = workspace
    ledger = AgentLedger(store)
    day = now().date().isoformat()
    settings = RadarSettings()
    for _ in range(2):
        run = ledger.create(day, "smart", "manual")
        assert ledger.reserve(run, day, "plan", 100, provider="gemini", settings=settings)
        assert ledger.reserve(run, day, "evaluate", 100, provider="groq", settings=settings)
        rejection = {}
        assert not ledger.reserve(run, day, "extra", 100, provider="gemini", settings=settings, rejection=rejection)  # origin cap may also apply
    run = ledger.create(day, "smart", "manual")
    rejection = {}
    assert not ledger.reserve(run, day, "plan", 100, provider="gemini", settings=settings, rejection=rejection)
    assert "manual daily" in rejection["reason"]
    scheduled = ledger.create(day, "smart", "scheduled")
    assert ledger.reserve(scheduled, day, "plan", 100, provider="gemini", settings=settings)


def test_reconciles_confirmed_provider_total_across_validation_failure(workspace):
    store, _, _ = workspace
    ledger = AgentLedger(store)
    day = now().date().isoformat()
    settings = RadarSettings(ai_tokens=5000)
    for provider, reserved, data, reported in (
        ("groq", 1974, {"error": "invalid"}, 0),
        ("gemini", 2341, {"http_status": 200, "tokens": {"input": 258, "output": 225, "total": 483}}, 483),
    ):
        run = ledger.create(day, "smart", "scheduled")
        assert ledger.reserve(run, day, "plan", reserved, provider=provider, settings=settings)
        ledger.record(run, "plan", "failed", data | {"provider": provider}, reported)
    manual = ledger.create(day, "smart", "manual")
    assert AgentLedger(store).daily_usage(day) == {
        "ai_requests": 2, "ai_tokens": 2457, "reported_tokens": 483, "reserved_tokens": 4315,
        "released_tokens": 1858, "uncertain_tokens": 1974, "uncertain_attempts": 1,
        "origins": {"scheduled": 2}, "tokens_by_origin": {"scheduled": 2457},
    }
    assert ledger.reserve(manual, day, "plan", 2400, provider="gemini", settings=settings)
    # A pending outcome survives process restart and retains its full reservation.
    assert AgentLedger(store).daily_usage(day)["uncertain_tokens"] == 4374


@pytest.mark.asyncio
@pytest.mark.parametrize("requests,tokens", [(0, 64000), (8, 0)])
async def test_manual_capacity_cannot_override_shared_budget(workspace, requests, tokens):
    from app.services.company_research import Budget, ResearchService
    from app.services.radar_agent import Plan

    store, radar, excerpt = workspace
    fingerprint = context_fingerprint(excerpt)
    radar.approve(fingerprint, "gemini")
    ResearchService(store).budget("gemini", Budget(requests=requests, tokens=tokens))
    ledger = AgentLedger(store)
    day = now().date().isoformat()
    run = ledger.create(day, "smart", "manual")

    async def prohibited(*args, **kwargs):
        pytest.fail("Shared provider quota must block the request")

    graph = RadarGraph(store, radar, prohibited, runner=prohibited, providers=fake_endpoints)
    _, reason = await graph.ai({"run_id": run, "day": day, "consent_ref": fingerprint}, "plan", "test", Plan, lambda _: {})
    assert "Gemini shared daily" in reason
    assert ("attempts budget" if requests == 0 else "tokens budget") in reason
    assert ledger.daily_usage(day)["ai_requests"] == 0
    assert ResearchService(store).usage("gemini")["requests"] == 0


def test_legacy_default_ceiling_upgrades_while_custom_settings_and_attempts_persist(workspace):
    store, radar, _ = workspace
    day = now().date().isoformat()
    ledger = AgentLedger(store)
    with store.connect() as db:
        db.execute("UPDATE daily_radar_config SET data=?", (json.dumps({"ai_requests": 2, "ai_tokens": 5000}),))
    assert (radar.config().ai_requests, radar.config().ai_tokens) == (6, 15000)
    legacy = ledger.create(day, "smart", "unclassified")
    assert ledger.reserve(legacy, day, "plan", 100, provider="gemini", settings=radar.config())
    radar.config(RadarSettings(ai_requests=2, ai_tokens=5000))
    assert (radar.config().ai_requests, radar.config().ai_tokens) == (2, 5000)
    assert ledger.daily_usage(day)["origins"] == {"unclassified": 1}
    with store.connect() as db:
        db.execute("ALTER TABLE radar_agent_runs DROP COLUMN origin")
        db.execute("PRAGMA user_version=6")
    store.initialize()
    assert ledger.latest(day)["origin"] == "unclassified"
    assert ledger.daily_usage(day)["ai_requests"] == 1


@pytest.mark.parametrize("approved", ["gemini", "groq"])
def test_manual_ai_estimate_includes_single_approved_stage_not_the_daily_ceiling(approved):
    from app.services.radar_agent import ai_preflight, radar_ai_allowances

    config = RadarSettings()
    day = now().date().isoformat()
    radar_budget = radar_ai_allowances({"ai_requests": 0, "ai_tokens": 0}, config, day)
    shared = {"attempts": {"remaining": 8}, "tokens": {"remaining": 64000}}
    providers = {name: {"model": "fixture", "allowances": shared} for name in ("gemini", "groq")}
    estimate = ai_preflight(config, radar_budget, providers, {name: name == approved for name in providers})
    assert estimate["providers"] == [approved]
    assert estimate["max_attempts"] == 1
    assert estimate["max_tokens"] < radar_budget["tokens"]["remaining"]
    assert "Approve the career excerpt" in estimate["warnings"][0]


@pytest.mark.asyncio
async def test_provider_usage_survives_invalid_response_content():
    import httpx
    from app.providers.research import ResearchProviderError, generate
    from app.services.radar_agent import confirmed_total

    endpoint = Endpoint("groq", "openai/gpt-oss-20b", "fixture", True)
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json={
        "usage": {"prompt_tokens": 50, "completion_tokens": 25, "total_tokens": 75},
        "choices": ["malformed choice"],
    }))
    with pytest.raises(ResearchProviderError) as failure:
        await generate(endpoint, "fixture", transport=transport, groq_json_mode=True)
    assert failure.value.http_status == 200
    assert failure.value.tokens == {"input": 50, "output": 25, "total": 75}
    assert confirmed_total("failed", {"http_status": 200, "tokens": failure.value.tokens}) == 75
