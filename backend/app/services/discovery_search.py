"""Search-run candidates, provider accounting and persistent relevance snapshots."""
import asyncio
import re
from dataclasses import asdict, replace
from urllib.parse import urlsplit

from app.services.company_evidence import LISTICLE, discovery_excerpt, hostname
from app.services.discovery import digest, now
from app.services.discovery_documents import extract_document
from app.services.discovery_intent import (
    EXPANSION_VERSION, MIN_RELEVANCE, as_date, constraints_match, expand_query, normalize, parse_intent, search_rank, topic_match,
)
from app.services.discovery_sources import Candidate
from app.services.discovery_web import ProviderError, SearchHit, configured_providers
from app.services.research_profile import vector


def radar_source_priority(result, known):
    title = result.get("title") or ""
    if LISTICLE.search(title):
        return 2
    url = result["url"]
    if (("domain", hostname(url)) in known or
            re.search(r"\b(?:raises|raised|funding announcement|portfolio|cohort|technical report)\b", title, re.I)):
        return 0
    return 1


def query_limit(query, mode_limit, budget):
    intent = parse_intent(query)
    broad_location = intent["mandatory"].get("location") and not intent["concepts"] and not intent["keywords"]
    return min(max(2, mode_limit) if broad_location else mode_limit, budget)


def search_definition(query, limit):
    query = query.strip()
    intent = parse_intent(query)
    return {"original": query, "normalized": normalize(query), "intent": intent,
            "variants": expand_query(query, intent, limit)}


def candidate_match(intent, candidate):
    return topic_match(intent, ". ".join(filter(None, (candidate.excerpt, candidate.industry))))


def targeted_catalog(catalog, intent, limit):
    static_intent = intent | {"mandatory": {key: value for key, value in intent["mandatory"].items()
                                            if key not in {"hiring", "recency_days"}}}
    candidates = [(match.score, item) for item in catalog
                  if (match := candidate_match(intent, item)) and constraints_match(static_intent, asdict(item))]
    candidates.sort(key=lambda pair: (-pair[0], pair[1].name.casefold()))
    # Query associations live in the search tables, not in company facts.
    return [replace(item, query=None) for _, item in candidates[:limit]]


def company_matches(store, run, search, provenance):
    matches = {}
    new_ids = store.new_company_ids(run["id"])
    clock = now()
    intent = search["intent"]
    query_vector = vector(search["normalized"], store.discovery_cache)
    for company in store.companies():
        if company.get("identity_review"):
            continue
        evidence = [row for row in company["evidence"] if row["field"] in {
            "description", "Discovery: Scoped company excerpt", "industry", "product", "technical domain", "funding announcement",
        }]
        if company.get("description") and not any(row["excerpt"] == company["description"] for row in evidence):
            evidence.append({"excerpt": company["description"], "url": company.get("source_url"),
                             "retrieved": company.get("verified"), "published": None})
        opening = [signal for signal in company["signals"] if signal["opening"] and signal["freshness"] == "fresh"]
        if not constraints_match(intent, company, [item["published"] for item in evidence + company["signals"]],
                                 [signal["kind"] for signal in opening]):
            continue
        required_exclusions = intent["mandatory"].get("exclude", [])
        if any(f" {term} " in f" {normalize(company.get('description'))} " for term in required_exclusions):
            continue
        by_url = {}
        for item in evidence:
            if not (match := topic_match(intent, item["excerpt"])) or match.score < MIN_RELEVANCE:
                continue
            url = item["url"]
            current = provenance.get(company["id"], {}).get(url)
            attribution = current or {"source": company.get("primary_source") if url == company.get("source_url") else "stored evidence",
                                      "cache": "library", "retrieved": item.get("retrieved")}
            entry = {"url": url, "scoped_excerpt": item.get("field") == "Discovery: Scoped company excerpt", "terms": match.terms, "excerpt": item["excerpt"][:260],
                     "score": match.score, "classification": match.classification, "published": item["published"], **attribution}
            previous = by_url.get(url)
            if not previous or (entry["score"], entry["published"] or "") > (previous["score"], previous["published"] or ""):
                by_url[url] = entry
        if not by_url:
            continue
        evidence = sorted(by_url.values(), key=lambda item: (item["score"], item["published"] or ""), reverse=True)[:8]
        best = evidence[0]
        relevance = best["score"]
        if query_vector and (source_vector := vector(best["excerpt"], store.discovery_cache)) and len(query_vector) == len(source_vector):
            similarity = sum(first * second for first, second in zip(query_vector, source_vector))
            relevance = min(100, relevance + round(3 * max(0, min(1, similarity))))
        published = max((item["published"] for item in evidence if (stamp := as_date(item["published"])) and stamp <= clock),
                        key=as_date, default=None)
        matches[company["id"]] = {
            "query_relevance": relevance, "search_rank": search_rank(relevance, company, published, intent),
            "relevance_method": "local concepts and optional embeddings" if query_vector else "local concepts",
            "match_type": best["classification"], "matching_evidence": evidence,
            "search_published": published, "new_in_run": company["id"] in new_ids,
            "identity_type": "community product lead" if set(company["sources"]) == {"show-hn"} else "identified company",
        }
    store.save_search_results(search["id"], matches)
    run["relevant"] = len(matches)
    run["existing_matches"] = len(set(matches) - new_ids)
    run["new_matches"] = len(set(matches) & new_ids)


