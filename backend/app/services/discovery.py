import hashlib
import json
import re
import sqlite3
import unicodedata
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import BaseModel, Field, model_validator

from app.services.company_evidence import discovery_excerpt, identity_review_reason
from app.services.discovery_sources import Candidate, SOURCES
from app.services.research_profile import Profile, technical_fit

WEIGHTS = {"technical": 35, "signals": 30, "stage_size": 15, "location": 10, "freshness": 10}
SIGNALS = (
    ("Internship opening", r"\b(?:we(?: are|'re) hiring|now hiring|applications (?:are )?open for)\b[^.!?\n]{0,80}\b(?:interns?|internships?)\b", 100, True),
    ("Founding engineer hiring", r"\b(?:we(?: are|'re) hiring|looking for|hiring a)\b[^.!?\n]{0,60}\bfounding engineer\b", 95, True),
    ("Engineering hiring", r"\b(?:we(?: are|'re) hiring|now hiring|applications (?:are )?open for)\b[^.!?\n]{0,80}\b(?:engineers?|developers?)\b", 85, True),
    ("Funding announcement", r"\b(?:we raised|has raised|announced (?:its|a) funding|closed (?:our|its|a) [^.]{0,20}round)\b", 55, False),
    ("Accelerator participation", r"\b(?:accepted into|joined|selected for)\b[^.!?\n]{0,70}\b(?:accelerator|y combinator)\b", 40, False),
    ("Product launch", r"\b(?:we launched|announcing our launch)\b", 35, False),
    ("Geographic expansion", r"\b(?:we expanded|we are expanding) into\b", 35, False),
    ("Engineering team expansion", r"\b(?:we are expanding|we're growing) our engineering team\b", 45, False),
    ("Founder recruitment", r"\b(?:we are|i am|i'm) (?:looking for|recruiting)\b[^.!?\n]{0,50}\bco-?founder\b", 35, False),
    ("Public technical activity", r"\b(?:we open[- ]sourced|we released our sdk)\b", 30, False),
)


def now():
    return datetime.now(timezone.utc)


class Preferences(BaseModel):
    interests: list[str] = Field(default_factory=lambda: ["AI/ML", "backend", "full stack", "developer tools", "fintech", "SaaS", "automation"], max_length=30)
    locations: list[str] = Field(default_factory=lambda: ["Bengaluru", "remote India"], max_length=20)
    stages: list[str] = Field(default_factory=lambda: ["Bootstrapped", "Pre-seed", "Seed", "Series A"], max_length=12)
    max_team_size: int = Field(50, ge=1, le=10000)
    prioritize_lesser_known: bool = True
    exclude_dismissed: bool = True
    avoid_contacted: bool = True
    opportunities: list[str] = Field(default_factory=lambda: ["Technical internships", "Speculative engineering outreach"], max_length=20)
    weights: dict[str, int] = Field(default_factory=lambda: dict(WEIGHTS))
    scheduled: bool = False
    interval_hours: int = Field(24, ge=1, le=168)
    max_companies: int = Field(15, ge=1, le=40)
    max_sources: int = Field(4, ge=1, le=5)
    max_documents: int = Field(25, ge=1, le=50)
    concurrency: int = Field(2, ge=1, le=4)
    max_bytes: int = Field(128000, ge=4096, le=512000)
    timeout_seconds: int = Field(8, ge=2, le=15)
    ai_budget: int = Field(0, ge=0, le=5)
    search_budget: int = Field(4, ge=0, le=12)
    web_daily_budget: int = Field(20, ge=0, le=100)
    web_monthly_budget: int = Field(300, ge=0, le=1000)
    candidates_per_query: int = Field(8, ge=1, le=20)
    catalog_max_bytes: int = Field(4_000_000, ge=100_000, le=8_000_000)
    cache_hours: int = Field(12, ge=1, le=72)
    mode: Literal["quick", "balanced", "deep"] = "balanced"
    channels: list[Literal["search", "event", "directory", "community"]] = Field(
        default_factory=lambda: ["search", "event", "directory", "community"], max_length=4)

    @model_validator(mode="after")
    def validate_options(self):
        if self.weights.keys() != WEIGHTS.keys() or min(self.weights.values()) < 0 or sum(self.weights.values()) != 100:
            raise ValueError("Ranking weights must have the five supported keys and sum to 100")
        if any(len(term) > 80 or not term.strip() for terms in (self.locations, self.stages, self.interests, self.opportunities) for term in terms):
            raise ValueError("Each preference must contain 1 to 80 characters")
        return self


