"""Build or refresh `data/anchors/<cc>.yaml` from a CHES or Manifesto Project CSV.

Positions are copied verbatim from the CSV: no rounding, no estimating. The script never
touches the network; a maintainer downloads the CSV and passes its path.

    uv run python scripts/anchors_from_csv.py ches CHES_2024_final_v2.csv --country TR \\
        --source-id ches-2024 --url https://www.chesdata.eu/ --retrieved 2026-12-10

    uv run python scripts/anchors_from_csv.py manifesto MPDataset_MPDS2025a.csv --country US \\
        --source-id manifesto-2025a --url https://manifesto-project.wzb.eu/ --retrieved 2026-12-10

Formats
- `ches`: CHES Europe party-level file. Columns `country` (CHES numeric code, see
  CHES_COUNTRIES), `party` (abbreviation), `lrecon` → economic, `galtan` → social, scale [0, 10].
  CHES has no full party names: `name` is the abbreviation unless the anchor file already has a
  name for that abbreviation, which is kept.
- `manifesto`: Manifesto Project `MPDataset` CSV. Columns `countryname` (see
  MANIFESTO_COUNTRIES), `party` (party code, optional), `partyname`, `partyabbrev`, `edate`,
  `rile` → economic, social null, scale [-100, 100]. Only each party's latest `edate` is used.

Updating an existing file replaces the source with the same `--source-id` and that source's
parties, and keeps every other source and party. YAML comments are not preserved.
"""

from __future__ import annotations

import argparse
import csv
import sys
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Any

import yaml
from pydantic import ValidationError

from worker.anchors import ANCHORS_DIR, AnchorFile

#: CHES numeric `country` code → ISO 3166-1 alpha-2. BE, DE, PL and TR are confirmed against
#: CHES_2024_final_v2.csv; ES, FR and IT come from the CHES codebook. Add a country only after
#: checking its code in the file you use.
CHES_COUNTRIES: dict[str, int] = {
    "BE": 1,
    "DE": 3,
    "ES": 5,
    "FR": 6,
    "IT": 8,
    "PL": 26,
    "TR": 34,
}

#: ISO 3166-1 alpha-2 → Manifesto Project `countryname` values (English names as in MPDataset).
MANIFESTO_COUNTRIES: dict[str, tuple[str, ...]] = {
    "BE": ("Belgium",),
    "DE": ("Germany",),
    "ES": ("Spain",),
    "FR": ("France",),
    "IT": ("Italy",),
    "PL": ("Poland",),
    "TR": ("Turkey", "Türkiye"),
    "US": ("United States",),
}

DEFAULT_NAMES = {
    "ches": "Chapel Hill Expert Survey",
    "manifesto": "Manifesto Project Dataset",
}
SCALES: dict[str, list[int]] = {"ches": [0, 10], "manifesto": [-100, 100]}

#: Cells that mean "not rated".
_MISSING = {"", "NA", "N/A", "NaN", "nan", "."}


class Number(str):
    """A number kept exactly as written in the CSV, emitted unquoted in the YAML."""


@dataclass(frozen=True)
class Party:
    name: str
    abbrev: str
    economic: Number | None
    social: Number | None


def _fail(message: str) -> SystemExit:
    return SystemExit(f"anchors_from_csv: {message}")


def _number(raw: str | None, what: str) -> Number | None:
    text = (raw or "").strip()
    if text in _MISSING:
        return None
    try:
        float(text)
    except ValueError:
        raise _fail(f"{what}: {text!r} is not a number") from None
    return Number(text)


def _read(path: Path, required: Sequence[str]) -> list[dict[str, str]]:
    try:
        with path.open(newline="", encoding="utf-8-sig") as f:
            reader = csv.DictReader(f)
            rows = list(reader)
            header = reader.fieldnames or []
    except OSError as e:
        raise _fail(f"cannot read {path}: {e}") from e
    missing = [c for c in required if c not in header]
    if missing:
        raise _fail(f"{path.name} lacks column(s) {', '.join(missing)}")
    return rows


def ches_parties(path: Path, country: str) -> list[Party]:
    code = CHES_COUNTRIES.get(country)
    if code is None:
        known = ", ".join(sorted(CHES_COUNTRIES))
        raise _fail(f"no CHES country code known for {country} (known: {known})")
    rows = _read(path, ("country", "party", "lrecon", "galtan"))
    parties: dict[str, Party] = {}
    for row in rows:
        try:
            row_code = int(float(row["country"]))
        except ValueError:
            continue
        if row_code != code:
            continue
        abbrev = row["party"].strip()
        if abbrev in parties:
            raise _fail(f"{path.name}: party {abbrev} appears twice for {country}")
        parties[abbrev] = Party(
            name=abbrev,
            abbrev=abbrev,
            economic=_number(row["lrecon"], f"{abbrev} lrecon"),
            social=_number(row["galtan"], f"{abbrev} galtan"),
        )
    if not parties:
        raise _fail(f"{path.name} has no rows for {country} (CHES country {code})")
    return list(parties.values())


