import { hasProcessLeases, pooledAcpClient, processBudget, SLOT_TIER_COLD, SLOT_TIER_HOT, SLOT_TIER_WARM } from "./acp-base/pool.mjs";
import { ROLE_SPECS } from "../core/constants.mjs";
import { isUnsupportedReasoning } from "../core/error-classify.mjs";
import { resolveCliPresetBinary } from "../core/paths.mjs";
import { proxyFingerprint } from "./base.mjs";
import { advertisedAcpEffort, recognizedEffortTier, resolveAcpEffortCandidates } from "./acp/config-options.mjs";
import { buildAcpEnv, markRateLimitError, normalizeCwd } from "./universal-acp/env.mjs";
import { collectAcpModelOptions, normalizeAcpUsage } from "./universal-acp/options.mjs";
import { connectAcpClient } from "./universal-acp/client.mjs";
import { createTurnStreamListener } from "./universal-acp/activity.mjs";
import { ACP_CANCEL_MS, ACP_IDLE_MS, closeAcpClient, releaseAcpClients, retainAcp, setAcpSlotTier } from "./acp-base/lifecycle.mjs";
import { emptyTurnError } from "./acp-base/output.mjs";
import { ENFORCED_READ_ONLY_MODES } from "./acp-base/permissions.mjs";
import { bindAfterglow } from "./universal-acp/afterglow.mjs";
import { listAcpModels, runAcpHealthCheck } from "./universal-acp/models.mjs";
import { detectEngineQuotaNotice } from "./doubao/limit-notice.mjs";
import { createAcpQuotaCollector } from "./quota-usage.mjs";
import { countCodebuddyUsageSteps, readCodebuddyTurnUsage } from "./acp/codebuddy-usage.mjs";

export { buildAcpEnv, launchForShell, markRateLimitError } from "./universal-acp/env.mjs";
export { collectAcpModelOptions, normalizeAcpUsage } from "./universal-acp/options.mjs";

const DEFAULT_IDLE_TIMEOUT_MS = 1_800_000, DEFAULT_ABSOLUTE_TIMEOUT_MS = 7_200_000;

// Enforce only an explicit caller sandbox, never infer capabilities from a role.
function readOnlyModeRejectedError(engineId, mode, cause) {
  const detail = cause?.message || String(cause || "no enforced read-only mode declared");
  const err = new Error(
    `[READ_ONLY_MODE_REJECTED] ${engineId} refused enforced read-only mode "${mode || "(undeclared)"}" for explicit read-only sandbox: ${detail}. ` +
    `No prompt was sent; the requested sandbox was unavailable.`
  );
  err.code = "READ_ONLY_MODE_REJECTED";
  err.cause = cause;
  return err;
}
const NON_THINKING_MODEL = /(?:^|[/:_-])(?:non[-_]?thinking|no[-_]?thinking|instant)(?:$|[/:_-])/i;

export class UniversalAcpEngine {
  supportsLaunchOverlay = true;

