# 0006: Plans, prices and usage limits

Status: accepted (issue #306, prices decided by Ata on 2026-12-30)

## Context

The curated feed is scored once for everyone, so it costs the same however many people read it.
Snippets and readers' own sources cost AI tokens for each reader. The three plans and their
limits have been live since 2026-12-21 and can be edited on the admin board (`plans` table).
Payments are not built yet (#311, #312, #313 are parked); until then the admin gives out plans.

## Decision

| | Free | Gold | Diamond |
|---|---|---|---|
| Price a month (US, EU) | $0 | $3.99 | $9.99 |
| Price a month (Türkiye) | 0 | about 60% of the US price | about 60% of the US price |
| Outlets | the free list (16) | all | all |
| Snippet words a month | 100 | 1,000 | 5,000 |
| Own sources | 0 | 0 | 5 |

- **Own sources:** at most 20 stories a day are scored for each (`CUSTOM_SOURCE_DAILY_ARTICLES`,
  was 30). Stories over the cap wait for a later day.
- **At a limit:** snippet scoring stops until the first of the next month (UTC), and no source
  can be added over the limit. Nothing is charged beyond the plan.
- **Trial:** none. The free plan is the way to try the app.
- The exact lira and euro prices are the nearest store price points when payments are built.

## What a plan costs us

Estimates, to be checked against the admin board's measured costs before payments start. They use
the price list of December 2026 and three calls to each model per text (one per axis). Input is
what we measured on 23 to 26 December, about 2,500 tokens a call for Claude Haiku 5.5 and 1,400 for
Gemini 3.5 Flash-Lite. Output was not measured; 250 tokens a call is assumed.

| Text | Claude | Gemini | Total |
|---|---|---|---|
| One snippet, scored at once | $0.0011 | $0.0031 | about $0.0043 |
| One own-source story, scored in a batch (half price) | $0.0006 | $0.0016 | about $0.0021 |

| Plan, fully used | Snippets of 100 words | Own-source stories | AI cost a month |
|---|---|---|---|
| Free | 1 | 0 | under $0.01 |
| Gold | 10 | 0 | about $0.05 |
| Diamond | 50 | 5 × 20 × 30 = 3,000 | about $6.60 |

What we keep of $9.99 after 20% VAT and a 15% store fee is about $7.10, so a full Diamond plan
covers its AI cost in the US and the EU. At the Türkiye price we keep about $4.20, which covers
typical use but not a full plan. A source that several readers follow is scored once, which lowers
the cost for each.

## Consequences

- Cost is counted per call, not per word: a reader who scores many very short texts costs more
  than the table says. Watch the snippet cost on the admin board.
- The daily AI budget (`LLM_DAILY_BUDGET_USD`) still caps the total, whatever readers do.
- Look again when the models or their prices change, or when payments are built.
