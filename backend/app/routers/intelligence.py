import logging
from fastapi import APIRouter, HTTPException
from pydantic import ValidationError

from app.schemas.opportunity import AnalyzeRequest, AnalyzeResponse
from app.services.extraction import ExtractionService
from app.providers.base import ProviderConfigurationError, ProviderError, ProviderQuotaError

router = APIRouter(prefix="/api/v1/intelligence", tags=["intelligence"])
service = ExtractionService()
logger = logging.getLogger(__name__)


def failure(exc: Exception, status: int, code: str, message: str) -> HTTPException:
    cause = exc.__cause__ or exc
    upstream = getattr(cause, "code", None)
    logger.warning("Analysis failed code=%s exception=%s cause=%s upstream_status=%s",
                   code, type(exc).__name__, type(cause).__name__,
                   upstream if isinstance(upstream, int) else None)
    return HTTPException(status_code=status, detail={"code": code, "message": message})


@router.post("/analyze", response_model=AnalyzeResponse)
async def analyze(request: AnalyzeRequest) -> AnalyzeResponse:
    try:
        return await service.analyze(request)
    except ProviderError as exc:
        raise failure(exc, exc.status, exc.code, str(exc)) from None
    except ProviderConfigurationError as exc:
        raise failure(exc, 503, "PROVIDER_NOT_CONFIGURED", "Gemini is not configured. Check the backend key and SDK installation.") from None
    except TimeoutError as exc:
        raise failure(exc, 504, "PROVIDER_TIMEOUT", "Gemini analysis timed out. Try again.") from None
    except ProviderQuotaError as exc:
        raise failure(exc, 429, "PROVIDER_QUOTA_EXCEEDED", "Gemini quota or rate limit exceeded. Check your quota before retrying.") from None
    except ValidationError as exc:
        raise failure(exc, 500, "INTERNAL_VALIDATION", "The backend could not validate the analysis result. Check the backend logs.") from None
    except ValueError as exc:
        raise failure(exc, 502, "INVALID_PROVIDER_RESPONSE", "Gemini returned invalid structured output. Try reanalyzing.") from None
    except Exception as exc:
        raise failure(exc, 500, "INTERNAL_ERROR", "The backend could not complete analysis. Check the backend logs.") from None
