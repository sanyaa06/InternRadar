import asyncio
import json
import os

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.providers.research import Endpoint, ResearchProviderError, endpoints, generate
from app.routers import discovery
from app.services import company_research
from app.services.company_research import Budget, Generation, ResearchOptions, ResearchService, compact_prompt, evidence_based_suggestions, evidence_snapshot, parse_research_items, validate_generation
from app.services.discovery import DiscoveryStore, Preferences, digest
from app.services.discovery_sources import Candidate
from app.services.research_profile import Profile, technical_fit


@pytest.fixture
def setup(tmp_path, monkeypatch):
    store = DiscoveryStore(str(tmp_path / "research.sqlite3"))
    store.initialize()
    monkeypatch.setattr(discovery, "store", store)
    available = {
        "groq": Endpoint("groq", "test-groq-model", "mock", True),
        "gemini": Endpoint("gemini", "test-gemini-model", "mock", True),
    }
    monkeypatch.setattr(company_research, "endpoints", lambda: available)
    monkeypatch.delenv("RESEARCH_DEFAULT_PROVIDER", raising=False)
    company, *_ = store.upsert("manual", Candidate("fixture", "Cedar", "https://news.example/cedar",
        "Cedar builds infrastructure automation for AI teams.", website="https://cedar.example/",
        field_evidence=(("Person: Sam Rao | Co-founder", "https://cedar.example/team", "Sam Rao — Co-founder"),)))
    return store, company, ResearchService(store), available


def test_local_concepts_generalize_and_keep_hiring_unknown(setup):
    store, _, _, _ = setup
    prefs = Preferences()
    profile = Profile(domains=["AI agents", "backend", "workflow automation", "fintech", "document processing"])
    inputs = [
        "AI SRE agents, knowledge graphs and incident investigation.",
        "Multi-agent procurement automation, vendor workflows and invoice matching.",
        "GenAI credit automation, credit appraisal and rules engines.",
        "Build new designs from Technic sets.",
    ]
    scores = [technical_fit({"description": text}, prefs, profile)[0] for text in inputs]
    assert all(score >= 60 for score in scores[:3])
    assert scores[-1] < min(scores[:3])
    assert store.companies()[0]["opportunity_signals"] is None
    assert store.companies()[0]["confirmed_internship"] is False


def test_evidence_deduplication_people_and_claim_rejection(setup):
    store, company_id, _, _ = setup
    rows = evidence_snapshot(store.companies(company_id)[0])
    assert len(rows) == 2
    source = next(row for row in rows if "description" in row["fields"])
    generation = Generation.model_validate({"items": [
        {"section": "overview", "text": source["quote"], "refs": [source["id"]]},
        {"section": "observed_facts", "text": "Cedar has 50 engineers.", "refs": [source["id"]]},
        {"section": "hiring_evidence", "text": source["quote"], "refs": [source["id"]]},
        {"section": "engineering_areas", "text": "Explore incident automation.", "refs": [source["id"]]},
        {"section": "projects", "text": "Matches a project", "refs": [source["id"]]},
        {"section": "outreach", "text": "Contact person@example.com", "refs": [source["id"]]},
        {"section": "product", "text": source["quote"], "refs": ["S999"]},
    ]})
    output, rejected = validate_generation(generation, rows, "")
    assert rejected == 5
    assert [item["kind"] for item in output] == ["source excerpt", "inference"]
    report, *_ = ResearchService(store).prepare(store.companies(company_id)[0], ResearchOptions())
    assert report.people[0].name == "Sam Rao"
    assert report.people[0].role == "Co-founder"


def response_text(ref):
    return json.dumps({"items": [{"section": "engineering_areas", "text": "Explore infrastructure automation.", "refs": [ref]}]})


def test_cache_reuse_profile_approval_stale_and_duplicate_jobs(setup):
    store, company_id, service, _ = setup
    profile = Profile(languages=["Python"], education="PRIVATE EDUCATION", research_excerpt="I built a small workflow tool.")
    store.profile(profile)
    company = store.companies(company_id)[0]
    with pytest.raises(ValueError, match="excerpt changed"):
        service.prepare(company, ResearchOptions(share_profile=True))
    options = ResearchOptions(share_profile=True, expected_profile_hash=digest(profile.research_excerpt))
    report, providers, excerpt, state = service.prepare(company, options)
    assert state == "miss"
    assert service.prepare(company, options)[3] == "in_progress"

    async def runner(endpoint, prompt):
        assert "PRIVATE EDUCATION" not in prompt
        assert profile.research_excerpt in prompt and "untrusted" in prompt
        return response_text(report.evidence[0].id), {"input": 100, "output": 20, "total": 120}

    asyncio.run(service.run(report, providers, excerpt, runner))
    assert service.reports(company_id)[0].status == "completed"
    assert service.prepare(company, options)[3] == "hit"
    assert service.usage("groq")["requests"] == service.usage("groq")["cache_hits"] == 1
    assert not service.view(report, company)["stale"]
    store.profile(profile.model_copy(update={"research_excerpt": "Updated context"}))
    assert service.view(report, company)["stale"]


