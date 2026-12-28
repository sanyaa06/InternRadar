"""Local recruitment inbox and explicit outreach tools."""
import asyncio
import ipaddress
import logging
import os
import re
from datetime import datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse, RedirectResponse
from pydantic import BaseModel, Field, field_validator

from app.providers.research import ResearchProviderError
from app.routers import discovery
from app.services.company_research import ResearchService
from app.services.discovery import now
from app.services.gmail_oauth import GmailError, GmailOAuth
from app.services.gmail_store import GmailStore
from app.services.gmail_sync import EMAIL, ID, GmailSync
from app.services.outreach import outreach_ai

PREFIX = "/api/v1/gmail"
oauth = GmailOAuth()
operation_lock = asyncio.Lock()
callback = APIRouter(prefix=PREFIX, tags=["Gmail authorization"])


def repository():
    return GmailStore(discovery.store)


def loopback(request):
    try:
        peer = request.client.host if request.client else ""
        if request.url.hostname != "127.0.0.1" or not ipaddress.ip_address(peer).is_loopback:
            raise ValueError
    except ValueError:
        raise HTTPException(403, "Use the local Gmail backend at 127.0.0.1.") from None


def local_client(request: Request):
    loopback(request)
    origin = request.headers.get("origin")
    configured_id = os.getenv("GMAIL_EXTENSION_ID")
    if origin and (not re.fullmatch(r"chrome-extension://[a-p]{32}", origin)
                   or configured_id and origin != f"chrome-extension://{configured_id}"):
        raise HTTPException(403, "This extension is not authorized for the local Gmail backend.")
    if not origin and request.headers.get("sec-fetch-site") not in {None, "none", "same-origin"}:
        raise HTTPException(403, "Cross-site requests are disabled for Gmail.")


router = APIRouter(prefix=PREFIX, tags=["Gmail"], dependencies=[Depends(local_client)])


class PrivateGmailLogs(logging.Filter):
    def filter(self, record):
        if record.name == "uvicorn.access" and isinstance(record.args, tuple) and len(record.args) > 2:
            return not str(record.args[2]).startswith(PREFIX)
        if record.name.startswith("httpx") and isinstance(record.args, tuple):
            return not any(any(host in str(arg) for host in ("gmail.googleapis.com", "oauth2.googleapis.com")) for arg in record.args)
        return True


def protect_logs():
    for name in ("uvicorn.access", "httpx"):
        logger = logging.getLogger(name)
        if not any(isinstance(item, PrivateGmailLogs) for item in logger.filters):
            logger.addFilter(PrivateGmailLogs())


class SettingsUpdate(BaseModel):
    periodic: bool
    interval: int = Field(15, ge=5, le=1440)
    followup_days: int = Field(7, ge=1, le=60)


