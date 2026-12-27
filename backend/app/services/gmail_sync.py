"""Bounded, read-only recruitment synchronization and evidence matching."""
import asyncio
import re
from datetime import datetime, timedelta, timezone
from email.utils import getaddresses

from app.services.discovery import now
from app.services.gmail_oauth import GmailError

API = "https://gmail.googleapis.com/gmail/v1/users/me"
MESSAGE_FIELDS = "id,threadId,labelIds,internalDate,payload(headers)"
META_HEADERS = ["From", "To", "Cc", "Subject", "Auto-Submitted", "Precedence", "Return-Path", "List-Id"]
ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
EMAIL = re.compile(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\Z")
RECRUITMENT_SEARCH = ('{subject:internship subject:"application received" subject:"coding assessment" '
                      'subject:"interview invitation" subject:"technical interview" subject:"recruiting team" '
                      'subject:"your application" subject:"offer letter"}')
STRONG_RECRUITMENT = re.compile(
    r"\b(?:internship|coding assessment|technical interview|interview invitation|your (?:job )?application|"
    r"application (?:received|for the position)|position you applied|recruiting team|talent acquisition|offer letter)\b", re.I)
DATE_FRAGMENT = re.compile(
    r"\b(?:interview (?:is |on |at |scheduled for )?|(?:assessment|submission) (?:deadline|due)(?: is)?|"
    r"complete (?:the )?assessment by|rescheduled (?:to|for))\s*[:\-]?\s*"
    r"(?=[^\n]{0,95}(?:\b\d{1,4}[/:-]\d{1,2}|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d|"
    r"\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b))[^\n]{1,115}", re.I)
RULES = [
    ("Delivery failure", r"undeliverable|delivery (?:status notification|failed|failure)|mail delivery subsystem|mailer.daemon"),
    ("Out-of-office response", r"out of (?:the )?office|automatic reply|vacation responder|away from (?:the )?office"),
    ("Rejection", r"not (?:be )?(?:moving|proceeding) forward|unsuccessful|other candidates|not selected|"
                  r"unable to move forward|will not proceed|regret to inform"),
    ("Offer", r"offer letter|pleased to offer|formal internship offer|congratulations.{0,35}offer"),
    ("Interview rescheduling", r"reschedul\w*\b.{0,45}\binterview|interview\b.{0,45}\breschedul"),
    ("Interview invitation", r"interview invitation|schedule (?:an?|your|the) interview|technical interview|invite you.{0,35}interview"),
    ("Coding assessment", r"coding (?:assessment|challenge|test)|technical assessment|take.home (?:assignment|test)|hackerrank|codesignal"),
    ("Resume requested", r"(?:send|share|provide|submit|upload).{0,30}\b(?:your\s+)?(?:resume|cv|résumé)"),
    ("Additional information requested", r"(?:share|provide|confirm|send).{0,30}(?:availability|additional (?:details|information)|graduation date|work authorization)"),
    ("Application acknowledgement", r"(?:received|receiving|receipt of|thank you for submitting|thank you for).{0,40}(?:application|applying)|"
                                  r"application (?:received|confirmation|acknowledgement)|thanks for applying"),
]
STATUS = {"Application acknowledgement": "Acknowledged", "Interview invitation": "Interview",
          "Interview rescheduling": "Interview", "Coding assessment": "Assessment", "Offer": "Offer received", "Rejection": "Rejected"}


class SyncLimit(Exception):
    pass


def addresses(raw):
    return list(dict.fromkeys(address.casefold() for _, address in getaddresses([raw]) if EMAIL.fullmatch(address)))[:12]


def subject_key(subject):
    clean = re.sub(r"^(?:(?:re|fw|fwd):\s*)+", "", subject, flags=re.I)
    return " ".join(re.findall(r"\w+", clean.casefold()))


def metadata(raw, account):
    ident, thread_id = raw.get("id", ""), raw.get("threadId", "")
    if not ID.fullmatch(ident) or not ID.fullmatch(thread_id):
        return None
    labels = set(raw.get("labelIds", []))
    if labels & {"TRASH", "SPAM", "DRAFT"}:
        return None
    headers = {item["name"].casefold(): item.get("value", "") for item in raw.get("payload", {}).get("headers", [])}
    sender, to = addresses(headers.get("from", "")), addresses(headers.get("to", "") + ", " + headers.get("cc", ""))
    if "SENT" in labels:
        direction = "sent"
    elif "SENT" not in labels and account in sender and "SENT" not in labels:
        return None
    else:
        direction = "received"
    try:
        date = datetime.fromtimestamp(int(raw["internalDate"]) / 1000, tz=timezone.utc).isoformat()
    except (KeyError, ValueError, OverflowError, TypeError, OSError):
        return None
    return {"id": ident, "thread_id": thread_id, "direction": direction, "date": date,
            "from": sender, "to": to, "subject": " ".join(headers.get("subject", "").split())[:260],
            "automated": (headers.get("auto-submitted", "").lower() not in {"", "no"} or
                          headers.get("precedence", "").lower() in {"bulk", "junk", "list"} or bool(headers.get("list-id"))),
            "mailing_list": bool(headers.get("list-id"))}


def classify(message, snippet, known_thread=False):
    combined = message["subject"] + " " + snippet
    if message["direction"] == "sent":
        return "Sent outreach", False
    for classification, pattern in RULES:
        candidate_text = (message["subject"] + " " + " ".join(message["from"]) if classification in {
            "Delivery failure", "Out-of-office response"} else combined)
        if re.search(pattern, candidate_text, re.I):
            return classification, classification not in {"Delivery failure", "Out-of-office response", "Application acknowledgement"}
    if message["automated"]:
        return ("Other recruitment correspondence", False) if known_thread or STRONG_RECRUITMENT.search(combined) else ("Unclassified", False)
    if known_thread:
        sender = " ".join(message["from"])
        if re.search(r"no[-_.]?reply|do[-_.]?not[-_.]?reply", sender, re.I):
            return "Other recruitment correspondence", False
        return "Personal recruiter response", True
    return ("Other recruitment correspondence", False) if STRONG_RECRUITMENT.search(combined) else ("Unclassified", False)


def match_message(message, sessions, applications, thread_links):
    thread = message["thread_id"]
    if thread in thread_links and thread_links[thread]:
        return {"application_id": thread_links[thread], "match_reasons": ["User-confirmed Gmail thread"],
                "confidence": "high", "association": "suggested", "ambiguous_ids": []}
    app_lookup = {app["id"]: app for app in applications}
    subject = subject_key(message["subject"])
    participants = set(message["to"] if message["direction"] == "sent" else message["from"])
    scored = {}
    matched_sessions = []
    if message["direction"] == "sent":
        sent = datetime.fromisoformat(message["date"])
        for session in sessions:
            opened = datetime.fromisoformat(session["opened_at"])
            if (subject and subject == subject_key(session["subject"]) and participants.intersection(session["recipients"])
                    and opened - timedelta(minutes=5) <= sent <= opened + timedelta(days=21)):
                matched_sessions.append(session)
                if (app_id := session.get("application_id")) in app_lookup:
                    scored[app_id] = (95, ["Recipient, exact subject and sent time match a Gmail composition session"])
                elif session.get("opportunity_id") and sum(app.get("opportunity_id") == session["opportunity_id"] for app in applications) == 1:
                    app_id = next(app["id"] for app in applications if app.get("opportunity_id") == session["opportunity_id"])
                    scored[app_id] = (95, ["Composition session matches a single Tracker opportunity, recipient and subject"])
    for app in applications:
        if thread in app.get("threads", []):
            scored[app["id"]] = (100, ["Gmail thread already linked in Tracker"])
        else:
            role = subject_key(app.get("role", ""))
            reference = subject_key(app.get("reference", ""))
            matches_email = bool(set(app.get("emails", [])) & participants)
            matches_role = len(role) >= 5 and f" {role} " in f" {subject} "
            matches_ref = len(reference) >= 4 and f" {reference} " in f" {subject} "
            if matches_email and (matches_role or matches_ref):
                score = 81 if matches_ref else 76
                scored.setdefault(app["id"], (score, ["Known professional address", "Job reference matches" if matches_ref else "Role appears in subject"]))
    ordered = sorted(scored.items(), key=lambda pair: -pair[1][0])
    result = {"application_id": None, "ambiguous_ids": [], "match_reasons": [], "confidence": "unmatched", "association": "unmatched"}
    if ordered:
        leading = [pair for pair in ordered if ordered[0][1][0] - pair[1][0] <= 5]
        if len(leading) == 1:
            app_id, (score, reasons) = leading[0]
            result.update(application_id=app_id, confidence="high" if score >= 95 else "medium",
                          match_reasons=reasons, association="suggested")
        else:
            result.update(ambiguous_ids=[pair[0] for pair in leading], confidence="ambiguous",
                          match_reasons=["Multiple applications match the available evidence"])
    session_by_context = {(item.get("application_id"), item.get("opportunity_id"),
                           item.get("company"), item.get("role"), item.get("advertised")): item for item in matched_sessions}
    if len(session_by_context) == 1:
        result["session"] = next(iter(session_by_context.values()))
        if not result["match_reasons"]:
            result["match_reasons"] = ["Sent recipient and subject match a saved composition session"]
    return result


class GmailSync:
    def __init__(self, repository, oauth):
        self.repository = repository
        self.oauth = oauth
        self.lock = asyncio.Lock()

    async def run(self, account):
        if self.lock.locked():
            raise GmailError("A Gmail operation is already running.")
        async with self.lock:
            return await self.run_locked(account)

    async def run_locked(self, account):
        state = self.repository.state()
        if not state.get("connected") or state.get("account") != account:
            raise GmailError("Connect Gmail before synchronizing.", 401)
        if state.get("next_sync") and state["next_sync"] > now().isoformat():
            raise GmailError("Gmail sync is cooling down after a failed or limited request.", 429)
        start = now().isoformat()
        self.repository.update(last_attempt=start)
        calls = 0
        inserted = 0
        errors = []
        expired = False
        try:
            token, authorised = await self.oauth.access()
            if authorised != account:
                raise GmailError("The Keychain Gmail account differs from the connected account. Reconnect Gmail.", 409)
            refreshed = False

            async def get(path, params=None, optional=False):
                nonlocal calls, token, refreshed
                while True:
                    if calls >= 75:
                        raise SyncLimit
                    calls += 1
                    response = await self.oauth.http("GET", API + path, headers={"Authorization": "Bearer " + token}, params=params)
                    if response.status_code == 401 and not refreshed:
                        token, refreshed_account = await self.oauth.access(refresh=True)
                        refreshed = True
                        if refreshed_account != account:
                            raise GmailError("The authorized account changed.", 401)
                        continue
                    if response.status_code == 404 and optional:
                        return None
                    if response.status_code in (401, 403):
                        raise GmailError("Gmail access was refused. Check API enablement or reconnect Gmail.", response.status_code)
                    if not response.is_success:
                        raise GmailError("Gmail returned an unexpected response.", 503)
                    return response.json()

            async def pages(path, params, field, maximum):
                found = []
                for _ in range(maximum):
                    value = await get(path, params, optional=path == "/history")
                    if value is None:
                        return None, False
                    found.extend(value.get(field, []))
                    if not value.get("nextPageToken"):
                        return found, True
                    params = params | {"pageToken": value["nextPageToken"]}
                return found, False

            profile = await get("/profile", {"fields": "historyId"})
            checkpoint = profile.get("historyId")
            sessions = self.repository.sessions(account)
            apps = state.get("applications", [])
            links = self.repository.associations(account)
            known_threads = set(self.repository.linked_threads(account)) | {
                thread for app in apps for thread in app.get("threads", []) if ID.fullmatch(thread)
            }
            selected = {}
            order = []
            replies_from = set()
            if state.get("history_id"):
                history, complete = await pages("/history", {"startHistoryId": state["history_id"],
                    "historyTypes": "messageAdded", "maxResults": 100,
                    "fields": "nextPageToken,history(messagesAdded(message(id,threadId)))"}, "history", 3)
                expired = history is None
                if not complete and not expired:
                    errors.append("Gmail history exceeded the per-sync page limit; targeted retrieval was also attempted.")
                for record in history or []:
                    for event in record.get("messagesAdded", []):
                        item = event.get("message", {})
                        if item.get("threadId") in known_threads and ID.fullmatch(item.get("id", "")):
                            selected[item["id"]] = item["threadId"]
            contacts = sorted({address for item in [*sessions, *apps] for address in item.get("emails", item.get("recipients", []))
                               if EMAIL.fullmatch(address) and address != account})[:30]
            query_window = "newer_than:60d"
            if state.get("last_sync") and not expired:
                query_window = f"after:{int((datetime.fromisoformat(state['last_sync']) - timedelta(days=3)).timestamp())}"
            # Sent is queried first so an outgoing match can establish context for a reply in the same sync.
            queries = [f"in:sent {query_window} {RECRUITMENT_SEARCH}"]
            if contacts:
                queries.insert(0, f"in:sent {query_window} {{" + " ".join("to:" + email for email in contacts) + "}")
            queries.append(f"-in:sent {query_window} {RECRUITMENT_SEARCH}")
            if contacts:
                queries.append(f"-in:sent {query_window} {{" + " ".join("from:" + email for email in contacts) + "}")
            for query in queries:
                items, complete = await pages("/messages", {"q": query, "maxResults": 15,
                    "fields": "messages(id,threadId),nextPageToken"}, "messages", 2)
                if not complete:
                    errors.append("A targeted Gmail query reached its page limit.")
                for item in items:
                    if ID.fullmatch(item.get("id", "")):
                        if item["id"] not in order:
                            order.append(item["id"])
                        selected[item["id"]] = item.get("threadId")
            # Poll relevant threads directly after a cursor reset, catching replies from another recruiter in the thread.
            if expired or not state.get("history_id"):
                thread_batch = sorted(known_threads)[:12]
                if len(known_threads) > len(thread_batch):
                    errors.append("Only the first 12 linked threads were checked directly during cursor recovery.")
                for thread in thread_batch:
                    raw = await get(f"/threads/{thread}", [("format", "metadata"),
                        ("fields", f"messages({MESSAGE_FIELDS})"), *[("metadataHeaders", name) for name in META_HEADERS]], optional=True)
                    for message in (raw or {}).get("messages", [])[-12:]:
                        if ID.fullmatch(message.get("id", "")):
                            selected[message["id"]] = thread
            for message_id in list(dict.fromkeys(order + list(selected))):
                previous = self.repository.get(account, message_id)
                if previous:
                    continue
                captured = await get(f"/messages/{message_id}", [("format", "metadata"), ("fields", MESSAGE_FIELDS),
                    *[("metadataHeaders", name) for name in META_HEADERS]], optional=True)
                item = metadata(captured, account) if captured else None
                if not item:
                    continue
                thread = item["thread_id"]
                association = match_message(item, sessions, apps, links)
                relevant_thread = thread in known_threads or thread in replies_from
                matched = association["application_id"] or association["ambiguous_ids"] or association.get("session")
                if not (relevant_thread or matched or STRONG_RECRUITMENT.search(item["subject"])):
                    continue
                # Gmail returns the snippet only. MIME payloads, raw content and attachments are excluded.
                short = await get(f"/messages/{message_id}", {"format": "full", "fields": "snippet"}, optional=True)
                snippet = " ".join((short or {}).get("snippet", "").split())[:500]
                category, substantive = classify(item, snippet, relevant_thread)
                if item["mailing_list"] and not relevant_thread and not matched:
                    continue
                session = association.pop("session", None)
                app = next((app for app in apps if app["id"] == association["application_id"]), {})
                company = app.get("company") or (session or {}).get("company")
                role = app.get("role") or (session or {}).get("role")
                advertised = (session or {}).get("advertised", app.get("category") == "Internship")
                suggestion = ("Applied" if advertised else "Contacted") if item["direction"] == "sent" else (
                    STATUS.get(category) or ("Response received" if substantive else None))
                clock = datetime.fromisoformat(item["date"])
                followup = (clock + timedelta(days=state.get("followup_days", 7))).isoformat() if item["direction"] == "sent" else None
                deadline = DATE_FRAGMENT.search(item["subject"] + " " + snippet) if category in {
                    "Coding assessment", "Interview invitation", "Interview rescheduling"} else None
                inserted += self.repository.save(account, item | association | {
                    "company": company, "role": role, "preview": snippet, "classification": category, "substantive": substantive,
                    "suggested_status": suggestion, "followup": followup, "deadline_wording": deadline[0].rstrip() if deadline else None,
                    "action_required": category in {"Resume requested", "Additional information requested", "Interview invitation",
                                                    "Interview rescheduling", "Coding assessment", "Offer", "Delivery failure"},
                    "reviewed": False, "advertised": bool(advertised), "opportunity_id": (session or {}).get("opportunity_id"),
                })
                if item["direction"] == "sent":
                    replies_from.add(thread)
            if not errors:
                self.repository.update(history_id=checkpoint, last_sync=now().isoformat(), failures=0, next_sync=None,
                                       last_result={"inserted": inserted, "requests": calls, "errors": [], "cursor_recovered": expired})
                return self.repository.state()["last_result"]
        except SyncLimit:
            errors.append("The request limit was reached. A subset of Gmail messages was reviewed.")
        except GmailError as exc:
            errors.append(str(exc))
            result = self.failed(state, inserted, calls, errors, exc.retry, expired)
            if exc.status == 401:
                self.repository.update(authorization_error=True)
            return result
        return self.failed(state, inserted, calls, errors, 0, expired)

    def failed(self, state, inserted, calls, errors, retry, expired):
        failures = min(state.get("failures", 0) + 1, 6)
        delay = max(retry, min(3600, 30 * 2 ** failures))
        result = {"inserted": inserted, "requests": calls, "errors": errors[:8], "cursor_recovered": expired}
        self.repository.update(failures=failures, next_sync=(now() + timedelta(seconds=delay)).isoformat(), last_result=result)
        return result
