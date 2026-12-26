import asyncio
import json
from datetime import timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routers import discovery
from app.services import discovery_search, discovery_web
from app.services.discovery import DiscoveryStore, Preferences, now
from app.services.discovery_catalog import CATALOG
from app.services.discovery_intent import constraints_match, expand_query, parse_intent, topic_match
from app.services.discovery_sources import Candidate, FetchLimits
from app.services.discovery_web import GdeltNews, ProviderError, SearchHit, Tavily, normalize_hit


EXAMPLES = [
    ("Arrowhead AI", "Builds voice AI agents and speech-to-text models for sales and support calls."),
    ("DPDzero", "Uses Voice AI and telephony automation to help banks with collections."),
    ("BiteSpeed", "AI agents that run campaigns across WhatsApp, voice, email and SMS."),
    ("Payment Fixture", "Financial infrastructure for payments and digital lending."),
    ("Credit Fixture", "Credit underwriting tools for digital lending teams."),
    ("Developer Fixture", "Developer tooling, an API gateway and an SDK for testing."),
    ("Procurement Fixture", "An AI agent for procurement and supplier negotiations."),
    ("Server Fixture", "Designs servers, AI accelerators, storage and workstations."),
]


@pytest.fixture
def store(tmp_path, monkeypatch):
    repository = DiscoveryStore(tmp_path / "discovery.sqlite3")
    repository.initialize()
    monkeypatch.setattr(discovery, "store", repository)
    monkeypatch.setattr(discovery_search, "configured_providers", lambda: {"tavily": None, "gdelt-doc": None})
    return repository


def seed_library(store):
    return {
        name: store.upsert("manual", Candidate(str(index), name, f"https://fixture{index}.example.com/about", excerpt,
                                               website=f"https://fixture{index}.example.com", location="Bengaluru"))[0]
        for index, (name, excerpt) in enumerate(EXAMPLES)
    }


def execute(store, query, **options):
    run = store.new_run()
    args = {"query": query, "channels": [], **options}
    asyncio.run(discovery.execute(run, options=discovery.ScanOptions(**args)))
    return run


def matches(store, run):
    found = store.search_results(run["search_id"])
    return {item["name"]: found[item["id"]] for item in store.companies() if item["id"] in found}


def test_query_results_are_isolated_and_persisted_for_each_domain(store):
    ids = seed_library(store)
    store.preferences(Preferences(interests=["procurement", "payments"], locations=["Delhi"]))
    store.mark(ids["Server Fixture"], "watchlist", True)
    voice = execute(store, "startups focusing on voice ai")
    fintech = execute(store, "fintech startups")
    developer = execute(store, "developer tools startups")
    assert set(matches(store, voice)) == {"Arrowhead AI", "DPDzero", "BiteSpeed"}
    assert matches(store, voice)["BiteSpeed"]["match_type"] == "related"
    assert matches(store, voice)["Arrowhead AI"]["search_rank"] > matches(store, voice)["BiteSpeed"]["search_rank"]
    assert set(matches(store, fintech)) == {"Payment Fixture", "Credit Fixture"}
    assert set(matches(store, developer)) == {"Developer Fixture"}
    assert voice["existing_matches"] == 3 and voice["discovered"] == voice["ai_requests"] == 0
    assert store.search_for_run(voice["id"])["normalized"] == "startups focusing on voice ai"
    assert store.companies(ids["Server Fixture"])[0]["watchlist"]
    assert len(store.companies()) == len(EXAMPLES)

    with TestClient(app, base_url="http://127.0.0.1") as client:
        endpoint = "/api/v1/discovery/companies"
        params = {"search_id": voice["search_id"], "limit": 1}
        page1 = client.get(endpoint, params=params).json()
        page2 = client.get(endpoint, params=params | {"offset": 1}).json()
        assert page1["total"] == page2["total"] == 3
        assert page1["items"][0]["id"] != page2["items"][0]["id"]
        assert page1["items"][0]["name"] != "BiteSpeed"
        assert client.get(endpoint, params={"new_run_id": voice["id"]}).json()["total"] == 0
        assert client.get(endpoint, params={"watchlist": "true"}).json()["items"][0]["name"] == "Server Fixture"
        assert client.get(endpoint, params={"search_id": "unknown"}).status_code == 404
        details = client.get(f"/api/v1/discovery/runs/{voice['id']}").json()
        assert details["search"]["intent"]["technical_domain"] == "voice ai"


