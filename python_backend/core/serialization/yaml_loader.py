"""Strict, zero-dependency pure-Python safe YAML loader.

Supports the YAML 1.2 subset needed for human-editable model definitions:
- Block mappings (nested by indentation) and block sequences (`- item`)
- Flow mappings (`{a: 1, b: 2}`) and flow sequences (`[1, 2, 3]`)
- Double-quoted strings (with escapes), single-quoted strings (`''` escape)
- Plain scalars: bool (true/false), null (~ / null), int, float, strings
- Full-line and inline `#` comments (outside quotes)
- Rejects YAML tags (`!`, `!!python/...`), anchors (`&`), aliases (`*`),
  tab indentation, duplicate mapping keys, and non-finite floats.
"""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any, Dict, List, Tuple


class YAMLLoadError(ValueError):
    """Actionable error raised when parsing an invalid or unsafe YAML document."""


_INT_RE = re.compile(r"^[+-]?(?:0|[1-9][0-9]*)$")
_FLOAT_RE = re.compile(r"^[+-]?(?:\d+\.\d*|\.\d+|\d+(?:[eE][+-]?\d+)|\d+\.\d*[eE][+-]?\d+)$")


def _strip_inline_comment(text: str) -> str:
    in_single = False
    in_double = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_single:
            if ch == "'":
                if i + 1 < n and text[i + 1] == "'":
                    i += 2
                    continue
                in_single = False
        elif in_double:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_double = False
        else:
            if ch == "'":
                in_single = True
            elif ch == '"':
                in_double = True
            elif ch == "#" and (i == 0 or text[i - 1] in (" ", "\t")):
                return text[:i].rstrip()
        i += 1
    return text.rstrip()


def _split_key_value(line: str, lineno: int, source: str) -> Tuple[str, str] | None:
    in_single = False
    in_double = False
    depth = 0
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if in_single:
            if ch == "'":
                if i + 1 < n and line[i + 1] == "'":
                    i += 2
                    continue
                in_single = False
        elif in_double:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_double = False
        else:
            if ch == "'":
                in_single = True
            elif ch == '"':
                in_double = True
            elif ch in ("[", "{"):
                depth += 1
            elif ch in ("]", "}"):
                depth -= 1
                if depth < 0:
                    raise YAMLLoadError(f"{source}:{lineno}: unexpected closing bracket '{ch}'.")
            elif ch == ":" and depth == 0:
                if i + 1 == n or line[i + 1] in (" ", "\t"):
                    key_raw = line[:i].strip()
                    val_raw = line[i + 1 :].strip()
                    if not key_raw:
                        raise YAMLLoadError(f"{source}:{lineno}: empty mapping key.")
                    return _parse_key(key_raw, lineno, source), val_raw
        i += 1
    return None


def _parse_key(raw: str, lineno: int, source: str) -> str:
    if (raw.startswith('"') and raw.endswith('"')) or (raw.startswith("'") and raw.endswith("'")):
        val = _parse_scalar(raw, lineno, source)
        if not isinstance(val, str):
            return str(val)
        return val
    if raw.startswith("!") or raw.startswith("&") or raw.startswith("*"):
        raise YAMLLoadError(f"{source}:{lineno}: unsafe YAML directive in key '{raw}'.")
    return raw


