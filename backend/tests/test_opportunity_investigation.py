import asyncio

from fastapi.testclient import TestClient
import pytest

from app.main import app
from app.routers import discovery
from app.services import company_grounding, opportunity_investigation
from app.services.discovery import DiscoveryStore, now
from app.services.discovery_sources import Candidate
from app.services.discovery_web import SearchHit
from app.services.opportunity_investigation import Investigation, listing_identity, vacancy_match
from app.services.research_profile import Profile, Project

URL = "https://wellfound.com/company/cedar/jobs/123-misleading-full-time-slug?ref=feed"
WEBSITE = "https://cedarlabs.example.com/"
COMPANY = {"name": "Cedar Labs", "website": WEBSITE}


def hit(title, path, quote):
    return SearchHit(title, WEBSITE + path, quote, now().isoformat())


def request(stages, **changes):
    return {"url": URL, "company": "Cedar Labs", "role": "Backend Engineer Intern",
            "website": WEBSITE, "stages": stages, **changes}


class SearchFixture:
    id = "tavily"
    version = "investigation-fixture"
    spacing = 0

    def __init__(self):
        self.queries = []

    async def search(self, query, limit, limits, *, exclude_domains):
        self.queries.append(query)
        assert "wellfound.com" in exclude_domains and "ycombinator.com" in exclude_domains
        if "official careers" in query:
            return [hit("Backend Engineer Intern at Cedar Labs", "jobs/intern", "Summer work on FastAPI services."),
                    SearchHit("Restricted listing", URL, "DO NOT RETAIN", now().isoformat())]
        if "contact careers recruitment email" in query:
            return [hit("Cedar Labs careers", "careers", "Jordan Silva is the technical recruiter at Cedar Labs. Contact Cedar Labs at careers@cedarlabs.example.com for recruitment.")]
        if "founders CTO engineering lead official contact" in query:
            return []
        return [hit("Cedar Labs product", "docs", "Cedar Labs builds infrastructure automation and FastAPI services for incident investigation.")]


@pytest.fixture
def resources(tmp_path, monkeypatch):
    store = DiscoveryStore(tmp_path / "investigations.sqlite3")
    store.initialize()
    monkeypatch.setattr(discovery, "store", store)
    search = SearchFixture()
    monkeypatch.setattr(company_grounding, "configured_providers", lambda: {"tavily": search})

    async def pages(*args, contact_pages=False, **kwargs):
        if contact_pages:
            return [{"url": WEBSITE + "careers", "html": "<p>Apply through our careers page.</p>"}]
        return [{"url": WEBSITE, "quote": "Cedar Labs develops infrastructure automation for incident investigation."}]

    monkeypatch.setattr("app.services.company_research.collect_pages", pages)
    monkeypatch.setattr("app.routers.contacts.collect_pages", pages)
    return store, search


def test_minimal_inputs_and_url_canonicalization(resources):
    store, _ = resources
    with TestClient(app, base_url="http://127.0.0.1") as client:
        response = client.post("/api/v1/investigations", json={"url": URL, "company": " Cedar Labs ", "stages": []})
        assert response.status_code == 202
        latest = client.get("/api/v1/investigations", params={"url": "https://www.wellfound.com/jobs/123-another-slug"}).json()
        assert latest["listing"] == "https://wellfound.com/jobs/123"
        assert latest["request"]["url"] == URL
        assert latest["request"]["role"] == ""
        assert latest["credits"] == latest["max_credits"] == 0
        pending = client.get("/api/v1/investigations/pending").json()
        assert pending[0]["id"] == latest["id"]
        assert set(pending[0]) == {"id", "status", "company", "role", "url"}
        assert store.companies()[0]["name"] == "Cedar Labs"
        assert client.post("/api/v1/investigations", json={"url": "https://wellfound.com/jobs", "company": "Cedar Labs"}).status_code == 422
        assert client.post("/api/v1/investigations", json={"url": URL, "company": "Cedar Labs", "website": "https://www.ycombinator.com/"}).status_code == 422


@pytest.mark.parametrize(("title", "expected"), [
    ("Backend Engineer Intern at Cedar Labs", "Possible corresponding vacancy"),
    ("Backend Engineer · Full-time", "Related engineering vacancy"),
    ("Product Manager", None),
])
def test_vacancy_matching_does_not_promote_similar_roles(title, expected):
    result = vacancy_match(hit(title, "jobs/123", "See role requirements."), COMPANY, request(["vacancy"]))
    assert (result["status"] if result else None) == expected
    assert vacancy_match(SearchHit(title, URL, "Restricted", now().isoformat()), COMPANY, request(["vacancy"])) is None
    assert vacancy_match(hit(title, "jobs/123", "This position is closed."), COMPANY, request(["vacancy"])) is None