def test_deterministic_expansion_exclusions_and_constraints():
    query = "Small Voice AI startups in Bangalore under 45 employees hiring interns in the past 2 months excluding payments"
    intent = parse_intent(query)
    assert intent["technical_domain"] == "voice ai" and "speech recognition" in intent["related_concepts"]
    assert intent["mandatory"]["location"]["name"] == "bengaluru"
    assert intent["mandatory"]["max_team_size"] == 44 and "max_team_size" not in intent["soft"]
    assert intent["mandatory"]["hiring"] == "internship" and intent["mandatory"]["recency_days"] == 60
    assert not topic_match(intent, "Voice AI for payments")
    assert not topic_match(intent, "Generic AI models and software for businesses")
    assert topic_match(intent, "Speech recognition in 12 languages").classification == "related"
    published = (now() - timedelta(days=2)).isoformat()
    company = {"location": "Bengaluru", "size": 44}
    assert constraints_match(intent, company, [published], ["Internship opening"])
    assert not constraints_match(intent, company | {"size": None}, [published], ["Internship opening"])
    assert not constraints_match(intent, company, [], ["Internship opening"])
    assert not constraints_match(intent, company, [published], [])
    variants = expand_query(query, intent, 3)
    assert variants[0] == query and len(variants) == len(set(variants)) == 3
    assert all("bengaluru" in variant and "hiring interns" in variant for variant in variants[1:])
    soft = parse_intent("small early-stage developer tools startups")
    assert soft["soft"] == {"max_team_size": 50, "early_stage": True}
    assert not soft["mandatory"]
    assert topic_match(parse_intent("warehouse robotics"), "Autonomous warehouse robotics and scheduling.")
    assert not topic_match(parse_intent("warehouse robotics"), "Robotics for surgery.")


def test_catalog_query_cache_refresh_and_new_records(store, monkeypatch):
    calls = []

    async def retrieve(path, *_):
        calls.append(path)
        return json.dumps({"companies": [
            {"name": name, "summary": text, "url": f"https://aipost.in/companies/sample-{index}/"}
            for index, (name, text) in enumerate(EXAMPLES)
        ]}).encode()

    monkeypatch.setattr(discovery, "retrieve", retrieve)
    first = execute(store, "voice ai", channels=["search", "directory"])
    repeated = execute(store, "Voice AI", channels=["search", "directory"])
    fintech = execute(store, "fintech", channels=["search", "directory"])
    refreshed = execute(store, "voice ai", channels=["search", "directory"], refresh=True)
    assert calls == [CATALOG, CATALOG]
    assert first["discovered"] == first["relevant"] == 3
    assert repeated["cache_hits"] == 2 and repeated["existing_matches"] == 3
    assert fintech["cache_hits"] == 1 and fintech["relevant"] == fintech["discovered"] == 2
    assert refreshed["cache_hits"] == 0 and refreshed["discovered"] == 0
    assert len(store.new_company_ids(first["id"])) == 3
    assert not store.new_company_ids(refreshed["id"])
    assert len(store.companies()) == 5
    assert all(len(item["sources"]) == 2 for item in store.companies())
    assert store.queries(run_id=repeated["id"])[0]["status"] == "cached"


def test_free_web_adapter_contract_and_news_identity():
    calls = []

    def transport(request):
        calls.append(request)
        if request.url.host == "api.tavily.com":
            return httpx.Response(200, json={"results": [
                {"title": "VoiceFixture raises $3M seed funding for voice AI", "url": "https://news.example.com/voice",
                 "content": "VoiceFixture is a speech recognition startup for mobile applications.", "published_date": "2025-01-01"},
                {"title": "Voice AI community", "url": "https://www.linkedin.com/posts/example"},
                {"title": "Unsupported URL", "url": "http://127.0.0.1/"},
                {"title": "Best voice AI startups", "url": "https://news.example.com/list", "content": "A list of voice AI startups."},
            ]})
        return httpx.Response(200, json={"articles": [
            {"title": "VoiceFixture raises $3M seed funding for voice AI", "url": "https://news.example.com/voice",
             "seendate": "20260418T010000Z"},
        ]})

    mock = httpx.MockTransport(transport)
    hits = asyncio.run(Tavily("free-fixture", mock).search("voice ai startups", 4, FetchLimits()))
    assert len(hits) == 2
    body = json.loads(calls[0].content)
    assert calls[0].url.path == "/search" and calls[0].headers["Authorization"] == "Bearer free-fixture"
    assert body["search_depth"] == "basic" and body["auto_parameters"] is body["include_answer"] is body["include_raw_content"] is False
    intent = parse_intent("voice ai")
    candidate, classification = normalize_hit(hits[0], intent, {})
    assert classification == "identified company" and candidate.name == "VoiceFixture" and not candidate.website
    assert candidate.stage == "Seed" and candidate.published
    assert normalize_hit(hits[1], intent, {}) == (None, "unverified company identity")
    news = asyncio.run(GdeltNews(mock).search("voice AI", 5, FetchLimits()))
    assert calls[-1].url.path == "/api/v2/doc/doc" and not news[0].published
    assert normalize_hit(news[0], intent, {}) == (None, "unverified company identity")
    known = {("name", "voicefixture"): {"name": "VoiceFixture", "domain": "voicefixture.example.com",
                                         "website": "https://voicefixture.example.com", "description": "Speech recognition tools."}}
    assert normalize_hit(news[0], intent, known)[0].url == candidate.url