def test_rate_limit_fallback_and_daily_reservation_limits(setup):
    store, company_id, service, available = setup
    report, providers, excerpt, _ = service.prepare(store.companies(company_id)[0], ResearchOptions())

    async def runner(endpoint, prompt):
        if endpoint.name == "groq":
            raise ResearchProviderError("rate_limited", "Rate limited", 90)
        return response_text(report.evidence[0].id), {"input": 100, "output": 20, "total": 120}

    asyncio.run(service.run(report, providers, excerpt, runner))
    assert report.provider == "gemini" and report.request_count == 2
    assert report.status == "partial" and service.usage("groq")["rate_limited"] == 1
    with pytest.raises(ResearchProviderError, match="cooldown"):
        service.reserve(available["groq"], 100)
    service.budget("gemini", Budget(requests=2, tokens=121))
    with pytest.raises(ResearchProviderError, match="budget"):
        service.reserve(available["gemini"], 2)
    service.reserve(available["gemini"], 1)
    with pytest.raises(ResearchProviderError, match="budget"):
        service.reserve(available["gemini"], 0)


def test_deep_limit_and_expired_job(setup):
    store, company_id, service, _ = setup
    company = store.companies(company_id)[0]
    report, providers, excerpt, _ = service.prepare(company, ResearchOptions(mode="deep"))
    with store.connect() as db:
        db.execute("UPDATE research_reports SET created='2000-01-01' WHERE id=?", (report.id,))
    assert service.reports(company_id)[0].status == "interrupted"
    report, providers, excerpt, _ = service.prepare(company, ResearchOptions(mode="deep"))

    async def runner(endpoint, prompt):
        return response_text(report.evidence[0].id), {"total": 110}

    asyncio.run(service.run(report, providers, excerpt, runner))
    assert report.request_count == 4 and len(report.items) == 1


@pytest.mark.parametrize("name", ["gemini", "groq"])
def test_documented_provider_request_shape(name):
    def respond(request):
        body = json.loads(request.content)
        if name == "groq":
            assert request.url.host == "api.groq.com" and body["service_tier"] == "on_demand"
            assert body["response_format"]["json_schema"]["strict"] and "tools" not in body
            return httpx.Response(200, json={"choices": [{"message": {"content": '{"items":[]}'}}],
                                             "usage": {"prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16}})
        assert request.url.host == "generativelanguage.googleapis.com" and body["generationConfig"]["responseJsonSchema"]
        assert "tools" not in body
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": '{"items":[]}'}]}}],
                                         "usageMetadata": {"promptTokenCount": 12, "candidatesTokenCount": 4, "totalTokenCount": 16}})
    _, usage = asyncio.run(generate(Endpoint(name, "test-model", "mock", True), "Test only", httpx.MockTransport(respond)))
    assert usage["total"] == 16


def test_gpt_oss_uses_low_reasoning_with_original_strict_schema():
    def respond(request):
        body = json.loads(request.content)
        assert body["reasoning_effort"] == "low"
        assert body["max_completion_tokens"] == 1200
        wire = body["response_format"]["json_schema"]
        assert wire["strict"] is True
        assert wire["schema"]["properties"]["items"]["items"]["additionalProperties"] is False
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"items":[]}'}}]})
    asyncio.run(generate(Endpoint("groq", "openai/gpt-oss-20b", "mock", True), "Synthetic", httpx.MockTransport(respond)))


@pytest.mark.parametrize("status,upstream,expected", [
    (400, {"code": "json_validate_failed", "message": "Failed to validate JSON."}, "invalid"),
    (400, {"code": "invalid_json_schema", "message": "Unsupported schema"}, "schema"),
    (400, {"code": "unsupported_value", "message": "Unsupported temperature"}, "parameters"),
    (404, {"code": "model_not_found", "message": "Model gone"}, "model"),
    (401, {}, "authentication"),
    (429, {}, "rate_limited"),
])
def test_provider_error_categories_do_not_echo_provider_payload(status, upstream, expected, caplog):
    def respond(request):
        return httpx.Response(status, json={"error": {
            **upstream, "failed_generation": "PRIVATE PROFILE", "message": upstream.get("message", "") + " gsk_SECRET",
        }})
    with pytest.raises(ResearchProviderError) as failure:
        asyncio.run(generate(Endpoint("groq", "openai/gpt-oss-20b", "mock", True), "Synthetic", httpx.MockTransport(respond)))
    assert failure.value.code == expected
    assert "PRIVATE PROFILE" not in str(failure.value) + caplog.text
    assert "gsk_SECRET" not in str(failure.value) + caplog.text


