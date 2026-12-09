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

## Versioning

`CountryAnchors.digest` is the sha256 of the file. A scorer that injects anchors must
treat a changed digest like any other change to how it scores and bump its `scorer_version`.
Old scores are never overwritten.

## Coverage (launch regions)

| Country | Planned source | Status |
| --- | --- | --- |
| BE, DE, ES, FR, IT, PL | Chapel Hill Expert Survey (Europe) | to fill |
| US | Manifesto Project (CHES Europe does not cover the US) | to fill |
| TR | CHES (check the latest wave still includes Türkiye), else Manifesto Project | to confirm; if neither covers it, `expert_panel: true` |

`pytest` validates every file in this directory (`tests/test_anchors.py`).
