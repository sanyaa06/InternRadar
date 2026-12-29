# December 28 Daily Radar replay

Replay used a temporary copy of the SQLite database, saved company evidence, and stored web excerpts. It made no provider calls and did not write to the original database.

## Original diagnostics

The initial 08:02 UTC scan ran “early stage startups” in the AI Post catalog, and “early stage startups” plus “stage startups” through Tavily. Channel totals before the shared processing cap were 8 catalog search candidates, 4 funding RSS candidates, 11 directory candidates, 0 eligible Show HN candidates, and 4 Tavily candidates. Tavily rejected 6 hits. Across all channels, 15 records were processed and six were newly created. Four of those six bore invalid labels (Frequently Asked Questions, Finally, This, and An early stage startup). The other two were Composio and Chaotix.AI. The FAQ record was the only new record on the shortlist. The original scan consumed two Tavily credits and zero AI requests.

The 08:42 UTC Eco graph checkpoint contained one retrieval round, the Early-stage startups theme, no planned web queries, and no live executed queries. Catalog search and Tavily both reused “early stage startups” from cache. The scan recorded five cache hits, 15 duplicates, 15 existing matches, and zero new records. The cached web channel reported four rejected hits, nine candidate rejections, and six leads awaiting verification. It spent zero additional credits. The two credits displayed in Radar were cumulative for the day.

No technical profile row was present in the saved database. The only persisted shortlist date was December 28. Same-day refreshes overwrote that day's shortlist, and cooldown lookup excluded the current date. There were no independent snapshots for comparing earlier same-day lists, although the graph diagnostics each recorded eight recommendations.

## Ranking and identity

The saved local ranking scores were 37 for Isomorph AI, 20 for Vodex, and 15 for the other six recommendations. Technical relevance was zero for all eight. Location was unavailable, and the six equal scores came solely from the stage/team-size component. The startup preference and recently discovered eligibility admitted the FAQ entry.

The source was an AngelMatch article explaining startup stages. The extraction code treated the heading plus a description containing startup terms as a structured company entry, and picked “pre-seed” from the paragraph. The category classifier then assigned Startup. The identity gate expected attached evidence and therefore accepted the generic article excerpt.

## Results

| Metric | Stored shortlist | Corrected initial replay | Corrected same-day refresh |
| --- | ---: | ---: | ---: |
| Recommendations | 8 | 7 | 0 |
| Invalid entries | 1 | 0 | 0 |
| Newly discovered verified companies on shortlist | 0 | 0 | 0 |
| Overlap with stored shortlist | 8 | 7 | 0 |
| Distinct primary sources | 4 | 3 | 0 |
| Tavily credits for operation | 2 in the initial live scan | 0 | 0 |

The seven valid replays were Isomorph AI, Vodex, Aivar, Arrowhead AI, BiteSpeed, Aignosis, and Blend. Their provenance was AI Post directory (4), catalog search (2), and funding RSS (1). Saved Tavily excerpts yielded no additional verified candidates. No other company in the saved pool satisfied same-day refresh eligibility and novelty. The no-profile plan rotated to grant recipients, emerging engineering teams, and bootstrapped software. Those themes were planned only during replay. Synthetic profiles cover personalized rotation in tests.

The library audit flagged four clear invalid labels, one platform record (GitHub), and two web-only records (GlobalBees and Gram Power) without sufficient company-specific evidence in the saved snapshot. Quarantine retains the original records and linked data for review. The two web-only records were not classified as fabricated companies.
