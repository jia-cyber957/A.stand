import { normalizeClientIconKey } from "../../core/icons.js";
import { maskToken, num } from "../../core/formatting.js";
import { isEn } from "../../core/translations.js";
import { state, ui } from "../../core/ui-state.js";

function activeClients() {
  return (state?.clients || []).map(normalizeClient);
}

function isDraftInvite(client) {
  return Boolean(
    client &&
      !client.connected &&
      !client.lastSeenAt &&
      client.callCount === 0 &&
      !client.customName &&
      client.enabled
  );
}

export function visibleClients() {
  return activeClients().filter((c) => !isDraftInvite(c));
}

export function normalizeClient(raw) {
  const c = raw || {};
  const detected = c.detectedClientName || c.detectedName || c.clientName || "";
  const customIconKey = c.customIconKey || "";
  // Explicit flags from the daemon always win; only fall back to a timestamp
  // heuristic when the payload says nothing at all about connection state.
  let connected;
  if (typeof c.connected === "boolean") connected = c.connected;
  else if (typeof c.isConnected === "boolean") connected = c.isConnected;
  else if (typeof c.status === "string") connected = c.status === "connected";
  else connected = Boolean(c.lastSeenAt || c.lastHandshakeAt || c.lastActiveAt);
  const transportRaw = String(c.transport || c.mode || c.connectionType || "").toLowerCase();
  const transport = transportRaw.includes("stdio") || transportRaw.includes("bridge") ? "stdio" : "http";
  return {
    id: String(c.id || c.clientId || ""),
    label: c.label || c.name || "",
    customName: c.customName || "",
    name: c.customName || c.label || c.name || detected || "Upstream",
    iconKey: normalizeClientIconKey(customIconKey || c.iconKey || c.icon || detected || c.label),
    customIconKey,
    // #32: the daemon only exposes a boolean; the bytes come from GET /api/clients/:id/icon.
    // A hand-picked icon key still wins over the upstream's self-registered one.
    hasClientIcon: c.hasClientIcon === true && !customIconKey,
    enabled: c.enabled !== false && c.disabled !== true,
    leadTier: c.leadTier === "normal" ? "normal" : "strong",
    connected,
    transport,
    lastSeenAt: c.lastSeenAt || c.lastHandshakeAt || c.lastActiveAt || null,
    callCount: num(c.totalCalls ?? c.callCount ?? c.calls ?? c.requestCount ?? 0) || 0,
    maskedToken: c.maskedToken || c.tokenMasked || c.tokenPreview || "",
    detectedClientName: detected,
    detectedVersion: c.detectedClientVersion || c.detectedVersion || c.clientVersion || c.version || "",
    createdAt: c.createdAt || "",
    raw: c,
  };
}

export function findClient(id) {
  return activeClients().find((c) => c.id === id) || null;
}

export function clientTokenPreview(client) {
  if (!client) return "—";
  const full = ui.tokenCache[client.id] || "";
  if (!ui.maskTokens && full) return full;
  if (client.maskedToken) return client.maskedToken;
  if (full) return maskToken(full);
  return "—";
}

/**
 * Prompt 文本选择 + 兜底拼装。
 *
 * 这两个纯函数必须住在本模块：`upstreams-view.js` 渲染设置弹窗需要它们，
 * `upstream-actions.js` 复制 Prompt 也要它们；若由视图层导出，视图与动作层之间
 * 就会形成静态 import 环（upstreams-view <-> upstream-actions）。
 */
export function setupPromptText(setup) {
  if (!setup) return "";
  if (isEn()) return setup.promptEn || setup.promptZh || "";
  return setup.promptZh || setup.promptEn || "";
}

export function fallbackPrompt(setup) {
  if (!setup) return "";
  if (!setup.httpUrl && !setup.token) return "";
  const header = isEn()
    ? "Configure A.stand as an MCP server for me. Add this HTTP MCP endpoint to your MCP config and reload:"
    : "请帮我接入 A.stand：把下面这个 HTTP MCP 服务加入你的 MCP 配置并重新加载：";
  return `${header}\n\nURL: ${setup.httpUrl || ""}\nHeader: X-Astand-UI-Token: ${setup.token || ""}\n\n${
    isEn()
      ? "After connecting, call agent_relay_session with action=\"status\" once to verify, then follow the rules returned by the server."
      : "连接成功后先调用 agent_relay_session 查看状态，然后按服务端返回的规则执行。"
  }`;
}
