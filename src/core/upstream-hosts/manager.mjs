import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_DAEMON_URL } from "../constants.mjs";
import { atomicWriteFileValidated, createBackup } from "./backup.mjs";
import {
  buildMcpEntry, findHostDescriptor, hostTargets, inspectMcpEntry, isLegacyAStandSkillDir,
  legacySkillsDir, listHostDescriptors,
} from "./catalog.mjs";
import {
  applyMarkerBlock, inspectCodexTomlMcp, inspectMarkerBlock, readFileText, removeCodexTomlMcp,
  removeMarkerBlock, removeMcpJsonEntry, renderMarkerBlock, renderMcpJsonEntry, upsertCodexTomlMcp,
  validateMcpJsonRemoved, validateMcpJsonText, CURSOR_MDC_FRONTMATTER,
} from "./markers.mjs";

/**
 * Controlled upstream-host adapter: detection, one-click configure and safe removal.
 *
 * Red line (docs/GUARDRAILS.md §1.5): only the `a-stand` MCP entry, the
 * `<!-- a-stand:start --> ... <!-- a-stand:end -->` rules block and the `skills/a-stand/` directory
 * are ever touched. Any ambiguity — malformed JSON, unpaired/duplicated markers, a duplicated or
 * malformed TOML section, or an `a-stand` entry that points somewhere foreign — is reported as a
 * conflict and NOTHING is written or deleted.
 */

export const RULE_MARKER_CONFLICT = "RULE_MARKER_CONFLICT";
export const HOST_NOT_INSTALLED = "HOST_NOT_INSTALLED";
export const HOST_UNKNOWN = "HOST_UNKNOWN";

const CODEX_WAKE_CLAUSE = [
  "> **Codex Mode B（mcp_long_poll）长轮询契约**：Codex 无后台自动唤醒；子任务未完结或返回 check-in 时，必须留在当前轮次持续调用 `agent_relay_poll` 拉取直到完成",
  "> （宿主工具超时 900s 时单次阻塞上限可达 600–800s，以 status 的 `defaultBlockingWaitSec` / `maxBlockingWaitSec` 为准）。",
  "> 已有工具句柄（cell/handle）仍在运行时原地等待该句柄，切勿结束本轮干等、切勿重复派单，也切勿使用门铃或 `wait-job.mjs`（门铃仅限 Mode A `terminal_doorbell` 宿主）。",
  "> Scoped `recover`/`ack` 仅用于用户主动发起的跨会话恢复。",
  "> Mode B (`mcp_long_poll`) on Codex: stay in `agent_relay_poll` long-poll in the current turn until jobs finish (single waits up to 600–800s on 900s-timeout hosts);",
  "> wait on existing cell/tool handles instead of re-dispatching duplicates, and never run a doorbell / `wait-job.mjs` (doorbells are Mode A `terminal_doorbell` only).",
].join("\n");

const FALLBACK_RULES = "# A.stand Delegation Gate\n\nDelegate to `oracle` / `hephaestus` via `agent_relay_ask`.\n";

function resolveOptions(options = {}) {
  return {
    homeDir: options.homeDir || os.homedir(),
    env: options.env || process.env,
    dataDir: options.dataDir || "",
    clientRegistry: options.clientRegistry || null,
    mcpUrl: options.mcpUrl || `${DEFAULT_DAEMON_URL}/mcp`,
    bridgeScript: options.bridgeScript || path.join(process.cwd(), "dist", "stdio-bridge.mjs"),
    rulesSourceFile: options.rulesSourceFile || path.join(process.cwd(), "plugin", "rules", "AGENTS.md"),
    skillsSourceDir: options.skillsSourceDir || path.join(process.cwd(), "plugin", "skills", "agent-relay"),
  };
}

