# Daily Radar saved-run replay

The saved run started at 2026-12-28T14:59:27.820109+00:00. Smart was selected and execution fell back to Eco.
Two earlier failed attempts used the entire Daily Radar allowance for December 28. Groq reserved 1,974 tokens and Gemini reserved 2,341. Gemini reported 483 actual tokens, and the ledger accounted for the greater of reserved and reported usage. This left zero of two Radar attempts and 685 of 5,000 Radar tokens. The attempt cap alone blocked the planner, and the remaining token allowance was also below the minimum planning reservation of 900. There was no earlier Gemini attempt in this particular run.

The separate Gemini ledger recorded three requests before the run, including two approved synthetic tests and the earlier Radar validation failure. It accounted for 6,143 of 64,000 tokens and had five of eight requests and 57,857 tokens available. No active Gemini cooldown was recorded. Both daily windows reset at 2026-12-29 00:00 UTC for this saved configuration.

No Gemini generation was recorded for this run. Groq evaluation lacked career excerpt consent. The three Tavily queries below came from the local planner.

## Retrieved sources

These URLs and excerpts came from the saved results. The replay made no external requests.

### SWE or AI Engineer startup companies · aipost-search · cached · 0 results

No results were saved for this query.

### SWE or AI Engineer startup companies · tavily · executed · 7 results

