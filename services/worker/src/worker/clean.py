"""Turn feed titles and summaries into plain text.

Feeds put HTML in their `<description>`: images, paragraphs, links and entities
(feedparser sanitises it but keeps the markup). The API and app show the summary as
plain text, so it is cleaned here, before it is stored:

- tags are removed, `<script>`, `<style>` and similar content with them, and block
  elements (`<p>`, `<br>`, `<li>` …) become a space so words do not run together;
- a paragraph made only of links is dropped: WordPress feeds end every summary with
  `<p><a>Headline</a> <a>Site name</a></p>`;
- entities are decoded, even when double-escaped (`&amp;#8217;`);
- WordPress footers ("The post … appeared first on …") and "Continue reading" /
  "Read more" tails are removed, and `[…]` becomes `…`;
- whitespace is collapsed;
- a summary that only repeats the title is dropped, and a title at its start is
  removed.
"""

import html
import re
import unicodedata
from html.parser import HTMLParser

#: Elements whose content is never text for the reader.
_SKIP = frozenset({"script", "style", "noscript", "template", "iframe", "svg", "figcaption"})
#: Elements that end a run of words.
_BLOCK = frozenset(
    {
        "p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6",
        "blockquote", "figure", "section", "article", "header", "footer", "tr", "td",
        "th", "table", "hr", "dd", "dt",
    }
)  # fmt: skip

_FOOTERS = (
    # WordPress: "The post <title> appeared first on <site>."
    re.compile(r"\s*The post .{1,400}? appeared first on .{1,200}?\.?\s*$", re.S),
    re.compile(
        r"\s*(?:Continue reading|Read more|Read the full (?:story|article)|Devamını oku|"
        r"Haberin devamı(?: için tıklayınız)?|Devamı için tıklayın(?:ız)?)\s*(?:\.{3}|…|»|→)?\s*$",
        re.I,
    ),
)
_ELLIPSIS = re.compile(r"\s*\[(?:…|\.\.\.|&hellip;)\]")
_SEPARATORS = " \t\n-–—:|·•,.;"


class _TextCollector(HTMLParser):
    """Collects text by paragraph, noting which paragraphs hold only link text."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.blocks: list[tuple[str, bool]] = []
        self._parts: list[str] = []
        self._linked: list[bool] = []
        self._skip = 0
        self._links = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _SKIP:
            self._skip += 1
        elif tag in _BLOCK:
            self._end_block()
        elif tag == "a":
            self._links += 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _BLOCK:
            self._end_block()

    def handle_endtag(self, tag: str) -> None:
        if tag in _SKIP:
            self._skip = max(0, self._skip - 1)
        elif tag in _BLOCK:
            self._end_block()
        elif tag == "a":
            self._links = max(0, self._links - 1)

    def handle_data(self, data: str) -> None:
        if self._skip or not data.strip():
            if not self._skip and data:
                self._parts.append(" ")
            return
        self._parts.append(data)
        self._linked.append(self._links > 0)

    def _end_block(self) -> None:
        text = _squash("".join(self._parts))
        if text:
            self.blocks.append((text, all(self._linked)))
        self._parts, self._linked = [], []

    def text(self) -> str:
        self._end_block()
        kept = [t for t, links_only in self.blocks if not links_only]
        # A summary that is only links (rare) is still better than nothing.
        return " ".join(kept or [t for t, _ in self.blocks])


def _squash(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _plain(value: str) -> str:
    # Feeds sometimes escape twice ("&amp;#8217;"): decode until nothing changes.
    for _ in range(3):
        decoded = html.unescape(value)
        if decoded == value:
            break
        value = decoded
    if "<" in value:
        parser = _TextCollector()
        parser.feed(value)
        parser.close()
        value = parser.text()
        value = html.unescape(value)
    value = unicodedata.normalize("NFC", value).replace(" ", " ").replace("​", "")
    return _squash(value)


def _key(text: str) -> str:
    """Case-, punctuation- and whitespace-insensitive form, to compare title and summary."""
    text = unicodedata.normalize("NFKC", text).casefold().replace("ı", "i").replace("̇", "")
    return re.sub(r"[\W_]+", "", text)


def clean_title(title: str) -> str:
    return _plain(title)


def clean_summary(summary: str | None, title: str) -> str | None:
    """Plain-text `summary`, or None when nothing is left beyond the title."""
    if not summary:
        return None
    text = _plain(summary)
    text = _ELLIPSIS.sub("…", text)
    for footer in _FOOTERS:
        text = footer.sub("", text)
    text = text.strip()
    title_key = _key(title)
    if title_key:
        if _key(text) == title_key:
            return None
        if _key(text).startswith(title_key):
            text = _strip_prefix(text, title_key).lstrip(_SEPARATORS)
    return text or None


def _strip_prefix(text: str, key: str) -> str:
    """`text` without its leading characters whose `_key` is `key`.

    Only cut where the title ends at a word boundary: "AI" must not eat the start of
    "Aircraft", nor "Ankara" leave "da" behind from "Ankara'da". Otherwise `text` is
    returned unchanged; a repeated title is better than a mangled summary.
    """
    for end in range(len(text) + 1):
        if _key(text[:end]) == key:
            # Take any punctuation that belongs to the title too (e.g. a closing quote).
            while end < len(text) and not _key(text[end]) and not text[end].isspace():
                end += 1
            if end < len(text) and not text[end].isspace():
                return text
            return text[end:]
    return text