def signals(candidate: Candidate):
    excerpt = candidate.excerpt
    for kind, pattern, strength, opening in SIGNALS:
        match = re.search(pattern, excerpt, re.I)
        if match and not (opening and re.search(r"\b(?:not hiring|no longer|closed|past openings)\b", excerpt, re.I)):
            # A community product post is never proof of a company vacancy.
            if opening and candidate.product_launch:
                continue
            yield kind, match[0], strength, opening
    if candidate.product_launch:
        yield "Public technical activity", excerpt, 30, False
    if any(field == "funding announcement" for field, _, _ in candidate.field_evidence):
        if not re.search(SIGNALS[3][1], excerpt, re.I):
            yield "Funding announcement", excerpt, 55, False


def rank(company, evidence, signals_, preferences, profile=None, cache=None):
    description = " ".join([company.get("description") or "", company.get("industry") or "", *company.get("domains", [])]).casefold()
    tech, matched, method = technical_fit(company, preferences, profile, cache)
    stamp = now()
    for signal in signals_:
        published = signal.get("published")
        days = (stamp - datetime.fromisoformat(published)).days if published else None
        signal["freshness"] = "undated" if days is None else "fresh" if 0 <= days <= 60 else "stale"
    top = sorted(signals_, key=lambda s: (s["freshness"] == "fresh", s["strength"]), reverse=True)
    wants_internships = any("intern" in choice.casefold() for choice in preferences.opportunities)
    wants_outreach = any("outreach" in choice.casefold() for choice in preferences.opportunities)
    relevant = [
        signal for signal in top if not (wants_internships or wants_outreach)
        or (wants_internships and signal["kind"] == "Internship opening")
        or (wants_outreach and signal["kind"] != "Internship opening")
    ]
    fresh = [signal for signal in top if signal["freshness"] == "fresh"]
    recent = max((signal["published"] for signal in fresh), default=None)
    location = " ".join(filter(None, [company.get("location"), company.get("remote")]))
    stages = {stage.casefold() for stage in ((profile.stages if profile else []) or preferences.stages)}
    locations = (profile.locations if profile else []) or preferences.locations
    max_size = (profile.company_size if profile else None) or preferences.max_team_size
    size, stage = company.get("size"), company.get("stage")
    fit = ([int(1 <= size <= max_size)] if size is not None else []) + ([int(stage.casefold() in stages)] if stage else [])
    components = {
        "technical": tech if description else None,
        "signals": max((s["strength"] if s["freshness"] == "fresh" else s["strength"] // 3 for s in relevant), default=0) if top else None,
        "stage_size": round(100 * sum(fit) / len(fit)) if fit else None,
        "location": 100 * int(any(place.casefold() in location.casefold() for place in locations) or
                              bool(profile and profile.remote and company.get("remote") and
                                   profile.remote.casefold() in company["remote"].casefold())) if location else None,
        "freshness": max(0, 100 - (stamp - datetime.fromisoformat(recent)).days * 2) if recent else None,
    }
    reasons = ([f"Technical interests: {', '.join(matched)}"] if matched else []) + ([top[0]["kind"]] if top else [])
    if components["location"] == 100:
        reasons.append(f"Preferred location: {location}")
    if fit and all(fit):
        reasons.append("Matches known stage or team-size preferences")
    overall = round(sum((score or 0) * preferences.weights[key] for key, score in components.items()) / 100)
    suitability = [score for score in components.values() if score is not None]
    if any(row.get("field", "").startswith("Person: ") for row in evidence) or (
            company.get("founder") and any(row.get("field") == "founder" for row in evidence)):
        suitability.append(65)
    community_only = company.get("sources") == ["show-hn"]
    return {
        "score": min(overall, 10) if community_only and tech < 25 else overall,
        "technical_fit": tech if description else None, "opportunity_signals": components["signals"],
        "outreach_suitability": (min(10, round(sum(suitability) / len(suitability))) if community_only and tech < 25
                                 else round(sum(suitability) / len(suitability))) if suitability else None,
        "scoring_version": "4c-local-v1", "matching_method": method,
        "components": components, "coverage": sum(preferences.weights[key] for key, value in components.items() if value is not None),
        "reasons": reasons, "missing": [key for key in ("website", "location", "stage", "size") if company.get(key) is None],
        "signals": top, "confirmed_internship": any(s["opening"] and s["kind"] == "Internship opening" for s in fresh),
        "evidence": evidence,
    }


class DiscoveryStore:
    def __init__(self, path):
        self.path = path

    @contextmanager
    def connect(self):
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.path)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA foreign_keys=ON")
            with connection:
                yield connection
        finally:
            connection.close()

    def initialize(self):
        with self.connect() as db:
            if db.execute("PRAGMA user_version").fetchone()[0] > 6:
                raise RuntimeError("Unsupported discovery database version")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS preferences (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS companies (
                    id TEXT PRIMARY KEY, domain TEXT UNIQUE, name TEXT NOT NULL, data TEXT NOT NULL,
                    first_seen TEXT NOT NULL, verified TEXT NOT NULL, watchlist INTEGER NOT NULL DEFAULT 0,
                    dismissed INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '');
                CREATE TABLE IF NOT EXISTS identities (
                    source TEXT NOT NULL, source_key TEXT NOT NULL, company TEXT NOT NULL REFERENCES companies(id),
                    PRIMARY KEY(source, source_key));
                CREATE TABLE IF NOT EXISTS evidence (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL REFERENCES companies(id), field TEXT NOT NULL,
                    url TEXT NOT NULL, excerpt TEXT NOT NULL, retrieved TEXT NOT NULL, published TEXT);
                CREATE TABLE IF NOT EXISTS signals (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL REFERENCES companies(id), kind TEXT NOT NULL,
                    url TEXT NOT NULL, excerpt TEXT NOT NULL, discovered TEXT NOT NULL, published TEXT,
                    strength INTEGER NOT NULL, opening INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, last_success TEXT, last_error TEXT, last_attempt TEXT);
                CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, started TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
                CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs(status) WHERE status='running';
                CREATE TABLE IF NOT EXISTS enrichment (key TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS discovery_cache (key TEXT PRIMARY KEY, fetched TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS discovery_queries (
                    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, query TEXT NOT NULL, provider TEXT NOT NULL,
                    executed TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS discovery_queries_recent ON discovery_queries(executed DESC);
                CREATE TABLE IF NOT EXISTS technical_profile (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS research_budgets (provider TEXT PRIMARY KEY, requests INTEGER NOT NULL, tokens INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS research_usage (
                    id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, timestamp TEXT NOT NULL,
                    status TEXT NOT NULL, reserved INTEGER NOT NULL, data TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS research_usage_daily ON research_usage(provider,timestamp);
                CREATE TABLE IF NOT EXISTS research_reports (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL REFERENCES companies(id), cache_key TEXT NOT NULL,
                    created TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
                CREATE UNIQUE INDEX IF NOT EXISTS research_active ON research_reports(company) WHERE status='running';
                CREATE INDEX IF NOT EXISTS research_history ON research_reports(company,created);
                CREATE TABLE IF NOT EXISTS professional_contacts (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL REFERENCES companies(id), name_key TEXT NOT NULL,
                    data TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
                CREATE INDEX IF NOT EXISTS professional_contact_company ON professional_contacts(company, name_key);
                CREATE TABLE IF NOT EXISTS company_contact_channels (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL REFERENCES companies(id), data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS contact_runs (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL REFERENCES companies(id), kind TEXT NOT NULL,
                    started TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
                CREATE UNIQUE INDEX IF NOT EXISTS active_contact_run ON contact_runs(company, kind) WHERE status='running';
                CREATE INDEX IF NOT EXISTS contact_run_history ON contact_runs(company, started);

                CREATE TABLE IF NOT EXISTS startup_searches (
                    id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
                    original TEXT NOT NULL, normalized TEXT NOT NULL, intent TEXT NOT NULL, variants TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS startup_search_results (
                    search_id TEXT NOT NULL REFERENCES startup_searches(id),
                    company TEXT NOT NULL REFERENCES companies(id), relevance INTEGER NOT NULL,
                    rank REAL NOT NULL, data TEXT NOT NULL, PRIMARY KEY(search_id,company));
                CREATE INDEX IF NOT EXISTS startup_search_rank ON startup_search_results(search_id, rank DESC);
                CREATE TABLE IF NOT EXISTS discovery_run_companies (
                    run_id TEXT NOT NULL REFERENCES runs(id), company TEXT NOT NULL REFERENCES companies(id),
                    created INTEGER NOT NULL, PRIMARY KEY(run_id,company));
                CREATE TABLE IF NOT EXISTS search_provider_usage (
                    provider TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL,
                    PRIMARY KEY(provider,day));
                CREATE TABLE IF NOT EXISTS search_provider_state (
                    provider TEXT PRIMARY KEY, next_request TEXT NOT NULL, reason TEXT);
                CREATE TABLE IF NOT EXISTS gmail_state (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS opportunity_investigations (
                    id TEXT PRIMARY KEY, listing TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
                    cancelled INTEGER NOT NULL DEFAULT 0);
                CREATE UNIQUE INDEX IF NOT EXISTS active_opportunity_investigation
                    ON opportunity_investigations(listing) WHERE status='running';
                CREATE TABLE IF NOT EXISTS gmail_sessions (id TEXT PRIMARY KEY, opened TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS gmail_messages (
                    account TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT NOT NULL, dated TEXT NOT NULL, data TEXT NOT NULL,
                    PRIMARY KEY(account,id));
                CREATE INDEX IF NOT EXISTS gmail_message_date ON gmail_messages(account,dated DESC);
                CREATE INDEX IF NOT EXISTS gmail_message_thread ON gmail_messages(account,thread_id);
                PRAGMA user_version=6;
            """)

    def preferences(self, update=None):
        with self.connect() as db:
            if update is not None:
                db.execute("INSERT OR REPLACE INTO preferences VALUES (1, ?)", (update.model_dump_json(),))
                return update
            row = db.execute("SELECT data FROM preferences WHERE id=1").fetchone()
            return Preferences.model_validate_json(row[0]) if row else Preferences()

    def upsert(self, source, candidate, *, run_id=None):
        date = now().isoformat()
        retrieved = candidate.retrieved or date
        domain = (urlsplit(candidate.website).hostname or "").removeprefix("www.") if candidate.website else None
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            identity = db.execute("SELECT company FROM identities WHERE source=? AND source_key=?", (source, candidate.key)).fetchone()
            if identity is None and source in {"aipost-search", "aipost-directory", "aipost-funding"}:
                identity = db.execute("""SELECT company FROM identities WHERE source IN
                                      ('aipost-search','aipost-directory','aipost-funding') AND source_key=?
                                      ORDER BY source LIMIT 1""", (candidate.key,)).fetchone()
            if identity is None and source in {"tavily", "gdelt-doc"}:
                identity = db.execute("""SELECT company FROM identities
                    WHERE source IN ('tavily','gdelt-doc') AND source_key=? ORDER BY source LIMIT 1""",
                                      (candidate.key,)).fetchone()
            domain_row = db.execute("SELECT id FROM companies WHERE domain=?", (domain,)).fetchone() if domain else None
            company_id = identity[0] if identity else domain_row[0] if domain_row else uuid4().hex
            row = db.execute("SELECT * FROM companies WHERE id=?", (company_id,)).fetchone()
            data = json.loads(row["data"]) if row else {}
            fields = {"website", "location", "stage", "size", "company_status", "industry", "founded", "founder", "remote"}
            old_source = data.get("primary_source")
            use_candidate = not row or source == "manual" or (
                old_source != "manual" and source not in {"aipost-funding", "tavily", "gdelt-doc"} and
                (source != "show-hn" or old_source == "show-hn" or old_source is None))
            name = candidate.name if use_candidate else row["name"]
            if row and row["name"].casefold() != candidate.name.casefold():
                data["aliases"] = sorted(alias for alias in set(data.get("aliases", [])) | {row["name"] if use_candidate else candidate.name}
                                         if alias.casefold() != name.casefold())
            if use_candidate:
                data.update({key: value for key, value in asdict(candidate).items() if value is not None and key in fields})
                data.update(description=candidate.excerpt, source_url=candidate.url, primary_source=source,
                            description_scoped=candidate.scoped_excerpt)
            else:
                for key in fields:
                    value = getattr(candidate, key)
                    if value is not None and not data.get(key):
                        data[key] = value
            if candidate.source_title and use_candidate:
                data["source_title"] = candidate.source_title
            if row:
                db.execute("UPDATE companies SET name=?, domain=?, data=?, verified=? WHERE id=?",
                           (name, row["domain"] or (domain if not domain_row else None), json.dumps(data), max(retrieved, row["verified"]), company_id))
            else:
                db.execute("INSERT INTO companies(id, domain, name, data, first_seen, verified) VALUES(?,?,?,?,?,?)",
                           (company_id, domain, candidate.name, json.dumps(data), date, retrieved))
            db.execute("INSERT OR IGNORE INTO identities VALUES (?,?,?)", (source, candidate.key, company_id))
            description_field = "Discovery: Scoped company excerpt" if candidate.scoped_excerpt else "description"
            for field in ("name", description_field, *sorted(fields)):
                if field in ("name", description_field) or getattr(candidate, field, None) is not None:
                    key = digest(company_id, field, candidate.url, candidate.excerpt)
                    db.execute("INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,?)",
                               (key, company_id, field, candidate.url, candidate.excerpt, retrieved, candidate.published))
            for field, url, quote in candidate.field_evidence:
                db.execute("INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,?)",
                           (digest(company_id, field, url, quote), company_id, field, url, quote, retrieved, candidate.published))
            if candidate.query:
                db.execute("INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,?)",
                           (digest(company_id, candidate.query, candidate.url), company_id, "Discovery query", candidate.url,
                            candidate.query, date, candidate.published))
            count = 0
            for kind, excerpt, strength, opening in signals(candidate):
                key = digest(company_id, kind, candidate.url, excerpt, candidate.published)
                result = db.execute("INSERT OR IGNORE INTO signals VALUES (?,?,?,?,?,?,?,?,?)",
                             (key, company_id, kind, candidate.url, excerpt, date, candidate.published, strength, opening))
                count += result.rowcount
            if run_id:
                db.execute("INSERT OR IGNORE INTO discovery_run_companies VALUES (?,?,?)", (run_id, company_id, int(not row)))
            return company_id, not row, count, bool(row and not count)

    def annotate(self, company_id, annotations, source_url):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            data = json.loads(db.execute("SELECT data FROM companies WHERE id=?", (company_id,)).fetchone()[0])
            data["domains"] = sorted(set(data.get("domains", [])) | {item["value"] for item in annotations})
            db.execute("UPDATE companies SET data=? WHERE id=?", (json.dumps(data), company_id))
            for item in annotations:
                for quote in item["evidence"]:
                    db.execute("INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,NULL)",
                               (digest(company_id, item["value"], quote, source_url), company_id,
                                f"AI technical domain: {item['value']}", source_url, quote, now().isoformat()))

    def companies(self, company_id=None):
        preferences = self.preferences()
        profile = self.profile()
        with self.connect() as db:
            rows = db.execute("SELECT * FROM companies WHERE id=?", (company_id,)) if company_id else db.execute("SELECT * FROM companies")
            result = []
            for row in rows:
                company = dict(row)
                company.update(json.loads(company.pop("data")))
                evidence = [dict(r) for r in db.execute("SELECT * FROM evidence WHERE company=? ORDER BY retrieved DESC", (row["id"],))]
                found = [dict(r) | {"confidence": "source excerpt", "opening": bool(r["opening"])} for r in
                         db.execute("SELECT * FROM signals WHERE company=?", (row["id"],))]
                company["sources"] = [r[0] for r in db.execute("SELECT DISTINCT source FROM identities WHERE company=?", (row["id"],))]
                company["identity_review"] = identity_review_reason(company)
                names = (company["name"], company.get("aliases", []))
                source_title = company.get("source_title") or ""
                if not company.get("description_scoped"):
                    company["description"] = discovery_excerpt(company.get("description"), *names, title=source_title)
                for item in evidence:
                    if item["field"] in {"name", "description", "industry", "website"}:
                        item["excerpt"] = discovery_excerpt(item["excerpt"], *names, title=(
                            source_title if item["url"] == company.get("source_url") else ""))
                evidence = [item for item in evidence if item["excerpt"]]
                company.update(rank(company, evidence, found, preferences, profile, self.discovery_cache))
                company["has_research"] = db.execute("SELECT 1 FROM research_reports WHERE company=? AND status IN ('completed','partial') LIMIT 1", (row["id"],)).fetchone() is not None
                result.append(company)
            return result

    def profile(self, update=None):
        with self.connect() as db:
            if update is not None:
                db.execute("INSERT OR REPLACE INTO technical_profile VALUES(1,?)", (update.model_dump_json(),))
                return update
            row = db.execute("SELECT data FROM technical_profile WHERE id=1").fetchone()
            return Profile.model_validate_json(row[0]) if row else Profile()

    def mark(self, company_id, field, value):
        if field not in {"watchlist", "dismissed", "notes"}:
            raise ValueError("Unsupported company update")
        with self.connect() as db:
            return bool(db.execute(f"UPDATE companies SET {field}=? WHERE id=?", (value, company_id)).rowcount)

    def source_status(self):
        with self.connect() as db:
            states = {row["id"]: dict(row) for row in db.execute("SELECT * FROM sources")}
        return [source | states.get(source["id"], {}) for source in SOURCES]

    def record_source(self, source, error=None):
        date = now().isoformat()
        with self.connect() as db:
            db.execute("""INSERT INTO sources VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                       last_success=COALESCE(excluded.last_success,sources.last_success),
                       last_error=excluded.last_error,last_attempt=excluded.last_attempt""",
                       (source, date if not error else None, error, date))

    def new_run(self, search=None):
        run = {"id": uuid4().hex, "started": now().isoformat(), "status": "running", "processed": 0,
               "discovered": 0, "updated": 0, "signals": 0, "duplicates": 0, "ai_requests": 0, "cache_hits": 0,
               "sources": [], "errors": []}
        with self.connect() as db:
            self.expire_runs(db)
            if search:
                run.update(search_id=uuid4().hex, query=search["original"], relevant=0, existing_matches=0)
            db.execute("INSERT INTO runs VALUES (?,?,?,?)", (run["id"], run["started"], run["status"], json.dumps(run)))
            if search:
                db.execute("INSERT INTO startup_searches VALUES (?,?,?,?,?,?)",
                           (run["search_id"], run["id"], search["original"], search["normalized"],
                            json.dumps(search["intent"]), json.dumps(search["variants"])))
        return run

    def attach_search(self, run, search):
        """Attach a query to a run created through the internal scan entry point."""
        run.update(search_id=uuid4().hex, query=search["original"], relevant=0, existing_matches=0)
        with self.connect() as db:
            db.execute("INSERT INTO startup_searches VALUES (?,?,?,?,?,?)",
                       (run["search_id"], run["id"], search["original"], search["normalized"],
                        json.dumps(search["intent"]), json.dumps(search["variants"])))
            db.execute("UPDATE runs SET data=? WHERE id=? AND status='running'", (json.dumps(run), run["id"]))

    @staticmethod
    def expire_runs(db):
        cutoff = (now() - timedelta(minutes=5)).isoformat()
        for row in db.execute("SELECT data FROM runs WHERE status='running' AND started<?", (cutoff,)).fetchall():
            stale = json.loads(row[0])
            stale.update(status="interrupted", completed=now().isoformat())
            db.execute("UPDATE runs SET status=?,data=? WHERE id=? AND status='running'",
                       (stale["status"], json.dumps(stale), stale["id"]))

    def update_run(self, run):
        with self.connect() as db:
            db.execute("UPDATE runs SET status=?,data=? WHERE id=? AND status='running'", (run["status"], json.dumps(run), run["id"]))

    def runs(self, run_id=None, limit=20, offset=0):
        with self.connect() as db:
            self.expire_runs(db)
            rows = db.execute("SELECT data FROM runs WHERE id=?", (run_id,)) if run_id else db.execute(
                "SELECT data FROM runs ORDER BY started DESC LIMIT ? OFFSET ?", (limit, offset))
            return [json.loads(row[0]) for row in rows]

    def cached(self, key, data=None):
        with self.connect() as db:
            if data is not None:
                db.execute("INSERT OR REPLACE INTO enrichment VALUES (?,?)", (key, json.dumps(data)))
                return data
            row = db.execute("SELECT data FROM enrichment WHERE key=?", (key,)).fetchone()
            return json.loads(row[0]) if row else None

    def discovery_cache(self, key, hours, data=None):
        with self.connect() as db:
            if data is not None:
                db.execute("INSERT OR REPLACE INTO discovery_cache VALUES (?,?,?)", (key, now().isoformat(), json.dumps(data)))
                return data
            cutoff = (now() - timedelta(hours=hours)).isoformat()
            row = db.execute("SELECT data FROM discovery_cache WHERE key=? AND fetched>=?", (key, cutoff)).fetchone()
            return json.loads(row[0]) if row else None

    def record_query(self, run_id, query, provider, status, data):
        with self.connect() as db:
            db.execute("INSERT INTO discovery_queries VALUES (?,?,?,?,?,?,?)",
                       (uuid4().hex, run_id, query, provider, now().isoformat(), status, json.dumps(data)))

    def queries(self, limit=30, *, run_id=None):
        with self.connect() as db:
            rows = db.execute("SELECT * FROM discovery_queries WHERE run_id=? ORDER BY executed DESC LIMIT ?",
                              (run_id, limit)) if run_id else db.execute(
                                  "SELECT * FROM discovery_queries ORDER BY executed DESC LIMIT ?", (limit,))
            return [{key: row[key] for key in row.keys() if key != "data"} | {"results": json.loads(row["data"])}
                    for row in rows]

    def query_document(self, query_id, index):
        with self.connect() as db:
            row = db.execute("SELECT data FROM discovery_queries WHERE id=? AND provider IN ('tavily', 'gdelt-doc')",
                             (query_id,)).fetchone()
        if row:
            items = json.loads(row["data"])
            if 0 <= index < len(items):
                return items[index]
        return None

    def search_for_run(self, run_id):
        with self.connect() as db:
            row = db.execute("SELECT * FROM startup_searches WHERE run_id=?", (run_id,)).fetchone()
            if row:
                return dict(row) | {"intent": json.loads(row["intent"]), "variants": json.loads(row["variants"])}

    def save_search_results(self, search_id, results):
        with self.connect() as db:
            db.executemany("INSERT OR REPLACE INTO startup_search_results VALUES (?,?,?,?,?)", (
                (search_id, company_id, result["query_relevance"], result["search_rank"], json.dumps(result))
                for company_id, result in results.items()
            ))

    def search_intent(self, search_id):
        with self.connect() as db:
            row = db.execute("SELECT intent FROM startup_searches WHERE id=?", (search_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def search_results(self, search_id):
        with self.connect() as db:
            search = db.execute("SELECT run_id FROM startup_searches WHERE id=?", (search_id,)).fetchone()
            if not search:
                return None
            return {row["company"]: json.loads(row["data"]) for row in db.execute(
                "SELECT company,data FROM startup_search_results WHERE search_id=?", (search_id,))}

    def new_company_ids(self, run_id):
        with self.connect() as db:
            return {row[0] for row in db.execute(
                "SELECT company FROM discovery_run_companies WHERE run_id=? AND created=1", (run_id,))}

    def cache_snapshot(self, key, hours):
        cutoff = (now() - timedelta(hours=hours)).isoformat()
        with self.connect() as db:
            row = db.execute("SELECT fetched,data FROM discovery_cache WHERE key=? AND fetched>=?", (key, cutoff)).fetchone()
            return (row["fetched"], json.loads(row["data"])) if row else (None, None)

    @staticmethod
    def _provider_usage(db, provider, date):
        day, month = db.execute("""SELECT COALESCE(SUM(CASE WHEN day=? THEN requests END),0), COALESCE(SUM(requests),0)
                                   FROM search_provider_usage WHERE provider=? AND day LIKE ?""",
                                (date, provider, date[:7] + "%")).fetchone()
        state = db.execute("SELECT next_request,reason FROM search_provider_state WHERE provider=?", (provider,)).fetchone()
        return {"day": day, "month": month, "next_request": state[0] if state else None, "reason": state[1] if state else None}

    def provider_usage(self, provider):
        with self.connect() as db:
            return self._provider_usage(db, provider, now().date().isoformat())

    def reserve_provider_request(self, provider, daily_limit, monthly_limit, spacing):
        stamp = now()
        date = stamp.date().isoformat()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            usage = self._provider_usage(db, provider, date)
            if usage["day"] >= daily_limit or usage["month"] >= monthly_limit:
                return "budget-exhausted"
            if usage["next_request"] and usage["next_request"] > stamp.isoformat():
                return "cooldown"
            db.execute("""INSERT INTO search_provider_usage VALUES (?,?,1) ON CONFLICT(provider,day)
                          DO UPDATE SET requests=requests+1""", (provider, date))
            db.execute("INSERT OR REPLACE INTO search_provider_state VALUES (?,?,NULL)",
                       (provider, (stamp + timedelta(seconds=spacing)).isoformat()))
        return None

    def provider_cooldown(self, provider, seconds, reason):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO search_provider_state VALUES (?,?,?)",
                       (provider, (now() + timedelta(seconds=seconds)).isoformat(), reason))

    def research_context(self):
        with self.connect() as db:
            domains = [value for row in db.execute("SELECT data FROM companies ORDER BY first_seen DESC LIMIT 100")
                       for value in [json.loads(row[0]).get("industry")] if value]
            recent = [row[0] for row in db.execute("SELECT excerpt FROM signals ORDER BY discovered DESC LIMIT 30")]
        return domains, recent

    def add_manual_source(self, company_id, candidate):
        retrieved = candidate.retrieved or now().isoformat()
        fields = {"website", "location", "stage", "size", "company_status", "industry", "founded", "founder", "remote"}
        domain = (urlsplit(candidate.website).hostname or "").removeprefix("www.") if candidate.website else None
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM companies WHERE id=?", (company_id,)).fetchone()
            if not row:
                raise ValueError("Company not found")
            data = json.loads(row["data"])
            for field in fields:
                value = getattr(candidate, field, None)
                if value is not None and not data.get(field):
                    data[field] = value
            if row["name"].casefold() != candidate.name.casefold():
                data["aliases"] = sorted(set(data.get("aliases", [])) | {candidate.name})
            usable_domain = domain if domain and not db.execute(
                "SELECT 1 FROM companies WHERE domain=? AND id<>?", (domain, company_id)).fetchone() else None
            db.execute("UPDATE companies SET domain=?, data=?, verified=? WHERE id=?",
                       (row["domain"] or usable_domain, json.dumps(data), max(retrieved, row["verified"]), company_id))
            for field in ("name", *sorted(fields)):
                if field == "name" or getattr(candidate, field, None) is not None:
                    key = digest(company_id, field, candidate.url, candidate.excerpt)
                    db.execute("INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,?)",
                               (key, company_id, field, candidate.url, candidate.excerpt, retrieved, candidate.published))
            db.execute("INSERT OR IGNORE INTO identities VALUES (?,?,?)", ("manual", candidate.key, company_id))
            count = 0
            for kind, excerpt, strength, opening in signals(candidate):
                key = digest(company_id, kind, candidate.url, excerpt, candidate.published)
                result = db.execute("INSERT OR IGNORE INTO signals VALUES (?,?,?,?,?,?,?,?,?)",
                                   (key, company_id, kind, candidate.url, excerpt, retrieved, candidate.published,
                                    strength, opening))
                count += result.rowcount
        return count

    def move_company_website(self, company_id, previous, replacement, source_url, quote):
        """Record an explicit domain move without merging or renaming the organization."""
        old_host = (urlsplit(previous).hostname or "").removeprefix("www.")
        new_host = (urlsplit(replacement).hostname or "").removeprefix("www.")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT domain,data FROM companies WHERE id=?", (company_id,)).fetchone()
            conflict = db.execute("SELECT 1 FROM companies WHERE domain=? AND id<>?", (new_host, company_id)).fetchone()
            if not row or row["domain"] != old_host or conflict:
                return False
            data = json.loads(row["data"])
            data["previous_websites"] = list(dict.fromkeys([*data.get("previous_websites", []), previous]))
            data["website"] = replacement
            db.execute("UPDATE companies SET domain=?,data=? WHERE id=?", (new_host, json.dumps(data), company_id))
            field = "Official website migration"
            db.execute("INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,NULL)",
                       (digest(company_id, field, source_url, quote), company_id, field, source_url, quote, now().isoformat()))
            return True


def digest(*values):
    return hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


def manual_key(name, url):
    return digest(" ".join(unicodedata.normalize("NFKC", name).casefold().split()), url)