  constructor(descriptor, resolveBinaryFn = resolveCliPresetBinary, { reapIdleMs = ACP_IDLE_MS, cancelMs = ACP_CANCEL_MS, budget = processBudget } = {}) {
    this.processBudget = budget;
    this.reapIdleMs = reapIdleMs;
    this.cancelMs = cancelMs;
    this.shuttingDown = false;
    this.id = descriptor.id;
    this.descriptor = descriptor;
    this.resolveBinaryFn = resolveBinaryFn;
    // One child process per working directory: some ACP CLIs (CodeBuddy) ignore
    // session/new's cwd and only honour the spawned process cwd.
    this.clients = new Map();
    this.connecting = new Map();
    this.sessions = new Map();
    this.busy = new Set();
    this.latestModels = [];
    this.modelsFetchedAt = 0;
    this.modelsPromise = null;
  }
  /**
   * A client is idle when no turn is streaming on it and no request is in
   * flight. Only idle clients may be recycled on a proxy state flip.
   */
  #isClientIdle(state) {
    return !hasProcessLeases(state);
  }
  #clientForSession(sessionId) {
    const active = [...this.clients.values()].find((state) => state.turns.has(sessionId));
    if (active) return active;
    for (const state of this.clients.values()) {
      if (state.sessions?.has(sessionId)) return state;
    }
    return null;
  }
  async #ensureClient(cwd, signal, { env: overlayEnv, extraArgs = [] } = {}) {
    const { key: cwdKey, resolved: normalizedCwd } = normalizeCwd(cwd);
    const poolKey = extraArgs.length || Object.keys(overlayEnv || {}).length
      ? JSON.stringify([cwdKey, extraArgs, overlayEnv]) : cwdKey;
    const env = { ...(await buildAcpEnv(this.id)), ...overlayEnv };
    const fp = proxyFingerprint(env);
    if (this.shuttingDown) throw new Error("ACP engine is shutting down");
    return pooledAcpClient(this, poolKey, () =>
      connectAcpClient(this, { cwdKey, poolKey, normalizedCwd, env, extraArgs, fingerprint: fp, signal }), {
      close: closeAcpClient,
      reuse: (state) => !state.proxyFingerprint || state.proxyFingerprint === fp || !this.#isClientIdle(state),
    });
  }
  async #configureSession(state, sessionId, { sandbox, model, effort, reasoningMode, signal, reasoning }) {
    const protectedMode=sandbox==="read-only";
    const softReadOnly = protectedMode && this.descriptor.capabilities?.readOnlySoftFallback === true;
    const declaredMode = String(this.descriptor.readOnlyMode || "").trim();
    if (protectedMode && !softReadOnly && !ENFORCED_READ_ONLY_MODES.has(declaredMode.toLowerCase())) {
      throw readOnlyModeRejectedError(this.id, declaredMode, new Error(
        `descriptor declares readOnlyMode "${declaredMode || "(empty)"}", which is not an enforced read-only mode`
      ));
    }
    const declaresModeOption = () => (state.sessionConfigOptions.get(sessionId) || [])
      .some((option) => option?.id === "mode" || option?.category === "mode");
    const mode = protectedMode ? declaredMode : this.descriptor.writeMode || "build";
    let setModeApplied = false, setModeError = null;
    if (softReadOnly) {
      // Soft read-only engines (Doubao) accept session/set_mode("plan") but advertise no
      // "mode" config option. Never send set_config_option(mode), and never grant a terminal:
      // fail-closed permission checks run via state.sessionRoles = "read-only".
      try {
        await state.request("session/set_mode", { sessionId, modeId: declaredMode || "plan" }, 10_000);
      } catch {}
      state.readOnlyModes.delete(sessionId);
    } else if (mode) {
      try {
        await state.request("session/set_mode", { sessionId, modeId: mode }, 10_000);
        setModeApplied = true;
        // Only a session whose read-only mode was actually applied may be granted a terminal.
        if (protectedMode) state.readOnlyModes.set(sessionId, mode);
      } catch (err) {
        setModeError = err;
        // set_mode did not apply: fall back to an advertised `mode` config option below.
        // The protected guard still rejects unless a usable read-only mode takes effect.
      }
    }
    const requestOption = async (configId, value) => {
      signal?.throwIfAborted();
      const result = await state.request("session/set_config_option", { sessionId, configId, value }, 10_000);
      if (Array.isArray(result?.configOptions)) state.sessionConfigOptions.set(sessionId, result.configOptions);
    };
    const initialOptions = state.sessionConfigOptions.get(sessionId);
    const modelOption = initialOptions?.find((option) => option?.id === "model" || option?.category === "model");
    reasoning.option = advertisedAcpEffort(initialOptions);
    if (model?.modelName) {
      const models = collectAcpModelOptions(initialOptions);
      let selected = models.find(({ value }) => value === model.modelName) ??
        models.find(({ name }) => name === model.modelName);
      if (!selected && models.length) {
        const labels = [model.displayName, model.displayNameZh, model.name, model.modelName]
          .map((label) => String(label || "").trim().toLowerCase()).filter(Boolean);
        const matches = models.filter(({ name }) => labels.includes(String(name || "").trim().toLowerCase()));
        if (matches.length === 1) selected = matches[0];
      }
      if (models.length && !selected) {
        const preview = models.slice(0, 5)
          .map(({ value, name }) => name && name !== value ? `${value} (${name})` : value).join(", ");
        throw new Error(`[${this.id}] ACP did not advertise model ${model.modelName} (available: ${preview}${models.length > 5 ? ", …" : ""}). ` +
          `Refresh the CLI model list in 「模型供应商」 or switch account.`);
      }
      const value = selected?.value ?? model.modelName;
      reasoning.resolvedModel = value;
      if (modelOption?.currentValue !== value) {
        try { await requestOption(modelOption?.id || "model", value); } catch (error) {
          if (model.mounted || modelOption || isUnsupportedReasoning(error) || signal?.aborted) throw error;
        }
      }
      reasoning.option = advertisedAcpEffort(state.sessionConfigOptions.get(sessionId));
    }
    let appliedEffort = "default";
    if (reasoning.option && reasoningMode !== "omit") {
      const { id, values, minimum } = reasoning.option;
      const requested = resolveAcpEffortCandidates(effort, values)[0];
      const useMinimum = reasoningMode === "minimum" || model?.thinking === false ||
        NON_THINKING_MODEL.test(model?.modelName || "");
      const value = requested === undefined && !useMinimum
        ? null
        : useMinimum ? minimum : values.find((item) => item.trim().toLowerCase() === requested) ?? minimum;
      // Adapter boundary: only recognised tiers (or a ranked disable word for a genuinely
      // non-thinking model) may be sent/reported. An unrecognised upstream string — or no
      // applicable candidate at all — is reported honestly as unapplied, never echoed.
      const DISABLE_WORDS = new Set(["off", "none", "disabled", "minimal", "min", "minimum"]);
      if (value !== null && (recognizedEffortTier(value) || (useMinimum && DISABLE_WORDS.has(value.trim().toLowerCase())))) {
        await requestOption(id, value);
        appliedEffort = value;
      } else {
        appliedEffort = "unapplied";
      }
    }
    const attempts = [];
    // set_mode already applied `mode`: only resend it as a config option when the engine
    // advertises one, or try the config option as a fallback when set_mode did not take effect.
    if (mode && !softReadOnly && (!setModeApplied || declaresModeOption())) attempts.push(["mode", mode]);
    if (sandbox === "danger-full-access") attempts.push(["permissionMode", "bypassPermissions"]);
    for (const [configId, value] of attempts) {
      try {
        await requestOption(configId, value);
        if (configId === "mode" && protectedMode && !setModeApplied) {
          state.readOnlyModes.set(sessionId, value);
          setModeApplied = true;
        }
      } catch (err) {

        if (protectedMode && configId === "mode") {
          const cause = setModeError
            ? Object.assign(new Error(
                `set_mode failed: ${setModeError?.message || setModeError}; ` +
                `set_config_option(mode) fallback failed: ${err?.message || err}`
              ), { setModeError, configError: err })
            : err;
          throw readOnlyModeRejectedError(this.id, value, cause);
        }
        if (signal?.aborted || (reasoningMode !== "omit" && isUnsupportedReasoning(err))) throw err;
      }
    }
    if (protectedMode && !softReadOnly && !setModeApplied) {
      throw readOnlyModeRejectedError(this.id, mode, setModeError || new Error("no enforced read-only mode was applied"));
    }
    return appliedEffort;
  }
  async runTurn({ cwd, role, sandbox="workspace-write", model, effort = "medium", prompt, existingSessionId, requireResume = false, onActivity, onSessionReady, onAfterglow, idleTimeoutMs, absoluteTimeoutMs, signal, launchOverlay, extraArgs, disposable = false }, disposableOption = disposable) {
    const startedAt = Date.now();
    const spec = ROLE_SPECS[role] || ROLE_SPECS.oracle;
    const { resolved: normalizedCwd } = normalizeCwd(cwd);
    const state = await this.#ensureClient(normalizedCwd, signal, launchOverlay || { extraArgs });
    const release = retainAcp(state);
    if (!release) throw new Error("ACP process exited before starting the turn");
    try {
      const reasoning = {};
      const options = { normalizedCwd, startedAt, spec, role, sandbox, model, effort, prompt, reasoning,
        existingSessionId, requireResume, onActivity, onSessionReady, onAfterglow, idleTimeoutMs, absoluteTimeoutMs, signal };
      try {
        return await this.#runClientTurn(state, options);
      } catch (err) {
        if (err.code === "READ_ONLY_MODE_REJECTED") throw err;
        if (requireResume || err.isInterrupted || err.isPromptTimeout || err.guardHeld || !isUnsupportedReasoning(err)) throw err;
        // D11: exactly ONE same-model retry with the reasoning parameter stripped. Never
        // replay blindly once the failed turn already executed tools — its side effects
        // may have landed, so the caller must decide instead.
        if (err.acpToolsExecuted || reasoning.toolExecuted) throw err;
        signal?.throwIfAborted();
        try {
          return await this.#runClientTurn(state, { ...options, existingSessionId: "", reasoningMode: "omit" });
        } catch (retryError) {
          if (retryError.guardHeld || retryError.isInterrupted || retryError.isPromptTimeout || signal?.aborted) throw retryError;
        }
        throw err;
      }
    } finally {
      if (disposableOption && state.sessions.size <= 1) {
        setAcpSlotTier(state, SLOT_TIER_COLD);
      } else {
        setAcpSlotTier(state, SLOT_TIER_HOT);
        for (const other of this.clients.values()) {
          if (other === state || other.cwdKey === state.cwdKey || hasProcessLeases(other)) continue;
          // Only a still-hot idle sibling is demoted: an already warm/cold client keeps its
          // tier, its `idleSince` and its armed idle timer instead of being reset every turn.
          if (other.slotTier && other.slotTier !== SLOT_TIER_HOT) continue;
          setAcpSlotTier(other, SLOT_TIER_WARM);
        }
      }
      release();
    }
  }

  async #runClientTurn(state, { normalizedCwd, startedAt, spec, role, sandbox, model, effort, reasoningMode, prompt, reasoning,
    existingSessionId, requireResume, onActivity, onSessionReady, onAfterglow, idleTimeoutMs, absoluteTimeoutMs, signal }) {
    signal?.throwIfAborted();
    let sessionId = existingSessionId || "";
    let reused = false, resumedFromDisk = false;
    if (sessionId && state.sessions.has(sessionId)) reused = true;
    else if (sessionId) {
      try {
        const loaded = await state.request("session/load", { sessionId, cwd: normalizedCwd, mcpServers: [] }, 20_000);
        if (Array.isArray(loaded?.configOptions)) state.sessionConfigOptions.set(sessionId, loaded.configOptions);
        this.sessions.set(sessionId, state.poolKey);
        state.sessions.add(sessionId);
        reused = resumedFromDisk = true;
      } catch (err) {
        if (requireResume) throw err;
        sessionId = "";
      }
    }
    if (!sessionId) {
      const created = await state.request("session/new", { cwd: normalizedCwd, mcpServers: [] }, 30_000);
      sessionId = created?.sessionId;
      if (!sessionId) throw new Error(`[${this.id}] ACP session/new returned no sessionId`);
      if (Array.isArray(created?.configOptions)) state.sessionConfigOptions.set(sessionId, created.configOptions);
      this.sessions.set(sessionId, state.poolKey);
      state.sessions.add(sessionId);
    }
    if (this.busy.has(sessionId)) throw new Error(`[${this.id}] session ${sessionId} already has an active turn`);
    if (state.afterglow.get(sessionId)?.leased) throw new Error("ACP session is suspended awaiting background output");
    state.afterglow.get(sessionId)?.end("superseded");
    this.busy.add(sessionId);
    let finishCancel;
    const turn = { done: new Promise((resolve) => { finishCancel = resolve; }), cancelled: false };
    state.turns.set(sessionId, turn);
    state.sessionRoles.set(sessionId, sandbox);
    const stream = { text: "", rawUsage: null, contextWindow: null, contextUsed: null };
    const actions = [];
    let promptStarted = false;
    let idleTimer = null, absoluteTimer = null, failTimeout = null;
    const timeoutPromise = new Promise((_, reject) => { failTimeout = reject; });
    timeoutPromise.catch(() => {});
    const expire = (reason) => {
      void this.interruptTurn(sessionId);
      const err = new Error(`[${this.id}] ACP turn exceeded the ${reason} deadline`);
      err.isPromptTimeout = true;
      failTimeout(err);
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => expire("idle"), Math.max(100, Number(idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS));
      idleTimer.unref?.();
    };
    try {
      const appliedEffort = await this.#configureSession(state, sessionId, { sandbox, model, effort, reasoningMode, signal, reasoning });
      signal?.throwIfAborted();
      onSessionReady?.(sessionId);
      if (turn.cancelled) {
        return { sessionId, interrupted: true, usage: normalizeAcpUsage(null), text: "" };
      }
      absoluteTimer = setTimeout(() => expire("absolute"), Math.max(100, Number(absoluteTimeoutMs) || DEFAULT_ABSOLUTE_TIMEOUT_MS));
      absoluteTimer.unref?.();
      armIdle();

      const listener = createTurnStreamListener({
        engineId: this.id, startedAt, actions, stream, onActivity, armIdle, failTimeout,
      });
      // Native upstream quota tap: only an explicit quota payload becomes `quotaUsage`; the
      // listener's own token/context fields are never treated as an allowance.
      const quotaCollector = createAcpQuotaCollector({ engineId: this.id });
      state.listeners.set(sessionId, quotaCollector.wrap(listener));

      const codebuddyLinesBefore = this.id === "codebuddy" ? countCodebuddyUsageSteps(sessionId, normalizedCwd) : 0;
      const fullPrompt = reused ? prompt : `[Role Instructions]\n${spec.developerInstructions}\n\n[Task]\n${prompt}`;
      promptStarted = true;
      const promptRpc = state.request("session/prompt", { sessionId, prompt: [{ type: "text", text: fullPrompt }] }, 0);
      promptRpc.then(finishCancel, finishCancel);
      let result;
      try {
        result = await Promise.race([promptRpc, timeoutPromise]);
      } finally {
        listener.finish();
      }
      const codebuddyUsage = this.id === "codebuddy"
        ? await readCodebuddyTurnUsage(sessionId, normalizedCwd, codebuddyLinesBefore) : null;
      if (codebuddyUsage?.usage) stream.rawUsage = { ...(stream.rawUsage || {}), ...codebuddyUsage.usage };
      if (result?.usage || result?._meta?.usage) stream.rawUsage = { ...(stream.rawUsage || {}), ...(result.usage || result._meta.usage) };
      // Some agents return the quota in the prompt result instead of a notification.
      quotaCollector.collect({ method: "session/update", params: { sessionId, update: result?._meta || {} } });
      const usage = normalizeAcpUsage(stream.rawUsage, { contextWindow: stream.contextWindow, contextUsed: stream.contextUsed });
      if (codebuddyUsage?.usage) {
        if (codebuddyUsage.usage.credit > 0) usage.credit = codebuddyUsage.usage.credit;
        if (codebuddyUsage.usage.thinkingTokens > 0) usage.thinkingTokens = codebuddyUsage.usage.thinkingTokens;
      }
      const stopReason = String(result?.stopReason || result?.stop_reason || "").toLowerCase();
      const interrupted = turn.cancelled || /^(cancelled|canceled|interrupted)$/.test(stopReason);
      const upstreamCancelled = !turn.cancelled && /^(cancelled|canceled|interrupted)$/.test(stopReason);
      const exitPlanTriggered = upstreamCancelled && (actions.some((a) => String(a).includes("ExitPlanMode")) ||
        (state.oraclePermissionAudit || []).filter((e) => e.sessionId === sessionId)
          .some((e) => !e.allowed && String(e.tool || e.title || e.toolCall?.title || "").includes("ExitPlanMode")));
      const text = (stream.finalText || stream.text).trim();
      if (!interrupted && !text && !actions.length) {
        // #45 fix-1: the original [EMPTY_TURN] semantics are restored. An empty turn is NOT
        // force-classified as a rate limit; only an explicit upstream quota fact reaches the
        // rate_limit path through the existing classification.
        const refusal=emptyTurnError(this.id,stopReason,state.stderrRing.join("\n"));
        // Only a structured, empty ACP quota refusal, never a transcript, can
        // attest that a just-created session performed no work.
        if (!reused && /^(quota_exceeded|insufficient_balance|rate_limit_exceeded)$/.test(stopReason) &&
            !(state.oraclePermissionAudit || []).some(entry=>entry.sessionId===sessionId)) refusal.emptyQuotaRefusal=true;
        throw refusal;
      }
      // A CLI may answer a blocked turn with a plain-text quota notice instead of an error.
      // Delivering that notice as a result hides an exhausted account, so it is raised as a
      // quota failure and travels the normal cooldown + account fallback path. A turn that used
      // tools may legitimately quote the notice (translation/restatement), so it never matches.
      const quotaNotice = interrupted ? null : detectEngineQuotaNotice(this.id, text, { hasToolActions: actions.length > 0 });
      if (quotaNotice) throw quotaNotice;
      if (!interrupted && onAfterglow) bindAfterglow(state, sessionId, onAfterglow, result?.turnId);
      const quotaUsage = quotaCollector.usage();
      return {
        sessionId, turnId: "", reused, resumedFromDisk,
        resolvedModel: reasoning.resolvedModel || model?.modelName || "",
        appliedEffort,
        text, interrupted,
        ...(upstreamCancelled ? {
          upstreamCancelled: true,
          stopReason: exitPlanTriggered ? "upstream_cancelled_exit_plan" : (stopReason || "cancelled"),
          interruptReason: exitPlanTriggered
            ? `[${this.id}] Upstream CLI cancelled after ExitPlanMode was blocked in read-only mode`
            : `[${this.id}] Upstream CLI cancelled the turn (stopReason=${stopReason})`,
        } : { stopReason: stopReason || undefined }),
        truncated: ["max_tokens", "max-tokens", "length"].includes(stopReason),
        usage,
        ...(quotaUsage ? { quotaUsage } : {}),
        usageProvenance: {
          source: result?.usage ? "rpc" : codebuddyUsage?.usage ? "session-cache" : stream.rawUsage ? "notifications" : "none",
          scope: "turn",
          ...(usage.cacheReported ? {} : { skipReason: "cache-not-reported-by-upstream" }),
        },
        actions, elapsedMs: Date.now() - startedAt,
        ...(state.oraclePermissionAudit?.length && {
          permissionAudit: state.oraclePermissionAudit
            .filter((entry) => entry.sessionId === sessionId)
            .slice(-20),
        }),
      };
    } catch (err) {
      if (turn.cancelled && isUnsupportedReasoning(err)) {
        return { sessionId, interrupted: true, usage: normalizeAcpUsage(null), text: "" };
      }
      if (actions.length > 0) {
        reasoning.toolExecuted = true;
        try { err.acpToolsExecuted = true; } catch {}
      }
      throw markRateLimitError(err, state.stderrRing.join("\n"));
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(absoluteTimer);
      state.listeners.delete(sessionId);
      if (!promptStarted) finishCancel();
      const teardown = turn.stopping && await turn.stopping;
      state.turns.delete(sessionId);
      this.busy.delete(sessionId);
      finishCancel();
      if (teardown?.verified === false) {
        throw Object.assign(new Error("ACP process teardown could not be verified"), { guardHeld: true });
      }
    }
  }
  invalidateModelsCache() {
    this.modelsFetchedAt = 0;
  }
  async listModels(force = false, options) {
    return listAcpModels(this, force, options);
  }
  async interruptTurn(sessionId) {
    if (!sessionId) return false;
    const state = this.#clientForSession(sessionId);
    if (!state || !this.busy.has(sessionId)) return false;
    const turn = state.turns.get(sessionId);
    if (!turn) return false;
    turn.cancelled = true;
    turn.stopping ??= this.#cancelTurn(state, sessionId, turn);
    return turn.stopping;
  }

  async #cancelTurn(state, sessionId, turn) {
    try {
      state.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    } catch {}
    let timer;
    let forcing = false;
    try {
      return await new Promise((resolve) => {
        turn.done.then(() => { if (!forcing) resolve(true); });
        timer = setTimeout(() => {
          forcing = true;
          resolve(closeAcpClient(state, { force: true }));
        }, this.cancelMs);
        timer.unref();
      });
    } finally {
      clearTimeout(timer);
    }
  }

  releaseCwd(cwd) {
    const { key } = normalizeCwd(cwd);
    return releaseAcpClients([...this.clients.values()].filter((state) => state.cwdKey === key));
  }

  async healthCheck() {
    return runAcpHealthCheck(this);
  }

  async shutdown() {
    this.shuttingDown = true;
    const connecting = [...this.connecting.values()];
    const clients = [...this.clients];
    const stops = await Promise.all(clients.map(([, state]) => closeAcpClient(state)));
    await Promise.allSettled(connecting);
    this.connecting.clear();
    this.sessions.clear();
    this.busy.clear();
    stops.push(...await Promise.all([...this.clients.values()].map((state) => closeAcpClient(state))));
    const verified = stops.every((result) => result.verified);
    if (verified) {
      for (const [key, state] of clients) {
        if (this.clients.get(key) === state) this.clients.delete(key);
      }
    }
    this.shuttingDown = false;
    return {
      exited: stops.every((result) => result.exited),
      verified,
      unverifiedPids: [...new Set(stops.filter((result) => !result.verified && result.pid).map((result) => result.pid))],
    };
  }
}
