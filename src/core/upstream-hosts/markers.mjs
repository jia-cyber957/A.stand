/**
 * Marker-block isolation for persistent rules files, a safe `[mcp_servers.a-stand]` editor for
 * Codex `config.toml`, and the pure JSON transforms for an `a-stand` MCP entry.
 *
 * All three obey the same red line: A.stand may only ever rewrite its OWN region. Anything
 * ambiguous (unpaired / duplicate / out-of-order markers, malformed or duplicated TOML sections,
 * a container that is not an object) is reported as a conflict and left byte-for-byte untouched —
 * the caller must refuse the write.
 */

import fs from "node:fs";

export const MARKER_START = "<!-- a-stand:start -->";
export const MARKER_END = "<!-- a-stand:end -->";
export const RULE_MARKER_CONFLICT = "RULE_MARKER_CONFLICT";
export const TOML_INVALID = "TOML_INVALID";
export const TOML_CONFLICT = "TOML_CONFLICT";
export const CURSOR_MDC_FRONTMATTER = "---\ndescription: A.stand delegation gate\nalwaysApply: true\n---\n";

const MARKER_PATTERN = /<!--\s*a-stand:(start|end)\s*-->/g;
const FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n)?/;

/** `{ ok: true, text }`, `{ ok: false, missing: true }` or `{ ok: false }` for an unreadable file. */
export function readFileText(file) {
  try {
    return { ok: true, text: fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "") };
  } catch (err) {
    return { ok: false, missing: err?.code === "ENOENT" };
  }
}

/** `{ status: "absent" | "single" | "conflict", ... }` — never guesses which marker is "right". */
export function inspectMarkerBlock(text) {
  const source = String(text ?? "");
  const starts = [];
  const ends = [];
  for (const match of source.matchAll(MARKER_PATTERN)) {
    const entry = { index: match.index, end: match.index + match[0].length };
    (match[1] === "start" ? starts : ends).push(entry);
  }
  if (!starts.length && !ends.length) return { status: "absent" };
  if (starts.length === 1 && ends.length === 1 && starts[0].index < ends[0].index) {
    return {
      status: "single",
      start: starts[0].index,
      bodyStart: starts[0].end,
      bodyEnd: ends[0].index,
      end: ends[0].end,
    };
  }
  return {
    status: "conflict",
    code: RULE_MARKER_CONFLICT,
    starts: starts.length,
    ends: ends.length,
    reason: `规则标记块异常（start×${starts.length} / end×${ends.length}），拒绝自动改写`,
  };
}

/** Canonical block text, byte-identical for identical rule bodies. */
export function renderMarkerBlock(body) {
  return `${MARKER_START}\n${String(body ?? "").replace(/\s+$/, "")}\n${MARKER_END}`;
}

/**
 * Insert or replace exactly one marker block. Returns `{ ok: false, code }` on any ambiguity.
 * `kind: "cursor_mdc"` keeps a leading frontmatter intact.
 */
export function applyMarkerBlock(text, body, { kind = "markdown" } = {}) {
  const source = String(text ?? "");
  const info = inspectMarkerBlock(source);
  if (info.status === "conflict") return { ok: false, code: RULE_MARKER_CONFLICT, status: "conflict", reason: info.reason };

  const block = renderMarkerBlock(body);
  if (info.status === "single") {
    const content = source.slice(0, info.start) + block + source.slice(info.end);
    return { ok: true, changed: content !== source, content };
  }
  const prefix = source && !source.endsWith("\n") ? `${source}\n` : source;
  const separator = prefix.trim() ? "\n" : "";
  return { ok: true, changed: true, content: `${prefix}${separator}${block}\n`, kind };
}

/**
 * Remove ONLY the marker block (plus the blank lines it left behind).
 * For `cursor_mdc`, a file that is nothing but our frontmatter afterwards signals `deleteFile`.
 */
