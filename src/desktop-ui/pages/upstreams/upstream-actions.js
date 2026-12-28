import { fallbackPrompt, findClient, normalizeClient, setupPromptText } from "./client-data.js";
import { cssEscape } from "../../core/dom-state.js";
import { isEn, t } from "../../core/translations.js";
import { api, applyPayload, askConfirm, closeModal, copyText, hasUiToken, openModal, refreshState, scheduleRender, showError, showToast } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";

/** Local bilingual helper: upstream copy stays out of the shared translations table. */
const L = (zh, en) => (isEn() ? en : zh);

/** Non-DOM hosts (offline unit tests) have no requestAnimationFrame — never let a repaint throw. */
function safeRender() {
  try {
    scheduleRender();
  } catch {
    /* ignore */
  }
}

async function loadClientSetup(clientId, { open = true } = {}) {
  const res = await api(`/api/clients/${encodeURIComponent(clientId)}/setup`);
  const setup = normalizeSetup(res?.setup, res?.token);
  if (res?.token) ui.tokenCache[clientId] = res.token;
  const client = res?.client ? normalizeClient(res.client) : findClient(clientId);
  if (open) {
    ui.setup = { clientId, token: res?.token || "", ...setup, clientName: client?.name || "" };
    ui.setupTab = "prompt";
    openModal({ type: "setup" });
  }
  return { setup, token: res?.token || "", client };
}

async function createClientAndOpenSetup() {
  if (ui.creatingClient) return;
  ui.creatingClient = true;
  ui.registerError = "";
  scheduleRender();
  try {
    const res = await api("/api/clients", { method: "POST", body: { reusePending: true } });
    if (res?.token) ui.tokenCache[res.client?.id || ""] = res.token;
    applyPayload(res);
    if (!res?.state) await refreshState({ silent: true });
    const client = res?.client ? normalizeClient(res.client) : null;
    ui.setup = {
      clientId: client?.id || res?.client?.id || "",
      token: res?.token || "",
      ...normalizeSetup(res?.setup, res?.token),
      clientName: client?.name || "",
    };
    ui.setupTab = "prompt";
    openModal({ type: "setup" });
  } catch (err) {
    ui.registerError = err?.message || t("saveFailed");
    showError("", err);
  } finally {
    ui.creatingClient = false;
    scheduleRender();
  }
}

function normalizeSetup(raw, token) {
  const setup = raw || {};
  return {
    httpUrl: setup.httpUrl || "",
    token: setup.token || token || "",
    promptZh: setup.promptZh || "",
    promptEn: setup.promptEn || "",
    disconnectPromptZh: setup.disconnectPromptZh || "",
    disconnectPromptEn: setup.disconnectPromptEn || "",
    httpConfigJson: setup.httpConfigJson || "",
    stdioBridgeConfigJson: setup.stdioBridgeConfigJson || "",
    stdioCommand: setup.stdioCommand || "",
  };
}

async function toggleClientEnabled(clientId, enabled) {
  try {
    const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, {
      method: "PATCH",
      body: { enabled },
    });
    applyPayload(res);
    if (!res?.state) await refreshState({ silent: true });
  } catch (err) {
    showError("", err);
  }
}

async function copyClientPrompt(clientId) {
  try {
    const { setup } = await loadClientSetup(clientId, { open: false });
    const text = isEn() ? setup.promptEn || setup.promptZh : setup.promptZh || setup.promptEn;
    await copyText(text || fallbackPrompt(setup), t("copied"));
  } catch (err) {
    showError("", err);
  }
}

export const clientActions = new Set(["toggle-mask", "toggle-disabled", "open-register", "setup-tab", "copy-prompt", "copy-http", "copy-stdio", "copy-token", "open-client", "save-client-name", "pick-client-icon", "toggle-client", "set-lead-tier", "copy-client-prompt", "copy-disconnect-prompt", "view-prompt", "reset-token", "delete-client", "refresh-hosts", "configure-host", "remove-host", "host-fallback-prompt"]);

/* ==========================================================================
   本机 AI 宿主一键适配（GET /api/upstream-hosts，按需懒加载）
   ========================================================================== */

