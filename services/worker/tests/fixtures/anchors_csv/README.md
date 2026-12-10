# Fake dataset fixtures

Synthetic CSVs for `tests/test_anchors_from_csv.py`. **Every party and value here is made up.**
They only copy the column layout of the real files:

- `fake_ches.csv`: CHES Europe party-level file (numeric `country` codes: 3 = Germany,
  34 = Türkiye; `party` is the abbreviation).
- `fake_mpdataset.csv`: Manifesto Project `MPDataset` CSV (`edate` as dd/mm/yyyy).
