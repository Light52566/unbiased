# Silver evaluation set (`silver-v1`)

`silver-v1.jsonl` is 302 news excerpts from 29 outlets in the seven launch countries, each
labelled on the three bias axes. It is **silver, not gold**: every label was written by a
model (Claude Opus 5.5), not by a person, and no second labeller checked it. Use it to
compare scorer versions and catch regressions, not as ground truth. Keep it apart from any
human-labelled set: do not merge the two or report their numbers as one.

## Why silver

The production scorer is also a Claude model. A Claude labeller and a Claude scorer can share
blind spots, so agreement between them overstates real accuracy. A human gold set with
inter-annotator agreement (#43, #44) is still needed. This set gives a few hundred labelled
rows now, across languages and outlets, so that changes to the scorer can be measured before
that exists.

## How it was made

1. **Outlets.** [`outlets.yaml`](outlets.yaml) lists 29 outlets: agencies (Anadolu, ANKA,
   ANSA), public broadcasters and the main dailies of each launch country, spread across
   political leanings. No leaning is recorded in the file, on purpose: labels come from the
   text only. BirGün blocks automated access, so Medyascope stands in for it.
2. **Collection.** [`services/worker/scripts/eval_candidates.py`](../../services/worker/scripts/eval_candidates.py)
   reads each outlet's RSS or news sitemap, keeps items from the last 60 days, respects
   robots.txt and builds an excerpt: the headline plus whole sentences of the lead, at most
   120 words. When a feed has no usable summary it reads the lead from the article page.
   Collected on 2026-12-10 (articles dated 2026-11-30 to 2026-12-10).
3. **Selection.** From about 1,200 candidates, rows were kept when the excerpt engages at
   least one axis. Crime briefs, sport, weather and recipes were mostly skipped: they would
   carry no label.
4. **Labelling.** Each row was labelled by hand by Claude Opus 5.5, following
   [`docs/eval-annotation-guide.md`](../../docs/eval-annotation-guide.md), which turns the
   [rubrics](../../docs/rubrics/) into a step scale (0, ±0.2, ±0.4 … ±1.0) and says when an
   axis is `null`. The labeller did not see the scorer's prompt or its scores. Government
   alignment uses the governments in office on 2026-12-10 (listed in the guide).

## Copyright

Only the headline, a lead of at most 120 words and the link are stored. The full article
stays with the publisher; follow `url` to read it.

## Fields

Rows use the [eval dataset format](../../docs/eval-dataset.md) (`id`, `text`, `language`,
`country`, `outlet`, `labels`). The harness ignores the extra fields:

| Field | Meaning |
|---|---|
| `url`, `title`, `published` | where the excerpt comes from |
| `excerpt_source` | `feed` (lead from the RSS summary) or `page` (lead read from the article page) |
| `rationale` | one sentence naming the cue behind the labels |
| `label_confidence` | `high`, `medium` or `low`: how clearly the excerpt supports the labels |
| `labeller` | `{"kind": "model", "model": "claude-opus-5-5", ...}`: who labelled the row, by which guide, when |
| `set` | `silver-v1` |

## What is in it

| Country | Rows | Outlets | economic | social | government_alignment |
|---|---:|---:|---:|---:|---:|
| TR | 120 | 10 | 35 | 29 | 100 |
| DE | 43 | 4 | 10 | 22 | 14 |
| IT | 42 | 4 | 11 | 8 | 29 |
| ES | 38 | 4 | 16 | 7 | 21 |
| FR | 37 | 3 | 24 | 12 | 14 |
| PL | 20 | 3 | 4 | 6 | 13 |
| BE | 2 | 1 | 0 | 2 | 0 |
| **All** | **302** | **29** | **100** | **86** | **191** |

Languages: Turkish 110, German 43, Italian 42, Spanish 38, French 37, Polish 20, English 12
(Anadolu's English service and Politico Europe).

Known limits:

- **Small per-country slices.** Poland and Belgium are thin; Belgium has one outlet
  (Politico Europe, mostly EU-level stories, where government alignment is `null`).
- **Skewed social and economic labels.** Social labels lean libertarian (58 negative,
  18 positive) and economic labels lean left (38 negative, 18 positive). That reflects which
  stories took a side in a ten-day window, dominated by the AfD's first state government and
  budget fights; it is not a balanced sample of the axes.
- **Excerpts, not articles.** A headline and lead rarely justify more than ±0.4, so most
  labels sit between -0.6 and 0.6.
- **Mostly medium or low confidence** (177 medium, 119 low, 6 high). Filter on
  `label_confidence` for a stricter subset.
- **One window of news.** Ten days in December 2026; the government table in the guide
  will go out of date.

## Running the eval

From `services/worker`:

```sh
uv run python -m worker.eval --dataset ../../data/eval/silver-v1.jsonl --scorer dummy
uv run python -m worker.eval --dataset ../../data/eval/silver-v1.jsonl --scorer llm
```

Or start the **Eval** workflow with dataset `../../data/eval/silver-v1.jsonl`. With `llm`,
each labelled (row, axis) pair is one scorer call: 377 calls for the whole set.
