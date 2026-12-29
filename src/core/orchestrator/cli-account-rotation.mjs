import { readCopilotLocalAccount } from "../cli-profiles/probes/copilot.mjs";
import { doubaoLocalAccount } from "../cli-profiles/doubao-local-evidence.mjs";
import { hasQoderLocalAuth } from "../cli-profiles/probes/qoder.mjs";
import { accountCandidates, regionHome } from "../queue-accounts.mjs";
import { billParts, isProfileModel } from "../queue-key.mjs";
import { readActiveDoubaoProfile, validateDoubaoVaultSwitch } from "../cli-profiles/doubao-vault.mjs";
import {
  buildProfileLaunchOverlay,
  ensureProfileDirReady,
  resolveProfileDir,
  supportsMultiAccountIsolation,
} from "../cli-profiles.mjs";
import { beginAccountAttempt, classifyChannelFailure } from "../model-cooldown.mjs";
import { isLocalResourceOrHostFault } from "../error-classify.mjs";
import { cooldownKind, dispatchCooldown, isHardWallReason, rememberAccountRotation } from "../store/cooldowns.mjs";
import { accountScope, normalizeAccountScope } from "../../engines/codex/quota.mjs";

/** Granularity of a per-account cooldown entry. The storage key stays `modelId` for compatibility. */
export function accountScopeKey(engineId, profileId) {
  return `${String(engineId || "")}::${String(profileId || "default")}`;
}

/** Enabled account ids for an engine, in the user's configured order (default first). */
export function enabledProfileIds(store, engineId) {
  const list = store?.getCliAccountProfiles?.(engineId);
  if (!Array.isArray(list)) return [];
  const ids = [];
  for (const profile of list) {
    if (!profile || profile.enabled === false || profile.defaultAccountUnbound) continue;
    const id = String(profile.id || "").trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The "default" profile keeps the machine's native login directory; others get an isolated dir. */
export function profileDirFor(store, engineId, profileId) {
  profileId=billParts(profileId).profile;
  if (!profileId || profileId === "default") return "";
  try {
    return resolveProfileDir(store.dataDir, engineId, profileId);
  } catch {
    return "";
  }
}

/**
 * #41 — host-side identity for a legacy Codex home-path bucket (`profileId: null`).
 * The bucket's scope is the normalized account home directory; it resolves to a
 * profile ONLY when it equals exactly that profile's expected home scope
 * (default = native CODEX_HOME, backups = their isolated dirs). No guessing:
 * zero or ambiguous matches stay unidentified. Read-only, no external calls,
 * and the stored bucket key is never rewritten here.
 */
export function legacyCodexProfileId(store, accountScopeValue) {
  const raw = String(accountScopeValue || "");
  if (!raw || raw.includes("::")) return null;
  const scope = normalizeAccountScope(raw);
  if (!scope) return null;
  const profiles = store?.getCliAccountProfiles?.("codex");
  if (!Array.isArray(profiles)) return null;
  const matches = [];
  for (const profile of profiles) {
    const id = String(profile?.id || "").trim();
    if (!id) continue;
    let expected = "";
    if (id === "default" || profile?.isDefault) {
      expected = accountScope(savedProfileEnv?.has("CODEX_HOME") ? savedProfileEnv.get("CODEX_HOME") : process.env.CODEX_HOME);
    } else {
      const dir = profileDirFor(store, "codex", id);
      if (!dir) continue;
      expected = accountScope(dir);
    }
    if (normalizeAccountScope(expected) === scope) matches.push(id);
  }
  return matches.length === 1 ? matches[0] : null;
}

/** Append a safe, host-resolved `profileId` to legacy rows; unknown buckets keep `null`. */
export function resolveLegacyCooldownProfileIds(store, rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (!row || row.profileId || !row.accountScope) return row;
    const profileId = legacyCodexProfileId(store, row.accountScope);
    return profileId ? { ...row, profileId } : row;
  });
}

/**
 * #41/#38 — safe projection of the persistent same-model relay (sticky account).
 * Only currently-valid mappings survive: the profile must still exist (enabled)
 * for that engine and, when the model is resolvable, belong to that engine.
 */