- [Software Engineering Jobs at Early-Stage Startups | Simplify Jobs](<https://simplify.jobs/l/SWE-Jobs-Early-Stage-Startups>)
- [SWE/AI Engineer/FDE Contractor at Autostep](<https://startup.jobs/swe-ai-engineer-fde-contractor-autostep-11245955>)
- [SWE Intern in an SF AI Startup: What I'm Seeing Before the Bubble Pops](<https://www.youtube.com/watch?v=HDSCBVF2bK0>)
- [Senior Research Engineer, SWE at Turing](<https://startup.jobs/senior-research-engineer-swe-turing-7453735>)
- [GitHub - vinitshahdeo/awesome-ai-startups-hiring: Discover a curated list of 200+ well-funded AI startups actively hiring software engineers in 2026. Explore funding data, categories, and interview prep guides. · GitHub](<https://github.com/vinitshahdeo/awesome-ai-startups-hiring>)
- [SWE Engineer - Agentic AI Healthcare Leader - Andiamo | BeBee](<https://bebee.com/us/jobs/swe-engineer-agentic-ai-healthcare-leader-andiamo-san-francisco-ca--theirstack-681283918>)
- [Abridge Health Ai Engineer Startup Salary — Big Tech Salary](<https://www.bigtechsalary.blog/abridge-health-ai-engineer-startup-salary>)

### Tech or AI startup companies · aipost-search · cached · 8 results

- [Fibr · AI Post India](<https://aipost.in/companies/fibr/>)
- [GrowthJockey · AI Post India](<https://aipost.in/companies/growthjockey/>)
- [LatentForce · AI Post India](<https://aipost.in/companies/latentforce/>)
- [Lyzr · AI Post India](<https://aipost.in/companies/lyzr/>)
- [Robylon · AI Post India](<https://aipost.in/companies/robylon/>)
- [Simplismart · AI Post India](<https://aipost.in/companies/simplismart/>)
- [Smartail · AI Post India](<https://aipost.in/companies/smartail/>)
- [SpeakX · AI Post India](<https://aipost.in/companies/speakx/>)

### Tech or AI startup companies · tavily · executed · 8 results

- [Top Artificial Intelligence Startups](<https://mmcalumni.ca/blog/top-artificial-intelligence-startups-revolutionizing-industries>)
- [Fastest-growing AI Startup Companies in 2026](<https://www.mobileappdaily.com/knowledge-hub/ai-startups>)
- [10 Most Important AI Startups](<https://www.youtube.com/watch?v=uSz9siCZ7FM>)
- [Chinese Tech Giants Tencent and Alibaba Invest in AI Startup Zhipu | TechPlanet](<https://techplanet.today/post/chinese-tech-giants-tencent-and-alibaba-invest-in-ai-startup-zhipu>)
- [AI Startups to Watch in 2026 - Online Income Generation, Income Growth Strategies, Freelancing Income](<https://megaincomestream.com/ai-startups-to-watch-in-2026>)
- [What Is an AI Startup? — Techslang](<https://www.techslang.com/definition/what-is-an-ai-startup>)
- [The top 10 start-ups in AI to watch in 2024 | Resources | Apollo Solutions](<https://apollo-solutions.com/resources/blog/the-top-10-start-ups-in-ai-to-watch-in-2024>)
- [Innovative AI Companies & Startups to Watch Out for](<https://get.tech/blog/ai-companies-and-startups>)

### AI and agents startup companies · tavily · executed · 8 results

- [Top AI Agent Startups - Startupik](<https://startupik.com/top-ai-agent-startups>)
- [AI Agent Startup Investment Analysis | AI Funding](<https://aifunding.me/insights/ai-agent-startup-investment-top-vcs-h2-2026>)
- [Tech Startups Are Fueling the Rise of Agent-Based AI—Here’s How – Data Science Society](<https://www.datasciencesociety.net/tech-startups-are-fueling-the-rise-of-agent-based-ai-heres-how>)
- [AI Agent Startups in 2026: The Companies Building the Next Generation of Autonomous Software](<https://www.bbntimes.com/public/technology/ai-agent-startups-in-2026-the-companies-building-the-next-generation-of-autonomous-software>)
- [Which AI agent startup is growing the fastest? – New Market Pitch](<https://newmarketpitch.com/blogs/news/agentic-ai-growing-startup>)
- [Top AI Agent Startups: 277 Companies (2026 List)](<https://startup.bid/startups/ai-agents>)
- [The Top 16 AI Agent Startups of 2025 +How to Launch Yours | DevSquad](<https://devsquad.com/blog/ai-agent-startups>)
- [Top 10 AI Agent Development Companies for Your Startup in 2026](<https://cadchain.com/tpost/top-agent-development-companies-for-startups>)

## Why four recommendations passed

The same multi-company listicle supplied all four excerpts. The parser treated lines under company headings as structured entries once it found a named declarative claim. With no corroboration requirement, the ranker accepted them as companies. The source supplied no official domains, dated maturity evidence, or verified company locations for these entries.

| Company | Saved evidence | Replay decision |
|---|---|---|
| Covariant | Names robots adapting in real-world environments. Offers limited technical context. | Awaiting identity corroboration. |
| Genius AI | Claims it is pushing the boundaries of AI without naming a concrete product or use case. | Rejected as promotional. |
| SenseTime | Mentions computer vision and deep learning but gives no specific product in the accepted excerpt. | Awaiting identity corroboration. |
| UiPath | Describes robotic process automation for repetitive tasks without listing evidence. | Awaiting identity corroboration. |

The saved records show these entries in the company shortlist with unknown maturity. The Emerging Products API group draws from product or developer project records. Their reported placement could not be reproduced from this snapshot. The old frontend put the Emerging Products disclosure directly before company cards without a company heading. The workspace now renders a headed Company recommendations section followed by a separately bordered Emerging Products section. The product rendering also filters conflicting IDs and company-type rows from stale responses.

## Offline replay outcome

The new-only replay found zero eligible companies. A separate replay against the existing library yielded 10 adjacent recommendations. Four were early-stage, four growing, and two had unknown maturity. The shortlist used five AI Post directory entries, three AI Post search results, and two AI Post funding entries. No eligible mature or exploratory recommendation filled those flexible targets in this replay.

## Reservation audit and budget split

The original Radar estimate added the UTF-8 prompt byte count, one-third of the serialized schema length, the output cap, and a 250-token buffer. The old ledger charged the greater of that estimate and the provider's reported total.

| Stage | Initially reserved | Confirmed provider total | Released in Radar | Accounted in Radar |
|---|---:|---:|---:|---:|
| Groq planning failure | 1,974 | Unavailable | 0 | 1,974 |
| Gemini plan rejected by local validation | 2,341 | 483 | 1,858 | 483 |
| Total | 4,315 | 483 known | 1,858 | 2,457 |

The replay reconciles usage from the saved outcomes. Both attempts still count. Historical runs without a proven origin count against the scheduled and combined ceilings. Scheduled and manual origins are persisted for new runs and survive checkpoint recovery. The shared Gemini and Groq ledgers retain their existing accounting.
