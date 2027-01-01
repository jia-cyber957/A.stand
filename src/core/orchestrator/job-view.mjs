import fs from "node:fs";
import path from "node:path";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";
import { jobLogPath, safeReadCheckpoint } from "../store/job-files.mjs";
import { readSnapshotPage } from "../store/job-snapshots.mjs";
import { redactDiagnostic } from "../diagnostic-redact.mjs";
import { readCliModelCacheAccountKey } from "../cli-profiles.mjs";

function originalProjectPath(job) {
  return job?.worktree?.repoRoot || job?.originCwd || job?.originalCwd || job?.cwd || "";
}

const SAFE_FAILURE_CLASSES = new Set(["hard_wall", "transient", "circuit"]);
const SAFE_ROTATION_KINDS = new Set(["quota", "auth", "billing", "circuit", "rate_limit", "transient"]);
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_REASON_RE = /^[a-z0-9_]{3,64}$/;

/** Only explicitly safe rotation values project to the UI; anything else is dropped. */
function safeRotation(rotation) {
  if (!rotation || typeof rotation !== "object") return null;
  const out = {};
  if (typeof rotation.fromProfileId === "string" && SAFE_ID_RE.test(rotation.fromProfileId)) out.fromProfileId = rotation.fromProfileId;
  if (typeof rotation.toProfileId === "string" && SAFE_ID_RE.test(rotation.toProfileId)) out.toProfileId = rotation.toProfileId;
  if (typeof rotation.kind === "string" && SAFE_ROTATION_KINDS.has(rotation.kind)) out.kind = rotation.kind;
  if (typeof rotation.reason === "string" && SAFE_REASON_RE.test(rotation.reason)) out.reason = rotation.reason;
  return Object.keys(out).length ? out : null;
}

function safeJobDiagnostic(job) {
  const raw = job?.diagnostic || job?.error || "";
  return raw ? redactDiagnostic(raw) : "";
}

const diskCacheMemo = new Map();

function loadDiskModelCache(dataDir) {
  const empty = { engines: {}, accounts: {} };
  if (!dataDir) return empty;
  const file = path.join(dataDir, "cli-models-cache.json");
  let stamp = "";
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    return empty;
  }
  const hit = diskCacheMemo.get(file);
  if (hit?.stamp === stamp) return hit.data;
  let data = empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = {
      engines: parsed.engines && typeof parsed.engines === "object" ? parsed.engines : {},
      accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
    };
  } catch {}
  diskCacheMemo.set(file, { stamp, data });
  if (diskCacheMemo.size > 16) diskCacheMemo.delete(diskCacheMemo.keys().next().value);
  return data;
}

function humanLabel(row, raw = "") {
  const rawText = String(raw || "").trim();
  return [row?.displayName, row?.displayNameZh, row?.name]
    .map((value) => (typeof value === "string" ? value.trim() : "")).find((text) => text && text !== rawText) || "";
}

function indexModelRows(rows, engine) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const modelName = String(row.modelName || "").trim();
    const label = humanLabel(row, modelName);
    if (!label) continue;
    const id = String(row.id || "").trim();
    const prefix = `cli:${engine}:`;
    const keys = [modelName, id];
    if (id.startsWith(prefix) && id.slice(prefix.length)) keys.push(id.slice(prefix.length));
    for (const key of keys) if (key && !map.has(key)) map.set(key, label);
  }
  return map;
}

function modelIdTail(modelId, engine = "") {
  const id = String(modelId || "").trim(), prefix = engine ? `cli:${engine}:` : "";
  if (prefix && id.startsWith(prefix)) return id.slice(prefix.length);
  const sep = id.startsWith("cli:") ? id.indexOf(":", 4) : -1;
  return sep > 4 ? id.slice(sep + 1) : id;
}

function candidateKeys(engine, modelId, raw) {
  const out = new Set();
  for (const value of [raw, modelId]) {
    const s = String(value || "").trim(), tail = modelIdTail(s, engine);
    if (s) out.add(s);
    if (tail) out.add(tail);
  }
  const bare = modelIdTail(raw || modelId, engine);
  if (engine && bare) out.add(`cli:${engine}:${bare}`);
  return [...out];
}

