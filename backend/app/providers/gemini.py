import asyncio
import httpx
from pydantic import ValidationError

from app.config import settings
from app.schemas.opportunity import StructuredExtraction
from app.providers.base import AIProvider, ProviderConfigurationError, ProviderError, ProviderQuotaError


def generation_schema() -> dict:
    """Keep generation constraints small and enforce application limits locally."""
    schema = StructuredExtraction.model_json_schema()
    definitions = schema["$defs"]
    definitions["FieldEvidence"]["properties"]["value"]["type"] = "string"
    definitions["NumericEvidence"] = {
        **definitions["FieldEvidence"],
        "properties": {**definitions["FieldEvidence"]["properties"], "value": {"type": "number"}},
    }
    for name, field in schema["properties"].items():
        if "anyOf" in field:
            schema["properties"][name] = field["anyOf"][0]
    for name in ("stipend_minimum", "stipend_maximum"):
        schema["properties"][name] = {"$ref": "#/$defs/NumericEvidence"}

    def simplify(node):
        if isinstance(node, dict):
            return {key: simplify(value) for key, value in node.items()
                    if key not in {"title", "default", "maxItems", "minItems", "minimum"} or isinstance(value, dict)}
        if isinstance(node, list):
            return [simplify(value) for value in node]
        return node

    return simplify(schema)


class GeminiProvider(AIProvider):
    def __init__(self, *, model: str | None = None, max_attempts: int = 2) -> None:
        self._model = model or settings.gemini_model
        self._max_attempts = max_attempts
        self._client = None

    @property
    def name(self) -> str:
        return "gemini"

    @property
    def model(self) -> str:
        return self._model

    async def extract(self, prompt: str) -> StructuredExtraction:
        if not settings.gemini_api_key:
            raise ProviderConfigurationError("AI provider is not configured")

        try:
            from google import genai
            from google.genai import errors, types
        except ImportError as exc:
            raise ProviderConfigurationError("google-genai is not installed") from exc
        if self._client is None:
            self._client = genai.Client(api_key=settings.gemini_api_key)

        async def generate():
            return await asyncio.wait_for(
                asyncio.to_thread(
                    self._client.models.generate_content,
                    model=self._model,
                    contents=prompt,
                    config=types.GenerateContentConfig(
                        temperature=0,
                        response_mime_type="application/json",
                        response_json_schema=generation_schema(),
                    ),
                ),
                timeout=12,
            )

        last_error: Exception | None = None
        response = None
        for attempt in range(self._max_attempts):
            try:
                response = await generate()
                break
            except TimeoutError as exc:
                last_error = exc
                if attempt + 1 < self._max_attempts:
                    await asyncio.sleep(0.5 * (attempt + 1))
                    continue
            except httpx.TimeoutException as exc:
                raise TimeoutError("Gemini analysis timed out") from exc
            except httpx.RequestError as exc:
                raise ProviderError("PROVIDER_NETWORK", 502, "Could not reach Gemini. Check the backend network connection.") from exc
            except errors.APIError as exc:
                if exc.code == 429:
                    raise ProviderQuotaError("Gemini quota or rate limit was exceeded") from exc
                if exc.code in (401, 403) or "api_key_invalid" in str(exc).lower():
                    raise ProviderError("PROVIDER_AUTH", 502, "Gemini rejected authentication. Check the backend key and project permissions.") from exc
                if exc.code == 400 and "schema" in str(exc).lower():
                    raise ProviderError("PROVIDER_SCHEMA", 502, "Gemini rejected the structured extraction schema. Check the backend version.") from exc
                if exc.code in (400, 404):
                    raise ProviderError("PROVIDER_CONFIGURATION", 503, "Gemini rejected the request configuration. Check the configured model.") from exc
                raise ProviderError("AI_PROVIDER_ERROR", 502, "Gemini returned an upstream error. Try again later.") from exc
        if response is None:
            raise TimeoutError("Gemini analysis timed out") from last_error

        parsed = getattr(response, "parsed", None)
        if isinstance(parsed, StructuredExtraction):
            return parsed
        if isinstance(parsed, dict):
            try:
                return StructuredExtraction.model_validate(parsed)
            except ValidationError as exc:
                raise ValueError("AI provider returned invalid structured output") from exc

        text = response.text
        if not text:
            raise ValueError("AI provider returned an empty structured response")
        try:
            return StructuredExtraction.model_validate_json(text)
        except ValidationError as exc:
            raise ValueError("AI provider returned invalid structured output") from exc
