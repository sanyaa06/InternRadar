import asyncio
import json

import pytest

from app.providers.research import Endpoint
from app.routers import discovery
from app.services import discovery_assisted, discovery_search
from app.services.discovery import DiscoveryStore, Preferences, now
from app.services.discovery_documents import extract_document
from app.services.discovery_intent import expand_query, parse_intent
from app.services.discovery_search import targeted_catalog
from app.services.discovery_sources import Candidate
from app.services.discovery_web import SearchHit


TABLE = """# Best Startups in New Delhi
| # | Company | Location | Stage | Score |
|---|---|---|---|---|
| 7 | CARPL.aiMedical imaging | New Delhi, India | Series A | 60 |
| 9 | GoKwikSoftware as a service (SaaS) | New Delhi, India | Series B | 58 |
| 12 | Hudle | Delhi, India | Seed | 50 |
| 13 | NCR Logistics | Noida, Delhi NCR | Seed | 49 |
| 14 | Metro Capital | Delhi NCR | Seed | 44 |"""
NUMBERED = """# Top Startups in Delhi
01. Revfin
02. Wingify — Builds experimentation software, headquartered in New Delhi.
03. LimeTray [...]
## 4. Leading E-commerce Startups in Delhi
The companies listed above serve diverse markets."""
ARTICLE = """For instance, EaseMyTrip is a New Delhi headquartered online travel agency serving travellers.
Digital commerce incubator GlobalBees (HQ Delhi) acquires and scales D2C brands.
Stashfin is a fintech startup headquartered in Gurugram.
Companies such as Shiprocket and Atlan build software for global customers."""
DIRECTORY = """Company: Hudle
Location: New Delhi
Industry: Sports technology
Funding stage: Seed
Website: https://hudle.example.com
Company: Vutto
Location: Delhi NCR
Industry: Marketplace"""


def hit(title, excerpt, url="https://directory.example.com/delhi"):
    return SearchHit(title, url, excerpt, now().isoformat())


def test_seedtable_rows_have_independent_geography_and_fields():
    result = hit("Best Startups in New Delhi | Seedtable", TABLE, "https://www.seedtable.com/best-startups-in-delhi")
    kind, confirmed, pending, rejected = extract_document(result, parse_intent("startups in delhi"), {})
    assert kind == "structured company table"
    by_name = {company.name: company for company in confirmed}
    assert set(by_name) == {"CARPL.ai", "GoKwik", "Hudle"}
    assert by_name["CARPL.ai"].location == "New Delhi" and by_name["CARPL.ai"].stage == "Series A"
    assert by_name["CARPL.ai"].industry == "Medical imaging" and "GoKwik" not in by_name["CARPL.ai"].excerpt
    assert not pending
    assert {entry["name"] for entry in rejected} == {"NCR Logistics", "Metro Capital"}
    _, ncr, _, _ = extract_document(result, parse_intent("startups in Delhi NCR"), {})
    assert {item.name for item in ncr} == {"CARPL.ai", "GoKwik", "Hudle", "NCR Logistics", "Metro Capital"}


def test_numbered_lists_articles_and_structured_directories():
    intent = parse_intent("startups in delhi")
    kind, confirmed, review, _ = extract_document(hit("Top Startups in Delhi", NUMBERED), intent, {})
    assert kind == "multi-company listicle"
    assert [item.name for item in confirmed] == ["Wingify"]
    assert {item["name"] for item in review} == {"Revfin", "LimeTray"}
    assert all(item["location"] is None for item in review)
    kind, confirmed, review, rejected = extract_document(hit("New companies in Delhi", ARTICLE), intent, {})
    assert kind == "news article"
    assert {item.name for item in confirmed} == {"EaseMyTrip", "GlobalBees"}
    assert {item["name"] for item in review} == {"Atlan", "Shiprocket"}
    assert {item["name"] for item in rejected} == {"Stashfin"}
    kind, confirmed, _, rejected = extract_document(hit("Startup directory", DIRECTORY), intent, {})
    assert kind == "startup directory"
    assert [(item.name, item.website) for item in confirmed] == [("Hudle", "https://hudle.example.com")]
    assert rejected == [{"name": "Vutto", "reason": "location outside requested geography"}]


def test_company_website_platform_and_unrelated_article():
    intent = parse_intent("startups in delhi")
    known = {("domain", "hudle.example.com"): {"name": "Hudle", "location": "Delhi", "website": "https://hudle.example.com"},
             ("name", "hudle"): {"name": "Hudle", "location": "Delhi", "website": "https://hudle.example.com"}}
    result = hit("Hudle", "Hudle builds a sports booking platform.", "https://hudle.example.com/")
    kind, candidates, _, _ = extract_document(result, intent, known)
    assert kind == "individual company website" and len(candidates) == 1
    # The existing location establishes relevance, but it is not asserted as a fact from this page.
    assert candidates[0].location is None
    result = hit("GitHub developer", NUMBERED, "https://github.com/person")
    kind, candidates, pending, _ = extract_document(result, intent, known)
    assert kind == "repository or developer profile" and not candidates and not pending
    _, candidates, pending, _ = extract_document(hit("Cost of housing", "Housing prices are increasing."),
                                                  parse_intent("voice ai"), {})
    assert not candidates and not pending


def test_catalog_filters_geography_before_the_cap_and_expands_in_scope():
    intent = parse_intent("startups in delhi")
    assert not intent["keywords"]
    candidates = [Candidate(str(index), f"Unrelated {index}", "https://example.com/", "Builds software", location="Pune")
                  for index in range(10)]
    candidates += [Candidate("delhi", "Delhi Fixture", "https://example.com/", "Builds software", location="New Delhi")]
    assert [item.name for item in targeted_catalog(candidates, intent, 2)] == ["Delhi Fixture"]
    variants = expand_query("startups in delhi", intent, 4)
    assert len(variants) == 4 and all("delhi" in query.casefold() for query in variants)
    assert all("ncr" not in query.casefold() for query in variants)


