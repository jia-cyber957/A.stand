/**
 * 离线单测 — 本机 AI 宿主受控适配（探测 / 配置 / 安全剥离 / 冲突熔断）。
 *
 * 绝不触碰真实 %USERPROFILE%：`homeDir` / `env` / 规则与 Skills 源全部指向 `os.tmpdir()` 下的
 * 临时目录，每个用例都带显式超时并在 `t.after` 中递归清理。HTTP 断言只在端口 0 上拉起一次
 * `createDaemonHttpServer`，并在 finally 中关闭。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ClientRegistry } from "../src/core/clients.mjs";
import { checkUpstreamAdapters, listHostDescriptors } from "../src/core/upstream/index.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import {
  atomicWriteFileValidated,
  configureUpstreamHost,
  CURSOR_MDC_FRONTMATTER,
  detectUpstreamHosts,
  inspectCodexTomlMcp,
  inspectMarkerBlock,
  listBackups,
  removeCodexTomlMcp,
  removeMarkerBlock,
  removeUpstreamHost,
  applyMarkerBlock,
  upsertCodexTomlMcp,
} from "../src/core/upstream-hosts/index.mjs";

const TIMEOUT = 15000;
const MCP_URL = "http://127.0.0.1:3426/mcp";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-upstream-hosts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const rulesSourceFile = path.join(root, "plugin", "rules", "AGENTS.md");
  const skillsSourceDir = path.join(root, "plugin", "skills", "agent-relay");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.dirname(rulesSourceFile), { recursive: true });
  fs.mkdirSync(path.join(skillsSourceDir, "references"), { recursive: true });
  fs.writeFileSync(rulesSourceFile, "# A.stand Delegation Gate\n\ndelegate to oracle / hephaestus\n");
  fs.writeFileSync(path.join(skillsSourceDir, "SKILL.md"), "# bundled skill\n");
  fs.writeFileSync(path.join(skillsSourceDir, "references", "guide.md"), "# guide\n");

  const registry = new ClientRegistry(new RelayStore(dataDir), dataDir);
  const options = {
    homeDir: home,
    env: {},
    dataDir,
    clientRegistry: registry,
    mcpUrl: MCP_URL,
    bridgeScript: path.join(root, "stdio-bridge.mjs"),
    rulesSourceFile,
    skillsSourceDir,
  };
  return { root, home, dataDir, registry, options, host: (id) => detectUpstreamHosts(options).find((h) => h.id === id) };
}

const install = (home, ...parts) => {
  const dir = path.join(home, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const read = (file) => fs.readFileSync(file, "utf8");

test("HTTP and stdio probes verify the endpoint and credential fields, never unrelated text", { timeout: TIMEOUT }, t => {
  const fx = fixture(t);
  for (const host of listHostDescriptors(fx.options)) {
    fs.mkdirSync(host.root, { recursive: true });
    const result = configureUpstreamHost({ ...fx.options, hostId: host.id, transport: "stdio" });
    assert.equal(result.host.mcpStatus, "configured", host.id);
    const changed = read(host.mcp.path).replace(MCP_URL, "http://127.0.0.1:8888/mcp");
    write(host.mcp.path, changed);
    assert.equal(fx.host(host.id).mcpStatus, "outdated", host.id);
  }
  const cursor = fx.host("cursor");
  const token = fx.registry.getSetupToken(cursor.clientId);
  const save = entry => write(cursor.mcpPath, JSON.stringify({ mcpServers: { "a-stand": entry } }));
  save({ url: MCP_URL, note: token });
  assert.equal(fx.host("cursor").mcpStatus, "outdated");
  save({ url: "https://example.org/127.0.0.1/mcp", headers: { Authorization: "Bearer " + token }, note: MCP_URL });
  const before = read(cursor.mcpPath);
  assert.equal(configureUpstreamHost({ ...fx.options, hostId: "cursor" }).code, "FOREIGN_ASTAND_ENTRY");
  assert.equal(removeUpstreamHost({ ...fx.options, hostId: "cursor" }).code, "FOREIGN_ASTAND_ENTRY");
  assert.equal(read(cursor.mcpPath), before);
});

test("read-only upstream checks match managed configuration, historical handshakes and live wake policy", { timeout: TIMEOUT }, async t => {
  const fx = fixture(t);
  fx.registry.store.updateTopSettings({ asyncBackgroundMode: true });
  const server = await createDaemonHttpServer({
    port: 0, store: fx.registry.store, clientRegistry: fx.registry,
    orchestrator: { getDashboardState: async () => ({ settings: { enabled: true } }) },
  });
  t.after(() => server.close());
  const options = { ...fx.options, port: server.port, mcpUrl: server.mcpUrl() };
  for (const host of listHostDescriptors(options)) {
    fs.mkdirSync(host.root, { recursive: true });
    const result = configureUpstreamHost({ ...options, hostId: host.id });
    assert.equal(result.host.status, "configured", host.id);
    if (host.id === "antigravity") fx.registry.recordHandshake(result.client.id, { name: host.label, transport: "http" });
    if (host.id === "claude-code") fx.registry.update(result.client.id, { enabled: false, wakeMode: "mcp_long_poll" });
  }
  const before = ["clients.json", "secrets.json", "settings.json"].map(file => path.join(fx.dataDir, file));
  const snapshot = before.map(read);
  const result = await checkUpstreamAdapters(options);
  assert.equal(result.reachable, true);
  assert.equal(result.hosts.length, 8);
  for (const host of result.hosts) {
    assert.equal(host.installed, true);
    assert.equal(host.status, "configured", host.id);
    assert.equal(host.handshake, host.id === "antigravity");
    assert.equal(host.enabled, host.id !== "claude-code");
    assert.equal(host.doorbellCapable, ["antigravity", "claude-code"].includes(host.id));
    assert.equal(host.wakeMode, host.id === "antigravity" ? "terminal_doorbell" : "mcp_long_poll");
  }
  assert.deepEqual(before.map(read), snapshot);
  assert.doesNotMatch(JSON.stringify(result), /ast_|cli_|astand-upstream-hosts-|Bearer/);
  const missing = path.join(fx.root, "unused");
  const detached = await checkUpstreamAdapters({ ...options, dataDir: missing });
  assert.equal(detached.reachable, false, "another data directory must not count as this daemon");
  assert.ok(detached.hosts.every(h => !h.handshake && h.enabled === null && h.mcpStatus === "outdated"));
  assert.ok(!fs.existsSync(missing), "inspection must not initialize the data directory");
});

test("upstream inspection does not create credentials or infer an active connection from a missing slot", { timeout: TIMEOUT }, async t => {
  const fx = fixture(t);
  const root = install(fx.home, ".cursor");
  const file = write(path.join(root, "mcp.json"), JSON.stringify({ mcpServers: { "a-stand": { url: MCP_URL } } }));
  const before = read(file);
  const { reachable, hosts } = await checkUpstreamAdapters({ ...fx.options, port: 0 });
  assert.equal(reachable, false);
  assert.equal(hosts.find(h => h.id === "cursor").mcpStatus, "outdated");
  assert.ok(hosts.filter(h => h.id !== "cursor").every(h => !h.installed && h.status === "not_installed"));
  assert.equal(read(file), before);
  assert.equal(fx.registry.listPublic().length, 0);
});

test("detection reports all five host states and never leaks a token", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);

  // configured — written through the real controlled writer.
  install(fx.home, ".gemini", "config");
  assert.equal(configureUpstreamHost({ hostId: "antigravity", ...fx.options }).ok, true);

  // needs_update — our entry exists but points at another port.
  install(fx.home, ".cursor");
  write(path.join(fx.home, ".cursor", "mcp.json"), JSON.stringify({
    mcpServers: { "a-stand": { url: "http://127.0.0.1:9999/mcp", headers: {} } },
  }, null, 2));

  // not_configured — installed, nothing of ours.
  install(fx.home, ".codex");

  // conflict — malformed MCP JSON.
  install(fx.home, ".claude");
  write(path.join(fx.home, ".claude.json"), "{ not json");

  const hosts = detectUpstreamHosts(fx.options);
  assert.equal(hosts.length, 8);
  assert.equal(fx.host("antigravity").status, "configured");
  assert.equal(fx.host("cursor").status, "needs_update");
  assert.equal(fx.host("codex").status, "not_configured");
  assert.equal(fx.host("claude-code").status, "conflict");
  assert.equal(fx.host("windsurf").status, "not_installed");

  const antigravity = fx.host("antigravity");
  assert.equal(antigravity.installed, true);
  assert.equal(antigravity.mcpStatus, "configured");
  assert.equal(antigravity.rulesStatus, "configured");
  assert.equal(antigravity.skillsStatus, "configured");
  assert.equal(typeof antigravity.summary, "string");
  assert.ok(antigravity.clientId, "an existing entry is attributed to its client slot");

  const conflict = fx.host("claude-code");
  assert.equal(conflict.issues[0].code, "MCP_JSON_INVALID");
  assert.ok(conflict.message.includes("JSON"));

  // Every field the console renders must be present, and no token may ride along.
  const token = fx.registry.getSetupToken(antigravity.clientId);
  assert.ok(token.length > 8);
  assert.ok(!JSON.stringify(hosts).includes(token), "detection output must never carry a plaintext token");
  for (const host of hosts) {
    for (const field of ["id", "label", "iconKey", "installed", "status", "clientId", "mcpPath", "rulesPath", "skillsDir", "mcpStatus", "rulesStatus", "skillsStatus", "summary", "message", "issues", "warnings"]) {
      assert.ok(field in host, `${host.id} is missing ${field}`);
    }
  }
});

test("Antigravity entry uses serverUrl + headers + timeoutSeconds 900", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".gemini", "config");
  const result = configureUpstreamHost({ hostId: "antigravity", ...fx.options });
  assert.equal(result.ok, true);

  const config = JSON.parse(read(path.join(fx.home, ".gemini", "config", "mcp_config.json")));
  const entry = config.mcpServers["a-stand"];
  assert.equal(entry.serverUrl, MCP_URL);
  assert.equal(entry.timeoutSeconds, 900);
  assert.equal(entry.url, undefined, "Antigravity must not receive a `url` key");
  const token = fx.registry.getSetupToken(result.client.id);
  assert.equal(entry.headers.Authorization, `Bearer ${token}`);
  assert.equal(entry.headers["X-Astand-Token"], token);

  const rules = read(path.join(fx.home, ".gemini", "config", "AGENTS.md"));
  assert.ok(rules.includes("<!-- a-stand:start -->") && rules.includes("<!-- a-stand:end -->"));
  assert.ok(fs.existsSync(path.join(fx.home, ".gemini", "config", "skills", "a-stand", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(fx.home, ".gemini", "config", "skills", "a-stand", "references", "guide.md")));

  // stdio transport writes the bridge instead of an HTTP entry.
  const stdio = configureUpstreamHost({ hostId: "antigravity", transport: "stdio", ...fx.options });
  assert.equal(stdio.ok, true);
  const bridged = JSON.parse(read(path.join(fx.home, ".gemini", "config", "mcp_config.json"))).mcpServers["a-stand"];
  assert.equal(bridged.command, "node");
  assert.ok(bridged.args[0].endsWith("stdio-bridge.mjs"));
});

test("Codex config.toml upsert and remove preserve comments and other tables", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".codex");
  const tomlPath = path.join(fx.home, ".codex", "config.toml");
  const original = [
    "# top comment",
    'model = "gpt-5"',
    "",
    "[mcp_servers.other]",
    'command = "node"',
    'args = ["other.js"]',
    "",
    "[tools]",
    "web_search = true",
    "",
  ].join("\n");
  write(tomlPath, original);

  const configured = configureUpstreamHost({ hostId: "codex", ...fx.options });
  assert.equal(configured.ok, true);
  const after = read(tomlPath);
  for (const kept of ["# top comment", 'model = "gpt-5"', "[mcp_servers.other]", 'args = ["other.js"]', "[tools]", "web_search = true"]) {
    assert.ok(after.includes(kept), `must preserve ${kept}`);
  }
  assert.ok(after.includes("[mcp_servers.a-stand]"));
  assert.ok(after.includes(`url = "${MCP_URL}"`));
  assert.ok(after.includes("http_headers = {"));
  assert.ok(after.includes("tool_timeout_sec = 900"));
  assert.equal(fx.host("codex").mcpStatus, "configured");

  const removed = removeUpstreamHost({ hostId: "codex", ...fx.options });
  assert.equal(removed.ok, true);
  const cleaned = read(tomlPath);
  assert.ok(!cleaned.includes("[mcp_servers.a-stand]"));
  assert.ok(!cleaned.includes(MCP_URL));
  for (const kept of ["# top comment", "[mcp_servers.other]", "[tools]"]) assert.ok(cleaned.includes(kept), `remove must preserve ${kept}`);
});

test("every write is preceded by a backup and validated atomically", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  const gemini = install(fx.home, ".gemini", "config");
  const mcpPath = write(path.join(gemini, "mcp_config.json"), JSON.stringify({ mcpServers: { other: { url: "http://x" } } }, null, 2));
  const rulesPath = write(path.join(gemini, "AGENTS.md"), "# my own rules\n");
  const originalMcp = read(mcpPath);
  const originalRules = read(rulesPath);

  const result = configureUpstreamHost({ hostId: "antigravity", ...fx.options });
  assert.equal(result.ok, true);
  assert.ok(result.backupDir && fs.existsSync(result.backupDir), "a backup directory is created before writing");
  const manifest = JSON.parse(read(path.join(result.backupDir, "manifest.json")));
  assert.equal(manifest.hostId, "antigravity");
  assert.equal(manifest.action, "configure");
  const mcpEntry = manifest.entries.find((entry) => entry.source === path.resolve(mcpPath));
  const rulesEntry = manifest.entries.find((entry) => entry.source === path.resolve(rulesPath));
  assert.ok(mcpEntry && rulesEntry, "both pre-existing targets are recorded in the manifest");
  assert.equal(read(path.join(result.backupDir, mcpEntry.backup)), originalMcp, "the backup holds the pre-write bytes");
  assert.equal(read(path.join(result.backupDir, rulesEntry.backup)), originalRules);
  assert.ok(listBackups(fx.dataDir).length >= 1);
  // The unrelated MCP server survived the controlled write.
  assert.ok(JSON.parse(read(mcpPath)).mcpServers.other);

  // A validator that refuses must leave the target byte-identical and drop no temp file behind.
  const guarded = path.join(fx.root, "guarded.json");
  fs.writeFileSync(guarded, "original\n");
  assert.throws(() => atomicWriteFileValidated(guarded, "new\n", () => ({ ok: false, reason: "nope", code: "X" })), /nope/);
  assert.equal(read(guarded), "original\n");
  assert.equal(fs.readdirSync(path.dirname(guarded)).filter((name) => name.endsWith(".tmp")).length, 0);

  assert.throws(() => atomicWriteFileValidated(guarded, "new\n", () => ({ ok: false, reason: "second pass" })), /second pass/);
  assert.equal(read(guarded), "original\n");
  atomicWriteFileValidated(guarded, "accepted\n", (text) => (text === "accepted\n" ? { ok: true } : { ok: false, reason: "bad" }));
  assert.equal(read(guarded), "accepted\n");
});

test("circuit breaker refuses corrupted JSON, broken markers and foreign entries with zero writes", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".gemini", "config");
  install(fx.home, ".cursor");
  install(fx.home, ".codex");
  install(fx.home, ".claude");

  const cases = [
    {
      hostId: "antigravity",
      file: path.join(fx.home, ".gemini", "config", "mcp_config.json"),
      content: "{ \"mcpServers\": ",
      code: "MCP_JSON_INVALID",
    },
    {
      hostId: "cursor",
      file: path.join(fx.home, ".cursor", "rules", "a-stand.mdc"),
      content: "<!-- a-stand:start -->\nonly a start marker\n",
      code: "RULE_MARKER_CONFLICT",
    },
    {
      hostId: "codex",
      file: path.join(fx.home, ".codex", "AGENTS.md"),
      content: "<!-- a-stand:start -->\na\n<!-- a-stand:end -->\n<!-- a-stand:start -->\nb\n<!-- a-stand:end -->\n",
      code: "RULE_MARKER_CONFLICT",
    },
    {
      hostId: "claude-code",
      file: path.join(fx.home, ".claude.json"),
      content: JSON.stringify({ mcpServers: { "a-stand": { url: "https://example.com/mcp" } } }, null, 2),
      code: "FOREIGN_ASTAND_ENTRY",
    },
  ];

  for (const item of cases) {
    write(item.file, item.content);
    const before = read(item.file);
    const configure = configureUpstreamHost({ hostId: item.hostId, ...fx.options });
    assert.equal(configure.ok, false, `${item.hostId} configure must be refused`);
    assert.equal(configure.status, 409);
    assert.equal(configure.code, item.code);
    assert.equal(configure.fallbackRecommended, true);
    assert.equal(configure.host.status, "conflict");
    assert.equal(read(item.file), before, `${item.hostId} must not be mutated`);

    const remove = removeUpstreamHost({ hostId: item.hostId, ...fx.options });
    assert.equal(remove.ok, false);
    assert.equal(remove.status, 409);
    assert.equal(remove.fallbackRecommended, true);
    assert.equal(read(item.file), before, `${item.hostId} must not be deleted from`);

    // A refused run must not even leave a backup behind — nothing was about to change.
    assert.equal(listBackups(fx.dataDir).length, 0, `${item.hostId} refusal must not create backups`);
  }

  // An unknown host is a 404, never a blind write.
  assert.equal(configureUpstreamHost({ hostId: "nope", ...fx.options }).status, 404);
  assert.equal(removeUpstreamHost({ hostId: "nope", ...fx.options }).status, 404);
});

test("safe removal keeps other MCP servers, custom rules and other skills", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  const cursor = install(fx.home, ".cursor");
  const mcpPath = write(path.join(cursor, "mcp.json"), JSON.stringify({
    mcpServers: {
      other: { command: "node", args: ["other.js"] },
      "a-stand": { url: MCP_URL, headers: { Authorization: "Bearer x" } },
    },
  }, null, 2));
  const rulesPath = write(path.join(cursor, "rules", "a-stand.mdc"), [
    "---",
    "description: my own rules",
    "alwaysApply: true",
    "---",
    "",
    "keep my custom rule",
    "",
    "<!-- a-stand:start -->",
    "stale body",
    "<!-- a-stand:end -->",
    "",
    "tail custom rule",
    "",
  ].join("\n"));
  write(path.join(cursor, "skills", "other-skill", "SKILL.md"), "# other\n");
  write(path.join(cursor, "skills", "a-stand", "SKILL.md"), "# ours\n");

  const removed = removeUpstreamHost({ hostId: "cursor", revokeClient: true, ...fx.options });
  assert.equal(removed.ok, true);

  const config = JSON.parse(read(mcpPath));
  assert.deepEqual(Object.keys(config.mcpServers), ["other"]);
  assert.equal(config.mcpServers.other.args[0], "other.js");

  const rules = read(rulesPath);
  assert.ok(rules.includes("keep my custom rule") && rules.includes("tail custom rule"));
  assert.ok(!rules.includes("a-stand:start") && !rules.includes("stale body"));

  assert.ok(fs.existsSync(path.join(cursor, "skills", "other-skill", "SKILL.md")));
  assert.equal(fs.existsSync(path.join(cursor, "skills", "a-stand")), false);
  assert.equal(removed.revokedClientId, "", "no slot was ever created for this host");

  // A Cursor rules file that held nothing but our frontmatter + block is removed outright.
  const windsurfHome = install(fx.home, ".codeium", "windsurf");
  const mdc = write(path.join(windsurfHome, "memories", "global_rules.md"), "custom\n\n<!-- a-stand:start -->\nx\n<!-- a-stand:end -->\n");
  const again = configureUpstreamHost({ hostId: "windsurf", ...fx.options });
  assert.equal(again.ok, true);
  assert.equal(removeUpstreamHost({ hostId: "windsurf", ...fx.options }).ok, true);
  assert.equal(read(mdc).includes("a-stand:start"), false);
});

test("rule markers and Codex TOML refuse every ambiguous shape without mutating", { timeout: TIMEOUT }, () => {
  // --- marker isolation ---
  const clean = "# mine\n\n<!-- a-stand:start -->\nbody\n<!-- a-stand:end -->\n\ntail\n";
  assert.equal(inspectMarkerBlock(clean).status, "single");
  assert.equal(inspectMarkerBlock("# mine\n").status, "absent");
  for (const broken of [
    "<!-- a-stand:start -->\nno end\n",
    "<!-- a-stand:end -->\nno start\n",
    "<!-- a-stand:end -->\n<!-- a-stand:start -->\nreversed\n",
    "<!-- a-stand:start -->\na\n<!-- a-stand:end -->\n<!-- a-stand:start -->\nb\n<!-- a-stand:end -->\n",
  ]) {
    const info = inspectMarkerBlock(broken);
    assert.equal(info.status, "conflict");
    assert.equal(info.code, "RULE_MARKER_CONFLICT");
    assert.equal(applyMarkerBlock(broken, "x").ok, false);
    assert.equal(removeMarkerBlock(broken).ok, false);
    assert.equal(applyMarkerBlock(broken, "x").content, undefined, "a conflict never returns rewritten text");
  }

  const inserted = applyMarkerBlock("# mine\n", "rules");
  assert.ok(inserted.ok && inserted.content.includes("<!-- a-stand:start -->"));
  const removed = removeMarkerBlock(inserted.content);
  assert.ok(removed.ok && removed.changed);
  assert.ok(!removed.content.includes("a-stand:start"));
  assert.ok(removed.content.includes("# mine"));
  assert.equal(removed.deleteFile, false);

  const mdc = applyMarkerBlock(CURSOR_MDC_FRONTMATTER, "rules", { kind: "cursor_mdc" });
  assert.ok(mdc.ok);
  const mdcRemoved = removeMarkerBlock(mdc.content, { kind: "cursor_mdc" });
  assert.equal(mdcRemoved.deleteFile, true, "a Cursor rule file that only holds our frontmatter is deleted");
  const mdcWithCustom = removeMarkerBlock(
    applyMarkerBlock(`${CURSOR_MDC_FRONTMATTER}\nmy rule\n`, "rules", { kind: "cursor_mdc" }).content,
    { kind: "cursor_mdc" }
  );
  assert.equal(mdcWithCustom.deleteFile, false);
  assert.ok(mdcWithCustom.content.includes("my rule"));

  // --- Codex TOML ---
  const base = "# c\n[mcp_servers.other]\ncommand = \"node\"\n";
  assert.equal(inspectCodexTomlMcp(base).status, "absent");
  assert.equal(inspectCodexTomlMcp("").status, "absent");

  // A `[` inside a string is never a table header.
  const tricky = 'note = "see [mcp_servers.a-stand] docs"\nargs = [\n  ["x"]\n]\n';
  assert.equal(inspectCodexTomlMcp(tricky).status, "absent");
  const upserted = upsertCodexTomlMcp(tricky, { url: MCP_URL, http_headers: { Authorization: "Bearer t" }, tool_timeout_sec: 900 });
  assert.ok(upserted.ok);
  assert.ok(upserted.content.includes('note = "see [mcp_servers.a-stand] docs"'), "string content survives");
  assert.ok(upserted.content.includes('["x"]'), "array values survive");
  assert.ok(upserted.content.includes("[mcp_servers.a-stand]"));

  // Duplicate sections, inline keys and malformed headers are refused, never repaired.
  const duplicate = "[mcp_servers.a-stand]\nurl = \"a\"\n[mcp_servers.a-stand]\nurl = \"b\"\n";
  assert.equal(inspectCodexTomlMcp(duplicate).code, "TOML_CONFLICT");
  assert.equal(upsertCodexTomlMcp(duplicate, { url: "c" }).ok, false);
  assert.equal(removeCodexTomlMcp(duplicate).ok, false);

  const inline = "[mcp_servers]\na-stand = { url = \"x\" }\n";
  assert.equal(inspectCodexTomlMcp(inline).code, "TOML_CONFLICT");
  assert.equal(upsertCodexTomlMcp(inline, { url: "c" }).ok, false);

  const malformed = "[mcp_servers.a-stand\nurl = \"x\"\n";
  assert.equal(inspectCodexTomlMcp(malformed).code, "TOML_INVALID");
  assert.equal(upsertCodexTomlMcp(malformed, { url: "c" }).ok, false);
  assert.equal(removeCodexTomlMcp(malformed).ok, false);

  // Sub-tables of a-stand belong to the section and are removed with it.
  const withSub = "[mcp_servers.a-stand]\nurl = \"a\"\n\n[mcp_servers.a-stand.env]\nA = \"1\"\n\n[tools]\nweb = true\n";
  const stripped = removeCodexTomlMcp(withSub);
  assert.ok(stripped.ok);
  assert.ok(!stripped.content.includes("mcp_servers.a-stand"));
  assert.ok(stripped.content.includes("[tools]"));
});

test("daemon routes expose detection, configure, remove and conflict fallback", { timeout: TIMEOUT }, async (t) => {
  const fx = fixture(t);
  install(fx.home, ".gemini", "config");
  install(fx.home, ".claude");
  const broken = write(path.join(fx.home, ".claude.json"), "{ broken");

  const server = await createDaemonHttpServer({
    port: 0,
    store: new RelayStore(fx.dataDir),
    clientRegistry: fx.registry,
    orchestrator: { getDashboardState: async () => ({ settings: { enabled: true } }) },
    upstreamHostOptions: {
      homeDir: fx.home,
      env: {},
      rulesSourceFile: fx.options.rulesSourceFile,
      skillsSourceDir: fx.options.skillsSourceDir,
    },
  });
  t.after(() => server.close());

  const call = (pathname, init = {}) => fetch(`http://127.0.0.1:${server.port}${pathname}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Astand-UI-Token": server.uiToken,
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(5000),
  });

  const listed = await call("/api/upstream-hosts");
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.ok, true);
  assert.equal(listBody.hosts.length, 8);
  assert.equal(listBody.hosts.find((h) => h.id === "antigravity").status, "not_configured");

  const configured = await call("/api/upstream-hosts/antigravity/configure", {
    method: "POST",
    body: JSON.stringify({ transport: "http" }),
  });
  assert.equal(configured.status, 200);
  const configuredBody = await configured.json();
  assert.equal(configuredBody.ok, true);
  assert.equal(configuredBody.host.status, "configured");
  assert.ok(configuredBody.client?.id);
  assert.ok(configuredBody.backupDir);
  assert.ok(Array.isArray(configuredBody.changedFiles) && configuredBody.changedFiles.length >= 3);
  assert.ok(configuredBody.state?.clients, "the response carries a fresh state projection");
  const mcpPath = path.join(fx.home, ".gemini", "config", "mcp_config.json");
  assert.ok(JSON.parse(read(mcpPath)).mcpServers["a-stand"].serverUrl.startsWith("http://127.0.0.1:"));

  const removed = await call("/api/upstream-hosts/antigravity/remove", { method: "POST", body: "{}" });
  assert.equal(removed.status, 200);
  const removedBody = await removed.json();
  assert.equal(removedBody.ok, true);
  assert.equal(removedBody.host.status, "not_configured");
  assert.equal(JSON.parse(read(mcpPath)).mcpServers["a-stand"], undefined);

  const conflict = await call("/api/upstream-hosts/claude-code/configure", { method: "POST", body: "{}" });
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.ok, false);
  assert.equal(conflictBody.code, "MCP_JSON_INVALID");
  assert.equal(conflictBody.fallbackRecommended, true);
  assert.equal(conflictBody.host.status, "conflict");
  assert.equal(read(broken), "{ broken", "a 409 must leave the file untouched");

  const unknown = await call("/api/upstream-hosts/nope/configure", { method: "POST", body: "{}" });
  assert.equal(unknown.status, 404);
  const unauthorized = await fetch(`http://127.0.0.1:${server.port}/api/upstream-hosts`, { signal: AbortSignal.timeout(5000) });
  assert.equal(unauthorized.status, 401);
});

test("Codex TOML keeps a foreign table interleaved between [mcp_servers.a-stand] and its sub-table", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".codex");
  const tomlPath = path.join(fx.home, ".codex", "config.toml");
  const original = [
    "[mcp_servers.a-stand]",
    'url = "http://127.0.0.1:9999/mcp"',
    "",
    "[mcp_servers.other]",
    'command = "node"',
    'args = ["other.js"]',
    "",
    "[mcp_servers.a-stand.env]",
    'A = "1"',
    "",
    "[tools]",
    "web_search = true",
    "",
  ].join("\n");
  write(tomlPath, original);

  const foreign = ["[mcp_servers.other]", 'command = "node"', 'args = ["other.js"]', "[tools]", "web_search = true"];

  const upserted = upsertCodexTomlMcp(original, { url: MCP_URL, http_headers: { Authorization: "Bearer t" }, tool_timeout_sec: 900 });
  assert.ok(upserted.ok, "an interleaved foreign table is not a conflict");
  for (const kept of foreign) assert.ok(upserted.content.includes(kept), `upsert must preserve ${kept}`);
  assert.equal((upserted.content.match(/\[mcp_servers\.a-stand\]/g) || []).length, 1);
  assert.equal(upserted.content.includes("[mcp_servers.a-stand.env]"), false, "the stale sub-table is rewritten away");
  assert.ok(upserted.content.includes(`url = "${MCP_URL}"`));

  const removed = removeCodexTomlMcp(original);
  assert.ok(removed.ok);
  for (const kept of foreign) assert.ok(removed.content.includes(kept), `remove must preserve ${kept}`);
  assert.equal(removed.content.includes("mcp_servers.a-stand"), false, "no owned table may survive");
  assert.equal(removed.content.includes('A = "1"'), false, "the sub-table body goes with it");
  assert.equal(removed.content.includes("127.0.0.1:9999"), false);

  // The same interleaving through the real controlled writer.
  write(tomlPath, original);
  const configured = configureUpstreamHost({ hostId: "codex", ...fx.options });
  assert.equal(configured.ok, true);
  const after = read(tomlPath);
  for (const kept of foreign) assert.ok(after.includes(kept), `configure must preserve ${kept}`);
  const stripped = removeUpstreamHost({ hostId: "codex", ...fx.options });
  assert.equal(stripped.ok, true);
  const cleaned = read(tomlPath);
  for (const kept of foreign) assert.ok(cleaned.includes(kept), `remove must preserve ${kept}`);
  assert.equal(cleaned.includes("mcp_servers.a-stand"), false);
});

test("Codex TOML refuses malformed input and every alternate a-stand spelling with zero writes", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".codex");
  const tomlPath = path.join(fx.home, ".codex", "config.toml");

  const cases = [
    { name: "inline dotted key", content: '[mcp_servers]\na-stand.url = "https://example.com/mcp"\n', code: "TOML_CONFLICT" },
    { name: "unclosed array", content: "foo = [1, 2\n", code: "TOML_INVALID" },
    { name: "top-level dotted key", content: 'mcp_servers.a-stand.url = "https://example.com/mcp"\n', code: "TOML_CONFLICT" },
  ];

  for (const item of cases) {
    write(tomlPath, item.content);
    const before = read(tomlPath);
    assert.equal(inspectCodexTomlMcp(before).code, item.code, `${item.name} is classified`);
    assert.equal(upsertCodexTomlMcp(before, { url: MCP_URL }).ok, false, `${item.name} upsert is refused`);
    assert.equal(removeCodexTomlMcp(before).ok, false, `${item.name} remove is refused`);

    const configure = configureUpstreamHost({ hostId: "codex", ...fx.options });
    assert.equal(configure.ok, false, `${item.name} configure must be refused`);
    assert.equal(configure.status, 409);
    assert.equal(configure.code, item.code);
    assert.equal(configure.fallbackRecommended, true);
    assert.equal(read(tomlPath), before, `${item.name} must not be mutated`);

    const remove = removeUpstreamHost({ hostId: "codex", ...fx.options });
    assert.equal(remove.ok, false);
    assert.equal(remove.status, 409);
    assert.equal(read(tomlPath), before, `${item.name} must not be deleted from`);
    assert.equal(listBackups(fx.dataDir).length, 0, `${item.name} refusal must not create backups`);
  }

  // Every other spelling this writer must refuse instead of silently overwriting.
  for (const content of [
    '[mcp_servers]\n"a-stand" = { url = "x" }\n',
    '[mcp_servers]\n"a-stand".url = "https://example.com/mcp"\n',
    'mcp_servers."a-stand".url = "https://example.com/mcp"\n',
    'mcp_servers = { other = { url = "x" }, "a-stand" = { url = "y" } }\n',
    'mcp_servers = {\n  other = { url = "x" },\n  "a-stand" = { url = "y" },\n}\n',
    'foo = "unterminated\n',
    "foo = 1\n]\n",
    "bare word\n",
  ]) {
    const info = inspectCodexTomlMcp(content);
    assert.ok(info.status === "conflict" || info.status === "invalid", `must refuse: ${JSON.stringify(content)}`);
    assert.equal(upsertCodexTomlMcp(content, { url: MCP_URL }).ok, false);
    assert.equal(removeCodexTomlMcp(content).ok, false);
  }
});

test("an entry whose token this daemon no longer issues is needs_update, never configured", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".gemini", "config");
  const mcpPath = path.join(fx.home, ".gemini", "config", "mcp_config.json");

  const configured = configureUpstreamHost({ hostId: "antigravity", ...fx.options });
  assert.equal(configured.ok, true);
  assert.equal(fx.host("antigravity").mcpStatus, "configured");

  // The slot is deleted behind the config's back: the written token can no longer authenticate.
  assert.equal(fx.registry.delete(configured.client.id), true);
  const stale = fx.host("antigravity");
  assert.equal(stale.mcpStatus, "outdated", "a revoked token must not read as configured");
  assert.equal(stale.status, "needs_update");
  assert.ok(!JSON.stringify(stale).includes("ast_"), "detection never echoes the token");

  // A foreign token that never belonged to this daemon stays a hard conflict, not an update.
  write(mcpPath, JSON.stringify({ mcpServers: { "a-stand": { serverUrl: MCP_URL, headers: { Authorization: "Bearer ast_deadbeefdeadbeefdeadbeef" } } } }, null, 2));
  assert.equal(fx.host("antigravity").mcpStatus, "outdated");
});

test("safe removal revokes the host's client slot and its token stops authenticating", { timeout: TIMEOUT }, (t) => {
  const fx = fixture(t);
  install(fx.home, ".gemini", "config");

  const configured = configureUpstreamHost({ hostId: "antigravity", ...fx.options });
  assert.equal(configured.ok, true);
  const clientId = configured.client.id;
  const token = fx.registry.getSetupToken(clientId);
  assert.ok(token.startsWith("ast_"));
  assert.equal(fx.registry.authenticate(token).ok, true, "the freshly written token authenticates");
  assert.equal(fx.host("antigravity").clientId, clientId);

  const removed = removeUpstreamHost({ hostId: "antigravity", revokeClient: true, ...fx.options });
  assert.equal(removed.ok, true);
  assert.equal(removed.revokedClientId, clientId, "the slot that owned the entry is the one revoked");
  assert.equal(fx.registry.getPublic(clientId), null, "the slot is gone");
  const auth = fx.registry.authenticate(token);
  assert.equal(auth.ok, false, "a revoked token can never be replayed");
  assert.equal(auth.status, 401);
  assert.equal(fx.registry.getSetupToken(clientId), "");
});