def search_result_view(company, result, intent):
    """Clean old listicle snapshots for display while retaining their original stored evidence."""
    evidence = []
    changed = False
    for item in result.get("matching_evidence", []):
        title = company.get("source_title") if item["url"] == company.get("source_url") else ""
        excerpt = (item["excerpt"] if item.get("scoped_excerpt") else
                   discovery_excerpt(item["excerpt"], company["name"], company.get("aliases", []), title=title))
        if excerpt == item["excerpt"]:
            evidence.append(item)
            continue
        changed = True
        # Old snapshots were truncated before the company section in some listicles.
        rows = [row["excerpt"] for row in company["evidence"]
                if row["url"] == item["url"] and row["field"] == "description"]
        matches = [(match, quote) for quote in [excerpt, *rows]
                   if (match := topic_match(intent, quote)) and match.score >= MIN_RELEVANCE]
        if matches:
            match, quote = max(matches, key=lambda pair: pair[0].score)
            evidence.append(item | {"excerpt": quote[:260], "score": match.score, "terms": match.terms,
                                    "classification": match.classification})
    if not changed:
        return result
    if not evidence:
        return None
    evidence.sort(key=lambda item: (-item["score"], item["url"] or ""))
    best = evidence[0]
    return result | {"matching_evidence": evidence, "query_relevance": best["score"], "match_type": best["classification"],
                     "search_rank": search_rank(best["score"], company, result.get("search_published"), intent)}


def restricted_publisher(url):
    host = urlsplit(url).hostname or ""
    return any(host == publisher or host.endswith("." + publisher)
               for publisher in ("entrackr.com", "inc42.com", "yourstory.com", "linkedin.com", "wellfound.com", "ycombinator.com", "workatastartup.com"))


