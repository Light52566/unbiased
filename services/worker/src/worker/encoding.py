"""Keep mostly-UTF-8 documents readable, and undo text that was decoded wrongly (#794).

feedparser and trafilatura give up on UTF-8 when a document has a single invalid byte
(outlets cut letters in half) and read all of it as Windows-1252 or similar instead,
which turns "nükleer" into "nÃ¼kleer" in every story. `repair_utf8` drops the invalid
bytes first; `fix_mojibake` repairs text that was stored garbled.
"""

import re

#: What feedparser falls back to, in its order. Windows-1252 leaves a few bytes
#: undefined (one is in "”"); a document with one of those was read as ISO-8859-2.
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


def _bytes_by_char(encoding: str) -> dict[str, int]:
    """The byte behind each character of a document feedparser read as `encoding`.

    feedparser turns the control characters 0x80 to 0x9F into their Windows-1252
    characters whatever the encoding; bytes undefined there stay control characters.
    That leaves "Š", "š", "Ž" and "ž" with two bytes each in ISO-8859-2; the lower one
    wins, because it gives "Ş" and "Ś" where the other gives the rarer "ž" and "Ź".
    """
    table: dict[str, int] = {}
    for byte in range(0x80, 0x100):
        char = bytes([byte]).decode("cp1252" if byte < 0xA0 else encoding, errors="ignore")
        table.setdefault(char or chr(byte), byte)
    return table


def _runs(table: dict[str, int]) -> re.Pattern[str]:
    """Matches one UTF-8 letter shown as the characters of `table`."""

    def chars(low: int, high: int) -> str:
        return "[" + re.escape("".join(c for c, b in table.items() if low <= b <= high)) + "]"

    tail = chars(0x80, 0xBF)
    return re.compile(
        f"{chars(0xC2, 0xDF)}{tail}|{chars(0xE0, 0xEF)}{tail}{{2}}|{chars(0xF0, 0xF4)}{tail}{{3}}"
    )


_TABLES = [(table, _runs(table)) for table in map(_bytes_by_char, _FALLBACKS)]
_QUOTES = "‘’“”"


def fix_mojibake(text: str) -> str:
    """Undo UTF-8 text decoded as one of `_FALLBACKS`; other text is returned unchanged.

    Letters are repaired one by one, so correct characters among them (a "’" that was
    an entity in the feed) and a letter that was already broken stay as they are.
    """
    if text.isascii():
        return text
    # Every repair shortens the text, so the shortest result undid the most.
    return min((_undo(text, table, runs) for table, runs in _TABLES), key=len)


def _undo(text: str, table: dict[str, int], runs: re.Pattern[str]) -> str:
    repaired: list[str] = []

    def fix(match: re.Match[str]) -> str:
        run = match.group()
        try:
            letter = bytes(table[c] for c in run).decode("utf-8")
        except UnicodeDecodeError:
            return run
        if not _expected(letter):
            return run
        repaired.append(run)
        return letter

    fixed = runs.sub(fix, text)
    # Correct text can hold such a pair by chance: a capital before a closing quote
    # ("AMANHÃ”" in Portuguese) or two letters ("Âşık" in Turkish, "Ăştia" in
    # Romanian). So a quote is no evidence of garbling, one such pair of letters is not
    # enough, and most other accented letters must have been garbled too.
    pairs = [run for run in repaired if len(run) > 2 or run[1] not in _QUOTES]
    if not pairs or (len(pairs) == 1 and pairs[0][0] in "ÂĂ" and pairs[0].isalpha()):
        return text
    letters = sum(c.isalpha() and not c.isascii() for c in runs.sub("", text))
    return fixed if letters * 3 <= len(repaired) else text


def _expected(letter: str) -> bool:
    """Whether `letter` is a Latin letter, punctuation, a symbol or an emoji.

    Correct text can look garbled by chance: the bytes of "Ü’" in "MENÜ’de" are a valid
    UTF-8 letter, but a Syriac one. Launch languages all use Latin script.
    """
    return letter < "\u0180" or "\u2000" <= letter < "\u2c00" or letter >= "\U0001f000"
