"""Evaluation harness on a tiny labelled fixture (en + tr, made-up outlets and labels).

The LLM scorer runs against the fake client; the live run is marked `llm`.
"""

import asyncio
import json
import os
import re
from pathlib import Path
from typing import Any

import pytest
from fake_llm import FakeClient, article, fake_scorer

from worker import eval as ev
from worker.scoring import AXIS_IDS, AxisId, DummyScorer, ScoreResult

TINY = Path(__file__).parent / "fixtures" / "eval" / "tiny.jsonl"


def table(report: str) -> dict[tuple[str, str], list[str]]:
    """Report rows keyed by (axis, group) -> [n, coverage, mae, calibrated mae, spearman]."""
    rows: dict[tuple[str, str], list[str]] = {}
    for line in report.splitlines():
        cells = [c.strip() for c in line.strip("|").split("|")]
        if line.startswith("| ") and cells[0] in AXIS_IDS:
            rows[(cells[0], cells[1])] = cells[2:]
    return rows


class OracleScorer:
    """Returns the gold label (or abstains when told to), to check the metrics."""

    version = "oracle@0"
    axes: frozenset[AxisId] = frozenset(AXIS_IDS)

    def __init__(self, rows: list[ev.Row], abstain: frozenset[str] = frozenset()) -> None:
        self.gold = {r.text: r.labels for r in rows}
        self.abstain = abstain

    async def score(self, text: str, *, language: str, country: str, axis: AxisId) -> ScoreResult:
        confidence = 0.0 if text in self.abstain else 1.0
        return ScoreResult(
            axis, self.gold[text].get(axis, 0.0), confidence, (), self.version, False
        )


def test_loads_rows_and_skips_null_labels() -> None:
    rows = ev.load_dataset(TINY)
    assert len(rows) == 8
    assert {r.language for r in rows} == {"en", "tr"}
    en2 = next(r for r in rows if r.id == "en-2")
    assert set(en2.labels) == {"economic", "government_alignment"}


@pytest.mark.parametrize(
    "line",
    [
        '{"text": "x", "language": "en", "country": "US", "labels": {}}',
        '{"text": "x", "language": "en", "country": "US", "outlet": "o", "labels": {"left": 1}}',
        '{"text": "x", "language": "en", "country": "US", "outlet": "o", "labels": {"social": 2}}',
    ],
)
def test_rejects_bad_rows_with_line_number(tmp_path: Path, line: str) -> None:
    path = tmp_path / "bad.jsonl"
    path.write_text("\n" + line + "\n")
    with pytest.raises(ValueError, match=r"bad.jsonl:2"):
        ev.load_dataset(path)


def test_outlet_split_is_disjoint_and_deterministic() -> None:
    rows = ev.load_dataset(TINY)
    calib, test = ev.split_outlets(rows)
    assert calib and test and not calib & test
    assert calib | test == {r.outlet for r in rows}
    assert ev.split_outlets(reversed(rows)) == (calib, test)
    assert len(ev.split_outlets(rows, 0.99)[0]) == 1  # calibration keeps at least one outlet


def test_spearman_handles_ties_and_constant_input() -> None:
    assert ev.ranks([3.0, 1.0, 3.0]) == [2.5, 1.0, 2.5]
    assert ev.spearman([1, 2, 3], [10, 20, 30]) == pytest.approx(1.0)
    assert ev.spearman([1, 2, 3], [3, 2, 1]) == pytest.approx(-1.0)
    assert ev.spearman([1, 1, 1], [1, 2, 3]) is None
    assert ev.spearman([1], [1]) is None


async def test_oracle_scores_perfectly_and_abstentions_lower_coverage() -> None:
    rows = ev.load_dataset(TINY)
    report = await ev.evaluate(OracleScorer(rows, abstain=frozenset({rows[4].text})), rows)
    t = table(report)
    _, test = ev.split_outlets(rows)
    econ_test = [r for r in rows if r.outlet in test]
    assert t[("economic", "all")][0] == str(len(econ_test))
    assert rows[4].outlet in test  # tr-1 is held out, so its abstention shows
    assert t[("economic", "language=tr")][1:3] == ["50%", "0.000"]
    assert t[("economic", "language=en")][1:3] == ["100%", "0.000"]
    # tr-1 is the only held-out Turkish row with a social label: nothing covered, no MAE.
    assert t[("social", "language=tr")][1:3] == ["0%", "–"]
    assert all(m[2] == "0.000" for m in t.values() if m[1] != "0%")


async def test_dummy_report_is_a_markdown_table_per_axis_language_country() -> None:
    rows = ev.load_dataset(TINY)
    report = await ev.evaluate(DummyScorer(), rows)
    assert "`dummy@1.0.0`" in report
    assert "| Axis | Group | n | Coverage | MAE | Calibrated MAE | Spearman |" in report
    t = table(report)
    for axis in AXIS_IDS:
        for group in ("all", "language=en", "language=tr", "country=US", "country=TR"):
            assert t[(axis, group)][1] == "100%"
    assert report == await ev.evaluate(DummyScorer(), rows)  # deterministic