const hostIdOf = (host) => String(host?.id || host?.hostId || host?.key || "");
const hostListFrom = (payload) => [payload, payload?.hosts, payload?.items].find(Array.isArray) || null;
const isHostConflict = (err) => err?.status === 409 || Boolean(err?.data?.fallbackRecommended);

/** Replace (or append) one host in the cached list; the server owns every field. */
function patchUpstreamHost(host) {
  const id = hostIdOf(host);
  if (!id) return;
  const list = Array.isArray(ui.upstreamHosts) ? ui.upstreamHosts.slice() : [];
  const index = list.findIndex((h) => hostIdOf(h) === id);
  if (index >= 0) list[index] = host;
  else list.push(host);
  ui.upstreamHosts = list;
}

function hostLabel(hostId, host) {
  const cached = Array.isArray(ui.upstreamHosts) ? ui.upstreamHosts.find((h) => hostIdOf(h) === hostId) : null;
  const raw = host || cached;
  return String(raw?.label || raw?.name || raw?.title || hostId || "");
}

/** Non-browser / offline unit-test hosts have neither fetch nor a UI token — stay silent. */
function hostsFetchAvailable() {
  if (typeof globalThis.fetch !== "function") return false;
  try { return hasUiToken(); } catch { return false; }
}

/** A failed probe must not be retried on every re-render; only an explicit refresh retries. */
let hostsFailed = false;

async function loadUpstreamHosts() {
  if (ui.upstreamHostsLoading) return;
  ui.upstreamHostsLoading = true;
  ui.upstreamHostsError = "";
  safeRender();
  try {
    const res = await api("/api/upstream-hosts");
    const list = hostListFrom(res);
    if (!list) throw new Error(L("宿主列表返回格式异常", "Unexpected host list payload"));
    ui.upstreamHosts = list;
    hostsFailed = false;
  } catch (err) {
    hostsFailed = true;
    ui.upstreamHostsError = err?.message || L("读取本机宿主失败", "Failed to read local hosts");
  } finally {
    ui.upstreamHostsLoading = false;
    safeRender();
  }
}

/** Lazy first paint: only fetch while the cache is empty and nothing is in flight. */
export function ensureUpstreamHosts() {
  if (ui.upstreamHosts !== null || ui.upstreamHostsLoading || hostsFailed) return;
  if (!hostsFetchAvailable()) return;
  void loadUpstreamHosts();
}

/** Explicit user refresh: always re-reads the daemon. */
export function refreshUpstreamHosts() {
  hostsFailed = false;
  if (!hostsFetchAvailable()) return;
  void loadUpstreamHosts();
}

/** One shared configure/remove write: the daemon owns conflict detection and rollback. */
async function mutateUpstreamHost(hostId, kind, body, okText, conflictText) {
  if (!hostId || ui.upstreamHostBusy) return;
  ui.upstreamHostBusy = hostId;
  ui.upstreamHostNotice = null;
  safeRender();
  try {
    const res = await api(`/api/upstream-hosts/${encodeURIComponent(hostId)}/${kind}`, { method: "POST", body });
    patchUpstreamHost(res?.host);
    applyPayload(res);
    showToast(okText(hostLabel(hostId, res?.host)));
  } catch (err) {
    if (!isHostConflict(err)) {
      showError("", err);
      return;
    }
    patchUpstreamHost(err?.data?.host);
    ui.upstreamHostNotice = { hostId, kind: "conflict", message: err?.message || L("检测到配置冲突", "Configuration conflict detected") };
    showToast(conflictText, "error");
  } finally {
    ui.upstreamHostBusy = "";
    safeRender();
  }
}

const configureUpstreamHost = (hostId, transport) => mutateUpstreamHost(
  hostId,
  "configure",
  { transport: transport || "http" },
  (label) => L(`已配置 ${label}，请刷新 MCP 或重启宿主生效`, `Configured ${label}. Refresh MCP or restart the host to apply.`),
  L("检测到配置冲突，已拒绝覆盖；请改用「Prompt 兜底」手动接入。", "Conflict detected, nothing was overwritten. Use the Prompt fallback instead.")
);

