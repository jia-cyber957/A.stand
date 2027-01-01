import { state, ui } from "../../../core/ui-state.js";
import { applyPayload } from "../../../core/ui-runtime.js";
import { isEn, t } from "../../../core/translations.js";
import { visibleClients } from "../../../pages/upstreams/client-data.js";
import { api, closeModal, notifyStore, openModal, refreshState, setToast } from "../../store";

export const L = (zh: string, enText: string) => (isEn() ? enText : zh);

export interface SetupInfo {
  clientId?: string;
  token?: string;
  clientName?: string;
  httpUrl?: string;
  promptZh?: string;
  promptEn?: string;
  disconnectPromptZh?: string;
  disconnectPromptEn?: string;
  httpConfigJson?: string;
  stdioBridgeConfigJson?: string;
  stdioCommand?: string;
  [key: string]: any;
}

export function getClients(): any[] {
  return visibleClients() as any[];
}

export function findClient(id: string): any | null {
  return getClients().find((c) => c.id === id) || null;
}

export function findRawClient(id: string): any | null {
  return (state?.clients || []).find((c: any) => String(c.id || c.clientId || "") === id) || null;
}

export function maskTokenText(token: string): string {
  if (!token) return "—";
  return token.length <= 8 ? "••••••••" : `${token.slice(0, 4)}••••${token.slice(-4)}`;
}

export function normalizeSetupInfo(raw: any, token = ""): SetupInfo {
  const s = raw || {};
  return {
    httpUrl: s.httpUrl || "",
    token: s.token || token || "",
    promptZh: s.promptZh || "",
    promptEn: s.promptEn || "",
    disconnectPromptZh: s.disconnectPromptZh || "",
    disconnectPromptEn: s.disconnectPromptEn || "",
    httpConfigJson: s.httpConfigJson || "",
    stdioBridgeConfigJson: s.stdioBridgeConfigJson || "",
    stdioCommand: s.stdioCommand || "",
  };
}

export function setupPromptText(setup: SetupInfo | null | undefined): string {
  if (!setup) return "";
  return isEn() ? setup.promptEn || setup.promptZh || "" : setup.promptZh || setup.promptEn || "";
}

export function fallbackPrompt(setup: SetupInfo | null | undefined): string {
  if (!setup || (!setup.httpUrl && !setup.token)) return "";
  const header = isEn()
    ? "Configure A.stand as an MCP server for me. Add this HTTP MCP endpoint to your MCP config and reload:"
    : "请帮我接入 A.stand：把下面这个 HTTP MCP 服务加入你的 MCP 配置并重新加载：";
  return `${header}\n\nURL: ${setup.httpUrl || ""}\nHeader: X-Astand-UI-Token: ${setup.token || ""}\n\n${
    isEn()
      ? "After connecting, call agent_relay_session with action=\"status\" once to verify, then follow the rules returned by the server."
      : "连接成功后先调用 agent_relay_session 查看状态，然后按服务端返回的规则执行。"
  }`;
}

export async function copyTextSafe(text: string, okMessage = t("copied")): Promise<void> {
  if (!text) return;
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { ok = false; }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch { ok = false; }
  }
  setToast(ok ? okMessage : t("saveFailed"), ok ? "ok" : "error");
}

async function applyOrRefresh(res: any) {
  applyPayload(res);
  if (!res?.state && !res?.settings) await refreshState({ silent: true });
  notifyStore();
}

export async function loadClientSetup(clientId: string, open = true): Promise<SetupInfo> {
  const res = await api(`/api/clients/${encodeURIComponent(clientId)}/setup`);
  const setup = normalizeSetupInfo(res?.setup, res?.token);
  if (res?.token) ui.tokenCache[clientId] = res.token;
  ui.setup = { clientId, token: res?.token || setup.token || "", ...setup, clientName: findClient(clientId)?.name || "" };
  if (open) {
    ui.setupTab = "prompt";
    openModal({ type: "setup", clientId });
  } else notifyStore();
  return ui.setup;
}

export async function createClientAndOpenSetup(): Promise<void> {
  if (ui.creatingClient) return;
  ui.creatingClient = true;
  ui.registerError = "";
  notifyStore();
  try {
    const res = await api("/api/clients", { method: "POST", body: { reusePending: true } });
    const clientId = res?.client?.id || "";
    if (res?.token && clientId) ui.tokenCache[clientId] = res.token;
    await applyOrRefresh(res);
    ui.setup = { clientId, token: res?.token || "", ...normalizeSetupInfo(res?.setup, res?.token), clientName: res?.client?.customName || res?.client?.name || "" };
    ui.setupTab = "prompt";
    openModal({ type: "setup" });
  } catch (err: any) {
    ui.registerError = err?.message || t("saveFailed");
    setToast(ui.registerError, "error");
  } finally {
    ui.creatingClient = false;
    notifyStore();
  }
}

export async function copyClientPrompt(clientId: string): Promise<void> {
  try {
    const setup = await loadClientSetup(clientId, false);
    await copyTextSafe(setupPromptText(setup) || fallbackPrompt(setup), t("copied"));
  } catch (err: any) { setToast(err?.message || String(err), "error"); }
}

export function openClientDrawer(clientId: string): void {
  const client = findClient(clientId);
  if (!client) { setToast(t("clientNotFound"), "error"); return; }
  openModal({ type: "client", clientId, nameDraft: client.customName || "", iconDraft: client.customIconKey || client.iconKey });
}

