import { SEARCH_TOOL_RE, SHELL_TOOL_RE, oneLine, shortPath, summarizeToolInput } from "./tool-summary.mjs";

// ---- Structured activity parsing (Antigravity-native collapsible timeline) ----

const TOOL_KINDS = {
  read: ["read", "read_file", "view", "view_file", "open_file", "cat", "read_many", "read_multiple_files"],
  edit: [
    "edit",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
    "apply_patch",
    "patch",
    "replace",
    "multiedit",
    "str_replace",
    "insert",
  ],
  write: ["write", "write_file", "write_to_file", "create_file", "create", "save_file"],
  search: ["grep", "grep_search", "glob", "find", "find_by_name", "search", "search_files", "codebase_search", "list_dir", "ls"],
  cmd: ["pwsh", "powershell", "bash", "sh", "zsh", "shell", "exec", "execute", "run_command", "run_terminal", "terminal", "command"],
};

const PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "target_file",
  "targetFile",
  "file",
  "notebook_path",
  "absolute_path",
  "filename",
  "file_name",
];
const CMD_KEYS = ["command", "cmd", "commandLine", "shellCommand", "script", "command_line", "CommandLine"];
const SEARCH_KEYS = ["pattern", "query", "regex", "search", "term", "needle", "glob"];
const SEARCH_PATH_KEYS = ["path", "dir", "directory", "file_path", "filePath", "glob", "include", "target_directory"];
const NEW_STR_KEYS = ["new_string", "newString", "new_text", "replacement", "Replacement", "new_str", "content"];
const OLD_STR_KEYS = ["old_string", "oldString", "old_text", "target", "Target", "old_str"];

const MAX_EDIT_DETAIL = 2500;
const MAX_WRITE_DETAIL = 1500;
const MAX_CMD_TITLE = 76;
const MAX_CMD_DETAIL = 2000;

function normalizeRawInput(rawInput) {
  let input = rawInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      input = { command: input };
    }
  }
  return input && typeof input === "object" && !Array.isArray(input) ? input : null;
}

