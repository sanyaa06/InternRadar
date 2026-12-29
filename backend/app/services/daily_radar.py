"""Local daily shortlist selection, scheduling and persistence."""
import json
import re
from datetime import datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.services.company_evidence import LISTICLE
from app.services.discovery_intent import location_matches, parse_intent

from pydantic import BaseModel, Field, field_validator


class RadarSettings(BaseModel):
    enabled: bool = False
    time: str = Field("09:00", pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    timezone: str = Field("UTC", max_length=80)
    startup_only: bool = True
    tavily_cap: int = Field(3, ge=0, le=3)
    cooldown_days: int = Field(21, ge=0, le=60)
    diversity_weight: int = Field(3, ge=0, le=10)
    mode: Literal["eco", "smart"] = "eco"
    ai_provider: Literal["auto", "gemini", "groq"] = "auto"
    ai_budget_version: Literal[2] = 2
    ai_requests: int = Field(6, ge=0, le=6)
    ai_tokens: int = Field(15000, ge=0, le=60000)
    required_location: bool = False
    required_work_mode: bool = False
    strict_startup_categories: bool = False
    approved_context: str | None = None
    groq_approved_context: str | None = None
    reverse_provider_roles: bool = False
    enabled_since: datetime | None = None

    @field_validator("timezone")
    @classmethod
    def valid_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValueError("Choose a valid IANA time zone.") from None
        return value


class TrackerSignal(BaseModel):
    company: str = Field(max_length=200)
    startup_id: str = Field("", max_length=120)
    domain: str = Field("", max_length=253)
    contacted_at: str | None = Field(None, max_length=40)


def schedule(settings, instant):
    local = instant.astimezone(ZoneInfo(settings.timezone))
    target = datetime.combine(local.date(), time.fromisoformat(settings.time), local.tzinfo)
    return local.date().isoformat(), local >= target, target


def next_schedule(settings, instant, shortlist):
    _, due, target = schedule(settings, instant)
    if shortlist:
        target += timedelta(days=1)
    elif due:
        target = instant
    return target.isoformat() if settings.enabled else None


def company_key(value):
    return " ".join(re.findall(r"\w+", value.casefold()))


def select_shortlist(companies, tracker, settings, instant, profile, history=None, *, limit=10, ai_scores=None,
                     day=None, all_time=None, allow_repeat=False, excluded=None):
    entries = []
    listicle_urls = set()
    history = history or {}
    ai_scores = ai_scores or {}
    seen = set()
    day = day or instant.date().isoformat()
    all_time = all_time or history
    by_id, by_name, by_domain = {}, {}, {}
    for item in tracker:
        by_id.setdefault(item.startup_id, []).append(item)
        by_name.setdefault(company_key(item.company), []).append(item)
        if item.domain:
            by_domain.setdefault(item.domain, []).append(item)
    career = profile.career
    allowed_modes = set(career.work_modes)
    for company in companies:
        if (company.get("entity_type", "company") != "company" or company.get("radar_quarantine") or company.get("dismissed") or company.get("identity_review") or not company.get("description")
                or not company.get("source_url")):
            continue
        if settings.required_location and not any(
            location_matches(parse_intent(place)["mandatory"].get("location") or
                             {"name": place.casefold(), "aliases": [place.casefold()]}, company.get("location") or "")
            for place in [*career.cities, *career.countries]
        ) and (career.cities or career.countries):
            continue
        startup = company["category"] in {"Startup", "Scale-up"}
        if settings.strict_startup_categories and not startup:
            continue
        remote = (company.get("remote") or "").casefold()
        if settings.required_work_mode and allowed_modes and not any(mode.casefold() in remote for mode in allowed_modes):
            continue
        name = company_key(company["name"])
        aliases = {name, *(company_key(value) for value in company.get("aliases", []))}
        application_history = [
            *by_id.get(company["id"], []), *by_domain.get(company.get("domain"), []),
            *(item for alias in aliases for item in by_name.get(alias, [])),
        ]
        recent = [signal for signal in company["signals"] if signal["freshness"] == "fresh" and signal.get("published")]
        last_recommended = all_time.get(company["id"])
        meaningful = [signal for signal in recent if last_recommended and signal["published"] > last_recommended
                      and signal["kind"] in {"Internship opening", "Funding announcement", "Grant award",
                                             "Job opening", "Public technical activity"}]
        if last_recommended and not meaningful and not allow_repeat:
            if excluded is not None:
                excluded.add(company["id"])
            continue
        contacted = max((item.contacted_at for item in application_history if item.contacted_at), default=None)
        if contacted and not any(signal["published"][:10] > contacted[:10] for signal in recent):
            continue
        match = [reason for reason in company["reasons"] if reason not in {
            "Matches known stage or team-size preferences", "Funding announcement", "Internship opening",
        }]
        if domain := company.get("industry") or next(iter(company.get("domains") or []), None):
            match.insert(0, f"Sourced product area: {domain}")
        if recent:
            activity = meaningful[0] if meaningful else recent[0]
            match.append(f"{activity['kind']} reported {activity['published'][:10]}")
        novelty = ("New company activity" if meaningful else "Previously recommended" if last_recommended else
                   "Newly discovered" if company["first_seen"][:10] == day else "New to your radar")
        stage_component = company.get("components", {}).get("stage_size") or 0
        # The general discovery score has built-in early-stage defaults. Radar only uses them
        # as a maturity preference when the user saved stage preferences explicitly.
        stage_adjustment = 0 if profile.stages or not company.get("components") else round(stage_component * .15)
        weight = company["score"] - stage_adjustment + (15 if startup and settings.startup_only else 0) + (5 if recent else 0)
        evidence_hosts = {item["url"].split("/")[2] for item in company.get("evidence", []) if "://" in item["url"]}
        weight += min(len(evidence_hosts), 3) * 2
        weight += {"Newly discovered": 22, "New to your radar": 16, "New company activity": 4}.get(novelty, 0)
        if company["watchlist"]:
            weight += 6
            match.append("On your watchlist")
        if application_history and not contacted:
            weight -= 8
        if contacted:
            match.insert(0, "New activity since your last contact")
        if any(mode.casefold() in remote for mode in allowed_modes):
            weight += 5
            match.append("Matches a preferred work arrangement")
        if any(industry.casefold() in (company.get("industry") or "").casefold() for industry in profile.industries):
            weight += 5
            match.append("Matches a preferred industry")
        advertised = bool(company["confirmed_internship"])
        if advertised and career.stage in {"Student", "Recent graduate / Fresher"}:
            weight += 4
        if advertised and (career.availability or career.season or
                           (career.start_date and career.start_date > instant.date())):
            match.append("Confirm the start date against your availability")
        result = {key: company.get(key) for key in (
            "id", "name", "description", "website", "location", "category", "domains", "industry", "category_source",
            "source_url", "first_seen", "watchlist", "confirmed_internship", "primary_source", "stage", "remote", "maturity", "maturity_source",
        )}
        result["novelty"] = novelty
        result["maturity"] = company.get("maturity") or "unknown"
        relevant = next((reason for reason in match if reason.startswith("Technical interests:")), "")
        if relevant:
            match.remove(relevant)
            relevant = "Relevant area: " + relevant.removeprefix("Technical interests: ")
        rationale = [relevant, *match[:2]]
        if not any(rationale) and company.get("maturity_source"):
            rationale.append(company.get("maturity_reason") or "")
        result["reason"] = " · ".join(filter(None, rationale))
        board = company.get("board_hiring")
        if board:
            result["hiring"] = {key: board[key] for key in ("status", "board_url", "provider")}
        result["signal"] = next((signal for signal in recent if advertised and signal["kind"] == "Internship opening"),
                                recent[0] if recent else None)
        evaluation = ai_scores.get(company["id"])
        local = company.get("technical_fit") or 0
        matching_industry = any(industry.casefold() in (company.get("industry") or "").casefold()
                                for industry in profile.industries)
        result["recommendation_type"] = ("strong" if local >= 60 or evaluation == 3 else
                                         "adjacent" if local > 0 or matching_industry or evaluation == 2 else "exploratory")
        if evaluation is not None:
            weight += evaluation * 3
            result["assessment"] = "AI relevance assessment informed ranking."
        if LISTICLE.search(company.get("source_title") or ""):
            listicle_urls.add(company["source_url"])
        entries.append((weight, result, company.get("domain")))
    recommendations = []
    frequency = {}
    featured_listicles = set()
    maturity_targets = {"early": 4, "growing": 4, "mature": 1}

    def buckets(row):
        return [(key, str(value).casefold()) for key, value in (
            ("source", row.get("primary_source")), ("industry", row.get("industry")),
            ("domain", next(iter(row["domains"] or []), None)), ("stage", row.get("stage")),
        ) if value]

    while entries and len(recommendations) < limit:
        def priority(entry):
            score, row, _ = entry
            penalty = min(15, sum(frequency.get(key, 0) for key in buckets(row)) * settings.diversity_weight)
            maturity = row["maturity"]
            bonus = 14 if limit == 10 and frequency.get(("maturity", maturity), 0) < maturity_targets.get(maturity, 0) else 0
            if limit == 10 and row["recommendation_type"] == "exploratory" and not frequency.get(("mix", "exploratory")):
                bonus += 8
            return (-(score - penalty + bonus), row["name"].casefold(), row["id"])
        chosen = min(entries, key=priority)
        entries.remove(chosen)
        _, row, domain = chosen
        keys = {("name", company_key(row["name"])), ("id", row["id"])}
        if domain:
            keys.add(("domain", domain))
        if seen.intersection(keys) or row["source_url"] in featured_listicles:
            continue
        seen.update(keys)
        recommendations.append(row)
        if row["source_url"] in listicle_urls:
            featured_listicles.add(row["source_url"])
        maturity_key = ("maturity", row["maturity"])
        frequency[maturity_key] = frequency.get(maturity_key, 0) + 1
        mix_key = ("mix", row["recommendation_type"])
        frequency[mix_key] = frequency.get(mix_key, 0) + 1
        for key in buckets(row):
            frequency[key] = frequency.get(key, 0) + 1
    return recommendations


class RadarStore:
    def __init__(self, store):
        self.store = store

    @staticmethod
    def read_settings(row):
        if not row:
            return RadarSettings()
        data = json.loads(row[0])
        if "ai_budget_version" not in data:
            for field, old_default in (("ai_requests", 2), ("ai_tokens", 5000)):
                if data.get(field) == old_default:
                    data.pop(field)
        return RadarSettings.model_validate(data)

    def config(self, settings=None, instant=None):
        with self.store.connect() as db:
            row = db.execute("SELECT data FROM daily_radar_config WHERE id=1").fetchone()
            current = self.read_settings(row)
            if settings is None:
                return current
            settings.approved_context = current.approved_context
            settings.groq_approved_context = current.groq_approved_context
            settings.enabled_since = (current.enabled_since or instant) if settings.enabled else None
            db.execute("INSERT OR REPLACE INTO daily_radar_config VALUES (1,?)", (settings.model_dump_json(),))
            return settings

    def approve(self, fingerprint, provider="gemini"):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM daily_radar_config WHERE id=1").fetchone()
            settings = self.read_settings(row)
            if provider == "gemini":
                settings.approved_context = fingerprint
            else:
                settings.groq_approved_context = fingerprint
            db.execute("INSERT OR REPLACE INTO daily_radar_config VALUES (1,?)", (settings.model_dump_json(),))

    def last_generated(self):
        with self.store.connect() as db:
            return db.execute("SELECT max(generated) FROM daily_radar_runs").fetchone()[0]

    def history(self, day, cooldown=None, *, before=None):
        cutoff = (datetime.fromisoformat(day).date() - timedelta(days=cooldown)).isoformat() if cooldown is not None else ""
        with self.store.connect() as db:
            rows = db.execute("""SELECT day, generated, recommendations FROM daily_radar_runs WHERE day BETWEEN ? AND ? AND status<>'cancelled'
                                UNION ALL SELECT day, generated, recommendations FROM daily_radar_archive WHERE day BETWEEN ? AND ?
                                ORDER BY day, generated""", (cutoff, day, cutoff, day)).fetchall()
            return {item["id"]: row["generated"] or row["day"] for row in rows if not before or not row["generated"] or row["generated"] < before
                    for item in json.loads(row["recommendations"])}

    @staticmethod
    def archive(db, day):
        db.execute("""INSERT OR IGNORE INTO daily_radar_archive(day,generated,discovery_run,recommendations)
                      SELECT day,generated,discovery_run,recommendations FROM daily_radar_runs WHERE day=? AND generated IS NOT NULL""", (day,))

    def source_counts(self):
        counts = {}
        with self.store.connect() as db:
            rows = db.execute("SELECT recommendations FROM daily_radar_runs ORDER BY day DESC LIMIT 30").fetchall()
            for row in rows:
                for item in json.loads(row[0]):
                    if source := item.get("primary_source"):
                        counts[source] = counts.get(source, 0) + 1
                    if hiring := item.get("hiring"):
                        counts[hiring["provider"]] = counts.get(hiring["provider"], 0) + 1
        return counts

    def tracker(self, items=None):
        with self.store.connect() as db:
            if items is not None:
                db.execute("INSERT OR REPLACE INTO daily_radar_tracker VALUES (1,?)",
                           (json.dumps([item.model_dump() for item in items]),))
            row = db.execute("SELECT data FROM daily_radar_tracker WHERE id=1").fetchone()
            return [TrackerSignal.model_validate(item) for item in json.loads(row[0])] if row else []

    def read(self, day):
        with self.store.connect() as db:
            row = db.execute("SELECT * FROM daily_radar_runs WHERE day=?", (day,)).fetchone()
            return dict(row) | {"recommendations": json.loads(row["recommendations"])} if row else None

    def claim(self, day, instant, mode: Literal["generate", "refresh", "scheduled"]):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM daily_radar_runs WHERE day=?", (day,)).fetchone()
            if row:
                live = row["status"] == "running" and datetime.fromisoformat(row["started"]) > instant - timedelta(minutes=6)
                retry = row["status"] == "running" and not live and not row["generated"]
                if live or (mode != "refresh" and not retry):
                    return False
                if retry and mode == "scheduled" and row["tavily_credits"]:
                    return False
                db.execute("UPDATE daily_radar_runs SET status='running', started=? WHERE day=?", (instant.isoformat(), day))
            else:
                db.execute("INSERT INTO daily_radar_runs(day, started, status) VALUES (?, ?, 'running')", (day, instant.isoformat()))
            return True

    def resume(self, day, instant):
        with self.store.connect() as db:
            db.execute("UPDATE daily_radar_runs SET status='running', started=? WHERE day=? AND status='cancelled'",
                       (instant.isoformat(), day))

    def search_usage(self, day, db=None):
        if db is None:
            with self.store.connect() as connection:
                return self.search_usage(day, connection)
        total = db.execute("SELECT tavily_credits FROM daily_radar_runs WHERE day=?", (day,)).fetchone()
        manual = db.execute("SELECT credits FROM daily_radar_manual_search WHERE day=?", (day,)).fetchone()
        total, manual = (total[0] if total else 0), (manual[0] if manual else 0)
        return {"automatic": max(0, total - manual), "manual": manual}

    def remaining(self, day, cap, manual_start=None):
        usage = self.search_usage(day)
        spent = usage["automatic"] if manual_start is None else usage["manual"] - manual_start
        return max(0, cap - spent)

    def charge(self, day, cap, manual_start=None):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            usage = self.search_usage(day, db)
            spent = usage["automatic"] if manual_start is None else usage["manual"] - manual_start
            if spent >= cap:
                return False
            updated = db.execute("UPDATE daily_radar_runs SET tavily_credits=tavily_credits+1 WHERE day=? AND status='running'", (day,))
            if updated.rowcount and manual_start is not None:
                db.execute("""INSERT INTO daily_radar_manual_search VALUES (?,1)
                              ON CONFLICT(day) DO UPDATE SET credits=credits+1""", (day,))
            return bool(updated.rowcount)

    @staticmethod
    def persist_shortlist(db, day, instant, status, recommendations, discovery_run=None):
        if recommendations or not db.execute(
            "SELECT 1 FROM daily_radar_runs WHERE day=? AND json_array_length(recommendations)>0", (day,)
        ).fetchone():
            RadarStore.archive(db, day)
            db.execute("UPDATE daily_radar_runs SET status=?, generated=?, recommendations=?, discovery_run=? WHERE day=?",
                       (status, instant.isoformat(), json.dumps(recommendations), discovery_run, day))
            return False
        db.execute("UPDATE daily_radar_runs SET status=? WHERE day=?", ("unchanged" if status == "completed" else status, day))
        return True

    def finish(self, day, instant, status, recommendations, discovery_run=None):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            return self.persist_shortlist(db, day, instant, status, recommendations, discovery_run)


def contribution_report(company, profile, evidence, suggestions):
    facts = [row for row in evidence if {"description", "Discovery: Scoped company excerpt"}.intersection(row["fields"])
             and not any(field.startswith(("Hiring:", "Evidence type:")) for field in row["fields"])][:3]
    context = " ".join(row["quote"] for row in facts).casefold()
    def relevant(value):
        return bool(value and re.search(r"(?<!\w)" + re.escape(value.casefold()) + r"(?!\w)", context))
    skills = list(dict.fromkeys([*profile.career.skills, *profile.languages, *profile.frameworks]))
    projects = [project.name for project in profile.projects if project.name and
                any(relevant(term) for term in [project.name, *project.technologies])]
    advertised = company["confirmed_internship"]
    ideas = [item for item in suggestions if item["section"] != "outreach"]
    established = company.get("category") in {"Big Tech", "Established enterprise"} or company.get("maturity") == "mature"
    return {"facts": facts, "suggestions": ideas,
            "skills": [term for term in skills if relevant(term)][:5], "projects": projects[:2],
            "contacts": ["Recruiting team", "Engineering hiring manager"] if advertised or established else
                        ["Engineering lead", "Technical founder", "Published professional business contact"],
            "outreach": ("Refer to the sourced internship and follow its official application instructions."
                         if advertised else "Ask whether the team would welcome a small contribution as speculative outreach.")}
