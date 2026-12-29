import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.providers.research import Endpoint
from app.routers import contacts, discovery
from app.services.company_research import Budget, ResearchService
from app.services.discovery import DiscoveryStore, digest
from app.services.discovery_sources import Candidate
from app.services.professional_contacts import (ContactInput, ContactStore, extract_existing, extract_existing_channels,
    extract_official, normalize_published_emails, person, profile_url, rank_contact)
from app.services.research_profile import Profile
from app.services.research_sources import collect_pages
from app.services.company_grounding import search_plan


@pytest.fixture
def setup(tmp_path, monkeypatch):
    store = DiscoveryStore(str(tmp_path / "contacts.sqlite3"))
    store.initialize()
    monkeypatch.setattr(discovery, "store", store)
    company, *_ = store.upsert("manual", Candidate("fixture", "Example Systems", "https://news.example/example",
        "Example Systems builds a procurement automation API.", website="https://example.com/", size=25,
        field_evidence=(
            ("Person: Harsha Kadimisetty | CEO and Co-Founder", "https://example.com/team", "Harsha Kadimisetty — CEO and Co-Founder"),
            ("Person: Himavanth Jasti | CTO and Co-Founder", "https://example.com/team", "Himavanth Jasti — CTO and Co-Founder"),
        )))
    return store, company, ContactStore(store)


def company_row(store, company):
    return store.companies(company)[0]


def test_workspace_contact_library_is_read_only_and_filters_channels(setup):
    store, company, repository = setup
    repository.persist(company, extract_existing(company_row(store, company), []), [
        {"kind": "Recruitment email", "value": "careers@example.com", "url": "https://example.com/careers",
         "quote": "Recruitment email: careers@example.com"},
    ])
    with TestClient(app, base_url="http://127.0.0.1") as client:
        path = "/api/v1/discovery/contacts/library"
        result = client.get(path, params={"company": "Example"}).json()
        assert result["total"] == 3
        assert {item["kind"] for item in result["items"]} == {"person", "channel"}
        channels = client.get(path, params={"role": "recruitment"}).json()
        assert channels["total"] == 1
        assert channels["items"][0]["data"]["value"] == "careers@example.com"
        assert repository.runs(company, kind="discovery") == []


def test_stored_evidence_roles_and_founder_history(setup):
    store, company, repository = setup
    row = company_row(store, company)
    candidates = extract_existing(row, [])
    assert repository.persist(company, candidates, []) == 2
    entries = repository.list(row)["contacts"]
    assert [entry["name"] for entry in entries] == ["Himavanth Jasti", "Harsha Kadimisetty"]
    assert [entry["category"] for entry in entries] == ["CTO", "CEO"]
    assert all(not entry["profiles"] and not entry["emails"] for entry in entries)
    history = {"name": "Doctor Droid", "evidence": [{"field": "description", "url": "https://news.example/story",
        "excerpt": "Doctor Droid was founded by Siddarth Jain and Dipesh Mittal."}]}
    founders = extract_existing(history, [])
    assert {entry["name"] for entry in founders} == {"Siddarth Jain", "Dipesh Mittal"}
    assert all(entry["category"] == "Founder" and entry["role_status"] == "Historical" for entry in founders)
    historical_catalog = {"name": "Doctor Droid", "evidence": [{"field": "description", "url": "https://news.example/dr",
        "excerpt": "Its website describes an infrastructure agent. The site names Siddarth Jain and Dipesh Mittal as its founders."}]}
    assert [entry["title"] for entry in extract_existing(historical_catalog, [])] == ["Founder", "Founder"]
    catalog = {"name": "Aerchain", "evidence": [{"field": "description", "url": "https://news.example/ae",
        "excerpt": "Aerchain builds procurement automation. Harsha Kadimisetty is its CEO and Co-Founder and Himavanth Jasti its CTO and Co-Founder."}]}
    assert [(entry["name"], entry["category"]) for entry in extract_existing(catalog, [])] == [
        ("Harsha Kadimisetty", "CEO"), ("Himavanth Jasti", "CTO"),
    ]