def _parse_double_quoted(raw: str, lineno: int, source: str) -> str:
    out: List[str] = []
    i = 1
    n = len(raw) - 1
    while i < n:
        ch = raw[i]
        if ch == "\\":
            i += 1
            if i >= n:
                raise YAMLLoadError(f"{source}:{lineno}: unterminated escape in double-quoted string.")
            esc = raw[i]
            mapping = {"n": "\n", "t": "\t", "r": "\r", '"': '"', "\\": "\\", "/": "/"}
            if esc in mapping:
                out.append(mapping[esc])
            else:
                raise YAMLLoadError(f"{source}:{lineno}: unsupported escape '\\{esc}'.")
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def _split_flow_items(inner: str, lineno: int, source: str) -> List[str]:
    items: List[str] = []
    buf: List[str] = []
    in_single = False
    in_double = False
    depth = 0
    i = 0
    n = len(inner)
    while i < n:
        ch = inner[i]
        if in_single:
            buf.append(ch)
            if ch == "'":
                if i + 1 < n and inner[i + 1] == "'":
                    buf.append(inner[i + 1])
                    i += 2
                    continue
                in_single = False
        elif in_double:
            buf.append(ch)
            if ch == "\\":
                if i + 1 < n:
                    buf.append(inner[i + 1])
                    i += 2
                    continue
            elif ch == '"':
                in_double = False
        else:
            if ch == "'":
                in_single = True
                buf.append(ch)
            elif ch == '"':
                in_double = True
                buf.append(ch)
            elif ch in ("[", "{"):
                depth += 1
                buf.append(ch)
            elif ch in ("]", "}"):
                depth -= 1
                if depth < 0:
                    raise YAMLLoadError(f"{source}:{lineno}: mismatched bracket '{ch}' in flow collection.")
                buf.append(ch)
            elif ch == "," and depth == 0:
                piece = "".join(buf).strip()
                if piece:
                    items.append(piece)
                buf = []
            else:
                buf.append(ch)
        i += 1
    if in_single or in_double or depth != 0:
        raise YAMLLoadError(f"{source}:{lineno}: unterminated flow collection or quote.")
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _parse_scalar(raw: str, lineno: int, source: str) -> Any:
    s = raw.strip()
    if not s:
        return None
    if s.startswith("!") or s.startswith("&") or s.startswith("*"):
        raise YAMLLoadError(f"{source}:{lineno}: unsafe YAML tags, anchors, and aliases are forbidden ('{s}').")
    if s.startswith('"'):
        if len(s) < 2 or not s.endswith('"'):
            raise YAMLLoadError(f"{source}:{lineno}: unterminated double-quoted string.")
        return _parse_double_quoted(s, lineno, source)
    if s.startswith("'"):
        if len(s) < 2 or not s.endswith("'"):
            raise YAMLLoadError(f"{source}:{lineno}: unterminated single-quoted string.")
        return s[1:-1].replace("''", "'")
    if s.startswith("["):
        if not s.endswith("]"):
            raise YAMLLoadError(f"{source}:{lineno}: unterminated flow sequence.")
        inner = s[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(part, lineno, source) for part in _split_flow_items(inner, lineno, source)]
    if s.startswith("{"):
        if not s.endswith("}"):
            raise YAMLLoadError(f"{source}:{lineno}: unterminated flow mapping.")
        inner = s[1:-1].strip()
        if not inner:
            return {}
        out: Dict[str, Any] = {}
        for part in _split_flow_items(inner, lineno, source):
            kv = _split_key_value(part, lineno, source)
            if kv is None:
                raise YAMLLoadError(f"{source}:{lineno}: invalid entry '{part}' in flow mapping.")
            k, v_raw = kv
            if k in out:
                raise YAMLLoadError(f"{source}:{lineno}: duplicate key '{k}'.")
            out[k] = _parse_scalar(v_raw, lineno, source)
        return out

    low = s.lower()
    if low in ("null", "~"):
        return None
    if low == "true":
        return True
    if low == "false":
        return False
    if low in (".inf", "+.inf", "-.inf", ".nan"):
        raise YAMLLoadError(f"{source}:{lineno}: non-finite numeric literal '{s}' is not allowed.")
    if _INT_RE.match(s):
        return int(s)
    if _FLOAT_RE.match(s):
        val = float(s)
        if not math.isfinite(val):
            raise YAMLLoadError(f"{source}:{lineno}: non-finite float '{s}'.")
        return val
    return s


class _Line:
    __slots__ = ("lineno", "indent", "text")

    def __init__(self, lineno: int, indent: int, text: str) -> None:
        self.lineno = lineno
        self.indent = indent
        self.text = text


def _tokenize(content: str, source: str) -> List[_Line]:
    lines: List[_Line] = []
    for lineno, raw_line in enumerate(content.splitlines(), start=1):
        stripped_leading = raw_line.lstrip(" ")
        if raw_line.startswith("\t") or (
            len(raw_line) - len(stripped_leading) > 0 and "\t" in raw_line[: len(raw_line) - len(stripped_leading) + 1]
            and raw_line[: len(raw_line) - len(stripped_leading) + 1].lstrip(" ").startswith("\t")
        ):
            raise YAMLLoadError(f"{source}:{lineno}: tab indentation is not allowed in YAML.")
        if not stripped_leading or stripped_leading.startswith("#"):
            continue
        if stripped_leading.strip() in ("---", "..."):
            continue
        indent = len(raw_line) - len(stripped_leading)
        cleaned = _strip_inline_comment(stripped_leading)
        if not cleaned:
            continue
        lines.append(_Line(lineno, indent, cleaned))
    return lines


