import asyncio
import json
import logging
import os
import re
from dataclasses import dataclass

import httpx

from app.config import settings

logger = logging.getLogger(__name__)


class ResearchProviderError(Exception):
    def __init__(self, code, message, cooldown=0, *, http_status=None, tokens=None, finish_reason=None):
        super().__init__(message)
        self.code = code
        self.cooldown = cooldown
        self.http_status = http_status
        self.tokens = tokens or {}
        self.finish_reason = finish_reason


@dataclass(frozen=True)
class Endpoint:
    name: str
    model: str
    key: str
    approved: bool

    @property
    def enabled(self):
        return bool(self.approved and self.key and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,100}", self.model))


def endpoints():
    return {
        "groq": Endpoint("groq", os.getenv("GROQ_MODEL", ""), os.getenv("GROQ_API_KEY", ""),
                         os.getenv("RESEARCH_GROQ_FREE_ONLY") == "1"),
        "gemini": Endpoint("gemini", os.getenv("RESEARCH_GEMINI_MODEL", settings.gemini_model), settings.gemini_api_key,
                           os.getenv("RESEARCH_GEMINI_FREE_ONLY") == "1"),
    }


SECTIONS = ["overview", "product", "observed_facts", "technical_domains", "profile_matches", "projects",
            "engineering_areas", "hiring_evidence", "growth_signals", "outreach", "missing", "next_action"]
WIRE_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["items"],
    "properties": {"items": {"type": "array", "items": {
        "type": "object", "additionalProperties": False, "required": ["section", "text", "refs"],
        "properties": {"section": {"type": "string", "enum": SECTIONS}, "text": {"type": "string"},
                       "refs": {"type": "array", "items": {"type": "string"}}},
    }}},
}
MAX_OUTPUT = 1200
GPT_OSS_MODELS = {"openai/gpt-oss-20b", "openai/gpt-oss-120b"}


async def bounded_body(response, limit):
    data = bytearray()
    async for chunk in response.aiter_bytes():
        data.extend(chunk)
        if len(data) > limit:
            raise ResearchProviderError("invalid", "Provider response exceeded the size limit.")
    return data


def reported_usage(body, provider):
    if not isinstance(body, dict):
        return {}
    usage = body.get("usage" if provider == "groq" else "usageMetadata")
    if not isinstance(usage, dict):
        return {}
    if provider == "groq":
        details = usage.get("completion_tokens_details")
        raw = {"input": usage.get("prompt_tokens"), "output": usage.get("completion_tokens"),
               "reasoning": details.get("reasoning_tokens") if isinstance(details, dict) else None,
               "total": usage.get("total_tokens")}
    else:
        raw = {"input": usage.get("promptTokenCount"), "output": usage.get("candidatesTokenCount"),
               "reasoning": usage.get("thoughtsTokenCount"), "total": usage.get("totalTokenCount")}
    return {key: value for key, value in raw.items() if type(value) is int and value >= 0}


async def rejected_request(response, provider):
    # Inspect error fields for classification only. Bodies can contain failed generation or echoed input.
    body = None
    try:
        body = json.loads(await bounded_body(response, 32_000))
        error = body.get("error") or {}
        code = error.get("code")
        message = str(error.get("message", "")).casefold()
    except (ValueError, AttributeError, TypeError, ResearchProviderError):
        code, message = None, ""
    if code == "json_validate_failed":
        kind, detail = "invalid", "Provider generated a response that failed structured JSON validation."
    elif response.status_code == 404 or code in ("model_not_found", "model_decommissioned"):
        kind, detail = "model", "Provider model is unavailable. Check the configured model and project access."
    elif "schema" in message or "response_format" in message or code == "invalid_json_schema":
        kind, detail = "schema", "Provider rejected the structured output schema. Check model support for structured outputs."
    else:
        kind, detail = "parameters", "Provider rejected the research request parameters. Check the configured model or backend version."
    allowed_codes = {"json_validate_failed", "model_not_found", "model_decommissioned",
                     "invalid_json_schema", "invalid_request_error", "invalid_value", "unsupported_value"}
    safe_code = code if isinstance(code, str) and code in allowed_codes else "unclassified"
    logger.warning("Research provider=%s HTTP=%d code=%s: %s", provider, response.status_code, safe_code, detail)
    return ResearchProviderError(kind, f"{detail} ({safe_code})" if safe_code != "unclassified" else detail, http_status=response.status_code,
                                 tokens=reported_usage(body, provider))


class GenerationUsage(dict):
    def __init__(self, values, finish_reason):
        super().__init__(values)
        self.finish_reason = finish_reason


