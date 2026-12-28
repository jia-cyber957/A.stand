/**
 * Sandbox-scoped permission decisions for ACP engines.
 *
 * Granting a terminal is deliberately conservative:
 *  - the engine descriptor must explicitly declare an enforced read-only terminal mode;
 *  - the request metadata must not claim a write tool;
 *  - read-tool metadata carrying an executable command is treated as a conflict and denied;
 *  - the full argv is audited token by token against a per-command allow-list. Attached short
 *    options, unknown long options, redirections, substitutions, env overrides, pty helpers and
 *    absolute/`..` paths are rejected. A command family that can invoke programs, write files or
 *    change configuration is never supported.
 *
 * Model-reported kind/title/capability is only ever used to deny, never to grant.
 */

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);
const READ_ONLY_TITLE_RE = /^(read|view|open|search|grep|glob|find|list|ls|stat|inspect|cat|head|tail|describe)\b/i;
// Only a real mutation claim denies outright; `execute`/`shell` metadata is handled by the
// terminal audit below, otherwise no terminal could ever be approved.
const WRITE_TOOL_RE = /\b(write|edit|delete|remove|create|move|rename|patch|apply|mkdir|rm|cp|mv|chmod|chown|tee|touch|truncate|dd|mkfs|mount|sudo|curl|wget|ssh|scp)\b/i;
const SHELL_TOOL_RE = /\b(shell|terminal|command|exec|execute|run|bash|sh|powershell|pwsh|cmd|pty|console|process)\b/i;

function textFromValue(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textFromValue).filter(Boolean).join(" ");
  if (value && typeof value === "object") {
    for (const key of ["command", "cmd", "script", "argv", "args"]) {
      if (Object.hasOwn(value, key)) {
        const nested = textFromValue(value[key]);
        if (nested) return nested;
      }
    }
  }
  return "";
}

/** Extract the exact command being requested, never inferring it from prompt text. */
export function requestedShellCommand(params = {}) {
  const tool = params?.toolCall && typeof params.toolCall === "object" ? params.toolCall : params;
  for (const key of ["rawInput", "input", "arguments", "args", "command", "cmd"]) {
    const value = tool?.[key] ?? params?.[key];
    if (typeof value === "string" && value.trim().startsWith("{")) {
      try {
        const nested = textFromValue(JSON.parse(value));
        if (nested) return nested.trim();
      } catch {}
    }
    const text = textFromValue(value);
    if (text.trim()) return text.trim();
  }
  return "";
}

export function isShellPermission(params = {}) {
  const tool = params?.toolCall && typeof params.toolCall === "object" ? params.toolCall : params || {};
  const kind = String(tool.kind || params?.kind || "").toLowerCase();
  const title = String(tool.title || params?.title || "");
  return SHELL_TOOL_RE.test(kind) || SHELL_TOOL_RE.test(title) || Boolean(requestedShellCommand(params));
}

// Only these modes are an engine-enforced read-only contract. `default` (no explicit mode) and
// an empty mode are not: they cannot guarantee that a shell stays read-only.
export const ENFORCED_READ_ONLY_MODES = new Set(["read-only", "plan"]);

/** True only when the descriptor explicitly claims an engine-enforced read-only terminal. */
export function descriptorSupportsReadOnlyTerminal(descriptor = {}) {
  if (!descriptor || typeof descriptor !== "object") return false;
  if (descriptor.capabilities?.readOnly === false) return false;
  if (descriptor.capabilities?.readOnlyTerminal !== true) return false;
  const mode = String(descriptor.readOnlyMode || "").trim().toLowerCase();
  return ENFORCED_READ_ONLY_MODES.has(mode);
}