export function removeMarkerBlock(text, { kind = "markdown" } = {}) {
  const source = String(text ?? "");
  const info = inspectMarkerBlock(source);
  if (info.status === "conflict") return { ok: false, code: RULE_MARKER_CONFLICT, status: "conflict", reason: info.reason };
  if (info.status === "absent") return { ok: true, changed: false, content: source, deleteFile: false };

  const before = source.slice(0, info.start).replace(/\s+$/, "");
  const after = source.slice(info.end).replace(/^\s+/, "");
  let content = "";
  if (before && after) content = `${before}\n\n${after}`;
  else if (before) content = `${before}\n`;
  else if (after) content = after;

  if (kind === "cursor_mdc" && !content.replace(FRONTMATTER_PATTERN, "").trim()) {
    return { ok: true, changed: true, content, deleteFile: true };
  }
  return { ok: true, changed: true, content, deleteFile: false };
}

// =============================================================================================
// Codex config.toml — only ever touches [mcp_servers.a-stand] and its sub-tables.
// =============================================================================================

function skipString(source, start) {
  const quote = source[start];
  if (source.startsWith(quote.repeat(3), start)) {
    const close = source.indexOf(quote.repeat(3), start + 3);
    return close < 0 ? -1 : close + 3;
  }
  let i = start + 1;
  while (i < source.length) {
    const char = source[i];
    if (char === "\n") return -1;
    if (quote === '"' && char === "\\") { i += 2; continue; }
    if (char === quote) return i + 1;
    i++;
  }
  return -1;
}

/** Index just past the `]` that closes a table header, or -1 when the header is malformed. */
function findHeaderEnd(source, start) {
  let i = start + 1;
  let depth = 1;
  if (source[i] === "[") { depth = 2; i++; }
  while (i < source.length) {
    const char = source[i];
    if (char === "\n") return -1;
    if (char === '"' || char === "'") {
      const end = skipString(source, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (char === "[") depth++;
    else if (char === "]") {
      depth--;
      if (depth === 0) {
        let rest = i + 1;
        while (rest < source.length && (source[rest] === " " || source[rest] === "\t")) rest++;
        const next = source[rest];
        if (next !== undefined && next !== "\n" && next !== "\r" && next !== "#") return -1;
        return i + 1;
      }
    }
    i++;
  }
  return -1;
}

function splitTablePath(text) {
  const parts = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i];
      let value = "";
      let j = i + 1;
      while (j < text.length && text[j] !== quote) {
        if (quote === '"' && text[j] === "\\") { value += unescapeChar(text[j + 1]); j += 2; continue; }
        value += text[j];
        j++;
      }
      if (j >= text.length) return null;
      parts.push(value);
      i = j + 1;
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
      if (!match) return null;
      parts.push(match[0]);
      i += match[0].length;
    }
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i < text.length) {
      if (text[i] !== ".") return null;
      i++;
    }
  }
  return parts.length ? parts : null;
}

function unescapeChar(char) {
  if (char === "n") return "\n";
  if (char === "t") return "\t";
  if (char === "r") return "\r";
  return char === undefined ? "" : char;
}

function parseTableHeader(raw) {
  const isArray = raw.startsWith("[[");
  const inner = raw.replace(/^\[+/, "").replace(/\]+$/, "");
  const path = splitTablePath(inner);
  return path ? { path, isArray } : null;
}

/**
 * Structural scan: every `[table]` / `[[array]]` header with its byte span, plus one record per
 * physical line. Brackets inside strings (including multiline strings) and inside array values
 * never open a table. Malformed input — an unclosed `[` / `{` / string, an unmatched closer, or a
 * line at bracket depth 0 that carries content but no `=` — is refused instead of repaired.
 */