function pickFirstString(input, keys) {
  if (!input) return "";
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

function classifyTool(title) {
  const label = String(title || "").toLowerCase();
  for (const kind of ["read", "edit", "write", "search", "cmd"]) {
    if (TOOL_KINDS[kind].some((name) => new RegExp(`(?:^|[^a-z0-9_])${name}(?:$|[^a-z0-9_])`).test(label))) {
      return kind;
    }
  }
  // Claude-style compound titles ("Read, Edit, Bash") and generic descriptions -> regex probes.
  if (SHELL_TOOL_RE.test(label)) return "cmd";
  if (/\b(read|view)\b/.test(label)) return "read";
  if (/\b(edit|write|patch|replace)\b/.test(label)) return "edit";
  if (SEARCH_TOOL_RE.test(label)) return "search";
  return "";
}

function baseName(rawPath) {
  const clean = String(rawPath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const segs = clean.split("/").filter(Boolean);
  return segs.length ? segs[segs.length - 1] : "";
}

function fullPath(rawPath) {
  const clean = String(rawPath ?? "").trim();
  return clean.length > 400 ? `…${clean.slice(-400)}` : clean;
}

// Split while keeping all but the last line's terminator, so a trailing "\n" never inflates counts.
function splitLines(text) {
  const norm = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!norm) return [];
  const parts = norm.split("\n");
  if (norm.endsWith("\n")) parts.pop();
  return parts;
}

/**
 * Accurate `+added / -removed` for an old->new edit: trim the shared line prefix/suffix
 * first so replacing one line inside a 5-line block reports `+1 -1`, not `+5 -5`.
 */
export function diffLineCounts(oldStr, newStr) {
  const a = splitLines(oldStr);
  const b = splitLines(newStr);
  let pre = 0;
  const maxPre = Math.min(a.length, b.length);
  while (pre < maxPre && a[pre] === b[pre]) pre++;
  let suf = 0;
  const maxSuf = Math.min(a.length, b.length) - pre;
  while (suf < maxSuf && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return {
    added: b.length - pre - suf,
    removed: a.length - pre - suf,
  };
}

// Strip the noisy `PowerShell 7.5.1` banner / `PS C:\...>` preamble dsh prepends to shell commands.
const SHELL_NOISE_RE = [
  /^\s*PowerShell\b.*$/i, // "PowerShell 7.5.1" banner line
  /^\s*Copyright\b.*$/i,
  /^\s*\(c\)\s.*$/i,
  /^\s*Type\s+['"]?help['"]?\s+to\s+get\s+help.*$/i,
  /^\s*https?:\/\/\S+powershell.*$/i,
  /^\s*PS\s+[^>\n]*>\s*$/, // bare prompt "PS C:\ws>"
  /^\s*<\d{2}:[a-z]{2}>\s*$/i, // banner art row
  /^\s*\*{3,}\s*$/,
];

// Strip the noisy PowerShell banner / `PS C:\...>` prompt dsh prepends to shell commands.
const PS_PROMPT_RE = /^\s*PS\s+[A-Za-z]:[\\/][^>\n]*>\s*(?=\S)/;

export function stripShellPreamble(command) {
  const raw = String(command ?? "").replace(/\r\n?/g, "\n");
  const lines = raw.split("\n").map((line) => line.replace(PS_PROMPT_RE, ""));
  while (lines.length > 1) {
    const first = lines[0];
    if (SHELL_NOISE_RE.some((re) => re.test(first)) || /^\s*$/.test(first)) {
      lines.shift();
      continue;
    }
    break;
  }
  return lines.join("\n").trim() || raw.trim();
}

function shortCommandTitle(command) {
  const clean = oneLine(stripShellPreamble(command), 0);
  if (clean.length <= MAX_CMD_TITLE) return clean;
  return `${clean.slice(0, MAX_CMD_TITLE - 1).trimEnd()}…`;
}

function capText(text, max) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n");
  return s.length > max ? `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]` : s;
}

function emptyActivity(kind, title, detail = "") {
  return { kind, title: oneLine(title, 200), meta: "", added: 0, removed: 0, summary: "", detail };
}

/**
 * Turn an ACP `tool_call` into the structured shape consumed by the Antigravity-native timeline:
 * `{ kind, title, meta, added, removed, summary, detail }` where kind is one of
 * `read | edit | write | search | cmd`.
 */
export function parseToolActivity(title, rawInput) {
  const label = String(title ?? "").trim();
  const input = normalizeRawInput(rawInput);
  const kind = classifyTool(label);
  const summary = summarizeToolInput(title, rawInput);
  let out;

  if (kind === "read") {
    const filePath = pickFirstString(input, PATH_KEYS);
    const start = Number(input?.start_line ?? input?.startLine ?? input?.offset ?? input?.start ?? NaN);
    const end = Number(input?.end_line ?? input?.endLine ?? input?.end_line_number ?? input?.end ?? NaN);
    let meta = "";
    if (Number.isFinite(start) && start > 0) {
      meta = Number.isFinite(end) && end > 0 && end !== start ? `#L${start}-${end}` : `#L${start}`;
    }
    const name = baseName(filePath) || oneLine(label, 48) || "file";
    out = emptyActivity("read", name, `${fullPath(filePath)}${meta ? ` ${meta}` : ""}`.trim());
    out.meta = meta;
    if (!out.detail) out.detail = summary;
  } else if (kind === "edit") {
    const filePath = pickFirstString(input, PATH_KEYS);
    const oldStr = pickFirstString(input, OLD_STR_KEYS);
    const newStr = pickFirstString(input, NEW_STR_KEYS);
    const patchText = pickFirstString(input, ["patch", "diff", "input"]);
    let added = 0;
    let removed = 0;
    let body = "";
    if (oldStr || newStr) {
      ({ added, removed } = diffLineCounts(oldStr, newStr));
      body = [
        oldStr ? `--- before (${splitLines(oldStr).length} lines) ---\n${oldStr}` : "",
        newStr ? `+++ after (${splitLines(newStr).length} lines) +++\n${newStr}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    } else if (patchText) {
      for (const line of patchText.split("\n")) {
        if (/^\+\+\+|^---/.test(line)) continue;
        if (line.startsWith("+")) added++;
        else if (line.startsWith("-")) removed++;
      }
      body = patchText;
    }
    const patchFiles = Array.from(patchText.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm), (m) => m[1].trim());
    const name = baseName(filePath) || baseName(patchFiles[0] || "") || oneLine(label, 48) || "file";
    out = emptyActivity("edit", name, [fullPath(filePath), capText(body, MAX_EDIT_DETAIL)].filter(Boolean).join("\n\n"));
    out.added = added;
    out.removed = removed;
    if (!out.detail) out.detail = summary;
  } else if (kind === "write") {
    const filePath = pickFirstString(input, PATH_KEYS);
    const content = pickFirstString(input, ["content", "text", "contents", "new_string", "code_edit"]);
    const added = typeof content === "string" && content ? splitLines(content).length : 0;
    const name = baseName(filePath) || oneLine(label, 48) || "file";
    out = emptyActivity("write", name, [fullPath(filePath), capText(content, MAX_WRITE_DETAIL)].filter(Boolean).join("\n\n"));
    out.added = added;
    out.removed = 0;
    if (!out.detail) out.detail = summary;
  } else if (kind === "search") {
    const isGlob = /\b(glob|find|ls|list_dir)\b/i.test(label);
    const pattern = pickFirstString(input, SEARCH_KEYS);
    const where = pickFirstString(input, SEARCH_PATH_KEYS);
    const display = pattern ? (isGlob ? pattern : `"${pattern}"`) : oneLine(label, 48) || "search";
    out = emptyActivity("search", display, [pattern ? `pattern: ${pattern}` : "", where ? `path: ${where}` : ""].filter(Boolean).join("\n"));
    out.meta = shortPath(where);
    if (!out.detail) out.detail = summary;
  } else if (kind === "cmd") {
    const command = pickFirstString(input, CMD_KEYS) || (input && typeof input.input === "string" ? input.input : "");
    if (command) {
      out = emptyActivity("cmd", shortCommandTitle(command), `$ ${String(stripShellPreamble(command)).slice(0, MAX_CMD_DETAIL)}`);
    } else {
      out = emptyActivity("cmd", oneLine(label, MAX_CMD_TITLE) || "tool", compactJson(input));
    }
  } else {
    out = emptyActivity("cmd", String(label || "tool"), compactJson(input) || summary);
  }

  out.summary = summary;
  return out;
}

function compactJson(input) {
  if (!input) return "";
  try {
    const text = JSON.stringify(input);
    return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
  } catch {
    return "";
  }
}
