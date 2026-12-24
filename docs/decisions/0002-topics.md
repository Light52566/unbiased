# 0002: Topic storage and the topic filter

Status: accepted (#392)

## Context

Requirement 6 lets readers filter by topic. Articles arrive in many languages (US, EU,
Türkiye at launch), so a topic must mean the same thing whether the article is English,
Turkish or German, and readers must see its name in their UI language.

## Decision

**Storage** (`packages/db`, migration `0012_topics`):

- `topics(id text primary key, name jsonb, created_at)`. `id` is a language-neutral
  lower-case ASCII slug (`economy`, `climate-energy`; `TopicIdSchema` in
  `@unbiased/shared`, checked by `topics_id_check`). `name` is `LocalizedText`, one label per
  UI locale with English required, the same shape as `bias_axes.name`.
- `article_topics(article_id, topic_id, assigned_by, confidence, created_at)`, primary key
  `(article_id, topic_id)`. An article may have several topics. `assigned_by` records the
  assigner and its version (`topic-embed@1.0.0`).
- Index `article_topics_topic_article_idx (topic_id, article_id)` serves the filter's
  `exists (… where article_id = a.id and topic_id = any(…))` probe; the primary key serves
  lookups by article.
- Topics link to articles, not events. An event's topics are the union of its articles'
  topics, so no second link table has to be kept in sync.

**Filter**: `Filter.topics` is a non-empty list of topic ids. An article matches when it
has at least one of them (OR); the field combines with every other Filter field by AND.
`GET /feed` takes it as `topics=economy,migration`. Clients send ids, never labels.

**Topics**: the ten reader-facing categories in `CATEGORIES` (`packages/shared/src/topic.ts`),
a short form of the IPTC Media Topics top level, seeded with `en` and `tr` labels.

**Assignment** (`worker.categorise`, #461; replaces the embedding plan first written here).
An article gets up to two categories from two free signals:

1. The outlet's own section: its URL, else its feed categories, matched against the section
   names in `data/topics/categories.yaml` (`topic-section@…`).
2. Without one, the categories most categorised articles of its event have (`topic-event@…`,
   with their share as `confidence`).

Articles with neither stay uncategorised. Other assigners write their own rows and rank
between the two: an LLM, then a fine-tuned classifier for stories without a section that no
LLM read. The LLM scorers name categories in their scoring answer, and the score step stores
those that more than half of an article's answers agree on (`topic-llm@…`, #855). They take only articles with no rows or only `topic-event` ones, and
upsert over the latter; the category step then steps back and lets their rows vote.

In a survey of 1,583 live feed items from 28 launch outlets (2026-12-24), the section alone
categorised 53%. The original plan compared BGE-M3 vectors with vectors of the topic labels;
that needs a similarity threshold tuned on labelled articles, which we don't have, while an
outlet's section is its editors' own choice.

The first run after a worker start covers every stored article (the backfill), later runs the
last 14 days.

Topics are not bias scores, so re-tagging replaces an article's rows instead of keeping
history; `assigned_by` shows which assigner wrote each row.

## Consequences

- Adding a topic means adding it to `CATEGORIES` and `categories.yaml`; no schema change.
- Changing the assigner or its terms means bumping its version in `assigned_by`.
