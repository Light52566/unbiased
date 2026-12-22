"""Keep mostly-UTF-8 documents readable, and undo text that was decoded wrongly (#794).

feedparser and trafilatura give up on UTF-8 when a document has a single invalid byte
(outlets cut letters in half) and read all of it as Windows-1252 or similar instead,
which turns "nükleer" into "nÃ¼kleer" in every story. `repair_utf8` drops the invalid
bytes first; `fix_mojibake` repairs text that was stored garbled.
"""

#: What feedparser falls back to, in its order. Windows-1252 leaves a few bytes
#: undefined; a document with one of those was read as ISO-8859-2.
_FALLBACKS = ("cp1252", "iso-8859-2")


def _decode_mostly_utf8(body: bytes) -> str | None:
    """`body` as UTF-8 without its invalid bytes, or None if it is not mostly UTF-8.

    Text in another encoding has almost no valid multi-byte UTF-8 sequences, so the
    invalid bytes must be few next to the bytes of valid ones.
    """
    text = body.decode("utf-8", errors="ignore")
    kept = len(text.encode())
    dropped = len(body) - kept
    continuation = kept - len(text)
    return text if dropped * 3 <= continuation else None


def repair_utf8(body: bytes) -> bytes:
    """`body` without its invalid bytes if it is mostly UTF-8, else unchanged."""
    text = _decode_mostly_utf8(body)
    return body if text is None else text.encode()


def fix_mojibake(text: str) -> str:
    """Undo UTF-8 text decoded as one of `_FALLBACKS`; other text is returned unchanged."""
    if text.isascii():
        return text
    for encoding in _FALLBACKS:
        try:
            body = text.encode(encoding)
        except UnicodeEncodeError:
            continue
        fixed = _decode_mostly_utf8(body)
        if fixed is not None and _expected(fixed):
            return fixed
    return text


def _expected(text: str) -> bool:
    """Whether `text` has only Latin letters, punctuation, symbols and emoji.

    Correct text can look garbled by chance: the bytes of "Ü’" in "MENÜ’de" are a valid
    UTF-8 letter, but a Syriac one.
    """
    return all(c < "\u0180" or "\u2000" <= c < "\u2c00" or c >= "\U0001f000" for c in text)
