# InternRadar — Phase 5

InternRadar is a personal Chrome extension that captures individual LinkedIn opportunities, stores them locally, performs deterministic extraction, and can optionally enrich one saved opportunity at a time through a local FastAPI/Gemini backend.

AI enrichment is opt-in and disabled by default. Capture, editing, search, deletion, and deterministic extraction continue to work if the backend is offline, unconfigured, rate-limited, or returns invalid output.

## Requirements

- Node.js 20+
- npm
- Python 3.11+
- Google Chrome
- A Gemini API key only for live AI analysis

## Extension setup

```bash
npm install
npm run compile
npm run test
npm run build
```

Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `.output/chrome-mv3`. After rebuilding, click the extension's reload button and reopen the side panel. For development, run `npm run dev` and load `.output/chrome-mv3-dev`.

## Backend setup on macOS

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
cp .env.example .env
```

Edit `backend/.env` and replace the placeholder:

```dotenv
GEMINI_API_KEY=your-real-key-here
GEMINI_MODEL=gemini-2.5-flash
```

The model is configurable without source changes. Use a Gemini model available to your account. Start the local-only service:

```bash
cd backend
source .venv/bin/activate
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

Verify it with `curl http://127.0.0.1:8000/health`. Health checks do not require an API key.

## AI workflow

Save an opportunity first, open **Saved**, and click **AI** on its card. A completed or review-needed item can be force-reanalyzed with the same action. Statuses are: not analyzed, queued/analyzing, AI enriched, needs review, and analysis failed. Evidence and warnings are shown on the card.

The **Automatic AI enrichment** setting is disabled by default. Enabling it affects only newly captured opportunities; existing saved records are never uploaded automatically.

The hybrid pipeline keeps deterministic URL, email, stipend, date, and duration parsing; uses AI for contextual semantic fields; validates quoted evidence against captured input; preserves manual corrections; and discards stale responses when an opportunity changes or is deleted.

## Application tracker

Choose **Track application** in **Saved**, select the advertised roles you want to track, and review the prefilled information. Each selected role creates its own application starting at **Shortlisted** by default. If a duplicate warning appears, check the existing record before choosing **Create anyway**.

Use **Tracker → Add application** for a manual application, referral, or cold outreach. You can start with incomplete information. Open **View details** to edit contacts, dates, priority, notes, tags, and your resume version label. Use the status picker to update a stage and **Record activity** to log an outreach, response, or other event. The Tracker supports search, combined filters, archive and restore, and confirmed permanent deletion.

Set a follow-up date or use the optional seven-day suggestion after recording a submission or first outreach. Follow-ups become due on their scheduled local date and overdue the following day. **Complete follow-up** clears the schedule and records the activity. Unsent applications with an expired application deadline show an overdue indicator. Interviews use the local date and time entered in the form.

### Storage and correspondence boundary

Applications use the versioned `internradar_applications` key in Chrome local storage. Each application embeds its own append-only activity history. The repository serializes mutations and uses a Chrome Web Lock across extension pages. Edit revisions catch stale forms. Deleting an application removes its history in the same write.

An application has its own ID and may carry a source opportunity ID and role ID. Tracked fields are copied at creation. Reanalysis and deletion of the source leave the application and its copied details available. Tracker data stays local and is available while the analysis server is offline.

The application repository is the future correspondence integration boundary. The model reserves Gmail thread and message IDs, recruiter addresses, external correspondence IDs, and a last-correspondence timestamp. Matching can also use company domains, role titles, job references, and submission or outreach dates.

## Startup Radar

Click the extension icon for **Quick Capture**. **Expand assistant** opens the side panel on the current website, and **Open full workspace** opens a Chrome extension tab for Today, Discover, Saved, Tracker, Inbox, Watchlist, Contacts, My profile, and Settings. All three interfaces use the same local records. Company details have separate Overview, Research, Contacts, and Outreach tabs. Research and email generation still require an explicit action.

Start the backend and open **Discover**. Choose channels and a scan mode, optionally enter a query such as `Bengaluru document automation startups`, and choose **Run discovery scan**.

