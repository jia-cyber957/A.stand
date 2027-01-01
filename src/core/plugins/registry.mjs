import { pluginSummary, syncBundledPlugins } from "./bundled.mjs";
import { runProfileCredits } from "./profile-credits.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { safePluginError } from "./codes.mjs";
import { pluginQuotaBindings, pluginQuotaDiagnostic, pluginQuotaProjection, pluginQuotaStatus, retainPluginQuota } from "../quotas/plugin-bridge.mjs";
import { quotaScope, quotaSnapshot } from "../quotas/schema.mjs";
import { PluginCredentials } from "./credentials.mjs";
import { ANCHORED_SLOT_RE, parseAnchoredSlot } from "./account-anchors.mjs";
import { createMiniMaxCredentialBroker, isTrustedMiniMaxEntry, MINIMAX_BROKER_PLUGIN_ID } from "./minimax-broker.mjs";
import { authorizeDoubaoWebSession, DOUBAO_QUOTA_PLUGIN_ID, isTrustedDoubaoEntry } from "./doubao-web-auth.mjs";
import { DoubaoAccounts } from "./doubao-accounts.mjs";
import { pluginId, publicManifest, validateManifest } from "./manifest.mjs";
import { runPlugin } from "./runner.mjs";
import { isLocalPluginPath, pluginPaths, readPluginFile, readPluginPackage, writePluginJson } from "./storage.mjs";
import { MAX_PLUGINS, applyCandidate as applyCandidateFlow, install as installPlugin, preview as previewPlugin } from "./install-flow.mjs";
import { publicPending, sanitizePending, sourcePathOf } from "./pending-update.mjs";
import { scanBoundSources, scanEntry as scanEntryFlow, scheduleSourceScan, sync as syncSources } from "./source-sync.mjs";

const QUOTA_TTL = 45_000;
const activityScope = (id) => quotaScope(`${id}:activity`);
const slotConfigured = (slots, id, slotId) => slots.has(`${id}/${slotId}`) ||
  [...slots].some((key) => key.startsWith(`${id}/acct:${slotId}:`) &&
    ANCHORED_SLOT_RE.test(key.slice(id.length + 1)));

/**
 * Plugin registry state machine.
 *
 * The preview/install pipeline lives in `install-flow.mjs` and the bounded source-directory
 * scan in `source-sync.mjs`; both receive this registry instance, so the persisted state,
 * serial queue and quota bookkeeping stay in exactly one place.
 */
export class PluginRegistry {
  constructor(dataDir, options = {}) {
    this.paths = pluginPaths(dataDir);
    this.credentials = new PluginCredentials(this.paths);
    this.doubao = new DoubaoAccounts(dataDir, { store: options.doubaoStore, env: options.doubaoEnv, credentials: this.credentials });
    this.options = options;
    this.readPackage = options.readPackage || readPluginPackage;
    this.bundled = new Set();
    this.brokers = new Map();
    this.entries = new Map();
    this.previews = new Map();
    this.activity = new Map();
    this.results = new Map();
    this.queue = Promise.resolve();
    this.loaded = null;
    this.closed = false;
    this.lastSourceScanAt = 0;
    this.sourceScanTimer = null;
  }

  ready() {
    return this.loaded ??= (async () => {
      let saved;
      try { saved = JSON.parse(await readPluginFile(this.paths.registry, 2 * 1024 * 1024)); } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (saved.version !== 1 || !Array.isArray(saved.items) || saved.items.length > MAX_PLUGINS) {
        throw new Error("Invalid plugin registry");
      }
      for (const item of saved.items) {
        const savedManifest = item.manifest;
        // Old registries persisted the inherited domains alongside domainScoped=false.
        const credentials = savedManifest?.credentials?.map((slot) => {
          const { domains, ...rest } = slot;
          const inherited = slot.domainScoped === false && domains?.length && domains.length === savedManifest.allowedDomains?.length &&
            savedManifest.allowedDomains.every((domain) => domains.includes(domain));
          return inherited ? rest : slot;
        });
        const manifest = validateManifest({ ...savedManifest, credentials });
        if (!/^[a-f0-9]{64}$/.test(item.digest) || this.entries.has(manifest.id)) throw new Error("Invalid plugin registry entry");
        const entry = { manifest, digest: item.digest, enabled: item.enabled === true };
        const sourcePath = sourcePathOf(item.sourcePath);
        if (sourcePath) entry.sourcePath = sourcePath;
        const pendingUpdate = sanitizePending(item.pendingUpdate);
        if (pendingUpdate) entry.pendingUpdate = pendingUpdate;
        if (item.specialApproved === true) entry.specialApproved = true;
        this.entries.set(manifest.id, entry);
        if (item.enabled === true) this.restoreQuota(manifest.id);
      }
    })().then(async () => {
      await syncBundledPlugins(this, this.options.bundledDir);
      this.scheduleSourceScan();
    });
  }

