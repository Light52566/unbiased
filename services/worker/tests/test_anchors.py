"""Country anchors: loading, validation and the rubric prompt block.

The fixtures in tests/fixtures/anchors use fictitious Turkish parties and made-up positions.
"""

from pathlib import Path

import pytest

from worker.anchors import (
    ANCHORS_DIR,
    AnchorError,
    anchors_prompt,
    load_anchors,
)

FIXTURES = Path(__file__).parent / "fixtures" / "anchors"


def test_turkish_anchors_load_into_the_prompt() -> None:
    prompt = anchors_prompt("TR", "economic", FIXTURES)
    assert prompt.splitlines() == [
        "Country TR anchors on the economic axis (-1 = left, +1 = right).",
        "Place the article relative to where these parties sit, not to another country's centre:",
        "- ÖEP (Örnek Emek Partisi): -0.70 [Örnek Uzman Anketi]",
        "- ÖMP (Örnek Muhafazakâr Parti): +0.30 [Örnek Uzman Anketi]",
        "- ÖLP (Örnek Liberal Parti): +0.50 [Example Manifesto Index]",
    ]


def test_social_axis_skips_parties_without_a_social_position() -> None:
    prompt = anchors_prompt("tr", "social", FIXTURES)
    assert "(-1 = libertarian, +1 = authoritarian)" in prompt
    assert "- ÖEP (Örnek Emek Partisi): -0.50" in prompt
    assert "- ÖMP (Örnek Muhafazakâr Parti): +0.70" in prompt
    assert "ÖLP" not in prompt


def test_government_alignment_has_no_party_anchors() -> None:
    assert "No party anchors" in anchors_prompt("TR", "government_alignment", FIXTURES)


def test_missing_country_falls_back_to_the_general_scale() -> None:
    assert load_anchors("FR", FIXTURES) is None
    prompt = anchors_prompt("FR", "economic", FIXTURES)
    assert prompt.startswith("Country FR: no party anchors exist for it yet.")
    assert "lower your confidence" in prompt


def test_expert_panel_country_says_so() -> None:
    prompt = anchors_prompt("XX", "social", FIXTURES)
    assert "await placement by an expert panel" in prompt


def test_digest_changes_with_the_file(tmp_path: Path) -> None:
    text = (FIXTURES / "tr.yaml").read_text()
    (tmp_path / "tr.yaml").write_text(text)
    before = load_anchors("TR", tmp_path)
    (tmp_path / "tr.yaml").write_text(text.replace("economic: 1.5", "economic: 2.0"))
    after = load_anchors("TR", tmp_path)
    assert before is not None and after is not None
    assert len(before.digest) == 64 and before.digest != after.digest


VALID = """\
country: TR
sources:
  - {id: s, name: S, url: "https://example.org", retrieved: 2026-12-01, scale: [0, 10]}
parties:
  - {name: P, abbrev: P, economic: 5, source: s}
"""


@pytest.mark.parametrize(
    ("old", "new", "message"),
    [
        ("country: TR", "country: DE", "does not match the file name"),
        ("source: s}", "source: t}", "unknown source 't'"),
        ("economic: 5,", "economic: 11,", "economic 11.0 outside [0.0, 10.0]"),
        ("economic: 5,", "", "needs an economic or social position"),
        ("scale: [0, 10]", "scale: [10, 0]", "low < high"),
        ("parties:\n  - {name: P, abbrev: P, economic: 5, source: s}\n", "", "expert_panel"),
        ("country: TR", "country: TR\nscore: 1", "score"),
        ("retrieved: 2026-12-01", "retrieved: yesterday", "retrieved"),
    ],
)
def test_invalid_files_raise_a_clear_error(
    tmp_path: Path, old: str, new: str, message: str
) -> None:
    assert old in VALID
    (tmp_path / "tr.yaml").write_text(VALID.replace(old, new))
    with pytest.raises(AnchorError, match="tr.yaml") as e:
        load_anchors("TR", tmp_path)
    assert message in str(e.value)


def test_valid_minimal_file_loads(tmp_path: Path) -> None:
    (tmp_path / "tr.yaml").write_text(VALID)
    anchors = load_anchors("TR", tmp_path)
    assert anchors is not None
    assert anchors.position(anchors.file.parties[0], "economic") == 0.0


@pytest.mark.parametrize("path", sorted(ANCHORS_DIR.glob("*.yaml")), ids=lambda p: p.name)
def test_repo_anchor_files_are_valid(path: Path) -> None:
    assert load_anchors(path.stem.upper(), ANCHORS_DIR) is not None