function lookupModelMap(map, keys) {
  for (const key of map ? keys : []) { const hit = map.get(key); if (hit) return hit; }
  return "";
}

export function buildModelDisplayIndex(store, engines = {}) {
  const live = new Map(), diskLegacy = new Map(), diskAccounts = new Map(), activeKeys = new Map();
  for (const [engine, liveEngine] of Object.entries(engines || {})) {
    const base = liveEngine?.baseEngine || liveEngine;
    live.set(engine, indexModelRows(liveEngine?.latestModels || base?.latestModels, engine));
  }
  return { store, engines, live, diskLegacy, diskAccounts, activeKeys, storeMemo: new Map(), diskHydrated: false };
}
function hydrateDiskIndex(index) {
  if (index.diskHydrated) return;
  index.diskHydrated = true;
  const cache = loadDiskModelCache(index.store?.dataDir);
  const engineIds = new Set([...Object.keys(index.engines || {}), ...Object.keys(cache.engines || {}), ...Object.keys(cache.accounts || {})]);
  for (const engine of engineIds) {
    const legacy = cache.engines?.[engine], legacyMap = indexModelRows(Array.isArray(legacy) ? legacy : legacy?.models, engine);
    if (legacyMap.size) index.diskLegacy.set(engine, legacyMap);
    const accounts = new Map();
    for (const [accountKey, entry] of Object.entries(cache.accounts?.[engine] || {})) {
      const map = indexModelRows(Array.isArray(entry) ? entry : entry?.models, engine);
      if (map.size) accounts.set(accountKey, map);
    }
    index.diskAccounts.set(engine, accounts);
    try { const active = readCliModelCacheAccountKey(index.store?.dataDir, engine, index.engines?.[engine]); if (active) index.activeKeys.set(engine, active); } catch {}
  }
}

export function resolveModelDisplayLabel(index, { engine = "", modelId = "", raw = "", accountProfileId = "", profileId = "" } = {}) {
  if (!index) return "";
  const rawText = String(raw || "").trim() || modelIdTail(modelId, engine);
  if (!engine && !modelId && !rawText) return "";
  const keys = candidateKeys(engine, modelId, rawText);
  if (!keys.length) return "";
  const fromLive = lookupModelMap(index.live.get(engine), keys);
  if (fromLive) return fromLive;
  if (engine) hydrateDiskIndex(index);
  const accounts = index.diskAccounts.get(engine);
  if (accounts?.size) {
    const ordered = new Set();
    for (const hint of [accountProfileId, profileId]) {
      const h = String(hint || "").trim();
      if (!h) continue;
      for (const key of accounts.keys()) if (key === h || key.startsWith(`${h}:`)) ordered.add(key);
    }
    const active = index.activeKeys.get(engine);
    if (active && accounts.has(active)) ordered.add(active);
    for (const key of ordered) {
      const hit = lookupModelMap(accounts.get(key), keys);
      if (hit) return hit;
    }
  }
  const fromLegacy = lookupModelMap(index.diskLegacy.get(engine), keys);
  if (fromLegacy) return fromLegacy;
  if (accounts?.size) {
    for (const map of accounts.values()) {
      const hit = lookupModelMap(map, keys);
      if (hit) return hit;
    }
  }

  if (index.store && typeof index.store.getModelById === "function") {
    const ids = new Set();
    if (modelId) ids.add(String(modelId));
    if (rawText.startsWith("cli:")) ids.add(rawText);
    else if (engine && rawText) ids.add(`cli:${engine}:${modelIdTail(rawText, engine)}`);
    for (const id of ids) {
      if (!index.storeMemo.has(id)) {
        try { index.storeMemo.set(id, index.store.getModelById(id)); } catch { index.storeMemo.set(id, null); }
      }
      const row = index.storeMemo.get(id);
      const label = row ? humanLabel(row, rawText) : "";
      if (label && label !== row.modelName && label !== modelId && label !== rawText) return label;
    }
  }
  return "";
}