def test_complete_run_reuses_company_and_budgeted_cache_with_hr_fallback(resources):
    store, search = resources
    store.profile(Profile(languages=["FastAPI"], projects=[Project(name="Incident tool", description="Infrastructure automation with FastAPI")]))
    company_id, *_ = store.upsert("manual", Candidate("cedar", "Cedar Labs", WEBSITE, "Cedar Labs builds incident investigation automation.", website=WEBSITE))
    service = Investigation(store)
    stages = ["identity", "vacancy", "research", "fit", "contacts", "outreach"]
    run, started = service.start(request(stages))
    assert started
    duplicate, started = service.start(request(stages))
    assert not started and duplicate["id"] == run["id"]
    asyncio.run(service.execute(run))
    persisted = service.get(run["id"])
    assert persisted["status"] == "completed", persisted["stages"]
    assert persisted["company_id"] == company_id
    assert persisted["vacancy"]["status"] == "Possible corresponding vacancy"
    assert persisted["fit"]["score"] > 0
    assert persisted["fit"]["projects"] == [{"name": "Incident tool"}]
    assert any(person["name"] == "Jordan Silva" for person in persisted["contacts"]["contacts"])
    assert any(item["value"] == "careers@cedarlabs.example.com" for item in persisted["contacts"]["channels"])
    assert "DO NOT RETAIN" not in str(persisted)
    assert 0 < len(search.queries) == persisted["credits"] <= persisted["max_credits"] == 6
    assert persisted["research"]["request_count"] == 0
    assert persisted["contacts"]["latest_run"]["ai_requests"] == 0
    count = len(search.queries)
    later, _ = service.start(request(stages))
    asyncio.run(service.execute(later))
    assert later["credits"] == 0
    assert len(search.queries) == count


def test_unconfirmed_library_identity_requires_choice_and_resume(resources):
    store, search = resources
    ids = [store.upsert("manual", Candidate(domain, "Cedar Labs", f"https://{domain}/",
           "Cedar Labs develops infrastructure automation.", website=f"https://{domain}/"))[0]
           for domain in ["cedar.example.com", "cedar-other.example.com"]]
    service = Investigation(store)
    run, _ = service.start(request(["identity", "vacancy"], website=None))
    asyncio.run(service.execute(run))
    assert run["status"] == "needs_review"
    assert {item["id"] for item in run["choices"]} == set(ids)
    assert not search.queries
    with pytest.raises(ValueError):
        service.start(run["request"], retry_id=run["id"], company_id="unrelated")
    retry, _ = service.start(run["request"], retry_id=run["id"], company_id=ids[0])
    asyncio.run(service.execute(retry))
    assert retry["company_id"] == ids[0]
    assert retry["credits"] <= retry["max_credits"] == 2
    assert retry["vacancy"]["status"] == "No independently located vacancy"


def test_partial_failure_cancel_and_retry_preserve_completed_stages(resources, monkeypatch):
    store, _ = resources
    service = Investigation(store)

    async def fail(*args):
        raise RuntimeError("synthetic fault")

    monkeypatch.setattr(service, "research", fail)
    run, _ = service.start(request(["identity", "vacancy", "research", "fit"]))
    asyncio.run(service.execute(run))
    assert run["stages"]["research"]["status"] == "failed"
    assert run["stages"]["fit"]["status"] == "partial"
    assert run["fit"]["score"] is None
    assert run["status"] == "partial"
    existing = run["vacancy"]
    retry, _ = service.start(run["request"], retry_id=run["id"])
    service.cancel(run["id"])
    asyncio.run(service.execute(retry))
    assert retry["status"] == "cancelled"
    assert retry["vacancy"] == existing
    assert retry["stages"]["vacancy"]["status"] == "completed"
    pending, _ = service.start(run["request"], retry_id=run["id"])
    service.recover()
    assert service.get(pending["id"])["status"] == "interrupted"


