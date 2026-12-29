from datetime import datetime, timedelta, timezone

import httpx
import pytest

from app.services.company_relationships import CompanyRelationship
from app.services.daily_radar import RadarSettings, RadarStore, select_shortlist
from app.services.discovery import DiscoveryStore
from app.services.discovery_catalog import FundingRSS
from app.services.discovery_sources import Candidate
from app.services.job_boards import BoardStore, PublicBoardAdapter, board_reference, normalize
from app.services.research_profile import CareerDetails, Profile


@pytest.fixture
def store(tmp_path):
    database = DiscoveryStore(tmp_path / "discovery.sqlite")
    database.initialize()
    return database


def add(store, name, source="manual", city="Bengaluru", industry="Developer tools"):
    slug = name.casefold().replace(" ", "-")
    return store.upsert(source, Candidate(slug, name, f"https://{slug}.example.com/about",
                                          f"{name} builds unified API integrations for developers.",
                                          f"https://{slug}.example.com", city, "Seed", industry=industry))[0]


@pytest.mark.parametrize("url", [
    "https://disallowed.example.com/demo", "https://jobs.lever.co/demo/job", "https://jobs.lever.co/demo?host=other",
    "http://jobs.ashbyhq.com/demo", "https://jobs.lever.co.evil.example.com/demo",
])
def test_job_board_access_requires_documented_host_and_board_url(url):
    with pytest.raises(ValueError):
        board_reference(url)


@pytest.mark.parametrize(("url", "payload"), [
    ("https://boards.greenhouse.io/demo", {"jobs": [{"title": "Backend Intern", "id": 4, "absolute_url": "https://board.example.com/job"}]}),
    ("https://jobs.lever.co/demo", [{"text": "Backend Intern", "hostedUrl": "https://jobs.lever.co/demo/123"}]),
    ("https://jobs.ashbyhq.com/demo", {"jobs": [{"title": "Backend Intern", "jobUrl": "https://jobs.ashbyhq.com/demo/123", "isListed": True}]}),
])
def test_normalizes_published_internship_on_known_board(url, payload):
    jobs, counts = normalize(board_reference(url), payload)
    assert counts["accepted"] == 1
    assert jobs[0]["kind"] == "Active advertised internship"


@pytest.mark.asyncio
async def test_board_incremental_refresh_reuses_etag_and_expires_closed_jobs(store):
    company = add(store, "Demo")
    boards = BoardStore(store)
    boards.register(company, board_reference("https://jobs.lever.co/demo"))
    start = datetime.now(timezone.utc)
    requests = []

    def respond(request):
        requests.append(request)
        assert request.method == "GET"
        assert request.url.host == "api.lever.co"
        if len(requests) == 2:
            assert request.headers["if-none-match"] == '"board-v1"'
            return httpx.Response(304)
        if len(requests) == 3:
            return httpx.Response(200, json=[])
        return httpx.Response(200, headers={"ETag": '"board-v1"'}, json=[
            {"text": "Backend engineer", "categories": {"commitment": "Full-time"},
             "hostedUrl": "https://jobs.lever.co/demo/123"},
            {"text": "Other job", "hostedUrl": "https://jobs.lever.co/other/456"},
        ])

    def adapter(board):
        return PublicBoardAdapter(board, transport=httpx.MockTransport(respond))

    first = await boards.refresh(company, start, adapter)
    assert first == {"retrieved": 2, "accepted": 1, "duplicates": 0, "rejected": 1, "omitted": 0, "requests": 1}
    record = store.companies(company)[0]
    assert record["board_hiring"]["status"] == "Active full-time engineering role"
    assert not record["confirmed_internship"]
    assert (await boards.refresh(company, start + timedelta(hours=2), adapter))["requests"] == 0
    assert (await boards.refresh(company, start + timedelta(hours=13), adapter))["cache_hits"] == 1
    await boards.refresh(company, start + timedelta(hours=26), adapter)
    assert store.companies(company)[0]["board_hiring"]["status"] == "Historical hiring evidence"
    assert len(requests) == 3


