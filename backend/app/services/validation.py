import re
from urllib.parse import urlsplit
from app.schemas.opportunity import StructuredExtraction, Confidence


EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", re.I)


def public_url(value: str) -> bool:
    try:
        parsed = urlsplit(value)
        return bool(parsed.scheme in {"http", "https"} and not parsed.username and
                    re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", parsed.hostname or "", re.I))
    except ValueError:
        return False


def validate_and_sanitize(result: StructuredExtraction, raw_text: str,
                          captured_links: list[str], metadata: dict | None = None) -> tuple[StructuredExtraction, list[str]]:
    warnings: list[str] = []
    evidence_text = (raw_text + "\n" + "\n".join(captured_links) + "\n" + str(metadata or {})).casefold()

    def validate_evidence(value: object, path: str) -> None:
        if isinstance(value, list):
            for index, child in enumerate(value):
                validate_evidence(child, f"{path}[{index}]")
            return
        if isinstance(value, dict):
            if value.get("value") is not None or "title" in value:
                quotes = value.get("evidence")
                valid_quotes = isinstance(quotes, list) and bool(quotes) and all(
                    isinstance(quote, str) and quote.strip() and quote.casefold() in evidence_text
                    for quote in quotes
                )
                if not valid_quotes:
                    value["confidence"] = Confidence.low
                    value["evidence"] = []
                    warnings.append(f"{path}: direct supporting evidence is missing or not present in captured input")
            for key, child in value.items():
                if key not in {"value", "evidence", "confidence", "method"}:
                    validate_evidence(child, f"{path}.{key}")

    payload = result.model_dump(mode="python")
    validate_evidence(payload, "structured")
    result = StructuredExtraction.model_validate(payload)
    seen_roles = set()
    distinct_roles = []
    for role in result.role_titles:
        key = re.sub(r"\W+", "", role.title.casefold())
        if not role.evidence or not key or key in seen_roles or re.match(
            r"^(urgent\b|hiring\b|we are\b|apply\b|multiple positions\b|guaranteed\b|internships?\b)",
            role.title.strip(), re.I,
        ):
            continue
        seen_roles.add(key)
        distinct_roles.append(role)
    result.role_titles = distinct_roles
    if result.location and isinstance(result.location.value, str) and re.fullmatch(
        r"remote|work from home|wfh|online", result.location.value.strip(), re.I,
    ):
        if result.work_mode is None:
            result.work_mode = result.location
        result.location = None
    result.skill_groups = [
        group for group in result.skill_groups
        if group.evidence.strip() and group.evidence.casefold() in raw_text.casefold()
        and all(skill.casefold() in group.evidence.casefold() for skill in group.skills)
        and group.minimum_required <= len(set(group.skills))
        and (group.type == "any_of" or group.minimum_required == len(group.skills))
    ]

    for item in result.application_urls:
        if not isinstance(item.value, str) or not public_url(item.value):
            item.value = None
            warnings.append("An invalid application URL was removed")
        elif item.value not in captured_links and item.value not in raw_text:
            item.value = None
            warnings.append("An application URL absent from captured data was removed")
        else:
            url = urlsplit(item.value)
            host = url.hostname or ""
            portal = host in {"forms.gle", "jobs.lever.co", "boards.greenhouse.io", "job-boards.greenhouse.io"} or (
                host == "docs.google.com" and url.path.startswith("/forms/"))
            contextual = any(
                re.search(r"(?:apply|application form|application link|submit your application)", quote, re.I)
                and (item.value in quote or item.value in captured_links)
                for quote in item.evidence
            )
            if host in {"react.js", "vue.js", "node.js", "react.dev", "vuejs.org", "nodejs.org", "github.com"} or not (portal or contextual):
                item.value = None
                warnings.append("An application URL without application context was removed")

    for item in result.application_emails:
        if not isinstance(item.value, str) or not EMAIL_RE.match(item.value):
            item.value = None
            warnings.append("An invalid application email was removed")
        elif item.value not in raw_text:
            item.value = None
            warnings.append("An application email absent from the raw post was removed")

    category = result.opportunity_category.value if result.opportunity_category else None
    if not result.role_titles and category in (None, "Internship opening", "Job opening", "Hiring signal"):
        warnings.append("No individual roles were extracted")

    return result, warnings
