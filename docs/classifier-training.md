# Training the bias classifier on Kaggle

Phase 5 replaces most LLM scoring with a small encoder that predicts all three axes at
once (#57, #58). The LLM judges' scores are the training targets. Training runs on a free
Kaggle GPU notebook (about 30 GPU hours a week); inference will run on CPU in the worker
(a separate issue). This page covers one training run, from export to a model in the stack.

## 1. Export the training set (beta PC)

From `services/worker`, with `DATABASE_URL` pointing at the beta database:

```sh
uv run python scripts/export_training_set.py --out /tmp/unbiased-train/train.jsonl \
    --min-confidence 0.3 --exclude ../../data/eval/silver-v1.jsonl
```

| Flag | Meaning |
|---|---|
| `--out` | JSONL file to write (required) |
| `--languages` | only these languages, e.g. `--languages tr en` (default: all) |
| `--min-confidence` | drop judge scores below this confidence (default `0`, which keeps all but confidence-0 rows) |
| `--exclude` | eval sets (JSONL) or id lists (one per line). Articles matching an `id` or `url` are left out, so the model is never trained on rows it is evaluated on |
| `--database-url` | overrides `DATABASE_URL` |

Each row is in the [eval dataset format](eval-dataset.md) plus `weights`:

- `text`: title and body exactly as the scorers read them (`score_text`), in the original language
- `outlet`: the source id, used to hold out whole outlets
- `labels[axis]`: confidence-weighted mean of the `llm-rubric@*` and `gemini-rubric@*`
  scores; only the newest row per judge counts. `null` when no judge scored the axis
- `weights[axis]`: the judges' mean confidence, used as the loss weight

Then copy the training script next to the data, so one upload holds everything:

```sh
cp training/train_classifier.py /tmp/unbiased-train/
```

## 2. Upload it as a **private** Kaggle dataset

The export contains full publisher article text. It must **never** be public: Kaggle
datasets are public unless you choose otherwise, and publishing the text would infringe
the publishers' copyright.

1. kaggle.com → **Datasets** → **New Dataset**.
2. Drop both files from `/tmp/unbiased-train/`, title it e.g. `unbiased-train-2026-12`.
3. Set **Visibility: Private** before you press **Create**. Check it again on the dataset
   page (Settings → Sharing). Do not add collaborators outside the team.

The CLI works too: `kaggle datasets create -p /tmp/unbiased-train` creates a private
dataset. Never pass `--public`.

## 3. Run the notebook

1. **Code** → **New Notebook**. In the side panel: **Add Input** → your dataset;
   **Accelerator** → GPU (T4 or P100); **Internet** → on (to download the encoder).
2. One cell:

   ```python
   !pip install -q onnx onnxruntime
   !python /kaggle/input/unbiased-train-2026-12/train_classifier.py \
       --data /kaggle/input/unbiased-train-2026-12/train.jsonl \
       --out /kaggle/working/model --encoder xlmr
   ```

   torch and transformers come with the Kaggle image. Use `--encoder berturk` (with
   `--languages tr`) for a Turkish-only model; any Hugging Face model id also works.
   Other flags: `--epochs` (3), `--batch-size` (16), `--lr` (2e-5), `--max-length` (512),
   `--test-fraction` (0.2), `--seed` (13). Lower `--batch-size` if the GPU runs out of memory.
3. **Save Version** → **Save & Run All (Commit)** so the run continues when you close the tab.

Outlets are split with the same SHA-256 hash split as `worker.eval`: the test outlets are
never trained on. The script prints per-axis MAE and Spearman on them at the end.

## 4. Download the model into the stack

`/kaggle/working/model/` holds:

| File | What |
|---|---|
| `model.onnx` | int8 ONNX (dynamic quantisation); inputs `input_ids`, `attention_mask`, output `scores` (batch × 3, in [-1, 1], axis order as in `model.json`) |
| tokenizer files | `tokenizer.json`, `tokenizer_config.json`, … from `save_pretrained` |
| `model.json` | `version`, `encoder`, `axes`, `languages`, `n_train`, `n_test`, `test_outlets`, `config` and `metrics` (per axis, overall and per language) |

From the notebook's **Output** tab download the `model` folder (or
`kaggle kernels output <user>/<notebook> -p /tmp/model`), then put it on the beta PC under
`data/models/<version>/`, where `<version>` is the `version` in `model.json`. Keep old
versions: scores are versioned and never overwritten. Model files are large and contain
no publisher text, but do not commit them; serving and enabling the model in the blend are
separate issues.

Compare `metrics` with the LLM's numbers from `worker.eval` on the same held-out outlets
before using a model.