class SlowScorer(OracleScorer):
    """Oracle whose later calls finish first; records the peak number in flight."""

    def __init__(self, rows: list[ev.Row]) -> None:
        super().__init__(rows)
        self.in_flight = 0
        self.peak = 0
        self.calls = 0

    async def score(self, text: str, *, language: str, country: str, axis: AxisId) -> ScoreResult:
        self.calls += 1
        delay = 0.01 / self.calls  # reverse the completion order
        self.in_flight += 1
        self.peak = max(self.peak, self.in_flight)
        await asyncio.sleep(delay)
        self.in_flight -= 1
        return await super().score(text, language=language, country=country, axis=axis)


@pytest.mark.parametrize("concurrency", [2, 5])
async def test_concurrency_is_bounded_and_keeps_order_and_results(concurrency: int) -> None:
    rows = ev.load_dataset(TINY)  # en + tr rows
    sequential = await ev.predict(SlowScorer(rows), rows, concurrency=1)
    scorer = SlowScorer(rows)
    concurrent = await ev.predict(scorer, rows, concurrency=concurrency)
    assert scorer.peak == concurrency
    assert concurrent == sequential
    assert [(p.row.id, p.axis) for p in concurrent] == [(r.id, a) for r in rows for a in r.labels]
    assert await ev.evaluate(SlowScorer(rows), rows, concurrency=concurrency) == (
        await ev.evaluate(SlowScorer(rows), rows, concurrency=1)
    )


async def test_concurrency_below_one_is_rejected(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(ValueError):
        await ev.predict(DummyScorer(), [], concurrency=0)
    with pytest.raises(SystemExit):
        await ev.main(["--dataset", str(TINY), "--scorer", "dummy", "--concurrency", "0"])
    assert "--concurrency" in capsys.readouterr().err


async def test_single_outlet_warns_that_calibration_is_empty(
    capsys: pytest.CaptureFixture[str],
) -> None:
    rows = [r for r in ev.load_dataset(TINY) if r.outlet == "ornek-gazete"]  # Turkish only
    assert {r.language for r in rows} == {"tr"}
    calib, test = ev.split_outlets(rows)
    assert not calib and test == {"ornek-gazete"}
    report = await ev.evaluate(DummyScorer(), rows)
    assert "no calibration set" in capsys.readouterr().err
    assert "Calibration outlets: –" in report

    await ev.evaluate(DummyScorer(), ev.load_dataset(TINY))
    assert "warning" not in capsys.readouterr().err


def test_groups_below_min_n_hide_spearman_and_calibrated_mae() -> None:
    rows = [r for r in ev.load_dataset(TINY) if r.language == "tr"]
    preds = [ev.Prediction(r, "economic", r.labels["economic"], r.labels["economic"]) for r in rows]
    full = ev.metrics(preds, (1.0, 0.0))
    assert full.spearman == pytest.approx(1.0) and full.calibrated_mae == pytest.approx(0.0)
    small = ev.metrics(preds[: ev.MIN_N - 1], (1.0, 0.0))
    assert small.spearman is None and small.calibrated_mae is None
    assert small.mae == pytest.approx(0.0)  # raw MAE and coverage still shown
    # Abstentions do not count towards the minimum.
    abstained = [ev.Prediction(p.row, p.axis, p.gold, None) for p in preds[ev.MIN_N - 1 :]]
    assert ev.metrics(preds[: ev.MIN_N - 1] + abstained, (1.0, 0.0)).spearman is None


async def test_report_shows_dash_for_small_groups() -> None:
    rows = ev.load_dataset(TINY)
    t = table(await ev.evaluate(OracleScorer(rows), rows))
    for (_, group), cells in t.items():
        n = int(cells[0])
        if n < ev.MIN_N:
            assert cells[3] == "–" and cells[4] == "–", group
    assert any(int(c[0]) < ev.MIN_N for c in t.values())  # the fixture has small groups


def score_by_keyword(request: dict[str, Any]) -> str:
    """Fake model: negative score for labour stories, positive otherwise."""
    text = article(request)
    left = re.search(r"Unions|Sendikalar|wage|asgari", text) is not None
    first = re.split(r"(?<=[.!?])\s", text, maxsplit=1)[0]
    reply = {"score": -0.5 if left else 0.5, "confidence": 0.8, "evidence": [first]}
    return json.dumps(reply | {"rationale": "Test."})


async def test_cli_runs_mocked_llm_and_appends_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    client = FakeClient(score_by_keyword)
    monkeypatch.setitem(ev.SCORERS, "llm", lambda: fake_scorer(client))
    out = tmp_path / "summary.md"
    out.write_text("previous step\n")
    code = await ev.main(["--dataset", str(TINY), "--scorer", "llm", "--output", str(out)])
    assert code == 0
    printed = capsys.readouterr().out
    assert "llm-rubric@1.2.0+" in printed
    assert out.read_text() == "previous step\n" + printed.rstrip("\n") + "\n"
    # 8 rows, 21 gold labels in total: one call per labelled (row, axis).
    assert len(client.messages.calls) == 21
    assert table(printed)[("economic", "language=tr")][1] == "100%"


@pytest.mark.llm
async def test_live_llm_eval_on_tiny_fixture() -> None:
    if not os.environ.get("ANTHROPIC_API_KEY"):
        pytest.skip("ANTHROPIC_API_KEY not set")
    report = await ev.evaluate(ev.SCORERS["llm"](), ev.load_dataset(TINY))
    assert table(report)[("economic", "all")][1] != "0%"
