import hashlib
import json
import os
import re
from pathlib import Path
from functools import lru_cache
from datetime import date
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, field_validator, model_validator

Short = Annotated[str, Field(max_length=120)]
Text = Annotated[str, Field(max_length=800)]
ListOfTerms = Annotated[list[Short], Field(max_length=30)]
Link = Annotated[str, Field(max_length=400)]


def validate_link(value):
    if not value:
        return ""
    value = value.strip()
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password or any(c.isspace() for c in value):
        raise ValueError("Enter a valid HTTP or HTTPS URL.")
    return value


class Experience(BaseModel):
    organization: Short = ""
    role: Short = ""
    kind: Literal["Internship", "Employment", "Volunteering", "Research", "Freelance", "Other"] = "Internship"
    start: date | None = None
    end: date | None = None
    description: Text = ""
    contributions: Text = ""

    @model_validator(mode="after")
    def chronological(self):
        if self.start and self.end and self.end < self.start:
            raise ValueError("End date must be on or after start date.")
        return self


class CareerDetails(BaseModel):
    schema_version: Literal[1] = 1
    full_name: Short = ""
    display_name: Short = ""
    email: Annotated[str, Field(max_length=254)] = ""
    stage: Literal["", "Student", "Recent graduate / Fresher", "Early-career professional", "Career switcher", "Other"] = ""
    institution: Short = ""
    degree: Short = ""
    field_of_study: Short = ""
    graduation_year: int | None = Field(None, ge=1900, le=2100)
    study_year: Short = ""
    current_role: Short = ""
    years_experience: float | None = Field(None, ge=0, le=70)
    opportunity_types: ListOfTerms = Field(default_factory=list)
    interests: ListOfTerms = Field(default_factory=list)
    cities: ListOfTerms = Field(default_factory=list)
    countries: ListOfTerms = Field(default_factory=list)
    work_modes: ListOfTerms = Field(default_factory=list)
    flexible_location: bool = False
    relocate: bool = False
    availability: Short = ""
    start_date: date | None = None
    season: Short = ""
    skills: ListOfTerms = Field(default_factory=list)
    experience: list[Experience] = Field(default_factory=list, max_length=12)
    github: Link = ""
    linkedin: Link = ""
    portfolio: Link = ""
    website: Link = ""
    signature: Annotated[str, Field(max_length=300)] = ""
    local_template: bool = False
    onboarding_status: Literal["new", "in_progress", "limited", "completed"] = "new"
    current_step: int = Field(1, ge=1, le=4)
    completed_at: str | None = None
    updated_at: str | None = None

    @field_validator("email")
    @classmethod
    def email_format(cls, value):
        value = value.strip()
        if value and not re.fullmatch(r"[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+", value):
            raise ValueError("Enter a valid email address.")
        return value

    @field_validator("skills", "interests", "cities", "countries", "opportunity_types", "work_modes")
    @classmethod
    def distinct_terms(cls, values):
        return list({term.strip().casefold(): term.strip() for term in reversed(values) if term.strip()}.values())[::-1]

    _validate_urls = field_validator("github", "linkedin", "portfolio", "website")(validate_link)


class Project(BaseModel):
    name: Short
    description: Text = ""
    technologies: ListOfTerms = Field(default_factory=list)
    engineering_problems: Text = ""
    achievements: Text = ""
    portfolio_url: Annotated[str, Field(max_length=400)] = ""
    github_url: Link = ""
    demo_url: Link = ""
    _validate_urls = field_validator("github_url", "demo_url")(validate_link)


class Profile(BaseModel):
    career: CareerDetails = Field(default_factory=CareerDetails)
    research_excerpt: Annotated[str, Field(max_length=1200)] = ""
    roles: ListOfTerms = Field(default_factory=list)
    languages: ListOfTerms = Field(default_factory=list)
    frameworks: ListOfTerms = Field(default_factory=list)
    domains: ListOfTerms = Field(default_factory=list)
    projects: list[Project] = Field(default_factory=list, max_length=12)
    employment: Text = ""
    education: Text = ""
    locations: ListOfTerms = Field(default_factory=list)
    remote: Short = ""
    company_size: int | None = Field(None, ge=1, le=10000)
    stages: ListOfTerms = Field(default_factory=list)
    industries: ListOfTerms = Field(default_factory=list)
    learning: ListOfTerms = Field(default_factory=list)
    exclusions: ListOfTerms = Field(default_factory=list)

    def technical_text(self):
        return " ".join([*self.roles, *self.languages, *self.frameworks, *self.domains, *self.industries, *self.learning,
                          *self.career.skills, *self.career.interests,
                          *(f"{p.name} {p.description} {' '.join(p.technologies)} {p.engineering_problems}" for p in self.projects)])


