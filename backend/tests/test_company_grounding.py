import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.providers.research import Endpoint
from app.routers import contacts, discovery
from app.services import company_grounding, company_research
from app.services.company_grounding import collect_grounding, resolve_website
from app.services.company_research import ResearchOptions, ResearchService, evidence_snapshot
from app.services.discovery import DiscoveryStore, Preferences, digest, now
from app.services.discovery_intent import parse_intent
from app.services.discovery_sources import Candidate
from app.services.discovery_web import SearchHit, normalize_hit
from app.services.professional_contacts import ContactStore


ARTICLE = "https://daily.example.com/voice-startups"
OFFICIAL = "https://cedarlabs.ai/"
PRODUCT = "Cedar Labs builds speech recognition and voice agents for multilingual applications."
LISTICLE = """# Top Voice AI Startups to Watch
## Cedar Labs
| Startup | Headquarters | Focus |
| Cedar Labs | India | Speech recognition and multilingual voice agents |
| Spruce AI | Germany | Network management for enterprise customers |
## Maple Systems
Maple Systems builds cybersecurity products for banks."""


class FixtureSearch:
    id = "tavily"
    version = "fixture"
    spacing = 0

    def __init__(self, empty=False):
        self.calls = []
        self.empty = empty

    async def search(self, query, limit, limits):
        self.calls.append(query)
        stamp = now().isoformat()
        if self.empty:
            return [SearchHit("Venture roundup", "https://daily.example.com/unrelated",
                              "Maple Systems builds security products for banks.", stamp)]
        if "official website" in query:
            return [
                SearchHit("Cedar Labs | Speech recognition products", OFFICIAL, PRODUCT, stamp),
                SearchHit("Top Voice AI Startups to Watch", ARTICLE, LISTICLE, stamp),
                SearchHit("Cedar Labs raises seed funding", "https://daily.example.com/funding",
                          "Cedar Labs raises seed funding to develop a multilingual speech platform.", stamp),
            ]
        if "professional profiles" in query:
            return [
                SearchHit("Company leadership", OFFICIAL + "about",
                          "Maya Rao, CTO at Cedar Labs; GitHub: https://github.com/mayarao. "
                          "Alex Chen, CTO of Maple Systems, spoke about Cedar Labs.", stamp),
                SearchHit("Hiring leadership", "https://daily.example.com/leadership",
                          "Jordan Silva is the technical recruiter at Cedar Labs. "
                          "Avery Shah, CTO at Cedar Labs Consulting, advised the organizers.", stamp),
                SearchHit("Contact Cedar Labs", OFFICIAL + "careers", "Apply at careers@cedarlabs.ai.", stamp),
            ]
        return [SearchHit("Speech recognition docs", OFFICIAL + "docs",
                          "Cedar Labs offers streaming voice agents and a text-to-speech API.", stamp)]


@pytest.fixture
def setup(tmp_path, monkeypatch):
    store = DiscoveryStore(tmp_path / "companies.sqlite3")
    store.initialize()
    company_id, *_ = store.upsert("tavily", Candidate(ARTICLE, "Cedar Labs", ARTICLE, LISTICLE,
                                                   source_title="Top Voice AI Startups to Watch"))
    monkeypatch.setattr(discovery, "store", store)
    endpoint = Endpoint("groq", "mock-model", "mock-key", True)
    monkeypatch.setattr(company_research, "endpoints", lambda: {"groq": endpoint})
    provider = FixtureSearch()
    monkeypatch.setattr(company_grounding, "configured_providers", lambda: {"tavily": provider})
    return store, company_id, provider


def test_listicle_evidence_only_keeps_target_company(setup):
    store, company_id, _ = setup
    company = store.companies(company_id)[0]
    evidence = evidence_snapshot(company)
    assert len(evidence) == 1
    assert "Speech recognition" in evidence[0]["quote"]
    assert all(term not in evidence[0]["quote"] for term in ("Top Voice", "Spruce", "Maple", "Network management"))
    assert evidence[0]["retrieved"]
    result = SearchHit("Top Voice AI Startups to Watch", ARTICLE, LISTICLE, now().isoformat())
    candidate, _ = normalize_hit(result, parse_intent("voice ai"), {("domain", "daily.example.com"): {"name": "Cedar Labs"}})
    assert candidate and "Spruce" not in candidate.excerpt


