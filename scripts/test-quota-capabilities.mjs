// Offline contract and route tests. No real CLI account, login or model call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { CLI_MANIFESTS } from "../src/core/cli-catalog/manifest.mjs";
import { CLI_QUOTAS, quotaCapability, modelUsesCliQuota } from "../src/core/cli-catalog/quotas.mjs";
import { readAgyQuota, supportsAgyUsageCommand } from "../src/core/quotas/providers/agy.mjs";
import { parseOpenCodeGo, goAuthFile, goIdentity, readOpenCodeQuota } from "../src/core/quotas/providers/opencode.mjs";
import { readGrokQuota } from "../src/core/quotas/providers/grok.mjs";
import { parseCopilotEntitlement, readCopilotQuota } from "../src/core/quotas/providers/copilot.mjs";
import { claudeStatusData, claudeStatusPath } from "../src/core/quotas/providers/claude.mjs";
import { receiveClaudeStatusLine } from "../src/core/store/claude-statusline.mjs";
import { QuotaRegistry, officialQuotaTargets, runQuotaCommand } from "../src/core/quotas/registry.mjs";
import { quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { handleLazyState } from "../src/daemon/routes/lazy-state.mjs";
import { handleQuotasAndPlugins } from "../src/daemon/routes/quotas-and-plugins.mjs";
import { renderQuotaWidget, quotaTipPayloadHtml } from "../src/desktop-ui/core/quota-widget.js";
import { quotaBundleFiles, installerConfig, parsePackageOptions } from "./package-desktop.mjs";

const marker = "fixture-private-canary";
const identity = { provider: "opencode", source: "official_api" };
const reset = "2030-05-01T08:00:00+08:00";
const meter = percent => ({ percent, resetsAt: reset, status: "ok" });
const go = { usage: { rolling: meter(21), weekly: meter(75), monthly: meter(0) } };
const data = parseOpenCodeGo(go);
const temp = async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "astand-quota-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

test("every shipped engine declares quota independently of its launch mode; aliases and custom routes", () => {
  assert.deepEqual(CLI_MANIFESTS.map(m => m.id).sort(), Object.keys(CLI_QUOTAS).sort());
  assert.equal(CLI_QUOTAS.kimi.providerId, CLI_QUOTAS.mimo.providerId);
  assert.notDeepEqual(CLI_QUOTAS.kimi.regions, CLI_QUOTAS.mimo.regions);
  assert.equal(quotaCapability("prototype").evidence, "manual");
  assert.equal(quotaCapability("codearts").evidence, "plugin_only");
  assert.equal(modelUsesCliQuota({ engine: "opencode", modelName: "opencode-go/demo" }), true);
  for (const model of [
    { engine: "opencode", modelName: "opencode/demo-free" },
    { engine: "opencode", modelName: "third/demo" },
    { engine: "deepseek-harness", channelId: "other" },
    { engine: "deepseek-harness", authType: "account" },
  ]) assert.equal(modelUsesCliQuota(model), false);
});

test("AGY 1.5.22 uses native usage and does not retry a malformed response as a prompt", async () => {
  assert.equal(supportsAgyUsageCommand("1.5.22-rc.1"), false);
  const history = [];
  const invoke = async (version, used, fraction = 0.37) => readAgyQuota({ parseJson: JSON.parse, run: async (_, args) => {
    history.push(args.join(" "));
    if (args[0] === "--version") return version;
    return JSON.stringify({ command: { data: { groups: [{ label: "pool", buckets: [
      { label: "day", remaining_fraction: fraction, reset_time: reset }, { label: "extra", remaining_amount: 7 }
    ] }] } }, ...(used != null && { usage: { total_tokens: used } }) });
  } });
  const result = await invoke("agy 1.5.22");
  assert.deepEqual(history, ["--version", "usage --json"]);
  assert.equal(result.windows[0].remainingPercent, 37);
  assert.equal(result.windows[1].remaining, 7);
  assert.equal((await invoke("agy 1.6.0", 1)).status, "unknown");
  assert.equal(history.at(-1), "usage --json");
  assert.equal((await invoke("agy 1.5.16")).status, "unknown");
  assert.equal((await invoke("agy 1.5.16", 0)).windows.length, 2);
  assert.equal((await invoke("agy 1.4.99", 0)).error, "unsupported_version");
  assert.equal(history.at(-1), "--version");
});

test("Go: three used meters, explicit timezone, third meter on hover and no fake wallet percentage", () => {
  const snap = quotaSnapshot(identity, data);
  assert.equal(snap.displayMode, "dual_ring");
  assert.deepEqual(snap.windows.map(w => w.remainingPercent), [79, 25, 100]);
  assert.equal(snap.windows[0].resetsAt, "2030-05-01T00:00:00.000Z");
  const tooltip = quotaTipPayloadHtml(snap.displayMode, { ...snap, stale: true, estimated: true, lastRefreshError: "timeout" });
  for (const pattern of [/79%/, /25%/, /100%/, /本地估算|Local estimate/, /超时|Timed out/, /上次读数|Last reading/]) assert.match(tooltip, pattern);
  const wallet = quotaSnapshot(identity, { windows: [{ label: "Wallet", remaining: 17, unit: "USD" }] });
  assert.equal(wallet.primaryPct, null);
  const card = renderQuotaWidget(wallet, { cardMode: true });
  assert.match(card, /data-qw-mode="value_only"/);
  assert.doesNotMatch(card, /qw-arc/);
  for (const item of [meter(-1), meter(101), meter("2"), { ...meter(1), resetsAt: "2030-01-01" },
    { ...meter(12), status: "rate-limited" }]) {
    assert.equal(parseOpenCodeGo({ usage: { rolling: item } }).status, "unknown");
  }
});

test("Go: only the correct default identity may reach the fixed service; distinguish 401 and 403", async t => {
  const dir = await temp(t);
  const goFile = goAuthFile(dir, { XDG_DATA_HOME: dir });
  assert.equal(goAuthFile(dir, { OPENCODE_AUTH_CONTENT: "{}" }), null);
  await fs.mkdir(path.dirname(goFile));
  const write = key => fs.writeFile(goFile, JSON.stringify({ other: { key: "not-go" }, "opencode-go": { type: "api", key } }));
  await write(marker);
  const input = { goFile, goAccount: await goIdentity(goFile), profileId: "default" };
  let calls = 0;
  const fetch = status => async (url, opts) => {
    calls++;
    assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
    assert.equal(opts.headers.Authorization, "Bearer " + marker);
    return { response: { status, ok: status === 200 }, json: go };
  };
  for (const [code, expected] of [[401, "unauthenticated"], [403, "not_subscribed"], [502, "error"], [200, undefined]]) {
    assert.equal((await readOpenCodeQuota({ ...input, fetchJson: fetch(code) })).status, expected);
  }
  assert.equal((await readOpenCodeQuota({ ...input, profileId: "secondary" })).status, "unsupported");
  await write("changed-fixture");
  assert.equal((await readOpenCodeQuota({ ...input, fetchJson: fetch(200) })).status, "unknown");
  assert.equal(calls, 4);
});

test("Claude: passive whitelist only, account-scoped, bounded staleness and resets", async t => {
  const dir = await temp(t);
  const account = accountUuid => fs.writeFile(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid } }));
  const now = Date.now();
  const payload = { session_id: marker, cost: { total_cost_usd: 3 }, context_window: { used_percentage: 4 },
    rate_limits: { five_hour: { used_percentage: 29.5, resets_at: Math.floor(now / 1000) + 3600 },
      seven_day: { used_percentage: 0 }, other: { used_percentage: 2 } } };
  const receive = data => receiveClaudeStatusLine(Readable.from([Buffer.from(JSON.stringify(data))]), dir, dir, {});
  await account(marker);
  assert.equal(await receive({ context_window: payload.context_window }), false);
  assert.equal(await receive(payload), true);
  const persisted = await fs.readFile(claudeStatusPath(dir), "utf8");
  assert.doesNotMatch(persisted, /private-canary|session|context|cost|other/);
  const read = (offset, env = {}) => claudeStatusData(dir, dir, env, now + offset);
  const active = await read(5000);
  assert.equal(active.stale, false);
  assert.deepEqual(quotaSnapshot(identity, active).windows.map(w => w.remainingPercent), [70.5, 100]);
  assert.equal((await read(21 * 60000)).stale, true);
  assert.equal((await read(61 * 60000)).windows.length, 1);
  assert.equal(await read(25 * 3600000), null);
  assert.equal(await read(5000, { ANTHROPIC_API_KEY: marker }), null);
  await account("second");
  assert.equal(await read(5000), null);
});