def _edate(raw: str, what: str) -> date:
    text = raw.strip()
    for fmt in ("%d/%m/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            pass
    raise _fail(f"{what}: edate {text!r} is neither dd/mm/yyyy nor yyyy-mm-dd")


def manifesto_parties(path: Path, country: str) -> list[Party]:
    names = MANIFESTO_COUNTRIES.get(country)
    if names is None:
        known = ", ".join(sorted(MANIFESTO_COUNTRIES))
        raise _fail(f"no Manifesto countryname known for {country} (known: {known})")
    rows = _read(path, ("countryname", "partyname", "partyabbrev", "edate", "rile"))
    latest: dict[str, tuple[date, dict[str, str]]] = {}
    for row in rows:
        if row["countryname"].strip() not in names:
            continue
        key = (row.get("party") or "").strip() or row["partyname"].strip()
        when = _edate(row["edate"], row["partyname"])
        if key not in latest or when > latest[key][0]:
            latest[key] = (when, row)
    if not latest:
        raise _fail(f"{path.name} has no rows for {country} (countryname {' / '.join(names)})")
    parties = []
    for _, row in latest.values():
        name = row["partyname"].strip()
        parties.append(
            Party(
                name=name,
                abbrev=row["partyabbrev"].strip() or name,
                economic=_number(row["rile"], f"{name} rile"),
                social=None,
            )
        )
    return parties


def _represent_number(dumper: yaml.SafeDumper, value: Number) -> yaml.ScalarNode:
    # Emit the CSV text unquoted when YAML reads it back as a number (e.g. `.80000001`),
    # else the shortest float that round-trips to the same value.
    tag = dumper.resolve(yaml.ScalarNode, str(value), (True, False))
    if tag in ("tag:yaml.org,2002:int", "tag:yaml.org,2002:float"):
        return dumper.represent_scalar(tag, str(value))
    return dumper.represent_float(float(value))


yaml.add_representer(Number, _represent_number, Dumper=yaml.SafeDumper)


def build(
    existing: dict[str, Any] | None,
    country: str,
    source: dict[str, Any],
    parties: Iterable[Party],
) -> dict[str, Any]:
    """The anchor file `existing` (or a new one) with `source` and its `parties` replaced."""
    doc: dict[str, Any] = dict(existing or {})
    doc.setdefault("country", country)
    doc.setdefault("expert_panel", False)
    doc.setdefault("note", None)
    sid = source["id"]
    old = doc.get("parties") or []
    known_names = {p["abbrev"]: p["name"] for p in old if p.get("source") == sid}
    sources = [s for s in doc.get("sources") or [] if s.get("id") != sid]
    doc["sources"] = [*sources, source]
    rated = [p for p in parties if p.economic is not None or p.social is not None]
    doc["parties"] = [p for p in old if p.get("source") != sid] + [
        {
            "name": known_names.get(p.abbrev, p.name),
            "abbrev": p.abbrev,
            "economic": p.economic,
            "social": p.social,
            "source": sid,
        }
        for p in rated
    ]
    return doc


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("format", choices=sorted(SCALES))
    parser.add_argument("csv", type=Path)
    parser.add_argument("--country", required=True, help="ISO 3166-1 alpha-2, e.g. TR")
    parser.add_argument("--source-id", required=True, help="e.g. ches-2024")
    parser.add_argument("--url", required=True, help="the dataset page you downloaded from")
    parser.add_argument("--retrieved", required=True, type=date.fromisoformat, help="YYYY-MM-DD")
    parser.add_argument("--source-name", help="defaults to the dataset's name")
    parser.add_argument("--anchors-dir", type=Path, default=ANCHORS_DIR)
    args = parser.parse_args(argv)

    country = args.country.strip().upper()
    if len(country) != 2 or not country.isalpha():
        raise _fail(f"--country {args.country!r} is not an ISO 3166-1 alpha-2 code")
    read = ches_parties if args.format == "ches" else manifesto_parties
    parties = read(args.csv, country)

    out = args.anchors_dir / f"{country.lower()}.yaml"
    existing = yaml.safe_load(out.read_text(encoding="utf-8")) if out.exists() else None
    if existing is not None and existing.get("country") != country:
        raise _fail(f"{out} is for country {existing.get('country')!r}, not {country}")
    source = {
        "id": args.source_id,
        "name": args.source_name or DEFAULT_NAMES[args.format],
        "url": args.url,
        "retrieved": args.retrieved,
        "scale": SCALES[args.format],
    }
    doc = build(existing, country, source, parties)
    text = yaml.safe_dump(doc, sort_keys=False, allow_unicode=True)
    try:
        AnchorFile.model_validate(yaml.safe_load(text))
    except ValidationError as e:
        raise _fail(f"the result would not be a valid anchor file: {e}") from e
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")

    skipped = [p.abbrev for p in parties if p.economic is None and p.social is None]
    print(f"wrote {out}: {len(parties) - len(skipped)} parties from {args.source_id}")
    if skipped:
        print(f"skipped (no position): {', '.join(skipped)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