def _parse_block(lines: List[_Line], pos: int, indent: int, source: str) -> Tuple[Any, int]:
    if pos >= len(lines):
        return None, pos
    line = lines[pos]
    if line.text.startswith("- ") or line.text == "-":
        return _parse_sequence(lines, pos, indent, source)
    return _parse_mapping(lines, pos, indent, source)


def _parse_sequence(lines: List[_Line], pos: int, indent: int, source: str) -> Tuple[List[Any], int]:
    items: List[Any] = []
    n = len(lines)
    while pos < n:
        line = lines[pos]
        if line.indent < indent:
            break
        if line.indent > indent:
            raise YAMLLoadError(f"{source}:{line.lineno}: unexpected indentation in sequence.")
        if not (line.text.startswith("- ") or line.text == "-"):
            break

        rest = "" if line.text == "-" else line.text[2:].strip()
        pos += 1

        if not rest:
            if pos < n and lines[pos].indent > indent:
                val, pos = _parse_block(lines, pos, lines[pos].indent, source)
                items.append(val)
            else:
                items.append(None)
            continue

        # Support inline mapping starting right after `- ` (e.g. `- s: 0.0\n  y: 1.0`)
        kv = _split_key_value(rest, line.lineno, source) if not rest.startswith(("{", "[", '"', "'")) else None
        if kv is not None:
            key, val_raw = kv
            entry: Dict[str, Any] = {}
            child_indent = line.indent + 2
            if not val_raw:
                if pos < n and lines[pos].indent > child_indent:
                    entry[key], pos = _parse_block(lines, pos, lines[pos].indent, source)
                else:
                    entry[key] = None
            else:
                entry[key] = _parse_scalar(val_raw, line.lineno, source)
            while pos < n and lines[pos].indent == child_indent:
                sub_line = lines[pos]
                sub_kv = _split_key_value(sub_line.text, sub_line.lineno, source)
                if sub_kv is None:
                    raise YAMLLoadError(f"{source}:{sub_line.lineno}: expected mapping entry inside sequence item.")
                sk, sv_raw = sub_kv
                if sk in entry:
                    raise YAMLLoadError(f"{source}:{sub_line.lineno}: duplicate key '{sk}'.")
                pos += 1
                if not sv_raw:
                    if pos < n and lines[pos].indent > child_indent:
                        entry[sk], pos = _parse_block(lines, pos, lines[pos].indent, source)
                    else:
                        entry[sk] = None
                else:
                    entry[sk] = _parse_scalar(sv_raw, sub_line.lineno, source)
            items.append(entry)
        else:
            items.append(_parse_scalar(rest, line.lineno, source))
    return items, pos


def _parse_mapping(lines: List[_Line], pos: int, indent: int, source: str) -> Tuple[Dict[str, Any], int]:
    mapping: Dict[str, Any] = {}
    n = len(lines)
    while pos < n:
        line = lines[pos]
        if line.indent < indent:
            break
        if line.indent > indent:
            raise YAMLLoadError(f"{source}:{line.lineno}: unexpected indentation in mapping.")
        if line.text.startswith("- ") or line.text == "-":
            break

        kv = _split_key_value(line.text, line.lineno, source)
        if kv is None:
            raise YAMLLoadError(f"{source}:{line.lineno}: expected 'key: value' mapping entry, got '{line.text}'.")
        key, val_raw = kv
        if key in mapping:
            raise YAMLLoadError(f"{source}:{line.lineno}: duplicate mapping key '{key}'.")
        pos += 1

        if not val_raw:
            if pos < n and lines[pos].indent > indent:
                mapping[key], pos = _parse_block(lines, pos, lines[pos].indent, source)
            else:
                mapping[key] = None
        else:
            if val_raw in ("|", "|-", ">", ">-"):
                fold = val_raw.startswith(">")
                chunks: List[str] = []
                if pos < n and lines[pos].indent > indent:
                    block_indent = lines[pos].indent
                    while pos < n and lines[pos].indent >= block_indent:
                        chunks.append(lines[pos].text)
                        pos += 1
                mapping[key] = (" ".join(chunks) if fold else "\n".join(chunks)).strip()
            else:
                mapping[key] = _parse_scalar(val_raw, line.lineno, source)
    return mapping, pos