class MockTavily:
    id = "tavily"
    version = "fixture"
    spacing = 0

    def __init__(self):
        self.calls = []
        self.rate_limit = False

    async def search(self, query, limit, limits):
        self.calls.append(query)
        if self.rate_limit:
            raise ProviderError("Quota rate limit", "rate-limited", 900)
        title = ("SpeechWorks raises $2M seed funding for voice AI" if "voice" in query
                 else "PaymentsWorks raises $2M seed funding for digital lending")
        excerpt = ("SpeechWorks is a voice AI startup developing speech recognition for mobile applications." if "voice" in query
                   else "PaymentsWorks is a fintech startup building digital lending and payment infrastructure.")
        return [SearchHit(title, "https://news.example.com/" + ("voice" if "voice" in query else "fintech"), excerpt, now().isoformat())]


def test_provider_cache_quota_partial_failure_and_no_relevant_results(store, monkeypatch):
    provider = MockTavily()
    monkeypatch.setattr(discovery_search, "configured_providers", lambda: {"tavily": provider, "gdelt-doc": None})
    store.preferences(Preferences(web_daily_budget=2, web_monthly_budget=2))

    async def no_catalog(*_):
        raise TimeoutError

    monkeypatch.setattr(discovery, "retrieve", no_catalog)
    first = execute(store, "voice ai", mode="quick", channels=["search"])
    repeated = execute(store, "VOICE AI", mode="quick", channels=["search"])
    second = execute(store, "fintech", mode="quick", channels=["search"])
    exhausted = execute(store, "developer tools", mode="quick", channels=["search"])
    assert first["status"] == "partial" and set(matches(store, first)) == {"SpeechWorks"}
    assert second["status"] == "partial" and set(matches(store, second)) == {"PaymentsWorks"}
    assert repeated["cache_hits"] == 1 and repeated["existing_matches"] == 1
    assert (first["channels"]["tavily"]["requests"], first["channels"]["tavily"]["successful_requests"],
            first["channels"]["tavily"]["new_companies"]) == (1, 1, 1)
    assert repeated["channels"]["tavily"]["requests"] == repeated["channels"]["tavily"]["new_companies"] == 0
    assert repeated["channels"]["tavily"]["cache_hits"] == 1
    assert provider.calls == ["voice ai", "fintech"] and store.provider_usage("tavily")["month"] == 2
    assert exhausted["status"] == "failed" and exhausted["relevant"] == 0
    assert exhausted["channels"]["tavily"]["status"] == "budget-exhausted"
    assert "budget exhausted" in " ".join(exhausted["errors"])
    assert len(store.companies()) == 2

    store.preferences(Preferences(web_daily_budget=5, web_monthly_budget=5))
    provider.rate_limit = True
    rate_limited = execute(store, "voice ai", mode="quick", channels=["search"], refresh=True)
    cooldown = execute(store, "fintech", mode="quick", channels=["search"], refresh=True)
    assert rate_limited["channels"]["tavily"]["status"] == "rate-limited"
    assert cooldown["channels"]["tavily"]["status"] == "cooldown" and len(provider.calls) == 3
    assert rate_limited["relevant"] == 1
    assert list(matches(store, first)) == ["SpeechWorks"]