def test_jarwal_news_sanitized_replay_resolves_brand_and_stops_after_useful_channels(resources, monkeypatch):
    store, _ = resources
    brand = "https://jarwalnews.com/"
    parent = "https://jarwalgroup.com/"
    calls = []

    class JarwalFixture(SearchFixture):
        async def search(self, query, limit, limits, *, exclude_domains):
            self.queries.append(query)
            stamp = now().isoformat()
            if "official careers" in query:
                assert "site:jarwalnews.com" in query
                return [SearchHit("Unrelated agency recruiting", "https://agency.example.com/job", "Web Developer", stamp)]
            return [
                SearchHit("Jarwal Group | Businesses", parent, "Jarwal Group manages a portfolio of separate brands.", stamp),
                SearchHit("Jarwal News | Latest News", brand, "A collection of unrelated daily news headlines.", stamp),
                SearchHit("Personal developer portfolio", "https://developer.example.com/", "Personal projects.", stamp),
            ]

    async def pages(website, mode, *, contact_pages, diagnostics):
        calls.append(website)
        if website == parent:
            return [{"url": parent, "html": "<title>Jarwal Group</title><p>Corporate contact: contact@jarwalgroup.com</p>"},
                    {"url": parent + "about-us", "html": "<p>Founder: Ajay Kumar Jarwal</p>"}]
        assert website == brand
        return [{"url": brand, "html": "<title>Jarwal News | Latest News</title><p>Today's unrelated headlines.</p>"},
                {"url": brand + "publisher-information/", "html": """<p>Jarwal News is an independent news publication.</p>
                    <p>Parent organization: <a href="https://jarwalgroup.com/">Jarwal Group</a></p>
                    <p>Newsroom: <a href="mailto:news@jarwal.in">Newsroom email</a></p>
                    <p>Corporate contact: <a href="mailto:contact@jarwalgroup.com">General corporate contact</a></p>
                    <p>Privacy: <a href="mailto:privacy@jarwalnews.com">Privacy email</a></p>"""}]

    search = JarwalFixture()
    monkeypatch.setattr(company_grounding, "configured_providers", lambda: {"tavily": search})
    monkeypatch.setattr(opportunity_investigation, "collect_pages", pages)
    service = Investigation(store)
    run, _ = service.start(request(["identity", "vacancy", "research", "fit", "contacts", "outreach"],
                                   company="Jarwal News", role="Web Developer", website=None))
    asyncio.run(service.execute(run))
    assert run["company"]["website"] == brand
    assert run["identity_evidence"]["url"] == brand
    assert run["vacancy"]["status"] == "No independently located vacancy"
    assert run["fit"]["score"] is None
    assert run["credits"] == len(search.queries) == 2 < run["max_credits"]
    assert calls == [brand, parent]
    assert run["contacts"]["contacts"] == []
    assert {item["value"]: item["kind"] for item in run["contacts"]["channels"]} == {
        "news@jarwal.in": "Editorial email", "privacy@jarwalnews.com": "Legal or grievance email"}
    assert run["parents"][0]["contacts"][0]["name"] == "Ajay Kumar Jarwal"
    assert run["parents"][0]["channels"][0]["value"] == "contact@jarwalgroup.com"
    assert run["parents"][0]["channels"][0]["kind"] == "Company email"
    assert "Rejected" in run["source_decisions"]["https://developer.example.com/"]
    assert run["search_diagnostics"][0]["results"] == 3
    assert "publisher-information" in str(run["official_diagnostics"])


def test_explicit_domain_move_preserves_company_id_and_records_provenance(resources, monkeypatch):
    store, search = resources
    old, new = "https://cedarlabs.example.com/", "https://newcedar.example.org/"
    company_id, *_ = store.upsert("manual", Candidate("cedar", "Cedar Labs", listing_identity(URL),
        "Cedar Labs builds business tools.", website=old))

    async def pages(website, *args, **kwargs):
        if website == old:
            return [{"url": old, "html": '<title>Cedar Labs</title><p>Our new official website is '
                     '<a href="https://newcedar.example.org/">newcedar.example.org</a></p>'}]
        assert website == new
        return [{"url": new, "html": "<title>Cedar Labs | Homepage</title><p>Cedar Labs builds business tools.</p>"}]

    monkeypatch.setattr(opportunity_investigation, "collect_pages", pages)
    service = Investigation(store)
    run, _ = service.start(request(["identity"], website=None))
    asyncio.run(service.execute(run))
    assert run["company_id"] == company_id
    assert run["company"]["website"] == new
    assert run["identity_evidence"]["previous_website"] == old
    assert store.companies(company_id)[0]["previous_websites"] == [old]
    assert not search.queries


def test_shared_budget_exhaustion_still_checks_pages_and_keeps_partial_results(resources, monkeypatch):
    store, search = resources
    service = Investigation(store)
    run, _ = service.start(request(["identity", "vacancy", "research", "fit", "contacts"]))
    run["max_credits"] = 1
    asyncio.run(service.execute(run))
    assert len(search.queries) == run["credits"] == 1
    assert run["company"]["website"] == WEBSITE
    assert run["research"]["evidence"]
    assert run["contacts"]["contacts"] == []
    assert "allowance exhausted" in run["stages"]["contacts"]["detail"]
