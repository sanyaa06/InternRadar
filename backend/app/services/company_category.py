import re

from app.services.company_evidence import listed_company_evidence
from typing import Literal

CompanyCategory = Literal["Startup", "Scale-up", "Big Tech", "Established enterprise", "Unknown"]

STATUS_CATEGORIES = {
    "startup": "Startup", "early-stage startup": "Startup", "growing startup": "Startup",
    "scale-up": "Scale-up", "scaleup": "Scale-up", "mature scale-up": "Scale-up",
    "big tech": "Big Tech", "established technology company": "Established enterprise",
    "established enterprise": "Established enterprise",
}


def maturity_evidence(company, evidence):
    """Return sourced maturity independently of the saved or manually overridden category."""
    if listing := listed_company_evidence(company, evidence):
        return "mature", "Established enterprise", "Public stock-exchange listing", listing
    status = (company.get("company_status") or "").strip().casefold()
    stage = (company.get("stage") or "").strip().casefold()
    for item in evidence:
        field = item["field"]
        if field == "company_status" and status in STATUS_CATEGORIES:
            label = ("early" if status == "early-stage startup" else "mature" if status.startswith(("mature", "established", "big"))
                     else "growing" if status != "startup" else "unknown")
            return label, STATUS_CATEGORIES[status], f"Company status: {company['company_status']}", item["url"]
        # Historical funding commentary does not establish today's maturity.
        if field != "stage" or not stage or re.search(r"\b(?:when|formerly|previously)\b", stage):
            continue
        if re.fullmatch(r"(?:pre[- ]seed|seed|early[- ]stage)", stage):
            return "early", "Startup", f"Reported stage: {company['stage']}", item["url"]
        if re.fullmatch(r"(?:growth|growth[- ]stage|series [abc])", stage):
            product = company.get("description") or ""
            active_product = bool(re.search(r"\b(?:builds|develops|offers|provides|sells|operates|serves|platform)\b",
                                            product, re.I))
            return ("growing" if active_product or stage.startswith("growth") else "unknown",
                    "Scale-up", f"Reported stage: {company['stage']}", item["url"])
    return "unknown", "Unknown", "No classification evidence", None


def company_category(company, evidence):
    _, category, reason, source = maturity_evidence(company, evidence)
    if "category_override" in company:
        return company["category_override"], "User confirmed", None
    return category, reason, source
