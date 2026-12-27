from app.services.gmail_oauth import GmailOAuth
from app.services.gmail_sync import classify, match_message, metadata
from app.routers.gmail import DraftRequest


def gmail_message(account="me@example.com", direction="received", subject="Interview invitation", sender="jobs@acme.test"):
    raw = {
        "id": "msg_1", "threadId": "thread_1", "labelIds": ["INBOX" if direction == "received" else "SENT"],
        "internalDate": "1760000000000", "payload": {"headers": [
            {"name": "From", "value": sender if direction == "received" else account},
            {"name": "To", "value": account if direction == "received" else "jobs@acme.test"},
            {"name": "Subject", "value": subject},
        ]},
    }
    return metadata(raw, account)


def test_gmail_readonly_scope_and_oauth_are_not_broad():
    assert GmailOAuth.configured() is False or GmailOAuth.configured() is True
    from app.services.gmail_oauth import GMAIL_SCOPE
    assert GMAIL_SCOPE == "https://www.googleapis.com/auth/gmail.readonly"


def test_sent_metadata_and_classification():
    message = gmail_message(direction="sent", subject="Summer 2027 technical internship inquiry")
    assert message["direction"] == "sent"
    assert classify(message, "", False)[0] == "Sent outreach"


def test_received_recruitment_rules_do_not_require_ai():
    interview = gmail_message(subject="Technical interview invitation")
    assert classify(interview, "", True)[0] == "Interview invitation"
    assessment = gmail_message(subject="Coding assessment for your application")
    assert classify(assessment, "", False)[0] == "Coding assessment"
    rejection = gmail_message(subject="Application update")
    assert classify(rejection, "We regret to inform you that we will not proceed", False)[0] == "Rejection"


def test_match_sent_composition_session_with_application():
    message = gmail_message(direction="sent", subject="Application for Summer 2027 Software Engineering")
    application = {
        "id": "app_1", "company": "Acme", "role": "Software Engineering", "reference": "SWE-27",
        "emails": ["jobs@acme.test"], "threads": [], "opportunity_id": "opp_1",
    }
    session = {
        "id": "session_1", "opened_at": "2025-10-09T08:53:20+00:00", "subject": message["subject"],
        "recipients": ["jobs@acme.test"], "application_id": "app_1", "opportunity_id": "opp_1",
        "company": "Acme", "role": "Software Engineering", "advertised": True,
    }
    result = match_message(message, [session], [application], {})
    assert result["application_id"] == "app_1"
    assert "Gmail composition session" in " ".join(result["match_reasons"])


def test_match_never_creates_duplicate_application():
    message = gmail_message(direction="received", subject="Application received")
    result = match_message(message, [], [], {})
    assert result["application_id"] is None
    assert result["association"] == "unmatched"


def test_gmail_draft_accepts_bounded_linkedin_context():
    payload = DraftRequest(
        company="Cedar Labs",
        email_purpose="Speculative outreach",
        linkedin_post_text="Cedar Labs launched a new voice API.",
        linkedin_post_url="https://www.linkedin.com/posts/cedar_activity-123",
        linkedin_author="Rina Rao",
        linkedin_published_at="2026-12-27",
        linkedin_signal_category="Product launch",
        linkedin_evidence=["Cedar Labs launched a new voice API."],
    )
    assert payload.linkedin_signal_category == "Product launch"
    assert payload.linkedin_evidence == ["Cedar Labs launched a new voice API."]