  serial(callback) {
    const result = this.queue.then(() => this.ready()).then(() => {
      if (this.closed) throw new Error("Plugin registry is closed");
      return callback();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  async persist(entries) {
    const items = [...entries.values()].map((entry) => ({
      manifest: { ...entry.manifest, credentials: entry.manifest.credentials.map(({ domains, domainScoped, ...slot }) =>
        domainScoped ? { ...slot, domains } : slot) },
      digest: entry.digest,
      enabled: entry.enabled === true,
      ...(entry.sourcePath && { sourcePath: entry.sourcePath }),
      ...(entry.pendingUpdate && { pendingUpdate: entry.pendingUpdate }),
      ...(entry.specialApproved === true && { specialApproved: true }),
    }));
    await writePluginJson(this.paths.registry, { version: 1, items });
    this.entries = entries;
    this.options.onQuotaChange?.();
  }

  require(id) {
    const entry = this.entries.get(pluginId(id));
    if (!entry) throw new Error("Plugin is not installed");
    return entry;
  }

  restoreQuota(id) {
    const cached = [...(this.options.cacheStore?.entries.values() || [])].filter(({ snapshot }) =>
      snapshot.source === "plugin" && snapshot.provider === id);
    if (!cached.length) return;
    const scope = activityScope(id);
    const activity = cached.find(({ snapshot }) => snapshot.accountScope === scope);
    const snapshots = cached.map(({ snapshot }) => snapshot).filter((snapshot) => snapshot.accountScope !== scope);
    const status = activity?.snapshot.status === "unknown" && snapshots.length
      ? pluginQuotaStatus({ status: "ok" }, snapshots)
      : activity?.snapshot.status ?? pluginQuotaStatus({ status: "ok" }, snapshots);
    const manifest = this.require(id).manifest;
    const lastError = safePluginError(manifest, activity?.pluginError) ??
      pluginQuotaDiagnostic(manifest, { status }, snapshots);
    this.results.set(id, { snapshots, status, lastError, at: Math.max(...cached.map(({ savedAt }) => savedAt)) });
  }

  async invalidateQuota(id) {
    this.results.delete(id);
    this.options.cacheStore?.removePlugin(id);
    await this.options.cacheStore?.flush();
  }

  /**
   * Vault credentials, except the MiniMax credits plugin whose slots the host broker owns.
   * The broker is enabled only for the installed entry whose exact manifest *and* vetted
   * package bytes match the host-held trust expectation (`isTrustedMiniMaxEntry`); a package
   * that merely declares the broker id/slots/domains gets a fail-closed broker that never
   * resolves a host token. Accepts either a manifest or a registry entry.
   */
  credentialsFor(manifestOrEntry) {
    const entry = manifestOrEntry?.manifest ? manifestOrEntry : this.entries.get(manifestOrEntry?.id);
    const manifest = entry?.manifest ?? manifestOrEntry;
    if (manifest?.id !== MINIMAX_BROKER_PLUGIN_ID) return this.credentials;
    const trusted = entry ? isTrustedMiniMaxEntry(entry) : false;
    const key = `${manifest.id}:${trusted ? entry.digest : "untrusted"}`;
    if (!this.brokers.has(key)) {
      this.brokers.set(key, createMiniMaxCredentialBroker(this.credentials,
        { home: this.options.minimaxHome, trusted }));
    }
    return this.brokers.get(key);
  }

  async automaticQuotaTargets() {
    await this.ready();
    const targets = [];
    for (const { enabled, manifest } of this.entries.values()) {
      if (!enabled) continue;
      if (manifest.id === DOUBAO_QUOTA_PLUGIN_ID) {
        if (isTrustedDoubaoEntry(this.entries.get(manifest.id)) && (await this.doubao.records()).length) targets.push(manifest.id);
        continue;
      }
      if (manifest.id === MINIMAX_BROKER_PLUGIN_ID && this.options.creditProfiles && isTrustedMiniMaxEntry(this.entries.get(manifest.id))) {
        for (const profile of this.options.creditProfiles()) {
          const slots = await createMiniMaxCredentialBroker(this.credentials, { home: profile.home, trusted: true }).configured();
          if ([...slots].some(key => key.startsWith(manifest.id + "/"))) { targets.push(manifest.id); break; }
        }
        continue;
      }
      if (!manifest.credentials.length) { targets.push(manifest.id); continue; }
      const configured = await this.credentialsFor(manifest).configured();
      if (manifest.credentials.some(({ id }) => slotConfigured(configured, manifest.id, id))) targets.push(manifest.id);
    }
    return targets;
  }

  quotaState(id) {
    const result = this.results.get(id);
    return { refreshing: this.activity.has(id), savedAt: result?.at, snapshots: result?.snapshots || [] };
  }

  /** Host-verified plugin → official account evidence for `unifiedQuotaItems`. */
  quotaBindings() {
    const bindings = [];
    for (const entry of this.entries.values()) {
      if (!entry.enabled) continue;
      const result = this.results.get(entry.manifest.id);
      if (Array.isArray(result?.bindings)) bindings.push(...result.bindings);
    }
    return bindings;
  }

  async doubaoQuotaBindings() {
    const entry = this.entries.get(DOUBAO_QUOTA_PLUGIN_ID);
    return entry?.enabled && isTrustedDoubaoEntry(entry) ? (await this.doubao.publicState()).bindings : [];
  }

  async refreshQuota(id) {
    if (await this.start(id, "quota", "", { automatic: true })) await this.activity.get(id)?.task;
  }

  storeQuota(id, result) {
    this.results.set(id, result);
    this.options.cacheStore?.removePlugin(id);
    const activity = quotaSnapshot({
      provider: id, accountScope: activityScope(id), source: "plugin",
    }, { status: result.status }, result.at);
    for (const snapshot of result.snapshots) this.options.cacheStore?.save(snapshot, result.at);
    if (result.status !== "ok" || result.lastError) {
      this.options.cacheStore?.save(activity, result.at, { pluginError: result.lastError });
    }
  }

  async list({ management = false } = {}) {
    await this.ready();
    if (!this.entries.size) return [];
    const configured = await this.credentials.configured();
    const brokerConfigured = [...this.entries.values()].some(({ manifest }) => manifest.id === MINIMAX_BROKER_PLUGIN_ID)
      ? await this.credentialsFor({ id: MINIMAX_BROKER_PLUGIN_ID }).configured() : configured;
    return Promise.all([...this.entries.values()].map(async (entry) => {
      const { id } = entry.manifest;
      const active = this.activity.get(id);
      const result = this.results.get(id);
      const managedDoubao = isTrustedDoubaoEntry(entry);
      const doubao = managedDoubao ? await this.doubao.publicState(result, management) : null;
      const snapshots = entry.enabled ? (doubao?.snapshots ?? result?.snapshots ?? []) : [];
      const slots = id === MINIMAX_BROKER_PLUGIN_ID ? brokerConfigured : configured;
      const configuredSlots = entry.manifest.credentials.filter((slot) =>
        doubao ? doubao.configured && slot.id === "session_cookie" : slotConfigured(slots, id, slot.id));
      return {
        ...publicManifest(entry.manifest), profileCredits: Boolean(this.options.creditProfiles && isTrustedMiniMaxEntry(entry)), enabled: entry.enabled,
        ...(doubao && { authorization: doubao.authorizationOptions.length > 0,
          authorizationOptions: doubao.authorizationOptions,
          credentials: entry.manifest.credentials.map(slot => ({ ...slot, internal: true })) }),
        sourceBound: Boolean(entry.sourcePath), bundled: this.bundled.has(id),
        // Keep local paths and profile labels out of quota projections and MCP.
        ...(management && {
          ...pluginSummary(entry),
          needsLocalSigning: !entry.specialApproved && entry.manifest.credentials.some(slot => slot.localSign),
          sourcePath: entry.sourcePath || (this.bundled.has(id) ? `plugins/${id}` : this.paths.installed(id)),
          ...(doubao && { needsCliLogin: !doubao.authorizationOptions.length, accountLabels: doubao.accountLabels }),
        }),
        pendingUpdate: publicPending(entry.pendingUpdate),
        configuredSlots: configuredSlots.map((slot) => slot.id),
        publicConfiguredSlots: configuredSlots.filter((slot) => !slot.internal).map((slot) => slot.id),
        running: active?.action ?? null,
        status: doubao && !doubao.configured && ["ok", "authorized"].includes(result?.status) ? "idle" : result?.status ?? "idle",
        lastError: result?.lastError ?? null,
        snapshots: snapshots.map((snapshot) => ({
          ...snapshot, stale: snapshot.stale || Date.now() - (Date.parse(snapshot.observedAt) || result?.at || 0) >= QUOTA_TTL ||
            snapshot.windows.some((window) => window.resetsAt && Date.parse(window.resetsAt) <= Date.now()),
        })),
      };
    }));
  }

  preview(input) {
    return previewPlugin(this, input);
  }

  install(previewToken, confirmed, confirmedSpecial) {
    return installPlugin(this, previewToken, confirmed, confirmedSpecial);
  }

  // Bundled-plugin synchronization drives these two steps directly; they stay on the registry so
  // its public surface is unchanged after the pipeline split.
  scanEntry(entry) {
    return scanEntryFlow(this, entry);
  }

  applyCandidate(entry, bundle) {
    return applyCandidateFlow(this, entry, bundle);
  }

  sync(id) {
    return syncSources(this, id);
  }

  scanBoundSources(options) {
    return scanBoundSources(this, options);
  }

  scheduleSourceScan() {
    return scheduleSourceScan(this);
  }

  setEnabled(id, enabled) {
    return this.serial(async () => {
      const entry = this.require(id);
      if (typeof enabled !== "boolean") throw new Error("Invalid plugin switch");
      if (enabled === entry.enabled) return;
      if (!enabled) {
        await this.cancel(id);
        await this.invalidateQuota(id);
      }
      await this.persist(new Map(this.entries).set(id, { ...entry, enabled }));
    });
  }

  uninstall(id) {
    return this.serial(async () => {
      this.require(id);
      await this.cancel(id);
      const directory = this.paths.installed(id);
      const trash = path.join(this.paths.directory, `.remove-${randomUUID()}`);
      let moved = false;
      try {
        await fs.rename(directory, trash);
        moved = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const next = new Map(this.entries);
      next.delete(id);
      try {
        await this.invalidateQuota(id);
        await this.credentials.delete(id);
        await this.persist(next);
      } catch (error) {
        if (moved) await fs.rename(trash, directory);
        throw error;
      }
      this.bundled.delete(id);
      if (moved) await fs.rm(trash, { recursive: true, force: true });
    });
  }

  configure(id, name, { value, file, remove } = {}) {
    return this.serial(async () => {
      const entry = this.require(id);
      // Accept either a declared non-internal base slot or an exact anchored slot of one.
      const anchored = typeof name === "string" ? parseAnchoredSlot(name) : null;
      if (typeof name !== "string" || (name.startsWith("acct:") && !anchored)) {
        throw new Error("Plugin credential slot is unavailable");
      }
      const baseId = anchored ? anchored.baseSlot : name;
      const slot = !isTrustedDoubaoEntry(entry) && entry.manifest.credentials.find((s) =>
        s.id === baseId && (!s.internal || remove === true));
      if (!slot) throw new Error("Plugin credential slot is unavailable");
      if (file !== undefined) {
        if (!slot.fileExtension || !isLocalPluginPath(file) || !isLocalPluginPath(await fs.realpath(file)) ||
            path.extname(file).toLowerCase() !== slot.fileExtension) throw new Error("Choose a credential file of the declared type");
        value = (await readPluginFile(file, 24 * 1024)).toString("utf8");
      }
      await this.cancel(id);
      await this.invalidateQuota(id);
      if (remove === true) {
        if (typeof this.credentials.removeSlot === "function") await this.credentials.removeSlot(id, name);
        else await this.credentials.delete(id, name);
      } else if (anchored || typeof this.credentials.setAnchored !== "function") {
        await this.credentials.set(id, name, value);
      } else {
        await this.credentials.setAnchored(id, baseId, value);
      }
      this.options.onQuotaChange?.();
    });
  }

  start(id, action, option = "", { automatic = false } = {}) {
    return this.serial(async () => {
      const entry = this.require(id);
      if (!entry.enabled) throw new Error("Enable this plugin before running it");
      const managedDoubao = isTrustedDoubaoEntry(entry);
      const selected = action === "authorize" && managedDoubao
        ? (await this.doubao.profiles()).find(profile => profile.option === option) : null;
      if (action === "authorize" && (managedDoubao ? !selected : !entry.manifest.authorization ||
          (entry.manifest.authorizationOptions.length && !entry.manifest.authorizationOptions.some((item) => item.id === option)))) {
        throw new Error("Plugin authorization option is unavailable");
      }
      if (this.activity.has(id)) return false;
      if (this.activity.size >= 4) throw new Error("Plugin workers are busy, try again");
      if (automatic && !(await this.automaticQuotaTargets()).includes(id)) return false;
      const controller = new AbortController();
      const task = Promise.resolve().then(async () => {
        const directory = this.paths.installed(id);
        const bundle = await this.readPackage(directory);
        if (bundle.digest !== entry.digest) throw new Error("Installed plugin contents changed");
        if (controller.signal.aborted) return;
        const run = this.options.run || runPlugin;
        const runOptions = { ...this.options, credentials: this.credentialsFor(entry),
          action, option, signal: controller.signal, onCredentialChange: () => this.invalidateQuota(id),
          approvedSpecial: entry.specialApproved === true };
        const result = action === "authorize" && managedDoubao
          ? await (this.options.authorizeDoubao || authorizeDoubaoWebSession)({
            bindSession: input => this.doubao.bind(selected, { ...input, signal: controller.signal }),
            signal: controller.signal, fetcher: this.options.fetcher,
          })
          : action === "quota" && managedDoubao
          ? await this.doubao.run(run, { ...bundle, directory }, runOptions, this.results.get(id)?.snapshots)
          : action === "quota" && isTrustedMiniMaxEntry(entry) && this.options.creditProfiles
          ? await runProfileCredits(run, { ...bundle, directory }, runOptions, this.options.creditProfiles())
          : await run({ ...bundle, directory }, runOptions);
        if (controller.signal.aborted) return;
        const current = this.results.get(id);
        const previous = current?.snapshots || [];
        const projected = action === "quota" && result.status === "ok" ? result.projected ?? pluginQuotaProjection(entry.manifest, result) : [];
        let status = result.status;
        if (status === "ok" && action === "authorize") status = result.value?.authorized === true ? "authorized" : "error";
        if (action === "quota") status = pluginQuotaStatus(result, projected);
        const lastError = action === "quota" ? pluginQuotaDiagnostic(entry.manifest, result, projected)
          : status === "authorized" ? null : safePluginError(entry.manifest, result.lastError,
            result.status === "timeout" ? "timeout" : "rpc_rejected");
        const at = Date.now();
        if (action === "quota") this.storeQuota(id, {
          snapshots: retainPluginQuota(previous, projected, result.status), status, at, lastError,
          bindings: result.status === "ok" ? pluginQuotaBindings(entry.manifest, result, projected)
            : current?.bindings || [],
        });
        else {
          if (status === "authorized") {
            if (!managedDoubao) await this.invalidateQuota(id);
            setTimeout(()  => { if (!this.closed) void this.refreshQuota(id).catch(() => {}); }, 100).unref();
          }
          this.results.set(id, { snapshots: status === "authorized" && !managedDoubao ? [] : previous, status, at, lastError });
        }
      }).catch((error) => {
        if (controller.signal.aborted) return;
        const previous = this.results.get(id);
        const failure = { status: "error", snapshots: retainPluginQuota(previous?.snapshots || [], [], "error"), at: Date.now(),
          lastError: safePluginError(entry.manifest, error, "worker_crash"),
          ...(action === "quota" && previous?.bindings ? { bindings: previous.bindings } : {}) };
        if (action === "quota") this.storeQuota(id, failure);
        else this.results.set(id, failure);
      }).finally(() => {
        this.activity.delete(id);
        if (!this.closed) this.options.onQuotaChange?.(id);
      });
      this.activity.set(id, { action, controller, task });
      this.options.onQuotaChange?.();
      return true;
    });
  }

  async cancel(id) {
    const active = this.activity.get(id);
    if (!active) return;
    active.controller.abort();
    await active.task;
  }

  cancelAuthorization(id) {
    return this.serial(async () => {
      this.require(id);
      if (this.activity.get(id)?.action === "authorize") await this.cancel(id);
    });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.sourceScanTimer);
    this.sourceScanTimer = null;
    await this.queue;
    await Promise.all([...this.activity.keys()].map((id) => this.cancel(id)));
    this.previews.clear();
  }
}
