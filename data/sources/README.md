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
    feed_url: https://daily.example.com/feed.xml # RSS/Atom, a Google News sitemap (see below), or null; unique across all files
    kind: newspaper # newspaper | magazine | broadcaster | public_broadcaster | state_media | news_agency | digital
    country: US # must match the file name
    language: en # BCP 47 tag of the publishing language (en, tr, pt-BR, …)
    owner: Example Holdings # name of the owning entity, or null when unknown; context such as "state-owned" goes in a comment
    free_plan: false # optional; true = free readers get it from the first seed; later the admin board decides
    summary_only: false # optional; true = store only the feed's title and summary, never full text
    article_path: null # optional; for a plain sitemap feed_url (no RSS, no news sitemap): only URLs containing this path, e.g. /haber/, are articles; titles come from the pages
    previous_homepages: [] # optional; old homepages of this outlet, see "Changing an outlet's homepage"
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

## News sitemaps (outlets with no RSS)

When an outlet has no public RSS/Atom feed, `feed_url` may point at its
[Google News sitemap](https://developers.google.com/search/docs/crawling-indexing/sitemaps/news-sitemap)
(`<urlset>` with `news:news` entries) or a sitemap index listing them. The worker's fetch step
detects the format by content (`services/worker/src/worker/sitemap.py`):

- Each `<url>` with a `news:title` becomes an item (no summary; the extract step fetches the page).
  `news:language` overrides the source's `language`; `news:publication_date` (or `lastmod`) sets the date.
- From an index, the first 3 child sitemaps are read. A child must be on the index's host and pass
  robots.txt and the private-address guard on every redirect hop; failing children are skipped.
- Pages without `news:news` are ignored, so a plain site sitemap yields nothing.

Find an outlet's sitemaps in the `Sitemap:` lines of its `robots.txt`.

### Decision: AP and Reuters (#131, maintainer, 2026-12-08)

Neither publishes an official public RSS feed. We read their **public news sitemaps**; no paid
licence (AP Media API, Reuters Connect) for now. An outlet is dropped only if its sitemap route
does not work (check the **Check feeds** workflow summary).

| Outlet           | Sitemap tried                                                                  | Result (#271)  |
| ---------------- | ------------------------------------------------------------------------------ | -------------- |
| Associated Press | `https://apnews.com/news-sitemap-content.xml`                                  | HTTP 403, off  |
| Reuters          | `https://www.reuters.com/arc/outboundfeeds/news-sitemap-index/?outputType=xml` | HTTP 401, off  |

Both refuse GitHub runners and refused the home connection of the PC that hosted the beta until
2026-12-27 (Check feeds run
[48345198227](https://github.com/Light52566/unbiased/actions/runs/48345198227), run on that PC), so
per the decision above their `feed_url` is `null`. Bringing them back needs a licence or another
public route.

Licensing: both sites' terms forbid republishing their content without a licence. Both entries
have `summary_only: true`, so Unbiased stores only titles and links for them and never fetches or
republishes wire copy. Storing article text would need a licence (AP Media API, Reuters Connect).

## Checks

- `pnpm --filter @unbiased/db sources:validate` validates every file. It also runs in the
  `@unbiased/db` lint step, so CI fails with messages like
  `tr.yaml: .sources[3].language: Expected a BCP 47 language tag, e.g. "en", "tr" or "pt-BR"`.
- `pnpm --filter @unbiased/db seed` upserts every entry into `sources` (with `is_curated = true`),
  matched on `homepage`. You can run it again safely. Feed URLs are unique in the database: if a
  curated entry's `feed_url` is already held by another row (a source a user added, or a curated
  row whose entry moved or was removed), **the curated entry wins**. The other row keeps its id,
  articles and scores, but its `feed_url` is cleared, and the seed prints
  `cleared feed_url <feed> on <homepage>`. This is the same rule migration 0006 used.
- **Changing an outlet's homepage** (a rebrand or a new domain): set the new `homepage` and add
  the old one to `previous_homepages`. On the next seed the row at the old homepage is moved to
  the new one, keeping its id, articles and scores. If a row with the new homepage already exists
  (the seed ran before `previous_homepages` was added), the old row's articles and raw items are
  moved onto it and the old row is deleted, so one row is left. The seed prints
  `moved|merged source <old> into <new>`. Keep the old homepage listed until every database has
  been re-seeded. A previous homepage may not be any entry's current homepage, nor appear twice.
  Without `previous_homepages`, changing `homepage` adds a new row and leaves the old one behind.
- `pnpm --filter @unbiased/db sources:check-feeds` fetches every `feed_url` and prints a table:
  ok, redirected (update the URL to the final one), empty (a feed with no items), not a feed,
  or failed. Agent sandboxes
  can't reach news sites, so run the **Check feeds** workflow (Actions tab, weekly and on
  demand) and read its job summary instead. Tick **on_beta_server** to run it from the beta server,
  for sites that only block GitHub's runners (main branch only).