def test_public_emails_and_explicit_profiles_remain_separately_attributed(setup):
    store, company, _ = setup
    row = company_row(store, company)
    html = """<script type="application/ld+json">
      {"@type":"Organization","name":"Example Systems","founder":{"@type":"Person","name":"Alex Rao","jobTitle":"CTO",
        "email":"alex@example.com","sameAs":["https://www.linkedin.com/in/alex-rao","https://github.com/alex-rao"]}}
      </script><h2>Our team</h2><h3>Alex Rao</h3><p>CTO</p>
      <a href="https://github.com/alex-rao">Alex Rao</a>
      <a href="mailto:careers@example.com">Careers</a>
      <a href="mailto:someone@personal.example">Unrelated</a>
      <p>Email info@example.com</p><a href="/contact">Contact</a><a href="/careers">Careers page</a>
      <h2>Testimonials</h2><p>Jane Similar, CEO</p>
      <a href="https://www.linkedin.com/in/unrelated">LinkedIn</a>"""
    people, channels = extract_official(row, [{"url": "https://example.com/team", "html": html}])
    assert {entry["name"] for entry in people} == {"Alex Rao"}
    assert {email for entry in people for email in entry["emails"]} == {"alex@example.com"}
    assert {profile for entry in people for profile in entry["profiles"]} == {
        "https://www.linkedin.com/in/alex-rao", "https://github.com/alex-rao"}
    assert {entry["kind"] for entry in channels} == {"Recruitment email", "Company email", "Company contact page", "Careers page"}
    assert "careers@example.com" in {entry["value"] for entry in channels}
    assert profile_url("https://www.linkedin.com/search/results/people/") is None
    lines, _ = extract_official(row, [{"url": "https://example.com/about", "html": "<h2>Our Team</h2><h3>Nina Rao</h3><p>Engineering Lead</p>"}])
    assert [item["name"] for item in lines] == ["Nina Rao"]
    assert extract_official(row, [{"url": "https://example.com/", "html": "<p>No contact details published.</p>"}]) == ([], [])
    cached_channels = extract_existing_channels(row, [{"evidence": [{"url": "https://example.com/contact",
        "quote": "Send applications to careers@example.com. Also mentions alex@example.com."}]}])
    assert [channel["value"] for channel in cached_channels] == ["careers@example.com"]


def test_identity_corrections_merge_and_tombstones(setup):
    store, company, repository = setup
    row = company_row(store, company)
    a = person("Alex Rao", "CTO", "Alex Rao, CTO", "https://example.com/team")
    b = person("Alex Roy", "CTO", "Alex Roy, CTO", "https://example.com/leadership")
    assert repository.persist(company, [a, b], []) == 2
    assert repository.persist(company, [a], []) == 0
    contacts_ = {entry["name"]: entry for entry in repository.list(row)["contacts"]}
    first, second = contacts_["Alex Rao"]["id"], contacts_["Alex Roy"]["id"]
    repository.update(first, {"name": "Alex R. Rao", "title": "Technical co-founder", "notes": "Personal note", "saved": True})
    assert repository.persist(company, [a], []) == 0
    merged = repository.merge(first, second)
    assert merged["name"] == "Alex R. Rao" and merged["title"] == "Technical co-founder"
    assert merged["notes"] == "Personal note" and merged["merged_ids"] == [second]
    assert repository.persist(company, [b], []) == 0
    repository.update(first, delete=True)
    assert repository.persist(company, [a], []) == 0
    assert repository.list(row)["contacts"] == []


def test_same_name_role_with_distinct_profiles_and_existing_schema_migration(setup):
    store, company, repository = setup
    with store.connect() as db:
        db.execute("PRAGMA user_version=3")
    store.initialize()
    assert company_row(store, company)["name"] == "Example Systems"
    base = ("Alex Rao", "CTO", "Alex Rao, CTO", "https://example.com/team")
    first = person(*base, profiles=["https://www.linkedin.com/in/alex-one"])
    second = person(*base, profiles=["https://www.linkedin.com/in/alex-two"])
    assert repository.persist(company, [first, second], []) == 2