def test_identity_requires_exact_brand_context_and_rejects_article_urls(setup):
    store, company_id, _ = setup
    company = store.companies(company_id)[0] | {"website": ARTICLE}
    stamp = now().isoformat()
    similar = SearchHit("Cedar Labs Consulting", "https://cedarlabsconsulting.com/", "Cedar Labs Consulting builds voice agents.", stamp)
    publisher = SearchHit("Cedar Labs | Voice AI", ARTICLE, PRODUCT, stamp)
    official = SearchHit("Cedar Labs | Voice AI", OFFICIAL, PRODUCT, stamp)
    duplicate = SearchHit("Cedar Labs | Voice AI", "https://cedarlabs.com/", PRODUCT, stamp)
    assert resolve_website(company, [similar, publisher]) == (None, None)
    assert resolve_website(company, [publisher, official])[0] == OFFICIAL
    assert resolve_website(company, [official, duplicate]) == (None, None)


def test_web_research_two_searches_one_generation_and_report_cache(setup, monkeypatch):
    store, cid, provider = setup
    research = ResearchService(store)
    pulls, generations = [], []

    async def collect(website, mode):
        pulls.append((website, mode))
        return [{"url": website + "docs/setup", "quote": "The streaming API provides incremental audio frames to clients."}]

    async def generate(endpoint, prompt):
        raw = json.loads(prompt.split("Data: ", 1)[1])
        assert raw["approved_profile_excerpt"] == ""
        assert all("Maple Systems" not in item["quote"] for item in raw["sources"])
        evidence = next(item for item in raw["sources"] if "multilingual applications" in item["quote"])
        generations.append(raw)
        return json.dumps({"items": [{"section": "product", "text": PRODUCT, "refs": [evidence["id"]]}]}), {"input": 240, "output": 100}

    monkeypatch.setattr(company_research, "collect_pages", collect)
    company = store.companies(cid)[0]
    options = ResearchOptions(source_mode="web", search_limit=6)
    report, providers, excerpt, result = research.prepare(company, options)
    assert result == "miss" and report.search_limit == 2 and provider.calls == []
    asyncio.run(research.run(report, providers, excerpt, generate))
    assert pulls == [(OFFICIAL, "quick")]
    assert len(generations) == 1 and len(provider.calls) == report.grounding["credits"] == 2
    assert report.status == "completed" and report.company_website == OFFICIAL
    assert report.request_count == 1 and report.items[0].text == PRODUCT
    assert store.companies(cid)[0].get("website") is None
    reused, _, _, status = research.prepare(company, options)
    assert status == "hit" and reused.id == report.id
    assert research.usage("groq")["cache_hits"] == 1 and store.provider_usage("tavily")["day"] == 2
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.get(f"/api/v1/discovery/companies/{cid}/research").json()["cached"]["id"] == report.id
        assert client.get(f"/api/v1/discovery/research/{report.id}").status_code == 200
    assert len(provider.calls) == 2 and len(generations) == 1


def test_web_contact_discovery_shares_search_cache_and_requires_explicit_association(setup, monkeypatch):
    store, cid, provider = setup
    company = store.companies(cid)[0]
    asyncio.run(collect_grounding(store, company, "research", 1))
    pulls = []

    async def collect(website, mode, *, contact_pages=False):
        pulls.append((website, contact_pages))
        return [{"url": website + "team", "html": '<h2>Maya Rao</h2><p>CTO</p><a href="https://www.linkedin.com/in/maya-rao">Maya Rao</a>'}]

    monkeypatch.setattr(contacts, "collect_pages", collect)
    repository = ContactStore(store)
    run, _ = repository.start(cid, "discovery")
    asyncio.run(contacts.discover_people(run, company, contacts.DiscoverContacts(web_search=True), repository))
    found = {item["name"]: item for item in repository.list(company)["contacts"]}
    assert set(found) == {"Maya Rao", "Jordan Silva"} and found["Maya Rao"]["title"] == "CTO"
    assert found["Maya Rao"]["profiles"] == ["https://github.com/mayarao", "https://www.linkedin.com/in/maya-rao"]
    assert found["Maya Rao"]["emails"] == []
    assert "careers@cedarlabs.ai" in {channel["value"] for channel in repository.list(company)["channels"]}
    assert pulls == [(OFFICIAL, True)]
    assert run["ai_requests"] == 0 and run["grounding"]["cache_hits"] == 1 and run["grounding"]["credits"] == 1
    assert len(provider.calls) == 2
    run, _ = repository.start(cid, "discovery")
    asyncio.run(contacts.discover_people(run, company, contacts.DiscoverContacts(web_search=True), repository))
    assert run["grounding"]["credits"] == 0 and run["cache_hits"] == 3 and len(provider.calls) == 2