export function projectAccountRotations(store) {
  const rotations = store?.cooldowns?.accountRotation;
  if (!rotations || typeof rotations !== "object") return {};
  const out = {};
  for (const [modelId, entry] of Object.entries(rotations)) {
    const profileId = typeof entry?.profileId === "string" ? entry.profileId.trim() : "";
    const engine = typeof entry?.engine === "string" ? entry.engine.trim() : "";
    if (!modelId || !profileId || !engine) continue;
    const profiles = store?.getCliAccountProfiles?.(engine);
    if (!Array.isArray(profiles) || !profiles.some((p) => String(p?.id || "") === profileId && p?.enabled !== false)) continue;
    try {
      const model = store?.getModelById?.(modelId);
      if (model && model.id === modelId && model.engine && model.engine !== engine) continue;
    } catch { /* unresolvable model: the valid profile mapping still projects */ }
    out[modelId] = { engine, profileId };
  }
  return out;
}

export function eligibleProfiles(store, engineId, supportsLaunchOverlay = true) {
  return enabledProfileIds(store, engineId).filter((id) => {
    if (engineId === "doubao") return doubaoLocalAccount({ dataDir: store.dataDir, profileId: id }).loggedIn;
    if ((engineId === "qoder" || engineId === "qoder-cn") &&
        !hasQoderLocalAuth(engineId, profileDirFor(store, engineId, id))) return false;
    if (id === "default") return true;
    const overlay = buildProfileLaunchOverlay(engineId, profileDirFor(store, engineId, id));
    return Object.keys(overlay.env).length > 0 || (supportsLaunchOverlay && overlay.extraArgs.length > 0);
  });
}

/** Native CLI admission is read-only. Do not quietly route a pinned row to another slot. */
export function modelHasRunnableAccount(store, model) {
  if (!isProfileModel(model)) return true;
  if (model.engine === "copilot") return readCopilotLocalAccount().loggedIn;
  if (!supportsMultiAccountIsolation(model.engine)) return true;
  return accountCandidates(store, model, eligibleProfiles(store, model.engine)).length > 0;
}

export function activeDoubaoProfile(store) {
  return readActiveDoubaoProfile(store?.dataDir);
}

function doubaoKnownProfileIds(store) {
  const raw = store?.getRawCliAccountProfiles?.("doubao");
  const list = Array.isArray(raw) ? raw : store?.getCliAccountProfiles?.("doubao");
  if (Array.isArray(list)) return list.map((profile) => String(profile?.id || "").trim()).filter(Boolean);
  const configured = store?.settings?.cliAccountProfiles?.doubao;
  if (Array.isArray(configured)) return configured.map((profile) => String(profile?.id || "").trim()).filter(Boolean);
  return null;
}

function doubaoAccountUnavailable() {
  return Object.assign(new Error("无法确认当前豆包账号，已阻止任务启动。请先检查账号切换或恢复上次登录状态。"), {
    code: "DOUBAO_ACCOUNT_UNAVAILABLE",
  });
}

function profileCooldown(store, modelId, engineId, profileId) {
  const cd = dispatchCooldown(store, modelId, { accountScope: accountScopeKey(engineId, profileId) });
  if (cd || engineId !== "codex") return cd;
  const nativeHome = savedProfileEnv?.has("CODEX_HOME") ? savedProfileEnv.get("CODEX_HOME") : process.env.CODEX_HOME;
  return dispatchCooldown(store, modelId, { accountScope: accountScope(profileDirFor(store, engineId, profileId) || nativeHome) });
}

export function modelAccountCooldowns(store, model) {
  const profiles = !isProfileModel(model) ? [] : accountCandidates(store,model,eligibleProfiles(store, model.engine));
  if (!profiles.length && model.selectedBillingId && (supportsMultiAccountIsolation(model.engine)||model.engine==="doubao")) return [];
  if (profiles.length) {
    return profiles.map((id) => ({ profileId: id, cooldown: profileCooldown(store, model.id, model.engine, id) }));
  }
  // A native single-account Codex still uses its real CODEX_HOME scope, so another account's
  // scoped cooldown never bleeds into it. Legacy unscoped entries remain visible via the store.
  const nativeScope = model.engine === "codex"
    ? accountScope(savedProfileEnv?.has("CODEX_HOME") ? savedProfileEnv.get("CODEX_HOME") : process.env.CODEX_HOME)
    : "";
  return [{ profileId: "default", cooldown: dispatchCooldown(store, model.id, { accountScope: nativeScope }) }];
}

export function modelCooldown(store, model) {
  const accounts = modelAccountCooldowns(store, model);
  return accounts.length && accounts.every(({ cooldown }) => cooldown) ? accounts[0].cooldown : null;
}

