"""Evidence-backed relationship assertions keyed to canonical companies."""
from typing import Literal

from pydantic import BaseModel, Field, field_validator

from app.services.discovery_sources import public_link


class CompanyRelationship(BaseModel):
    kind: Literal["Investor", "Accelerator", "Parent organization"]
    name: str = Field(min_length=1, max_length=140)
    source_url: str = Field(max_length=1000)
    excerpt: str = Field(min_length=10, max_length=500)

    @field_validator("name", "excerpt", mode="before")
    @classmethod
    def trim(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("source_url")
    @classmethod
    def valid_url(cls, value):
        return public_link(value)
