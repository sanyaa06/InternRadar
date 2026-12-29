from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from fastapi import FastAPI

from app.routers import discovery
from app.services.daily_radar import RadarSettings, RadarStore, TrackerSignal, schedule, select_shortlist
from app.services.discovery import DiscoveryStore
from app.services.discovery_sources import Candidate
from app.services.research_profile import CareerDetails, Profile


@pytest.fixture
def setup(tmp_path, monkeypatch):
    store = DiscoveryStore(tmp_path / "radar.sqlite")
    store.initialize()
    monkeypatch.setattr(discovery, "store", store)
    monkeypatch.setenv("DAILY_RADAR_ENGINE", "legacy")
    app = FastAPI()
    app.include_router(discovery.router)
    return store, TestClient(app, base_url="http://localhost")


def company(store, name="Example Labs", stage="Seed", host="example.com", published=None):
    return store.upsert("manual", Candidate(
        name, name, f"https://{host}/about",
        f"{name} offers unified API integrations for developers. We are hiring backend interns.",
        f"https://{host}/", "Oslo", stage, 12, published=published,
    ))[0]


def test_categories_are_evidence_based_and_overrides_survive_updates(setup):
    store, client = setup
    identifier = company(store)
    assert store.companies(identifier)[0]["category"] == "Startup"
    unknown = company(store, "Mature Labs", None, "mature.example.com")
    assert store.companies(unknown)[0]["category"] == "Unknown"
    response = client.put(f"/api/v1/discovery/companies/{identifier}/category", json={"category": "Scale-up"})
    assert response.json()["category"] == "Scale-up"
    company(store)
    listing = client.get("/api/v1/discovery/companies", params={"category": "Scale-up"}).json()
    assert listing["category_counts"] == {"Scale-up": 1, "Unknown": 1}
    assert [row["id"] for row in listing["items"]] == [identifier]
    assert client.put(f"/api/v1/discovery/companies/{identifier}/category", json={"category": None}).json()["category"] == "Startup"


def test_selection_personalizes_and_respects_novelty_dismissal_and_duplicate_identity(setup):
    store, _ = setup
    instant = datetime.now(timezone.utc)
    profile = Profile(roles=["Backend engineer"], career=CareerDetails(interests=["API"], cities=["Oslo"]))
    store.profile(profile)
    first = company(store, published=instant.isoformat())
    company(store, host="duplicate.example.com", published=instant.isoformat())
    dismiss = company(store, "Other Labs", host="other.example.com", published=instant.isoformat())
    store.mark(dismiss, "dismissed", True)
    rows = store.companies()
    result = select_shortlist(rows, [], RadarSettings(), instant, profile)
    assert len(result) == 1
    assert "Oslo" in result[0]["reason"]
    assert result[0]["confirmed_internship"]
    contacted = [TrackerSignal(company="Example Labs", startup_id=first, contacted_at=instant.isoformat())]
    assert select_shortlist(rows, contacted, RadarSettings(), instant, profile) == []
    contacted[0].contacted_at = (instant - timedelta(days=3)).isoformat()
    result = select_shortlist(rows, contacted, RadarSettings(), instant, profile)
    assert len(result) == 1 and "New activity" in result[0]["reason"]


@pytest.mark.asyncio
async def test_scheduled_catchup_runs_once_and_refresh_shares_cost(setup, monkeypatch):
    store, _ = setup
    radar = RadarStore(store)
    config = RadarSettings(enabled=True, time="09:00")
    radar.config(config)
    instant = datetime(2026, 5, 12, 18, tzinfo=timezone.utc)
    monkeypatch.setattr(discovery, "now", lambda: instant)
    calls = []

    async def execute(run, *, options, radar_budget):
        available, charge = radar_budget
        for _ in range(5):
            if available():
                assert charge()
                calls.append("Tavily")
        run["status"] = "completed"
        store.update_run(run)

    monkeypatch.setattr(discovery, "execute", execute)
    assert not schedule(config, instant.replace(hour=7))[1]
    await discovery.scheduled_radar()
    await discovery.scheduled_radar()
    day = instant.date().isoformat()
    assert radar.read(day)["recommendations"] == []
    assert radar.read(day)["status"] == "completed"
    assert calls == ["Tavily"] * 3
    assert not radar.claim(day, instant, "generate")
    assert radar.claim(day, instant, "refresh")
    await discovery.generate_radar(radar, config, day)
    assert radar.read(day)["tavily_credits"] == 3
    assert calls == ["Tavily"] * 3


def test_contribution_is_on_demand_grounded_cached_and_local(setup):
    store, client = setup
    identifier = company(store)
    store.profile(Profile(career=CareerDetails(skills=["API", "Rust"])))
    assert client.get("/api/v1/discovery/daily-radar").json()["shortlist"] is None
    url = f"/api/v1/discovery/companies/{identifier}/contribution"
    report = client.post(url).json()
    assert report["cached"] is False
    assert report["facts"]
    assert report["suggestions"]
    assert report["skills"] == ["API"]
    assert "speculative outreach" in report["outreach"]
    assert client.post(url).json()["cached"] is True


@pytest.mark.asyncio
async def test_scheduler_can_catch_up_yesterday_before_todays_time(setup, monkeypatch):
    store, _ = setup
    radar = RadarStore(store)
    instant = datetime(2026, 5, 12, 7, tzinfo=timezone.utc)
    radar.config(RadarSettings(enabled=True), instant - timedelta(days=2))
    monkeypatch.setattr(discovery, "now", lambda: instant)

    async def generate(radar, config, day):
        radar.finish(day, instant, "completed", [])

    monkeypatch.setattr(discovery, "generate_radar", generate)
    await discovery.scheduled_radar()
    assert radar.read("2026-05-11")["status"] == "completed"
    assert radar.read("2026-05-12") is None


def test_shortlist_limits_one_listicle_without_filtering_unknown_maturity(setup):
    store, _ = setup
    instant = datetime.now(timezone.utc)
    for name in ("Field Notes", "Relay Tools", "Queue Watch"):
        company(store, name, stage=None, host=f"{name.replace(' ', '').lower()}.example.com")
    rows = store.companies()
    for row in rows[:2]:
        row.update(source_title="Top Software Startups", source_url="https://publisher.example.com/top-startups")
    shortlist = select_shortlist(rows, [], RadarSettings(), instant, Profile())
    assert len(shortlist) == 2
    assert all(row["maturity"] == "unknown" for row in shortlist)
    assert sum(row["source_url"] == "https://publisher.example.com/top-startups" for row in shortlist) == 1
