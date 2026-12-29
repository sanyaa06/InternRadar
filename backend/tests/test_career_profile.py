import pytest
from pydantic import ValidationError

from app.services.discovery import DiscoveryStore
from app.services.research_profile import CareerDetails, Profile, Project


def test_setup_progress_is_local_and_survives_reopen(tmp_path):
    path = tmp_path / "setup.sqlite"
    store = DiscoveryStore(path)
    store.initialize()
    profile, revision, existing = store.career_snapshot()
    assert not existing
    assert profile.career.onboarding_status == "new"
    profile.career.onboarding_status = "in_progress"
    profile.career.current_step = 3
    profile.career.stage = "Student"
    store.career_snapshot(profile, revision)

    store = DiscoveryStore(path)
    store.initialize()
    profile, revision, _ = store.career_snapshot()
    assert profile.career.current_step == 3
    assert profile.career.stage == "Student"
    assert profile.career.email == ""
    profile.career.onboarding_status = "completed"
    profile.career.current_step = 4
    saved, _, _ = store.career_snapshot(profile, revision)
    assert saved.career.completed_at
    with pytest.raises(ValueError, match="another window"):
        store.career_snapshot(profile, revision)


def test_legacy_profile_migration_and_updates_preserve_prior_fields(tmp_path):
    store = DiscoveryStore(tmp_path / "existing.sqlite")
    store.initialize()
    store.profile(Profile(languages=["Python"], frameworks=["FastAPI"],
                          projects=[Project(name="Ledger"), Project(name="Catalog")],
                          locations=["Oslo"], research_excerpt="Approved text"))
    profile, revision, existing = store.career_snapshot()
    assert existing
    assert profile.career.skills == ["Python", "FastAPI"]
    assert profile.career.cities == ["Oslo"]
    assert [project.name for project in profile.projects] == ["Ledger", "Catalog"]
    assert profile.research_excerpt == "Approved text"
    profile.career.full_name = "Casey Example"
    store.career_snapshot(profile, revision)
    store.profile(Profile.model_validate(store.profile().model_dump(exclude={"career"})))
    assert store.profile().career.full_name == "Casey Example"


@pytest.mark.parametrize("fields", [
    {"email": "invalid"}, {"github": "javascript:alert(1)"}, {"current_step": 5},
    {"experience": [{"start": "2026-02-01", "end": "2026-01-01"}]},
])
def test_invalid_career_values(fields):
    with pytest.raises(ValidationError):
        CareerDetails(**fields)


def test_duplicate_skills_and_limited_setup(tmp_path):
    store = DiscoveryStore(tmp_path / "limited.sqlite")
    store.initialize()
    profile, revision, _ = store.career_snapshot()
    profile.career = CareerDetails(skills=[" SQL ", "sql", "Python"], onboarding_status="limited")
    store.career_snapshot(profile, revision)
    saved, _, _ = store.career_snapshot()
    assert saved.career.skills == ["SQL", "Python"]
    assert saved.career.onboarding_status == "limited"
    assert saved.career.completed_at is None