test("live Grok adapter never guesses percent from an unlabelled amount; mixed credits survive hover", async () => {
  const read = await readGrokQuota({ run: async () => '{"remaining":75}', parseJson: JSON.parse });
  assert.equal(quotaSnapshot(identity, read).displayMode, "value_only");
  const windows = [{ label: "5h", usedPercent: 15 }, { label: "Credits", remaining: 17, unit: "credits" }];
  const snap = quotaSnapshot(identity, { windows });
  const text = quotaTipPayloadHtml(snap.displayMode, snap);
  assert.match(text, /85%/);
  assert.match(text, /17/);
  assert.equal(quotaSnapshot(identity, { status: "unsupported", windows }).usageKnown, false);
});

test("Copilot: account entitlement is not session cost, 0/0 or unlimited", async () => {
  const result = parseCopilotEntitlement({ quotaSnapshots: {
    premium: { entitlementRequests: 100, remainingPercentage: 77, usedRequests: 23, resetDate: reset },
    chat: { entitlementRequests: -1 }, unlimited: { entitlementRequests: 20, isUnlimitedEntitlement: true, remainingPercentage: 50 }, empty: { entitlementRequests: 0, usedRequests: 0 },
    daily: { entitlementRequests: 50, usedRequests: 12 }
  } });
  assert.deepEqual(quotaSnapshot(identity, result).windows.map(w => w.remainingPercent), [77, 76]);
  assert.equal(parseCopilotEntitlement({ cost: 3, tokens: 5 }).status, "unknown");
  assert.equal((await readCopilotQuota({ accountVerified: false })).status, "unknown");
  assert.deepEqual(await readCopilotQuota({ run: async (cmd, args) => [cmd, ...args] }),
    ["copilot", "--headless", "--no-auto-update", "--stdio"]);
});

