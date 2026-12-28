export const SHELL_TOOL_RE = /\b(pwsh|powershell|bash|sh|zsh|shell|exec|execute|run_command|run_terminal|terminal|command)\b/i;
export const FILE_TOOL_RE = /\b(read|read_file|view|open_file|edit|edit_file|write|write_file|create_file|apply_patch|patch|replace|multiedit|str_replace|insert)\b/i;
export const SEARCH_TOOL_RE = /\b(grep|glob|find|search|search_files|list_dir|ls|tree|codebase_search)\b/i;

export function oneLine(text, max) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return max && clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

// Keep the basename plus the last 2 path segments (capped) so diffs stay readable.
export function shortPath(rawPath) {
  const clean = String(rawPath ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean) return "";
  const segs = clean.split("/").filter(Boolean);
  if (segs.length <= 2) return segs.join("/");
  return `…/${segs.slice(-2).join("/")}`;
}

function pickToolString(rawInput, keys) {
  if (!rawInput || typeof rawInput !== "object") return "";
  for (const k of keys) {
    const v = rawInput[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/**
 * Condense an ACP `tool_call` (title + parsed rawInput) into one short, human-readable line.
 * Shell -> `title: command`; file tools -> `title path L{start}-{end}`; search -> `title "pattern" in path`.
 */
export function summarizeToolInput(title, rawInput) {
  const label = oneLine(title, 48) || "tool";
  let input = rawInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      input = { command: input };
    }
  }
  if (!input || typeof input !== "object") return label;

  const command = pickToolString(input, ["command", "cmd", "script", "commandLine", "shellCommand"]);
  if (command) return oneLine(`${label}: ${command}`, 110);

  const filePath = pickToolString(input, [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
    "file",
    "notebook_path",
  ]);
  if (FILE_TOOL_RE.test(label) || (filePath && !SEARCH_TOOL_RE.test(label))) {
    if (filePath) {
      const start = Number(input?.start_line ?? input?.startLine ?? input?.offset ?? NaN);
      const end = Number(input?.end_line ?? input?.endLine ?? input?.end ?? NaN);
      let range = "";
      if (Number.isFinite(start) && start > 0) {
        range = Number.isFinite(end) && end > 0 && end !== start ? ` L${start}-${end}` : ` L${start}`;
      }
      return oneLine(`${label} ${shortPath(filePath)}${range}`, 110);
    }
  }

  if (SEARCH_TOOL_RE.test(label)) {
    const pattern = pickToolString(input, ["pattern", "query", "regex", "search", "term", "needle"]);
    const where = shortPath(pickToolString(input, ["path", "dir", "directory", "file_path", "filePath", "glob"]));
    if (pattern) return oneLine(`${label} "${pattern}"${where ? ` in ${where}` : ""}`, 110);
    if (where) return oneLine(`${label} in ${where}`, 110);
  }

  // Generic fallback: first meaningful string value, else a compact JSON preview.
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.trim()) return oneLine(`${label} ${v.trim()}`, 110);
  }
  try {
    return oneLine(`${label} ${JSON.stringify(input)}`, 108);
  } catch {
    return label;
  }
}