def test_grant_is_distinct_from_funding_and_relationships_merge(store):
    cid = add(store, "Demo", source="aipost-search")
    board = CompanyRelationship(kind="Investor", name="Sample Capital", source_url="https://sample.example.com/portfolio",
                                excerpt="Sample Capital lists Demo in its portfolio.")
    accelerator = CompanyRelationship(kind="Accelerator", name="Example Cohort", source_url="https://cohort.example.com/startups",
                                      excerpt="Demo participated in the Example Cohort.")
    store.add_relationship(cid, board)
    store.add_relationship(cid, accelerator)
    item = Candidate("demo", "Demo", "https://aipost.in/companies/demo/",
                     "Demo builds unified API integrations.", "https://demo.example.com")
    feed = b"""<rss><channel><item><title>Demo wins a prototype grant</title>
    <link>https://aipost.in/news/demo-grant/</link></item></channel></rss>"""
    match, = FundingRSS.parse(feed, [item], 5, grants=True)
    identifier, created, _, _ = store.upsert("aipost-grants", match)
    assert cid == identifier and not created
    record = store.companies(cid)[0]
    assert record["stage"] == "Seed"
    assert {item["kind"] for item in record["relationships"]} == {"Investor", "Accelerator"}
    assert {"aipost-search", "aipost-grants"} == set(record["sources"])
    assert {item["kind"] for item in record["signals"]} == {"Grant award"}


def test_radar_history_cooldown_india_location_and_soft_diversity(store):
    names = ["Apex", "Birch", "Cedar"]
    for name in names:
        add(store, name, "aipost-search" if name != "Cedar" else "manual",
            industry="Developer tools" if name != "Cedar" else "SaaS")
    profile = Profile(career=CareerDetails(countries=["India"], interests=["API"]))
    store.profile(profile)
    instant = datetime.now(timezone.utc)
    rows = store.companies()
    radar = RadarStore(store)
    assert all(row["components"]["location"] == 100 for row in rows)
    settings = RadarSettings(diversity_weight=10)
    first = select_shortlist(rows, [], settings, instant, profile)
    assert [row["name"] for row in first][:2] == ["Apex", "Cedar"]
    date = instant.date().isoformat()
    radar.claim(date, instant, "generate")
    radar.finish(date, instant, "completed", first)
    history = radar.history((instant.date() + timedelta(days=1)).isoformat(), 21)
    assert select_shortlist(rows, [], settings, instant, profile, history) == []
    rows[0]["signals"] = [{"kind": "Grant award", "freshness": "fresh", "published": (instant + timedelta(days=1)).isoformat()}]
    assert len(select_shortlist(rows, [], settings, instant, profile, history)) == 1


def test_restricted_news_sources_are_not_ingested_by_web_discovery():
    from app.services.discovery_search import restricted_publisher

    assert restricted_publisher("https://www.entrackr.com/article")
    assert restricted_publisher("https://inc42.com/sample")
    assert restricted_publisher("https://stories.yourstory.com/sample")
    assert not restricted_publisher("https://yourstory.com.example.com/sample")


@pytest.mark.asyncio
async def test_incremental_source_switch_and_board_diagnostics(store, monkeypatch):
    from app.routers import discovery

    monkeypatch.setattr(discovery, "store", store)
    company = add(store, "Demo")
    BoardStore(store).register(company, board_reference("https://jobs.lever.co/demo"))
    calls = []

    async def refresh(_self, company_id, _instant):
        calls.append(company_id)
        return {"requests": 1, "retrieved": 3, "accepted": 1, "duplicates": 1, "rejected": 1}

    monkeypatch.setattr(BoardStore, "refresh", refresh)
    run = store.new_run()
    run.update(channels={}, sources=[])
    await discovery.refresh_known_boards(run, store.source_choices())
    assert calls == []
    store.set_source_choice("lever", True)
    await discovery.refresh_known_boards(run, store.source_choices())
    store.update_run(run)
    assert calls == [company]
    lever = next(item for item in discovery.source_management() if item["id"] == "lever")
    assert lever["enabled"]
    assert lever["diagnostics"]["accepted"] == lever["diagnostics"]["duplicates"] == 1
    assert lever["credits"] == 0
    assert run["ai_requests"] == 0