/** Token index used only to recognise our own entries and attribute them to a client slot. */
function tokenIndex(registry) {
  if (!registry || typeof registry.listPublic !== "function") return [];
  const out = [];
  for (const client of registry.listPublic()) {
    const clientId = String(client?.id || "");
    const token = typeof registry.getSetupToken === "function" ? registry.getSetupToken(clientId) : "";
    if (clientId && token) out.push({ clientId, token });
  }
  return out;
}

function rulesBody(opts, hostId) {
  const read = readFileText(opts.rulesSourceFile);
  const base = read.ok && read.text.trim() ? read.text : FALLBACK_RULES;
  if (hostId !== "codex") return base;
  return `${base.replace(/\s+$/, "")}\n\n${CODEX_WAKE_CLAUSE}\n`;
}

// --- Rules / Skills inspection ----------------------------------------------------------------

function inspectRules(descriptor, opts) {
  if (!descriptor.rules) return { status: "none", path: "" };
  const primary = descriptor.rules.paths[0];
  let found = null;
  for (const file of descriptor.rules.paths) {
    const read = readFileText(file);
    if (!read.ok) {
      if (read.missing) continue;
      return { status: "conflict", code: RULE_MARKER_CONFLICT, path: file, reason: "规则文件无法读取" };
    }
    const info = inspectMarkerBlock(read.text);
    if (info.status === "conflict") return { status: "conflict", code: RULE_MARKER_CONFLICT, path: file, reason: info.reason };
    if (info.status === "single" && !found) found = { file, text: read.text, info };
  }
  if (!found) return { status: "missing", path: primary };
  const expected = renderMarkerBlock(rulesBody(opts, descriptor.id));
  const current = found.text.slice(found.info.start, found.info.end);
  return { status: current === expected ? "configured" : "outdated", path: found.file };
}

function listFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function skillsMatch(source, destination) {
  try {
    const left = listFiles(source).sort();
    const right = listFiles(destination).sort();
    if (left.length !== right.length || left.some((file, index) => file !== right[index])) return false;
    return left.every((file) =>
      fs.readFileSync(path.join(source, file)).equals(fs.readFileSync(path.join(destination, file))));
  } catch {
    return false;
  }
}

function inspectSkills(descriptor, opts) {
  let stat;
  try {
    stat = fs.statSync(descriptor.skillsDir);
  } catch {
    return { status: "missing" };
  }
  if (!stat.isDirectory()) return { status: "conflict", code: "SKILLS_PATH_INVALID", reason: "skills/a-stand 不是目录" };
  return { status: skillsMatch(opts.skillsSourceDir, descriptor.skillsDir) ? "configured" : "outdated" };
}

// --- Detection --------------------------------------------------------------------------------

const STATUS_LABEL = {
  configured: "已配置",
  outdated: "需更新",
  missing: "未配置",
  none: "不适用",
  conflict: "冲突",
};

function detectHost(descriptor, opts, tokens) {
  const mcp = inspectMcpEntry(descriptor, { mcpUrl: opts.mcpUrl, tokens });
  const rules = inspectRules(descriptor, opts);
  const skills = inspectSkills(descriptor, opts);

  const issues = [];
  for (const [part, target] of [[mcp, descriptor.mcp.path], [rules, rules.path], [skills, descriptor.skillsDir]]) {
    if (part.status === "conflict") issues.push({ code: part.code, message: part.reason || "", path: target });
  }
  const warnings = [];
  if (descriptor.overrideWarnPath && fs.existsSync(descriptor.overrideWarnPath)) {
    warnings.push("检测到 AGENTS.override.md，它会覆盖 A.stand 写入的 AGENTS.md 规则块。");
  }

  let installed = false;
  try {
    installed = fs.statSync(descriptor.root).isDirectory();
  } catch {}

  const parts = [mcp.status, rules.status, skills.status].filter((status) => status !== "none");
  let status;
  if (issues.length) status = "conflict";
  else if (!installed) status = "not_installed";
  else if (parts.every((value) => value === "configured")) status = "configured";
  else if (parts.every((value) => value === "missing")) status = "not_configured";
  else status = "needs_update";

  const summary = [
    `MCP ${STATUS_LABEL[mcp.status] || mcp.status}`,
    descriptor.rules ? `规则 ${STATUS_LABEL[rules.status] || rules.status}` : null,
    `Skills ${STATUS_LABEL[skills.status] || skills.status}`,
  ].filter(Boolean).join(" · ");

  return {
    id: descriptor.id,
    label: descriptor.label,
    iconKey: descriptor.iconKey,
    installed,
    status,
    clientId: mcp.clientId || "",
    mcpPath: descriptor.mcp.path,
    rulesPath: descriptor.rules ? rules.path || descriptor.rules.paths[0] : "",
    skillsDir: descriptor.skillsDir,
    mcpStatus: mcp.status,
    rulesStatus: rules.status,
    skillsStatus: skills.status,
    summary,
    message: issues.map((issue) => issue.message).filter(Boolean).join("；"),
    issues,
    warnings,
  };
}

