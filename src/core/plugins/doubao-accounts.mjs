
import { resolveDoubaoAccount, resolveDoubaoLoginRoot } from "../quotas/providers/doubao.mjs";
import { pluginQuotaProjection, retainPluginQuota } from "../quotas/plugin-bridge.mjs";
import { quotaDisplayText, quotaScope, quotaSnapshot } from "../quotas/schema.mjs";
import { DOUBAO_QUOTA_PLUGIN_ID } from "./doubao-web-auth.mjs";

const ID = DOUBAO_QUOTA_PLUGIN_ID;
const SLOT = "session_cookie";
const PROFILE_ID = /^[a-z0-9_-]{1,64}$/i;
const COOKIE_BOUND = 8192;
const validCookie = (value) => typeof value === "string" && value.length <= COOKIE_BOUND &&
  !/[\x00-\x1f\x7f]/.test(value) && /(?:^|;\s*)(?:sessionid|sid_tt)=[^;]+/.test(value);
const sessionKeys = (cookie) => String(cookie).split(/;\s*/).filter(part =>
  /^(?:sessionid(?:_ss)?|sid_tt)=/.test(part)).map(part => part.slice(part.indexOf("=") + 1));

export const doubaoSlotIdentity = (id, uid, epoch = "") =>
  quotaScope(JSON.stringify(["doubao-cli", id, uid, epoch]));

const credentialSlot = (id) => "bound_" + id;
const scopeFor = (profile, cookie) =>
  quotaScope(JSON.stringify(["doubao-web", profile.identity, quotaScope(cookie)]));

/** Host-owned account/credential bridge. Secrets never leave the vault/host transport. */
export class DoubaoAccounts {
  constructor(dataDir, { store, env, credentials }) {
    Object.assign(this, { dataDir, store, env, credentials });
  }

  async profiles() {
    if (!this.store) return [];
    const raw = this.store.settings?.cliAccountProfiles?.doubao;
    const profiles = Array.isArray(raw) ? raw : [{ id: "default", enabled: true }];
    const rows = await Promise.all(profiles.slice(0, 20).map(async (profile, index) => {
      if (!PROFILE_ID.test(profile?.id || "") || profile.enabled === false || profile.defaultAccountUnbound === true) return null;
      const id = profile.id;
      const rootOptions = { dataDir: this.dataDir, profileId: id, env: this.env, home: this.env?.USERPROFILE || this.env?.HOME };
      const root = await resolveDoubaoLoginRoot(rootOptions);
      const local = await resolveDoubaoAccount({ root });
      if (!local?.uid || !(local.hasSession || local.cookie) || root !== await resolveDoubaoLoginRoot(rootOptions)) return null;
      const label = quotaDisplayText(profile.label, 40);
      const name = index === 0 ? "主" : "备" + index;
      const custom = label && label !== "默认账号" && label !== id && !/^\d+$/.test(label) ? " · " + label : "";
      const identity = doubaoSlotIdentity(id, local.uid, profile.bindingEpoch);
      return { id, uid: local.uid, identity, option: "slot-" + identity,
        accountLabel: name + custom, label: "浏览器授权 · " + name + custom };
    }));
    // A second slot with the same UID must be reconciled before it can receive another balance.
    return rows.filter(row => row && rows.filter(other => other?.uid === row.uid).length === 1);
  }

  async records(profiles = null) {
    profiles ??= await this.profiles();
    const keys = await this.credentials.configured();
    const values = await Promise.all(profiles.map(async (profile) => {
      const slot = credentialSlot(profile.id);
      if (!keys.has(ID + "/" + slot)) return null;
      try {
        const stored = JSON.parse(await this.credentials.get(ID, slot) || "null");
        if (stored?.version !== 1 || stored.identity !== profile.identity || !validCookie(stored.cookie)) return null;
        return { ...profile, slot, cookie: stored.cookie, scope: scopeFor(profile, stored.cookie) };
      } catch { return null; }
    }));
    return values.filter(Boolean);
  }

  async bind(profile, { cookie, uid, signal }) {
    if (signal?.aborted || !validCookie(cookie)) return "account_binding_changed";
    const profiles = await this.profiles();
    const current = profiles.find(item => item.identity === profile.identity);
    if (!current || signal?.aborted) return "account_binding_changed";
    if (uid && uid !== current.uid) return "account_binding_mismatch";
    const keys = new Set(sessionKeys(cookie));
    const duplicate = (await this.records(profiles)).some(record =>
      record.id !== current.id && sessionKeys(record.cookie).some(key => keys.has(key)));
    if (duplicate) return "account_binding_mismatch";
    const same = (await this.profiles()).some(item => item.identity === profile.identity);
    if (!same || signal?.aborted) return "account_binding_changed";
    await this.credentials.set(ID, credentialSlot(current.id), JSON.stringify({
      version: 1, identity: current.identity, cookie,
    }));
    return "";
  }

  async publicState(result, management = false) {
    const profiles = await this.profiles();
    const records = await this.records(profiles);
    const valid = new Map(records.map(record => [record.scope, record]));
    const snapshots = (result?.snapshots || []).filter(snapshot =>
      valid.get(snapshot.accountScope)?.id === snapshot.profileId);
    return {
      snapshots,
      configured: records.length > 0,
      ...(management && { accountLabels: records.map(record => record.accountLabel) }),
      authorizationOptions: profiles.map(({ option, label, accountLabel }) => ({ id: option, label: management ? accountLabel : label })),
      bindings: records.map(({ id, identity, scope }) =>
        ({ pluginId: ID, profileId: id, doubaoIdentity: identity, pluginAccountScope: scope })),
    };
  }

  async run(run, bundle, options, previous = []) {
    const records = await this.records();
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(26_000)]);
    const snapshots = [];
    const next = async (record) => {
      const readOnly = {
        configured: async () => new Set([ID + "/" + SLOT]),
        get: async (id, slot) => id === ID && slot === SLOT ? record.cookie : null,
        set() { throw new Error("Plugin credentials are read-only"); },
        delete() { throw new Error("Plugin credentials are read-only"); },
      };
      const request = signal.aborted ? { status: "timeout" } :
        await run(bundle, { ...options, signal, credentials: readOnly, onCredentialChange: undefined })
          .catch(() => ({ status: "error" }));
      const row = request.status === "ok" ? pluginQuotaProjection(bundle.manifest, request)[0] : null;
      if (!row && request.value?.status === "unauthenticated") {
        request.status = "unauthenticated";
      }
      if (row?.status === "unauthenticated" || request.status === "unauthenticated") {
        // Remove only the credential that was actually rejected, never another slot or revision.
        if ((await this.records()).some(current => current.scope === record.scope)) {
          await this.credentials.delete(ID, record.slot);
        }
        return;
      }
      const identity = { source: "plugin", provider: ID, profileId: record.id, region: "cn", accountScope: record.scope };
      snapshots.push({ ...quotaSnapshot(identity, row ?? { status: request.status === "ok" ? "unknown" : request.status }),
        engineId: "doubao", accountLabel: null });
    };
    let index = 0;
    const lane = async () => { while (index < records.length) await next(records[index++]); };
    await Promise.all(Array.from({ length: Math.min(2, records.length) }, lane));
    const valid = new Set((await this.records()).map(record => record.scope));
    const projected = retainPluginQuota(previous, snapshots.filter(row => valid.has(row.accountScope)), "ok");
    return { status: "ok", projected, value: { status: projected.length ? "unknown" : "unauthenticated" } };
  }
}