class FixtureSearch:
    id = "tavily"
    version = "delhi-fixture"
    spacing = 0

    def __init__(self, first_result):
        self.first_result = first_result
        self.calls = []

    async def search(self, query, limit, limits):
        self.calls.append(query)
        if len(self.calls) == 1:
            return [self.first_result]
        return [hit("Startup directory", DIRECTORY), hit("Startup directory", DIRECTORY, "https://other.example.com/delhi")]


@pytest.mark.parametrize(("budget", "requests"), [(1, 1), (3, 2)])
def test_adaptive_scan_persists_results_and_review_without_ai(tmp_path, monkeypatch, budget, requests):
    store = DiscoveryStore(tmp_path / "test.sqlite")
    store.initialize()
    store.preferences(Preferences(web_daily_budget=budget))
    fixture = FixtureSearch(hit("Top Startups in Delhi", NUMBERED))
    monkeypatch.setattr(discovery, "store", store)
    monkeypatch.setattr(discovery_search, "configured_providers", lambda: {"tavily": fixture})
    async def catalog(*_):
        return b'{"companies":[]}'
    monkeypatch.setattr(discovery, "retrieve", catalog)
    async def forbid(*_):
        pytest.fail("Default discovery must not call AI.")
    monkeypatch.setattr(discovery_assisted, "generate", forbid)
    run = store.new_run()
    asyncio.run(discovery.execute(run, options=discovery.ScanOptions(query="startups in delhi", mode="quick", channels=["search"])))
    assert run["ai_requests"] == 0 and len(fixture.calls) == requests
    assert run["channels"]["tavily"]["awaiting_verification"] == 2
    if budget == 1:
        assert run["channels"]["tavily"]["status"] == "partial"
    matches = store.search_results(run["search_id"])
    names = {item["name"] for item in store.companies() if item["id"] in matches}
    assert names == ({"Wingify"} if requests == 1 else {"Wingify", "Hudle"})
    assert len(store.companies()) == len(names)
    records = [item for item in store.queries(run_id=run["id"]) if item["provider"] == "tavily"]
    assert any(document.get("review") for item in records for document in item["results"])


def test_explicit_ai_passage_suggestions_are_grounded_and_cached(tmp_path, monkeypatch):
    store = DiscoveryStore(tmp_path / "test.sqlite")
    store.initialize()
    monkeypatch.setattr(discovery_assisted, "endpoints", lambda: {"groq": Endpoint("groq", "mock", "key", True)})
    quote = "Vutto is a company described by the source."
    doc = {"url": "https://news.example.com/item", "excerpt": quote}
    calls = []

    async def generate(_, prompt):
        calls.append(prompt)
        return json.dumps({"items": [
            {"section": "observed_facts", "text": quote, "refs": ["Vutto"]},
            {"section": "observed_facts", "text": "Invented Co is based in Delhi.", "refs": ["Invented Co"]},
        ]}), {"input": 20, "output": 10, "total": 30}

    first = asyncio.run(discovery_assisted.suggest_passages(store, doc, runner=generate))
    second = asyncio.run(discovery_assisted.suggest_passages(store, doc, runner=generate))
    assert [item["name"] for item in first["suggestions"]] == ["Vutto"]
    assert first["ai_requests"] == 1 and second["ai_requests"] == 0 and len(calls) == 1
    assert store.companies() == []


def test_radar_tavily_can_run_without_catalog_and_soft_geography(tmp_path, monkeypatch):
    store = DiscoveryStore(tmp_path / "radar.sqlite")
    store.initialize()
    store.set_source_choice("aipost-search", False)
    query = "startups in delhi"
    provider = FixtureSearch(hit("Startup directory", DIRECTORY))
    monkeypatch.setattr(discovery, "store", store)
    monkeypatch.setattr(discovery_search, "configured_providers", lambda: {"tavily": provider})
    run = store.new_run()
    run["radar_web_queries"] = [query]
    charges = []
    asyncio.run(discovery.execute(run, options=discovery.ScanOptions(query=query, mode="balanced", channels=["search"]),
                                  radar_budget=(lambda: True, lambda: charges.append(1))))
    assert provider.calls == [query]
    assert "aipost-search" not in run["sources"]
    assert {company["name"] for company in store.companies()} >= {"Hudle", "Vutto"}
    assert len(charges) == 1


def test_radar_keeps_ambiguous_list_mentions_for_verification_and_rejects_hype():
    document = hit("Top AI startups", """# Top AI startups
## Pocket Model
Pocket Model is a cutting-edge startup pushing the boundaries of artificial intelligence.
## Field Relay
Field Relay is a robotics company that builds control software for crop sprayers.
""")
    intent = parse_intent("software") | {"radar_evidence": True, "exploratory": True}
    _, companies, review, rejected = extract_document(document, intent, {})
    assert not companies
    assert any(row["name"] == "Field Relay" and "identity" in row["reason"] for row in review)
    assert any(row["name"] == "Pocket Model" and "concrete product" in row["reason"] for row in rejected)


def test_radar_uses_company_specific_funding_evidence():
    document = hit("Packet Workshop raises seed funding", "Packet Workshop is a software startup based in Pune that builds API testing software. Packet Workshop raised a seed funding round.")
    intent = parse_intent("software") | {"radar_evidence": True, "exploratory": True}
    _, companies, _, _ = extract_document(document, intent, {})
    assert [company.name for company in companies] == ["Packet Workshop"]
