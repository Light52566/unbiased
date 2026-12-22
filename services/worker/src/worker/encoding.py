"""Keep one broken byte from garbling a whole UTF-8 document (#794).

feedparser and trafilatura decode strictly: a single invalid byte in a UTF-8 feed or
page makes them rule UTF-8 out and fall back to Windows-1252, turning every `ü` in
the document into `Ã¼`. A news sitemap with one bad byte fails to parse at all.

- `repair_utf8` rewrites a body that is mostly valid UTF-8 so that its few invalid
  bytes become U+FFFD; the parsers then read it as UTF-8. Documents really in another
  encoding (ISO-8859-2, Windows-1254, …) are almost never mostly valid UTF-8, so they
  are left alone for the parsers' own charset detection.
- `fix_mojibake` undoes UTF-8 that was misread as Windows-1252 in text already stored.
"""

import re

#: At most one invalid byte per this many valid non-ASCII characters still counts as
#: UTF-8. Text in a legacy 8-bit encoding is nearly all invalid as UTF-8: its letters
#: seldom happen to form a valid multi-byte sequence.
VALID_PER_INVALID = 3


def repair_utf8(body: bytes) -> bytes:
    """`body`, with invalid UTF-8 bytes replaced by U+FFFD if it is mostly UTF-8.

    Valid UTF-8 and documents in other encodings come back unchanged."""
    try:
        body.decode("utf-8")
    except UnicodeDecodeError:
        pass
    else:
        return body
    text = body.decode("utf-8", errors="replace")
    # Each run of invalid bytes became one U+FFFD; those already in the body did not.
    invalid = text.count("�") - body.count("�".encode())
    valid = sum(1 for c in text if c > "\x7f") - invalid
    if valid < VALID_PER_INVALID * invalid:
        return body
    return text.encode("utf-8")


# Windows-1252 byte for each character it decodes to; the five bytes it leaves
# undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) come through as C1 controls in some decoders.
_CP1252: dict[str, int] = {}
for _b in range(0x80, 0x100):
    try:
        _CP1252[bytes([_b]).decode("cp1252")] = _b
    except UnicodeDecodeError:
        _CP1252[chr(_b)] = _b
_LEAD = "".join(c for c, b in _CP1252.items() if 0xC2 <= b <= 0xF4)
_CONT = "".join(c for c, b in _CP1252.items() if 0x80 <= b <= 0xBF)
#: A UTF-8 lead byte and its continuation bytes, as Windows-1252 shows them (`Ã¼`).
_MOJIBAKE = re.compile(f"[{re.escape(_LEAD)}][{re.escape(_CONT)}]{{1,3}}")


def fix_mojibake(text: str) -> str:
    """Undo UTF-8 read as Windows-1252: `nÃ¼kleer` becomes `nükleer`.

    Only runs of characters that form valid UTF-8 again are changed, so a broken
    letter (`Timoth\\xc3e` read as `TimothÃe`) stays as it is while the rest is fixed.
    Text with characters Windows-1252 cannot hold (`ı`, `ş`, `ğ`, …) was decoded
    correctly and is returned unchanged.
    """
    if not _MOJIBAKE.search(text) or any(c > "\x7f" and c not in _CP1252 for c in text):
        return text

    def fix(match: re.Match[str]) -> str:
        raw = bytes(_CP1252[c] for c in match.group())
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return match.group()

    return _MOJIBAKE.sub(fix, text)