def load_yaml_string(content: str, source: str = "<string>") -> Any:
    """Safely parse a YAML string into plain Python dicts, lists, and scalars."""
    lines = _tokenize(content, source)
    if not lines:
        return {}
    result, pos = _parse_block(lines, 0, lines[0].indent, source)
    if pos < len(lines):
        extra = lines[pos]
        raise YAMLLoadError(f"{source}:{extra.lineno}: unexpected trailing content '{extra.text}'.")
    return result


def load_yaml_file(path: Path) -> Any:
    """Safely read and parse a YAML file from disk."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise YAMLLoadError(f"Failed to read YAML file '{path}': {exc}") from exc
    return load_yaml_string(text, source=str(path))


_PLAIN_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
_PLAIN_STR_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _./+-]{0,119}$")
_RESERVED_SCALARS = frozenset({"true", "false", "null", "~", ".inf", "+.inf", "-.inf", ".nan"})


def _quote_double(value: str) -> str:
    out: List[str] = ['"']
    for ch in value:
        code = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif code < 0x20 or code == 0x7F:
            raise YAMLLoadError(f"Unsupported control character (0x{code:02x}) cannot be serialized to YAML.")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _format_key(key: Any) -> str:
    if not isinstance(key, str) or not key:
        raise YAMLLoadError(f"YAML mapping key must be a non-empty string, got {key!r}.")
    if _PLAIN_KEY_RE.match(key) and key.lower() not in _RESERVED_SCALARS:
        return key
    return _quote_double(key)


def _format_scalar(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise YAMLLoadError(f"Cannot serialize non-finite float {value!r} to YAML.")
        return repr(value)
    if isinstance(value, str):
        if (
            value
            and value == value.strip()
            and _PLAIN_STR_RE.match(value)
            and value.lower() not in _RESERVED_SCALARS
            and not _INT_RE.match(value)
            and not _FLOAT_RE.match(value)
            and " #" not in value
            and ": " not in value
            and not value.endswith(":")
        ):
            return value
        return _quote_double(value)
    raise YAMLLoadError(f"Unsupported YAML value type: {type(value).__name__}.")


def _is_empty_collection(value: Any) -> bool:
    return (isinstance(value, dict) and len(value) == 0) or (isinstance(value, list) and len(value) == 0)


def _is_scalar_or_empty(value: Any) -> bool:
    return value is None or isinstance(value, (bool, int, float, str)) or _is_empty_collection(value)


def _format_inline(value: Any) -> str:
    if isinstance(value, dict) and len(value) == 0:
        return "{}"
    if isinstance(value, list) and len(value) == 0:
        return "[]"
    return _format_scalar(value)


def _dump_block(value: Any, indent: int, lines: List[str]) -> None:
    prefix = " " * indent
    if isinstance(value, dict):
        if not value:
            lines.append(f"{prefix}{{}}")
            return
        for k, v in value.items():
            key_str = _format_key(k)
            if _is_scalar_or_empty(v):
                lines.append(f"{prefix}{key_str}: {_format_inline(v)}")
            else:
                lines.append(f"{prefix}{key_str}:")
                _dump_block(v, indent + 2, lines)
        return

    if isinstance(value, list):
        if not value:
            lines.append(f"{prefix}[]")
            return
        for item in value:
            if _is_scalar_or_empty(item):
                lines.append(f"{prefix}- {_format_inline(item)}")
            elif isinstance(item, dict):
                items = list(item.items())
                first_k, first_v = items[0]
                first_key_str = _format_key(first_k)
                if _is_scalar_or_empty(first_v):
                    lines.append(f"{prefix}- {first_key_str}: {_format_inline(first_v)}")
                else:
                    lines.append(f"{prefix}- {first_key_str}:")
                    _dump_block(first_v, indent + 4, lines)
                for rest_k, rest_v in items[1:]:
                    rest_key_str = _format_key(rest_k)
                    if _is_scalar_or_empty(rest_v):
                        lines.append(f"{prefix}  {rest_key_str}: {_format_inline(rest_v)}")
                    else:
                        lines.append(f"{prefix}  {rest_key_str}:")
                        _dump_block(rest_v, indent + 4, lines)
            elif isinstance(item, list):
                lines.append(f"{prefix}-")
                _dump_block(item, indent + 2, lines)
            else:
                lines.append(f"{prefix}- {_format_scalar(item)}")
        return

    lines.append(f"{prefix}{_format_scalar(value)}")


def dump_yaml(data: Any) -> str:
    """Serialize plain Python dicts, lists, and scalars into safe YAML 1.2 subset text."""
    lines: List[str] = []
    _dump_block(data, 0, lines)
    return "\n".join(lines) + "\n"

