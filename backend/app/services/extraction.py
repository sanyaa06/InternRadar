import asyncio

from app.config import settings
from app.prompts.opportunity_extraction import PROMPT_VERSION, build_prompt
from app.providers.base import AIProvider
from app.providers.gemini import GeminiProvider
from app.schemas.opportunity import AnalyzeRequest, AnalyzeResponse, Confidence, StructuredExtraction
from app.services.cache import ResponseCache
from app.services.validation import validate_and_sanitize


SCHEMA_VERSION = "phase2c-v1"


def warning_details(warnings: list[str]) -> list[dict]:
    return [{"message": message, "severity": (
        "info" if "application URL" in message or "technical_domains" in message
        else "warning" if any(term in message for term in ("role", "hiring_company", "conflict", "application email"))
        else "info"
    )} for message in warnings]


class ExtractionService:
    def __init__(self, provider: AIProvider | None = None, cache: ResponseCache | None = None) -> None:
        self.provider = provider or GeminiProvider()
        self.cache = cache or ResponseCache(settings.cache_db)
        self._inflight: dict[str, asyncio.Task[dict]] = {}
        self._provider_semaphore = asyncio.Semaphore(2)

    def readiness(self) -> dict:
        return {
            "ready": True,
            "ai_configured": bool(settings.gemini_api_key),
            "provider": self.provider.name,
            "model": self.provider.model,
        }

    async def analyze(self, request: AnalyzeRequest) -> AnalyzeResponse:
        normalized = {
            "raw_post_text": request.raw_post_text.strip(),
            "author_metadata": request.author_metadata or {},
            "company_metadata": request.company_metadata or {},
            "original_permalink": request.original_permalink or "",
            "captured_application_links": sorted(set(request.captured_application_links)),
            "deterministic_extraction": request.deterministic_extraction or {},
        }
        cache_key = self.cache.key(normalized, SCHEMA_VERSION, PROMPT_VERSION, self.provider.model)

        cached = None if request.force else self.cache.get(cache_key)
        if cached:
            structured = StructuredExtraction.model_validate(cached["structured"])
            return AnalyzeResponse(
                structured=structured,
                warnings=cached.get("warnings", []),
                warning_details=warning_details(cached.get("warnings", [])),
                extraction_confidence=Confidence(cached.get("extraction_confidence", "low")),
                provider=self.provider.name,
                model=self.provider.model,
                extraction_version=SCHEMA_VERSION,
                cache_status="hit",
            )

        if cache_key in self._inflight:
            cached_payload = await self._inflight[cache_key]
        else:
            task = asyncio.create_task(self._provider_extract(normalized, request))
            self._inflight[cache_key] = task
            try:
                cached_payload = await task
            finally:
                self._inflight.pop(cache_key, None)

        structured = StructuredExtraction.model_validate(cached_payload["structured"])
        warnings = cached_payload.get("warnings", [])[:20]
        payload = {
            "structured": structured.model_dump(mode="json"),
            "warnings": warnings,
            "extraction_confidence": cached_payload["extraction_confidence"],
        }
        self.cache.set(cache_key, payload)
        return AnalyzeResponse(
            structured=structured,
            warnings=warnings,
            warning_details=warning_details(warnings),
            extraction_confidence=Confidence(cached_payload["extraction_confidence"]),
            provider=self.provider.name,
            model=self.provider.model,
            extraction_version=SCHEMA_VERSION,
            cache_status="miss",
        )

    async def _provider_extract(self, normalized: dict, request: AnalyzeRequest) -> dict:
        prompt = build_prompt(
            normalized["raw_post_text"], normalized["author_metadata"],
            normalized["company_metadata"], normalized["original_permalink"] or None,
            normalized["captured_application_links"], normalized["deterministic_extraction"],
        )
        async with self._provider_semaphore:
            structured = await self.provider.extract(prompt)
        structured, warnings = validate_and_sanitize(
            structured,
            normalized["raw_post_text"],
            normalized["captured_application_links"],
            {"author": normalized["author_metadata"], "company": normalized["company_metadata"]},
        )

        confidence = Confidence.low
        populated = sum([
            structured.hiring_company_name is not None,
            bool(structured.role_titles),
            bool(structured.application_urls),
            structured.location is not None,
            structured.work_mode is not None,
        ])
        if populated >= 4:
            confidence = Confidence.high
        elif populated >= 2:
            confidence = Confidence.medium

        return {"structured": structured.model_dump(mode="json"),
                "warnings": warnings,
                "extraction_confidence": confidence.value}