/** Probe every supported host. The payload never contains a token or any header value. */
export function detectUpstreamHosts(options = {}) {
  const opts = resolveOptions(options);
  const tokens = tokenIndex(opts.clientRegistry);
  return listHostDescriptors(opts).map((descriptor) => detectHost(descriptor, opts, tokens));
}

function refusal(host, code, error) {
  return { ok: false, status: 409, code, error, fallbackRecommended: true, host };
}

function conflictRefusal(host) {
  if (host.status !== "conflict") return null;
  const issue = host.issues[0] || {};
  return refusal(host, issue.code || "HOST_CONFLICT", host.message || "检测到配置冲突，已拒绝自动写入");
}

// --- Configure --------------------------------------------------------------------------------

function ensureClientSlot(opts, descriptor, requestedId) {
  const registry = opts.clientRegistry;
  if (!registry || typeof registry.create !== "function") {
    throw Object.assign(new Error("缺少上游客户端注册表，无法分配客户端槽位"), { status: 500 });
  }
  const id = String(requestedId || "");
  if (id && typeof registry.getPublic === "function" && registry.getPublic(id)) {
    return { client: registry.getPublic(id), token: registry.getSetupToken?.(id) || "", created: false };
  }
  const created = registry.create({ label: descriptor.label, iconKey: descriptor.iconKey, reusePending: true });
  const newId = created?.client?.id || "";
  return {
    client: created?.client || null,
    token: created?.token || registry.getSetupToken?.(newId) || "",
    created: true,
  };
}

function writeMcp(descriptor, entry, changedFiles) {
  const spec = descriptor.mcp;
  const read = readFileText(spec.path);
  if (!read.ok && !read.missing) throw new Error("MCP 配置文件无法读取");
  const text = read.ok ? read.text : "";
  let next;
  if (spec.format === "toml") {
    next = upsertCodexTomlMcp(text, entry);
    if (!next.ok) throw Object.assign(new Error(next.reason || "MCP 配置写入被拒绝"), { code: next.code });
    atomicWriteFileValidated(spec.path, next.content, (value) => {
      const info = inspectCodexTomlMcp(value);
      if (info.status !== "present") return { ok: false, reason: info.reason || "config.toml 校验失败" };
      if (entry.url && !info.body.includes(entry.url)) return { ok: false, reason: "config.toml 未包含预期的 MCP 地址" };
      return { ok: true };
    });
  } else {
    atomicWriteFileValidated(
      spec.path,
      renderMcpJsonEntry(spec, text, entry),
      (value) => validateMcpJsonText(spec, value, entry)
    );
  }
  changedFiles.push(spec.path);
}