def test_absent_evidence_and_budget_exhaustion_do_not_trigger_generation(setup, monkeypatch):
    store, _, provider = setup
    cid, *_ = store.upsert("tavily", Candidate("empty", "Empty Fixture", ARTICLE, "Top Voice AI Startups to Watch"))
    company = store.companies(cid)[0]
    provider.empty = True
    store.preferences(Preferences(web_daily_budget=1))
    research = ResearchService(store)
    with pytest.raises(ValueError, match="company-specific"):
        research.prepare(company, ResearchOptions())
    report, selected, excerpt, _ = research.prepare(company, ResearchOptions(source_mode="web"))

    async def forbidden(*_):
        pytest.fail("Insufficient evidence should not consume AI")

    asyncio.run(research.run(report, selected, excerpt, forbidden))
    assert report.status == "deferred" and not report.evidence and report.request_count == 0
    assert len(provider.calls) == report.grounding["credits"] == 1
    assert any("budget exhausted" in warning for warning in report.warnings)
    stored = report.model_dump() | {"rejections": {"": 2, "  ": 1, "Invalid entry": 1, "Zero": 0}}
    cleaned = company_research.ResearchReport.model_validate(stored)
    assert cleaned.rejections == {"Reason unavailable in the saved report": 3, "Invalid entry": 1}


def test_reads_and_standard_contact_discovery_do_not_search(setup):
    store, cid, provider = setup
    with TestClient(app, base_url="http://127.0.0.1") as client:
        base = f"/api/v1/discovery/companies/{cid}"
        assert client.get(base + "/research").json()["grounding"]["available"]
        assert client.get(base + "/contacts").json()["grounding"]["available"]
        assert client.post(base + "/contacts/discover", json={"official_pages": False}).status_code == 202
    assert provider.calls == []
    run = ContactStore(store).runs(cid, kind="discovery")[0]
    assert run["ai_requests"] == 0 and run["errors"]


@pytest.mark.asyncio
async def test_branded_careers_result_can_lead_to_permitted_identity_proof(setup, monkeypatch):
    from app.services import company_grounding

    store, cid, _ = setup
    company = store.companies(cid)[0]
    hit = SearchHit("Open roles", "https://careers.cedarlabs.ai/job/123", "Browse open roles.", now().isoformat())
    assert resolve_website(company, [hit]) == (None, None)

    async def pages(root, mode):
        assert root == OFFICIAL
        return [{"url": OFFICIAL, "quote": PRODUCT}]

    monkeypatch.setattr(company_grounding, "collect_pages", pages)
    output = {}
    assert (await company_grounding.corroborate_leads(store, company, [hit], output))[0] == OFFICIAL
    assert output["identity_checks"][0]["result"] == "Corroborated"


def test_captured_hiring_evidence_cannot_support_company_overview():
    from app.services.company_research import Generation, validate_generation

    quote = "ExamplePay is hiring Java engineers for its recruitment drive."
    evidence = [{"id": "S1", "quote": quote, "fields": ["Hiring: Captured post (vacancy status unverified)"]}]
    generation = Generation.model_validate({"items": [
        {"section": "overview", "text": quote, "refs": ["S1"]},
        {"section": "hiring_evidence", "text": quote, "refs": ["S1"]},
    ]})
    accepted, rejected = validate_generation(generation, evidence, "")
    assert rejected == 1
    assert [item["section"] for item in accepted] == ["hiring_evidence"]


def test_profile_sections_support_default_local_profile_without_duplicate_data():
    from app.services.company_research import career_research_sections, research_excerpt
    from app.services.research_profile import CareerDetails, Profile, Project

    profile = Profile(roles=["Backend engineer"], projects=[Project(name="Payment queue", technologies=["SQL"])],
                      career=CareerDetails(email="private@example.test", skills=["Python"]))
    sections = career_research_sections(profile)
    assert "Payment queue" in sections["projects"]
    assert research_excerpt(profile, ["roles", "skills"]) == "Roles: Backend engineer\nSkills: Python"
    assert "private@example.test" not in research_excerpt(profile, list(sections))


def test_partial_grounding_warning_does_not_make_new_report_stale(setup):
    from app.services.company_research import ResearchReport

    store, cid, _ = setup
    company = store.companies(cid)[0]
    service = ResearchService(store)
    timestamp = now().isoformat()
    report = ResearchReport(id="fixture", company_id=cid, mode="quick", provider="groq", model="fixture",
                            status="partial", created=timestamp, updated=timestamp,
                            company_hash=service.hash_company(evidence_snapshot(company)),
                            profile_hash=digest(""), profile_shared=False, cache_key="fixture",
                            source_mode="web", warnings=["Official website could not be corroborated."],
                            grounding={"queries": [{"status": "cached"}]})
    assert service.view(report, company)["stale"] is False