test("Copilot: a hung or malformed stdio response cannot stall refresh", { timeout: 8500 }, async () => {
  const run = code => runQuotaCommand(process.execPath, ["-e", code], { copilotQuota: true, signal: AbortSignal.timeout(750) });
  await assert.rejects(run("setInterval(()=>{},500)"), /timeout|aborted/i);
  await assert.rejects(run("process.stdout.write('Content-Length: nope\\r\\n\\r\\n')"), /quota RPC failed/i);
});

test("real main and tray routes share one read-only projection, including offline and plugin failure", async t => {
  const dir = await temp(t);
  const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_DATA_HOME: dir, CODEX_HOME: dir, ASTAND_DISABLE_AUTO_QUOTA: "1" };
  const file = goAuthFile(dir, env);
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify({ "opencode-go": { type: "api", key: marker } }));
  const queue = [{ engine: "opencode", modelName: "opencode-go/demo" }, { engine: "junie" }, { engine: "junie" }, { engine: "gemini" }];
  const profiles = { gemini: [{ id: "default", enabled: false }] };
  const store = { dataDir: dir, settings: { cliAccountProfiles: profiles, channels: [] },
    getRoleConfig: () => ({ queue }), getCliAccountProfiles: id => profiles[id] || [] };
  const quotas = new QuotaRegistry({ context: { env, home: dir }, run: assert.fail, fetcher: assert.fail });
  t.after(() => quotas.close());
  const plugins = { list: async () => [], quotaBindings: () => [] };
  const ctx = { store, quotas, plugins, orchestrator: { quotaScheduler: { enabled: false },
    getTraySummary: () => ({ settings: { lang: "zh" }, activeJobs: [] }) } };
  const target = (await officialQuotaTargets(store, env)).find(row => row.provider === "opencode");
  assert.equal(target.accountVerified, true);
  quotas.save(target, data);
  const get = async (handler, name) => {
    let body, code;
    const res = { writeHead: status => { code = status; }, end: value => { body = value; } };
    await handler(ctx, { method: "GET" }, res, new URL("http://localhost/api/" + name), ["api", name]);
    assert.equal(code, 200);
    assert.doesNotMatch(body, /fixture-private-canary|goAccount|goFile|auth\.json|credentialStamp/);
    return JSON.parse(body);
  };
  const main = () => get(handleQuotasAndPlugins, "quotas");
  const tray = () => get(handleLazyState, "tray-summary");
  const items = (await main()).items;
  assert.deepEqual((await tray()).quotaItems, items.filter(row => row.engineId === "opencode"));
  assert.equal(items.find(row => row.engineId === "opencode").windows.length, 3);
  assert.equal(items.find(row => row.engineId === "junie").status, "unsupported");
  assert.equal(items.some(row => row.engineId === "gemini"), false);
  assert.equal(items.filter(row => row.inQueue).length, 2);
  queue[0].modelName = "opencode/model-free";
  assert.deepEqual((await tray()).quotaItems, [], "unsupported accounts never occupy a quota cell");
  queue[0].modelName = "opencode-go/demo";
  plugins.list = async () => { throw new Error("fixture failure"); };
  assert.equal((await main()).ok, true);
  assert.deepEqual((await tray()).quotaItems, (await main()).items.filter(row => row.inQueue && row.displayMode !== "none"),
    "a failed plugin must not bring down or skew the tray");
  plugins.list = async () => [];
  plugins.quotaBindings = () => { throw new Error("binding failure"); };
  assert.deepEqual((await tray()).quotaItems, (await main()).items.filter(row => row.inQueue && row.displayMode !== "none"));
});

test("packaging includes five digest-checked packages and Windows PTY", async () => {
  const privateFiles = await quotaBundleFiles();
  assert.equal(parsePackageOptions(["--installer", "--with-quota-plugins"]).withQuotaPlugins, true);
  assert.ok(!parsePackageOptions(["--installer"]).withQuotaPlugins);
  const files = Object.keys(privateFiles);
  const installer = installerConfig(privateFiles, {}, "1.0.0");
  assert.deepEqual(Object.values(installer.bundle.resources).sort(), files.map(f => "resources/" + f).sort());
  for (const id of new Set(Object.values(CLI_QUOTAS).map(c => c.pluginId).filter(Boolean))) {
    assert.ok(files.some(file => file.startsWith("plugins/" + id + "/")), id);
  }
  assert.equal(new Set(files.filter(k => k.startsWith("plugins/")).map(k => k.split("/")[1])).size, 5);
  if (process.platform === "win32") assert.ok(files.some(k => k.includes("node-pty-win32-")));
});
