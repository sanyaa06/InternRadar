from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator

from app.routers import discovery
from app.services.company_evidence import official_root
from app.services.opportunity_investigation import Investigation, listing_identity, permitted

router = APIRouter(prefix="/api/v1/investigations", dependencies=[Depends(discovery.require_local_client)])
Stage = Literal["identity", "vacancy", "research", "fit", "contacts", "outreach"]


class InvestigationInput(BaseModel):
    url: str = Field(max_length=1500)
    company: str = Field(min_length=1, max_length=120)
    role: str = Field("", max_length=120)
    employment_type: str = Field("", max_length=40)
    location: str = Field("", max_length=100)
    website: str | None = Field(None, max_length=1000)
    stages: list[Stage] = Field(default_factory=lambda: ["identity", "vacancy", "research", "fit", "contacts", "outreach"], max_length=6)

    @field_validator("url")
    @classmethod
    def listing_url(cls, value):
        listing_identity(value)
        return value

    @field_validator("company", "role", mode="before")
    @classmethod
    def trim(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("website")
    @classmethod
    def website_root(cls, value):
        if value is None:
            return value
        root = official_root(value)
        if not root or not permitted(root):
            raise ValueError("Enter the official company homepage on an independent HTTPS domain.")
        return root

    @field_validator("stages")
    @classmethod
    def unique_stages(cls, values):
        return list(dict.fromkeys(values))


class Retry(BaseModel):
    company_id: str | None = Field(None, max_length=80)


def investigation():
    return Investigation(discovery.store)


def lookup(service, run_id):
    run = service.get(run_id)
    if run is None:
        raise HTTPException(404, "Investigation not found.")
    return run


@router.get("")
def latest(url: str = Query(max_length=1500)):
    try:
        return investigation().latest(listing_identity(url))
    except ValueError as error:
        raise HTTPException(422, str(error)) from None


@router.get("/pending")
def pending():
    with discovery.store.connect() as db:
        rows = db.execute("""SELECT id, status, json_extract(data,'$.request.url') AS url,
            json_extract(data,'$.request.company') AS company, json_extract(data,'$.request.role') AS role
            FROM opportunity_investigations WHERE rowid IN (
                SELECT MAX(rowid) FROM opportunity_investigations GROUP BY listing
            ) AND status IN ('running','interrupted','needs_review','partial') ORDER BY rowid DESC LIMIT 8""").fetchall()
    return [dict(row) for row in rows]


@router.post("", status_code=202)
async def start(payload: InvestigationInput, background: BackgroundTasks):
    service = investigation()
    run, started = service.start(payload.model_dump())
    if started:
        background.add_task(service.execute, run)
    return run


@router.get("/{run_id}")
def progress(run_id: str):
    return lookup(investigation(), run_id)


@router.post("/{run_id}/cancel")
def cancel(run_id: str):
    service = investigation()
    run = lookup(service, run_id)
    service.cancel(run_id)
    return run


@router.post("/{run_id}/retry", status_code=202)
async def retry(run_id: str, payload: Retry, background: BackgroundTasks):
    service = investigation()
    previous = lookup(service, run_id)
    try:
        run, started = service.start(previous["request"], retry_id=run_id, company_id=payload.company_id)
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    if started:
        background.add_task(service.execute, run)
    return run
