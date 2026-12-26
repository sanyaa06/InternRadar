import pytest


@pytest.fixture(autouse=True)
def disable_live_discovery_search(monkeypatch):
    """A developer's backend .env must never enable real search in pytest."""
    monkeypatch.setenv("INTERNRADAR_TAVILY_FREE_ONLY", "0")
    monkeypatch.setenv("INTERNRADAR_GDELT_ENABLED", "0")