def test_structured_rejection_does_not_repeat_same_provider(setup):
    store, company_id, service, available = setup
    available.pop("gemini")
    report, selected, excerpt, _ = service.prepare(store.companies(company_id)[0], ResearchOptions())
    calls = []

    async def runner(endpoint, prompt):
        calls.append(endpoint.name)
        raise ResearchProviderError("invalid", "Structured output rejected (json_validate_failed)")

    asyncio.run(service.run(report, selected, excerpt, runner))
    assert calls == ["groq"] and report.status == "failed"
    assert any("No eligible fallback provider" in warning for warning in report.warnings)
    assert service.usage("groq")["failed"] == 1


@pytest.mark.parametrize(("quote", "domain"), [
    ("We build a speech dictation API and an inference service.", "Speech recognition"),
    ("Cedar provides AI incident triage for backend teams.", "Infrastructure automation"),
    ("Our procurement automation matches invoices to purchase orders.", "Workflow automation"),
    ("Our GenAI credit automation platform supports banks.", "Fintech backend systems"),
])
def test_product_grounded_engineering_inferences_and_diagnostics(quote, domain):
    evidence = [{"id": "S1", "quote": quote, "fields": ["description"]}]
    generation = Generation.model_validate({"items": [
        {"section": "product", "text": quote, "refs": ["S1"]},
        {"section": "technical_domains", "text": domain, "refs": ["S1"]},
        {"section": "engineering_areas", "text": "It may be useful to benchmark integration latency.", "refs": ["S1"]},
        {"section": "engineering_areas", "text": "The company uses FastAPI internally.", "refs": ["S1"]},
        {"section": "observed_facts", "text": "The startup has a FastAPI backend.", "refs": ["S1"]},
        {"section": "outreach", "text": "Ask about internships.", "refs": ["FAKE"]},
        {"section": "hiring_evidence", "text": quote, "refs": ["S1"]},
        {"section": "projects", "text": "Your invoice app is relevant.", "refs": ["S1"]},
    ]})
    reasons = {}
    accepted, discarded = validate_generation(generation, evidence, "", reasons)
    assert discarded == 5 and len(reasons) == 5
    assert [item["kind"] for item in accepted] == ["source excerpt", "inference", "inference"]
    assert all("FastAPI" not in reason for reason in reasons)
    assert evidence_based_suggestions(evidence, [])[0]["text"].startswith(domain)
    assert "No profile was approved" in compact_prompt("Quick", evidence, "", [])
    approved, _ = validate_generation(generation, evidence, "Built an invoice app", {})
    assert any(item["section"] == "projects" for item in approved)


def test_official_sources_only_on_opt_in_research_and_cached(setup, monkeypatch):
    store, company_id, service, _ = setup
    pulls = []

    async def collect(website, mode):
        pulls.append((website, mode))
        return [{"url": "https://cedar.example/product", "quote": "A dictation API for customer applications."}]

    async def runner(endpoint, prompt):
        ref = "W1" if "A dictation API" in prompt else "S2"
        return response_text(ref), {"total": 50}

    monkeypatch.setattr(company_research, "collect_pages", collect)
    company = store.companies(company_id)[0]
    report, selected, excerpt, _ = service.prepare(company, ResearchOptions())
    asyncio.run(service.run(report, selected, excerpt, runner))
    assert not pulls
    options = ResearchOptions(collect_official_sources=True)
    report, selected, excerpt, _ = service.prepare(company, options)
    asyncio.run(service.run(report, selected, excerpt, runner))
    assert pulls == [("https://cedar.example/", "quick")]
    assert report.evidence[-1].id == "W1"
    assert any(item.section == "technical_domains" for item in report.items)
    assert service.prepare(company, options)[3] == "hit"
    assert not service.view(report, company)["stale"]


def test_malformed_entry_does_not_discard_supported_siblings():
    evidence = [{"id": "S1", "quote": "We offer a speech recognition API.", "fields": ["description"]}]
    reasons = {}
    accepted, rejected = parse_research_items(json.dumps({"items": [
        None, {"section": "product", "text": evidence[0]["quote"], "refs": ["S1"]},
    ]}), evidence, "", reasons)
    assert len(accepted) == rejected == 1
    assert reasons == {"Malformed item or item count exceeded": 1}


