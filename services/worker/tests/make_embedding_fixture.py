"""Regenerate a fixture under tests/fixtures/embeddings/ with real BGE-M3 vectors.

CI does not install the model, so the cluster tests and the event AMI report use these
stored vectors. Run after editing the stories or bumping worker.embed.MODEL_REVISION:

    uv run --group embed python tests/make_embedding_fixture.py [bge_m3.json|events_sample.json]
"""

import json
import sys
from pathlib import Path

from worker.embed import MODEL_VERSION, BgeM3Embedder, EmbedItem, embed_input

FIXTURES = Path(__file__).parent / "fixtures" / "embeddings"


def main(name: str = "bge_m3.json") -> None:
    fixture = FIXTURES / name
    data = json.loads(fixture.read_text())
    stories = data["stories"]
    inputs = [embed_input(EmbedItem(s["key"], s["title"], s["summary"], None)) for s in stories]
    vectors = BgeM3Embedder().embed(inputs)
    for story, vector in zip(stories, vectors, strict=True):
        story["vector"] = [round(x, 6) for x in vector]
    # One story per line keeps diffs readable despite the 1024 floats each.
    rows = ",\n".join(f"  {json.dumps(s, ensure_ascii=False)}" for s in stories)
    fixture.write_text(f'{{\n "model": "{MODEL_VERSION}",\n "stories": [\n{rows}\n ]\n}}\n')


if __name__ == "__main__":
    main(*sys.argv[1:])