function writeRules(descriptor, opts, changedFiles) {
  if (!descriptor.rules) return;
  const body = rulesBody(opts, descriptor.id);
  descriptor.rules.paths.forEach((file, index) => {
    const read = readFileText(file);
    if (!read.ok && !read.missing) throw new Error("规则文件无法读取");
    let text = read.ok ? read.text : "";
    const hasBlock = read.ok && inspectMarkerBlock(text).status !== "absent";
    // A legacy rules file is only refreshed when it already carries our block.
    if (!hasBlock && index > 0) return;
    if (descriptor.rules.kind === "cursor_mdc" && !/^---\r?\n/.test(text)) {
      text = text ? `${CURSOR_MDC_FRONTMATTER}\n${text}` : CURSOR_MDC_FRONTMATTER;
    }
    const applied = applyMarkerBlock(text, body, { kind: descriptor.rules.kind });
    if (!applied.ok) throw Object.assign(new Error(applied.reason || "规则标记块写入被拒绝"), { code: applied.code });
    atomicWriteFileValidated(file, applied.content, (value) =>
      inspectMarkerBlock(value).status === "single" ? { ok: true } : { ok: false, reason: "规则文件标记块校验失败" });
    changedFiles.push(file);
  });
}

/**
 * Copy the bundled Skills into a sibling staging directory, verify it really is the bundled skill,
 * and only then swap it into place. A missing or corrupt source therefore never deletes the
 * Skills directory an earlier run installed.
 */
