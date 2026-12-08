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

## Prior ratings are optional

`prior_ratings` holds ratings from Media Bias/Fact Check, AllSides and similar raters
(decision in #132). It is optional by design:

- Leave it out (or `[]`) when no rater covers the outlet, or when you cannot cite the
  rating. Most non-US outlets have none.
- Every entry needs the rating page `url` and the date you actually read it (`retrieved`).
  Never guess a label or a date; open the page.
- Copy the rater's `label` verbatim. Only set `axis` when the rating clearly speaks to one
  of our axes.
- **Every consumer must treat a missing rating as a neutral prior.** The source-prior scorer
  and anything else that reads `sources.prior_ratings` must work when the list is empty for
  one source or for all of them. Deleting every `prior_ratings` entry, for example if a
  rater's licence changes, must leave the app working, just with neutral priors. Re-running
  the seed clears ratings that were removed from the YAML.

## Checks

- `pnpm --filter @unbiased/db sources:validate` validates every file. It also runs in the
  `@unbiased/db` lint step, so CI fails with messages like
  `tr.yaml: .sources[3].language: Expected a BCP 47 language tag, e.g. "en", "tr" or "pt-BR"`.
- `pnpm --filter @unbiased/db seed` upserts every entry into `sources` (with `is_curated = true`),
  matched on `homepage`. You can run it again safely.
- `pnpm --filter @unbiased/db sources:check-feeds` fetches every `feed_url` and prints a table:
  ok, redirected (update the URL to the final one), not a feed, or failed. Agent sandboxes
  can't reach news sites, so run the **Check feeds** workflow (Actions tab, weekly and on
  demand) and read its job summary instead. Tick **on_beta_pc** to run it from the home beta PC,
  for sites that block cloud servers (main branch only).
