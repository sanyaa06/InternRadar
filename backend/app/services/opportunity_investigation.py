"""One bounded, resumable investigation of a user-confirmed listing."""
import asyncio
import json
import re
import httpx
from dataclasses import asdict
from datetime import timedelta
from urllib.parse import urlsplit
from uuid import uuid4

from app.routers.contacts import DiscoverContacts, discover_people
from app.services.company_evidence import company_excerpt, company_subject, hostname
from app.services.company_grounding import collect_grounding, search_plan, web_evidence, website_candidates
from app.services.company_research import ReportItem, ResearchReport, ResearchService, SourceEvidence, evidence_snapshot, evidence_based_suggestions
from app.services.discovery import digest, now
from app.services.discovery_intent import normalize
from app.services.discovery_sources import Candidate, FetchLimits
from app.services.discovery_web import ProviderError, SearchHit, request_json
from app.services.professional_contacts import ContactStore, extract_official, extract_search_contacts
from app.services.research_profile import CONCEPTS, technical_fit
from app.services.research_sources import collect_pages
from app.services.investigation_sources import brand_proof, identity_leads, listed_job_links, organization_links, useful_excerpts


CAPS = {"identity": 1, "vacancy": 1, "research": 2, "fit": 0, "contacts": 2, "outreach": 0}
RESTRICTED = ("wellfound.com", "angel.co", "ycombinator.com", "workatastartup.com", "linkedin.com")
NO_VACANCY = "No independently located vacancy"
ATS = ("boards.greenhouse.io", "job-boards.greenhouse.io", "jobs.lever.co", "jobs.ashbyhq.com")


def permitted(url):
    if not official_url(url):
        return False
    host = hostname(url).rstrip(".")
    return not any(host == domain or host.endswith("." + domain) for domain in RESTRICTED)


def official_url(url):
    try:
        parsed = urlsplit(url)
        return parsed.scheme == "https" and parsed.hostname and not parsed.username and not parsed.password and not parsed.port
    except ValueError:
        return False


def listing_identity(url):
    if not official_url(url):
        raise ValueError("Enter an HTTPS Wellfound listing URL.")
    parsed = urlsplit(url)
    match = re.fullmatch(r"/(?:company/[^/]+/)?jobs/(\d+)(?:-[^/]+)?/?", parsed.path)
    if parsed.hostname not in {"wellfound.com", "www.wellfound.com"} or not match:
        raise ValueError("Open an individual Wellfound job listing.")
    return f"https://wellfound.com/jobs/{match[1]}"


def employment(text):
    return {kind for kind, pattern in (("internship", r"\bintern(?:ship)?s?\b"),
                                      ("full-time", r"\bfull[- ]time\b"),
                                      ("part-time", r"\bpart[- ]time\b"),
                                      ("contract", r"\bcontract(?:or)?\b")) if re.search(pattern, text, re.I)}


def vacancy_match(hit, company, request, *, api_job=None):
    host = hostname(hit.url)
    website = hostname(company.get("website"))
    path = urlsplit(hit.url).path
    if not permitted(hit.url) or re.search(r"\b(?:position|listing|job|applications?) (?:is |are |has )?(?:closed|expired|filled|no longer available)\b", hit.excerpt, re.I):
        return None
    if host in ATS:
        reported_name = (api_job or {}).get("company_name")
        if not isinstance(reported_name, str) or normalize(reported_name) not in {
            normalize(name) for name in [company["name"], *company.get("aliases", [])]
        }:
            return None
    elif not website or (host != website and not host.endswith("." + website)) or not re.search(r"/(?:jobs?|careers?|positions?)/[^/]+", path, re.I):
        return None
    title = (api_job or {}).get("title") or hit.title
    if not isinstance(title, str) or not re.search(r"\b(?:engineer|engineering|developer|intern(?:ship)?|technical|software|research)\b", title, re.I):
        return None
    role = normalize(request.get("role") or "")
    title_words = f" {normalize(title)} "
    requested = employment(" ".join([request.get("role") or "", request.get("employment_type") or ""]))
    reported = employment(title)
    compatible = not (requested and reported and requested.isdisjoint(reported))
    api_location = (api_job or {}).get("location")
    api_location = api_location.get("name", "") if isinstance(api_location, dict) else ""
    location = normalize(request.get("location") or "")
    location_compatible = not (location and api_location and location not in normalize(api_location))
    current = not hit.published or hit.published[:10] >= (now() - timedelta(days=120)).date().isoformat()
    deadline = (api_job or {}).get("application_deadline")
    if isinstance(deadline, str) and re.match(r"^\d{4}-\d{2}-\d{2}", deadline) and deadline[:10] < now().date().isoformat():
        return None
    possible = bool(role and f" {role} " in title_words and compatible and location_compatible and current)
    confirmed = possible and bool(re.search(re.escape(listing_identity(request["url"])) + r"(?!\d)", hit.excerpt))
    status = ("Confirmed corresponding vacancy" if confirmed else "Possible corresponding vacancy" if possible
              else "Related engineering vacancy")
    return {"status": status, "url": hit.url, "title": title, "excerpt": hit.excerpt,
            "published": hit.published, "retrieved": hit.retrieved, "employment": sorted(reported)}


