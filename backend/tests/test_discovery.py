import asyncio
import os
import sqlite3
import time
from datetime import timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routers import discovery
from app.services import company_research
from app.services.discovery import DiscoveryStore, Preferences, now
from app.services.discovery_sources import Candidate, FetchLimits, ShowHN, public_link
from app.services.discovery_catalog import CATALOG, FEED, CatalogSearch, FundingRSS, catalog_candidates, generate_queries, retrieve
import json


@pytest.fixture
def store(tmp_path, monkeypatch):
    database = DiscoveryStore(str(tmp_path / "discovery.sqlite3"))
    database.initialize()
    monkeypatch.setattr(discovery, "store", database)
    return database


def story(item_id=1, **kwargs):
    return {"id": item_id, "type": "story", "time": int(time.time()), "title": "Show HN: Cedar – Backend tools for teams",
            "url": "https://cedar.example/", **kwargs}


def test_adapter_documented_paths_spacing_and_partial_failure():
    calls = []

    def respond(request):
        calls.append((request.url.path, time.monotonic()))
        if request.url.path == "/v0/showstories.json":
            return httpx.Response(200, json=[1, 2, 3])
        if request.url.path == "/v0/item/1.json":
            return httpx.Response(200, json=story())
        if request.url.path == "/v0/item/2.json":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1/private"})
        raise AssertionError("Document limit should prevent this request")

    adapter = ShowHN(FetchLimits(documents=2, spacing=0.025), httpx.MockTransport(respond))
    items, failures = asyncio.run(adapter.scan())
    assert failures == 1 and len(items) == 1
    assert items[0].name == "Cedar"
    assert all(b[1] - a[1] >= 0.02 for a, b in zip(calls, calls[1:]))
    assert len(calls) == 3


@pytest.mark.parametrize("value", ["http://127.0.0.1", "file:///etc/passwd", "http://[::1]/",
                                      "https://user:pass@example.com", "https://private.local:81", "https://foo.internal"])
def test_rejects_unsafe_links(value):
    with pytest.raises(ValueError):
        public_link(value)


def test_identity_and_evidence_history(store):
    first = Candidate("one", "Cedar", "https://news.example/one", "Backend tools", "https://www.cedar.example")
    second = Candidate("two", "New Cedar", "https://news.example/two", "We raised seed funding", "https://cedar.example")
    id_, created, _, _ = store.upsert("manual", first)
    assert created
    assert store.upsert("another", second)[0] == id_
    similar = Candidate("three", "New Cedar", "https://news.example/three", "Independent company", "https://different.example")
    assert store.upsert("manual", similar)[0] != id_
    company = store.companies(id_)[0]
    assert company["name"] == "Cedar"
    assert company["aliases"] == ["New Cedar"]
    assert {"Backend tools", "We raised seed funding"} <= {item["excerpt"] for item in company["evidence"]}
    assert company["signals"][0]["opening"] is False
    assert company["confirmed_internship"] is False
    assert "size" in company["missing"]


def test_signal_freshness_and_ranking(store):
    store.preferences(Preferences(interests=["backend"], locations=["Bengaluru"]))
    today = now().isoformat()
    old = (now() - timedelta(days=90)).isoformat()
    candidate = Candidate("one", "Cedar", "https://news.example/one", "We are hiring backend interns.", "https://cedar.example",
                          "Bengaluru", "Seed", 10, published=today)
    id_, *_ = store.upsert("manual", candidate)
    lead = store.companies(id_)[0]
    assert lead["confirmed_internship"] is True
    assert lead["components"] == {"technical": 35, "signals": 100, "stage_size": 100, "location": 100, "freshness": 100}
    assert lead["score"] == 77
    outdated = Candidate("old", "Old Cedar", "https://news.example/old", candidate.excerpt, published=old)
    stale_id, *_ = store.upsert("manual", outdated)
    assert store.companies(stale_id)[0]["signals"][0]["freshness"] == "stale"
    assert store.companies(stale_id)[0]["confirmed_internship"] is False
    store.preferences(Preferences(opportunities=["Speculative engineering outreach"]))
    assert store.companies(id_)[0]["components"]["signals"] == 0


def test_runs_overlap_progress_and_source_failure(store, monkeypatch):
    class Source:
        async def scan(self):
            return [ShowHN.parse(story())], 1

    first = discovery.start()
    with pytest.raises(sqlite3.IntegrityError):
        store.new_run()
    asyncio.run(discovery.execute(first, Source()))
    run = store.runs(first["id"])[0]
    assert run["processed"] == run["discovered"] == run["signals"] == 1
    assert run["status"] == "partial"
    assert next(item for item in store.source_status() if item["id"] == "show-hn")["last_error"]
    with pytest.raises(discovery.HTTPException) as error:
        discovery.start()
    assert error.value.status_code == 429


