# Curated source lists

One file per country, named after its lower-case ISO 3166-1 alpha-2 code
(`us.yaml`, `tr.yaml`, `de.yaml`, …). Adding a country should mostly mean adding a file here.

`schema.json` describes the format. It is generated from `packages/db/src/source-list.ts`,
so do not edit it by hand. Run `pnpm --filter @unbiased/db sources:schema` after changing the zod schema.

```yaml
# yaml-language-server: $schema=./schema.json
sources:
  - name: Example Daily # display name of this edition
    homepage: https://daily.example.com/ # unique across all files; the seed matches on it
    feed_url: https://daily.example.com/feed.xml # RSS/Atom, or null
    kind: newspaper # newspaper | magazine | broadcaster | public_broadcaster | state_media | news_agency | digital
    country: US # must match the file name
    language: en # BCP 47 tag of the publishing language (en, tr, pt-BR, …)
    owner: Example Holdings # owner or owning group, or null when unknown
    summary_only: false # optional; true = store only the feed's title and summary, never full text
    prior_ratings: # optional; existing third-party ratings, always with where they came from
      - rater: Media Bias/Fact Check
        label: Left-Center # the rater's own label, verbatim
        axis: economic # optional: economic | social | government_alignment
        url: https://example.org/rating-page
        retrieved: 2026-12-01
```

List each language edition of an outlet as its own entry with its own `homepage` and `language`.

## Checks

- `pnpm --filter @unbiased/db sources:validate` validates every file. It also runs in the
  `@unbiased/db` lint step, so CI fails with messages like
  `tr.yaml: .sources[3].language: Expected a BCP 47 language tag, e.g. "en", "tr" or "pt-BR"`.
- `pnpm --filter @unbiased/db seed` upserts every entry into `sources` (with `is_curated = true`),
  matched on `homepage`. You can run it again safely.
- `pnpm --filter @unbiased/db sources:check-feeds` fetches every `feed_url` and prints a table:
  ok, redirected (update the URL to the final one), not a feed, or failed. Agent sandboxes
  can't reach news sites, so run the **Check feeds** workflow (Actions tab, weekly and on
  demand) and read its job summary instead.