function jobRawModelName(job) {
  return String(job?.modelName || modelIdTail(job?.modelId, job?.engine) || "").trim();
}

function fallbackFields(job, modelIndex = null) {
  const rawChain = Array.isArray(job?.fallbackChain) ? job.fallbackChain : [];
  const labelFor = (engine, modelId, name, rawValue) => {
    if (!modelIndex) return name || "";
    const raw = String(rawValue || name || modelIdTail(modelId, engine) || "").trim();
    return resolveModelDisplayLabel(modelIndex, { engine: engine || job?.engine || "", modelId: modelId || "", raw }) || name || "";
  };
  const fallbackChain = modelIndex ? rawChain.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const fromRaw = String(entry.fromRawModelName || entry.fromModelName || "").trim();
    const toRaw = String(entry.toRawModelName || entry.toModelName || "").trim();
    const fromName = labelFor(entry.fromEngine, entry.fromModelId, entry.fromModelName, fromRaw);
    const toName = labelFor(entry.toEngine, entry.toModelId, entry.toModelName, toRaw);
    const mapped = { ...entry, fromModelName: fromName, toModelName: toName };
    if (entry.fromModelName === undefined && !fromName) delete mapped.fromModelName;
    if (entry.toModelName === undefined && !toName) delete mapped.toModelName;
    if (entry.fromRawModelName !== undefined || fromRaw !== entry.fromModelName || fromName !== fromRaw) mapped.fromRawModelName = fromRaw;
    if (entry.toRawModelName !== undefined || toRaw !== entry.toModelName || toName !== toRaw) mapped.toRawModelName = toRaw;
    return mapped;
  }) : rawChain;
  const previous = fallbackChain.at(-1);
  const rotation = safeRotation(job?.rotation);
  const diagnostic = safeJobDiagnostic(job);
  return {
    fallbackChain, previousEngine: previous?.fromEngine ?? null, previousModelName: previous?.fromModelName ?? null,
    ...(rotation && { rotation }),
    ...(job?.failureClass && SAFE_FAILURE_CLASSES.has(job.failureClass) && { failureClass: job.failureClass }),
    ...(diagnostic && { diagnostic }),
  };
}

function projectFallbackActivity(activity, job, modelIndex) {
  if (!activity || activity.type !== "fallback" || !job?.fallbackChain?.length) return activity;
  let summary = String(activity.summary || "");
  const replacements = new Map();
  for (const entry of job.fallbackChain) {
    for (const [rawKey, nameKey, idKey, engKey] of [
      ["fromRawModelName", "fromModelName", "fromModelId", "fromEngine"],
      ["toRawModelName", "toModelName", "toModelId", "toEngine"],
    ]) {
      const name = String(entry?.[nameKey] || "").trim();
      const raw = String(entry?.[rawKey] || entry?.[nameKey] || "").trim();
      const modelId = String(entry?.[idKey] || "").trim();
      if (raw && name && raw !== name) replacements.set(raw, name);
      const tail = modelIdTail(modelId, entry?.[engKey]);
      if (tail && name && tail !== name) replacements.set(tail, name);
    }
  }
  for (const raw of [...replacements.keys()].sort((a, b) => b.length - a.length)) {
    if (summary.includes(raw)) summary = summary.split(raw).join(replacements.get(raw));
  }
  if (modelIndex) {
    summary = summary.replace(/\b\d{5,}\b/g, (token) =>
      resolveModelDisplayLabel(modelIndex, { engine: job.engine, raw: token }) || token);
  }
  return summary !== activity.summary ? { ...activity, summary } : activity;
}

export const RECENT_JOBS_MIN_LIMIT = 120;
export const RECENT_JOBS_MAX_LIMIT = 500;

export function resolveRecentLimit(limit, override) {
  const clamp = (value) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const requested = clamp(limit) || RECENT_JOBS_MIN_LIMIT;
  const boosted = clamp(override) || requested;
  return Math.min(RECENT_JOBS_MAX_LIMIT, Math.max(RECENT_JOBS_MIN_LIMIT, boosted));
}