function writeSkills(descriptor, opts, changedFiles) {
  const target = descriptor.skillsDir;
  const stamp = `${process.pid}-${Date.now()}`;
  const staging = `${target}.tmp-${stamp}`;
  const previous = `${target}.old-${stamp}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    fs.cpSync(opts.skillsSourceDir, staging, { recursive: true });
    if (!fs.existsSync(path.join(staging, "SKILL.md"))) {
      throw Object.assign(new Error("Skills 源目录缺少 SKILL.md，已保留原有 Skills 目录"), { code: "SKILLS_SOURCE_INVALID" });
    }
  } catch (err) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
    throw err;
  }

  let moved = false;
  try {
    if (fs.existsSync(target)) { fs.renameSync(target, previous); moved = true; }
    fs.renameSync(staging, target);
  } catch (err) {
    if (moved) { try { fs.renameSync(previous, target); } catch {} }
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
    throw err;
  }
  if (moved) { try { fs.rmSync(previous, { recursive: true, force: true }); } catch {} }
  changedFiles.push(target);
}

/** One-click configure. Refuses with 409 + zero writes when the host state is ambiguous. */
export function configureUpstreamHost({ hostId, clientId = "", transport = "http", ...rest } = {}) {
  const opts = resolveOptions(rest);
  const descriptor = findHostDescriptor(hostId, opts);
  if (!descriptor) return { ok: false, status: 404, code: HOST_UNKNOWN, error: `未知的上游宿主：${hostId}` };

  const before = detectHost(descriptor, opts, tokenIndex(opts.clientRegistry));
  const blocked = conflictRefusal(before);
  if (blocked) return blocked;
  if (!before.installed) return refusal(before, HOST_NOT_INSTALLED, `未检测到本机已安装 ${descriptor.label}`);

  const slot = ensureClientSlot(opts, descriptor, clientId || before.clientId);
  if (!slot.token) throw Object.assign(new Error("无法获取上游客户端令牌"), { status: 500 });
  const entry = buildMcpEntry(descriptor, {
    transport: transport === "stdio" ? "stdio" : "http",
    url: opts.mcpUrl,
    token: slot.token,
    bridgeScript: opts.bridgeScript,
  });

  const backup = createBackup({ dataDir: opts.dataDir, hostId: descriptor.id, action: "configure", targets: hostTargets(descriptor) });
  const changedFiles = [];
  writeMcp(descriptor, entry, changedFiles);
  writeRules(descriptor, opts, changedFiles);
  writeSkills(descriptor, opts, changedFiles);

  return {
    ok: true,
    status: 200,
    host: detectHost(descriptor, opts, tokenIndex(opts.clientRegistry)),
    client: slot.client,
    backupDir: backup.dir,
    changedFiles,
    transport: transport === "stdio" ? "stdio" : "http",
  };
}

// --- Remove -----------------------------------------------------------------------------------

function removeMcpEntry(descriptor, changedFiles) {
  const spec = descriptor.mcp;
  const read = readFileText(spec.path);
  if (!read.ok) return;
  if (spec.format === "toml") {
    const next = removeCodexTomlMcp(read.text);
    if (!next.ok) throw Object.assign(new Error(next.reason || "config.toml 剥离被拒绝"), { code: next.code });
    if (!next.changed) return;
    atomicWriteFileValidated(spec.path, next.content, (value) =>
      inspectCodexTomlMcp(value).status === "absent" ? { ok: true } : { ok: false, reason: "剥离后仍残留 a-stand 节" });
    changedFiles.push(spec.path);
    return;
  }
  const next = removeMcpJsonEntry(spec, read.text);
  if (!next.changed) return;
  atomicWriteFileValidated(spec.path, next.content, (value) => validateMcpJsonRemoved(spec, value));
  changedFiles.push(spec.path);
}

function removeRulesBlock(descriptor, changedFiles) {
  if (!descriptor.rules) return;
  for (const file of descriptor.rules.paths) {
    const read = readFileText(file);
    if (!read.ok) continue;
    const next = removeMarkerBlock(read.text, { kind: descriptor.rules.kind });
    if (!next.ok) throw Object.assign(new Error(next.reason || "规则标记块剥离被拒绝"), { code: next.code });
    if (!next.changed) continue;
    if (next.deleteFile) {
      fs.rmSync(file, { force: true });
      changedFiles.push(file);
      continue;
    }
    atomicWriteFileValidated(file, next.content, (value) =>
      inspectMarkerBlock(value).status === "absent" ? { ok: true } : { ok: false, reason: "剥离后仍残留规则标记块" });
    changedFiles.push(file);
  }
}

/** Safe removal. Refuses with 409 + zero deletions when the host state is ambiguous. */
export function removeUpstreamHost({ hostId, revokeClient = false, ...rest } = {}) {
  const opts = resolveOptions(rest);
  const descriptor = findHostDescriptor(hostId, opts);
  if (!descriptor) return { ok: false, status: 404, code: HOST_UNKNOWN, error: `未知的上游宿主：${hostId}` };

  const before = detectHost(descriptor, opts, tokenIndex(opts.clientRegistry));
  const blocked = conflictRefusal(before);
  if (blocked) return blocked;

  const backup = createBackup({ dataDir: opts.dataDir, hostId: descriptor.id, action: "remove", targets: hostTargets(descriptor) });
  const changedFiles = [];
  removeMcpEntry(descriptor, changedFiles);
  removeRulesBlock(descriptor, changedFiles);
  if (fs.existsSync(descriptor.skillsDir)) {
    fs.rmSync(descriptor.skillsDir, { recursive: true, force: true });
    changedFiles.push(descriptor.skillsDir);
  }
  // Older builds installed the same bundled skill under `skills/agent-relay`; an unrelated user
  // skill that merely reuses the folder name is never touched.
  const legacy = legacySkillsDir(descriptor);
  if (isLegacyAStandSkillDir(legacy)) {
    fs.rmSync(legacy, { recursive: true, force: true });
    changedFiles.push(legacy);
  }

  let revokedClientId = "";
  if (revokeClient && before.clientId && typeof opts.clientRegistry?.delete === "function") {
    if (opts.clientRegistry.delete(before.clientId)) revokedClientId = before.clientId;
  }

  return {
    ok: true,
    status: 200,
    host: detectHost(descriptor, opts, tokenIndex(opts.clientRegistry)),
    backupDir: backup.dir,
    changedFiles,
    revokedClientId,
  };
}
