# Startup discovery source feasibility

The stored December 28, 2026 Radar run processed 15 candidates and saved eight recommendations. Primary provenance was AI Post directory (4), AI Post search (2), AI Post funding RSS (1), and Tavily (1). Channel diagnostics recorded 8 catalog search candidates, 4 funding, 11 directory, 0 Show HN, and 4 Tavily candidates before the shared processing cap. Tavily used 2 credits and rejected 6 search hits. AI requests were 0. Radar ranked the existing library after ingest. GDELT, manual sources, and ATS boards produced no fresh candidates in that run. The repository has no LangGraph implementation.

## VC and accelerator sources

For each source below, the reviewed interface is public HTML. Reading it in a browser requires no API credential and has no advertised access charge. An authorized collection API, redistribution license, and machine rate limit were not established. Integration is manual import of factual summaries with a citation and an explicit investor or accelerator relationship. Portfolio membership alone leaves funding stage unknown.

| Source | Published fields and India relevance |
| --- | --- |
| [Blume Ventures](https://blume.vc/startups) | Company, portfolio grouping, product summaries and links. High India relevance. |
| [Accel](https://www.accel.com/companies) | Company, sector and portfolio information. Global directory with an India practice. |
| [Peak XV](https://www.peakxv.com/our-companies) | Company and portfolio information. High India and Southeast Asia relevance. |
| [India Quotient](https://www.indiaquotient.in/portfolio) | Company, sector, product and leadership. High early-stage India relevance. |
| [Better Capital](https://bettercapital.vc/portfolio) | Company, product and selected co-investors. High India relevance. |
| [Antler India](https://india.antler.co/) and [global portfolio](https://www.antler.co/portfolio) | Company, product and geography. India-specific material and a global portfolio. Residency and investment are distinct relationships. |
| [Together Fund](https://www.together.fund/) | Company and product references. Relevant to India-linked AI and SaaS. |
| [Endiya Partners](https://www.endiya.com/portfolio) | Company, sector, product and portfolio status. High SaaS, health and deep-tech relevance. |
| [Axilor Ventures](https://dev.axilor.com/companies/) | Portfolio company references. High Indian seed-stage relevance. |
| [Speciale Invest](https://www.specialeinvest.com/portfolioall) | Portfolio and sector labels. High Indian deep-tech relevance. |
| [NSRCEL](https://nsrcel.org/portfolio/) | Company, sectors and program information. High India and early-stage relevance. |
| [IIMA Ventures](https://iimaventures.com/portfolio/) | Company, sector and selected product descriptions. High India relevance. |
| [Google for Startups Accelerator India](https://startup.google.com/programs/accelerator/india/) | Cohort, company and product information. High India relevance. |
| [C-CAMP](https://ccamp.res.in/start-ups) | Company, product and research sector. High India life-sciences and deep-tech relevance. |

## Funding and emerging products

| Source | Access, fields and integration |
| --- | --- |
| [Entrackr](https://entrackr.com/page/terms-of-use) | Public news with funding, company and location context. High India relevance. Its terms prohibit automated collection and use of its data for outreach. Use independent official sources for actionable leads. |
| [Inc42](https://inc42.com/terms-and-conditions/) | Public and subscriber news with company, round and investor details. High India relevance. No authorized bulk interface, API pricing, or rate limit verified. Manual public citations. |
| [YourStory](https://yourstory.com/rss-feed) | Public RSS route and articles with company, product and funding context. High India relevance. Automated reuse permission and machine limits were not established under its [terms](https://yourstory.com/terms-and-conditions). Manual citations. |
| [AI Post India](https://aipost.in/developers/) | Published catalog and section RSS for machine use, no key or developer access charge stated. Keeps source attribution. Company, links, sourced metadata, round and dated activity. High Indian technology relevance. Use existing bounded catalog and funding adapters. The documented grants section is an opt-in source for non-equity awards and does not imply funding stage. The XML route was not independently verified live. |
| [DPIIT open-data catalog](https://www.data.gov.in/catalog/startup-recognized-dpiit) | Official Indian startup recognition reference. A current, bounded company-level feed with sufficient product and identity fields was not verified for this release. Manual verification. |
| [Hacker News](https://github.com/HackerNews/API) | Public Firebase API, no key or stated rate limit. Item ID, title, date and outbound URL. Global relevance, variable India coverage. Preserve bounded Show HN adapter and treat launches as activity. |
| [GitHub](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) | Documented public REST access. Anonymous core limit 60/hour, authenticated core typically 5,000/hour, separate limits for search. Organization, repository, description, topics and homepage. A repository does not establish a company or its location. Defer automatic discovery and use references for company verification. |
| [Product Hunt](https://api.producthunt.com/v2/docs) | GraphQL with bearer authorization, provider rate limits, and commercial use requiring permission. Product, launch and homepage fields, variable India evidence. Defer until terms and credentials fit the deployment. |

## Hiring sources

| Source | Access, fields and integration |
| --- | --- |
| [Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html) | Public unauthenticated GET for published board jobs. No separate GET fee or fixed numeric limit found. Title, ID, location, link, and update date. Verify only a known, evidence-linked employer board. |
| [Lever Postings API](https://github.com/lever/postings-api) | Public unauthenticated GET for published postings, including regional endpoints. No separate GET fee or numeric GET limit documented. Title, location, commitment, workplace type and apply link. Verify only a known, evidence-linked employer board. |
| [Ashby Job Postings API](https://developers.ashbyhq.com/docs/public-job-posting-api) | Public GET for published jobs. No key, per-request charge, or numeric limit stated. Title, location, department, employment type, workplace type, date and links. Keep listed jobs only. |
| Official careers pages | Company-specific permission, fees and limits. Potential public job evidence varies by employer. Use documented feeds or manual references. No generic HTML crawler. |

The ATS sources are company-specific verification sources, with useful coverage for Indian companies that use those systems. Preserve employer-published URLs, omit long descriptions, throttle refresh, and treat disappeared or stale listings as historical evidence. Ordinary discovery and ranking do not use an external language model.

## Operational limits

Automatic job-board polling is opt-in per provider. Save the employer-confirmed public board URL in the company Overview. Each scan checks up to three due boards, at least one second apart. A board is due at most once per 12 hours, and its response ETag is used when available. Closed postings remain historical. A board that has not been verified for 36 hours cannot supply an active vacancy.

Daily Radar reads the canonical local library after the shared discovery run. It keeps 21 days of recommendation cooldown by default and applies a configurable soft penalty for repeated sources, domains, industries, and stages. A dated new hiring or growth signal can bring a company back. Tavily checks missing official identity before one broader query where coverage is thin, capped by existing daily Radar and global budgets.
