# Training the bias classifiers on Kaggle

The cheap classifiers (#57 BERTurk for Turkish, #58 XLM-R for English and EU languages)
learn from the scores the LLM judges have already written to the beta database. Training
needs a GPU for under an hour, so it runs in a free Kaggle notebook (about 30 GPU hours a
week). The trained model comes back to the beta server and runs there on CPU.

```
beta server (Postgres)  ── export_training_set.py ──▶  train.jsonl
train.jsonl             ── private Kaggle dataset ──▶  notebook: train_classifier.py
notebook output         ── download ──────────────▶  ~/unbiased-beta/models/clf-<name>/
```

## 1. Export the training set on the beta server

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
| `--exclude-outlets eval.jsonl …` | skip every article from an outlet named in the set's `outlet` field |

`--exclude` matches by **article id only**. The eval set's own articles never reach
training, but other articles from the same outlets still do, so the model learns those
outlets' house style and an eval run on that set overstates how well it does on unseen
outlets. To hold the outlets out as well, pass the eval set to `--exclude-outlets` too
(both options can take the same files):

```bash
... --out /tmp/train.jsonl --exclude /tmp/eval-tr.jsonl --exclude-outlets /tmp/eval-tr.jsonl
```

Outlets match on web host, ignoring case and a leading `www.` (`aa.com.tr`), so the eval
set must name outlets the same way for this to drop anything. Holding outlets out costs
training data: every article from them is gone, not only the evaluated ones.

Each line follows [eval-dataset.md](eval-dataset.md), with the article text as the
scorers read it, the outlet's web host as `outlet` and an extra `weights` object (judges'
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

## 4. Put the model on the beta server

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

## 5. Switch it on in live scoring

The `jobs` service mounts `~/unbiased-beta/models` read-only at `/models` (set
`MODELS_DIR` in `.env` to use another folder). List the models to use in `.env`,
comma-separated, by adding a line such as `CLASSIFIER_MODEL_DIRS=/models/clf-berturk`
to `~/unbiased-beta/.env` above the `# >>> deployed build` block. Then recreate the job
runner:

```bash
cd ~/unbiased-beta
docker compose up -d jobs
docker compose logs jobs | grep classifier   # "classifier clf-berturk@… on government_alignment for tr"
```

What changes (#694):

- The score step runs each model next to the LLM scorers, on the axes it offers, and
  stores its score as a component row. The LLMs keep running.
- **LLM first.** When an LLM scores the axis, the shown (blended) score is the prior plus
  the LLMs, as before, and the classifier's score is only stored beside it. When no LLM
  answered (the daily budget is spent, or the call failed), the classifier stands in:
  the blend is the prior plus the classifier. Each blend row says which in `basis`
  (`llm`, `classifier` or `prior`). The article stays pending, so the LLM scores it when
  the budget opens again (within the two-day scoring window) and that blend replaces it.
- An article in a language the model was not trained on gets no row from it.
- A classifier is not an LLM judge: the stored `disagreement` stays between LLM scores.
- The axes it scores get a new blend version, so articles from the last two days are
  blended again on those axes. The LLM answers for them come from the response cache
  (kept three days), so that costs no tokens.
- A folder that fails to load is logged and skipped; scoring carries on without it.
- A retrained model is a new `scorer_version`: replace the folder's files and run
  `docker compose up -d --force-recreate jobs`. Old scores are kept.

Remove the line (or empty it) and recreate `jobs` to switch the model off.

## 6. Category model (#848)

A third model sorts stories into the ten categories of #461 (`politics`, `world`,
`economy`, `science-tech`, `health`, `environment`, `sports`, `arts-culture`,
`crime-justice`, `society`). It is the fallback for stories that neither the outlet's
section nor an LLM categorised. One multilingual model (`xlm-roberta-base`) covers every
language.

**Data.** `categories-all.jsonl` from the project folder's `training/kaggle/` (stories
tagged in Claude threads, one row each with `category` and an optional `category2`).
Add it to the same `unbiased-train` dataset together with
`services/worker/training/train_category.py`. Each trainer reads only its own rows, so
the bias models ignore the category file and the category model ignores the bias files.

**Train.** In the same notebook, after the cell above:

```python
C = os.path.join(D, "train_category.py")  # imports train_classifier.py from the same folder
!python {C} --data {D} --out /kaggle/working/cat-xlmr
```

It holds out whole outlets, as the bias models do, and prints top-1 accuracy, the
top-2 hit rate (the main category among the model's first two), macro F1 and
`baseline_accuracy` (always answering the commonest category), then precision and
recall per category and, for each probability cut-off, the share of stories whose top
probability reaches it (`coverage`) with the accuracy on those. The worker only
assigns a category above a cut-off, so that table shows how many stories the model
would tag, and how well. Defaults: 4 epochs, batch 16, learning rate 2e-5, 256 tokens.

Download `cat-xlmr` from the output panel.

**Switch it on (#850).** Unzip it into `~/unbiased-beta/models/cat-xlmr/`, add
`CATEGORY_MODEL_DIR=/models/cat-xlmr` to `.env` above the deployed-build block, and run
`docker compose up -d --force-recreate jobs`. Each category run (every 5 minutes) then:

- takes recent stories (last 14 days) fetched over an hour ago that have no category
  except an event majority, and no LLM score (an LLM call categorises what it scores);
- reads the title and lead, and tags the main category when its probability reaches
  the model's threshold, plus a second one at 0.25 or more. The threshold is the lowest
  cut-off in `model.json` whose held-out accuracy reaches `CATEGORY_MIN_ACCURACY`
  (default 0.8); a model that reaches it nowhere is not used. Sports needs 0.8, because
  stories tagged sports are not bias-scored;
- writes `article_topics` rows as `topic-classifier@1.0.0+<model digest>`, replacing an
  event row of the same category; the next run drops the other event rows. An LLM
  category written later replaces the model's.

Stories it is unsure about stay uncategorised, and it does not read them again until
the job runner restarts.