const removeUpstreamHost = (hostId) => mutateUpstreamHost(
  hostId,
  "remove",
  // The slot's credential dies with the footprint: a revoked token can never be replayed.
  { revokeClient: true },
  (label) => L(`已安全剥离 ${label} 的 A.stand 配置`, `Removed the A.stand config from ${label}`),
  L("检测到冲突，未删除任何内容；请用「Prompt 兜底」里的剥离 Prompt 手动清理。", "Conflict detected, nothing was removed. Use the disconnect prompt from the Prompt fallback.")
);

function confirmRemoveUpstreamHost(hostId) {
  if (!hostId) return;
  askConfirm({
    title: L("安全剥离 A.stand 配置", "Safely remove the A.stand config"),
    message: L(
      "只会移除 a-stand 写入的 MCP 条目、规则块与专属 Skills，其他配置一律保留；同时会吊销该宿主在 A.stand 的接入凭据（令牌立即失效）。",
      "Only the a-stand MCP entry, rules block and bundled Skills are removed; every other config is kept. The host's A.stand credential is revoked as well (its token stops working immediately)."
    ),
    confirmLabel: L("安全剥离", "Remove"),
    danger: true,
    run: () => removeUpstreamHost(hostId),
  });
}

/** Conflict fallback: reopen the 3-tab setup modal on the Prompt tab. */
async function openHostPromptFallback(clientId) {
  try {
    if (clientId) {
      try {
        await loadClientSetup(clientId, { open: true });
      } catch (err) {
        // A deleted slot (404) must degrade to a fresh slot instead of an error toast.
        if (err?.status !== 404) throw err;
        await createClientAndOpenSetup();
      }
    } else {
      await createClientAndOpenSetup();
    }
    ui.setupTab = "prompt";
    safeRender();
  } catch (err) {
    showError("", err);
  }
}

async function setClientLeadTier(clientId, leadTier) {
  if (leadTier !== "strong" && leadTier !== "normal") return;
  const client = findClient(clientId);
  if (!client || client.leadTier === leadTier) return;
  const previous = client.leadTier;
  const raw = (state?.clients || []).find((c) => String(c.id || c.clientId || "") === clientId);
  if (raw) raw.leadTier = leadTier;
  scheduleRender();
  try {
    const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, {
      method: "PATCH",
      body: { leadTier },
    });
    applyPayload(res);
    if (!res?.state) await refreshState({ silent: true });
    const label = leadTier === "normal" ? "普通主脑" : "强主脑";
    showToast(isEn() ? `${client.name} set to ${leadTier === "normal" ? "Normal lead" : "Strong lead"}` : `${client.name} 已设为${label}`);
  } catch (err) {
    if (raw) raw.leadTier = previous;
    scheduleRender();
    showToast(err?.message || t("saveFailed"), "error");
  }
}

