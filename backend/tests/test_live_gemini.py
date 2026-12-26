import os
import asyncio
import pytest

from app.schemas.opportunity import AnalyzeRequest
from app.services.extraction import ExtractionService
from app.config import settings


@pytest.mark.live
@pytest.mark.skipif(
    os.getenv("INTERNRADAR_RUN_LIVE_AI") != "1" or not settings.gemini_api_key,
    reason="requires INTERNRADAR_RUN_LIVE_AI=1 and GEMINI_API_KEY",
)
@pytest.mark.parametrize("post,roles", [
    ("Company: Cedar Labs\nRoles: Full Stack Developer Intern, Data Science Intern, AI Developer Intern, HR Intern, Business Development Executive Intern, Digital Marketing Intern. Apply by email at internships@example.com.", 6),
    ("Role: Junior Web Developer Intern\nRemote. Starts immediately. Understanding of React.js / Angular / Vue.js (any one). GitHub will be a plus.", 1),
    ("Company: Example i-Tech Pvt. Ltd.\nRole: Python Data Science Intern\nLocation: Hyderabad. Unpaid. Apply through Google Forms.", 1),
])
def test_live_gemini_smoke(post, roles):
    response = asyncio.run(ExtractionService().analyze(AnalyzeRequest(
        raw_post_text=post, force=True,
    )))
    assert response.provider == "gemini"
    assert len(response.structured.role_titles) == roles
