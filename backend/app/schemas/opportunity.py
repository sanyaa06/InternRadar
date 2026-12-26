from enum import Enum
from typing import Any, Literal
from pydantic import BaseModel, Field, field_validator


class Confidence(str, Enum):
    high = "high"
    medium = "medium"
    low = "low"


class FieldEvidence(BaseModel):
    value: Any = None
    confidence: Confidence = Confidence.low
    evidence: list[str] = Field(default_factory=list, max_length=8)
    method: str = "ai-structured"


class OpportunityRole(BaseModel):
    id: str
    title: str
    confidence: Confidence = Confidence.low
    evidence: list[str] = Field(default_factory=list, max_length=8)


class SkillGroup(BaseModel):
    type: Literal["any_of", "all_of"]
    skills: list[str] = Field(min_length=2, max_length=20)
    minimum_required: int = Field(ge=1)
    evidence: str
    preferred: bool = False


class StructuredExtraction(BaseModel):
    hiring_company_name: FieldEvidence | None = None
    author_employer: FieldEvidence | None = None
    opportunity_category: FieldEvidence | None = None
    company_type: FieldEvidence | None = None
    industry: list[FieldEvidence] = Field(default_factory=list, max_length=12)
    role_titles: list[OpportunityRole] = Field(default_factory=list, max_length=20)
    technical_domains: list[FieldEvidence] = Field(default_factory=list, max_length=20)
    required_skills: list[FieldEvidence] = Field(default_factory=list, max_length=40)
    preferred_skills: list[FieldEvidence] = Field(default_factory=list, max_length=40)
    mentioned_skills: list[FieldEvidence] = Field(default_factory=list, max_length=40)
    skill_groups: list[SkillGroup] = Field(default_factory=list, max_length=20)
    eligibility: list[FieldEvidence] = Field(default_factory=list, max_length=20)
    location: FieldEvidence | None = None
    work_mode: FieldEvidence | None = None
    duration: FieldEvidence | None = None
    start_date: FieldEvidence | None = None
    application_deadline: FieldEvidence | None = None
    stipend_minimum: FieldEvidence | None = None
    stipend_maximum: FieldEvidence | None = None
    currency: FieldEvidence | None = None
    stipend_period: FieldEvidence | None = None
    stipend_payment: FieldEvidence | None = None
    application_urls: list[FieldEvidence] = Field(default_factory=list, max_length=20)
    application_emails: list[FieldEvidence] = Field(default_factory=list, max_length=20)
    application_methods: list[FieldEvidence] = Field(default_factory=list, max_length=20)


class AnalyzeRequest(BaseModel):
    raw_post_text: str = Field(min_length=1, max_length=30000)
    author_metadata: dict[str, Any] | None = None
    company_metadata: dict[str, Any] | None = None
    original_permalink: str | None = Field(default=None, max_length=1000)
    captured_application_links: list[str] = Field(default_factory=list, max_length=30)
    deterministic_extraction: dict[str, Any] | None = None
    force: bool = False

    @field_validator("raw_post_text")
    @classmethod
    def reject_control_characters(cls, value: str) -> str:
        if any(ord(char) < 32 and char not in "\n\t\r" for char in value):
            raise ValueError("raw_post_text contains unsupported control characters")
        return value


class AnalysisWarning(BaseModel):
    severity: Literal["info", "warning", "error"]
    message: str


class AnalyzeResponse(BaseModel):
    structured: StructuredExtraction
    warnings: list[str] = Field(default_factory=list, max_length=20)
    warning_details: list[AnalysisWarning] = Field(default_factory=list, max_length=20)
    extraction_confidence: Confidence
    provider: str
    model: str
    extraction_version: str
    cache_status: str