async def generate(endpoint, prompt, transport=None, *, schema=WIRE_SCHEMA, max_output=MAX_OUTPUT, groq_json_mode=False):
    """One HTTP attempt, with no tools, retries, redirects or service-tier escalation."""
    if not endpoint.enabled:
        raise ResearchProviderError("configuration", "Provider requires a model, API key, and free-only confirmation.")
    if endpoint.name == "groq":
        url = "https://api.groq.com/openai/v1/chat/completions"
        headers = {"Authorization": f"Bearer {endpoint.key}"}
        payload = {"model": endpoint.model, "messages": [{"role": "user", "content": prompt}],
                   "max_completion_tokens": max_output, "temperature": 0, "service_tier": "on_demand",
                   "response_format": {"type": "json_schema", "json_schema": {
                       "name": "internradar_response", "strict": True, "schema": schema}}}
        if groq_json_mode:
            payload["response_format"] = {"type": "json_object"}
        if endpoint.model in GPT_OSS_MODELS:
            payload["reasoning_effort"] = "low"
            payload["include_reasoning"] = False
    else:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", endpoint.model):
            raise ResearchProviderError("model", "Use a Gemini API model ID without a path.")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{endpoint.model}:generateContent"
        headers = {"x-goog-api-key": endpoint.key}
        payload = {"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {
            "maxOutputTokens": max_output, "temperature": 0,
            "responseMimeType": "application/json", "responseJsonSchema": schema}}
    tokens, finish, http_status = {}, None, None
    try:
        async with asyncio.timeout(25):
            async with httpx.AsyncClient(timeout=20, follow_redirects=False, trust_env=False, transport=transport) as client:
                async with client.stream("POST", url, headers=headers, json=payload) as response:
                    http_status = response.status_code
                    if response.status_code == 429:
                        retry = response.headers.get("Retry-After", "")
                        cooldown = min(86400, max(60, int(retry))) if retry.isdecimal() and len(retry) < 8 else 60
                        logger.warning("Research provider=%s HTTP=429: rate limit exceeded", endpoint.name)
                        raise ResearchProviderError("rate_limited", "Provider rate limit reached. Wait for the cooldown.", cooldown, http_status=429)
                    if response.status_code in {401, 403}:
                        logger.warning("Research provider=%s HTTP=%d: authentication or access denied", endpoint.name, response.status_code)
                        raise ResearchProviderError("authentication", "Provider rejected the key or project permissions.", http_status=response.status_code)
                    if response.status_code in {400, 404, 422}:
                        raise await rejected_request(response, endpoint.name)
                    if response.status_code != 200:
                        raise ResearchProviderError("unavailable", f"Provider returned HTTP {response.status_code}.", http_status=response.status_code)
                    data = await bounded_body(response, 100_000)
        body = json.loads(data)
        tokens = reported_usage(body, endpoint.name)
        if endpoint.name == "groq":
            choice = (body.get("choices") or [{}])[0]
            finish = choice.get("finish_reason")
            result = choice.get("message", {}).get("content")
        else:
            candidate = (body.get("candidates") or [{}])[0]
            finish = candidate.get("finishReason")
            parts = (candidate.get("content") or {}).get("parts", [])
            result = "".join(part.get("text", "") for part in parts if not part.get("thought"))
        finish = finish if finish in {None, "STOP", "MAX_TOKENS", "SAFETY", "RECITATION", "stop", "length", "content_filter"} else "other"
        if finish in {"MAX_TOKENS", "length"}:
            raise ResearchProviderError("truncated", "Provider reached its output token limit.", http_status=200,
                                        tokens=tokens, finish_reason=finish)
        if endpoint.name == "gemini" and finish not in {None, "STOP"}:
            raise ResearchProviderError("blocked_output", "Gemini stopped without a usable answer.", http_status=200, tokens=tokens, finish_reason=finish)
        if endpoint.name == "groq" and finish not in {None, "stop"}:
            raise ResearchProviderError("blocked_output", "Groq stopped without a usable answer.", http_status=200,
                                        tokens=tokens, finish_reason=finish)
        if not isinstance(result, str) or not result.strip():
            raise ResearchProviderError("empty_response", "Provider returned no structured text.", http_status=200, tokens=tokens, finish_reason=finish)
        return result, GenerationUsage(tokens, finish)
    except (TimeoutError, httpx.TimeoutException):
        raise ResearchProviderError("timeout", "Research provider timed out.") from None
    except httpx.HTTPError:
        raise ResearchProviderError("network", "Could not reach the research provider.") from None
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        raise ResearchProviderError("invalid", "Provider returned an invalid structured response.",
                                    http_status=http_status, tokens=tokens, finish_reason=finish if isinstance(finish, str) else None) from None
