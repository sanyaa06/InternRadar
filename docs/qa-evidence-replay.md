# QA evidence replay

The replay used a temporary copy of the discovery database. It issued no new Tavily, AI, or official-page requests. Browser capture records and the authenticated LinkedIn DOM were unavailable to the replay.

## Saved contact runs

| Company | Executed queries in the reported run | Tavily and contacts | Relevant saved results |
|---|---|---|---|
| TensorTonic | Official website product company founders. Founders CTO engineering leadership recruiters careers professional profiles. Technical co-founder CTO founder engineering lead. Founder engineering team contact. | Four live credits across two runs. The second run reused two cached queries and displayed two contacts before deduplication. | The careers pages and the author page were present. Both contact rows cited the same author page and founder role. The corrected view consolidates them into one contact while retaining both records. The saved rows supply neither a profile URL nor an email. |
| IBM | Official website product company founders. Founders CTO engineering leadership recruiters careers professional profiles. Technical co-founder CTO founder engineering lead. Founder engineering team contact. | Four live credits, 23 distinct sources checked, zero contacts. | A careers subdomain and corporate history page were present. Several results covered historical founders or unrelated leadership. The saved canonical company name is IBM. The source of the reported “BM” display could not be established from the backend record. |
| FreechargeBiz | Official website product company founders. Founders CTO engineering leadership recruiters careers professional profiles. | One live credit plus one cached query, zero contacts. | A branded About URL and careers subdomain were present. Separate Freecharge results are identity leads and cannot independently establish a parent or legal relationship. |

All queries began with the quoted company name. The previous resolver required a root URL, an exact branded title, and corroboration from a topic or separate source. That excluded the saved deep links before page checks. The new resolver treats observed branded hosts as candidates and checks bounded official pages before accepting them. Offline, the cached results yielded TensorTonic, IBM, and FreechargeBiz domain leads. No official page was verified during this replay.

The saved FreechargeBiz description was the hiring-drive headline. The new snapshot treats it as a captured hiring signal and keeps it out of product and overview claims. Without new evidence, current vacancy status and the original author's professional profile remain unverified. The original web-grounding warning prevented the source lease from being written and could make a partial report appear immediately stale. The current freshness check uses the completed report timestamp and the current stored evidence and approved excerpt hashes. Older reports can still require refresh when their evidence classification changes.

## December 29 Daily Radar ledger

Two Gemini planning responses reported 512 and 583 tokens. Two Groq evaluation attempts returned HTTP 400 with `json_validate_failed`. The persisted errors contained neither provider token totals nor finish reasons. Their 4,775 and 3,128 reservations remain held. The replay confirms four counted manual attempts, 1,095 reported tokens, 4,382 released tokens from the Gemini reservations, and 7,903 tokens held across the uncertain outcomes.

Groq evaluation now uses a smaller JSON-object batch with local row validation. The response adapter extracts provider usage before accessing generated content. No repair requests were added.