export function createJobViewMethods(ops) {
  return {
    private: {
      buildModelDisplayIndex() {
        const engines = { ...(this.engines || {}) };
        for (const [id, entry] of this.extensibleEngines || []) if (!engines[id]) engines[id] = entry?.engine;
        return buildModelDisplayIndex(this.store, engines);
      },

      formatJobModelDisplay(j, readConfiguredModel = ops(this).readCodexConfiguredModel, modelIndex = null) {
        if (!j) return "";
        if (readConfiguredModel && typeof readConfiguredModel === "object") {
          modelIndex = readConfiguredModel;
          readConfiguredModel = ops(this).readCodexConfiguredModel;
        }
        const index = modelIndex || ops(this).buildModelDisplayIndex();
        const rawResolved = String(j.resolvedModel || "").trim();
        const rawModelName = jobRawModelName(j);
        const catalogLabel = resolveModelDisplayLabel(index, { engine: j.engine || "", modelId: j.modelId || "",
          raw: rawResolved, accountProfileId: j.accountProfileId || "", profileId: j.quotaTarget?.profileId || "" });
        const withCodex = (label) =>
          j.engine === "codex" && !String(label).includes("Codex") ? `${label} (Codex CLI)` : String(label);
        if (rawResolved) {
          const existing = String(j.modelDisplayName || "").trim();
          const usableExisting = existing && existing !== rawResolved && existing !== rawModelName;
          return withCodex(catalogLabel || (usableExisting ? existing : rawResolved));
        }
        if (j.engine === "codex" && (!j.modelDisplayName || j.modelDisplayName === "GPT (Codex)")) {
          const configured = readConfiguredModel();
          if (configured) return `${configured} (Codex CLI)`;
        }
        const existing = String(j.modelDisplayName || "").trim();
        const existingIsRaw = !existing || existing === rawModelName || /^\d{5,}$/.test(existing);
        const label = catalogLabel && existingIsRaw ? catalogLabel : (existing || catalogLabel || j.engine || "");
        return j.engine === "codex" && label === catalogLabel && catalogLabel ? withCodex(label) : label;
      },

      resolveJobChannelName(j) {
        if (!j) return "";
        if (j.channelName) return String(j.channelName);
        const model = j.modelId ? this.store.getModelById(j.modelId) : null;
        return model?.channelName ? String(model.channelName) : "";
      },

      // Compact, UI-safe projection of a job (shared by activeJobs / recentJobs / job detail).
      summarizeJob(j, now = Date.now(), modelIndex = null) {
        const running = j.status === "running";
        const endTs = running ? now : j.finishedAt || now;
        const channelName = ops(this).resolveJobChannelName(j);
        const index = modelIndex || ops(this).buildModelDisplayIndex();
        return {
          jobId: j.jobId,
          role: j.role,
          slot: j.slot,
          title: j.title || "",
          cwd: j.cwd || "",
          originCwd: originalProjectPath(j),
          sessionId: j.sessionId || "",
          engine: j.engine,
          ...fallbackFields(j, index),
          modelId: j.modelId || "",
          modelDisplayName: ops(this).formatJobModelDisplay(j, ops(this).readCodexConfiguredModel, index),
          resolvedModel: j.resolvedModel || "",
          resolvedModelName: j.resolvedModel || jobRawModelName(j) || "",
          rawModelId: j.modelId || "",
          ...(channelName && { channelName }),
          status: j.status,
          elapsedSec: Number(((endTs - j.startedAt) / 1000).toFixed(1)),
          // Silent time only keeps ticking for live jobs; finished jobs freeze at their last activity.
          silentSec: Number((((running ? now : endTs) - j.lastActivityAt) / 1000).toFixed(1)),
          startedAt: j.startedAt,
          finishedAt: j.finishedAt || null,
          hitRate: j.hitRate ?? null,
          contextPct: j.contextPct ?? null,
          activityCount: j.activities?.length || 0,
          recentActivities: (j.activities || []).filter((a) => !["start", "log"].includes(a.kind || a.type))
            .slice(-4).map((a) => ops(this).timelineRow(projectFallbackActivity(a, j, index))),
          lastSummary: j.lastSummary || "",
          lastAction: j.lastAction || lastMeaningfulAction(j.activities, RECOVER_ACTION_TEXT_MAX),
          logPath: j.logPath,
          outputPath: j.outputPath || (running ? "" : ops(this).outputPath(j.jobId)),
          ...(j.conversationId && { conversationId: j.conversationId }),
          ...(j.client && { client: j.client }),
          ...(j.worktree && { worktree: j.worktree }),
          error: j.error || "",
          ...(j.stopReason && { stopReason: j.stopReason }),
        };
      },

      async readDiskRecentJobs(limit, seenIds, now, modelIndex = null) {
        const days = Number(this.store.settings.retentionDays) || 0;
        const cutoff = days > 0 ? now - days * 86_400_000 : 0;
        const candidates = await readSnapshotPage(this.store, limit, seenIds, now, cutoff);
        const out = [];
        const index = modelIndex || ops(this).buildModelDisplayIndex();
        let configuredModel;
        const readConfiguredModel = () => (configuredModel ??= ops(this).readCodexConfiguredModel());
        for (const item of candidates) {
          const snap = item.snapshot;
          if (this.jobs.has(item.jobId)) continue;
          const startedAt = Number(snap.startedAt) || item.mtimeMs;
          if (cutoff && startedAt < cutoff) continue;
          const channelName = ops(this).resolveJobChannelName(snap);
          out.push({
            jobId: snap.jobId || item.jobId,
            role: snap.role || "oracle",
            slot: snap.slot || "default",
            title: snap.title || "",
            cwd: snap.cwd || "",
            originCwd: originalProjectPath(snap),
            sessionId: snap.sessionId || "",
            engine: snap.engine || "",
            ...fallbackFields(snap, index),
            modelId: snap.modelId || "",
            modelDisplayName: ops(this).formatJobModelDisplay(snap, readConfiguredModel, index),
            resolvedModel: snap.resolvedModel || "",
            resolvedModelName: snap.resolvedModel || jobRawModelName(snap) || "",
            rawModelId: snap.modelId || "",
            ...(channelName && { channelName }),
            status: snap.status === "running" ? "interrupted" : snap.status || (snap.error ? "failed" : "completed"),
            elapsedSec: snap.elapsedSec ?? null,
            silentSec: null,
            startedAt,
            finishedAt: snap.finishedAt || null,
            hitRate: snap.hitRate ?? null,
            contextPct: snap.contextPct ?? null,
            activityCount: Number(snap.activityCount) || 0,
            recentActivities: [],
            lastSummary: snap.lastSummary || "",
            lastAction: snap.lastAction || "",
            logPath: jobLogPath(this.store, item.jobId),
            outputPath: ops(this).outputPath(item.jobId),
            ...(snap.conversationId && { conversationId: snap.conversationId }),
            ...(snap.client && { client: snap.client }),
            ...(snap.worktree && { worktree: snap.worktree }),
            error: snap.error || "",
            ...(snap.stopReason && { stopReason: snap.stopReason }),
          });
        }
        return out;
      },

      async recentJobs(limit, override) {
        const now = Date.now();
        const cap = resolveRecentLimit(limit, override);
        const index = ops(this).buildModelDisplayIndex();
        const disk = await ops(this).readDiskRecentJobs(cap, new Set(this.jobs.keys()), now, index);
        const mem = Array.from(this.jobs.values()).map((j) => ops(this).summarizeJob(j, now, index));
        return [...mem, ...disk]
          .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
          .slice(0, cap);
      },
    },
    public: {
      async listRecentJobs(limit = 120) {
        const now = Date.now();
        const index = ops(this).buildModelDisplayIndex();
        const disk = await ops(this).readDiskRecentJobs(limit, new Set(this.jobs.keys()), now, index);
        const mem = [...this.jobs.values()].map(job => ops(this).summarizeJob(job, now, index));
        return [...mem, ...disk].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, limit);
      },
      // Live and reopened jobs use the same activity shape. Older jobs can replay their text log.
      getJobDetail(jobId) {
        const id = String(jobId || "").trim();
        if (!/^[a-zA-Z0-9_-]{3,48}$/.test(id)) return { ok: false, error: "Invalid jobId" };

        const index = ops(this).buildModelDisplayIndex();
        const job = this.jobs.get(id);
        if (job) {
          return {
            ok: true,
            job: {
              ...ops(this).summarizeJob(job, Date.now(), index),
              activities: (job.activities || []).map((a) => ({
                ...ops(this).timelineRow(projectFallbackActivity(a, job, index)), detail: a.detail || "",
              })),
              prompt: job.promptPreview || "",
              finalText: job.finalText || job.result?.text || ops(this).readFinalText(id),
              recovered: Boolean(job.recovered),
              checkpointPath: ops(this).checkpointPath(id),
              resultAck: this.store.getReceipt(id, "result_ack"),
              userAccepted: Boolean(this.store.getReceipt(id, "user_accept")),
            },
          };
        }

        const events = ops(this).readJobEvents(id);
        const legacy = events ? null : ops(this).readLegacyLog(id);
        const snapshot = ops(this).readJobSnapshot(id);
        const finalText = ops(this).readFinalText(id);
        if (!events && !legacy && !snapshot && !finalText) return { ok: false, error: "Job log not found" };
        const activities = events?.activities || legacy?.activities || [];
        const error = snapshot?.error || activities.findLast((a) => a.type === "error")?.summary || "";
        const checkpoint = safeReadCheckpoint(ops(this).checkpointPath(id));
        const modelContext = { ...(snapshot || {}), modelId: snapshot?.modelId || checkpoint?.modelId || "" };
        return {
          ok: true,
          job: {
            jobId: id,
            role: snapshot?.role || legacy?.role || "",
            slot: snapshot?.slot || legacy?.slot || "default",
            title: snapshot?.title || "",
            cwd: snapshot?.cwd || "",
            originCwd: originalProjectPath(snapshot),
            ...(snapshot?.worktree && { worktree: snapshot.worktree }),
            ...(snapshot?.client && { client: snapshot.client }),
            sessionId: snapshot?.sessionId || "",
            conversationId: snapshot?.conversationId || checkpoint?.conversationId || "",
            engine: snapshot?.engine || "",
            ...fallbackFields(snapshot, index),
            modelId: snapshot?.modelId || checkpoint?.modelId || "",
            modelDisplayName: ops(this).formatJobModelDisplay(modelContext, ops(this).readCodexConfiguredModel, index),
            resolvedModel: snapshot?.resolvedModel || "",
            resolvedModelName: snapshot?.resolvedModel || jobRawModelName(modelContext) || "",
            rawModelId: snapshot?.modelId || checkpoint?.modelId || "",
            ...(ops(this).resolveJobChannelName(snapshot) && { channelName: ops(this).resolveJobChannelName(snapshot) }),
            status: snapshot?.status || (error ? "failed" : "completed"),
            elapsedSec: snapshot?.elapsedSec ?? null,
            silentSec: null,
            startedAt: snapshot?.startedAt ?? null,
            finishedAt: snapshot?.finishedAt ?? null,
            hitRate: snapshot?.hitRate ?? null,
            contextPct: snapshot?.contextPct ?? null,
            activityCount: activities.length,
            recentActivities: activities.slice(-5).map((a) => ops(this).timelineRow(projectFallbackActivity(a, snapshot, index))),
            logPath: jobLogPath(this.store, id),
            activities: activities.map((a) => projectFallbackActivity(a, snapshot, index)),
            prompt: events?.prompt || "",
            finalText,
            error,
            ...(snapshot?.stopReason && { stopReason: snapshot.stopReason }),
            lastAction: snapshot?.lastAction || lastMeaningfulAction(activities, RECOVER_ACTION_TEXT_MAX),
            checkpointPath: ops(this).checkpointPath(id),
            checkpoint: checkpoint || null,
            resultAck: this.store.getReceipt(id, "result_ack"),
            userAccepted: Boolean(this.store.getReceipt(id, "user_accept")),
          },
        };
      },
    },
  };
}
