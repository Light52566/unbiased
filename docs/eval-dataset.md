# Evaluation dataset format

`worker.eval` scores a labelled set with a registered scorer and writes a markdown report
(Refs #41). Run it from `services/worker`:

```sh
uv run python -m worker.eval --dataset tests/fixtures/eval/tiny.jsonl --scorer dummy
uv run python -m worker.eval --dataset <path> --scorer llm --output "$GITHUB_STEP_SUMMARY"
```

| Flag | Meaning |
|---|---|
| `--dataset` | JSONL file in the format below (required) |
| `--scorer` | `dummy` or `llm` (keys of `SCORERS` in `worker/eval.py`); `llm` needs `ANTHROPIC_API_KEY` |
| `--classifier` | instead of `--scorer`: a trained classifier's model directory ([classifier-training.md](classifier-training.md)) |
| `--test-fraction` | share of outlets held out for test, default `0.5` |
| `--output` | also append the report to this file, e.g. the workflow summary |
| `--concurrency` | scorer calls in flight at once, default `4`. The report is the same at any value |

To run it on GitHub, start the **Eval** workflow (`.github/workflows/eval.yml`) from the
Actions tab with a dataset path and a scorer. The report appears in the run summary.
`llm` uses the `ANTHROPIC_API_KEY` repository secret; the workflow never runs on push.

## Rows

One JSON object per line, UTF-8. Blank lines are skipped.

| Field | Type | Notes |
|---|---|---|
| `id` | string | optional; defaults to the line number. Shown in error messages |
| `text` | string | article text, in its own language (never translated) |
| `language` | string | BCP 47, e.g. `en`, `tr` |
| `country` | string | ISO 3166-1 alpha-2, e.g. `US`, `TR` (upper-cased on load) |
| `outlet` | string | stable outlet id; used for the held-out split |
| `labels` | object | gold score per axis, -1 to 1. Keys: `economic`, `social`, `government_alignment`. Leave an axis out or set it to `null` when the article has no gold label for it |

```json
{"id": "tr-1", "text": "Hükümet asgari ücrete yüzde 30 zam yaptı. …", "language": "tr", "country": "TR", "outlet": "ornek-gazete", "labels": {"economic": -0.2, "social": null, "government_alignment": -0.4}}
```

Gold labels use the same scale and sign as the scorer for that axis (see `docs/rubrics/`).
How to turn a reading of an article into a label: [eval-annotation-guide.md](eval-annotation-guide.md).
A model-labelled (silver) set in this format lives in [`data/eval/`](../data/eval/README.md).
A row that is malformed, uses an unknown axis or has a label outside [-1, 1] stops the run
with the file and line number.

## Outlet-held-out split

Outlets are sorted by a SHA-256 hash of their id and the first `--test-fraction` of them go to
the **test** set, the rest to **calibration**. An outlet is never in both, so the scorer is
not judged on outlets whose house style it was tuned on. With two or more outlets each side
gets at least one. The split is deterministic: the same dataset always gives the same split.

With a **single outlet** there is nothing to calibrate on: that outlet is the test set, the
linear map falls back to the identity, and calibrated MAE equals raw MAE. The run prints a
warning on stderr. Use at least two outlets for a meaningful calibrated MAE.

## Metrics

Each (row, axis) pair with a gold label is scored once. The report covers test outlets only,
per axis, for all rows and per `language` and `country`:

- **n**: labelled (row, axis) pairs in the group
- **Coverage**: share of them the scorer covered. Errors (`LLMScoreError`, broken score
  contract) and results with confidence 0 count as not covered
- **MAE**: mean absolute error of covered scores against gold
- **Calibrated MAE**: MAE after a linear map `gold ≈ a · score + b`, fitted per axis by least
  squares on the calibration outlets and clipped to [-1, 1]
- **Spearman**: rank correlation of covered scores with gold (ties get average ranks);
  `–` when either side is constant

Spearman and calibrated MAE show `–` for any group with fewer than 3 covered points
(`MIN_N` in `worker/eval.py`): with so few points they are noise.

Each labelled (row, axis) pair is one LLM call with `--scorer llm`, so mind the dataset size.