def test_web_provider_disabled_and_legitimate_empty_search(store, monkeypatch):
    async def fetch(*_):
        return b'{"companies": []}'

    monkeypatch.setattr(discovery, "retrieve", fetch)
    run = execute(store, "developer tools", channels=["search"])
    assert run["status"] == "completed" and run["relevant"] == 0 and not run["errors"]
    assert "General web search unavailable" in run["coverage_notes"][0]
    assert store.search_results(run["search_id"]) == {}
    monkeypatch.setenv("TAVILY_API_KEY", "test-key")
    monkeypatch.delenv("INTERNRADAR_TAVILY_FREE_ONLY", raising=False)
    assert discovery_web.configured_providers()["tavily"] is None
    monkeypatch.setenv("INTERNRADAR_TAVILY_FREE_ONLY", "1")
    assert discovery_web.configured_providers()["tavily"].id == "tavily"


def test_search_api_attaches_search_and_joins_independent_sources(store, monkeypatch):
    class FixtureWeb(MockTavily):
        async def search(self, query, limit, limits):
            return [SearchHit("SpeechWorks raises $2M seed funding for voice AI",
                              "https://news.example.com/speechworks", "", now().isoformat())]

    async def catalog(*_):
        return json.dumps({"companies": [{
            "name": "SpeechWorks", "summary": "Builds voice AI agents and speech recognition.",
            "url": "https://aipost.in/companies/speechworks/", "links": {"website": "https://speechworks.example.com"},
        }]}).encode()

    monkeypatch.setattr(discovery, "retrieve", catalog)
    monkeypatch.setattr(discovery_search, "configured_providers", lambda: {"tavily": FixtureWeb(), "gdelt-doc": None})
    with store.connect() as db:
        db.execute("PRAGMA user_version=4")
    store.initialize()
    with TestClient(app, base_url="http://127.0.0.1") as client:
        rejected = client.post("/api/v1/discovery/scan", json={"query": "startups"})
        assert rejected.status_code == 422
        response = client.post("/api/v1/discovery/scan", json={"query": "Voice AI", "channels": ["search"], "mode": "quick"})
        assert response.status_code == 202
        run = response.json()
        assert run["query"] == "Voice AI" and run["search_id"]
        report = client.get(f"/api/v1/discovery/runs/{run['id']}").json()
        assert report["status"] == "completed" and report["relevant"] == report["discovered"] == 1
        assert report["channels"]["tavily"]["web_only_new_companies"] == 0
        queried = client.get("/api/v1/discovery/queries", params={"run_id": run["id"]}).json()
        assert {record["provider"] for record in queried} == {"aipost-search", "tavily"}
        assert len(store.companies()) == 1
        row = matches(store, run)["SpeechWorks"]
        assert {entry["url"] for entry in row["matching_evidence"]} == {
            "https://aipost.in/companies/speechworks/", "https://news.example.com/speechworks",
        }
        assert store.companies()[0]["source_url"] == "https://aipost.in/companies/speechworks/"


@pytest.mark.parametrize(("url", "title", "body", "reason"), [
    ("https://github.com/mahsook3", "mahsook3 · GitHub", "A voice-first website builder built by an individual.",
     "platform, repository, profile, or product listing"),
    ("https://github.com/team/voice-ui", "Voice UI raises seed funding for voice AI", "Voice UI is a voice AI startup.",
     "platform, repository, profile, or product listing"),
    ("https://publishwire.com/news/voice-ai", "Publishwire raises $2M for voice AI", "Publishwire builds voice AI agents.",
     "publisher identity"),
    ("https://mira.example.com/voice", "Mira's new tool", "I built a voice AI assistant for my portfolio.",
     "individual project"),
    ("https://news.example.com/voice", "SpeechWorks raises $2M for voice AI", "SpeechWorks raises $2M for voice AI",
     "unverified company identity"),
    ("https://news.example.com/voice", "Mira Patel raises $2M for voice AI",
     "Mira Patel is a voice AI startup co-founder who built a speech recognition demo.", "unverified company identity"),
])
def test_unsafe_identity_hits_do_not_create_candidates(url, title, body, reason):
    known = {("domain", "github.com"): {"name": "GitHub", "website": "https://github.com"}}
    assert normalize_hit(SearchHit(title, url, body, now().isoformat()), parse_intent("voice ai"), known) == (None, reason)


