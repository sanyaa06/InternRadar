import hashlib
import json
import os
import re
from pathlib import Path
from functools import lru_cache
from typing import Annotated

from pydantic import BaseModel, Field

Short = Annotated[str, Field(max_length=120)]
Text = Annotated[str, Field(max_length=800)]
ListOfTerms = Annotated[list[Short], Field(max_length=30)]


class Project(BaseModel):
    name: Short
    description: Text = ""
    technologies: ListOfTerms = Field(default_factory=list)
    engineering_problems: Text = ""
    achievements: Text = ""
    portfolio_url: Annotated[str, Field(max_length=400)] = ""


class Profile(BaseModel):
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