function scanToml(source) {
  const tables = [];
  const lines = [];
  let i = 0;
  let depth = 0;
  let current = null;
  let lineStart = 0;
  let lineDepth = 0;
  let lineTable = null;
  let hasContent = false, hasEquals = false, isHeader = false, continuation = false;

  const pushLine = (end) => {
    lines.push({
      text: source.slice(lineStart, end),
      depth: lineDepth,
      tablePath: lineTable ? lineTable.path : null,
      continuation,
    });
    lineStart = end + 1;
    lineDepth = depth;
    lineTable = current;
    hasContent = hasEquals = isHeader = continuation = false;
  };
  /** A line that starts at depth 0 must be a header or a `key = value` pair — nothing else. */
  const missingSeparator = () => lineDepth === 0 && hasContent && !isHeader && !hasEquals && !continuation;

  while (i < source.length) {
    const char = source[i];
    if (char === "\n") {
      if (missingSeparator()) return { ok: false, reason: "键值行缺少 = 分隔符" };
      pushLine(i);
      i++;
      continue;
    }
    if (char === "\r" || char === " " || char === "\t") { i++; continue; }
    if (char === "#") {
      const newline = source.indexOf("\n", i);
      i = newline < 0 ? source.length : newline;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = skipString(source, i);
      if (end < 0) return { ok: false, reason: "字符串未闭合" };
      hasContent = true;
      if (source.slice(i, end).includes("\n")) {
        // A multiline string spans physical lines; none of them is a key line.
        let cursor = i;
        for (let newline = source.indexOf("\n", cursor); newline >= 0 && newline < end; newline = source.indexOf("\n", cursor)) {
          continuation = true;
          pushLine(newline);
          cursor = newline + 1;
        }
        continuation = true;
      }
      i = end;
      continue;
    }
    if (char === "[" && depth === 0 && !hasContent) {
      const close = findHeaderEnd(source, i);
      if (close < 0) return { ok: false, reason: "表头未闭合" };
      const parsed = parseTableHeader(source.slice(i, close));
      if (!parsed) return { ok: false, reason: "表头语法无法识别" };
      if (current) current.bodyEnd = i;
      current = { path: parsed.path, isArray: parsed.isArray, headerStart: i, bodyStart: close, bodyEnd: source.length };
      tables.push(current);
      i = close;
      hasContent = true;
      isHeader = true;
      continue;
    }
    if (char === "[" || char === "{") { depth++; hasContent = true; i++; continue; }
    if (char === "]" || char === "}") {
      if (depth === 0) return { ok: false, reason: "存在未配对的闭合括号" };
      depth--;
      hasContent = true;
      i++;
      continue;
    }
    if (char === "=") { hasEquals = true; hasContent = true; i++; continue; }
    hasContent = true;
    i++;
  }

  if (depth > 0) return { ok: false, reason: "数组或内联表未闭合" };
  if (missingSeparator()) return { ok: false, reason: "键值行缺少 = 分隔符" };
  if (lineStart < source.length) pushLine(source.length);
  return { ok: true, tables, lines };
}

const A_STAND_PATH = ["mcp_servers", "a-stand"];
const isAStandPath = (parts) =>
  parts.length >= 2 && parts[0] === A_STAND_PATH[0] && parts[1] === A_STAND_PATH[1];

