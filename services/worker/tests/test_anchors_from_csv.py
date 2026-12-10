"""scripts/anchors_from_csv.py: anchor YAML built from CHES and Manifesto CSVs.

The CSVs in tests/fixtures/anchors_csv are fake: real column layout, made-up parties and values.
"""

import subprocess
import sys
from pathlib import Path

import pytest

from worker.anchors import load_anchors

WORKER = Path(__file__).parents[1]
SCRIPT = WORKER / "scripts" / "anchors_from_csv.py"
FIXTURES = Path(__file__).parent / "fixtures" / "anchors_csv"
CHES = FIXTURES / "fake_ches.csv"
MANIFESTO = FIXTURES / "fake_mpdataset.csv"


def run(
    fmt: str, csv: Path, country: str, out: Path, source_id: str = "src"
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            fmt,
            str(csv),
            "--country",
            country,
            "--source-id",
            source_id,
            "--url",
            "https://example.org/dataset",
            "--retrieved",
            "2026-12-10",
            "--anchors-dir",
            str(out),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def test_ches_turkey_copies_values_verbatim(tmp_path: Path) -> None:
    result = run("ches", CHES, "tr", tmp_path, "ches-2024")
    assert result.returncode == 0, result.stderr

    text = (tmp_path / "tr.yaml").read_text(encoding="utf-8")
    # The CSV's own text, not a reformatted float.
    assert "economic: .80000001" in text
    assert "economic: 7.0000" in text
    assert "social: 9.1428576" in text

    anchors = load_anchors("TR", tmp_path)
    assert anchors is not None
    (source,) = anchors.file.sources
    assert (source.id, source.scale, source.retrieved.isoformat()) == (
        "ches-2024",
        (0.0, 10.0),
        "2026-12-10",
    )
    got = {p.abbrev: (p.name, p.economic, p.social) for p in anchors.file.parties}
    assert got == {
        "ÖEP": ("ÖEP", float(".80000001"), float("2.6666667")),
        "ÖMP": ("ÖMP", 7.0, float("9.1428576")),
        "TİP": ("TİP", 0.5, None),
    }
    # ÇYP has no position at all, so it cannot be an anchor; the German row is filtered out.
    assert "ÇYP" in result.stderr


def test_manifesto_picks_latest_election_and_leaves_social_null(tmp_path: Path) -> None:
    result = run("manifesto", MANIFESTO, "TR", tmp_path, "manifesto-2025a")
    assert result.returncode == 0, result.stderr

    anchors = load_anchors("TR", tmp_path)
    assert anchors is not None
    assert anchors.file.sources[0].scale == (-100.0, 100.0)
    got = {p.abbrev: (p.name, p.economic, p.social) for p in anchors.file.parties}
    assert got == {
        "ÖÇP": ("Örnek Çalışanlar Partisi", -12.5, None),  # 2023, not 2018's -40.75
        "Örnek Şehir Partisi": ("Örnek Şehir Partisi", 33.333, None),  # no abbrev in the CSV
        "ÖÜP": ("Örnek Ülkü Partisi", 18.0, None),
    }


def test_update_replaces_only_its_own_source(tmp_path: Path) -> None:
    assert run("manifesto", MANIFESTO, "TR", tmp_path, "manifesto-2025a").returncode == 0
    assert run("ches", CHES, "TR", tmp_path, "ches-2024").returncode == 0
    path = tmp_path / "tr.yaml"
    # A maintainer adds a full name to a CHES party; a refresh must keep it.
    path.write_text(
        path.read_text(encoding="utf-8").replace("name: ÖEP", "name: Örnek Emek Partisi"),
        encoding="utf-8",
    )
    assert run("ches", CHES, "TR", tmp_path, "ches-2024").returncode == 0

    anchors = load_anchors("TR", tmp_path)
    assert anchors is not None
    assert [s.id for s in anchors.file.sources] == ["manifesto-2025a", "ches-2024"]
    by_source: dict[str, list[str]] = {}
    for p in anchors.file.parties:
        by_source.setdefault(p.source, []).append(p.name)
    assert len(by_source["manifesto-2025a"]) == 3
    assert by_source["ches-2024"] == ["Örnek Emek Partisi", "ÖMP", "TİP"]


@pytest.mark.parametrize(
    ("fmt", "csv", "country", "message"),
    [
        ("ches", CHES, "US", "no CHES country code known for US"),
        ("manifesto", MANIFESTO, "XK", "no Manifesto countryname known for XK"),
        ("ches", CHES, "FR", "has no rows for FR (CHES country 6)"),
        ("ches", CHES, "Turkey", "is not an ISO 3166-1 alpha-2 code"),
    ],
)
def test_unknown_country_exits_non_zero(
    tmp_path: Path, fmt: str, csv: Path, country: str, message: str
) -> None:
    result = run(fmt, csv, country, tmp_path)
    assert result.returncode != 0
    assert message in result.stderr
    assert not list(tmp_path.iterdir())
