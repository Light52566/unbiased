# Training the bias classifiers on Kaggle

The cheap classifiers (#57 BERTurk for Turkish, #58 XLM-R for English and EU languages)
learn from the scores the LLM judges have already written to the beta database. Training
needs a GPU for under an hour, so it runs in a free Kaggle notebook (about 30 GPU hours a
week). The trained model comes back to the beta PC and runs there on CPU.

```
beta PC (Postgres)  ── export_training_set.py ──▶  train.jsonl
train.jsonl         ── private Kaggle dataset ──▶  notebook: train_classifier.py
notebook output     ── download ──────────────▶  ~/unbiased-beta/models/clf-<name>/
```

## 1. Export the training set on the beta PC

The script is not in the worker image, so pipe it in and copy the file out. In
`~/unbiased-beta`, using a clone of the repo for the script:

```bash
docker compose exec -T worker python - --out /tmp/train.jsonl \
  < <your clone>/services/worker/scripts/export_training_set.py
docker compose cp worker:/tmp/train.jsonl ./train.jsonl
```

It logs how many articles each language has. Useful options:

| Option | Meaning |
|---|---|
| `--languages tr` | keep only these languages |
| `--min-confidence 0.5` | drop axis labels whose judges' summed confidence is lower |
| `--exclude eval.jsonl …` | skip articles whose `id` is in a human evaluation set, so it stays unseen |

Each line follows [eval-dataset.md](eval-dataset.md), with the article text as the
scorers read it, the source id as `outlet` and an extra `weights` object (judges'
summed confidence per axis). An axis no judge scored has no label: it is left out,
not set to 0.

A few thousand labelled articles per model is a reasonable start. Fewer than about a
thousand for a language will train, but expect the test report to say it does not beat
the baseline yet.

## 2. Upload it as a private Kaggle dataset

The file holds publisher text, so the dataset **must be private**.

1. kaggle.com › Datasets › New Dataset. Upload, as they are:
   - `train.jsonl` from step 1 (the beta database's LLM labels),
   - `inthread-all.jsonl` from the project folder's `training/` (articles labelled in
     Claude threads by the daily task, no API tokens; skip it if you don't have it),
   - `services/worker/training/train_classifier.py`.

   Name it `unbiased-train`, keep visibility **Private**, Create.
2. To refresh it later: open the dataset › New Version and upload the new files with the
   same names. The notebook cell below does not change.

Every `.jsonl` file in the dataset is trained on together; an article id that appears in
two files is read once. Both files name outlets by web host (`aa.com.tr`), so an outlet
in both is held out as one.

## 3. Train in a notebook

1. kaggle.com › Code › New Notebook.
2. Right panel › Session options: Accelerator **GPU T4 x2** (or P100), Internet **On**.
   Internet needs a phone-verified Kaggle account; it downloads the base model.
3. Add Input › Your Datasets › `unbiased-train`.
4. Run:

```python
!pip install -q onnx onnxruntime
import glob, os

# Kaggle's mount folder for a dataset varies, so find it from the script.
S = glob.glob("/kaggle/input/**/train_classifier.py", recursive=True)[0]
D = os.path.dirname(S)  # every .jsonl in here is training data
print(sorted(os.listdir(D)))

# Turkish (#57)
!python {S} --data {D} --languages tr \
    --base dbmdz/bert-base-turkish-cased --name berturk --out /kaggle/working/clf-berturk

# English and EU languages (#58)
!python {S} --data {D} --languages en de fr es it pl \
    --base xlm-roberta-base --name xlmr --out /kaggle/working/clf-xlmr
```

An `IndexError` on `glob` means `train_classifier.py` is missing from the dataset.
Regional tags count as their language (`en-us` trains as `en`).

Each run prints, for held-out outlets, MAE and Spearman per axis next to
`baseline_mae` (always predicting the training mean). A model is only worth serving on
an axis where its MAE is clearly below the baseline. The same numbers are saved in
`model.json`.

Defaults: 3 epochs, batch 16, learning rate 2e-5, 512 tokens, 20% of outlets held out.
On a T4, 5,000 articles take roughly 20 to 30 minutes per model.

5. Output panel › download `clf-berturk` and `clf-xlmr` (or Save Version › Output).

## 4. Put the model on the beta PC

Unzip each into `~/unbiased-beta/models/`, so you get
`~/unbiased-beta/models/clf-xlmr/model.onnx`, `model.json` and the tokenizer files.
`worker.classifier_scorer` (#647) loads such a directory and runs it on CPU. Its
`scorer_version` is `clf-<name>@1.0.0+<digest of the model files>`, so a retrained model
is a new version and never overwrites old scores. It only offers the axes where the
model beat the baseline in `model.json`, gives every score a confidence of
`1 - 2 × test MAE` (between 0.05 and 0.9), and returns confidence 0 for a language the
model was not trained on.

To score a labelled set with it, for example a human evaluation set:

```bash
docker compose run --rm -v ~/unbiased-beta/models:/models -v "$PWD":/data worker \
  python -m worker.eval --dataset /data/eval-tr.jsonl --classifier /models/clf-berturk
```

Using it in the live scoring step is part of #57 and #58.