// Every alternate spelling of the a-stand key must be refused, never silently overwritten:
// inside `[mcp_servers]` — `a-stand = `, `"a-stand" = `, `a-stand.url = `, `"a-stand".url = `
const INLINE_A_STAND_KEY = /^[ \t]*(?:"a-stand"|'a-stand'|a-stand)(?:[ \t]*\.[ \t]*(?:"[^"\n]*"|'[^'\n]*'|[A-Za-z0-9_-]+))*[ \t]*=/;
// at top level — `mcp_servers.a-stand.url = `, `mcp_servers."a-stand".url = `
const DOTTED_MCP_A_STAND_KEY = /^[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"a-stand"|'a-stand'|a-stand)(?:[ \t]*\.[ \t]*[^=\n]*)?[ \t]*=/;
// at top level — `mcp_servers = { ... "a-stand" = { ... } ... }`
const MCP_SERVERS_INLINE_TABLE = /^[ \t]*mcp_servers[ \t]*=[ \t]*\{/;
const INLINE_TABLE_A_STAND_KEY = /(?:^|[\s,{])(?:"a-stand"|'a-stand'|a-stand)[ \t]*[.=]/;

/** Reason string for an a-stand spelling this writer must refuse, or "" when none is present. */
function findAlternateAStandSpelling(lines) {
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.continuation || line.depth !== 0) continue;
    const path = line.tablePath;
    if (Array.isArray(path) && path.length === 1 && path[0] === "mcp_servers") {
      if (INLINE_A_STAND_KEY.test(line.text)) return "[mcp_servers] 下存在内联 a-stand 键，拒绝自动改写";
      continue;
    }
    if (path) continue;
    if (DOTTED_MCP_A_STAND_KEY.test(line.text)) return "config.toml 顶层存在 mcp_servers.a-stand 键，拒绝自动改写";
    if (!MCP_SERVERS_INLINE_TABLE.test(line.text)) continue;
    if (INLINE_TABLE_A_STAND_KEY.test(line.text.slice(line.text.indexOf("{")))) {
      return "mcp_servers 内联表中存在 a-stand 键，拒绝自动改写";
    }
    for (let next = index + 1; next < lines.length; next++) {
      const inner = lines[next];
      if (inner.depth === 0) break;
      if (INLINE_TABLE_A_STAND_KEY.test(inner.text)) return "mcp_servers 内联表中存在 a-stand 键，拒绝自动改写";
    }
  }
  return "";
}

/** Locate the a-stand section(s) without ever rewriting the file. */
export function inspectCodexTomlMcp(text) {
  const source = String(text ?? "");
  if (!source.trim()) return { status: "absent" };
  const scan = scanToml(source);
  if (!scan.ok) return { status: "invalid", code: TOML_INVALID, reason: `config.toml 无法安全解析：${scan.reason}` };

  const matches = scan.tables.filter((table) => isAStandPath(table.path));
  const exact = matches.filter((table) => table.path.length === 2);
  if (exact.length > 1) {
    return { status: "conflict", code: TOML_CONFLICT, reason: "config.toml 中存在重复的 [mcp_servers.a-stand] 节" };
  }
  if (matches.some((table) => table.isArray)) {
    return { status: "conflict", code: TOML_CONFLICT, reason: "config.toml 中存在 [[mcp_servers.a-stand]] 数组表" };
  }
  const alternate = findAlternateAStandSpelling(scan.lines);
  if (alternate) return { status: "conflict", code: TOML_CONFLICT, reason: alternate };
  if (!matches.length) return { status: "absent" };

  // Every owned table is tracked on its own: a foreign `[mcp_servers.other]` sitting between
  // `[mcp_servers.a-stand]` and `[mcp_servers.a-stand.env]` must survive untouched.
  const segments = matches
    .map((table) => ({ start: table.headerStart, end: table.bodyEnd, path: table.path }))
    .sort((a, b) => a.start - b.start);
  return {
    status: "present",
    start: segments[0].start,
    end: segments[segments.length - 1].end,
    segments,
    body: segments.map((segment) => source.slice(segment.start, segment.end)).join("\n"),
  };
}

/**
 * Rebuild the file from its owned segments: the kept one becomes `replacement`, every other owned
 * segment disappears, and all foreign bytes between them are carried over verbatim.
 */
function rewriteSegments(source, segments, { keepIndex = -1, replacement = "" } = {}) {
  let out = "";
  let cursor = 0;
  let stripLeading = false;
  segments.forEach((segment, index) => {
    let piece = source.slice(cursor, segment.start);
    if (stripLeading) piece = piece.replace(/^\n+/, "");
    out += piece;
    if (out) out = out.replace(/\n+$/, "\n");
    out += index === keepIndex ? replacement : "";
    cursor = segment.end;
    stripLeading = true;
  });
  let tail = source.slice(cursor);
  if (stripLeading) tail = tail.replace(/^\n+/, "");
  return out + tail;
}

function tomlString(value) {
  return JSON.stringify(String(value ?? ""));
}

/** Render the `[mcp_servers.a-stand]` section for a resolved entry descriptor. */
export function renderCodexTomlSection(entry = {}) {
  const lines = ["[mcp_servers.a-stand]"];
  if (entry.url) lines.push(`url = ${tomlString(entry.url)}`);
  if (entry.command) lines.push(`command = ${tomlString(entry.command)}`);
  if (Array.isArray(entry.args) && entry.args.length) {
    lines.push(`args = [${entry.args.map(tomlString).join(", ")}]`);
  }
  if (entry.http_headers && typeof entry.http_headers === "object") {
    const pairs = Object.entries(entry.http_headers).map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`);
    if (pairs.length) lines.push(`http_headers = { ${pairs.join(", ")} }`);
  }
  if (Number.isFinite(entry.tool_timeout_sec)) lines.push(`tool_timeout_sec = ${entry.tool_timeout_sec}`);
  return `${lines.join("\n")}\n`;
}

/** Insert or replace the section; every comment and every other table survives untouched. */
export function upsertCodexTomlMcp(text, entry) {
  const source = String(text ?? "");
  const info = inspectCodexTomlMcp(source);
  if (info.status === "invalid" || info.status === "conflict") {
    return { ok: false, code: info.code, status: info.status, reason: info.reason };
  }
  const section = renderCodexTomlSection(entry);
  if (info.status === "present") {
    const primaryIndex = info.segments.findIndex((segment) => segment.path.length === 2);
    const content = rewriteSegments(source, info.segments, {
      keepIndex: primaryIndex >= 0 ? primaryIndex : 0,
      replacement: section,
    });
    return { ok: true, changed: content !== source, content };
  }
  const base = source && !source.endsWith("\n") ? `${source}\n` : source;
  const separator = base.trim() ? "\n" : "";
  return { ok: true, changed: true, content: `${base}${separator}${section}` };
}

/** Remove every owned section while preserving everything around and between them. */
export function removeCodexTomlMcp(text) {
  const source = String(text ?? "");
  const info = inspectCodexTomlMcp(source);
  if (info.status === "invalid" || info.status === "conflict") {
    return { ok: false, code: info.code, status: info.status, reason: info.reason };
  }
  if (info.status === "absent") return { ok: true, changed: false, content: source };

  const content = rewriteSegments(source, info.segments);
  return { ok: true, changed: content !== source, content };
}

// =============================================================================================
// JSON MCP configs — only ever adds/replaces/removes the single `a-stand` key.
// =============================================================================================

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Add or replace `container[key]`, preserving every other server and every other top-level key. */
export function renderMcpJsonEntry(spec, text, entry) {
  const data = String(text ?? "").trim() ? JSON.parse(String(text)) : {};
  if (!isPlainObject(data)) throw new Error("MCP 配置根节点不是对象");
  const container = data[spec.container];
  if (container !== undefined && !isPlainObject(container)) {
    throw new Error(`MCP 配置的 ${spec.container} 不是对象`);
  }
  const next = { ...data, [spec.container]: { ...(container || {}), [spec.key]: entry } };
  return `${JSON.stringify(next, null, 2)}\n`;
}

/** Post-write validator: the file must still parse and must carry exactly the intended entry. */
export function validateMcpJsonText(spec, text, entry) {
  try {
    const container = JSON.parse(text)?.[spec.container];
    if (!isPlainObject(container)) return { ok: false, reason: "写入后的 MCP 配置缺少服务器容器" };
    if (JSON.stringify(container[spec.key]) !== JSON.stringify(entry)) {
      return { ok: false, reason: "写入后的 a-stand 条目与预期不一致" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "写入后的 MCP 配置不是合法 JSON" };
  }
}

/** Drop `container[key]`; every other server and top-level key is preserved. */
export function removeMcpJsonEntry(spec, text) {
  const data = JSON.parse(String(text ?? ""));
  const container = data?.[spec.container];
  if (!isPlainObject(container) || !Object.hasOwn(container, spec.key)) return { ok: true, changed: false, content: String(text ?? "") };
  const nextContainer = { ...container };
  delete nextContainer[spec.key];
  return { ok: true, changed: true, content: `${JSON.stringify({ ...data, [spec.container]: nextContainer }, null, 2)}\n` };
}

/** Post-remove validator: the file must still parse and must no longer carry the key. */
export function validateMcpJsonRemoved(spec, text) {
  try {
    const container = JSON.parse(text)?.[spec.container];
    return isPlainObject(container) && Object.hasOwn(container, spec.key)
      ? { ok: false, reason: "剥离后仍残留 a-stand 条目" }
      : { ok: true };
  } catch {
    return { ok: false, reason: "剥离后的 MCP 配置不是合法 JSON" };
  }
}