class Investigation:
    def __init__(self, store):
        self.store = store

    def latest(self, listing):
        with self.store.connect() as db:
            row = db.execute("SELECT data FROM opportunity_investigations WHERE listing=? ORDER BY rowid DESC LIMIT 1", (listing,)).fetchone()
            return json.loads(row[0]) if row else None

    def get(self, run_id):
        with self.store.connect() as db:
            row = db.execute("SELECT data FROM opportunity_investigations WHERE id=?", (run_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def start(self, request, retry_id=None, company_id=None):
        listing = listing_identity(request["url"])
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            active = db.execute("SELECT data FROM opportunity_investigations WHERE listing=? AND status='running'", (listing,)).fetchone()
            if active:
                return json.loads(active[0]), False
            if retry_id:
                row = db.execute("SELECT data FROM opportunity_investigations WHERE id=? AND listing=?", (retry_id, listing)).fetchone()
                if not row:
                    raise ValueError("Investigation could not be found.")
                run = json.loads(row[0])
                if company_id and company_id not in {option["id"] for option in run.get("choices", [])}:
                    raise ValueError("Select one of the listed companies.")
                run["selected_company"] = company_id or run.get("selected_company")
                for stage in run["stages"].values():
                    if stage["status"] in {"failed", "running", "partial"}:
                        stage.update(status="pending", detail="")
                run["status"] = "running"
                db.execute("UPDATE opportunity_investigations SET status='running', cancelled=0, data=? WHERE id=?", (json.dumps(run), retry_id))
                return run, True
            enabled = request["stages"]
            run = {"id": uuid4().hex, "listing": listing, "request": request, "status": "running",
                   "created": now().isoformat(), "credits": 0, "max_credits": sum(CAPS[key] for key in enabled),
                   "stages": {key: {"status": "pending" if key in enabled else "skipped", "credits": 0, "detail": ""}
                              for key in CAPS}}
            # Identity resolution is needed even when external identity verification is deselected.
            if "identity" not in enabled:
                run["stages"]["identity"]["status"] = "pending"
            db.execute("INSERT INTO opportunity_investigations(id,listing,status,data) VALUES (?,?,?,?)",
                       (run["id"], listing, "running", json.dumps(run)))
            return run, True

    def save(self, run):
        with self.store.connect() as db:
            db.execute("UPDATE opportunity_investigations SET status=?,data=? WHERE id=?",
                       (run["status"], json.dumps(run), run["id"]))

    def cancel(self, run_id):
        with self.store.connect() as db:
            db.execute("UPDATE opportunity_investigations SET cancelled=1 WHERE id=? AND status='running'", (run_id,))

    def cancelled(self, run_id):
        with self.store.connect() as db:
            return bool(db.execute("SELECT cancelled FROM opportunity_investigations WHERE id=?", (run_id,)).fetchone()[0])

    def recover(self):
        with self.store.connect() as db:
            for row in db.execute("SELECT data FROM opportunity_investigations WHERE status='running'").fetchall():
                run = json.loads(row[0])
                run["status"] = "interrupted"
                db.execute("UPDATE opportunity_investigations SET status=?,data=? WHERE id=?",
                           (run["status"], json.dumps(run), run["id"]))

    async def search(self, run, stage, company, purpose, queries=None):
        state = run["stages"][stage]

        def charge():
            state["credits"] += 1
            run["credits"] += 1
            self.save(run)

        prior = run.setdefault("public_hits", {})
        bundle = await collect_grounding(self.store, company, purpose, len(queries or ()) if queries is not None else 1, queries=queries,
                                         allow_live=lambda: not self.cancelled(run["id"]) and run["credits"] < run["max_credits"],
                                         charge=charge, exclude_domains=RESTRICTED, accept_url=permitted, diagnostics=True)
        for hit in bundle["hits"]:
            prior[hit.url] = asdict(hit)
        bundle["hits"] = [SearchHit(**hit) for hit in prior.values()]
        bundle["sources"] = list(prior)
        run.setdefault("search_diagnostics", []).extend({"stage": stage, **query} for query in bundle["queries"])
        return bundle

    async def official_pages(self, run, website):
        if not website or not permitted(website) or self.cancelled(run["id"]):
            return []
        checked = run.setdefault("official_diagnostics", {})
        if website in checked:
            return self.store.discovery_cache(digest("investigation-public-pages-v2", website), 24) or []
        key = digest("investigation-public-pages-v2", website)
        cached = self.store.discovery_cache(key, 24)
        if cached is not None:
            checked[website] = [{"url": url, "status": "cached", "reason": "Reused official page snapshot"}
                                for url in dict.fromkeys(row["url"] for row in cached)]
            return cached
        diagnostics = checked.setdefault(website, [])
        try:
            pages = await collect_pages(website, "deep", contact_pages=True, diagnostics=diagnostics)
        except (ValueError, TimeoutError, OSError, httpx.HTTPError) as error:
            diagnostics.append({"url": website, "status": "failed", "reason": type(error).__name__})
            return []
        for url in dict.fromkeys(row["url"] for row in pages):
            if not any(entry["url"] == url for entry in diagnostics):
                diagnostics.append({"url": url, "status": "checked"})
        self.store.discovery_cache(key, 24, pages)
        return pages

    async def resolve_public_identity(self, run, company):
        name = company["name"]
        brand = re.sub(r'["\x00-\x1f]+', " ", name).strip()
        queries = [None]
        # Leave the second lightweight credit available for the vacancy stage.
        if run["max_credits"] > 2:
            queries.append([f'"{brand}" official website about publisher owner contact'])
        for query in queries:
            bundle = await self.search(run, "identity", company, "research", query)
            candidates = dict(identity_leads(name, bundle["hits"]))
            for site, proof in website_candidates(company, bundle["hits"]):
                candidates[site] = proof["url"]
            verified = {}
            for site, source in list(candidates.items())[:3]:
                if any(proof.get("previous_website") == site for proof in verified.values()):
                    continue
                pages = await self.official_pages(run, site)
                proof = brand_proof(name, pages)
                if not proof:
                    run.setdefault("source_decisions", {})[source] = "Rejected for identity: official page did not confirm the organization or could not be read"
                    continue
                verified[site] = proof
                _, moves = organization_links(name, pages)
                for move in moves[:1]:
                    destination = move["website"]
                    candidate_pages = await self.official_pages(run, destination)
                    if destination_proof := brand_proof(name, candidate_pages, known_domain=True):
                        verified.pop(site)
                        verified[destination] = destination_proof | {"previous_website": site, "migration_evidence": move}
                        run.setdefault("source_decisions", {})[source] = "Former official domain: explicit migration checked on both sites"
            if len(verified) > 1:
                run["website_choices"] = list(verified)
                return None
            if verified:
                website, proof = next(iter(verified.items()))
                run["identity_evidence"] = proof
                run.setdefault("source_decisions", {})[proof["url"]] = "Accepted: verified company identity"
                return website
        return None

    async def identity(self, run):
        request = run["request"]
        name = request["company"]
        website = request.get("website")
        company = {"name": name, "website": website}
        candidates = [row for row in self.store.companies() if normalize(name) in
                      {normalize(value) for value in [row["name"], *row.get("aliases", [])]}]
        domain = hostname(website)
        matches = [row for row in candidates if domain and hostname(row.get("website")) == domain]
        chosen = next((row for row in candidates if row["id"] == run.get("selected_company")), None)
        if chosen:
            matches = [chosen]
        elif not domain and candidates:
            linked = [row for row in candidates if any(item["url"] == run["listing"] for item in row["evidence"])]
            if linked:
                matches = linked
            else:
                run["choices"] = [{"id": row["id"], "name": row["name"], "website": row.get("website"),
                                   "location": row.get("location")} for row in candidates]
                return "partial", "Confirm which library company this listing belongs to, or supply its official website."
        if len(matches) > 1:
            run["choices"] = [{"id": row["id"], "name": row["name"], "website": row.get("website"),
                               "location": row.get("location")} for row in matches]
            return "partial", "Multiple library identities match. Select the correct company."
        run.pop("website_choices", None)
        if not website and (not matches or not matches[0].get("website")) and "identity" in request["stages"]:
            website = await self.resolve_public_identity(run, company)
            if run.get("website_choices"):
                return "partial", "Several independently supported websites match this name. Confirm the company's homepage before continuing."
        candidate = Candidate(digest(run["listing"], normalize(name), hostname(website)), name, run["listing"],
                              f"User confirmed {name} as the employer on this listing.", website=website)
        if matches:
            company_id = matches[0]["id"]
            self.store.add_manual_source(company_id, candidate)
            previous = matches[0].get("website")
            if previous and "identity" in request["stages"] and not request.get("website"):
                pages = await self.official_pages(run, previous)
                if brand_proof(name, pages, known_domain=True):
                    _, migrations = organization_links(name, pages)
                    for move in migrations[:1]:
                        proof = brand_proof(name, await self.official_pages(run, move["website"]), known_domain=True)
                        if proof and self.store.move_company_website(company_id, previous, move["website"], move["url"], move["quote"]):
                            run["identity_evidence"] = proof | {"previous_website": previous, "migration_evidence": move}
        else:
            company_id, *_ = self.store.upsert("opportunity-investigation", candidate)
        run.pop("choices", None)
        run["company_id"] = company_id
        record = self.store.companies(company_id)[0]
        run["company"] = {key: record.get(key) for key in ("name", "website", "aliases", "location", "industry", "size", "stage", "description")}
        if matches and (matches[0].get("website") or not website):
            status = "User confirmed library identity" if chosen else "Matched company library"
            return "cached", status
        if website:
            return "completed", "User supplied company website" if request.get("website") else "Company website verified against its published identity"
        return "partial", "Company saved from user input. Official website could not be corroborated."

    async def vacancy(self, run, company):
        role = run["request"].get("role") or "engineering internship"
        name = re.sub(r'[^\w .&-]', ' ', company["name"])[:120]
        role = re.sub(r'[^\w .&/-]', ' ', role)[:120]
        prior = [SearchHit(**hit) for hit in run.get("public_hits", {}).values()]
        website = company.get("website")
        if website:
            pages = await self.official_pages(run, website)
            for url, title in dict.fromkeys(listed_job_links(website, pages)):
                run["public_hits"] = run.get("public_hits", {}) | {url: asdict(SearchHit(title, url, title, now().isoformat()))}
            prior = [SearchHit(**hit) for hit in run.get("public_hits", {}).values()]
        useful = [item for item in prior if (match := vacancy_match(item, company, run["request"]))
                  and match["status"] != "Related engineering vacancy"]
        if useful:
            bundle = {"hits": prior, "warnings": [], "credits": 0, "cache_hits": 1}
        elif company.get("website") or not run.get("public_hits"):
            domain = hostname(company.get("website"))
            scope = f"site:{domain} " if domain else ""
            bundle = await self.search(run, "vacancy", company, "vacancy", [f'{scope}"{name}" {role} official careers'])
        else:
            bundle = {"hits": prior, "warnings": ["Company identity is unresolved; broad role search skipped."], "credits": 0, "cache_hits": 0}
        vacancies = []
        greenhouse_requests = 0
        for hit in bundle["hits"]:
            job = None
            host = hostname(hit.url)
            match = re.fullmatch(r"/([\w-]+)/jobs/(\d+)/?", urlsplit(hit.url).path)
            if host in ATS[:2] and match and greenhouse_requests < 2:
                board, job_id = match.groups()
                url = f"https://boards-api.greenhouse.io/v1/boards/{board}/jobs/{job_id}"
                key = digest("investigation-greenhouse", url)
                job = self.store.discovery_cache(key, 4)
                if job is None:
                    greenhouse_requests += 1
                    try:
                        job = await request_json("GET", url, FetchLimits(documents=1, timeout=8))
                    except ProviderError:
                        continue
                    if not isinstance(job, dict) or str(job.get("id")) != job_id:
                        continue
                    job = {field: job.get(field) for field in ("company_name", "title", "location", "application_deadline")}
                    self.store.discovery_cache(key, 4, job)
            if match_result := vacancy_match(hit, company, run["request"], api_job=job):
                vacancies.append(match_result)
                run.setdefault("source_decisions", {})[hit.url] = f"Accepted: {match_result['status']}"
        order = ["Confirmed corresponding vacancy", "Possible corresponding vacancy", "Related engineering vacancy"]
        run["vacancy"] = min(vacancies, key=lambda row: order.index(row["status"])) if vacancies else {"status": NO_VACANCY}
        if re.search(r"\b(?:do not|don't|no) (?:directly )?(?:contact|email|message)\b", run["vacancy"].get("excerpt", ""), re.I):
            run["outreach_blocked"] = True
        return ("partial" if bundle["warnings"] and not vacancies else "cached" if bundle["cache_hits"] and not bundle["credits"] else "completed",
                run["vacancy"]["status"] + (". " + bundle["warnings"][0] if bundle["warnings"] and not vacancies else ""))

    async def research(self, run, company):
        service = ResearchService(self.store)
        rows = [row for row in evidence_snapshot(company) if permitted(row["url"])]
        stamp = now()
        # Reuse a recent report built from the same company evidence.
        fingerprint = service.hash_company(evidence_snapshot(company), company.get("website"))
        report = next((row for row in service.reports(company["id"]) if row.status == "completed"
                       and row.company_hash == fingerprint and row.updated >= (stamp - timedelta(hours=24)).isoformat()), None)
        if report:
            run["research"] = report.model_dump()
            return "cached", "Reused recent company research."
        pages = await self.official_pages(run, company.get("website"))
        direct = list(dict.fromkeys(useful_excerpts(pages)))[:6]
        prior = {"website": company.get("website"), "hits": [SearchHit(**hit) for hit in run.get("public_hits", {}).values()]}
        if direct:
            # Publisher homepages and general news articles are often about other entities.
            prior["hits"] = [hit for hit in prior["hits"] if hostname(hit.url) != hostname(company.get("website"))
                             and company_subject(hit.title, (company["name"],), title=True)]
        combined = web_evidence(company, prior) if company.get("website") else []
        if not direct and not combined and len(rows) < 3 and company.get("website"):
            query = f'site:{hostname(company["website"])} "{company["name"]}" about product services'
            bundle = await self.search(run, "research", company, "research", [query])
            combined = web_evidence(company, bundle)
        else:
            bundle = {"warnings": []}
        report = ResearchReport(id=uuid4().hex, company_id=company["id"], mode="quick", provider="local", model="deterministic",
                                status="running", created=stamp.isoformat(), updated=stamp.isoformat(),
                                company_hash=fingerprint, profile_hash=digest(""), profile_shared=False,
                                cache_key=digest("opportunity-research", run["id"]), evidence=rows,
                                company_website=company.get("website"),
                                source_mode="web", scope="Independent company evidence", warnings=bundle["warnings"])
        report.evidence.extend(SourceEvidence(id=f"W{index}", url=url, quote=quote, fields=["Official company page"],
                             dates=[], source_kind="Company-reported", retrieved=stamp.isoformat())
                               for index, (url, quote) in enumerate(direct, 1))
        report.evidence.extend(SourceEvidence(id=f"T{index}", **row) for index, row in enumerate(combined[:4], 1))
        for row in report.evidence:
            run.setdefault("source_decisions", {})[row.url] = "Accepted: company evidence"
        report.source_collection = "Shared investigation evidence and permitted official pages"
        report.items = [ReportItem(section="observed_facts", text=row.quote[:650], refs=[row.id], kind="source excerpt")
                        for row in report.evidence[:5]]
        report.items.extend(ReportItem.model_validate(item) for item in evidence_based_suggestions(
            [row.model_dump() for row in report.evidence], [item.model_dump() for item in report.items]))
        # Published excerpts remain explicitly sourced in the existing research report.
        report.status = "partial" if bundle["warnings"] or not report.evidence else "completed"
        report.progress = report.status.capitalize()
        if not bundle["warnings"]:
            self.store.discovery_cache(service.web_report_key(report), self.store.preferences().cache_hours, True)
        with self.store.connect() as db:
            db.execute("INSERT INTO research_reports VALUES (?,?,?,?,?,?)",
                       (report.id, report.company_id, report.cache_key, report.created, report.status, report.model_dump_json()))
        run["research"] = report.model_dump()
        return report.status, f"{len(report.evidence)} company evidence excerpts."

    async def fit(self, run, company):
        research = run.get("research", {})
        quotes = [row["quote"] for row in research.get("evidence", [])]
        profile = self.store.profile()
        prefs = self.store.preferences()
        description = company.get("description") or ""
        if description.startswith("User confirmed "):
            description = ""
        subject = company | {"description": " ".join([description, *quotes])}
        evidence_text = " ".join(str(subject.get(field) or "") for field in ("description", "industry", "domains"))
        known_profile = bool(profile.technical_text().strip() or prefs.interests)
        has_technical_evidence = bool(any(re.search(pattern, evidence_text, re.I) for patterns in CONCEPTS.values() for pattern in patterns)
                                      or any(term.strip() and f" {normalize(term)} " in f" {normalize(evidence_text)} "
                                             for term in [*profile.languages, *profile.frameworks, *prefs.interests]))
        if not known_profile or not has_technical_evidence:
            reason = "No technical evidence was found in company sources." if not has_technical_evidence else "The local technical profile has no relevant inputs."
            run["fit"] = {"score": None, "matches": [], "projects": [], "missing": [reason]}
            return "partial", "Technical fit unknown — insufficient evidence."
        score, skills, method = technical_fit(subject, prefs, profile, self.store.discovery_cache)
        content = f" {normalize(subject['description'])} "
        skills = list(dict.fromkeys([*skills, *(skill for skill in [*profile.languages, *profile.frameworks]
                                               if f" {normalize(skill)} " in content)]))
        project_matches = []
        for project in profile.projects:
            project_profile = profile.model_copy(update={"roles": [], "languages": [], "frameworks": [],
                "domains": [], "industries": [], "learning": [], "projects": [project]})
            project_score, _, _ = technical_fit(subject, prefs.model_copy(update={"interests": []}), project_profile)
            if project_score:
                project_matches.append((project_score, project.name))
        projects = [{"name": name} for _, name in sorted(project_matches, reverse=True)[:2]]
        experience = [term for term in skills if f" {normalize(term)} " in f" {normalize(profile.employment)} "]
        vacancy = run.get("vacancy", {})
        missing = []
        if vacancy.get("status") != "Confirmed corresponding vacancy":
            missing.append("Confirm the actual requirements and eligibility on the original listing.")
        if not skills:
            missing.append("No overlap could be supported by the saved profile and company evidence.")
        run["fit"] = {"score": score, "matches": skills, "method": method, "projects": projects,
                      "experience": experience, "missing": missing}
        return "completed", "Compared sourced evidence with the local technical profile."

    async def contacts(self, run, company):
        repository = ContactStore(self.store)
        website = company.get("website")
        pages = await self.official_pages(run, website)
        parents, _ = organization_links(company["name"], pages,
                                        [SearchHit(**hit) for hit in run.get("public_hits", {}).values()])
        contacts, company_channels = extract_official(company, pages)
        parent_data = []
        for parent in [relation for relation in parents if permitted(relation["website"])][:1]:
            parent_pages = await self.official_pages(run, parent["website"])
            proof = brand_proof(parent["name"], parent_pages, known_domain=True)
            if not proof:
                continue
            parent_people, parent_channels = extract_official(parent, parent_pages)
            domain = hostname(parent["website"])
            # An address on the explicitly linked parent domain remains a parent channel.
            transferred = [item for item in company_channels if item["value"].rpartition("@")[2] == domain]
            company_channels = [item for item in company_channels if item not in transferred]
            for item in transferred:
                if not any(row["value"] == item["value"] for row in parent_channels):
                    parent_channels.append(item)
            parent_data.append(parent | {"proof": proof, "contacts": parent_people, "channels": parent_channels})
        run["parents"] = parent_data
        prior = {"website": website, "hits": [SearchHit(**hit) for hit in run.get("public_hits", {}).values()
                 if website and hostname(hit["url"]) == hostname(website)]}
        people, channels = extract_search_contacts(company, prior)
        parent_domains = {hostname(item["website"]) for item in parent_data}
        channels = [item for item in [*channels, *company_channels] if item["value"].rpartition("@")[2] not in parent_domains]
        repository.persist(company["id"], contacts + people, channels)
        existing = repository.list(company)
        run["contacts"] = existing
        run["contact_diagnostics"] = {
            "official_people": len(contacts), "reused_people": len(people),
            "published_channels": len(existing["channels"]), "parent_channels": sum(len(parent["channels"]) for parent in parent_data),
            "legal_channels": sum("Legal" in item["kind"] for item in existing["channels"]),
        }
        usable = lambda items: any(row["kind"] in {"Company email", "Editorial email", "Recruitment email", "Careers page"}
                                   for row in items)
        if usable(existing["channels"]) or any(item["emails"] for item in existing["contacts"]) or any(
                usable(parent["channels"]) for parent in parent_data):
            for item in channels:
                run.setdefault("source_decisions", {})[item["url"]] = f"Accepted: {item['kind']}"
            return ("completed" if contacts or channels or parent_data else "cached",
                    "Published professional channels found in shared evidence or official pages. Additional search skipped.")
        if not website:
            return "partial", "No corroborated host for targeted contact discovery."
        if run["credits"] >= run["max_credits"]:
            return "partial", "Shared investigation search allowance exhausted. Kept official-page and library results."
        contact_run, started = repository.start(company["id"], "discovery")
        if not started:
            return "partial", "Contact discovery is already running. Retry this stage after it completes."
        target = re.sub(r'[^\w .&-]', ' ', company["name"])[:120]
        query = f'site:{hostname(website)} "{target}" contact careers recruitment email'
        await discover_people(contact_run, company, DiscoverContacts(official_pages=False, web_search=True),
                              repository, grounding=lambda: self.search(run, "contacts", company, "contacts", [query]))
        run["contacts"] = repository.list(company)
        run["contact_diagnostics"]["published_channels"] = len(run["contacts"]["channels"])
        run["contact_diagnostics"]["fallback_status"] = contact_run["status"]
        if not run["contacts"]["contacts"] and not usable(run["contacts"]["channels"]):
            return "partial", "No published professional contacts or usable channels were found."
        return contact_run["status"], " ".join(contact_run["errors"][:2]) or "Checked professional contacts and official channels."

    async def outreach(self, run, company):
        if run.get("outreach_blocked"):
            return "completed", "The vacancy evidence requests no direct contact. Use the application channel."
        return "completed", "Review sourced contacts and prepare a draft separately in Gmail."

    async def execute(self, run):
        try:
            for key, stage in run["stages"].items():
                if self.cancelled(run["id"]):
                    run["status"] = "cancelled"
                    break
                if stage["status"] != "pending":
                    continue
                if key != "identity" and not run.get("company_id"):
                    run["status"] = "needs_review"
                    break
                stage["status"] = "running"
                self.save(run)
                try:
                    if key == "identity":
                        status, detail = await self.identity(run)
                    else:
                        company = self.store.companies(run["company_id"])[0]
                        if not permitted(company.get("website") or ""):
                            company["website"] = None
                        status, detail = await getattr(self, key)(run, company)
                    stage.update(status=status, detail=detail)
                except Exception:
                    stage.update(status="failed", detail="This stage could not finish. The other results are preserved.")
                self.save(run)
            if run["status"] == "running":
                run["status"] = "cancelled" if self.cancelled(run["id"]) else "needs_review" if run.get("choices") or run.get("website_choices") else (
                    "partial" if any(stage["status"] in {"partial", "failed"} for stage in run["stages"].values()) else "completed")
        except asyncio.CancelledError:
            run["status"] = "interrupted"
            raise
        except Exception:
            run["status"] = "interrupted"
            raise
        finally:
            decisions = run.setdefault("source_decisions", {})
            company = run.get("company") or {}
            name = company.get("name") or run["request"]["company"]
            for url, hit in run.get("public_hits", {}).items():
                if url in decisions:
                    continue
                if hostname(url) == hostname(company.get("website")) and company.get("website"):
                    decisions[url] = "Not used: no company facts, official vacancy, or contact evidence verified from this result"
                elif company_subject(hit["title"], (name,), title=True):
                    decisions[url] = "Not used: unverified domain or insufficient organization-specific evidence"
                else:
                    decisions[url] = "Rejected: result does not identify the target organization"
            run["missing_information"] = list(dict.fromkeys([
                *(["Official company website"] if not run.get("company", {}).get("website") else []),
                *(["Independently verified corresponding vacancy"] if run.get("vacancy", {}).get("status") != "Confirmed corresponding vacancy" and "vacancy" in run["request"]["stages"] else []),
                *(run.get("fit", {}).get("missing", [])),
                *(["Published recruitment inbox"] if "contacts" in run["request"]["stages"] and not any(
                    channel["kind"] == "Recruitment email" for channel in run.get("contacts", {}).get("channels", [])) else []),
            ]))
            self.save(run)