def test_api_preferences_manual_import_watchlist_and_dismissal(store):
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.post("/api/v1/discovery/scan", headers={"Origin": "https://example.com"}).status_code == 403
        preferences = client.get("/api/v1/discovery/preferences").json()
        assert not preferences["scheduled"]
        preferences["locations"] = ["Pune"]
        assert client.put("/api/v1/discovery/preferences", json=preferences).status_code == 200
        response = client.post("/api/v1/discovery/companies/import", json={
            "name": "Cedar", "source_url": "https://news.example/company", "excerpt": "We build automation tools.",
            "location": "Pune",
        })
        assert response.status_code == 201
        company_id = response.json()["id"]
        second = client.post("/api/v1/discovery/companies/import", json={
            "name": " cedar ", "source_url": "https://directory.example/cedar", "excerpt": "Cedar is listed in this directory.",
            "website": "https://cedar.example", "founder": "A. Founder",
        })
        assert second.status_code == 201
        assert second.json()["id"] == company_id
        assert second.json()["created"] is False
        assert second.json()["founder"] == "A. Founder"
        assert second.json()["domain"] == "cedar.example"
        sources = client.get(f"/api/v1/discovery/companies/{company_id}").json()["evidence"]
        assert {item["url"] for item in sources} >= {"https://news.example/company", "https://directory.example/cedar"}
        base = f"/api/v1/discovery/companies/{company_id}"
        assert client.post(base + "/watchlist", json={"enabled": True}).json()["watchlist"]
        assert client.get("/api/v1/discovery/companies?watchlist=true&location=Pune").json()["total"] == 1
        assert client.put(base + "/notes", json={"notes": "Follow up later"}).json()["notes"] == "Follow up later"
        assert client.post(base + "/dismiss", json={"enabled": True}).json()["dismissed"]
        assert client.get("/api/v1/discovery/companies").json()["total"] == 0
        assert client.get("/api/v1/discovery/companies?dismissed=true").json()["total"] == 1


CATALOG_FIXTURE = {"companies": [
    {"name": "Cedar", "url": "https://aipost.in/companies/cedar/", "summary": "A Bengaluru-based document automation product.",
     "facts": {"stage": [{"value": "Seed", "quote": "We closed a seed round.", "source": {"url": "https://cedar.example/news"}}]}},
    {"name": "Oak", "url": "https://aipost.in/companies/oak/", "summary": "A Pune-based document automation product."},
    {"name": "Unsourced", "summary": "AI-generated company name"},
]}
RSS_FIXTURE = b"""<rss version="2.0"><channel><item><title>Cedar raises $3 million in seed funding</title>
<link>https://aipost.in/news/cedar-raises/</link><pubDate>Sat, 26 Dec 2026 04:42:52 GMT</pubDate>
</item><item><title>Unsourced raises $30 million</title><link>https://aipost.in/news/unknown/</link>
</item></channel></rss>"""


def test_targeted_query_and_event_evidence():
    prefs = Preferences(locations=["Bengaluru"], interests=["document automation", "fintech"])
    queries = generate_queries(prefs, covered=["document automation"], recent=["fintech funding"])
    assert queries[0].startswith("fintech startups Bengaluru")
    assert str(now().year) in queries[0] and "50 employees" in queries[0]
    catalog = catalog_candidates(CATALOG_FIXTURE)
    results = CatalogSearch(catalog).search("Bengaluru document automation India", 10, set())
    assert [candidate.name for candidate in results] == ["Cedar"]
    assert catalog_candidates({"companies": [{"name": "Charity", "url": "https://aipost.in/companies/charity/",
                                               "summary": "A nonprofit creating document tools."}]}) == []
    events = FundingRSS.parse(RSS_FIXTURE, catalog, 20)
    assert len(events) == 1 and events[0].key == results[0].key
    assert ("Reported funding amount", "https://aipost.in/news/cedar-raises/", "$3 million") in events[0].field_evidence
    with pytest.raises(ValueError):
        FundingRSS.parse(b'<!DOCTYPE rss [<!ENTITY external SYSTEM "file:///etc/passwd">]><rss/>', catalog, 10)