CONCEPTS = {
    "AI and agents": (r"\b(?:ai|genai|multi[- ]agent|llms?|rag|machine learning|ml|artificial intelligence)\b",),
    "Infrastructure and backend": (r"\b(?:back[- ]?end|sre|site reliability|incident (?:response|investigation)|infrastructure|apis?|fastapi|developer tools|sdk|observability|distributed systems)\b",),
    "Workflow automation": (r"\b(?:workflow|automation|procurement|invoice matching|rules engines?|n8n|integration|optimization|optimisation|automated)\b",),
    "Fintech": (r"\b(?:fintech|credit (?:automation|appraisal|evaluation)|underwriting|payments?|lending|financial automation|banking)\b",),
    "Document intelligence": (r"\b(?:document (?:processing|intelligence|extraction|digitisation|automation)|pdf|ocr|retrieval.augmented|rag|knowledge graphs?|qdrant)\b",),
    "Enterprise products": (r"\b(?:enterprise|b2b|saas|procurement|vendor workflows|erp)\b",),
    "Web engineering": (r"\b(?:full[- ]stack|front[- ]?end|react|typescript|javascript|web development)\b",),
}


@lru_cache(maxsize=1)
def local_model(path: str):
    if not Path(path).is_dir():
        return None
    try:
        from sentence_transformers import SentenceTransformer
        return SentenceTransformer(path, local_files_only=True, trust_remote_code=False, device="cpu")
    except (ImportError, OSError, RuntimeError, ValueError):
        return None


def vector(text, cache):
    path = os.getenv("INTERNRADAR_LOCAL_EMBED_MODEL", "")
    if not path or not text.strip():
        return None
    model = local_model(path)
    if model is None:
        return None
    # Include the installed model version in the cache identity.
    marker = Path(path) / "model.safetensors"
    stamp = marker.stat().st_mtime_ns if marker.is_file() else Path(path).stat().st_mtime_ns
    key = "embedding:" + hashlib.sha256(json.dumps([path, stamp, text]).encode()).hexdigest()
    cached = cache(key, 24 * 72)
    if cached is not None:
        return cached
    try:
        values = model.encode(text[:4000], normalize_embeddings=True).tolist()
    except (ValueError, RuntimeError, OSError):
        return None
    cache(key, 24 * 72, values)
    return values


def technical_fit(company, preferences, profile=None, cache=None):
    text = " ".join(str(company.get(key) or "") for key in ("description", "industry", "domains"))
    personal = profile.technical_text() if profile else ""
    interests = " ".join(preferences.interests) + " " + personal
    matches = [label for label, patterns in CONCEPTS.items()
               if any(re.search(pattern, text, re.I) for pattern in patterns)
               and any(re.search(pattern, interests, re.I) for pattern in patterns)]
    literal = [term for term in preferences.interests if re.search(r"(?<!\w)" + re.escape(term) + r"(?!\w)", text, re.I)]
    has_exclusion = any(term.strip() and re.search(r"(?<!\w)" + re.escape(term.strip()) + r"(?!\w)", text, re.I)
                        for term in profile.exclusions) if profile else False
    score = min(100, max(35 * len(literal), 32 * len(matches)))
    method = "local concepts"
    if cache and (a := vector(text, cache)) and (b := vector(interests, cache)) and len(a) == len(b):
        similarity = sum(x * y for x, y in zip(a, b))
        embedding = round(100 * max(0, min(1, (similarity - 0.2) / 0.55)))
        score = max(score, embedding)
        method = "local concepts and embeddings"
    return (max(0, score - 35) if has_exclusion else score), list(dict.fromkeys([*literal, *matches])), method
