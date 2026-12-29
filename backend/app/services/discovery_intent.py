"""Local query interpretation and evidence-first matching for targeted discovery."""
import math
import re
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

EXPANSION_VERSION = "4d-intent-v1"
MIN_RELEVANCE = 60
CONCEPTS = {
    "voice ai": (
        ("voice ai", "voice agent", "voice agents", "conversational voice", "voice automation", "ai voice"),
        ("speech recognition", "speech synthesis", "text to speech", "speech to text", "tts", "asr",
         "telephony automation", "audio intelligence", "voice bot", "voice bots", "voicebot", "voice calling", "voice channel"),
    ),
    "fintech": (
        ("fintech", "financial infrastructure", "digital lending", "payment infrastructure", "payment gateway"),
        ("payments", "payment processing", "lending", "credit underwriting", "embedded finance", "banking api",
         "neobank", "credit risk", "financial services", "lenders"),
    ),
    "developer tools": (
        ("developer tools", "developer tooling", "developer platform", "developer infrastructure", "devtools"),
        ("api gateway", "api tooling", "api testing", "apis for developers", "api platform", "sdk", "devops",
         "observability", "software testing", "ci cd", "cloud infrastructure", "build tools", "code review",
         "unified api", "mcp server", "mcp servers", "developer api"),
    ),
    "document automation": (
        ("document automation", "document processing", "intelligent document processing"),
        ("ocr", "document extraction", "invoice extraction", "document understanding"),
    ),
    "cybersecurity": (
        ("cybersecurity", "security platform", "application security"),
        ("threat detection", "security monitoring", "identity management", "cloud security", "endpoint security"),
    ),
    "healthtech": (
        ("healthtech", "digital health", "health technology"),
        ("telemedicine", "clinical workflow", "healthcare software", "medical imaging"),
    ),
    "climate tech": (
        ("climate tech", "climatetech", "climate technology"),
        ("carbon accounting", "renewable energy", "battery storage", "emissions monitoring"),
    ),
    "artificial intelligence": (
        ("artificial intelligence", "ai", "machine learning"),
        ("deep learning", "mlops", "generative ai", "language models"),
    ),
}
INDIAN_PLACES = {"bengaluru", "delhi", "gurugram", "mumbai", "pune", "chennai", "hyderabad", "noida",
                 "kolkata", "kochi", "ahmedabad", "coimbatore", "jaipur"}
INDUSTRIES = {"fintech", "healthtech", "climate tech", "cybersecurity"}
PLACES = {
    "delhi ncr": ("delhi ncr", "delhi national capital region", "national capital region", "ncr"),
    "bengaluru": ("bangalore", "bengaluru"), "delhi": ("delhi", "new delhi"),
    "gurugram": ("gurugram", "gurgaon"), "mumbai": ("mumbai", "bombay"),
    **{place: (place,) for place in ("india", "pune", "chennai", "hyderabad", "noida", "kolkata", "kochi",
                                     "ahmedabad", "coimbatore", "jaipur", "singapore", "london", "berlin", "toronto", "new york", "san francisco", "remote")},
}
STOP = set(("a an and are based build building companies company early find focusing for from has have in is "
            "last me of on only please prefer preferably ideally recent recently seeking show small startup startups team teams tech "
            "technology the to using which who with working").split())
STAGES = r"pre seed|seed|series [a-f]|bootstrapped"


def normalize(text):
    text = unicodedata.normalize("NFKC", text or "").casefold()
    return " ".join(re.findall(r"[^\W_]+", text, re.UNICODE))


def has(text, phrase):
    return f" {phrase} " in f" {text} "