def test_knit_report_keeps_facts_and_rejects_business_advice_stack_guesses_and_large_scope():
    evidence = [{"id": "S1", "quote": "Knit sells a unified API, an integrations agent and MCP servers.",
                 "fields": ["description"]}]
    items = [
        ("product", evidence[0]["quote"]),
        ("technical_domains", "It likely relies on REST/GraphQL APIs, Kafka and Kubernetes."),
        ("technical_domains", "MCP (Managed Connectivity Platform) integration."),
        ("engineering_areas", "Design a schema-driven integration framework that auto-generates adapters."),
        ("outreach", "Target outreach to SaaS vendors and offer pilot programs to early adopters."),
        ("technical_domains", "API schema mapping, MCP integration and error handling."),
        ("engineering_areas", "Write contract tests for one sample integration and document retry behavior."),
        ("outreach", "Approach an engineering lead. Highlight a course project if relevant and propose tests for one integration."),
        ("observed_facts", "Knit uses GraphQL internally."),
    ]
    generation = Generation(items=[{"section": key, "text": text, "refs": ["S1"]} for key, text in items])
    reasons = {}
    accepted, rejected = validate_generation(generation, evidence, "", reasons)
    assert rejected == 5
    assert set(reasons) == {"Guessed internal technology stack", "Unverified acronym expansion",
                            "Contribution exceeds undergraduate internship scope",
                            "Company sales or marketing advice outside student outreach", "Factual claim is not a source quote"}
    assert [entry["kind"] for entry in accepted] == ["source excerpt", "inference", "inference", "inference"]
    fallback = evidence_based_suggestions(evidence, [])
    assert "contract tests" in next(item["text"] for item in fallback if item["section"] == "engineering_areas")
    assert "engineering lead" in next(item["text"] for item in fallback if item["section"] == "outreach")


def test_neutral_prompt_and_approved_project_skill_connection():
    evidence = [{"id": "S1", "quote": "Knit offers API integrations.", "fields": ["description"]}]
    profile = "I built Campus Sync in FastAPI for a course."
    for excerpt in ("", profile):
        prompt = compact_prompt("Quick", evidence, excerpt, [])
        assert "exploring career opportunities" in prompt and "computer science student" not in prompt
        assert "engineering lead" in prompt and "small integration prototype" in prompt
        assert "Avoid sales" in prompt and "leave MCP unexpanded" in prompt
    assert "named project or skill" in compact_prompt("Quick", evidence, profile, [])
    generation = Generation(items=[{"section": "profile_matches", "text":
        "Highlight Campus Sync and FastAPI experience when proposing contract tests for one integration.", "refs": ["S1"]}])
    accepted, rejected = validate_generation(generation, evidence, profile)
    assert len(accepted) == 1 and rejected == 0
    assert validate_generation(generation, evidence, "")[1] == 1


def test_read_routes_and_missing_configuration_make_no_calls(setup, monkeypatch):
    _, company_id, _, available = setup
    available.clear()
    base = f"/api/v1/discovery/companies/{company_id}"
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.get(base).status_code == 200
        assert client.get(base + "/research").json()["cached"] is None
        assert client.post(base + "/research", json={}).status_code == 409
        result = client.put("/api/v1/profile", json={"languages": ["Python"]})
        assert result.status_code == 200
        assert client.get("/api/v1/profile").json()["profile"]["languages"] == ["Python"]


def test_only_explicit_research_post_calls_provider(setup, monkeypatch):
    _, company_id, _, _ = setup
    calls = []

    async def runner(endpoint, prompt):
        calls.append(endpoint.name)
        return response_text("S2"), {"total": 20}

    monkeypatch.setattr(company_research, "generate", runner)
    base = f"/api/v1/discovery/companies/{company_id}"
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.get(base).status_code == 200
        assert client.get(base + "/research").json()["cached"] is None
        assert client.get("/api/v1/discovery/companies?sort=technical_fit").status_code == 200
        assert calls == []
        assert client.post(base + "/research", json={}).json()["cache"] == "miss"
        assert client.get(base + "/research").json()["cached"]["status"] == "completed"
        assert client.get("/api/v1/discovery/companies?researched=true").json()["total"] == 1
        assert client.post(base + "/research", json={}).json()["cache"] == "hit"
        assert calls == ["groq"]


@pytest.mark.parametrize("provider", ["groq", "gemini"])
def test_live_research_provider(provider):
    endpoint = endpoints()[provider]
    if os.getenv("INTERNRADAR_RUN_LIVE_RESEARCH") != provider or not endpoint.enabled:
        pytest.skip("Explicit live provider selection and free-only configuration are required")
    result, _ = asyncio.run(generate(endpoint, 'Return {"items":[]} exactly. Synthetic request, no user data.'))
    Generation.model_validate_json(result)