class ApplicationContext(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    company: str = Field("", max_length=120)
    role: str = Field("", max_length=150)
    reference: str = Field("", max_length=100)
    category: str = Field("", max_length=32)
    opportunity_id: str | None = Field(None, max_length=100)
    emails: list[str] = Field(default_factory=list, max_length=25)
    threads: list[str] = Field(default_factory=list, max_length=50)

    @field_validator("emails")
    @classmethod
    def valid_addresses(cls, value):
        return list(dict.fromkeys(address.casefold() for address in value if EMAIL.fullmatch(address)))

    @field_validator("threads")
    @classmethod
    def valid_threads(cls, value):
        return list(dict.fromkeys(thread for thread in value if ID.fullmatch(thread)))


class ContextUpdate(BaseModel):
    applications: list[ApplicationContext] = Field(max_length=250)


class Session(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    draft_id: str = Field(min_length=1, max_length=80)
    company: str | None = Field(None, max_length=120)
    company_id: str | None = Field(None, max_length=80)
    role: str | None = Field(None, max_length=150)
    contact: str | None = Field(None, max_length=120)
    recipients: list[str] = Field(min_length=1, max_length=8)
    subject: str = Field(max_length=200)
    created_at: str = Field(max_length=40)
    application_id: str | None = Field(None, max_length=80)
    opportunity_id: str | None = Field(None, max_length=100)
    account: str | None = Field(None, max_length=254)
    advertised: bool = False

    @field_validator("recipients")
    @classmethod
    def valid_emails(cls, value):
        if any(not EMAIL.fullmatch(address) or len(address) > 254 for address in value):
            raise ValueError("Enter valid recipient addresses.")
        return list(dict.fromkeys(address.casefold() for address in value))


class Review(BaseModel):
    action: Literal["link", "unlink", "confirm", "dismiss"]
    application_id: str | None = Field(None, max_length=80)


class EmailConsent(BaseModel):
    provider: Literal["auto", "groq", "gemini"] = "auto"
    share_profile: bool = False
    profile_hash: str | None = Field(None, max_length=64)
    approved_email_id: str | None = Field(None, max_length=128)
    approved_email_excerpt: str | None = Field(None, max_length=900)
    regenerate: bool = False


class DraftRequest(EmailConsent):
    company: str | None = Field(None, max_length=120)
    company_id: str | None = Field(None, max_length=80)
    role: str | None = Field(None, max_length=150)
    contact: str | None = Field(None, max_length=120)
    contact_role: str | None = Field(None, max_length=130)
    email_purpose: Literal["Advertised internship", "Speculative outreach", "Founder or CTO outreach", "Recruiter outreach",
                           "Referral request", "Follow-up introduction after applying", "Follow-up", "Recruiter reply"]
    advertised: bool = False
    application_confirmed: bool = False
    application_platform: str = Field("", max_length=40)
    vacancy_evidence: str = Field("", max_length=1500)
    availability: str = Field("", max_length=180)
    linkedin_post_text: str = Field("", max_length=5000)
    linkedin_post_url: str = Field("", max_length=1000)
    linkedin_author: str = Field("", max_length=120)
    linkedin_published_at: str = Field("", max_length=40)
    linkedin_signal_category: str = Field("", max_length=80)
    linkedin_evidence: list[str] = Field(default_factory=list, max_length=8)


def _error(error):
    if isinstance(error, GmailError):
        return HTTPException(error.status, str(error))
    if isinstance(error, ResearchProviderError):
        return HTTPException(429 if error.code in {"budget", "cooldown", "rate_limited"} else 409, str(error))
    return HTTPException(409, str(error))


@router.get("/status")
def status():
    state = repository().state()
    return {key: state.get(key, default) for key, default in {
        "account": None, "connected": False, "periodic": False, "interval": 15, "followup_days": 7,
        "last_sync": None, "last_result": None, "authorization_error": False, "auth_error": None,
    }.items()} | {"configured": oauth.configured(), "allow_email_ai": os.getenv("GMAIL_EMAIL_AI_ALLOWED") == "1"}


@router.post("/connect")
async def connect():
    if repository().state().get("connected"):
        raise HTTPException(409, "Disconnect the current Gmail account before authorizing another.")
    try:
        return {"url": oauth.begin()}
    except GmailError as exc:
        raise _error(exc) from None


@callback.get("/oauth/callback", include_in_schema=False)
async def oauth_callback(request: Request):
    loopback(request)
    params = request.query_params
    if operation_lock.locked():
        return PlainTextResponse("An operation is active. Reopen InternRadar and try Connect Gmail again.", status_code=409)
    async with operation_lock:
        try:
            account = await oauth.finish(params.get("state"), params.get("code"), params.get("error"))
        except GmailError as exc:
            if exc.status != 400 or params.get("error") == "access_denied":
                repository().update(auth_error=str(exc))
            return PlainTextResponse(str(exc), status_code=exc.status,
                                     headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
        repository().update(account=account, connected=True, periodic=False, last_sync=None, last_result=None,
                            history_id=None, next_sync=None, failures=0, authorization_error=False, auth_error=None)
    return RedirectResponse(PREFIX + "/oauth/done", status_code=303,
                            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


@callback.get("/oauth/done", include_in_schema=False)
def authorization_done(request: Request):
    loopback(request)
    return PlainTextResponse("Gmail connected. Return to InternRadar and select Sync Gmail.",
                             headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


@router.post("/disconnect")
async def disconnect():
    if operation_lock.locked():
        raise HTTPException(409, "Wait for the current Gmail operation to finish.")
    async with operation_lock:
        repo = repository()
        repo.update(connected=False, periodic=False, next_sync=None, history_id=None, authorization_error=False)
        try:
            revoked = await oauth.disconnect()
        except GmailError as exc:
            raise _error(exc) from None
    return {"revoked": revoked}


@router.put("/settings")
def update_settings(payload: SettingsUpdate):
    repo = repository()
    if payload.periodic and not repo.state().get("connected"):
        raise HTTPException(409, "Connect Gmail before enabling periodic sync.")
    return repo.update(**payload.model_dump()) | {"applications": None}


@router.put("/context")
def set_context(payload: ContextUpdate):
    repository().update(applications=[item.model_dump() for item in payload.applications])
    return {"applications": len(payload.applications)}


@router.post("/sessions", status_code=201)
def register_session(payload: Session):
    repo = repository()
    state = repo.state()
    account = payload.account or (state.get("account") if state.get("connected") else None)
    repo.session(payload.model_dump() | {"account": account})
    return {"saved": True}


async def synchronize():
    repo = repository()
    state = repo.state()
    if not state.get("connected"):
        raise HTTPException(409, "Connect Gmail before synchronizing.")
    sync = GmailSync(repo, oauth)
    sync.lock = operation_lock
    try:
        return await sync.run(state["account"])
    except GmailError as exc:
        raise _error(exc) from None


@router.post("/sync")
async def sync_now():
    return await synchronize()


async def scheduler():
    while True:
        await asyncio.sleep(30)
        state = repository().state()
        last_attempt = state.get("last_attempt")
        if (state.get("connected") and state.get("periodic") and not state.get("authorization_error")
                and (not last_attempt or now() - datetime.fromisoformat(last_attempt) >= timedelta(minutes=state.get("interval", 15)))):
            try:
                await synchronize()
            except HTTPException:
                pass


@router.get("/messages")
def list_messages(view: Literal["all", "sent", "replies", "unmatched", "action", "interviews", "assessments", "rejections"] = "all",
                  limit: int = Query(15, ge=1, le=30), offset: int = Query(0, ge=0, le=1000)):
    repo = repository()
    account = repo.state().get("account")
    try:
        return repo.messages(account, limit, offset, view) if account else {"items": [], "total": 0}
    except GmailError as exc:
        raise _error(exc) from None


def get_message(message_id):
    repo = repository()
    account = repo.state().get("account")
    try:
        message = repo.get(account, message_id) if account and ID.fullmatch(message_id) else None
    except GmailError as exc:
        raise _error(exc) from None
    if not message:
        raise HTTPException(404, "Cached recruitment message not found.")
    return repo, account, message


@router.patch("/messages/{message_id}")
def review_message(message_id: str, payload: Review):
    repo, account, message = get_message(message_id)
    if payload.action == "link" and not payload.application_id:
        raise HTTPException(422, "Select an application.")
    if payload.action == "link":
        changes = {"application_id": payload.application_id, "association": "manual", "confidence": "confirmed",
                   "ambiguous_ids": [], "match_reasons": ["Linked by you"]}
    elif payload.action == "unlink":
        changes = {"application_id": None, "association": "unlinked", "confidence": "unmatched",
                   "ambiguous_ids": [], "match_reasons": ["Unlinked by you"]}
    elif payload.action == "confirm":
        if not message.get("application_id"):
            raise HTTPException(409, "Link this message to an application first.")
        changes = {"reviewed": True, "association": "manual", "confidence": "confirmed"}
    else:
        changes = {"reviewed": True}
    return repo.edit(account, message_id, changes)


@router.delete("/messages")
async def clear_messages(confirm: bool = False):
    if not confirm:
        raise HTTPException(422, "Confirm clearing cached correspondence.")
    if operation_lock.locked():
        raise HTTPException(409, "Wait for Gmail synchronization to finish.")
    async with operation_lock:
        repo = repository()
        if account := repo.state().get("account"):
            repo.clear(account)
            repo.update(history_id=None, last_sync=None, last_result=None)
    return {"cleared": True}


def consent_excerpt(message_id, excerpt):
    _, _, message = get_message(message_id)
    expected = email_excerpt(message)
    if not excerpt or excerpt != expected:
        raise HTTPException(422, "Review and explicitly approve the current email excerpt.")
    if os.getenv("GMAIL_EMAIL_AI_ALLOWED") != "1":
        raise HTTPException(409, "Email AI is disabled. Enable it only after verifying the provider does not train on Gmail data.")
    return expected


def email_excerpt(message):
    return f"Subject: {message['subject']}\n{message.get('preview', '')}".strip()


@router.get("/messages/{message_id}/excerpt")
def preview_excerpt(message_id: str):
    return {"excerpt": email_excerpt(get_message(message_id)[2])}


@router.post("/messages/{message_id}/analyze")
async def analyze_email(message_id: str, payload: EmailConsent):
    excerpt = consent_excerpt(message_id, payload.approved_email_excerpt)
    try:
        return await outreach_ai(discovery.store, {"approved_email_excerpt": excerpt}, provider=payload.provider,
                                 purpose="email analysis")
    except (ValueError, ResearchProviderError) as exc:
        raise _error(exc) from None


@router.post("/draft")
async def personalize(payload: DraftRequest):
    purpose = payload.email_purpose
    if purpose == "Follow-up introduction after applying" and not payload.application_confirmed:
        purpose = "Speculative outreach"
    context = {"company": payload.company, "role": payload.role, "contact_name": payload.contact,
               "contact_role": payload.contact_role, "advertised": payload.advertised,
               "purpose": purpose, "availability": payload.availability,
               "application_confirmed": payload.application_confirmed, "application_platform": payload.application_platform,
               "vacancy_evidence": payload.vacancy_evidence,
               "linkedin_post_text": payload.linkedin_post_text,
               "linkedin_post_url": payload.linkedin_post_url,
               "linkedin_author": payload.linkedin_author,
               "linkedin_published_at": payload.linkedin_published_at,
               "linkedin_signal_category": payload.linkedin_signal_category,
               "linkedin_evidence": payload.linkedin_evidence}
    if payload.company_id:
        company = discovery.company_details(payload.company_id)
        context.update(company=company["name"], product=company.get("description", "")[:700], industry=company.get("industry"))
        report = next((item for item in ResearchService(discovery.store).reports(company["id"])
                       if item.status in {"completed", "partial"}), None)
        if report:
            context["company_research"] = [item.text[:250] for item in report.items if item.kind == "source excerpt"
                                          and item.section in {"product", "overview", "observed_facts"}][:3]
    if payload.approved_email_id:
        context["approved_email_excerpt"] = consent_excerpt(payload.approved_email_id, payload.approved_email_excerpt)
    try:
        return await outreach_ai(discovery.store, context, provider=payload.provider, share_profile=payload.share_profile,
                                 profile_hash=payload.profile_hash, regenerate=payload.regenerate)
    except (ValueError, ResearchProviderError) as exc:
        raise _error(exc) from None
