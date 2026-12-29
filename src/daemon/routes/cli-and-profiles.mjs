import path from "node:path";
import { atomicWriteJson } from "../../core/store/fs-utils.mjs";
import { readDoubaoActiveProfileId } from "../../core/quotas/providers/doubao.mjs";
import { CLI_ENGINES_META } from "../../core/constants.mjs";
import {
  cancelCliInstall,
  getCliInstallStatus,
  startCliInstall,
} from "../../core/cli-install.mjs";
import {
  cancelCliLogin,
  getCliLoginStatus,
  reopenCliLoginBrowser,
  startCliLogin,
} from "../../core/cli-login.mjs";
import {
  cleanupOrphanProfileDirs,
  clearCliAccountCache,
  probeCliAccountInfo,
  readActiveDoubaoProfile,
  reconcileDoubaoVaultState,
  resolveProfileDir,
  supportsMultiAccountIsolation,
  swapDoubaoAccountVault,
} from "../../core/cli-profiles.mjs";
import {
  deleteAccountMeta,
  withAccountMeta,
  writeAccountMeta,
} from "../../core/cli-profiles/account-fields.mjs";
import { findExtensibleCliDef } from "../../core/cli-registry.mjs";
import { buildDoubaoVaultGuards, cliAccountHints } from "../../core/orchestrator/cli-engines.mjs";
import { readJsonBody, sendJson } from "../http-util.mjs";

const PROFILE_ACCOUNT_FIELDS = [
  "username",
  "email",
  "nickname",
  "userId",
  "accountId",
  "loginOwnerId",
  "authMode",
  "uid",
  "uin",
  "planType",
  "organization",
  "loginMethod",
  "accountFingerprint",
  "lastRefresh",
  "checkedAt",
];

/** Attach only the non-sensitive probe fields; raw CLI output / tokens never leave cli-profiles. */
function attachProfileAccount(profile, probe) {
  profile.loggedIn = Boolean(probe?.loggedIn);
  profile.localConfigOnly = Boolean(probe?.localConfigOnly);
  // The explicit "usable without any account" verdict (OpenCode free tier); never a login claim.
  profile.noAuthRequired = Boolean(probe?.noAuthRequired);
  profile.status = probe.status;
  for (const key of PROFILE_ACCOUNT_FIELDS) {
    if (typeof probe?.[key] === "string" && probe[key]) profile[key] = probe[key];
  }
  return profile;
}

/**
 * `/api/cli-profiles/:engineId/...` is the documented alias of the historical
 * `/api/cli-engines/:engineId/accounts/...` surface. Both normalize to one handler shape.
 */
function canonicalSegments(segments) {
  const [api, resource, engine, ...rest] = segments;
  if (resource !== "cli-profiles") return segments;
  if (rest[0] === "reorder") return [api, "cli-engines", engine, "reorder"];
  if (rest[0] === "login" || rest[0] === "install") return [api, "cli-engines", engine, rest[0], ...rest.slice(1)];
  if (rest[0] === "accounts") return [api, "cli-engines", engine, "accounts", ...rest.slice(1)];
  return [api, "cli-engines", engine, "accounts", ...rest];
}

