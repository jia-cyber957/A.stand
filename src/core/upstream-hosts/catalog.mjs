import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { presetByKey } from "../clients-presets.mjs";
import { inspectCodexTomlMcp, readFileText } from "./markers.mjs";

/**
 * Declarative catalogue of the supported upstream AI hosts.
 *
 * Every descriptor is pure data plus path resolution: it says WHERE a host keeps its MCP config,
 * its persistent rules file and its Skills directory, and which key/table shape the `a-stand`
 * entry must take there. Discovery and inspection are read-only. The manager owns controlled writes.
 *
 * `homeDir` / `env` are injectable so offline tests never touch the real %USERPROFILE%.
 */

export const A_STAND_KEY = "a-stand";

function firstExisting(candidates) {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return candidates[0];
}

// Host declarations below specify only differences from the common JSON/HTTP + stdio client.
function host(id, root, {
  label = presetByKey(id)?.label || id, iconKey = id, mcpPath = path.join(root, "mcp.json"),
  format = "json", container = "mcpServers", http, stdio = "command", toolTimeout,
  rules = ["AGENTS.md"], kind = "markdown", overrideWarnPath,
} = {}) {
  return {
    id, label, iconKey, root,
    mcp: {
      path: mcpPath, format, stdio,
      ...(format === "toml" ? { table: "mcp_servers.a-stand" } : { container, key: A_STAND_KEY }),
      http: { urlKey: "url", headersKey: "headers", ...http },
    },
    rules: rules && { kind, paths: rules.map(file => path.join(root, file)) },
    skillsDir: path.join(root, "skills", A_STAND_KEY),
    ...(toolTimeout && { toolTimeout: Object.freeze({ ...toolTimeout }) }),
    ...(overrideWarnPath && { overrideWarnPath }),
  };
}

