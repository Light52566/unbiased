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

**Assignment (worker, follow-up issue)**: a fixed, curated topic list is seeded with `en`
and `tr` labels. The worker assigns topics after the embed step by comparing the article's
multilingual embedding (BGE-M3) with an embedding of each topic's labels and descriptions
in every language, keeping topics above a similarity threshold. This needs no paid LLM, works
the same for any article language, and runs in CI. The assigner is versioned in
`assigned_by`. Topics are not bias scores, so re-tagging replaces an article's rows instead
of keeping history; `assigned_by` shows which assigner wrote each row.

## Consequences

- The topic filter ships now; it matches nothing until the worker (or a manual seed) writes
  `article_topics` rows.
- Adding a topic is a data change (insert a row with its labels), not a schema change.
- Changing the assigner means bumping its version in `assigned_by`.
