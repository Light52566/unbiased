import pytest


@pytest.mark.llm
def test_llm_marker_is_registered() -> None:
    """Deselected in CI by `-m "not llm"`; keeps the marker wired up under --strict-markers."""