def parse_intent(query):
    normalized = normalize(query)
    parts = re.split(r"\b(?:excluding|exclude|without|except|not including)\b", normalized, maxsplit=1)
    topic = parts[0].strip()
    excluded = parts[1].strip() if len(parts) > 1 else ""
    concepts = [key for key, aliases in CONCEPTS.items() if any(has(topic, phrase) for phrase in (key, *aliases[0]))]
    if not (set(concepts) - {"artificial intelligence"}):
        specific = [key for key, aliases in CONCEPTS.items() if key != "artificial intelligence"
                    and any(has(topic, phrase) for phrase in aliases[1])]
        concepts = specific or concepts
    if any(key != "artificial intelligence" for key in concepts):
        concepts = [key for key in concepts if key != "artificial intelligence"]
    elif concepts == ["artificial intelligence"]:
        # Keep a more specific unrecognized topic such as "warehouse robotics AI".
        other = [word for word in topic.split() if word not in STOP | {"ai", "artificial", "intelligence", "ml"}
                 and not any(word in alias.split() for options in PLACES.values() for alias in options)]
        if other and not any(has(topic, term) for term in ("artificial intelligence", "machine learning")):
            concepts = []
    location = next(((place, aliases) for place, aliases in PLACES.items() if place not in {"india", "remote"}
                     and any(has(topic, alias) for alias in aliases)), None)
    if not location:
        location = next(((place, PLACES[place]) for place in ("india", "remote") if has(topic, place)), None)
    if not location and (explicit := re.search(r"\b(?:based in|headquartered in) ([\w ]+?)(?=\s+(?:with|and|hiring)\b|$)", topic)):
        location = (explicit[1], (explicit[1],))
    size = re.search(r"\b(under|fewer than|less than|up to|at most|maximum(?: of)?) (\d{1,5}) (?:employees|people|staff)\b", topic)
    stage = re.search(rf"\b({STAGES})\b", topic)
    early = has(topic, "early stage")
    recency = re.search(r"\b(?:last|past|within) (\d{1,3}) (days?|weeks?|months?|years?)\b", topic)
    factors = {"d": 1, "w": 7, "m": 30, "y": 365}
    days = min(3650, int(recency[1]) * factors[recency[2][0]]) if recency else None
    hiring = ("internship" if re.search(r"\b(?:hiring|offering|with|open) (?:\w+ ){0,3}intern(?:ships?|s)?\b", topic)
              else "engineering" if re.search(r"\b(?:hiring|recruiting|seeking) (?:\w+ ){0,3}(?:engineers?|developers?)\b", topic)
              else "any" if has(topic, "hiring") else None)
    mandatory = {}
    soft = {}
    if location:
        aliases = list(location[1])
        if location[0] == "delhi ncr":
            aliases.extend(("delhi", "new delhi", "noida", "greater noida", "gurugram", "gurgaon", "ghaziabad", "faridabad"))
        if location[0] == "india":
            aliases.extend(alias for place, values in PLACES.items()
                           if place in INDIAN_PLACES for alias in values)
        target = soft if any(re.search(rf"\b(?:prefer|preferably|ideally)(?: in)? {re.escape(alias)}\b", topic)
                             for alias in location[1]) else mandatory
        target["location"] = {"name": location[0], "aliases": aliases}
    if has(topic, "remote") and location and location[0] != "remote":
        mandatory["remote"] = True
    if size:
        mandatory["max_team_size"] = max(0, int(size[2]) - int(size[1] in {"under", "less than", "fewer than"}))
    if stage:
        target = soft if re.search(r"\b(?:prefer|preferably|ideally)\s+(?:at )?$", topic[:stage.start()]) else mandatory
        target["stage"] = stage[1]
    if days is not None:
        mandatory["recency_days"] = days
    if hiring:
        mandatory["hiring"] = hiring
    if excluded:
        mandatory["exclude"] = [term.strip() for term in re.split(r"\band\b|\bor\b", excluded) if term.strip()][:5]
    fallback = topic
    if location:
        for alias in sorted(location[1], key=len, reverse=True):
            fallback = re.sub(rf"\b{re.escape(alias)}\b", " ", fallback)
    for expression in (size, stage, recency):
        if expression:
            fallback = fallback.replace(expression[0], " ")
    words = list(dict.fromkeys(
        word for word in fallback.split() if len(word) > 1 and not word.isdigit()
        and word not in STOP | {"hiring", "recruiting", "intern", "internships", "interns", "engineering", "engineers", "developers",
                                "employees", "people", "funding", "funded", "recently", "remote", "india", "headquartered"}
    ))[:8] if not concepts else []
    return {
        "concepts": concepts, "industry": next((key for key in concepts if key in INDUSTRIES), None),
        "technical_domain": next((key for key in concepts if key not in INDUSTRIES), None),
        "keywords": words, "mandatory": mandatory,
        "soft": soft | {key: value for key, value in (("max_team_size", 50 if has(topic, "small") and not size else None),
                                                      ("early_stage", True if early and not stage else None),
                                                      ("recent", True if any(has(topic, term) for term in ("recent", "recently")) and not recency else None))
                        if value is not None},
        "related_concepts": list(dict.fromkeys(term for key in concepts for term in CONCEPTS[key][1])),
    }


def expand_query(query, intent, limit):
    preferences = intent["soft"] | intent["mandatory"]
    location = preferences.get("location", {}).get("name", "")
    stage = preferences.get("stage", "")
    hire = intent["mandatory"].get("hiring")
    hiring = {"internship": "hiring interns", "engineering": "hiring engineers", "any": "hiring"}.get(hire, "")
    themes = intent["concepts"] or [" ".join(intent["keywords"])]
    related = intent["related_concepts"]
    expanded = [" ".join(query.split())]
    if location and not intent["concepts"] and not intent["keywords"]:
        place = "New Delhi" if location == "delhi" else location
        expanded.extend(f"{prefix} in {place}" for prefix in (
            "Startups", "Early-stage technology startups", "Seed-funded software startups", "Recently funded startups",
        ))
    for term in (*themes, *related[:3]):
        if term:
            expanded.append(" ".join(part for part in (term, "startups", location, stage, hiring) if part))
    distinct = {}
    for item in expanded:
        distinct.setdefault(normalize(item), item)
    return list(distinct.values())[:limit]