- **Search** runs targeted lexical searches over the live [AI Post India company catalog](https://aipost.in/developers/). Results can match part of the technical query and an explicit city must match a sourced city. This is catalog search with a defined corpus.
- **Event** reads the publisher's funding RSS feed and matches individual company headlines to that catalog. It preserves the published date, link, headline, and explicit round amount where available. The evidence is a publisher report.
- **Directory** retrieves relevant Indian companies from the same catalog. Use **Import source** to add other directories, accelerator portfolios, or company announcements. CSV and JSON bulk imports require a preview and a separate confirmation. The minimum columns or object keys are `name`, `source_url`, and `excerpt`.
- **Community** uses the [official Hacker News API](https://github.com/HackerNews/API#ask-show-and-job-stories) to find Show HN posts with a named product and standalone website. The feed labels them as unverified product leads.

Use **Import source** to enter a company, public source URL, and supporting excerpt from a directory or announcement. The importer stores that URL as a reference. YC India and the Blume portfolios are manual sources. Arbitrary careers URLs and the Blume news RSS feed are not enabled for automated scanning.

Use **Research company** to inspect sources, signal dates, scoring components and evidence, and write notes. Save promising companies to your watchlist, dismiss irrelevant ones, or open **Track outreach** to create a Shortlisted Tracker record with its own copy of the company details.

Default ranking weights are 35% technical relevance, 30% signal strength, 15% team-size and stage fit, 10% location, and 10% freshness. Unknown inputs contribute no points and reduce coverage where applicable. Scores estimate outreach priority. Confirmed internship labels require an explicit, dated opening in the supplied evidence. The freshness window is 60 days.

**Discovery preferences** are stored in the backend. Scheduled scans are off by default. If enabled, scans run daily by default while the backend and computer are running. The local SQLite file defaults to `internradar-discovery.sqlite3` beside the configured AI cache, and can be set with `INTERNRADAR_DISCOVERY_DB`. The database stores companies, source identities, evidence, signals, preferences, source status, runs, and optional enrichment cache entries.

Quick scans use the first selected channel. All discovery modes use zero external AI calls. Catalog, RSS, and query caches expire after their configured period. Earlier SQLite records migrate in place.

Discovery grounding is disabled. Google documents the Gemini Search tool, but the configured Gemini key alone does not establish a free-only account or quota. The catalog and RSS channels work without a key, billing, or a generation call.

Automatic discovery uses the documented API and dataset paths with verified TLS, public address checks and redirects disabled. Source and model URLs are references.

To run the separately enabled public-source smoke test from the repository root:

```bash
INTERNRADAR_RUN_LIVE_DISCOVERY=1 backend/.venv/bin/python -m pytest backend/tests/test_discovery.py -q -k live_show_hn
```

Open `/docs` on the local backend for the discovery API. Phase 4B adds scan options to `POST /api/v1/discovery/scan`, search availability and local budget status at `GET /api/v1/discovery/search/status`, query history at `GET /api/v1/discovery/queries`, and preview and batch routes under `/api/v1/discovery/companies/import`.

### Wellfound, YC, and careers-page capture

On an individual Wellfound listing, enter the company name in Radar and choose **Research opportunity** or **Just save for later**. The role and official website are optional. The original URL is saved locally before research starts. Duplicate checks use the Wellfound listing ID.

The investigation runs on the local backend and can resume from the listing after the side panel closes. Full research allows up to six Tavily credits. Lightweight mode allows up to two. The standard workflow uses zero AI requests and searches independent sources. Use **Company research and optional AI** or **Prepare supplementary outreach** for separately initiated generation. Confirm a submitted application in Tracker before using a post-application introduction.

Use **Manual capture / bookmark** from the side panel while viewing an individual Wellfound job, YC company profile, YC job, or company careers page. InternRadar recognizes the source and page type from the active URL, then asks you to review and enter the facts you are permitted to retain. Capture uses no AI requests or Tavily credits.

Wellfound and YC capture deliberately does not read page DOM, call hidden APIs, automate an account, crawl directories, or submit applications. Their current terms restrict scraping and automated data extraction, so the extension stores the source URL and user-entered facts only. A saved company is resolved into the existing company library; a job or hiring signal is also saved as an opportunity. Full-time roles remain full-time signals and are never presented as internship openings. YC batch is stored as source evidence and is not treated as a funding stage.

Only select **I confirmed that I submitted an application** after completing the platform application yourself. The composer offers **Follow-up introduction after applying** as a separate purpose; its template is the only new capture workflow that claims a prior application. Sending remains manual.

### Technical fit and explicit company research

Use **Technical profile and AI budgets** in Discover to enter your own skills, preferences, and projects. Local concept matching maps related expressions such as SRE and incident investigation to infrastructure. The feed shows technical fit, opportunity signals, and outreach suitability separately. Scores describe relevance, and missing hiring evidence stays unknown.

**View company** opens stored evidence and cached reports. **AI Research** is the explicit generation action. Quick permits one successful generation and up to two attempts. Deep has at most four total attempts and works through product, signals, approved profile fit, and evidence critique. Exact excerpts support factual sections, and evidence-linked engineering opportunities and outreach advice are marked as inferences. The report records why entries were dropped using fixed diagnostic labels. Public professional names are shown only when the source excerpt includes the name and role. A report uses only the optional profile excerpt you review and approve. The rest of the profile stays local.

Before starting research, you can opt in to checking public pages on the saved company website. InternRadar checks robots directives and reads the homepage plus a small number of explicitly linked pages on the same HTTPS host. Quick reads at most two HTML pages and Deep reads at most four. Retrieval uses public-address checks, TLS, byte and time limits, and a 24-hour cache. A blocked, redirected, or inaccessible site leaves the report based on stored evidence. The report shows which source scope it used.

#### Provider setup

1. Open [Groq Cloud API Keys](https://console.groq.com/keys) in a Free Plan account and create a key. Keep billing and paid service upgrades disabled.
2. Add these settings to `backend/.env` and restart Uvicorn. Check the [Groq model list](https://console.groq.com/docs/models) and [structured outputs documentation](https://console.groq.com/docs/structured-outputs) before selecting another model.

```dotenv
GROQ_API_KEY=your_key_here
GROQ_MODEL=openai/gpt-oss-20b
RESEARCH_GROQ_FREE_ONLY=1
RESEARCH_DEFAULT_PROVIDER=auto
```

For optional Gemini research, set `RESEARCH_GEMINI_FREE_ONLY=1` only after verifying your project has billing disabled. `RESEARCH_GEMINI_MODEL` can override the normal Gemini model for research. The flags record your confirmation and do not inspect billing. Existing LinkedIn analysis uses its own settings. Automatic provider selection only considers explicitly confirmed providers. The backend reserves estimated tokens and a request slot before each attempt, then records reported usage, failures, and cooldowns. Local budgets are UTC-day counters and cannot report provider quota.

#### Optional offline embeddings

The synonym fallback ships with the extension backend. To enable local embeddings, use a macOS Python environment supported by PyTorch and Sentence Transformers, such as Python 3.11 or 3.12 on Apple Silicon. Install the backend requirements and `sentence-transformers` in that environment. Explicitly download the [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2) model, selecting its tokenizer, configs, modules and `model.safetensors` rather than every weight format. The safetensors weights are about **91 MB**, plus dependencies and tokenizer files. Point `INTERNRADAR_LOCAL_EMBED_MODEL` at that absolute directory and start Uvicorn in the same environment. The backend uses local-only CPU inference and caches vectors by content and model version. The first local scoring pass can be slower while it fills the cache.

To set up the optional environment from `backend`, with Python 3.12 installed:

```bash
python3.12 -m venv .venv-embeddings
.venv-embeddings/bin/python -m pip install -r requirements.txt sentence-transformers huggingface-hub
.venv-embeddings/bin/hf download sentence-transformers/all-MiniLM-L6-v2 \
  --local-dir /private/tmp/internradar-minilm \
  --include '*.json' 'vocab.txt' 'model.safetensors' '1_Pooling/*'
INTERNRADAR_LOCAL_EMBED_MODEL=/private/tmp/internradar-minilm \
  .venv-embeddings/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Use a persistent model directory if you want to keep the weights across system temporary-file cleanup.

Research endpoints are grouped under `/api/v1/profile`, `/api/v1/ai/providers`, `/api/v1/ai/usage`, and `/api/v1/discovery/companies/{company_id}/research`. Reports, budgets and usage are stored in the startup database. To explicitly authorize a synthetic provider smoke test, set `INTERNRADAR_RUN_LIVE_RESEARCH` to `groq` or `gemini` and run `backend/.venv/bin/python -m pytest backend/tests/test_company_research.py -q -k live_research`.

## Tests

```bash
npm run compile
npm run test
npm run build
python3 -m pytest backend/tests -q
```

Normal tests use mock providers and need no API key. The live smoke test is deliberately skipped unless both credentials and explicit opt-in are present:

```bash
cd backend
INTERNRADAR_RUN_LIVE_AI=1 python -m pytest tests/test_live_gemini.py -q -m live
```

This sends content to Gemini and should only be run intentionally.

## Professional contact intelligence

Open a company in **Discover**, expand **Contact intelligence**, and choose **Find relevant people**. Standard discovery first looks for role-backed people and company channels in saved evidence and research. Optional checkboxes allow it to reuse linked Tracker contacts and check the official website. Neither option makes external AI calls.

Official retrieval checks robots directives and considers at most four HTTPS pages on the verified company host, including relevant team, contact, and careers links it finds on the homepage. It pins the connection to a checked public IP and verifies TLS against the original hostname. Cross-host links, redirects, sign-in walls, and unsupported pages are skipped. The discovery cache keeps website content hashes and extracted professional fields for 24 hours. **Refresh contacts** can recheck the site after a short cooldown.

Company inboxes are listed separately. Person-level contact details require an explicit association in published evidence or user input. The **Search LinkedIn manually** link opens a search in Chrome and is separate from sourced profile links. Relevance scores prioritize roles such as technical leadership at earlier-stage companies and consider evidence freshness and prior outreach. They do not estimate reply probability or establish hiring responsibility.

You can add or edit a professional contact, save it, add notes, or explicitly merge duplicates. **Track outreach** copies selected contacts into a Shortlisted application and retains their company and contact IDs. Contact removal leaves application snapshots intact. The versioned startup database stores contacts, company channels, and contact runs. Contact removal keeps hashed matching markers to prevent immediate rediscovery.

**Analyze contact relevance** is a separate optional action. It uses the existing free-only provider settings and research budgets, allows at most one successful generation, and receives an approved profile excerpt only if you explicitly select it. It interprets published roles and suggests internship outreach angles. AI does not supply names, profiles, or emails. Company details, contact editing and ranking, and Tracker handoff continue to work without provider credentials.

## Privacy and security

The Gemini key stays in `backend/.env`; it is not bundled into the extension, browser storage, requests, or logs. AI analysis sends only the selected saved opportunity text and relevant captured metadata, deterministic results, and application links to the configured external Gemini provider. It does not send cookies, LinkedIn authentication tokens, complete feeds, browsing history, or unrelated saved opportunities.

## Troubleshooting

- **Backend offline:** start Uvicorn and confirm `/health`; ordinary extension features still work.
- **AI not configured:** set `GEMINI_API_KEY` in `backend/.env`, then restart Uvicorn.
- **Quota/rate-limit error:** wait or review Gemini quota; retry remains manual and bounded.
- **Analysis failed or interrupted:** use AI again; service-worker restart recovery marks interrupted work as failed instead of leaving it stuck.
- **Chrome does not show changes:** rebuild, reload the unpacked extension, and reopen the side panel.
- **Port changed:** the extension currently expects `http://127.0.0.1:8000`; keep the documented host/port unless updating the client and manifest together.

InternRadar stores application records locally. Gmail composition, read-only OAuth, sent-message matching, reply monitoring, contact discovery, and synchronization are implemented for local use. Live Gmail authorization and mailbox behavior must still be verified by the user. Resume matching and notifications remain future work.

### Gmail setup

Gmail uses the local FastAPI backend and macOS Keychain. OAuth credentials are never bundled into the extension.

1. In Google Cloud Console, create or select a project and enable the Gmail API.
2. Configure the OAuth consent screen for a personal External app, add a test user for the Gmail account, and keep the app in Testing until it is verified.
3. Create a Desktop app OAuth client. The backend uses `http://127.0.0.1:8000/api/v1/gmail/oauth/callback` for the loopback callback.
4. Open `chrome://extensions`, enable Developer mode, copy the extension ID, and set `GMAIL_EXTENSION_ID` in `backend/.env`.
5. Add `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, and `GMAIL_EXTENSION_ID`. Restart FastAPI.
6. Open InternRadar → Inbox → Connect Gmail, approve the read-only Gmail scope, and use Sync Gmail manually.

```dotenv
GMAIL_CLIENT_ID=your-desktop-oauth-client-id.apps.googleusercontent.com
GMAIL_CLIENT_SECRET=your-desktop-oauth-client-secret
GMAIL_EXTENSION_ID=32_character_extension_id
GMAIL_EMAIL_AI_ALLOWED=0
```

Set `GMAIL_EMAIL_AI_ALLOWED=1` only after verifying that the selected AI provider does not train on or retain email data. Incoming Gmail content is never sent to AI automatically. The Gmail cache and refresh credential remain protected in the local SQLite database and macOS Keychain respectively.

## Daily Radar discovery agent

Daily Radar uses the existing SQLite company library, source adapters, scheduling, history and provider accounting. Its LangGraph workflow plans searches and optionally scores a bounded pool. Companies and factual claims require independent source evidence. Generated company names, unsupported facts and candidate IDs outside the verified pool cannot create recommendations. See the [discovery source audit](docs/discovery-source-audit.md) for permissions and coverage.

- **Eco** uses deterministic retrieval and local ranking with zero external AI.
- **AI Discovery (Gemini + Groq)** uses Gemini for exploration planning and Groq for batch evaluation. The saved API mode remains “smart”. Each provider gets at most one attempt per run. You can reverse the provider roles in advanced settings. Each stage falls back independently.
- **Deep** is a one-off run. It can retrieve additional targeted evidence within the same daily limits and verify up to two credible leads on permitted official sites. The scheduler can select Eco or Smart.

```mermaid
flowchart TD
    Start([Start]) --> Init[Initialize mode, consent and limits]
    Init --> Cache[Check library coverage]
    Cache --> Plan[Optional AI plan or local terms]
    Plan -->|Smart has enough cached candidates| Verify[Verify identity and bounded official leads]
    Plan -->|Retrieve| Retrieve[Retrieve, normalize and persist source evidence]
    Retrieve --> Verify
    Verify --> Rank[Filter, deduplicate and rank locally]
    Rank -->|Thin pool, unused query and budget| Retrieve
    Rank -->|AI mode and eligible pool| Evaluate[Batch relevance evaluation]
    Rank -->|Eco or no pool| Save[Validate and persist daily shortlist]
    Evaluate --> Save
    Save --> Finish([End])
```

The **Schedule, budgets and AI consent** section shows the exact discovery excerpt for approval and revocation. The excerpt is built from career fields and excludes dedicated contact fields, correspondence, application notes and resumes. A changed excerpt requires reapproval. The excerpt is approved independently for Gemini and Groq. Legacy Gemini approval does not enable Groq. Use free-only projects and review the excerpt and provider roles before sharing it. The search planner's output is validated as plain-text search terms and cannot authorize new sources or raise any limit. Candidate assessments contribute a small relevance adjustment after deterministic location, category, dismissal and history filters.

Scheduled discovery uses up to three Tavily credits per day. Explicit manual discovery uses the remaining global allowance, up to the maximum displayed for each run. The shared provider ledger enforces the global daily and monthly limits and cooldowns. Refresh recommendations uses the saved library and retains the existing shortlist if there are no additional eligible companies. Scheduled discovery has two AI attempts per day. Manual discovery has four additional attempts per day. The configurable combined ceiling defaults to six attempts and 15,000 tokens. Each run permits one attempt per provider and two attempts total. Before manual discovery, Radar shows the maximum available attempts and token reservation. A terminal response with a confirmed provider total releases unused Radar tokens, including when local validation rejects the result. Outcomes without a confirmed total keep their reservations. The shared provider ledger continues to enforce its own quotas and cooldowns. Detailed research and contribution reports remain separately initiated and budgeted.

Each run has a stable local thread ID. LangGraph checkpoints sit alongside the discovery database in a `.radar-checkpoints.sqlite3` file. Completed graph checkpoints expire after 30 days during later graph execution. The company library, shortlist, diagnostics and accounting are stored independently of the checkpoints. Closing Chrome views leaves backend work running. After a backend restart the existing scheduler resumes an unfinished checkpoint. An external stage with an uncertain outcome is skipped on recovery. Pause is cooperative at the next graph boundary and saves available results. Resume continues that thread.

Schedules use the selected timezone and can catch up once when the local backend returns. The Mac and backend must be running to perform discovery. The time of the first scheduled run depends on the backend polling interval.

Install pinned dependencies with the backend requirements file. Set `DAILY_RADAR_ENGINE=legacy` and restart FastAPI to route new runs through the deterministic workflow. Existing company data and shortlist history remain available. Graph initialization errors fall back to the deterministic or stored-evidence workflow, depending on whether work has started. External tracing is disabled. Direct official verification is intentionally limited and leaves unresolved leads in diagnostics.

The mock comparison uses the same company evidence for Eco and Smart. It exercises planning, verification, rank adjustment, bounded retry and restart without reaching live providers. It does not measure a real-world quality lift.

### Gemini discovery and independent evidence

Radar uses structured text generation for themes and relevance. Groq GPT-OSS uses closed, required-field JSON Schema. Other Groq models use JSON mode with local validation. See [Groq Structured Outputs](https://console.groq.com/docs/structured-outputs). Google Search grounding is disabled for this persistent workflow. Google documents model-specific availability and pricing, project quotas, citation display and restrictions on storing or programmatically collecting Grounded Results for databases. No grounded results are ingested. See [Google Search grounding](https://ai.google.dev/gemini-api/docs/google-search), [structured outputs](https://ai.google.dev/gemini-api/docs/structured-output), [pricing](https://ai.google.dev/gemini-api/docs/pricing), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) and [terms](https://ai.google.dev/gemini-api/terms).

Tavily and allowed direct sources establish the evidence. Radar can use Tavily with AI Post catalog search disabled. It aims for ten recommendations and may inspect a broader pool before selecting them. Location, work arrangement, partial technical overlap, category and activity inform ranking. Availability of internships and remote work can stay unknown. Strict location, work arrangement and startup category filters are opt-in. Strong, adjacent and exploratory labels influence the mix without quotas. A short shortlist reflects the evidence and selected constraints available within the run's budgets.

#### Daily Radar quality and run status

A library-only refresh is labeled **Local refresh** even if AI Discovery is selected. Run diagnostics report Gemini planning and evaluation outcomes separately, including bounded token counts and safe HTTP failure details when available. The UI distinguishes dual-provider completion, planning-only assistance, evaluation-only assistance, partial evaluation, and Eco fallback. Deep Research uses the same one-attempt-per-provider limit. A valid JSON batch can retain independently valid rows. Rejected and missing evaluations use local ranking.

Radar separates Show HN product leads from company recommendations until independent evidence supports an organization. Suspect directory labels stay in the library for identity review. The shortlist favors a flexible mix of early-stage and growing companies, with room for a mature company and an exploratory recommendation. Maturity, company category and relevance are displayed independently. Unknown maturity stays eligible.

### Browser regression QA

Run `npm run test:e2e` to build and exercise the unpacked extension in isolated Playwright Chromium. See [browser QA setup, reports, and baseline review](docs/browser-qa.md).
