"""Regenerate tests/fixtures/embeddings/bge_m3.json with real BGE-M3 vectors.

CI does not install the model, so the similar-story test uses these stored vectors.
Run after editing the stories or bumping worker.embed.MODEL_REVISION:

    uv run --group embed python tests/make_embedding_fixture.py
"""

import json
from pathlib import Path

from worker.embed import MODEL_VERSION, BgeM3Embedder, EmbedItem, embed_input

FIXTURE = Path(__file__).parent / "fixtures" / "embeddings" / "bge_m3.json"


def main() -> None:
    data = json.loads(FIXTURE.read_text())
    stories = data["stories"]
    inputs = [embed_input(EmbedItem(s["key"], s["title"], s["summary"], None)) for s in stories]
    vectors = BgeM3Embedder().embed(inputs)
    for story, vector in zip(stories, vectors, strict=True):
        story["vector"] = [round(x, 6) for x in vector]
    # One story per line keeps diffs readable despite the 1024 floats each.
    rows = ",\n".join(f"  {json.dumps(s, ensure_ascii=False)}" for s in stories)
    FIXTURE.write_text(f'{{\n "model": "{MODEL_VERSION}",\n "stories": [\n{rows}\n ]\n}}\n')


if __name__ == "__main__":
    main()
