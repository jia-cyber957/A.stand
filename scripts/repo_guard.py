#!/usr/bin/env python3
"""Check MCP write schemas, source file lengths, and built desktop assets."""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MCP_DIR = ROOT / "src" / "daemon" / "mcp-tools"
INPUT_SCHEMA = re.compile(r"inputSchema\s*:\s*\{")
REGISTER_TOOL = re.compile(r"\bregisterTool\s*\(")
OBJECT = re.compile(r"\bz\s*\.\s*object\s*\(\s*\{")
SCHEMAS = re.compile(r"\bconst\s+(\w+)\s*=\s*((?:\(\)\s*=>\s*)?z\s*\.\s*\w+)\s*\(")
ARRAY_ITEM = re.compile(r"\bz\s*\.\s*array\s*\(\s*\(*\s*(z\s*\.\s*object\s*\(|\w+)")
JSON_STRING = re.compile(r"z\s*\.\s*string\s*\(")
LITERALS = re.compile(r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60""")
EXTERNAL_ASSET = re.compile(r"""<(?:script|link|img|iframe)\b[^>]*(?:src|href)=["']https?://""", re.I)


def literal_free(text):
    return LITERALS.sub(lambda match: " " * len(match[0]), text)


def end_of(text, start):
    close = {"(": ")", "{": "}", "[": "]"}
    stack = [close[text[start]]]
    for idx in range(start + 1, len(text)):
        char = text[idx]
        if char in close:
            stack.append(close[char])
        elif char == stack[-1]:
            stack.pop()
            if not stack:
                return idx
    return len(text)


def object_fields(block):
    start = 0
    while match := re.search(r"\b(\w+)\s*:\s*", block[start:]):
        name = match[1]
        value_start = start + match.end()
        start = value_start
        while start < len(block) and block[start] != ",":
            start = end_of(block, start) + 1 if block[start] in "({[" else start + 1
        yield name, block[value_start:start].strip()
        start += 1


def schema_definitions(text):
    return {m[1]: text[m.start(2):end_of(text, m.end() - 1) + 1] for m in SCHEMAS.finditer(text)}


def array_owners(expr, path, definitions):
    name = re.match(r"\w+", expr)
    alias = name[0] if name and name[0] in definitions else ""
    schema = definitions.get(alias, expr)
    # Inline objects, object aliases, and either wrapped in nullable()/optional().
    array = ARRAY_ITEM.match(schema)
    if array and (OBJECT.match(array[1] + "{") or OBJECT.match(definitions.get(array[1], ""))):
        compound = path[0] + "".join(part[0].upper() + part[1:] for part in path[1:])
        yield path[-1], {alias, path[-1], compound} - {""}
    elif obj := OBJECT.match(schema):
        start = obj.end() - 1
        for field, child in object_fields(schema[start + 1:end_of(schema, start)]):
            yield from array_owners(child, (*path, field), definitions)


def handler_code(text, handler):
    """Follow local named helpers called by this tool's callback."""
    helpers = {}
    for m in re.finditer(r"\bfunction\s+(\w+)\s*\([^)]*\)\s*\{", text):
        helpers[m[1]] = text[m.end():end_of(text, m.end() - 1)]
    parts = [handler]
    for body in parts:
        for name in re.findall(r"\b(\w+)\s*\(", body):
            if name in helpers:
                parts.append(helpers.pop(name))
    return "\n".join(parts)


def flattening_errors(source, label):
    text = literal_free(source)
    definitions = schema_definitions(text)
    errors = []
    for registration in REGISTER_TOOL.finditer(text):
        tool = text[registration.end():end_of(text, registration.end() - 1)]
        if not (schema := INPUT_SCHEMA.search(tool)):
            continue
        start = schema.end() - 1
        stop = end_of(tool, start)
        fields = dict(object_fields(tool[start + 1:stop]))
        code = handler_code(text, tool[stop + 1:])
        parsed = set(re.findall(r"\bJSON\s*\.\s*parse\s*\(\s*\w+\s*\.\s*(\w+)\s*[,)]", code))
        json_fields = {key[:-4] for key, value in fields.items()
                       if key.endswith("Json") and key in parsed and JSON_STRING.match(value)}
        flat_queue = (JSON_STRING.match(fields.get("queueRole", "")) and
                      re.match(r"(?:modelIdsSchema\s*\(\s*\)|z\s*\.\s*array\s*\(\s*z\s*\.\s*string\s*\()",
                               fields.get("queueModelIds", "")))
        for name, expr in fields.items():
            for field, prefixes in array_owners(expr, (name,), definitions):
                if (field == "queueUpdates" and flat_queue) or any(
                        prefix == key or key.startswith(prefix) and key[len(prefix)].isupper()
                        for prefix in prefixes for key in json_fields):
                    continue
                errors.append(f"[MCP-FLATTEN] {label}: {field} exposes an object array without a matching flat fallback")
    return errors


def check_mcp_flattening():
    if not MCP_DIR.is_dir():
        return [f"Missing MCP tools dir: {MCP_DIR}"]
    return [error for path in sorted(MCP_DIR.glob("*.mjs"))
            for error in flattening_errors(path.read_text(encoding="utf-8"), path.relative_to(ROOT).as_posix())]


def check_line_limits():
    warns, errors = [], []
    for path in sorted((ROOT / "src").rglob("*")):
        if not path.is_file() or path.suffix not in {".mjs", ".js", ".css"}:
            continue
        lines = len(path.read_text(encoding="utf-8", errors="ignore").splitlines())
        rel = path.relative_to(ROOT).as_posix()
        if lines > 800:
            errors.append(f"[LINE-LIMIT] {rel}: {lines} lines > 800")
        elif lines > 500:
            warns.append(f"[LINE-WARN] {rel}: {lines} lines > 500")
    return warns, errors


def check_offline_desktop_html():
    html = ROOT / "dist" / "desktop.html"
    if html.is_file() and EXTERNAL_ASSET.search(html.read_text(encoding="utf-8", errors="ignore")):
        return ["[OFFLINE-CSP] dist/desktop.html contains external http(s) asset references"]
    return []


def self_test():
    decl = "const row = z.object({id: z.string()}); const rowsSchema = z.array(row.nullable());"
    schema = "rows: z.array(row.nullable())"
    inline = "rows: z.array(z.object({id: z.string()}).nullable())"
    nested = "update: z.object({rows: rowsSchema.optional()})"
    companion = ", rowsJson: z.string().optional()"
    parse = "JSON.parse(args.rowsJson)"
    cases = [
        ("primitive array", "rows: z.array(z.string())", "", False),
        ("nullable row only", schema, "", True),
        ("nullable inline only", inline, "", True),
        ("nullable aliased array only", nested, "", True),
        ("matching parsed JSON", inline + companion, parse, False),
        ("matching nested alias JSON", nested + ", rowsSchemaJson: z.string()", "JSON.parse(args.rowsSchemaJson)", False),
        ("alias with no matching JSON", nested + ", unrelatedJson: z.string()", "JSON.parse(args.unrelatedJson)", True),
        ("JSON without parser", schema + companion, "", True),
        ("commented parser", schema + companion, "// " + parse + "\n", True),
        ("parser uses another field", schema + companion, "JSON.parse(args.otherJson)", True),
        ("called parser helper", schema + companion, "fromJson(args)", False),
        ("distinct array missing its fallback", schema + companion + ", otherRows: rowsSchema", parse, True),
        ("another tool parses the field", schema + companion,
         "}); server.registerTool('other', {inputSchema: {}}, (args) => {" + parse, True),
        ("flat queue", "queueUpdates: z.array(row.nullable()), queueRole: z.string(), queueModelIds: z.array(z.string())", "", False),
        ("queue without flat entry", "queueUpdates: z.array(row.nullable())", "", True),
    ]
    errors = []
    for name, fields, body, rejected in cases:
        source = f"{decl} function fromJson(args) {{{parse};}} server.registerTool('write', "
        source += f"{{inputSchema: {{{fields}}}}}, async (args) => {{{body}}});"
        if bool(flattening_errors(source, name)) != rejected:
            errors.append(f"[SELF-TEST] failed: {name}")
    for error in errors:
        print(error, file=sys.stderr)
    print(f"REPO_GUARD_SELF_TEST ({len(cases) - len(errors)}/{len(cases)} passed)")
    return int(bool(errors))


def main():
    if sys.argv[1:] == ["--self-test"]:
        return self_test()
    warns, errors = check_line_limits()
    errors += check_mcp_flattening() + check_offline_desktop_html()
    for message in warns:
        print(message)
    for error in errors:
        print(error, file=sys.stderr)
    if errors:
        return 1
    print(f"REPO_GUARD_OK (warnings={len(warns)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