def test_manual_contact_and_http_routes(setup):
    _, company, _ = setup
    base = f"/api/v1/discovery/companies/{company}/contacts"
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.get(base).json()["contacts"] == []
        result = client.post(base, json={"name": "Sam Rao", "title": "Engineering lead",
            "email": "sam@example.com", "linkedin": "https://www.linkedin.com/in/sam-rao", "notes": "Conference contact"})
        assert result.status_code == 201
        contact = result.json()
        assert contact["origin"] == "User supplied"
        assert client.post(base, json={"name": "Sam Rao", "title": "Engineering lead"}).status_code == 409
        endpoint = f"/api/v1/discovery/contacts/{contact['id']}"
        assert client.patch(endpoint, json={"title": "Engineering manager"}).json()["title"] == "Engineering manager"
        assert client.post(endpoint + "/save", json={"enabled": False}).json()["saved"] is False
        assert client.get(base + "?saved=true").json()["contacts"] == []
        assert client.delete(endpoint).json()["deleted"] is True


def test_standard_discovery_concurrency_cache_and_failure_without_ai(setup, monkeypatch):
    store, company, repository = setup
    row = company_row(store, company)
    calls = []

    async def fetch(url, mode, **kwargs):
        calls.append((url, mode, kwargs))
        raise httpx.ConnectError("mock")

    def forbidden(*_args, **_kwargs):
        pytest.fail("Standard discovery must not reserve AI usage")

    monkeypatch.setattr(contacts, "collect_pages", fetch)
    monkeypatch.setattr(ResearchService, "reserve", forbidden)
    run, started = repository.start(company, "discovery")
    assert started
    same, started = repository.start(company, "discovery")
    assert not started and same["id"] == run["id"]
    asyncio.run(contacts.discover_people(run, row, contacts.DiscoverContacts(), repository))
    second, _ = repository.start(company, "discovery")
    asyncio.run(contacts.discover_people(second, row, contacts.DiscoverContacts(), repository))
    assert len(calls) == 1 and second["cache_hits"] == 1
    assert run["status"] == second["status"] == "partial" and second["contacts_found"] == 2
    assert second["ai_requests"] == 0


def test_contact_retrieval_reuses_pinned_tls_and_bounds_contact_pages():
    seen = []

    def respond(request):
        seen.append(request.url.path)
        assert request.url.host == "93.184.216.34"
        assert request.headers["host"] == "example.com"
        assert request.extensions["sni_hostname"] == "example.com"
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /leadership\n")
        if request.url.path == "/team":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1/private"})
        return httpx.Response(200, headers={"content-type": "text/html"}, text=
            '<a href="/team">Team</a><a href="/leadership">Leadership</a><a href="/careers">Jobs</a>'
            '<a href="/contact">Contact</a><a href="https://www.linkedin.com/in/test">LinkedIn</a>')

    async def resolve(_host):
        return ["93.184.216.34"]

    pages = asyncio.run(collect_pages("https://example.com", "deep", contact_pages=True,
                                     resolver=resolve, transport=httpx.MockTransport(respond)))
    assert len(seen) == 5
    assert "/leadership" not in seen and "/private" not in seen
    assert len(pages) == 3
    with pytest.raises(ValueError):
        asyncio.run(collect_pages("https://www.linkedin.com", "deep", contact_pages=True, resolver=resolve))