let savedProfileEnv;

async function applyEnv(keys, overlayEnv, task) {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  savedProfileEnv = saved;
  for (const key of keys) process.env[key] = overlayEnv[key];
  try {
    return await task();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedProfileEnv = undefined;
  }
}

let envChain = Promise.resolve();
const envReaders = new Set();

/**
 * The CLI engines read `process.env` at spawn time and expose no injection hook, so a profile
 * overlay has to be applied to `process.env` for the duration of the call. Engines can share
 * home variables, so readers can overlap but a writer needs exclusive access to the environment.
 */
export function withProfileEnv(resolveEnv, task, signal) {
  let run;
  const admitted = envChain.then(async () => {
    signal?.throwIfAborted();
    const env = resolveEnv();
    if (!env) {
      run = false;
      return;
    }
    const keys = Object.keys(env);
    if (keys.length) {
      await Promise.allSettled(envReaders);
      signal?.throwIfAborted();
      run = applyEnv(keys, env, task);
      await run;
      return;
    }
    run = Promise.resolve().then(task);
    envReaders.add(run);
    const release = () => envReaders.delete(run);
    run.then(release, release);
  });
  envChain = admitted.then(() => {}, () => {});
  return admitted.then(() => run);
}

const FORWARDED_METHODS = [
  "healthCheck",
  "listModels",
  "listAccountModels",
  "interruptTurn",
  "shutdown",
  "compactSession",
  "forkSession",
  "steerTurn",
  "deleteSession",
  "invalidateModelsCache",
  "readRateLimits",
  "testApiConnection",
  "fetchProviderModels",
  "ensureConnected",
];

const FORWARDED_PROPS = [
  "id",
  "descriptor",
  "proc",
  "clients",
  "activeProcs",
  "busy",
  "sessions",
  "pending",
  "activeTurns",
  "initialized",
  "serverVersion",
  "connectionGeneration",
  "connectionAccountScope",
  "spawnedWithKeepOffice",
  "proxyFingerprint",
  "latestModels",
  "modelsFetchedAt",
  "latestRateLimits",
  "rateLimitsFetchedAt",
];

const sessionProfiles = new WeakMap();

/**
 * Run the selected model on its enabled accounts. A resumed session belongs to one account.
 * The caller must supply a fresh-session handoff before another account can take over.
 */
