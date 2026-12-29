/** Local evidence only. No client registration, vendor CLI, login, refresh or writes. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkUpstreamAdapters, WAKE_MODES } from "../src/core/upstream/index.mjs";
import { listCliAdapters, normalizeModelCatalog } from "../src/core/downstream/catalog.mjs";
import { executionCapabilities } from "../src/core/downstream/execution.mjs";
import { resolveAdapterBinary } from "../src/core/paths/detect.mjs";
import { EXTENSIBLE_CLI_PRESETS } from "../src/core/cli-registry.mjs";
import { CLI_DEFAULT_MODELS_MAP } from "../src/core/constants.mjs";
import { CLI_QUOTAS, officialQuotaEngine } from "../src/core/cli-catalog/quotas.mjs";
import { officialProviders, passiveProviders } from "../src/core/quotas/providers/index.mjs";
import { quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { safeReadJson } from "../src/core/store/fs-utils.mjs";
import { buildHeadlessArgv } from "../src/engines/universal-headless.mjs";
import { renderQuotaWidget, resolveDisplayMode } from "../src/desktop-ui/core/quota-widget.js";

// Test numerical semantics independently of which accounts happen to be logged in.
const samples = {
  dual_ring: [{ label: "5h", remainingPercent: 0 }, { label: "7d", usedPercent: 20 }],
  single_ring: [{ label: "plan", used: 1, limit: 4 }],
  value_only: [{ label: "balance", remaining: 0, unit: "USD" }],
  none: [],
};

function checkDisplay(def) {
  const provider = def.quota.providerId || def.id;
  const region = def.quota.regions?.[0] || "default";
  for (const [mode, windows] of Object.entries(samples)) {
    const identity = { provider, region, profileId: "default", source: "official_cli" };
    const snapshot = quotaSnapshot(identity, { windows, status: windows.length ? "ok" : "unsupported" });
    const [item] = unifiedQuotaItems([{ ...identity, snapshot }], [], null);
    if ((!def.custom && item.engineId !== def.id) || item.displayMode !== mode || resolveDisplayMode(item) !== mode ||
        !renderQuotaWidget(item).includes(`data-qw-mode="${mode}"`) ||
        (mode === "dual_ring" && (item.primaryPct !== 0 || item.secondaryPct !== 80)) ||
        (mode === "single_ring" && item.primaryPct !== 75) || (mode === "value_only" && item.valueText !== "$0.00")) {
      return false;
    }
  }
  return true;
}

function modelRoute(def) {
  if (def.protocol === "app-server") return "model/list";
  if (def.protocol === "acp") return def.id === "junie" ? "ACP + list-models" : "ACP";
  return Object.hasOwn(CLI_DEFAULT_MODELS_MAP, def.id) ? "内置清单" : "无枚举";
}

function checkDownstream(def, dataDir, evidence, resolveBinary) {
  const { id, args, command, quota } = def;
  const { protocol, supportsResume, supportsResumeSandboxTightening } = executionCapabilities(def);
  const errors = [], notes = [];
  const bin = resolveBinary(def, dataDir);
  const installed = Boolean(bin?.command && fs.statSync(bin.command, { throwIfNoEntry: false })?.isFile());
  if (bin?.nodeTooOld) notes.push("Node 版本过低");
  if (!command || !Array.isArray(args) || args.some(arg => typeof arg !== "string" || arg.includes("\0")) ||
      !["app-server", "stream-json", "acp", "headless"].includes(protocol) ||
      (protocol === "headless" && !buildHeadlessArgv(args, "TEST").some(arg => arg.includes("TEST"))) ||
      (protocol === "app-server" && !args.includes("app-server")) ||
      (protocol === "stream-json" && !args.includes("stream-json"))) errors.push("派活命令与协议不符");
  if (!def.custom && !def.builtin) {
    const preset = EXTENSIBLE_CLI_PRESETS.find(row => row.id === id);
    if (!preset || preset.protocol !== protocol || preset.command !== command || JSON.stringify(preset.args) !== JSON.stringify(args)) {
      errors.push("运行时预设与派活声明不符");
    }
  }
  if (quota.pluginId) {
    const manifest = safeReadJson(path.join(import.meta.dirname, "../plugins", quota.pluginId, "plugin.json"), null);
    if (manifest?.id !== quota.pluginId) errors.push("配套额度插件声明不符");
  }
  if (!def.custom && !Object.hasOwn(CLI_QUOTAS, id)) errors.push("缺少额度声明");
  const reader = quota.evidence === "status_line" ? passiveProviders[quota.providerId] : officialProviders[quota.providerId]?.read;
  if (quota.hasOfficialQuota && typeof reader !== "function") errors.push("缺少额度读取器");
  if (!checkDisplay(def)) errors.push("额度投影与微件不一致");

  const cached = evidence.versions?.[id];
  const sameBinary = cached?.binaryPath && [bin?.command, bin?.binJs].includes(cached.binaryPath);
  const version = sameBinary && typeof cached.version === "string" ? cached.version : "";
  const byAccount = Object.values(evidence.models?.accounts?.[id] || {});
  const entries = byAccount.length ? byAccount : [evidence.models?.engines?.[id]].filter(Boolean);
  const defaults = Object.hasOwn(CLI_DEFAULT_MODELS_MAP, id) ? CLI_DEFAULT_MODELS_MAP[id] : [];
  const models = normalizeModelCatalog(entries.flatMap(e => e?.models || []).concat(defaults));
  if (entries.some(e => e?.version && version && e.version !== version)) notes.push("模型缓存版本不符");
  if (models.some(m => m.engine && m.engine !== id)) notes.push("模型缓存归属异常");
  if (installed && !models.length && modelRoute(def) !== "无枚举") notes.push("无模型样本");
  const modes = new Set();
  for (const { snapshot } of evidence.quotas) {
    if (!snapshot || snapshot.channelId || (snapshot.source === "plugin" ? snapshot.engineId : officialQuotaEngine(snapshot)) !== id) continue;
    const normalized = quotaSnapshot(snapshot, snapshot);
    modes.add(normalized.displayMode);
    if (snapshot.displayMode && resolveDisplayMode(snapshot) !== normalized.displayMode) notes.push("历史额度形态已按窗口重算");
  }
  if (installed && quota.hasOfficialQuota && ![...modes].some(m => m !== "none")) notes.push("无有效额度样本");
  return { id, installed, protocol, supportsResume, supportsResumeSandboxTightening,
    // Paths, custom argv, raw cache strings and credentials never enter the report.
    command: def.custom ? "自定义命令（已隐藏）" : [command, ...args].join(" "),
    cachedVersion: version.match(/\b(?:v)?\d+\.\d+(?:\.\d+)?\b/)?.[0] || null,
    modelRoute: modelRoute(def), modelCount: models.length, quota: quota.evidence, modes: [...modes], notes: [...new Set(notes)], errors };
}

export async function checkAdapters({ env = process.env, homeDir = os.homedir(),
  dataDir = env.ASTAND_DATA_DIR || env.PLUGIN_DATA || path.join(homeDir, ".astand"),
  resolveBinary = resolveAdapterBinary, ...options } = {}) {
  const errors = [];
  const read = name => {
    const file = path.join(dataDir, name);
    const data = safeReadJson(file, null);
    if (!data && fs.existsSync(file)) errors.push(name + " 无法读取");
    return data;
  };
  const settings = read("settings.json");
  const entries = read("quota-cache.json")?.entries;
  const evidence = { models: read("cli-models-cache.json"), versions: read("cli-probe-cache.json")?.versions,
    quotas: Array.isArray(entries) ? entries.filter(Boolean) : [] };
  const upstream = await checkUpstreamAdapters({ homeDir, dataDir, env, ...options }).catch(() => {
    errors.push("上游探测失败");
    return { hosts: [], reachable: false };
  });
  for (const host of upstream.hosts) {
    if (!WAKE_MODES.includes(host.wakeMode)) errors.push(host.id + " 调用模式无效");
  }
  const downstream = listCliAdapters(settings?.customCliEngines).map(def => {
    try { return checkDownstream(def, dataDir, evidence, resolveBinary); }
    catch { return { id: def.id, errors: ["适配检查异常"] }; }
  });
  for (const row of downstream) for (const error of row.errors) errors.push(row.id + " " + error);
  return { upstream, downstream, errors };
}

export function printReport({ upstream, downstream, errors }) {
  console.log(`上游 · 本机回环服务${upstream.reachable ? "可达" : "未确认"}，握手仅表示历史连接记录`);
  for (const h of upstream.hosts) {
    const mode = h.wakeMode === "terminal_doorbell" ? "异步门铃" : "阻塞或轮询";
    const verdict = !h.installed ? "未发现，不用改" : h.status === "conflict" ? "配置冲突，需核对" :
      h.status === "needs_update" ? "本机配置需更新" : h.status !== "configured" ? "未接入，按需配置" :
      !h.enabled ? "已停用" : h.handshake && upstream.reachable ? "不用改" : "配置已就绪，连通性待验证";
    console.log(`  ${h.id} · ${mode} · ${verdict} · MCP ${h.mcpStatus} / 规则 ${h.rulesStatus} / Skills ${h.skillsStatus} · ${h.handshake ? "有" : "无"}握手记录`);
  }
  console.log("下游 · 仅查本机文件、模型清单和额度缓存，四态微件用固定样本核验");
  for (const d of downstream) {
    if (d.errors.length) { console.log(`  ${d.id} · 需核对 · ${d.errors.join("、")}`); continue; }
    const verdict = !d.installed ? "未发现，不用改适配" : d.notes.length ? "待核实 · " + d.notes.join("、") : "现有证据无需改动";
    console.log(`  ${d.id} · ${verdict} · ${d.command} (${d.protocol}${d.cachedVersion ? " · " + d.cachedVersion : ""}) · ${d.modelRoute} ${d.modelCount} 个 · ${d.quota} ${d.modes.join("/") || "无缓存"}`);
  }
  console.log(`已查 ${upstream.hosts.length} 家上游、${downstream.length} 个下游，${errors.length} 项错误。未发任务、未刷额度、未改配置。`);
  for (const error of errors) console.error(error);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkAdapters();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else printReport(result);
  if (result.errors.length) process.exitCode = 1;
}