def test_contact_analysis_budgets_privacy_and_cache(setup):
    store, company, repository = setup
    row = company_row(store, company)
    repository.persist(company, extract_existing(row, []), [])
    contact_list = repository.list(row)["contacts"]
    profile = Profile(research_excerpt="Approved API testing project", education="Private education")
    store.profile(profile)
    endpoint = Endpoint("groq", "fixture", "configured", True)
    calls = []

    async def runner(provider, prompt):
        calls.append(provider.name)
        assert "Approved API testing project" in prompt
        assert "Private education" not in prompt
        assert "Himavanth Jasti" not in prompt
        return json.dumps({"items": [{"section": "outreach", "text": "Propose a small test suite for one integration.", "refs": ["C1"]}]}), {"total": 50}

    service = ResearchService(store)
    service.budget("groq", Budget(requests=0, tokens=100))
    deferred, _ = repository.start(company, "analysis")
    asyncio.run(contacts.analyze_people(deferred, contact_list, row, profile.research_excerpt, [endpoint], repository, runner))
    assert deferred["status"] == "deferred" and calls == []
    service.budget("groq", Budget(requests=1, tokens=64000))
    run, _ = repository.start(company, "analysis")
    asyncio.run(contacts.analyze_people(run, contact_list, row, profile.research_excerpt, [endpoint], repository, runner))
    repeat, _ = repository.start(company, "analysis")
    asyncio.run(contacts.analyze_people(repeat, contact_list, row, profile.research_excerpt, [endpoint], repository, runner))
    assert run["status"] == "completed" and run["recommendations"][0]["contact_id"] == contact_list[0]["id"]
    assert repeat["cache_hits"] == 1 and calls == ["groq"]
    assert service.usage("groq")["requests"] == 1


def test_obfuscated_email_normalization_and_no_reply_rejection():
    text = "Recruit careers [at] example [dot] com or careers(at)example.com. noreply@example.com"
    assert normalize_published_emails(text) == ["careers@example.com"]


def test_adaptive_hr_and_recruiter_search_queries():
    company = {"name": "Example Systems", "size": 35, "website": "https://example.com"}
    queries = search_plan(company, "contacts")
    assert any("talent acquisition recruiter HR manager" in query for query in queries)
    email_queries = search_plan(company, "email")
    assert any("founder CTO HR recruiter email" in query for query in email_queries)


def test_company_size_aware_ranking():
    recruiter = person("Rina Rao", "Technical recruiter", "Rina Rao is a technical recruiter at Example Systems.", "https://example.com/team", emails=("careers@example.com",))
    founder = person("Alex Rao", "Technical co-founder", "Alex Rao is the technical co-founder of Example Systems.", "https://example.com/team", emails=("alex@example.com",))
    tiny = rank_contact(founder, {"name": "Example Systems", "size": 8})
    larger = rank_contact(recruiter, {"name": "Example Systems", "size": 150})
    unknown = rank_contact(recruiter, {"name": "Example Systems", "size": None})
    assert tiny["score"] > rank_contact(recruiter, {"name": "Example Systems", "size": 8})["score"]
    assert larger["score"] >= unknown["score"]


def test_captured_author_is_a_local_lead_and_exact_profile_conflicts_remain_distinct(setup):
    store, company, repository = setup
    endpoint = "/api/v1/discovery/companies/import"
    permalink = "https://www.linkedin.com/feed/update/urn:li:activity:123/"
    with TestClient(app, base_url="http://localhost") as client:
        response = client.post(endpoint, json={"name": "Example Systems", "source_url": permalink,
            "excerpt": "Example Systems is hiring backend engineers.",
            "captured_author": {"name": "Sample Author Sample Author"}})
        assert response.status_code == 201
        assert response.json()["id"] == company
    leads = repository.list(company_row(store, company))["contacts"]
    lead = next(item for item in leads if item["name"] == "Sample Author")
    assert lead["origin"] == "Captured hiring-post author"
    assert lead["role_status"] == "Unconfirmed"
    assert lead["evidence"][0]["url"] == permalink
    assert lead["profiles"] == [] and lead["emails"] == []

    people = [
        person("Alex Rivera", "Engineer", "Alex Rivera is an engineer.", "https://example.com/one",
               profiles=("https://www.linkedin.com/in/example-first",)),
        person("Alex Rivera", "Engineer", "Alex Rivera is an engineer.", "https://example.com/two",
               profiles=("https://www.linkedin.com/in/example-second",)),
    ]
    assert repository.persist(company, people, []) == 2
