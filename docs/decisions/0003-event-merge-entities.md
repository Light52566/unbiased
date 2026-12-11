# 0003: Named entities in the event merge stay heuristic

Status: accepted (issue #511, follow-up to #491 / PR #509)

## Context

The nightly event merge (`services/worker/src/worker/merge.py`) joins two open events
only when their centroids are close *and* their articles share at least
`EVENT_MERGE_MIN_SHARED_ENTITIES` (2) named entities. Entities come from a
language-agnostic heuristic: acronyms, capitalised words not at a sentence start, and
numbers, casefolded, accent-stripped and cut to a 4-character stem.

We asked whether a multilingual NER model would be more precise. The candidate was
spaCy `xx_ent_wiki_sm` 3.8.0 (WikiNER; PER/LOC/ORG/MISC), the only small multilingual
spaCy pipeline that covers English, Turkish and German.

## Method

`services/worker/scripts/ner_compare.py` runs the labelled sample
`tests/fixtures/embeddings/events_sample.json` (27 stories, 9 gold events; 10 en, 9 tr,
8 de) through `worker.event_eval.evaluate` with each extractor:

- `heuristic`: `article_entities`, as in production;
- `ner-whole`: NER spans, casefolded and accent-stripped;
- `ner-stem`: NER spans split into words and stemmed like the heuristic.

"False pairs" counts story pairs from different gold events that the merge put into one
event (pairs the cluster step already joined are not counted). Merge thresholds looser
than the configured 0.70 are only a stress test; the configured thresholds do not change.

## Results

Entity check alone, pairs with >= 2 shared entities:

| Extractor | same-event, cross-language | different-event, cross-language | same-event, same-language | different-event, same-language |
|---|---|---|---|---|
| heuristic | **23/28** | 0/214 | 2/2 | 6/107 |
| ner-whole | 3/28 | 0/214 | 0/2 | 0/107 |
| ner-stem | 12/28 | 0/214 | 0/2 | 4/107 |

Cluster then merge, events / AMI / false pairs (`EVENT_MERGE_MIN_SHARED_ENTITIES=2`):

| Cluster thr. | Merge thr. | heuristic | ner-whole | ner-stem |
|---|---|---|---|---|
| 0.70 (configured) | 0.70 (configured) | 9 / 1.000 / 0 | 9 / 1.000 / 0 | 9 / 1.000 / 0 |
| 0.80 (strict) | 0.70 (configured) | **9 / 1.000 / 0** | 15 / 0.740 / 0 | 11 / 0.896 / 0 |
| 0.80 | 0.60 | 7 / 0.823 / 31 | 14 / 0.680 / 6 | 9 / 0.746 / 21 |
| 0.80 | 0.50 | 6 / 0.760 / 40 | 14 / 0.680 / 6 | 9 / 0.746 / 21 |
| 0.80 | 0.40 | 6 / 0.760 / 40 | 13 / 0.609 / 16 | 9 / 0.746 / 21 |

At the strict cluster threshold the cluster step alone gives 15 events, AMI 0.740: NER
entities (`ner-whole`) let the merge repair none of the split events.

Runtime on the CI runner: heuristic 0.03 ms per article; NER 3.8 ms per article
(about 140x) plus 1.4 s to load the model, and a new dependency (spaCy + thinc + blis,
about 35 MB with the model).

Why NER loses here:

- It does not tag numbers (50%, 500 basis points, 5.1, 37.5 km, 523 to 46), which are
  the most reliable cross-language anchors in news.
- Spans differ across languages ("Central Bank of the Republic of Türkiye" vs
  "Türkiye Cumhuriyet Merkez Bankası"; "European Parliament" vs "EU-Parlament").
- On Turkish it keeps case suffixes ("Fenerbahçe'yi", "Süper Lig'de") and tags verbs
  and clauses as entities ("gösterdi", "AI Act 46'ya karşı 523 oyla onaylandı").

Its fewer false pairs at loose merge thresholds come from merging almost nothing, not
from precision: at the configured thresholds neither extractor makes a false merge.

## Decision

Keep the heuristic. NER is not clearly better on AMI or false merges at the configured
thresholds, is much worse on cross-language recall, and costs a dependency and two
orders of magnitude in runtime.

## Consequences

- No new worker dependency. `scripts/ner_compare.py` needs spaCy only for the run
  (`uv run --with ...`, see the script) and is not part of CI.
- `worker.event_eval.evaluate` takes an `entities` extractor and reports false-merge
  pairs, so another extractor can be compared the same way.
- Revisit if the sample grows to show heuristic false merges at the configured
  thresholds, or if a multilingual NER model tags numbers and Turkish morphology well.