/** Custom CLI engines, CLI install/upgrade, model whitelists, isolated accounts and login flows. */
export async function handleCliAndProfiles(ctx, req, res, url, segments) {
  const { store, orchestrator, broadcast, buildStatePayload } = ctx;
  segments = canonicalSegments(segments);
  const [, resource, id, action] = segments;
  if (resource !== "cli-engines") return false;

  if (req.method === "POST" && segments.length === 2) {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const result = store.upsertCustomCliEngine(body.value || {});
    if (!result.ok) { sendJson(res, 400, { ok: false, error: result.error }); return true; }
    broadcast("state_changed");
    sendJson(res, 200, {
      ok: true,
      engine: result.engine,
      settings: store.getPublicState(),
      state: await buildStatePayload(false, false),
    });
    return true;
  }
  if (req.method === "DELETE" && id && !action) {
    const deleted = store.deleteCustomCliEngine(id);
    if (!deleted) { sendJson(res, 404, { ok: false, error: "Custom CLI engine not found" }); return true; }
    broadcast("state_changed");
    sendJson(res, 200, {
      ok: true,
      settings: store.getPublicState(),
      state: await buildStatePayload(false, false),
    });
    return true;
  }

  if (id && action === "install") {
    const subAction = segments[4] ? decodeURIComponent(segments[4]) : "";
    if (req.method === "GET" && !subAction) {
      sendJson(res, 200, { ok: true, install: getCliInstallStatus(id) });
      return true;
    }
    if (req.method === "POST" && !subAction) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const mode = body.value?.mode ?? "install";
      if (mode !== "install" && mode !== "update") {
        sendJson(res, 400, { ok: false, error: 'mode must be "install" or "update"' });
        return true;
      }
      const result = await startCliInstall({
        engineId: id,
        customEngines: Array.isArray(store.settings?.customCliEngines) ? store.settings.customCliEngines : [],
        mode,
        onUpdate: () => broadcast("cli_install"),
      });
      if (result.ok) {
        // Timing ② — an in-app install is one of the few events allowed to refresh that account.
        void orchestrator.quotaScheduler?.onInstalledOrLoggedIn({ engine: id }, "default");
      }
      broadcast("state_changed");
      sendJson(res, result.ok ? 200 : 400, result);
      return true;
    }
    if (req.method === "POST" && subAction === "cancel") {
      const cancelled = await cancelCliInstall(id);
      broadcast("cli_install");
      sendJson(res, cancelled.ok ? 200 : 409, cancelled);
      return true;
    }
  }

  if (id && action === "models" && segments[4] === "refresh" && segments.length === 5 && req.method === "POST") {
    const result = await orchestrator.refreshCliModels(id);
    if (result.status === "unknown_engine") {
      sendJson(res, 404, { ok: false, error: "Unknown CLI engine" });
      return true;
    }
    // Return the updated light snapshot immediately, even if an ordinary state GET is in flight.
    sendJson(res, 200, { ...result, engineId: id, ...(result.ok && { state: await buildStatePayload(false, false) }) });
    return true;
  }

  if (id && action === "whitelist" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const result = store.setCliModelWhitelist(id, body.value?.modelIds);
    if (!result.ok) { sendJson(res, 400, result); return true; }
    broadcast("settings_changed");
    sendJson(res, 200, {
      ok: true,
      engineId: id,
      modelIds: result.modelIds,
      state: await buildStatePayload(false, false),
    });
    return true;
  }

  if (id && action === "reorder" && req.method === "PUT") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const ordered = body.value?.profileIds ?? body.value?.order ?? body.value?.ids;
    const result = store.reorderCliAccountProfiles(id, ordered);
    if (!result.ok) { sendJson(res, 400, result); return true; }
    broadcast("state_changed");
    sendJson(res, 200, { ok: true, engineId: id, profiles: result.profiles });
    return true;
  }

  if (id && action === "accounts") {
    const profileId = segments[4] ? decodeURIComponent(segments[4]) : "";
    const isolated = supportsMultiAccountIsolation(id);
    if (id === "doubao") {
      try {
        const known = (store.getRawCliAccountProfiles?.(id) || store.getCliAccountProfiles?.(id) || [])
          .map((profile) => profile?.id).filter(Boolean);
        reconcileDoubaoVaultState({ dataDir: store.dataDir, knownProfileIds: known });
      } catch {}
    }
    const defaultUnbound = store.isDefaultAccountUnbound?.(id) === true;
    const customEngines = Array.isArray(store.settings?.customCliEngines) ? store.settings.customCliEngines : [];
    const def = findExtensibleCliDef(id, customEngines) ||
      (CLI_ENGINES_META[id] ? { ...CLI_ENGINES_META[id], command: id } : null);
    const mergeMeta = (profile, persist = false) => withAccountMeta(store.dataDir, id, profile.id, profile, { persist });
    const listProfiles = () => {
      const profiles = store.getCliAccountProfiles(id);
      if (profiles.length) return profiles;
      return defaultUnbound ? [] : [{ id: "default", label: "默认账号", enabled: true, isDefault: true }];
    };

    if (req.method === "GET" && !profileId) {
      if (url.searchParams.get("force") === "1") clearCliAccountCache(id);
      // An unbound #1 slot must not be probed or returned: there is no A.stand-side account there.
      const account = def && !defaultUnbound ? withAccountMeta(store.dataDir, id, "default",
        await probeCliAccountInfo(id, def, "", cliAccountHints(orchestrator, id)), { persist: true }) : null;
      const profiles = listProfiles();
      if (def && isolated) {
        // Each isolated profile has its own credential store; probing only the default dir would
        // paint empty profiles as signed in. Probe them concurrently with the same read-only
        // whitelist of identity fields.
        await Promise.all(
          profiles
            .filter((profile) => profile.id && profile.id !== "default" && !profile.isDefault)
            .map(async (profile) => {
              try {
                const profileDir = resolveProfileDir(store.dataDir, id, profile.id);
                const probe = await probeCliAccountInfo(id, def, profileDir, cliAccountHints(orchestrator, id, profile.id));
                attachProfileAccount(profile, probe);
              } catch {
                profile.status = "error";
              }
            })
        );
      }
      const currentIds = new Set(listProfiles().map((profile) => profile.id));
      sendJson(res, 200, {
        ok: true,
        engineId: id,
        supportsMultiAccountIsolation: isolated,
        profiles: profiles.filter((profile) => currentIds.has(profile.id)).map((profile) => {
          if (profile.id === "default" && account) attachProfileAccount(profile, account);
          return mergeMeta(profile, Boolean(account));
        }),
        account,
      });
      return true;
    }
    if (req.method === "POST" && !profileId) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const { label, region, locale } = body.value || {};
      const autoLabel = region === "global"
        ? (locale === "en" ? "Global account" : "国际版账号")
        : (locale === "en" ? "Backup account" : "备用账号");
      const result = store.addCliAccountProfile(id, label ?? autoLabel);
      if (!result.ok) { sendJson(res, 400, result); return true; }
      broadcast("state_changed");
      sendJson(res, 200, {
        ok: true,
        engineId: id,
        profile: result.profile,
        profiles: store.getCliAccountProfiles(id),
      });
      return true;
    }
    if (req.method === "PATCH" && profileId) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const patch = body.value || {};
      const noteOnly = typeof patch.note === "string" && Object.keys(patch).every(key => key === "note");
      const visible = noteOnly && def ? listProfiles().find((profile) => profile.id === profileId) : null;
      const result = noteOnly
        ? (visible ? { ok: true, profile: visible } : { ok: false, error: "Account profile not found" })
        : store.updateCliAccountProfile(id, profileId, patch);
      if (!result.ok) { sendJson(res, 400, result); return true; }
      if (patch.enabled === false) ctx.quotas?.discardProfile?.(id, profileId);
      if (typeof patch.note === "string" && !writeAccountMeta(store.dataDir, id, profileId, { note: patch.note })) {
        sendJson(res, 500, { ok: false, error: "Could not save account note" });
        return true;
      }
      broadcast("state_changed");
      sendJson(res, 200, {
        ok: true,
        engineId: id,
        profile: mergeMeta(result.profile),
        profiles: listProfiles().map((profile) => mergeMeta(profile)),
      });
      return true;
    }
    if (req.method === "DELETE" && profileId) {
      // Deleting the currently active Doubao profile must move the live login to a remaining
      // tracked account first; otherwise the deleted account would keep running under a ghost id.
      if (id === "doubao" && profileId !== "default" && readActiveDoubaoProfile(store.dataDir) === profileId) {
        const raw = store.getRawCliAccountProfiles?.(id) || [];
        const remaining = raw.filter((profile) => profile && profile.id !== profileId &&
          profile.defaultAccountUnbound !== true && profile.enabled !== false);
        const target = remaining.find((profile) => profile.id === "default") || remaining[0] || null;
        if (target) {
          const swapped = await swapDoubaoAccountVault({
            dataDir: store.dataDir,
            targetProfileId: target.id,
            guards: buildDoubaoVaultGuards(orchestrator),
          });
          if (!swapped.ok) {
            sendJson(res, swapped.blocked ? 409 : 500, {
              ok: false,
              error: swapped.error,
              code: swapped.code || "DOUBAO_VAULT_SWITCH_FAILED",
            });
            return true;
          }
        }
      }
      const result = store.deleteCliAccountProfile(id, profileId);
      if (!result.ok) {
        sendJson(res, result.error === "Account profile not found" ? 404 : 400, result);
        return true;
      }
      ctx.quotas?.discardProfile?.(id, profileId);
      orchestrator.invalidateCliCaches?.(id);
      const cleanupOrphans = () => {
        try {
          const rawAfter = store.getRawCliAccountProfiles?.(id) || store.getCliAccountProfiles?.(id) || [];
          const validIds = rawAfter.map((profile) => profile?.id).filter(Boolean);
          const preserve = id === "doubao" ? [readActiveDoubaoProfile(store.dataDir)].filter(Boolean) : [];
          cleanupOrphanProfileDirs(store.dataDir, id, validIds, { preserve });
        } catch {}
      };
      if (result.unbound) {
        // A.stand-side unbind only: keep ~/.codex / ~/.minimax native login dirs and the account
        // fingerprint (the latter is how a later re-login is recognised as the same #1 account).
        cleanupOrphans();
        broadcast("state_changed");
        sendJson(res, 200, {
          ok: true,
          unbound: true,
          engineId: id,
          profiles: store.getCliAccountProfiles(id),
        });
        return true;
      }
      deleteAccountMeta(store.dataDir, id, profileId);
      cleanupOrphans();
      broadcast("state_changed");
      sendJson(res, 200, {
        ok: true,
        engineId: id,
        profiles: store.getCliAccountProfiles(id),
      });
      return true;
    }
  }

  if (id && action === "login") {
    const subAction = segments[4] ? decodeURIComponent(segments[4]) : "";
    if (req.method === "GET" && !subAction) {
      sendJson(res, 200, { ok: true, login: getCliLoginStatus(id) });
      return true;
    }
    if (req.method === "POST" && !subAction) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const region = body.value?.region === "global" ? "global" : "cn";
      const requestedProfile = String(body.value?.profileId || "").trim();
      const isolated = supportsMultiAccountIsolation(id);
      let profileId = isolated ? requestedProfile || "default" : "";
      let profileDir = "";
      if (profileId) {
        // Include the hidden unbound #1 row: clicking "login" on an unbound engine is exactly the
        // action that is allowed to rebind the main slot.
        const profile = store.getRawCliAccountProfiles?.(id).find((item) => item.id === profileId) ||
          store.getCliAccountProfiles(id).find((item) => item.id === profileId);
        if (!profile) { sendJson(res, 400, { ok: false, error: "Account profile not found" }); return true; }
        const unboundMain = profile.id === "default" && profile.defaultAccountUnbound === true;
        if (!profile.enabled && !unboundMain) {
          sendJson(res, 400, { ok: false, error: "Account profile is disabled" });
          return true;
        }
        if (profileId !== "default") {
          try {
            profileDir = resolveProfileDir(store.dataDir, id, profileId);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err?.message || String(err) });
            return true;
          }
        }
      } else if (requestedProfile && requestedProfile !== "default") {
        sendJson(res, 400, { ok: false, error: `Engine "${id}" does not support isolated accounts` });
        return true;
      }
      const loginProfileId = profileId || "default";
      const loginCustomEngines = Array.isArray(store.settings?.customCliEngines) ? store.settings.customCliEngines : [];
      const loginDef = findExtensibleCliDef(id, loginCustomEngines) ||
        (CLI_ENGINES_META[id] ? { ...CLI_ENGINES_META[id], command: id } : null);
      const reconcileLogin = async () => {
        let fingerprint = "";
        try {
          if (loginDef) {
            const probe = await probeCliAccountInfo(id, loginDef, profileDir, cliAccountHints(orchestrator, id, loginProfileId));
            fingerprint = probe?.accountFingerprint || "";
            if (fingerprint) writeAccountMeta(store.dataDir, id, loginProfileId, { accountFingerprint: fingerprint });
          }
        } catch {}
        const reconciled = store.reconcileCliAccountLogin?.(id, loginProfileId, fingerprint) || { ok: false };
        if (id === "doubao" && reconciled.duplicateOf && reconciled.removedProfileId &&
            await readDoubaoActiveProfileId(store.dataDir) === reconciled.removedProfileId) {
          // The fresh login already lives in the shared directory. Rebind it instead
          // of swapping an older snapshot back over the newly verified session.
          atomicWriteJson(path.join(store.dataDir, "cli-profiles", "doubao", "active.json"),
            { activeProfileId: reconciled.duplicateOf, updatedAt: new Date().toISOString() });
        }
        if (id === "doubao") {
          try {
            const known = (store.getRawCliAccountProfiles?.(id) || store.getCliAccountProfiles?.(id) || [])
              .map((profile) => profile?.id).filter(Boolean);
            reconcileDoubaoVaultState({ dataDir: store.dataDir, knownProfileIds: known });
          } catch {}
        }
        if (reconciled.rebound || reconciled.removedProfileId) {
          orchestrator.invalidateCliCaches?.(id);
          broadcast("state_changed");
        }
        // Refresh exactly the profile that just logged in (never the default slot blindly).
        void orchestrator.quotaScheduler?.onInstalledOrLoggedIn({ engine: id }, reconciled.duplicateOf || loginProfileId);
        return reconciled;
      };
      let loginFinalized = false;
      const finalizeLogin = () => {
        if (loginFinalized) return;
        loginFinalized = true;
        void reconcileLogin().catch(() => orchestrator.invalidateCliCaches?.(id));
      };
      const previousDoubaoActive = id === "doubao" ? readActiveDoubaoProfile(store.dataDir) : "";
      const result = await startCliLogin({
        engineId: id,
        customEngines: Array.isArray(store.settings?.customCliEngines) ? store.settings.customCliEngines : [],
        region,
        autoOpen: body.value?.autoOpen !== false,
        profileId,
        profileDir,
        dataDir: store.dataDir,
        doubaoGuards: id === "doubao" ? buildDoubaoVaultGuards(orchestrator) : null,
        onSucceeded: finalizeLogin,
        onUpdate: (snapshot) => {
          broadcast("state_changed");
          if (snapshot?.status === "succeeded") {
            const lastLoginAt = new Date(snapshot.finishedAt || Date.now()).toISOString();
            writeAccountMeta(store.dataDir, id, loginProfileId, { lastLoginAt });
            orchestrator.invalidateCliCaches?.(id);
            // Timing ②: in-app login refreshes exactly this engine once. The reconcile step also
            // clears defaultAccountUnbound when the same #1 fingerprint signs back in.
            finalizeLogin();
            orchestrator
              .getDashboardState(false, false)
              .then(() => broadcast("state_changed"))
              .catch(() => {});
          }
        },
      });
      if (result.login?.status === "succeeded") {
        orchestrator.invalidateCliCaches?.(id);
        finalizeLogin();
      }
      if (id === "doubao" && result.ok) {
        const currentActive = readActiveDoubaoProfile(store.dataDir);
        if (currentActive && currentActive !== previousDoubaoActive) {
          // Account switch already swapped the vault: refresh the per-account model catalog.
          orchestrator.invalidateCliCaches?.(id);
          broadcast("state_changed");
        }
      }
      broadcast("state_changed");
      sendJson(res, result.ok ? 200 : 400, {
        ...result,
        state: await buildStatePayload(result.login?.status === "succeeded", false),
      });
      return true;
    }
    if (req.method === "POST" && subAction === "reopen") {
      const opened = reopenCliLoginBrowser(id);
      sendJson(res, opened.ok ? 200 : 400, opened);
      return true;
    }
    if (req.method === "POST" && subAction === "cancel") {
      const cancelled = cancelCliLogin(id);
      broadcast("state_changed");
      sendJson(res, 200, { ...cancelled, state: await buildStatePayload(false, false) });
      return true;
    }
  }

  return false;
}