export async function handleClientAction(action, target) {
  switch (action) {
    case "toggle-mask":
      ui.maskTokens = !ui.maskTokens;
      scheduleRender();
      return;
    case "toggle-disabled":
      ui.showDisabled = !ui.showDisabled;
      scheduleRender();
      return;
    case "open-register":
      await createClientAndOpenSetup();
      return;
    case "setup-tab":
      ui.setupTab = target.dataset.tab || "prompt";
      scheduleRender();
      return;
    case "copy-prompt": {
      const setup = ui.setup || {};
      void copyText(setupPromptText(setup) || fallbackPrompt(setup), t("copied"));
      return;
    }
    case "copy-http":
      void copyText(ui.setup?.httpConfigJson || "", t("copied"));
      return;
    case "copy-stdio":
      void copyText(ui.setup?.stdioBridgeConfigJson || ui.setup?.stdioCommand || "", t("copied"));
      return;
    case "copy-token": {
      const clientId = target.dataset.client || ui.setup?.clientId || "";
      const token = ui.tokenCache[clientId] || ui.setup?.token || "";
      void copyText(token, t("copied"));
      return;
    }
    case "open-client": {
      const clientId = target.dataset.client;
      if (!clientId) return;
      const client = findClient(clientId);
      if (!client) {
        showToast(t("clientNotFound"), "error");
        return;
      }
      openModal({ type: "client", clientId, nameDraft: client.customName || "", iconDraft: client.customIconKey || client.iconKey });
      if (!ui.tokenCache[clientId]) {
        api(`/api/clients/${encodeURIComponent(clientId)}/setup`)
          .then((res) => {
            if (res?.token) {
              ui.tokenCache[clientId] = res.token;
              scheduleRender();
            }
          })
          .catch(() => {});
      }
      return;
    }
    case "save-client-name": {
      const clientId = target.dataset.client;
      const input = document.querySelector(`[data-client-name="${cssEscape(clientId)}"]`);
      const customName = input ? input.value.trim() : "";
      try {
        const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, {
          method: "PATCH",
          body: { customName },
        });
        applyPayload(res);
        if (ui.modal?.type === "client") ui.modal.nameDraft = customName;
        if (!res?.state) await refreshState({ silent: true });
        showToast(t("saved"));
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "pick-client-icon": {
      const clientId = target.dataset.client;
      const iconKey = target.dataset.icon || "generic";
      try {
        const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, {
          method: "PATCH",
          body: { customIconKey: iconKey },
        });
        applyPayload(res);
        if (ui.modal?.type === "client") ui.modal.iconDraft = iconKey;
        if (!res?.state) await refreshState({ silent: true });
        scheduleRender();
      } catch (err) {
        showError("", err);
      }
      return;
    }
    case "toggle-client": {
      const clientId = target.dataset.client;
      const client = findClient(clientId);
      if (!client) return;
      void toggleClientEnabled(clientId, !client.enabled);
      return;
    }
    case "set-lead-tier": {
      // Inner capsule button wins the closest('[data-action]') lookup, so this never
      // reaches open-client — the drawer does not open/close from the outer card.
      void setClientLeadTier(target.dataset.client, target.dataset.tier);
      return;
    }
    case "copy-client-prompt":
      void copyClientPrompt(target.dataset.client);
      return;
    case "copy-disconnect-prompt": {
      const clientId = target.dataset.client;
      loadClientSetup(clientId, { open: false })
        .then(({ setup }) => {
          const text = isEn()
            ? setup.disconnectPromptEn || setup.disconnectPromptZh
            : setup.disconnectPromptZh || setup.disconnectPromptEn;
          return copyText(text, t("disconnectCopied"));
        })
        .catch((err) => showError("", err));
      return;
    }
    case "view-prompt": {
      const clientId = target.dataset.client;
      loadClientSetup(clientId, { open: true }).catch((err) => showError("", err));
      return;
    }
    case "reset-token": {
      const clientId = target.dataset.client;
      askConfirm({
        title: t("confirmResetToken"),
        message: t("confirmResetTokenMsg"),
        confirmLabel: t("resetToken"),
        danger: true,
        run: async () => {
          try {
            const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, {
              method: "PATCH",
              body: { regenerateToken: true },
            });
            applyPayload(res);
            if (res?.token) ui.tokenCache[clientId] = res.token;
            if (!res?.state) await refreshState({ silent: true });
            if (res?.setup) {
              ui.setup = {
                clientId,
                token: res.token || "",
                ...normalizeSetup(res.setup, res.token),
                clientName: findClient(clientId)?.name || "",
              };
              ui.setupTab = "prompt";
              openModal({ type: "setup" });
            } else {
              closeModal();
              showToast(t("saved"));
            }
          } catch (err) {
            showError("", err);
          }
        },
      });
      return;
    }
    case "delete-client": {
      const clientId = target.dataset.client;
      askConfirm({
        title: t("confirmDeleteClient"),
        message: t("confirmDeleteClientMsg"),
        confirmLabel: t("delete"),
        danger: true,
        run: async () => {
          try {
            const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, { method: "DELETE" });
            applyPayload(res);
            if (!res?.state) await refreshState({ silent: true });
            closeModal();
            showToast(t("saved"));
          } catch (err) {
            showError("", err);
          }
        },
      });
      return;
    }
    case "refresh-hosts":
      refreshUpstreamHosts();
      return;
    case "configure-host":
      await configureUpstreamHost(target.dataset.host || "", target.dataset.transport || "http");
      return;
    case "remove-host":
      confirmRemoveUpstreamHost(target.dataset.host || "");
      return;
    case "host-fallback-prompt":
      await openHostPromptFallback(target.dataset.client || ui.setup?.clientId || "");
      return;
  }
}
