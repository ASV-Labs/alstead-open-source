"""Read and write the small YAML files electron-builder produces for macOS updates.

latest-mac.yml and app-update.yml are written by electron-builder with js-yaml, in a fixed shape:
top-level `key: value` lines and one `files:` list of flat mappings. This module parses exactly
that shape and refuses anything else, so the release scripts need no third-party YAML package on
the runner and an unexpected manifest fails the release instead of being half-read.

Output strings that cannot be mistaken for another YAML type are written plain, as js-yaml does
(so `version: 1.1.10` stays greppable); everything else is written as a JSON string, which YAML
(js-yaml, electron-updater) reads as a double-quoted scalar.
"""

import json
import re

INT_KEYS = frozenset(("size", "blockMapSize"))

_TOP = re.compile(r"^([A-Za-z][A-Za-z0-9]*):(?: (.*))?$")
_ITEM_START = re.compile(r"^  - ([A-Za-z][A-Za-z0-9]*): (.*)$")
_ITEM_MORE = re.compile(r"^    ([A-Za-z][A-Za-z0-9]*): (.*)$")
_PLAIN_FORBIDDEN_FIRST = set("-?:,[]{}#&*!|>'\"%@`")
_PLAIN_SAFE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+/=-]*")
# Plain scalars YAML 1.1 or 1.2 would read as a number, date, boolean or null.
_NOT_A_STRING = re.compile(
    r"[-+]?([0-9][0-9_]*)?(\.[0-9_]*)?([eE][-+]?[0-9]+)?|0[xXoObB][0-9a-fA-F_]+|[-+]?\.?(inf|nan)"
    r"|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}.*",
    re.IGNORECASE,
)
_RESERVED_WORDS = frozenset(("y", "n", "yes", "no", "on", "off", "true", "false", "null"))


class FeedFormatError(ValueError):
    pass


def _scalar(raw, key, line_number):
    raw = raw.rstrip()
    if raw == "":
        raise FeedFormatError("line %d: %s has no value" % (line_number, key))
    if raw.startswith("'"):
        if len(raw) < 2 or not raw.endswith("'"):
            raise FeedFormatError("line %d: unterminated quoted value for %s" % (line_number, key))
        inner = raw[1:-1]
        if "'" in inner.replace("''", ""):
            raise FeedFormatError("line %d: bad quoting for %s" % (line_number, key))
        value = inner.replace("''", "'")
    elif raw.startswith('"'):
        try:
            value = json.loads(raw)
        except ValueError:
            raise FeedFormatError("line %d: unsupported double-quoted value for %s" % (line_number, key))
        if not isinstance(value, str):
            raise FeedFormatError("line %d: %s is not a string" % (line_number, key))
    else:
        if raw[0] in _PLAIN_FORBIDDEN_FIRST or ": " in raw or " #" in raw:
            raise FeedFormatError("line %d: unsupported value for %s" % (line_number, key))
        value = raw
    if key in INT_KEYS:
        if not re.fullmatch(r"[0-9]+", value) or raw[0] in "'\"":
            raise FeedFormatError("line %d: %s must be a whole number" % (line_number, key))
        return int(value)
    return value


def parse(text):
    """Parse an electron-builder update YAML document into dicts, lists, strings and ints."""
    document = {}
    current_list = None
    current_item = None
    for index, line in enumerate(text.split("\n"), start=1):
        if line.strip() == "":
            continue
        if "\t" in line or line.endswith("\r"):
            raise FeedFormatError("line %d: tabs and carriage returns are not supported" % index)
        item_start = _ITEM_START.match(line)
        item_more = _ITEM_MORE.match(line)
        top = _TOP.match(line)
        if item_start:
            if current_list is None:
                raise FeedFormatError("line %d: list item outside a list" % index)
            key = item_start.group(1)
            current_item = {key: _scalar(item_start.group(2), key, index)}
            current_list.append(current_item)
        elif item_more:
            if current_item is None:
                raise FeedFormatError("line %d: mapping line outside a list item" % index)
            key = item_more.group(1)
            if key in current_item:
                raise FeedFormatError("line %d: duplicate key %s" % (index, key))
            current_item[key] = _scalar(item_more.group(2), key, index)
        elif top:
            key = top.group(1)
            if key in document:
                raise FeedFormatError("line %d: duplicate key %s" % (index, key))
            if top.group(2) is None:
                current_list = []
                current_item = None
                document[key] = current_list
            else:
                current_list = None
                current_item = None
                document[key] = _scalar(top.group(2), key, index)
        else:
            raise FeedFormatError("line %d: unsupported YAML: %r" % (index, line[:80]))
    for key, value in document.items():
        if isinstance(value, list) and not value:
            raise FeedFormatError("%s is an empty list" % key)
    return document


def parse_file(path):
    with open(path, "r", encoding="utf-8") as handle:
        return parse(handle.read())


def _yaml_printable(character):
    code = ord(character)
    return (
        code in (0x09, 0x0A, 0x0D)
        or 0x20 <= code <= 0x7E
        or 0xA0 <= code <= 0xD7FF
        or 0xE000 <= code <= 0xFFFD
        or 0x10000 <= code <= 0x10FFFF
    ) and code not in (0x2028, 0x2029)


def _quote(value):
    encoded = json.dumps(value, ensure_ascii=False)
    return "".join(
        character if _yaml_printable(character) else "\\u%04x" % ord(character)
        for character in encoded
    )


def _value(value):
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise FeedFormatError("cannot write %r" % (value,))
    if isinstance(value, int):
        return str(value)
    if (
        _PLAIN_SAFE.fullmatch(value)
        and not _NOT_A_STRING.fullmatch(value)
        and value.lower() not in _RESERVED_WORDS
    ):
        return value
    return _quote(value)


def dump(document):
    """Write a document of the shape `parse` reads. Key order is kept."""
    lines = []
    for key, value in document.items():
        if isinstance(value, list):
            lines.append("%s:" % key)
            for item in value:
                for position, (item_key, item_value) in enumerate(item.items()):
                    prefix = "  - " if position == 0 else "    "
                    lines.append("%s%s: %s" % (prefix, item_key, _value(item_value)))
        else:
            lines.append("%s: %s" % (key, _value(value)))
    return "\n".join(lines) + "\n"
