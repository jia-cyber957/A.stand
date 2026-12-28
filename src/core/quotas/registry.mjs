import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { safeKill } from "../../engines/base.mjs";
import { bindAcpTransport } from "../../engines/acp-base/transport.mjs";
import { closeAcpClient } from "../../engines/acp-base/lifecycle.mjs";
import { launchForShell } from "../../engines/universal-acp/env.mjs";
import { EXTENSIBLE_CLI_PRESETS } from "../cli-registry.mjs";
import { getCliManifest } from "../cli-catalog/manifest.mjs";
import { resolveCliPresetBinary, resolveCodexBinary } from "../paths/binary.mjs";
import { resolveDshBinary } from "../paths/dsh.mjs";
import { MAX_QUOTA_CACHE_ENTRIES as MAX_ENTRIES, quotaCacheKey as keyFor } from "./cache-store.mjs";
import { bindCodexQuotaLedger, codexLedgerKey, matchesCodexQuota, peekCodexQuota } from "./codex-snapshot.mjs";
import { copilotQuotaExchange } from "./providers/copilot.mjs";
import { officialProviders } from "./providers/index.mjs";
import { parseCodexQuota } from "./providers/codex.mjs";
import { MINIMAX_UNSUBSCRIBED, resolveMiniMaxCredential } from "./providers/minimax.mjs";
import { isTransientQuotaStatus, quotaScope, quotaSnapshot } from "./schema.mjs";
import { officialQuotaEngine } from "./unified.mjs";
import { credentialFingerprint, MAX_RESPONSE_BYTES as MAX_RESPONSE, readJson, readText } from "./credential-files.mjs";

// The account/credential matrix lives in `targets.mjs`; re-exported here so every existing
// `import { officialQuotaTargets } from "./registry.mjs"` keeps working unchanged.
export { officialQuotaTargets } from "./targets.mjs";

const TTL = 45_000;
export const MAX_PROBES = 3;

export function parseQuotaJson(text) {
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  // Some CLIs emit a banner ahead of their machine-readable output.
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) return JSON.parse(cleaned.slice(first, last + 1));
  throw new SyntaxError("Expected quota JSON");
}

export async function stopQuotaProcess(child) {
  if (process.platform !== "win32" && child.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  return safeKill(child, { timeoutMs: 750, treeGraceMs: 600, forceWindowsTree: true });
}

async function quotaExecutable(command, env) {
  if (path.isAbsolute(command)) return { command, useShell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command) };
  const pathEnv = Object.keys(env).find((key) => key.toLowerCase() === "path");
  const folders = (env[pathEnv] || "").split(path.delimiter).map((dir) => dir.replace(/^"|"$/g, "")).filter(path.isAbsolute);
  const preset = EXTENSIBLE_CLI_PRESETS.find((entry) => entry.command === command);
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  if (process.platform === "win32" && /\.(exe|cmd|bat)$/i.test(command)) extensions.splice(0, extensions.length, "");
  for (const extension of extensions) {
    if (extension === ".cmd") {
      for (const raw of preset?.windowsPaths || []) {
        const candidate = raw.replace(/%([^%]+)%/g, (token, name) => env[name] ?? token);
        if (!path.isAbsolute(candidate) || !/\.exe$/i.test(candidate)) continue;
        try { if ((await fs.stat(candidate)).isFile()) return { command: candidate, useShell: false }; } catch {}
      }
    }
    for (const folder of folders) {
      const candidate = path.join(folder, command + extension);
      try {
        if ((await fs.stat(candidate)).isFile()) return { command: candidate, useShell: process.platform === "win32" && /\.(cmd|bat)$/i.test(candidate) };
      } catch {}
    }
  }
  return resolveCliPresetBinary(preset || { command });
}

async function probeAcpAuth(proc, signal) {
  const state = { proc, sessionRoles: new Map() };
  let bytes = 0;
  let stopping;
  const stop = () => stopping ??= stopQuotaProcess(proc);
  const count = (chunk) => {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE) void stop();
  };
  proc.stdout.on("data", count);
  proc.stderr.on("data", count);
  bindAcpTransport(state, {
    timeoutError: () => new Error("Quota auth probe timed out"),
    responseError: () => new Error("Quota auth probe was rejected"),
    exitError: () => new Error("Quota auth probe exited"),
    selectPermission: () => null,
    onServerRequest: (_msg, answer) => answer({ error: { code: -32601, message: "Method not supported" } }),
    onMessage: () => {},
    stderrLines: 8,
  });
  const abort = () => { void stop(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const initialized = await state.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 5_000);
    signal?.throwIfAborted();
    // Kimi checks OAuth readiness at session/new. No prompt, login, or tool request is sent.
    const { sessionId } = await state.request("session/new", { cwd: os.tmpdir(), mcpServers: [] }, 12_000) ?? {};
    if (sessionId && initialized?.agentCapabilities?.sessionCapabilities?.delete) {
      await state.request("session/delete", { sessionId }, 2_000).catch(() => {});
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await (stopping ?? closeAcpClient(state));
    proc.stdout.destroy();
    proc.stderr.destroy();
  }
}