def test_multichannel_cache_identity_and_free_only_budget(store, monkeypatch):
    requests = []

    async def fetch(path, limit, timeout):
        requests.append(path)
        return json.dumps(CATALOG_FIXTURE).encode() if path == CATALOG else RSS_FIXTURE

    def forbidden(*args, **kwargs):
        raise AssertionError("Unverified Gemini account must remain disabled")

    monkeypatch.setattr(discovery, "retrieve", fetch)
    monkeypatch.delenv("INTERNRADAR_DISCOVERY_UNBILLED_GEMINI", raising=False)
    monkeypatch.setattr(company_research.ResearchService, "run", forbidden)
    store.preferences(Preferences(ai_budget=5))
    options = discovery.ScanOptions(mode="balanced", channels=["search", "event", "directory"], query="Bengaluru document automation")
    first = store.new_run()
    asyncio.run(discovery.execute(first, options=options))
    assert first["status"] == "completed" and first["ai_requests"] == 0
    companies = store.companies()
    cedar = next(company for company in companies if company["name"] == "Cedar")
    assert set(cedar["sources"]) >= {"aipost-search", "aipost-funding"}
    assert not cedar["confirmed_internship"]
    assert [signal["kind"] for signal in cedar["signals"]] == ["Funding announcement"]
    second = store.new_run()
    asyncio.run(discovery.execute(second, options=options))
    assert requests == [CATALOG, FEED]
    assert second["cache_hits"] == 3 and second["downloads"] == 0
    assert store.queries()[0]["status"] == "cached"


def test_scan_mode_and_zero_search_budget(store, monkeypatch):
    async def fetch(path, limit, timeout):
        pytest.fail("A zero-search quick scan should not fetch the catalog")

    monkeypatch.setattr(discovery, "retrieve", fetch)
    store.preferences(Preferences(search_budget=0))
    run = store.new_run()
    asyncio.run(discovery.execute(run, options=discovery.ScanOptions(mode="quick", channels=["search", "event"])))
    assert list(run["channels"]) == ["search"]
    assert run["searches"] == 0 and store.queries() == []
    assert run["channels"]["search"]["status"] == "budget-exhausted"


@pytest.mark.skipif(os.getenv("INTERNRADAR_RUN_LIVE_DISCOVERY") != "1", reason="opt-in public catalog smoke test")
def test_live_targeted_catalog_and_rss(store, monkeypatch):
    monkeypatch.delenv("INTERNRADAR_DISCOVERY_UNBILLED_GEMINI", raising=False)
    options = discovery.ScanOptions(mode="balanced", channels=["search", "event", "directory"],
                                    query="Bengaluru document automation startups India")
    first = store.new_run()
    asyncio.run(discovery.execute(first, options=options))
    assert first["status"] == "completed" and first["ai_requests"] == 0
    assert first["channels"]["search"]["candidates"] > 0
    companies = store.companies()
    assert first["downloads"] == 2 and companies
    print(f"Live discovery: {len(companies)} company leads, {sum(bool(item.get('location')) for item in companies)} "
          f"with sourced locations, {first['channels']['search']['candidates']} targeted catalog results, "
          f"{first['signals']} new signals, {first['ai_requests']} Gemini calls.")
    second = store.new_run()
    asyncio.run(discovery.execute(second, options=options))
    assert second["downloads"] == 0 and second["cache_hits"] == 3 and second["discovered"] == 0


def test_guarded_retrieval_and_bulk_preview(store):
    transport = httpx.MockTransport(lambda request: httpx.Response(302, headers={"Location": "http://127.0.0.1/"}))
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(retrieve(CATALOG, 100_000, 2, transport=transport))
    with pytest.raises(ValueError):
        asyncio.run(retrieve("http://127.0.0.1/", 100_000, 2, transport=transport))
    with TestClient(app, base_url="http://127.0.0.1") as client:
        base = "/api/v1/discovery/companies/import"
        preview = client.post(base + "/preview", json={"format": "csv", "content":
            "name,source_url,excerpt\nCedar,https://news.example/cedar,A real sourced excerpt.\nUnsafe,http://127.0.0.1,A real sourced excerpt.\n"}).json()
        assert preview["errors"][0]["fields"] == ["source_url"]
        assert store.companies() == []
        assert client.post(base + "/batch", json={"records": preview["records"]}).json()["companies"] == 1


@pytest.mark.skipif(os.getenv("INTERNRADAR_RUN_LIVE_DISCOVERY") != "1", reason="opt-in public API smoke test")
def test_live_show_hn(store):
    run = store.new_run()
    asyncio.run(discovery.execute(run, ShowHN(FetchLimits(documents=18))))
    assert run["status"] == "completed"
    assert run["sources"] == ["show-hn"]
    for company in store.companies():
        assert company["source_url"].startswith("https://news.ycombinator.com/item?id=")
        assert company["evidence"] and not company["confirmed_internship"]
