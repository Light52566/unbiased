# Country scale anchors

The centre is different in every country, so each country's economic and social scale is
anchored on its own main parties (bias research, "Country anchors"). One file per country,
named after its lower-case ISO 3166-1 alpha-2 code (`us.yaml`, `tr.yaml`, `de.yaml`, …).

The worker loads them with `worker.anchors.load_anchors` and `anchors_prompt(country, axis)`
renders the block the LLM rubric prompt injects. A country with no file still gets scored on
the general scale, and the prompt tells the model to lower its confidence.

```yaml
country: DE # must match the file name
expert_panel: false # true when no dataset covers the country; parties may then be empty
note: null # optional free text, e.g. why an expert panel is needed
sources:
  - id: ches-2024 # referenced by parties[].source
    name: Chapel Hill Expert Survey 2024
    url: https://www.chesdata.eu/ # the dataset page you actually read
    retrieved: 2026-12-01 # the date you read it
    scale: [0, 10] # the dataset's own scale: low = left / libertarian, high = right / authoritarian
parties:
  - name: Sozialdemokratische Partei Deutschlands # name in the country's language
    abbrev: SPD
    economic: 0.0 # raw value from the dataset, verbatim (CHES `lrecon`); null if not rated
    social: 0.0 # raw value from the dataset, verbatim (CHES `galtan`); null if not rated
    source: ches-2024
```

(The numbers above are placeholders for the format only.)

## Rules

- **Copy positions verbatim from a cited dataset.** Never estimate a position or type one
  from memory. The loader maps each source's `scale` linearly onto our -1..1 axes.
- Use the dataset's direction as-is only if low = left (economic) and low = libertarian (social).
  CHES `lrecon` and `galtan` (0 to 10) already work that way. Manifesto Project `rile`
  (-100 to 100) is a general left-right score, so use it for `economic` only.
- List the parties that won seats in the last national election, at least.
- If no dataset covers a country, set `expert_panel: true` and explain in `note`.
- `government_alignment` has no party anchors: it is relative to whoever governs.

## Filling a file from a dataset CSV

Don't type numbers by hand. Download the dataset CSV yourself, then run
`services/worker/scripts/anchors_from_csv.py`. It needs no network access and writes or
updates `data/anchors/<cc>.yaml`:

```sh
cd services/worker
# CHES Europe, party-level file: lrecon → economic, galtan → social, scale [0, 10]
uv run python scripts/anchors_from_csv.py ches ~/Downloads/CHES_2024_final_v2.csv \
  --country TR --source-id ches-2024 --source-name "Chapel Hill Expert Survey 2024" \
  --url https://www.chesdata.eu/ --retrieved 2026-12-10
# Manifesto Project MPDataset: rile → economic, social null, scale [-100, 100],
# using each party's latest election (edate)
uv run python scripts/anchors_from_csv.py manifesto ~/Downloads/MPDataset_MPDS2025a.csv \
  --country US --source-id manifesto-2025a --url https://manifesto-project.wzb.eu/ \
  --retrieved 2026-12-10
```

- `--country` is the ISO alpha-2 code. The script maps it to the dataset's own code:
  CHES numeric `country` (BE 1, DE 3, ES 5, FR 6, IT 8, PL 26, TR 34) or the Manifesto
  `countryname` (`CHES_COUNTRIES` and `MANIFESTO_COUNTRIES` in the script). A country with no
  mapping, or no rows in the CSV, exits non-zero. Add a mapping only after checking the code
  in the file.
- Values are written exactly as they appear in the CSV (e.g. `.80000001`). Parties with no
  position on either axis are skipped and listed on stderr.
- CHES has no full party names, so `name` starts as the abbreviation (`party`). Replace it
  with the name in the country's language; a later refresh with the same `--source-id`
  keeps your name.
- Re-running with the same `--source-id` replaces that source and its parties and keeps
  every other source. YAML comments are not kept.
- The output is validated against the same rules as `load_anchors` before it is written.
- `seat` is not used to filter: delete parties without seats by hand if you want them gone.

## Versioning

`CountryAnchors.digest` is the sha256 of the file. A scorer that injects anchors must
treat a changed digest like any other change to how it scores and bump its `scorer_version`.
Old scores are never overwritten.

## Coverage (launch regions)

| Country | Planned source | Status |
| --- | --- | --- |
| BE, DE, ES, FR, IT, PL | Chapel Hill Expert Survey 2024 (`CHES_2024_final_v2.csv`) | filled (#358) |
| TR | Chapel Hill Expert Survey 2024; the 2024 wave covers Türkiye (CHES code 34, 2023 election) | filled (#358) |
| US | Manifesto Project (CHES Europe does not cover the US) | #467: needs the MPDataset CSV. Until then US articles are scored on the general scale |

Party `name` is still the CHES abbreviation; replace it with the full name in the country's
language when convenient (a refresh keeps it).

`pytest` validates every file in this directory (`tests/test_anchors.py`).