export async function setClientLeadTier(clientId: string, leadTier: "strong" | "normal"): Promise<void> {
  const raw = findRawClient(clientId);
  const current = raw?.leadTier === "normal" ? "normal" : "strong";
  if (!raw || current === leadTier) return;
  raw.leadTier = leadTier;
  notifyStore();
  try {
    const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, { method: "PATCH", body: { leadTier } });
    await applyOrRefresh(res);
    setToast(L(`${clientLabel(clientId)} 已设为${leadTier === "normal" ? "普通主脑" : "强主脑"}`, `${clientLabel(clientId)} set to ${leadTier === "normal" ? "Normal lead" : "Strong lead"}`));
  } catch (err: any) {
    raw.leadTier = current;
    notifyStore();
    setToast(err?.message || t("saveFailed"), "error");
  }
}

function clientLabel(id: string): string { return findClient(id)?.name || id; }

export async function toggleClientEnabled(clientId: string, enabled: boolean): Promise<void> {
  const raw = findRawClient(clientId);
  const prev = raw ? raw.enabled !== false : !enabled;
  if (raw) raw.enabled = enabled;
  notifyStore();
  try {
    const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, { method: "PATCH", body: { enabled } });
    await applyOrRefresh(res);
  } catch (err: any) {
    if (raw) raw.enabled = prev;
    notifyStore();
    setToast(err?.message || t("saveFailed"), "error");
  }
}

/* ---------------- Local upstream hosts ---------------- */

export const hostIdOf = (host: any): string => String(host?.id || host?.hostId || host?.key || "");
const listFromPayload = (payload: any): any[] | null => [payload, payload?.hosts, payload?.items].find(Array.isArray) || null;
const isConflict = (err: any) => err?.status === 409 || Boolean(err?.data?.fallbackRecommended);

function patchCachedHost(host: any) {
  const id = hostIdOf(host);
  if (!id) return;
  const list = Array.isArray(ui.upstreamHosts) ? [...ui.upstreamHosts] : [];
  const index = list.findIndex((h) => hostIdOf(h) === id);
  if (index >= 0) list[index] = host; else list.push(host);
  ui.upstreamHosts = list;
}

export async function refreshUpstreamHosts(): Promise<void> {
  if (ui.upstreamHostsLoading) return;
  ui.upstreamHostsLoading = true;
  ui.upstreamHostsError = "";
  notifyStore();
  try {
    const res = await api("/api/upstream-hosts");
    const list = listFromPayload(res);
    if (!list) throw new Error(L("宿主列表返回格式异常", "Unexpected host list payload"));
    ui.upstreamHosts = list;
  } catch (err: any) {
    ui.upstreamHostsError = err?.message || L("读取本机宿主失败", "Failed to read local hosts");
  } finally {
    ui.upstreamHostsLoading = false;
    notifyStore();
  }
}

export function ensureUpstreamHosts(): void {
  if (ui.upstreamHosts !== null || ui.upstreamHostsLoading || ui.upstreamHostsError || ui._reactHostsRequested) return;
  ui._reactHostsRequested = true;
  void refreshUpstreamHosts();
}

async function mutateHost(hostId: string, kind: "configure" | "remove"): Promise<void> {
  if (!hostId || ui.upstreamHostBusy) return;
  ui.upstreamHostBusy = hostId;
  ui.upstreamHostNotice = null;
  notifyStore();
  try {
    const body = kind === "configure" ? { transport: "http" } : { revokeClient: true };
    const res = await api(`/api/upstream-hosts/${encodeURIComponent(hostId)}/${kind}`, { method: "POST", body });
    if (res?.host) patchCachedHost(res.host);
    else await refreshUpstreamHosts();
    applyPayload(res);
    setToast(kind === "configure"
      ? L("已配置宿主，请刷新 MCP 或重启宿主生效", "Host configured. Refresh MCP or restart it.")
      : L("已安全剥离宿主的 A.stand 配置", "Removed the A.stand config from host"));
  } catch (err: any) {
    if (isConflict(err)) {
      if (err?.data?.host) patchCachedHost(err.data.host);
      ui.upstreamHostNotice = { hostId, kind: "conflict", message: err?.message || L("检测到配置冲突，未覆盖任何内容", "Conflict detected, nothing overwritten") };
      setToast(err?.message || L("检测到配置冲突，已拒绝覆盖", "Configuration conflict detected"), "error");
    } else setToast(err?.message || String(err), "error");
  } finally {
    ui.upstreamHostBusy = "";
    notifyStore();
  }
}

export async function patchClient(clientId: string, body: Record<string, unknown>): Promise<any> {
  const res = await api(`/api/clients/${encodeURIComponent(clientId)}`, { method: "PATCH", body });
  await applyOrRefresh(res);
  return res;
}

export const configureHost = (hostId: string) => mutateHost(hostId, "configure");

export function confirmRemoveHost(hostId: string): void {
  openModal({
    type: "confirm",
    title: L("安全剥离 A.stand 配置", "Safely remove the A.stand config"),
    message: L("只会移除 a-stand 写入的 MCP 条目、规则块与专属 Skills，同时吊销该宿主在 A.stand 的接入凭据。", "Only the a-stand MCP entry, rules and Skills are removed, and the host credential is revoked."),
    confirmLabel: L("安全剥离", "Remove"),
    danger: true,
    run: () => mutateHost(hostId, "remove"),
  });
}

export async function openHostPromptFallback(host: any): Promise<void> {
  try {
    const clientId = String(host?.clientId || "");
    if (clientId) {
      try { await loadClientSetup(clientId, false); }
      catch (err: any) {
        if (err?.status !== 404) throw err;
        await createClientAndOpenSetup();
        ui.setupTab = "prompt";
        notifyStore();
        return;
      }
      ui.setupTab = "prompt";
      openModal({ type: "setup", clientId });
    } else await createClientAndOpenSetup();
    ui.setupTab = "prompt";
    notifyStore();
  } catch (err: any) { setToast(err?.message || String(err), "error"); }
}

export { closeModal };