export function listHostDescriptors({ homeDir = os.homedir(), env = process.env } = {}) {
  const home = path.resolve(homeDir || os.homedir());
  const join = (...parts) => path.join(home, ...parts);
  const envDir = name => typeof env?.[name] === "string" ? env[name].trim() : "";
  const gemini = join(".gemini", "config");
  const claude = envDir("CLAUDE_CONFIG_DIR");
  const codex = envDir("CODEX_HOME") || join(".codex");
  const windsurf = join(".codeium", "windsurf");
  const codebuddy = join(".codebuddy");
  const opencode = path.join(envDir("XDG_CONFIG_HOME") || join(".config"), "opencode");
  return [
    host("antigravity", gemini, {
      mcpPath: path.join(gemini, "mcp_config.json"), http: { urlKey: "serverUrl", fixed: { timeoutSeconds: 900 } },
      toolTimeout: { key: "timeoutSeconds", unit: "s", value: 900 },
      rules: ["AGENTS.md", "GEMINI.md"],
    }),
    host("cursor", join(".cursor"), { rules: ["rules/a-stand.mdc"], kind: "cursor_mdc" }),
    host("codex", codex, {
      label: "Codex", mcpPath: path.join(codex, "config.toml"), format: "toml",
      http: { headersKey: "http_headers", fixed: { tool_timeout_sec: 900 } },
      toolTimeout: { key: "tool_timeout_sec", unit: "s", value: 900 },
      overrideWarnPath: path.join(codex, "AGENTS.override.md"),
    }),
    host("claude-code", claude || join(".claude"), {
      mcpPath: path.join(claude || home, ".claude.json"), http: { type: "http", fixed: { timeout: 900000 } },
      toolTimeout: { key: "timeout", unit: "ms", value: 900000 },
      rules: ["CLAUDE.md"],
    }),
    host("windsurf", windsurf, {
      mcpPath: path.join(windsurf, "mcp_config.json"), http: { urlKey: "serverUrl" }, rules: ["memories/global_rules.md"],
    }),
    host("workbuddy", envDir("WORKBUDDY_CONFIG_DIR") || join(".workbuddy"), { http: { type: "http" }, rules: null }),
    host("codebuddy", codebuddy, {
      label: "CodeBuddy", iconKey: "workbuddy", http: { type: "http" },
      mcpPath: firstExisting([path.join(codebuddy, ".mcp.json"), path.join(codebuddy, "mcp.json"), join(".codebuddy.json")]),
      rules: [path.basename(firstExisting([path.join(codebuddy, "CODEBUDDY.md"), path.join(codebuddy, "CODEBUDDY.mdc")]))],
    }),
    host("opencode", opencode, {
      mcpPath: path.join(opencode, "opencode.json"), container: "mcp", stdio: "opencode",
      http: { type: "remote", fixed: { enabled: true, timeout: 900000 } },
      toolTimeout: { key: "timeout", unit: "ms", value: 900000 },
    }),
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
    // Only the timeout applies to stdio tool calls; never leak HTTP url/header/type fields.
    const timeoutField = descriptor.toolTimeout ? { [descriptor.toolTimeout.key]: descriptor.toolTimeout.value } : {};
    if (spec.stdio === "opencode") {
      return { type: "local", command: ["node", bridgeScript, "--url", url, "--token", token], enabled: true, ...timeoutField };
    }
    return { command: "node", args: [bridgeScript, "--url", url, "--token", token], ...timeoutField };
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

// Only the actual endpoint and credential fields identify an installation. A local URL in
// a comment or an unrelated field must not grant permission to replace a foreign entry.
function classifyEndpoint(url, credentials, mcpUrl, tokens) {
  if (typeof url !== "string" || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/mcp\/?$/i.test(url)) {
    return { status: "conflict", code: FOREIGN_ASTAND_ENTRY, reason: "已存在指向其他服务的 a-stand 条目，拒绝覆盖" };
  }
  const values = new Set(credentials.filter(Boolean));
  const slot = values.size === 1 && tokens.find(item => values.has(item.token));
  const fresh = slot && (!mcpUrl || url === mcpUrl);
  return { status: fresh ? "configured" : "outdated", clientId: slot?.clientId || "" };
}

function inspectJsonEntry(entry, mcpUrl, tokens) {
  const args = Array.isArray(entry?.command) ? entry.command : entry?.args;
  if (Array.isArray(args) && args.some(arg => /(?:^|[\\/])stdio-bridge\.mjs$/i.test(arg))) {
    const option = key => args.includes(key) ? args[args.indexOf(key) + 1] : null;
    return classifyEndpoint(option("--url"), [option("--token")], mcpUrl, tokens);
  }
  const headers = entry?.headers;
  const bearer = typeof headers?.Authorization === "string" ? headers.Authorization.replace(/^Bearer\s+/i, "") : "";
  return classifyEndpoint(entry?.url ?? entry?.serverUrl ?? entry?.endpoint, [bearer, headers?.["X-Astand-Token"]], mcpUrl, tokens);
}

function inspectTomlEntry(body, mcpUrl, tokens) {
  // Only read the supported Codex fields. The TOML scanner has already validated the section.
  const args = body.match(/^\s*args\s*=\s*\[([^\]]*)\]/m)?.[1];
  if (args && /stdio-bridge\.mjs["']/i.test(args)) {
    const url = args.match(/["']--url["']\s*,\s*["']([^"']+)["']/)?.[1];
    const token = args.match(/["']--token["']\s*,\s*["']([^"']+)["']/)?.[1];
    return classifyEndpoint(url, [token], mcpUrl, tokens);
  }
  const url = body.match(/^\s*url\s*=\s*["']([^"']+)["']/m)?.[1];
  const credentials = [...body.matchAll(/(?:Authorization|X-Astand-Token)["']?\s*=\s*["'](?:Bearer\s+)?([^"']+)["']/gi)];
  return classifyEndpoint(url, credentials.map(match => match[1]), mcpUrl, tokens);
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
    return inspectTomlEntry(info.body, mcpUrl, tokens);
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
  return inspectJsonEntry(entry, mcpUrl, tokens);
}

/**
 * Read the MCP tool timeout (in seconds) configured for THIS slot's owned `a-stand` entry.
 * Fail-closed (`null`) on missing slot token, unknown host, foreign/conflicting/missing entry,
 * parse errors or missing/invalid timeout fields. Never returns tokens or arbitrary config fields.
 */
export function readHostConfiguredToolTimeoutSec({ hostId, token, env = process.env, home = os.homedir() } = {}) {
  try {
    if (typeof token !== "string" || !token.trim()) return null;
    const descriptor = findHostDescriptor(hostId, { homeDir: home, env: env || process.env });
    if (!descriptor?.toolTimeout) return null;
    const { key, unit } = descriptor.toolTimeout;
    const read = readFileText(descriptor.mcp.path);
    if (!read.ok) return null;
    const owned = inspectMcpEntry(descriptor, { mcpUrl: "", tokens: [{ clientId: "self", token }] });
    if (owned.status !== "configured") return null;
    let raw;
    if (descriptor.mcp.format === "toml") {
      const info = inspectCodexTomlMcp(read.text);
      if (info.status !== "present") return null;
      const pattern = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*([0-9]+(?:\\.[0-9]+)?)[ \\t]*(?:#.*)?$`, "m");
      raw = info.body.match(pattern)?.[1];
    } else {
      const entry = JSON.parse(read.text)?.[descriptor.mcp.container]?.[descriptor.mcp.key];
      if (!isPlainObject(entry)) return null;
      raw = entry[key];
    }
    const value = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
    const seconds = unit === "ms" ? value / 1000 : value;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}