@dataclass(frozen=True)
class Match:
    score: int
    classification: str
    terms: list[str]


def valid_excerpt(text):
    # Keep positive evidence independent of common negation and speculative language.
    return normalize(" ".join(sentence for sentence in re.split(r"[.!?;\n]", text)
                              if not re.search(r"\b(?:not (?:a|an|using|building|offering)|no plans|might build|could build)\b",
                                               sentence, re.I)))


def topic_match(intent, text):
    text = valid_excerpt(text)
    if not text or any(has(text, term) for term in intent["mandatory"].get("exclude", [])):
        return None
    groups = intent["concepts"]
    words = intent["keywords"]
    if groups:
        direct, related = [], []
        for concept in groups:
            first, second = CONCEPTS[concept]
            direct += [term for term in first if has(text, term)]
            related += [term for term in second if has(text, term)]
        if "voice ai" in groups and not (direct or related) and re.search(
                r"\b(?:ai agents?|conversational ai)\b.{0,95}\b(?:whatsapp|channels?)\b.{0,25}\bvoice\b", text):
            related.append("AI agents with a voice channel")
        if direct:
            return Match(min(99, 90 + 3 * len(direct) + len(related)), "direct", direct + related)
        if related:
            return Match(min(81, 66 + 4 * len(related)), "related", related)
        return Match(60, "exploratory", []) if intent.get("exploratory") else None
    found = [word for word in words if has(text, word)]
    if words:
        if len(found) < math.ceil(.75 * len(words)):
            return Match(60, "exploratory", []) if intent.get("exploratory") else None
        return Match(86 if len(found) == len(words) else 64, "direct" if len(found) == len(words) else "weak", found)
    if intent["mandatory"].keys() - {"exclude"}:
        return Match(60, "constraint match", [])
    return Match(60, "exploratory", []) if intent.get("exploratory") else None


def as_date(value):
    try:
        stamp = datetime.fromisoformat(value)
        return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def location_matches(location, value):
    normalized = normalize(value)
    if location["name"] == "delhi":
        # A regional address is not proof of a Delhi city headquarters.
        normalized = re.sub(r"\b(?:new )?delhi (?:ncr|national capital region)\b", "", normalized)
        if any(has(normalized, city) for city in ("noida", "gurugram", "gurgaon", "ghaziabad", "faridabad")):
            return any(normalize(part) in {"delhi", "new delhi"} for part in re.split(r"[;/]", value))
    return any(has(normalized, alias) for alias in location["aliases"])


def constraints_match(intent, company, published=(), opening_kinds=()):
    required = intent["mandatory"]
    if location := required.get("location"):
        company_location = normalize(" ".join(value for key in ("location", "remote") if (value := company.get(key))))
        if not location_matches(location, company_location):
            return False
    if "max_team_size" in required and (company.get("size") is None or company["size"] > required["max_team_size"]):
        return False
    if required.get("remote") and not has(normalize(company.get("remote")), "remote"):
        return False
    if "stage" in required and normalize(company.get("stage")) != required["stage"]:
        return False
    clock = datetime.now(timezone.utc)
    if "recency_days" in required and not any(clock - timedelta(days=required["recency_days"]) <= stamp <= clock
                                             for value in published if (stamp := as_date(value))):
        return False
    hiring = required.get("hiring")
    if hiring == "internship" and "Internship opening" not in opening_kinds:
        return False
    if hiring == "engineering" and not ({"Engineering hiring", "Founding engineer hiring"} & set(opening_kinds)):
        return False
    if hiring == "any" and not opening_kinds:
        return False
    return True


def search_rank(relevance, company, published, intent):
    stamp = as_date(published)
    age = (datetime.now(timezone.utc) - stamp).days if stamp else None
    freshness = max(0, 100 - 2 * max(0, age)) if age is not None else 0
    score = round(.60 * relevance + .15 * (company.get("technical_fit") or 0)
                  + .10 * (company.get("opportunity_signals") or 0) + .10 * freshness
                  + .05 * (company.get("outreach_suitability") or 0), 2)
    soft = intent["soft"]
    score += 1 if "max_team_size" in soft and 0 < (company.get("size") or float("inf")) <= soft["max_team_size"] else 0
    score += 1 if soft.get("early_stage") and normalize(company.get("stage")) in {"seed", "pre seed", "bootstrapped", "series a"} else 0
    score += 1 if soft.get("recent") and age is not None and 0 <= age <= 30 else 0
    score += 1 if soft.get("stage") and soft["stage"] == normalize(company.get("stage")) else 0
    if location := soft.get("location"):
        if any(has(normalize(company.get("location")), alias) for alias in location["aliases"]):
            score += 1
    return min(100, score)