async def web_batches(store, run, search, options, preferences, limits, channels, *, variants_cap, catalog=(), radar_budget=None, disabled_sources=()):
    providers = configured_providers()
    if radar_budget is not None:
        providers = {"tavily": providers["tavily"]}
    if ("search" not in channels and radar_budget is None) or not variants_cap:
        run["coverage_notes"] = ["General web search was skipped because the search channel or query budget is off."]
        if not channels:
            run["coverage_notes"].append("Only saved library evidence was evaluated.")
        return {}
    intent = search["intent"]
    variants = run.get("radar_web_queries", search["variants"])[:variants_cap]
    cap = min(limits.documents, preferences.candidates_per_query)
    # Resolve official hosts and unique names against existing company evidence.
    known = {}
    ambiguous = set()
    for company in store.companies():
        if company.get("domain"):
            known["domain", company["domain"]] = company
        key = ("name", normalize(company["name"]))
        if key in known:
            ambiguous.add(key)
        known[key] = company
    for item in catalog:
        if item.website:
            domain = urlsplit(item.website).hostname.removeprefix("www.")
            company = asdict(item) | {"domain": domain, "description": item.excerpt}
            known.setdefault(("domain", domain), company)
            key = ("name", normalize(item.name))
            previous = known.get(key)
            if previous and previous.get("domain") != domain:
                ambiguous.add(key)
            known.setdefault(key, company)
    for key in ambiguous:
        known.pop(key, None)
    providers = {name: provider for name, provider in providers.items() if name not in disabled_sources}
    run["coverage_notes"] = []
    if not providers.get("tavily"):
        run["coverage_notes"].append("General web search unavailable. Configure a confirmed free-only Tavily key or import sourced companies.")
    batches = {}
    deadline = asyncio.get_running_loop().time() + 65
    for provider in filter(None, providers.values()):
        source = provider.id
        run["sources"].append(source)
        state = {"status": "running", "candidates": 0, "requests": 0, "successful_requests": 0,
                 "cache_hits": 0, "rejected": 0, "new_companies": 0}
        rejected = {}
        run["channels"][source] = state
        batches[source] = []
        if source == "gdelt-doc":
            # GDELT Article List returns only headlines. Use one targeted topic, once per scan.
            theme = next(iter(intent["concepts"]), " ".join(intent["keywords"])) or search["normalized"]
            queries = [theme]
        else:
            queries = variants
        seen = set()
        reviewed = set()
        classified = set()
        state.update(source_types={}, awaiting_verification=0, candidate_rejected=0)
        quota_block = None
        geographic = bool(intent["mandatory"].get("location") and not intent["concepts"] and not intent["keywords"])
        enough = min(8, preferences.max_companies)
        for query in queries:
            key = digest(EXPANSION_VERSION, source, provider.version, normalize(query),
                         search["normalized"], repr(intent), str(cap), "offset=0")
            stamp, cached = (None, None) if (options and options.refresh) or (source == "tavily" and run.get("radar_fresh_web")) else store.cache_snapshot(key, preferences.cache_hours)
            status = "cached" if cached is not None else "executed"
            if cached is None:
                if quota_block:
                    store.record_query(run["id"], query, source, quota_block, [{"error": "Skipped after provider failure."}])
                    continue
                if source == "tavily" and radar_budget is not None and not radar_budget[0]():
                    quota_block = "daily-radar-budget"
                    store.record_query(run["id"], query, source, quota_block, [])
                    continue
                daily, monthly = ((preferences.web_daily_budget, preferences.web_monthly_budget)
                                  if source == "tavily" else (12, 200))
                if state["requests"]:
                    await asyncio.sleep(provider.spacing)
                block = ("time-budget" if asyncio.get_running_loop().time() + limits.timeout > deadline
                         else store.reserve_provider_request(source, daily, monthly, provider.spacing))
                try:
                    if block:
                        message = {
                            "budget-exhausted": "Local free search request budget exhausted.",
                            "cooldown": "Provider cooldown active. Try again later or use cached sources.",
                            "time-budget": "Scan time budget reached. Remaining provider queries were skipped.",
                        }[block]
                        raise ProviderError(message, block)
                    if source == "tavily" and radar_budget is not None:
                        radar_budget[1]()
                    state["requests"] += 1
                    run["web_requests"] = run.get("web_requests", 0) + 1
                    hits = await provider.search(query, cap, limits)
                    state["successful_requests"] += 1
                    cached = [asdict(hit) for hit in hits if not restricted_publisher(hit.url)]
                    state["restricted_hits"] = state.get("restricted_hits", 0) + len(hits) - len(cached)
                    stamp = now().isoformat()
                    store.discovery_cache(key, preferences.cache_hours, cached)
                    store.record_source(source)
                except ProviderError as exc:
                    quota_block = exc.status
                    state["status"] = "partial" if state.get("retrieved") else exc.status
                    state["error"] = str(exc)
                    run["errors"].append(f"{source}: {exc}")
                    if exc.cooldown:
                        store.provider_cooldown(source, exc.cooldown, str(exc))
                    if not block:
                        store.record_source(source, str(exc))
                    store.record_query(run["id"], query, source, exc.status, [{"error": str(exc)}])
                    continue
            else:
                state["cache_hits"] += 1
                run["cache_hits"] += 1
            state.update(retrieved=max(stamp, state.get("retrieved", "")),
                         cache="mixed" if state["requests"] and state["cache_hits"] else "cached" if status == "cached" else "live",
                         documents=state.get("documents", 0) + len(cached))
            rows = []
            retrieval_intent = intent
            if radar_budget is not None and source == "tavily":
                retrieval_intent = parse_intent(query)
                retrieval_intent = retrieval_intent | {"mandatory": {}, "exploratory": True, "radar_evidence": True}
            if retrieval_intent.get("radar_evidence"):
                cached = sorted(cached, key=lambda row: radar_source_priority(row, known))
            for payload in cached:
                hit = SearchHit(**payload)
                if restricted_publisher(hit.url):
                    state["restricted_hits"] = state.get("restricted_hits", 0) + 1
                    continue
                kind, candidates, pending, rejected_entries = extract_document(hit, retrieval_intent, known)
                if hit.url not in classified:
                    classified.add(hit.url)
                    state["source_types"][kind] = state["source_types"].get(kind, 0) + 1
                    state["candidate_rejected"] += sum(bool(item.get("name")) for item in rejected_entries)
                state["invalid_candidates"] = state.get("invalid_candidates", 0) + sum(
                    item.get("reason") == "generic heading or descriptive fragment" for item in rejected_entries)
                for row in pending:
                    reviewed.add(normalize(row["name"]))
                reason = rejected_entries[0]["reason"] if rejected_entries else "awaiting company verification"
                rows.append({"name": candidates[0].name if len(candidates) == 1 else None,
                             "title": hit.title, "url": hit.url, "excerpt": hit.excerpt, "document_type": kind,
                             "kind": "extracted companies" if candidates else reason,
                             "companies": [{"name": item.name, "excerpt": item.excerpt, "location": item.location,
                                            "industry": item.industry, "stage": item.stage, "website": item.website,
                                            "confidence": "source-backed"} for item in candidates],
                             "review": pending, "rejected_candidates": rejected_entries,
                             "published": hit.published, "retrieved": hit.retrieved,
                             "cache": "cached" if status == "cached" else "live"})
                if not candidates and not pending:
                    rejected[hit.url] = reason
                for candidate in candidates:
                    identity_key = (urlsplit(candidate.website).hostname.removeprefix("www.") if candidate.website
                                    else candidate.key if candidate.key.startswith("named:")
                                    else (normalize(candidate.name), normalize(candidate.location)))
                    if identity_key not in seen:
                        seen.add(identity_key)
                        batches[source].append((candidate, "cached" if status == "cached" else "live"))
            store.record_query(run["id"], query, source, status, rows)
            if geographic and len(seen) >= enough:
                state["stop_reason"] = "Sufficient source-backed candidates found."
                break
        state["awaiting_verification"] = len(reviewed - {normalize(item.name) for item, _ in batches[source]})
        state["candidates"] = len(batches[source])
        state["rejected"] = len(rejected) + state.get("restricted_hits", 0)
        state["rejection_reasons"] = {}
        for url in rejected:
            reason = rejected[url]
            state["rejection_reasons"][reason] = state["rejection_reasons"].get(reason, 0) + 1
        if state.get("retrieved") and state["status"] != "running":
            state["status"] = "partial"
        if state["status"] == "running":
            state["status"] = "completed"
    return batches