export function createAccountRotationProxy(base, { engineId, store }) {
  const sharedLogin = engineId === "doubao";
  const isolatedEngine = supportsMultiAccountIsolation(engineId);
  const initial = eligibleProfiles(store, engineId, base.supportsLaunchOverlay === true);
  // Engines without isolated profiles keep the native single-account fast path.
  if (!sharedLogin && !isolatedEngine) return base;
  // A lone, enabled native #1 slot is the normal "no backups" state and needs no wrapper.
  if (!sharedLogin && engineId !== "minimax" && initial.length === 1 && initial[0] === "default" &&
      !store.settings?.cliAccountProfiles?.[engineId]?.some(p=>p.id!=="default")) return base;
  // NOTE: an isolated engine with ZERO eligible accounts intentionally gets a proxy so every turn
  // refuses loudly instead of silently running the native login after #1 was disabled/unbound.

  const state = { profileId: sharedLogin ? activeDoubaoProfile(store) : initial[0] || "default" };
  const sessions = sessionProfiles.get(base) || new Map();
  sessionProfiles.set(base, sessions);

  function rememberSession(sessionId, profileId) {
    if (!sessionId) return;
    sessions.delete(sessionId);
    sessions.set(sessionId, profileId);
    if (sessions.size > 128) sessions.delete(sessions.keys().next().value);
  }

  const scopeOf = (profileId) => accountScopeKey(engineId, profileId);

  const proxy = {
    baseEngine: base,
    currentProfileId: () => state.profileId,
    currentAccountScope: () => scopeOf(state.profileId),
    isCurrentQuotaSnapshot: (snapshot) => base.isCurrentQuotaSnapshot?.(snapshot),
    runTurn: (options) => rotate("runTurn", options),
    runReview: (options) => rotate("runReview", options),
  };

  for (const name of FORWARDED_PROPS) {
    Object.defineProperty(proxy, name, {
      configurable: true,
      enumerable: true,
      get: () => base[name],
      set: (value) => {
        base[name] = value;
      },
    });
  }
  for (const name of FORWARDED_METHODS) {
    if (typeof base[name] === "function") proxy[name] = (...args) => base[name](...args);
  }

  async function rotate(method, options) {
    if (options.model && !isProfileModel(options.model)) return base[method](options);
    const modelId = options.model?.id;
    if (!sharedLogin && isolatedEngine && enabledProfileIds(store, engineId).length === 0) {
      throw Object.assign(
        new Error(
          `[NO_ENABLED_ACCOUNTS] No enabled "${engineId}" account is available. ` +
          `The native #1 slot is unbound or disabled and no backup account is enabled, so A.stand ` +
          `refuses to run on the native login. Re-enable an account or sign in again in the ` +
          `"模型供应商" panel, then retry.`
        ),
        { code: "NO_ENABLED_ACCOUNTS", noEnabledAccounts: true, accountCooldownHandled: true }
      );
    }
    if (sharedLogin && !activeDoubaoProfile(store)) throw doubaoAccountUnavailable();
    const profiles = eligibleProfiles(store, engineId, base.supportsLaunchOverlay === true);
    if (!sharedLogin && isolatedEngine && profiles.length === 0) {
      throw Object.assign(
        new Error(
          `[NO_ISOLATED_ACCOUNT] The enabled "${engineId}" account cannot be isolated on this machine, ` +
          `so A.stand refuses to run on the native login. Re-check the account's CLI installation.`
        ),
        { code: "NO_ISOLATED_ACCOUNT", noEnabledAccounts: true, accountCooldownHandled: true }
      );
    }
    const eligible = () => accountCandidates(store, options.model || {engine:engineId}, eligibleProfiles(store, engineId,base.supportsLaunchOverlay===true)
      .filter(id=>!sharedLogin || id===activeDoubaoProfile(store)||options.switchAccount));
    const rotatable = eligible();
    if (!rotatable.length) throw Object.assign(new Error("No account is available. Sign in and retry."),
      { code: "NO_ENABLED_ACCOUNTS", noEnabledAccounts: true, accountCooldownHandled: true });
    const owner = options.existingSessionId
      ? options.existingProfileId || sessions.get(options.existingSessionId) || "default" : "";
    const sticky = !options.model?.queueRole && modelId && store.cooldowns?.accountRotation?.[modelId];
    const stickyProfile = sticky?.engine === engineId ? sticky.profileId : "";
    if (owner && !rotatable.includes(owner)) throw Object.assign(new Error("Resume owner unavailable or reserved by another queue row"),{code:"SESSION_ACCOUNT_MISMATCH"});
    const first = owner || options.model?.selectedBillingId || [options.preferredProfileId, stickyProfile].find((id) => rotatable.includes(id));
    const start = first ? rotatable.indexOf(first) : 0;
    const candidates = start < 0 ? [first] : [...rotatable.slice(start), ...rotatable.slice(0, start)];
    // #45: `requireResume` keeps a bound continuation fail-closed, but the explicit #38 same-model
    // handoff (registered only after the failure is classified as a confirmed hard wall) is still
    // allowed: it deliberately starts a fresh session on the same model and never reuses a session.
    const mayHandoff = !owner ||
      (Boolean(options.onAccountHandoff) && (!options.requireResume || options.allowExplicitHandoff === true));
    let previousProfile = "";
    let previousCooldown;
    let lastError;
    let expectedRotation = sticky || undefined;
    for (const profileId of candidates) {
      if (!eligible().includes(profileId)) { if (!previousCooldown) break; continue; }
      const dir = profileDirFor(store, engineId, profileId);
      let settle;
      let blocked;
      try {
        const overlay = buildProfileLaunchOverlay(engineId, dir);
        const {profile,region}=billParts(profileId);
        if (engineId==="minimax" && region) {
          const home=regionHome(store,profile);
          overlay.env={...overlay.env, MAVIS_REGION:region, MAVIS_DATA_DIR:home, MINIMAX_DATA_DIR:home};
          overlay.fingerprint=String(overlay.fingerprint || "")+"~"+region;
        }
        const run = async () => {
          blocked = modelId && profileCooldown(store, modelId, engineId, profileId);
          if (blocked) return;
          options.beforeAccountAttempt?.();
          if (dir) ensureProfileDirReady(engineId, dir);
          if (sharedLogin) {
            const activeProfile = activeDoubaoProfile(store);
            if (!activeProfile) throw doubaoAccountUnavailable();
            if (profileId !== activeProfile) {
              if (!options.switchAccount) throw doubaoAccountUnavailable();
              const safety = validateDoubaoVaultSwitch({
                dataDir: store.dataDir,
                currentProfileId: activeProfile,
                targetProfileId: profileId,
                knownProfileIds: doubaoKnownProfileIds(store),
              });
              if (!safety.ok) {
                throw Object.assign(new Error(safety.error), {
                  code: safety.code || "DOUBAO_VAULT_MISMATCH",
                  blocked: true,
                });
              }
              await options.switchAccount(profileId);
              options.beforeAccountAttempt?.();
              if (profileId !== activeDoubaoProfile(store)) throw doubaoAccountUnavailable();
              const switchedBase = base.baseEngine || base;
              switchedBase.invalidateModelsCache?.();
              switchedBase.latestModels = [];
              switchedBase.modelsFetchedAt = 0;
              delete switchedBase.__cliModelsCacheAccountKey;
              if (engineId === "junie") switchedBase.junieCatalog = [];
              blocked = modelId && profileCooldown(store, modelId, engineId, profileId);
              if (blocked) return;
            }
          }
          let attempt = options;
          if (previousCooldown) {
            const rotation = { fromProfileId: previousProfile, toProfileId: profileId,
              reason: previousCooldown.reason, kind: cooldownKind(previousCooldown.reason) };
            attempt = options.onAccountHandoff?.(previousProfile, profileId, lastError, rotation) || options;
            if (modelId && !options.model?.queueRole) {
              rememberAccountRotation(store, modelId, engineId, profileId, expectedRotation);
              if (store.cooldowns.accountRotation?.[modelId]?.profileId === profileId) {
                expectedRotation = store.cooldowns.accountRotation[modelId];
              }
            }
          }
          state.profileId = profileId;
          options.onProfileSelected?.(profileId);
          settle = modelId ? beginAccountAttempt(store, modelId, scopeOf(profileId)) : () => {};
          return base[method]({ ...attempt, ...(base.supportsLaunchOverlay && { launchOverlay: overlay }),
            onSessionReady: (sessionId) => {
              rememberSession(sessionId, profileId);
              attempt.onSessionReady?.(sessionId);
            },
          });
        };
        const result = base.supportsLaunchOverlay && !sharedLogin ? await run() : await withProfileEnv(() => overlay.env, run);
        if (settle) {
          settle(result?.interrupted || options.isAttemptCurrent?.() === false ? { isInterrupted: true } : undefined);
          rememberSession(result?.sessionId, profileId);
          return result;
        }
      } catch (error) {
        if (!settle) throw error;
        if (isLocalResourceOrHostFault(error)) {
          settle({ isInterrupted: true });
          throw error;
        }
        const kind = classifyChannelFailure(error);
        const current = options.isAttemptCurrent?.() !== false;
        const failureClass = settle(current ? error : { isInterrupted: true }, current ? kind : null);
        lastError = Object.assign(new Error(error?.message || String(error), { cause: error }), error, {
          failureClass, accountCooldownHandled: true,
        });
        // Report the exact account that failed so the quota layer refreshes that profile, not #1.
        if (current && options.onAccountFailure && (kind === "rate_limit" || kind === "quota")) {
          options.onAccountFailure(profileId, kind, error);
          lastError.accountQuotaNotified = true;
        }
        if (failureClass !== "hard_wall" || options.mayReplay?.(error)===false) throw lastError;
        blocked = profileCooldown(store, modelId, engineId, profileId);
        if (!isHardWallReason(blocked?.reason)) throw lastError;
      }
      if (!blocked) continue;
      const hardWall = isHardWallReason(blocked.reason);
      const failureClass = hardWall ? "hard_wall" : blocked.reason === "circuit_open" ? "circuit" : "transient";
      if (previousCooldown && !hardWall) continue;
      if (!settle && !previousCooldown) lastError = Object.assign(new Error(blocked.diagnostic || blocked.reason), {
        failureClass, accountCooldownHandled: true,
      });
      if (!hardWall || !mayHandoff) break;
      if (!previousCooldown || settle) {
        previousProfile = profileId;
        previousCooldown = blocked;
      }
    }
    throw Object.assign(lastError || new Error("All eligible CLI accounts are cooling down."), {
      accountCooldownHandled: true,
      ...(owner && previousCooldown && { sessionAccountRateLimited: true }),
    });
  }

  return proxy;
}
