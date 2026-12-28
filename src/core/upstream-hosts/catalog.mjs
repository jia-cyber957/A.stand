import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { inspectCodexTomlMcp, readFileText } from "./markers.mjs";

/**
 * Declarative catalogue of the supported upstream AI hosts.
 *
 * Every descriptor is pure data plus path resolution: it says WHERE a host keeps its MCP config,
 * its persistent rules file and its Skills directory, and which key/table shape the `a-stand`
 * entry must take there. Nothing here reads or writes anything — `manager.mjs` owns all I/O.
 *
 * `homeDir` / `env` are injectable so offline tests never touch the real %USERPROFILE%.
 */

export const A_STAND_KEY = "a-stand";

function firstExisting(candidates, fallback) {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return fallback;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * Build the resolved descriptor list for one environment.
 * `homeDir` defaults to the real home only in production; tests always inject a temp dir.
 */
export function listHostDescriptors({ homeDir = os.homedir(), env = process.env } = {}) {
  const home = path.resolve(homeDir || os.homedir());
  const join = (...parts) => path.join(home, ...parts);
  const envDir = (name) => firstNonEmpty(env?.[name]);

  // --- Antigravity ---------------------------------------------------------------------------
  const gemini = join(".gemini", "config");
  // --- Claude Code ---------------------------------------------------------------------------
  const claudeConfigDir = envDir("CLAUDE_CONFIG_DIR") || join(".claude");
  const claudeJson = envDir("CLAUDE_CONFIG_DIR") ? path.join(claudeConfigDir, ".claude.json") : join(".claude.json");
  // --- Codex ---------------------------------------------------------------------------------
  const codexHome = envDir("CODEX_HOME") || join(".codex");
  // --- WorkBuddy -----------------------------------------------------------------------------
  const workbuddy = envDir("WORKBUDDY_CONFIG_DIR") || join(".workbuddy");
  // --- CodeBuddy -----------------------------------------------------------------------------
  const codebuddy = join(".codebuddy");
  // --- opencode ------------------------------------------------------------------------------
  const xdgConfigHome = envDir("XDG_CONFIG_HOME") || join(".config");
  const opencode = path.join(xdgConfigHome, "opencode");

  return [
    {
      id: "antigravity",
      label: "Antigravity",
      iconKey: "antigravity",
      root: gemini,
      mcp: {
        path: path.join(gemini, "mcp_config.json"),
        format: "json",
        container: "mcpServers",
        key: A_STAND_KEY,
        http: { urlKey: "serverUrl", headersKey: "headers", fixed: { timeoutSeconds: 900 } },
        stdio: "command",
      },
      rules: { kind: "markdown", paths: [path.join(gemini, "AGENTS.md"), path.join(gemini, "GEMINI.md")] },
      skillsDir: path.join(gemini, "skills", A_STAND_KEY),
    },
    {
      id: "cursor",
      label: "Cursor",
      iconKey: "cursor",
      root: join(".cursor"),
      mcp: {
        path: join(".cursor", "mcp.json"),
        format: "json",
        container: "mcpServers",
        key: A_STAND_KEY,
        http: { urlKey: "url", headersKey: "headers" },
        stdio: "command",
      },
      rules: { kind: "cursor_mdc", paths: [join(".cursor", "rules", "a-stand.mdc")] },
      skillsDir: join(".cursor", "skills", A_STAND_KEY),
    },
    {
      id: "codex",
      label: "Codex",
      iconKey: "codex",
      root: codexHome,
      mcp: {
        path: path.join(codexHome, "config.toml"),
        format: "toml",
        table: "mcp_servers.a-stand",
        http: { urlKey: "url", headersKey: "http_headers", fixed: { tool_timeout_sec: 900 } },
        stdio: "command",
      },
      rules: { kind: "markdown", paths: [path.join(codexHome, "AGENTS.md")] },
      skillsDir: path.join(codexHome, "skills", A_STAND_KEY),
      overrideWarnPath: path.join(codexHome, "AGENTS.override.md"),
    },
    {
      id: "claude-code",
      label: "Claude Code",
      iconKey: "claude-code",
      root: claudeConfigDir,
      mcp: {
        path: claudeJson,
        format: "json",
        container: "mcpServers",
        key: A_STAND_KEY,
        http: { type: "http", urlKey: "url", headersKey: "headers", fixed: { timeout: 900000 } },
        stdio: "command",
      },
      rules: { kind: "markdown", paths: [path.join(claudeConfigDir, "CLAUDE.md")] },
      skillsDir: path.join(claudeConfigDir, "skills", A_STAND_KEY),
    },
    {
      id: "windsurf",
      label: "Windsurf",
      iconKey: "windsurf",
      root: join(".codeium", "windsurf"),
      mcp: {
        path: join(".codeium", "windsurf", "mcp_config.json"),
        format: "json",
        container: "mcpServers",
        key: A_STAND_KEY,
        http: { urlKey: "serverUrl", headersKey: "headers" },
        stdio: "command",
      },
      rules: { kind: "markdown", paths: [join(".codeium", "windsurf", "memories", "global_rules.md")] },
      skillsDir: join(".codeium", "windsurf", "skills", A_STAND_KEY),
    },
    {
      id: "workbuddy",
      label: "WorkBuddy",
      iconKey: "workbuddy",
      root: workbuddy,
      mcp: {
        path: path.join(workbuddy, "mcp.json"),
        format: "json",
        container: "mcpServers",
        key: A_STAND_KEY,
        http: { type: "http", urlKey: "url", headersKey: "headers" },
        stdio: "command",
      },
      // WorkBuddy has no persistent rules file — only MCP + Skills are managed.
      rules: null,
      skillsDir: path.join(workbuddy, "skills", A_STAND_KEY),
    },
    {
      id: "codebuddy",
      label: "CodeBuddy",
      iconKey: "workbuddy",
      root: codebuddy,
      mcp: {
        path: firstExisting(
          [path.join(codebuddy, ".mcp.json"), path.join(codebuddy, "mcp.json"), join(".codebuddy.json")],
          path.join(codebuddy, ".mcp.json")
        ),
        format: "json",
        container: "mcpServers",
        key: A_STAND_KEY,
        http: { type: "http", urlKey: "url", headersKey: "headers" },
        stdio: "command",
      },
      rules: {
        kind: "markdown",
        paths: [firstExisting(
          [path.join(codebuddy, "CODEBUDDY.md"), path.join(codebuddy, "CODEBUDDY.mdc")],
          path.join(codebuddy, "CODEBUDDY.md")
        )],
      },
      skillsDir: path.join(codebuddy, "skills", A_STAND_KEY),
    },
    {
      id: "opencode",
      label: "opencode",
      iconKey: "opencode",
      root: opencode,
      mcp: {
        path: path.join(opencode, "opencode.json"),
        format: "json",
        container: "mcp",
        key: A_STAND_KEY,
        http: { type: "remote", urlKey: "url", headersKey: "headers", fixed: { enabled: true, timeout: 900000 } },
        stdio: "opencode",
      },
      rules: { kind: "markdown", paths: [path.join(opencode, "AGENTS.md")] },
      skillsDir: path.join(opencode, "skills", A_STAND_KEY),
    },
  ];
}

/** One descriptor by id, or `null`. */
export function findHostDescriptor(hostId, options = {}) {
  const id = String(hostId || "").trim();
  if (!id) return null;
  return listHostDescriptors(options).find((descriptor) => descriptor.id === id) || null;
}

// =============================================================================================
// Legacy `skills/agent-relay` directory written by older builds next to `skills/a-stand`.
// =============================================================================================

export const LEGACY_SKILLS_DIR_NAME = "agent-relay";

/** The legacy sibling of `skills/a-stand` for this host (never the Skills source directory). */
export function legacySkillsDir(descriptor) {
  return path.join(path.dirname(descriptor.skillsDir), LEGACY_SKILLS_DIR_NAME);
}

/**
 * True only for a directory that really is the bundled A.stand skill — a `SKILL.md` declaring
 * `name: agent-relay`. A user's own skill that happens to reuse the folder name is left alone.
 */
export function isLegacyAStandSkillDir(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    return /^[ \t]*name:[ \t]*["']?agent-relay["']?[ \t]*$/m.test(text);
  } catch {
    return false;
  }
}

/** Every target file/dir a configure or remove run may touch, in a stable order. */
export function hostTargets(descriptor) {
  const targets = [descriptor.mcp.path];
  for (const rulesPath of descriptor.rules?.paths || []) targets.push(rulesPath);
  targets.push(descriptor.skillsDir);
  targets.push(legacySkillsDir(descriptor));
  return targets;
}

/**
 * The `a-stand` entry this host expects for the chosen transport. Never called with a token that
 * the caller is unwilling to write into a local config file.
 */
export function buildMcpEntry(descriptor, { transport = "http", url = "", token = "", bridgeScript = "" } = {}) {
  const spec = descriptor.mcp;
  if (transport === "stdio") {
    if (spec.stdio === "opencode") {
      return { type: "local", command: ["node", bridgeScript, "--url", url, "--token", token], enabled: true };
    }
    return { command: "node", args: [bridgeScript, "--url", url, "--token", token] };
  }
  const http = spec.http;
  const entry = {};
  if (http.type) entry.type = http.type;
  entry[http.urlKey] = url;
  entry[http.headersKey] = { Authorization: `Bearer ${token}`, "X-Astand-Token": token };
  return { ...entry, ...(http.fixed || {}) };
}

// =============================================================================================
// Read-only recognition of an existing a-stand entry. Never returns a token or a header value.
// =============================================================================================

export const MCP_JSON_INVALID = "MCP_JSON_INVALID";
export const FOREIGN_ASTAND_ENTRY = "FOREIGN_ASTAND_ENTRY";

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function entryUrl(entry) {
  if (!isPlainObject(entry)) return "";
  for (const key of ["url", "serverUrl", "endpoint"]) {
    if (typeof entry[key] === "string") return entry[key];
  }
  return "";
}

/**
 * An entry is ours when it points at the local gateway, drives the bundled stdio bridge, or
 * carries a token this daemon issued. Anything else is somebody else's `a-stand` and must not
 * be overwritten or deleted.
 */
function classifyEntryBlob(blob, tokens) {
  const text = String(blob || "");
  const local = /(?:127\.0\.0\.1|localhost)(?::\d+)?\/mcp/i.test(text);
  const bridge = /stdio-bridge\.mjs/i.test(text);
  const matched = tokens.find((item) => text.includes(item.token));
  return { owned: local || bridge || Boolean(matched), clientId: matched?.clientId || "" };
}

function isCurrentEntry(blob, entry, mcpUrl) {
  const url = entryUrl(entry);
  if (url) return !mcpUrl || url === mcpUrl;
  return /stdio-bridge\.mjs/i.test(String(blob || ""));
}

const A_STAND_TOKEN_PATTERN = /\bast_[A-Za-z0-9_-]{6,}/g;

/**
 * A written entry that still carries an `ast_` token this daemon no longer issues (rotated or
 * revoked slot) can no longer authenticate — it must read as "needs update", never "configured".
 */
function hasStaleToken(blob, tokens) {
  const found = String(blob || "").match(A_STAND_TOKEN_PATTERN);
  if (!found || !found.length) return false;
  const live = new Set((tokens || []).map((item) => String(item?.token || "")).filter(Boolean));
  return found.some((token) => !live.has(token));
}

/**
 * `{ status: "missing" | "configured" | "outdated" | "conflict", code?, reason?, clientId? }`.
 * `conflict` means the caller must refuse to write or delete anything.
 */
export function inspectMcpEntry(descriptor, { mcpUrl = "", tokens = [] } = {}) {
  const spec = descriptor.mcp;
  const read = readFileText(spec.path);
  if (!read.ok) {
    return read.missing
      ? { status: "missing" }
      : { status: "conflict", code: MCP_JSON_INVALID, reason: "MCP 配置文件无法读取" };
  }

  if (spec.format === "toml") {
    const info = inspectCodexTomlMcp(read.text);
    if (info.status === "invalid" || info.status === "conflict") {
      return { status: "conflict", code: info.code, reason: info.reason };
    }
    if (info.status === "absent") return { status: "missing" };
    const cls = classifyEntryBlob(info.body, tokens);
    if (!cls.owned) {
      return { status: "conflict", code: FOREIGN_ASTAND_ENTRY, reason: "config.toml 中已存在指向其他服务的 a-stand 条目" };
    }
    const current = !mcpUrl || info.body.includes(mcpUrl) || /stdio-bridge\.mjs/i.test(info.body);
    const stale = hasStaleToken(info.body, tokens);
    return { status: current && !stale ? "configured" : "outdated", clientId: cls.clientId };
  }

  let data;
  try {
    data = JSON.parse(read.text);
  } catch {
    return { status: "conflict", code: MCP_JSON_INVALID, reason: "MCP 配置 JSON 解析失败" };
  }
  if (!isPlainObject(data)) return { status: "conflict", code: MCP_JSON_INVALID, reason: "MCP 配置根节点不是对象" };
  const container = data[spec.container];
  if (container !== undefined && !isPlainObject(container)) {
    return { status: "conflict", code: MCP_JSON_INVALID, reason: `MCP 配置的 ${spec.container} 不是对象` };
  }
  const entry = container?.[spec.key];
  if (entry === undefined) return { status: "missing" };
  const blob = JSON.stringify(entry ?? null);
  const cls = classifyEntryBlob(blob, tokens);
  if (!cls.owned) {
    return { status: "conflict", code: FOREIGN_ASTAND_ENTRY, reason: "已存在指向其他服务的 a-stand 条目，拒绝覆盖" };
  }
  const fresh = isCurrentEntry(blob, entry, mcpUrl) && !hasStaleToken(blob, tokens);
  return { status: fresh ? "configured" : "outdated", clientId: cls.clientId };
}
