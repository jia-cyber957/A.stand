import { pooledAcpClient, SLOT_TIER_COLD, SLOT_TIER_WARM } from "../acp-base/pool.mjs";
import { bindAcpTransport } from "../acp-base/transport.mjs";
import { decideOraclePermission } from "../acp-base/permissions.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { resolveDshBinary } from "../../core/paths.mjs";
import { closeAcpClient, armAcpIdle } from "../acp-base/lifecycle.mjs";
import { normalizeCwd } from "../universal-acp/env.mjs";
import { UpstreamProtocolError, utf8EnvChecked } from "../base.mjs";

const DSH_ORACLE_DESCRIPTOR = Object.freeze({
  id: "deepseek-harness",
  readOnlyMode: "read-only",
  capabilities: { readOnly: true, readOnlyTerminal: true },
});

/**
 * Return the pooled ACP client for a (model, permissionMode) profile, spawning and
 * handshaking a new `dsh --profile acp` child only when needed. Concurrent callers
 * for the same profile share one in-flight connect promise.
 */export async function getOrConnectAcpClient(engine, deps, model, permissionMode = "workspace-write", signal, cwd) {
  if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
  const profileKey = deps.profileKey(model, permissionMode);
  const { key: cwdKey, resolved: normalizedCwd } = normalizeCwd(cwd);
  const key = JSON.stringify([profileKey, cwdKey]);
  return pooledAcpClient(engine, key, async () => {
    const bin = resolveDshBinary(engine.dataDir);
    if (!bin) {
      throw new Error(
        "DeepSeek Harness (`dsh`) is not installed. Install via: npm install -g @deepseek-ai/dsh@latest"
      );
    }
    if (bin.nodeTooOld) {
      throw new Error(
        "DeepSeek Harness (`dsh`) requires Node.js >= 24.9.0. Upgrade Node.js or install the portable Node 24 runtime into plugin_data/agent-relay/runtime/node24."
      );
    }

    const extraEnv = {
      DSH_PERMISSION_MODE: permissionMode,
    };
    let patchPath = "";
    let effectiveDshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    if (model?.source === "dsh") {
      // Reuse user's read-only ~/.dsh/ config untouched
      if (model?.modelName) extraEnv.DSH_MODEL = model.modelName;
    } else {
      if (model?.apiKey) {
        extraEnv.AGENT_RELAY_API_KEY = model.apiKey;
        extraEnv.OPENAI_API_KEY = model.apiKey;
        if (model.providerId === "deepseek") extraEnv.DEEPSEEK_API_KEY = model.apiKey;
      }
      if (model?.baseUrl) {
        extraEnv.OPENAI_BASE_URL = model.baseUrl;
        if (model.providerId === "deepseek") extraEnv.DEEPSEEK_BASE_URL = model.baseUrl;
      }
      if (model?.modelName) {
        extraEnv.OPENAI_MODEL = model.modelName;
        extraEnv.DSH_MODEL = model.modelName;
      }
      if (engine.dataDir && model?.baseUrl && model?.modelName) {
        try {
          const safeId = String(model?.id || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
          const legacyDir = path.join(engine.dataDir, "dsh-profiles", safeId);
          // Keep existing legacy profile dir to preserve sessions; use compact 12-char id for new long UUID models
          // so Windows paths stay safely under 260-char MAX_PATH even with Chinese-encoded workspace dirs.
          const shortId = safeId.length > 16
            ? `p_${createHash("sha256").update(safeId).digest("hex").slice(0, 10)}`
            : safeId;
          const profileDir = fs.existsSync(legacyDir)
            ? legacyDir
            : path.join(engine.dataDir, "dsh-profiles", shortId);
          fs.mkdirSync(profileDir, { recursive: true });
          patchPath = path.join(profileDir, "agent-relay-overlay.yml");
          const overlayYaml = [
            "- id: llm-pi-ai",
            "  config:",
            "    providers:",
            "      agent-relay:",
            `        displayName: ${JSON.stringify(model?.name || model?.providerId || "A.stand")}`,
            "        apiKeyEnv: AGENT_RELAY_API_KEY",
            "        api: openai-completions",
            `        baseURL: ${JSON.stringify(model.baseUrl)}`,
            "        compat:",
            "          supportsDeveloperRole: false",
            "          supportsReasoningEffort: true",
            "          thinkingFormat: openai",
            "        models:",
            `          - id: ${JSON.stringify(model.modelName)}`,
            "            reasoningEfforts:",
            "              off: null",
            "              low: low",
            "              medium: medium",
            "              high: high",
            "- id: acp",
            "  config:",
            "    provider: agent-relay",
            `    model: ${JSON.stringify(model.modelName)}`,
            "",
          ].join("\n");
          fs.writeFileSync(patchPath, overlayYaml, "utf8");
          extraEnv.DSH_HOME = profileDir;
          effectiveDshHome = profileDir;
        } catch {}
      }
    }

    const launchArgs = [
      ...(bin.prefixArgs || []),
      "--profile",
      "acp",
      ...(patchPath ? ["--patch", patchPath] : []),
    ];

    const env = await utf8EnvChecked(extraEnv);
    signal?.throwIfAborted();
    if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
    const ticket = await engine.processBudget.acquire({
      lane: engine.probeOnly ? "probe" : "business",
      tier: engine.probeOnly ? SLOT_TIER_COLD : SLOT_TIER_WARM,
      deferrable: Boolean(engine.probeOnly && engine.deferrableProbe),
      // Pure API channels remain exempt per red-zone policy: the product decision is that an
      // API channel stays usable in the red zone (the local CLI child still consumes memory,
      // but no subscription/session context is at risk). `dsh` account models are excluded.
      allowInRedZone: Boolean(model?.mode === "api" && model?.source !== "dsh"),
    });
    let proc;
    try {
      signal?.throwIfAborted();
      if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
      proc = spawn(bin.command, launchArgs, {
        cwd: normalizedCwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: bin.useShell,
        env,
      });
    } catch (error) { ticket.release(); throw error; }

    const state = {
      budgetTicket: ticket,
      slotTier: engine.probeOnly ? SLOT_TIER_COLD : SLOT_TIER_WARM,
      profileKey, cwdKey, reapIdleMs: engine.reapIdleMs,
      key,
      proc,
      dshHome: effectiveDshHome,
      initialized: false,
      agentVersion: "",
      loadedSessions: new Set(),
      sessionRoles: new Map(),
      sessionEffortOptions: new Map(),
      readOnlyModes: new Map(),
      // dsh enforces the read-only permission mode through its own environment, so every
      // session of this (read-only) client pool runs inside the enforced sandbox.
      readOnlyEnforced: permissionMode === "read-only",
      listeners: new Map(), // sessionId -> fn(msg)
      earlyCancelSessions: new Set(),
    };

    state.onClosed = () => {
      for (const guard of engine.busySessions.values()) {
        if (guard.state === state) deps.releaseGuard(guard);
      }
      if (engine.clients.get(key) === state) engine.clients.delete(key);
    };
    ticket.bind(state, () => closeAcpClient(state, { force: true }));
    bindAcpTransport(state, {
      timeoutError: (method, timeoutMs) =>
        new UpstreamProtocolError("deepseek-harness", state.agentVersion, method, `timeout ${timeoutMs}ms`),
      responseError: (method, error) =>
        new UpstreamProtocolError("deepseek-harness", state.agentVersion, method, JSON.stringify(error)),
      exitError: (code, signal) => new Error(`dsh --profile acp exited (code=${code}, signal=${signal})`),
      stderrLines: 30,
      selectPermission(role, options, params) {
        const sessionId = params?.sessionId || "";
        // dsh enforces a read-only permission mode when requested; a terminal is only granted
        // to a session whose read-only mode was actually applied by the engine.
        const readOnlyModeApplied = Boolean(state.readOnlyEnforced) || Boolean(state.readOnlyModes?.get(sessionId));
        const decision = decideOraclePermission(
          readOnlyModeApplied ? DSH_ORACLE_DESCRIPTOR : { ...DSH_ORACLE_DESCRIPTOR, capabilities: { ...DSH_ORACLE_DESCRIPTOR.capabilities, readOnlyTerminal: false } },
          role, options, params,
        );
        try {
          const audit = state.oraclePermissionAudit ??= [];
          audit.push({
            sessionId,
            tool: String(params?.toolCall?.title || params?.title || "").slice(0, 120),
            allowed: decision.allowed,
            reason: decision.reason,
            ...(decision.command && { command: decision.command.slice(0, 500) }),
            at: Date.now(),
          });
          if (audit.length > 50) audit.shift();
        } catch {}
        return decision.option;
      },
      onExit(code) {
        if (!state.closing) ticket.release();
        // Release only this child's session guards.
        for (const guard of engine.busySessions.values()) {
          if (!state.closing && guard.state === state) deps.releaseGuard(guard);
        }
        for (const fn of state.listeners.values()) fn({ method: "__exit__", params: { code } });
        state.listeners.clear();
        if (!state.closing && engine.clients.get(key) === state) engine.clients.delete(key);
      },
      onMessage(msg) {
        const sid = msg.params?.sessionId;
        if (sid) state.listeners.get(sid)?.(msg);
      },
    });

    engine.clients.set(key, state);
    try {
      const initRes = await state.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "agent-relay", version: "1.0.0" },
      });
      signal?.throwIfAborted();
      if (engine.shuttingDown) throw new Error("ACP engine is shutting down");
      state.agentVersion = initRes?.agentInfo?.version || "";
      state.initialized = true;
      armAcpIdle(state);
      return state;
    } catch (error) {
      await closeAcpClient(state, { force: true });
      if (proc.pid == null && engine.clients.get(key) === state) engine.clients.delete(key);
      throw error;
    }
  }, { close: closeAcpClient });
}