def test_listicle_uses_named_row_and_never_uses_other_companies_for_relevance(store):
    url = "https://cedarlabs.ai/blog/voice-ai-startups"
    raw = ("Top Voice AI Startups to Watch. # Voice AI Startups to Watch\n## Cedar Labs\n"
           "| Startup | Focus |\n| Cedar Labs | Speech recognition and voice agents |\n"
           "| Maple AI | Payment gateways and digital lending |")
    company_id = store.upsert("tavily", Candidate(url, "Cedar Labs", url, raw, website="https://cedarlabs.ai",
                                                   source_title="Top Voice AI Startups to Watch"))[0]
    platform_id = store.upsert("tavily", Candidate("platform", "GitHub", "https://github.com/mahsook3",
                                                   "A voice AI builder", website="https://github.com"))[0]
    store.mark(platform_id, "watchlist", True)
    voice = execute(store, "voice ai")
    assert set(matches(store, voice)) == {"Cedar Labs"}
    assert not matches(store, execute(store, "fintech"))
    row = store.companies(company_id)[0]
    assert row["description"] == "| Cedar Labs | Speech recognition and voice agents |"
    assert matches(store, voice)["Cedar Labs"]["matching_evidence"][0]["excerpt"] == row["description"]
    with store.connect() as db:
        assert json.loads(db.execute("SELECT data FROM companies WHERE id=?", (company_id,)).fetchone()[0])["description"] == raw

    # Simulate a historical search response that stored the truncated article heading.
    snapshot = store.search_results(voice["search_id"])[company_id]
    snapshot["matching_evidence"][0]["excerpt"] = raw.splitlines()[0]
    store.save_search_results(voice["search_id"], {company_id: snapshot, platform_id: snapshot})
    with TestClient(app, base_url="http://127.0.0.1") as client:
        url = "/api/v1/discovery/companies"
        result = client.get(url, params={"search_id": voice["search_id"]}).json()
        assert result["total"] == 1
        assert result["items"][0]["matching_evidence"][0]["excerpt"] == row["description"]
        flagged = client.get(url, params={"review": True}).json()["items"]
        assert [item["name"] for item in flagged] == ["GitHub"]
        assert flagged[0]["identity_review"] and flagged[0]["watchlist"]


def test_relevance_sorts_raw_descending_before_paginating(store):
    ids = seed_library(store)
    run = execute(store, "voice ai")
    scores = {"Arrowhead AI": (99, 63), "DPDzero": (98, 65), "BiteSpeed": (96, 83), "Developer Fixture": (93, 89)}
    store.save_search_results(run["search_id"], {
        ids[name]: {"query_relevance": raw, "search_rank": combined, "matching_evidence": []}
        for name, (raw, combined) in scores.items()
    })
    with TestClient(app, base_url="http://127.0.0.1") as client:
        url = "/api/v1/discovery/companies"
        filters = {"search_id": run["search_id"], "limit": 2}
        first = client.get(url, params=filters | {"sort": "relevance"}).json()
        second = client.get(url, params=filters | {"offset": 2}).json()
        assert [item["query_relevance"] for item in first["items"] + second["items"]] == [99, 98, 96, 93]
        priority = client.get(url, params=filters | {"sort": "search_priority"}).json()
        assert [item["query_relevance"] for item in priority["items"]] == [93, 96]


def test_web_coverage_counts_rejected_and_new_separately(store, monkeypatch):
    class MixedResults(MockTavily):
        async def search(self, *args):
            hits = await super().search(*args)
            return hits + [SearchHit("GitHub", "https://github.com/mahsook3", "Voice AI site builder.", now().isoformat())]

    monkeypatch.setattr(discovery_search, "configured_providers", lambda: {"tavily": MixedResults(), "gdelt-doc": None})

    async def empty_catalog(*_):
        return b'{"companies": []}'

    monkeypatch.setattr(discovery, "retrieve", empty_catalog)
    first = execute(store, "voice ai", channels=["search"], mode="quick")
    repeated = execute(store, "voice ai", channels=["search"], mode="quick")
    state = first["channels"]["tavily"]
    assert state["requests"] == state["successful_requests"] == state["new_companies"] == state["rejected"] == 1
    assert state["cache_hits"] == 0 and state["web_only_new_companies"] == 1
    cached = repeated["channels"]["tavily"]
    assert cached["cache_hits"] == cached["rejected"] == 1
    assert cached["requests"] == cached["new_companies"] == 0
    assert [company["name"] for company in store.companies()] == ["SpeechWorks"]