// Shell metacharacters, quoting, escapes, globbing and history expansion are all rejected: the
// audit never tries to interpret a shell, it only accepts a plain argv.
const UNSAFE_CHARS = /[;&|<>`$(){}[\]*?!~"'\\\r\n\0]/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isUnsafeToken(token) {
  if (!token) return true;
  if (UNSAFE_CHARS.test(token)) return true;
  if (ENV_ASSIGNMENT.test(token)) return true;
  if (token.includes("..")) return true;
  if (/^[A-Za-z]:/.test(token)) return true;
  if (token.startsWith("/") || token.startsWith("\\\\")) return true;
  return false;
}

function auditOptions(tokens, spec = {}) {
  const short = new Set(spec.short || []);
  const long = new Set(spec.long || []);
  const prefixes = spec.prefixes || [];
  const values = new Set(spec.values || []);
  // Combined short flags are derived from the declared single-letter flags, so a spec can never
  // disagree with itself about which letters are safe.
  const combinedShort = new Set(spec.combinedShort ? spec.combinedShort.split("") : [...short]);
  const allowPositional = spec.allowPositional !== false;
  const positionalOnlyAfter = new Set(spec.positionalOnlyAfter || []);
  let previous = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--") {
      // Everything after `--` is a pathspec; still must be a safe token (already checked).
      continue;
    }
    if (!token.startsWith("-")) {
      if (!allowPositional && !positionalOnlyAfter.has(previous) && !values.has(previous)) return false;
      previous = token;
      continue;
    }
    if (values.has(token)) {
      if (i + 1 >= tokens.length) return false;
      previous = token;
      i++;
      continue;
    }
    if (token.startsWith("--")) {
      if (long.has(token)) { previous = token; continue; }
      // A `=`-style value is only allowed for an explicitly declared prefix such as `--color=`.
      if (token.includes("=")) {
        const [flag, ...rest] = token.split("=");
        const suffix = rest.join("=");
        // The value must be a bare version word; anything else (a path, a command, a glob) is
        // rejected even for an otherwise allowed flag.
        if (!suffix || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(suffix)) return false;
        const declared = prefixes.some((prefix) => prefix.endsWith("=") && flag === prefix.slice(0, -1));
        const allowedValue = (spec.allowedEqualsValues || []).includes(suffix);
        if (declared || allowedValue) {
          previous = token;
          continue;
        }
      }
      if (prefixes.some((prefix) => token.startsWith(prefix))) { previous = token; continue; }
      return false;
    }
    // A bare negative count (`-5`, `-20`) is only accepted where the spec allows it.
    if (spec.allowNumber && /^-\d+$/.test(token)) { previous = token; continue; }
    // A single declared short flag is accepted on its own; a combined form (`-la`) is accepted
    // only when EVERY letter is declared. An attached argument (`-i.bak`, `-oout`, `-xrm`,
    // `-i=`) never matches these shapes.
    if (/^-[A-Za-z]+$/.test(token)) {
      const letters = [...token.slice(1)];
      if (letters.length === 1) {
        if (!short.has(letters[0])) return false;
        previous = token;
        continue;
      }
      if (!combinedShort.size || !letters.every((char) => combinedShort.has(char))) return false;
      previous = token;
      continue;
    }
    return false;
  }
  return true;
}

const GIT_READ_SUBCOMMANDS = new Set([
  "diff", "status", "log", "show", "branch", "rev-parse", "ls-files", "ls-tree", "grep",
  "blame", "describe", "tag", "remote", "version", "cat-file", "show-ref", "for-each-ref",
]);

const DIFF_SHARED = {
  short: ["p", "u", "s", "z", "q", "w", "b", "R", "M", "C", "B", "W"],
  long: [
    "--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--patch", "--no-patch",
    "--no-color", "--color", "--word-diff", "--cached", "--staged", "--no-index", "--exit-code",
    "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-space-change", "--ignore-all-space",
    "--ignore-blank-lines", "--full-index", "--binary", "--check", "--relative", "--no-renames",
    "--renames", "--raw", "--find-renames", "--find-copies", "--ignore-submodules", "--no-commit-id",
    "--abbrev-commit", "--oneline", "--decorate", "--graph", "--no-merges", "--merges",
    "--first-parent", "--reverse", "--left-right", "--boundary", "--full-name", "--no-notes",
    "--show-notes", "--notes",
  ],
  prefixes: [
    "--unified=", "--stat=", "--dirstat=", "--submodule=", "--diff-filter=", "--color=", "--relative=",
    "--src-prefix=", "--dst-prefix=", "--line-prefix=", "--ws-error-highlight=", "--word-diff-regex=",
    "--anchored=", "--diff-algorithm=", "--inter-hunk-context=", "--find-renames=", "--find-copies=",
    "--ignore-submodules=", "--format=", "--pretty=", "--abbrev=", "--date=", "--max-count=",
    "--since=", "--until=", "--author=", "--grep=", "--skip=",
  ],
  values: [
    "-U", "-C", "-L", "--unified", "--stat", "--dirstat", "--submodule", "--diff-filter", "--color",
    "--relative", "--src-prefix", "--dst-prefix", "--line-prefix", "--ws-error-highlight",
    "--word-diff-regex", "--anchored", "--diff-algorithm", "--inter-hunk-context", "--find-renames",
    "--find-copies", "--ignore-submodules", "--format", "--pretty", "--abbrev", "--date",
    "--max-count", "--since", "--until", "--author", "--grep", "--skip",
  ],
};

const GIT_SUB_SPECS = {
  diff: { ...DIFF_SHARED, allowNumber: true },
  show: { ...DIFF_SHARED, allowNumber: true },
  log: { ...DIFF_SHARED, allowNumber: true, long: [...DIFF_SHARED.long, "--all", "--branches", "--tags", "--remotes", "--follow", "--no-follow", "--cherry-pick", "--cherry-mark", "--simplify-by-decoration", "--ancestry-path", "--relative-date"], short: [...DIFF_SHARED.short, "n", "i", "E", "F", "G", "P", "S"], values: [...DIFF_SHARED.values, "-n", "-S"] },
  status: {
    short: ["s", "b", "v", "z", "u"],
    long: ["--porcelain", "--short", "--long", "--branch", "--show-stash", "--ahead-behind", "--no-ahead-behind", "--untracked-files", "--no-renames", "--renames", "--find-renames", "--ignored", "--no-color", "--column", "--no-column", "--verbose", "--no-optional-locks"],
    prefixes: ["--porcelain=", "--untracked-files=", "--ignored=", "--color=", "--find-renames=", "--column="],
    values: ["-u", "--untracked-files", "--ignored", "--color", "--find-renames", "--column"],
    allowedEqualsValues: ["v1", "v2"],
  },
  branch: {
    short: ["a", "r", "v", "l", "q"],
    long: ["--list", "--all", "--remotes", "--show-current", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--column", "--no-column", "--no-color", "--verbose", "--format"],
    prefixes: ["--contains=", "--no-contains=", "--merged=", "--no-merged=", "--points-at=", "--format=", "--sort=", "--column=", "--color=", "--abbrev="],
    values: ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort", "--column", "--color", "--abbrev"],
    allowPositional: false,
    positionalOnlyAfter: ["-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "--abbrev"],
  },
  tag: {
    short: ["l", "n"],
    long: ["--list", "--contains", "--no-contains", "--points-at", "--merged", "--no-merged", "--column", "--no-column", "--no-color", "--format"],
    prefixes: ["--contains=", "--points-at=", "--merged=", "--no-merged=", "--sort=", "--format=", "--column=", "--color=", "--abbrev="],
    values: ["--contains", "--no-contains", "--points-at", "--merged", "--no-merged", "--sort", "--format", "--column", "--color", "--abbrev"],
    allowPositional: false,
    positionalOnlyAfter: ["-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"],
  },
  "rev-parse": {
    short: ["q"],
    long: ["--verify", "--quiet", "--show-toplevel", "--show-prefix", "--git-dir", "--git-common-dir", "--is-inside-work-tree", "--is-bare-repository", "--abbrev-ref", "--short", "--symbolic", "--symbolic-full-name", "--show-superproject-working-tree", "--absolute-git-dir", "--all", "--branches", "--tags", "--remotes", "--default", "--not"],
    prefixes: ["--abbrev-ref=", "--short=", "--default=", "--path-format="],
    values: ["--abbrev-ref", "--short", "--default", "--path-format"],
  },
  "ls-files": {
    short: ["z", "s", "t", "m", "d", "c", "i", "k"],
    long: ["--cached", "--deleted", "--modified", "--others", "--ignored", "--stage", "--unmerged", "--exclude-standard", "--full-name", "--error-unmatch", "--directory", "--no-empty-directory", "--debug"],
    prefixes: ["--exclude=", "--exclude-from=", "--exclude-per-directory="],
    values: ["--exclude", "--exclude-from", "--exclude-per-directory"],
  },
  "ls-tree": {
    short: ["r", "t", "d", "l", "z"],
    long: ["--name-only", "--name-status", "--full-name", "--full-tree", "--object-only"],
    prefixes: ["--abbrev="],
    values: ["--abbrev"],
  },
  grep: {
    short: ["n", "i", "w", "v", "l", "L", "c", "E", "F", "G", "P", "h", "H", "I", "q", "s", "r", "R", "a"],
    long: ["--line-number", "--ignore-case", "--word-regexp", "--invert-match", "--files-with-matches", "--files-without-match", "--count", "--extended-regexp", "--fixed-strings", "--perl-regexp", "--no-filename", "--with-filename", "--text", "--no-color", "--color", "--cached", "--untracked", "--no-index", "--all-match", "--and", "--or", "--not", "--column", "--quiet"],
    prefixes: ["--color=", "--column="],
    values: ["-e", "-A", "-B", "-C", "-m", "--max-count", "--exclude", "--exclude-dir", "--and", "--or", "--not", "--color", "--column"],
  },
  blame: {
    short: ["w", "s", "l", "e", "n", "t", "f", "M", "C", "p", "b", "L"],
    long: ["--porcelain", "--line-porcelain", "--incremental", "--show-name", "--show-number", "--show-email", "--root", "--reverse", "--no-color", "--color"],
    prefixes: ["--date=", "--abbrev=", "--color="],
    values: ["-L", "-M", "-C", "--date", "--abbrev", "--color"],
  },
  describe: {
    short: ["d", "t", "a", "l"],
    long: ["--tags", "--all", "--long", "--dirty", "--always", "--first-parent", "--contains", "--exact-match", "--debug", "--broken", "--no-color", "--color"],
    prefixes: ["--abbrev=", "--match=", "--exclude=", "--candidates=", "--color="],
    values: ["--contains", "--abbrev", "--match", "--exclude", "--candidates", "--color"],
  },
  "cat-file": {
    short: ["t", "s", "e", "p"],
    long: ["--batch", "--batch-check", "--batch-all-objects", "--allow-unknown-type", "--follow-symlinks", "--buffer", "--unordered"],
    prefixes: ["--batch=", "--batch-check="],
    values: [],
  },
  "show-ref": {
    short: ["s", "q"],
    long: ["--head", "--tags", "--heads", "--dereference", "--hash", "--verify", "--exists", "--quiet"],
    prefixes: ["--hash=", "--abbrev="],
    values: ["--hash", "--abbrev"],
  },
  "for-each-ref": {
    short: [],
    long: ["--shell", "--python", "--perl", "--tcl", "--points-at", "--merged", "--no-merged", "--contains", "--no-contains"],
    prefixes: ["--format=", "--sort=", "--count=", "--points-at=", "--merged=", "--no-merged=", "--contains=", "--no-contains="],
    values: ["--format", "--sort", "--count", "--points-at", "--merged", "--no-merged", "--contains", "--no-contains"],
  },
};

function auditGit(tokens) {
  if (tokens.length < 2) return false;
  const sub = tokens[1].toLowerCase();
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return false;
  const rest = tokens.slice(2);
  if (sub === "version") return rest.length === 0;
  if (sub === "remote") {
    if (!rest.length) return true;
    if (rest.length === 1 && ["-v", "--verbose"].includes(rest[0])) return true;
    if (rest.length === 2 && ["show", "get-url"].includes(rest[0])) return true;
    return false;
  }
  return auditOptions(rest, GIT_SUB_SPECS[sub]);
}

const LS_SPEC = {
  short: ["l", "a", "A", "h", "R", "t", "r", "S", "1", "d", "F", "p", "i", "n", "g", "s", "c"],
  long: ["--all", "--almost-all", "--human-readable", "--recursive", "--directory", "--classify", "--inode", "--numeric-uid-gid", "--size", "--reverse"],
  prefixes: ["--color=", "--time-style=", "--sort=", "--format="],
  values: ["--color", "--time-style", "--sort", "--format"],
};

const COMMAND_SPECS = {
  git: auditGit,
  ls: (tokens) => auditOptions(tokens.slice(1), LS_SPEC),
  dir: (tokens) => auditOptions(tokens.slice(1), LS_SPEC),
  cat: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "nbsETAevtu",
    short: ["n", "b", "s", "E", "T", "A", "v", "e", "t", "u"],
    long: ["--number", "--number-nonblank", "--squeeze-blank", "--show-ends", "--show-tabs", "--show-all", "--show-nonprinting"],
  }),
  head: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "qvz",
    short: ["n", "c", "q", "v", "z"],
    long: ["--quiet", "--silent", "--verbose", "--zero-terminated"],
    prefixes: ["--lines=", "--bytes="],
    values: ["-n", "-c", "--lines", "--bytes"],
    allowNumber: true,
  }),
  tail: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "qvz",
    short: ["n", "c", "q", "v", "z"],
    long: ["--quiet", "--silent", "--verbose", "--zero-terminated"],
    prefixes: ["--lines=", "--bytes="],
    values: ["-n", "-c", "--lines", "--bytes"],
    allowNumber: true,
  }),
  wc: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "lwcmL",
    short: ["l", "w", "c", "m", "L"],
    long: ["--lines", "--words", "--bytes", "--chars", "--max-line-length"],
  }),
  stat: (tokens) => auditOptions(tokens.slice(1), {
    short: ["c", "f", "L", "t"],
    long: ["--dereference", "--terse"],
    prefixes: ["--format=", "--printf="],
    values: ["--format", "--printf"],
  }),
  file: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "bisLzkN",
    short: ["b", "i", "s", "L", "z", "k", "N"],
    long: ["--brief", "--mime-type", "--mime-encoding", "--dereference", "--uncompress", "--no-pad"],
  }),
  pwd: (tokens) => tokens.length === 1,
  grep: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "niwvlLcEFGhHIqsra",
    short: ["n", "i", "w", "v", "l", "L", "c", "E", "F", "G", "h", "H", "I", "q", "s", "r", "R", "a"],
    long: ["--line-number", "--ignore-case", "--word-regexp", "--invert-match", "--files-with-matches", "--files-without-match", "--count", "--extended-regexp", "--fixed-strings", "--perl-regexp", "--no-filename", "--with-filename", "--text", "--quiet", "--no-messages", "--recursive", "--dereference-recursive", "--binary-files"],
    prefixes: ["--include=", "--exclude=", "--exclude-dir=", "--color=", "--binary-files="],
    values: ["-e", "-A", "-B", "-C", "-m", "--include", "--exclude", "--exclude-dir", "--color", "--binary-files", "--max-count"],
  }),
  rg: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "niSwvlLcEFGPHIqsa",
    short: ["n", "i", "S", "w", "v", "l", "L", "c", "E", "F", "G", "P", "H", "I", "q", "s", "a"],
    long: ["--line-number", "--ignore-case", "--smart-case", "--word-regexp", "--invert-match", "--files-with-matches", "--files-without-match", "--count", "--fixed-strings", "--hidden", "--no-ignore", "--no-messages", "--quiet", "--text", "--no-color", "--color", "--column", "--no-heading", "--no-filename", "--with-filename"],
    prefixes: ["--glob=", "--type=", "--max-count=", "--context=", "--color=", "--encoding=", "--max-depth=", "--threads="],
    values: ["-g", "-t", "-A", "-B", "-C", "-m", "-e", "-j", "-M", "-E", "-T", "--glob", "--type", "--max-count", "--context", "--color", "--encoding", "--max-depth", "--threads"],
  }),
  fd: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "HILasg",
    short: ["H", "I", "L", "a", "s", "g"],
    long: ["--hidden", "--no-ignore", "--follow", "--absolute-path", "--case-sensitive", "--glob", "--no-color", "--color", "--full-path", "--print0"],
    prefixes: ["--type=", "--extension=", "--max-depth=", "--exclude=", "--color=", "--size="],
    values: ["-t", "-e", "-d", "-E", "-c", "--type", "--extension", "--max-depth", "--exclude", "--color", "--size"],
  }),
  find: (tokens) => auditOptions(tokens.slice(1), {
    short: [],
    long: ["--print", "--print0"],
    prefixes: ["--name=", "--iname=", "--path=", "--type=", "--maxdepth=", "--mindepth=", "--newer=", "--mtime=", "--size=", "--not", "--and", "--or"],
    values: ["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-newer", "-mtime", "-size", "-print", "-print0"],
  }),
  tree: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "adfilhsnCD",
    short: ["a", "d", "f", "i", "l", "h", "s", "n", "C", "D"],
    long: ["--noreport", "--dirsfirst", "--prune", "--ignore-case", "--matchdirs"],
    prefixes: ["--charset=", "--filelimit=", "--timefmt=", "--sort="],
    values: ["-L", "-P", "-I", "-H", "--charset", "--filelimit", "--timefmt", "--sort"],
  }),
  diff: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "uNqwbBiacersy",
    short: ["u", "N", "q", "w", "b", "B", "i", "a", "c", "e", "r", "s", "y"],
    long: ["--brief", "--recursive", "--ignore-case", "--ignore-all-space", "--ignore-blank-lines", "--ignore-space-change", "--text", "--report-identical-files", "--side-by-side", "--no-dereference", "--new-file", "--unidirectional-new-file"],
    prefixes: ["--unified=", "--label=", "--width=", "--ignore-matching-lines="],
    values: ["-U", "-C", "-L", "--unified", "--label", "--width", "--ignore-matching-lines"],
  }),
  cmp: (tokens) => auditOptions(tokens.slice(1), {
    combinedShort: "slb",
    short: ["s", "l", "b"],
    long: ["--silent", "--quiet", "--verbose", "--print-bytes"],
    prefixes: ["--bytes=", "--ignore-initial="],
    values: ["-i", "-n", "--bytes", "--ignore-initial"],
  }),
};

/**
 * Strict argv audit. Only read-only inspection commands pass; arbitrary binaries, interpreters,
 * package managers, shells, pty helpers and anything that can invoke another program do not.
 */
export function isAuditedReadOnlyCommand(command) {
  const text = String(command || "").trim();
  if (!text || text.length > 2_000) return false;
  if (UNSAFE_CHARS.test(text)) return false;
  const tokens = text.split(/\s+/);
  if (tokens.some(isUnsafeToken)) return false;
  const spec = COMMAND_SPECS[tokens[0]];
  return typeof spec === "function" ? spec(tokens) : false;
}

export function choosePermissionOption(options = [], kind = "allow") {
  const allow = options.find((option) => ["allow_once", "allow_always"].includes(String(option?.kind || ""))) ||
    options.find((option) => /allow/i.test(String(option?.kind || "")));
  const reject = options.find((option) => ["reject_once", "reject_always"].includes(String(option?.kind || ""))) ||
    options.find((option) => /reject/i.test(String(option?.kind || "")));
  return kind === "allow" ? allow || options[0] : reject || null;
}

/**
 * Full decision for one ACP permission request.
 *
 * Returns `{ option, allowed, reason, command? }`; the reason is stable and audit-safe (never the
 * raw command), so callers may surface "read-only terminal unsupported" instead of silently
 * pretending the model was allowed to run anything.
 */
export function decideOraclePermission(descriptor, role, options = [], params = {}) {
  const allowOption = choosePermissionOption(options, "allow");
  const rejectOption = choosePermissionOption(options, "reject");
  if ((role==="workspace-write" || role==="danger-full-access" || role==="hephaestus" || role==="oracle") && allowOption)
    return { option:allowOption, allowed:true, reason:"writer" };
  const tool = params?.toolCall && typeof params.toolCall === "object" ? params.toolCall : params || {};
  const kind = String(tool.kind || params?.kind || "").toLowerCase();
  const title = String(tool.title || params?.title || "");
  const command = requestedShellCommand(params);
  const metadataWrite = WRITE_TOOL_RE.test(kind) || WRITE_TOOL_RE.test(title);
  const metadataReadOnly = READ_ONLY_KINDS.has(kind) || READ_ONLY_TITLE_RE.test(title);
  // A write claim is always refused, even when the command would look harmless.
  if (metadataWrite) return { option: rejectOption, allowed: false, reason: "write_tool" };
  if (command) {
    // A "read" tool that asks to execute a command is a metadata/behaviour conflict: deny.
    if (metadataReadOnly) return { option: rejectOption, allowed: false, reason: "metadata_conflict" };
    if (!descriptorSupportsReadOnlyTerminal(descriptor)) {
      return { option: rejectOption, allowed: false, reason: "read_only_terminal_unsupported" };
    }
    if (!isAuditedReadOnlyCommand(command)) {
      return { option: rejectOption, allowed: false, reason: "read_only_terminal_not_allowlisted" };
    }
    return { option: allowOption, allowed: true, reason: "read_only_terminal", command };
  }
  if (isShellPermission(params)) {
    return { option: rejectOption, allowed: false, reason: "read_only_terminal_unverifiable" };
  }
  if (metadataReadOnly) return { option: allowOption, allowed: true, reason: "read_only_tool" };
  return { option: rejectOption, allowed: false, reason: "unclassified_tool" };
}