export async function runQuotaCommand(command, args, { signal, env = process.env, acceptFailure, acpAuth = false, copilotQuota = false } = {}) {
  signal?.throwIfAborted();
  const binary = await quotaExecutable(command, env);
  signal?.throwIfAborted();
  if (!binary) throw Object.assign(new Error("Provider executable not found"), { quotaCode: "unavailable" });
  const launch = launchForShell(binary.command, args, binary.useShell);
  const child = spawn(launch.command, launch.args, {
    env, detached: process.platform !== "win32", windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments, stdio: [acpAuth || copilotQuota ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (copilotQuota) return copilotQuotaExchange(child, { signal, stop: stopQuotaProcess, maxBytes: MAX_RESPONSE });
  if (acpAuth) return probeAcpAuth(child, signal);
  return new Promise((resolve, reject) => {
    const output = [];
    const errors = [];
    let bytes = 0;
    let stopping = false;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result);
    };
    const stop = async (error) => {
      if (stopping) return;
      stopping = true;
      try { await stopQuotaProcess(child); } finally {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(error);
      }
    };
    const abort = () => { void stop(signal.reason); };
    const collect = (chunks) => (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE) void stop(new Error("Quota output exceeded limit"));
      else chunks.push(chunk);
    };
    child.stdout.on("data", collect(output));
    child.stderr.on("data", collect(errors));
    child.on("error", (error) => {
      if (error.code === "ENOENT") error.quotaCode = "unavailable";
      if (!stopping) finish(error);
    });
    child.on("close", (code) => {
      if (stopping) return;
      const decode = (chunks) => Buffer.concat(chunks).toString("utf8").replace(/\x1b\[[0-9;]*m/g, "").trim();
      const detail = [decode(output), decode(errors)].filter(Boolean).join("\n");
      if (code === 0) return finish(null, detail);
      try {
        if (acceptFailure?.(detail)) return finish(null, detail);
      } catch {}
      const quotaStatus = command === "mmx" && MINIMAX_UNSUBSCRIBED.test(detail) ? "not_subscribed" :
        /(?:\b401\b|not (?:logged|signed) in|unauthenticated|authentication required)/i.test(detail)
          ? "unauthenticated" : /(?:not subscribed|no (?:active )?subscription)/i.test(detail) ? "unsubscribed" : "error";
      finish(Object.assign(new Error("Quota command failed"), { quotaStatus }));
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function fetchQuotaJson(url, options, signal, fetcher) {
  const response = await fetcher(url, { ...options, redirect: "manual", credentials: "omit", signal });
  if (!response.ok) {
    await response.body?.cancel();
    return { response, json: null };
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body || []) {
    length += chunk.length;
    if (length > MAX_RESPONSE) throw new Error("Quota response exceeded limit");
    chunks.push(chunk);
  }
  return { response, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}

export class QuotaRegistry {
  constructor({ providers = officialProviders, timeoutMs = 25_000, ttlMs = TTL,
    now = Date.now, run = runQuotaCommand, fetcher = globalThis.fetch, context = {}, cacheStore, onChange } = {}) {
    Object.assign(this, { providers, timeoutMs, ttlMs, now, run, fetcher, context, cacheStore, onChange });
    this.cache = new Map([...(cacheStore?.entries || [])].filter(([, entry]) => entry.snapshot.source !== "plugin"));
    this.inflight = new Map();
    this.pending = [];
    this.projection = 0;
    this.lastProjection = 0;
    this.projected = new WeakSet();
    this.owners = new Map();
    this.backoff = new Map();
    this.active = 0;
    this.closed = false;
    bindCodexQuotaLedger(context.codexEngine, this);
  }

  // A full projection is authoritative for absence. A slow older scan must not
  // drop a newly added account. GET of a single (possibly old) row is pure.
  beginProjection() { return ++this.projection; }

  reconcileTargets(targets, ticket = this.beginProjection()) {
    for (const target of targets) this.projected.add(target);
    if (ticket < this.lastProjection || targets.some(t => t.isBound && !t.isBound())) return false;
    this.lastProjection = ticket;
    const active = new Map(targets.map(target => [keyFor(target), target]));
    this.owners = new Map(targets.map(t => [keyFor(t), this.owner(t)]));
    for (const key of new Set([...this.cache.keys(), ...this.inflight.keys(), ...this.backoff.keys()])) {
      const target = active.get(key);
      if (!target?.accountVerified) this.discard(key);
      else this.adopt(key, target);
    }
    return true;
  }

  owner(target) {
    return JSON.stringify([target.accountScope, target.accountVerified, target.stableAccountIdentity ? null : target.credentialStamp]);
  }

  // A delayed eligibility check from a GET must not adopt a superseded owner.
  isCurrentTarget(target) {
    return (!target.isBound || target.isBound()) &&
      (!this.projected.has(target) || this.owners.get(keyFor(target)) === this.owner(target));
  }

  discardProfile(engineId, profileId) {
    for (const key of new Set([...this.owners.keys(), ...this.cache.keys(), ...this.inflight.keys(), ...this.backoff.keys()])) {
      const [source, provider, region, slot] = JSON.parse(key);
      if (slot !== profileId || officialQuotaEngine({ source, provider, region }) !== engineId) continue;
      this.owners.delete(key);
      this.discard(key);
    }
  }

  discard(key) {
    const old = this.inflight.get(key);
    this.inflight.delete(key);
    this.cache.delete(key);
    this.backoff.delete(key);
    this.cacheStore?.removeOfficial?.(key);
    old?.controller.abort(new Error("Quota owner changed"));
  }

  adopt(key, identity) {
    const row = this.cache.get(key);
    const run = this.inflight.get(key);
    const changed = (scope, verified, stamp) => scope !== identity.accountScope ||
      (verified !== false) !== (identity.accountVerified !== false) ||
      (!identity.stableAccountIdentity && stamp !== identity.credentialStamp);
    if ((row && changed(row.snapshot.accountScope, row.accountVerified, row.credentialStamp)) ||
        (run && changed(run.accountScope, run.accountVerified, run.credentialStamp))) this.discard(key);
  }

  isCoolingDown(identity) {
    const failure = this.backoff.get(keyFor(identity));
    return !!failure && failure.scope === identity.accountScope && failure.until > this.now();
  }

  get(identity) {
    const key = keyFor(identity);
    const verified = identity.accountVerified !== false;
    const cached = this.cache.get(key);
    const entry = cached && cached.snapshot.accountScope === identity.accountScope &&
      (cached.accountVerified !== false) === verified ? cached : undefined;
    const refreshing = this.inflight.get(key)?.accountScope === identity.accountScope && this.inflight.has(key);
    const codex = verified && identity.provider === "codex" &&
      peekCodexQuota({ ...this.context, ...identity, cacheStore: this.cacheStore });
    const newerCodex = codex && codex.fetchedAtMs > (entry?.savedAt ?? 0);
    const stampChanged = newerCodex
      ? (entry && Object.hasOwn(entry, "credentialStamp") && entry.credentialStamp !== identity.credentialStamp) ||
        Math.floor(identity.credentialMtimeMs) > codex.fetchedAtMs
      : Boolean(entry) && entry.credentialStamp !== identity.credentialStamp;
    const credentialChanged = (Boolean(cached && !entry) || stampChanged) && !(entry && Object.hasOwn(entry, "attemptedCredentialStamp") &&
      entry.attemptedCredentialStamp === identity.credentialStamp);
    // Matching account scopes are only proof across credential revisions when bound to a stable identity.
    const cleared = stampChanged && !identity.stableAccountIdentity;
    const snapshot = cleared ? null : newerCodex ? quotaSnapshot(identity, parseCodexQuota(codex)) : entry?.snapshot ?? null;
    const now = this.now();
    const savedAt = cleared ? null : newerCodex ? codex.fetchedAtMs : entry?.savedAt ?? null;
    const ageSec = savedAt === null ? null : Math.max(0, Math.floor((now - savedAt) / 1000));
    return { ...publicQuotaTarget(identity), ...(identity.doubaoHint && { doubaoHint: identity.doubaoHint }), accountVerified: verified, credentialChanged, refreshing, savedAt, ageSec, snapshot: snapshot && {
      ...snapshot, stale: !verified || snapshot.stale || stampChanged ||
        (savedAt !== null && now - savedAt >= this.ttlMs) ||
        snapshot.windows.some((window) => window.resetsAt && Date.parse(window.resetsAt) <= now),
    } };
  }

  hasQuotaAccountEvidence(provider) {
    const entry = [...this.cache.values()].findLast(({ snapshot }) =>
      snapshot.provider === provider && snapshot.profileId === "default");
    return entry?.snapshot.usageKnown === true && entry.snapshot.status !== "unauthenticated";
  }

  refresh(identity, { force = false, explicit = force } = {}) {
    const key = keyFor(identity);
    if (!this.isCurrentTarget(identity)) return Promise.resolve(null);
    if (this.closed || (!explicit && this.isCoolingDown(identity))) return Promise.resolve(this.get(identity).snapshot);
    this.adopt(key, identity);
    const existing = this.inflight.get(key);
    if (existing) {
      if (identity.credentialStamp !== existing.credentialStamp ||
          (explicit && identity.provider === "kimi-mimo" && identity.region === "kimi" && !existing.explicit)) {
        return existing.drained.then(() => existing.controller.signal.reason?.message === "Quota owner changed"
          ? null : this.refresh(identity, { force, explicit }));
      }
      return existing.result;
    }
    const verified = identity.accountVerified !== false;
    const { snapshot: cached, credentialChanged } = this.get(identity);
    if ((!force && !(explicit && cached?.status === "refreshable") && verified && cached && !cached.stale) ||
        this.closed || this.inflight.size >= MAX_ENTRIES) {
      return Promise.resolve(cached);
    }
    const provider = Object.hasOwn(this.providers, identity.provider) && this.providers[identity.provider];
    if (!provider) return Promise.resolve(null);
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let started = false;
    let launch;
    const ready = new Promise((resolve) => { launch = resolve; });
    const run = (command, args, options) => this.run(command, args, { env: identity.env, ...options, signal });
    const fetchJson = (url, options) => fetchQuotaJson(url, options, signal, this.fetcher);
    const context = {
      env: process.env, home: os.homedir(), readText, readJson, ...this.context,
      ...identity, force: force || credentialChanged, explicit, signal, run, fetchJson, parseJson: parseQuotaJson, cacheStore: this.cacheStore,
    };
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const work = Promise.race([ready, aborted]).then(() => provider.read(context));
    const capturePostStamp = async () => {
      if (!Array.isArray(identity.credentialFiles) || !identity.credentialFiles.length ||
          !["amp", "grok", "codebuddy"].includes(identity.provider)) return identity;
      // CLIs like `amp usage` / `grok usage` can refresh their own local auth file during a probe;
      // capture the post-read fingerprint so the saved reading is not immediately marked stale.
      const postStamp = quotaScope(JSON.stringify(await credentialFingerprint(identity.credentialFiles)));
      return postStamp ? { ...identity, credentialStamp: postStamp } : identity;
    };
    // The controller is the per-attempt generation. Reject obsolete completions
    // (including errors) after both asynchronous credential checks.
    const commit = async (data) => {
      const post = await capturePostStamp();
      const valid = !identity.verifyAccount || !identity.accountVerified ||
        await Promise.resolve().then(() => identity.verifyAccount()).catch(() => false);
      if (this.closed || this.inflight.get(key)?.controller !== controller) return null;
      if (!valid || !this.isCurrentTarget(identity)) {
        this.discard(key);
        return null;
      }
      return this.save(post, data);
    };
    const result = Promise.race([work, aborted]).then(
      async (data) => {
        const snapshot = await commit(data);
        if (this.inflight.get(key)?.controller === controller) this.inflight.delete(key);
        return snapshot;
      },
      async (error) => {
        const snapshot = await commit(signal.aborted ? { status: "timeout", error: "deadline" } : {
          status: error.quotaStatus || (error instanceof SyntaxError ? "unknown" : "error"),
          error: error.quotaCode || (error instanceof SyntaxError ? "unrecognized_response" : "probe_failed"),
        });
        if (!signal.aborted && this.inflight.get(key)?.controller === controller) this.inflight.delete(key);
        return snapshot;
      },
    );
    const drained = Promise.allSettled([work, result]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (this.inflight.get(key)?.controller === controller) this.inflight.delete(key);
      if (started) {
        this.active--;
        if (!this.closed && signal.reason?.message !== "Quota owner changed") this.onChange?.(identity);
      }
      this.schedule();
    });
    this.inflight.set(key, { controller, result, drained, explicit, credentialStamp: identity.credentialStamp,
      accountScope: identity.accountScope, accountVerified: identity.accountVerified });
    this.onChange?.();
    this.pending.push(() => {
      if (signal.aborted) return;
      started = true;
      this.active++;
      const deadlineMs = identity.qoderDirectory ? Math.max(this.timeoutMs, 40_000) : this.timeoutMs;
      timer = setTimeout(() => controller.abort(new Error("Quota deadline")), deadlineMs);
      launch();
    });
    this.schedule();
    return result;
  }

  schedule() {
    while (!this.closed && this.active < MAX_PROBES && this.pending.length) this.pending.shift()();
  }

  save(identity, data = {}) {
    data ??= {};
    const key = keyFor(identity);
    if (!this.isCurrentTarget(identity)) return null;
    if (this.inflight.has(key) && this.inflight.get(key).accountScope !== identity.accountScope) this.discard(key);
    const previous = this.get(identity).snapshot;
    if (previous?.usageKnown && (!data.status || data.status === "ok") && (!data.windows?.length || data.usageKnown === false)) {
      data = { ...data, status: "unknown" };
    }
    // A target whose credential source could not be verified cannot prove the cached reading
    // belongs to the same account, so a transient failure must never resurrect it.
    const verified = identity.accountVerified !== false;
    const fallback = verified && previous?.usageKnown && data.error !== "account_balance_unavailable" &&
      isTransientQuotaStatus(data.status);
    const snapshot = quotaSnapshot(identity, fallback ? {
      ...previous, stale: true, status: data.status, error: data.error, lastRefreshError: data.status,
    } : data, this.now());
    const savedAt = this.now();
    const last = this.backoff.get(key);
    this.backoff.delete(key);
    if (isTransientQuotaStatus(snapshot.status)) {
      const delay = Math.min(20 * 60_000, last?.scope === identity.accountScope ? last.delay * 2 : 60_000);
      this.backoff.set(key, { scope: identity.accountScope, delay, until: savedAt + delay });
      if (this.backoff.size > MAX_ENTRIES) this.backoff.delete(this.backoff.keys().next().value);
    }
    if (!verified) this.cacheStore?.removeOfficial?.(key);
    const credentialStamp = fallback ? this.cache.get(key)?.credentialStamp : identity.credentialStamp;
    this.cache.delete(key);
    this.cache.set(key, { snapshot, savedAt, credentialStamp, accountVerified: verified,
      attemptedCredentialStamp: identity.credentialStamp });
    if (verified && !this.closed) this.cacheStore?.save(snapshot, savedAt, {
      codexTarget: identity.provider === "codex" ? identity : null,
      codexRateLimits: data.codexRateLimits,
      credentialStamp,
    });
    if (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value);
    return snapshot;
  }

  recordCodexRateLimits(target, snapshot) {
    if (!this.cacheStore || this.closed || !target.accountVerified ||
      !codexLedgerKey(target.codexHome, target.codexIdentity) || !matchesCodexQuota(snapshot, target)) return;
    const previous = this.cacheStore.readCodexRateLimits(target);
    if (previous && (previous.fetchedAtMs > snapshot.fetchedAtMs ||
      previous.fetchedAtMs === snapshot.fetchedAtMs && previous.stale === Boolean(snapshot.stale))) return;
    this.save(target, { ...parseCodexQuota(snapshot), codexRateLimits: snapshot });
  }

  async close() {
    this.closed = true;
    this.pending.length = 0;
    const running = [...this.inflight.values()];
    for (const { controller } of running) controller.abort(new Error("Quota registry closed"));
    await Promise.allSettled(running.map(({ drained }) => drained));
  }
}

export function publicQuotaTarget({ provider, source, profileId, region, accountScope, accountLabel, channelId }) {
  return { provider, source, profileId, region, accountScope, accountLabel, ...(channelId && { channelId }) };
}

const QUOTA_COMMANDS = { minimax: "mmx", "volc-ark": "arkcli" };

export async function isOfficialQuotaInstalled(target, dataDir) {
  const engine = officialQuotaEngine(target);
  if (engine === "codex") return Boolean(resolveCodexBinary());
  if (engine === "deepseek-harness") return target.hasApiKey || target.deepSeekAccount || Boolean(resolveDshBinary(dataDir));
  if (engine === "doubao") return Boolean(target.doubaoDatabase);
  if (engine === "minimax") {
    const credential = await resolveMiniMaxCredential({ ...target, readJson });
    if (credential?.source === "mcode" && credential.token) return true;
    if (credential) {
      if (await quotaExecutable(QUOTA_COMMANDS.minimax, target.env)) return true;
      // The mmx shim may be missing while a valid mcode OAuth record can still answer.
      const backup = await resolveMiniMaxCredential({ ...target, readJson, prefer: "mcode" });
      if (backup?.token) return true;
    }
    return false;
  }
  const descriptor = getCliManifest(engine);
  return Boolean(await quotaExecutable(QUOTA_COMMANDS[target.provider] || descriptor?.command || engine, target.env));
}
