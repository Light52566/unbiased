# 0001: How articles are deduplicated

Status: accepted (issue #192, follow-up to the PR #190 review)

## Context

`articles` is unique on canonical `url` and on `content_hash`. Before this decision,
an article stored without full text (summary-only source, robots.txt block, 404,
retries used up) was hashed as `sha256(title + summary)`. That hash had two problems:

- It was unique across all sources, so two outlets with the same headline and blurb
  (common with wire copy and short agency items) collapsed into one article, even
  though nothing showed they were the same page.
- When full text arrived later for the same page, its text hash differed. If the
  canonical URL also differed from the feed URL, the page was stored a second time.

## Decision

**Hash inputs** (`services/worker/src/worker/extract.py`):

| Article | `content_hash` |
|---|---|
| Has full text | `content_hash(text)`: sha256 of the normalised body text |
| No text | `summary_hash`: sha256 of `"summary-only\n" + source_id + "\n" + title + "\n" + summary`, normalised the same way |

Normalisation (NFKC, case folding, Turkish dotted/dotless i, whitespace) is the same
for both.

**Uniqueness scope.** The single unique index on `content_hash` stays.
- Text hashes dedupe **across sources**: a syndicated story is one article.
- Summary hashes contain the source id, so they only dedupe **within one source**
  (e.g. the same item under two URLs in one feed). The `summary-only` prefix keeps
  them in their own namespace, so a summary hash cannot equal a text hash.
- Canonical URL stays unique everywhere, as before.

**Upgrade when full text arrives.** When an article with text is added, the store
first looks for a text-less article **from the same source** with the same canonical
URL, or with the `summary_hash` of the new article (this covers a page whose canonical
URL differs from its feed URL). If found, that row is updated in place: `text`,
`content_hash` and `language` are replaced and `url`, title, summary and ids are kept.
No second row is created, and the extractor reports it as a duplicate.

The upgrade is skipped, and the row stays text-less, when:
- the source is summary-only (its text is never stored), or
- another article already has that text hash (the text is a duplicate of another
  outlet's article; normal duplicate handling applies).

Text-less articles from *other* sources are never upgraded.

Embeddings are not cleared on upgrade: the embed input is title + summary, and the
text is only used when there is no summary.

## Consequences

- Coverage of the same event by several outlets with only summaries is now stored
  once per outlet. Grouping it is the job of event clustering, not dedupe.
- Rows stored before this change keep their old global title+summary hash. The index
  does not change, so no migration is needed. Those rows are still matched by URL, and
  new text-less articles cannot collide with them because of the prefix.
