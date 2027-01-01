import { useSyncExternalStore } from "react";
import { isEn } from "../../../core/translations.js";
import { state as legacyState } from "../../../core/ui-state.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../../core/ui-runtime.js";
import * as runtimeMod from "../../../core/ui-runtime.js";
import { hasRegionChoice } from "../../../core/cli-meta.js";
import { parseArgsText } from "../../../modals/cli-catalog/custom-tab.js";
import { notifyStore } from "../../store";

const copyText: (text: string, okMsg?: string) => Promise<void> = (runtimeMod as any).copyText;

export const L = (zh: string, en: string): string => (isEn() ? en : zh);
export { parseArgsText };

export interface CliTaskSnapshot {
  version: number;
  installBusyId: string;
  loginBusyId: string;
  regionPicker: { engineId: string; profileId: string } | null;
  dismissedLogins: Record<string, number>;
  dismissedInstalls: Record<string, number>;
}

const task: CliTaskSnapshot = {
  version: 0,
  installBusyId: "",
  loginBusyId: "",
  regionPicker: null,
  dismissedLogins: {},
  dismissedInstalls: {},
};

const listeners = new Set<() => void>();
let snapshot = { ...task };

function emit(): void {
  task.version += 1;
  snapshot = { ...task, dismissedLogins: { ...task.dismissedLogins }, dismissedInstalls: { ...task.dismissedInstalls } };
  for (const fn of [...listeners]) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useCliTasks(): CliTaskSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

export function cancelRegionPicker(): void {
  task.regionPicker = null;
  emit();
}

export async function startInstall(eid: string, mode: "install" | "update" = "install"): Promise<void> {
  if (!eid) return;
  delete task.dismissedInstalls[eid];
  task.installBusyId = eid;
  emit();
  try {
    const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/install`, { method: "POST", body: { mode } });
    task.installBusyId = "";
    applyPayload(res);
    await refreshState({ forceDetect: true, silent: true });
    if (res?.ok) showToast(L("CLI 安装任务已启动，进度将实时更新", "CLI install started — live progress below"));
  } catch (err) {
    task.installBusyId = "";
    await refreshState({ silent: true });
    showError("", err);
  }
  notifyStore();
  emit();
}

export async function cancelInstall(eid: string): Promise<void> {
  if (!eid) return;
  task.installBusyId = "";
  try {
    await api(`/api/cli-engines/${encodeURIComponent(eid)}/install/cancel`, { method: "POST", body: {} });
    await refreshState({ silent: true });
  } catch (err) {
    showError("", err);
  }
  notifyStore();
  emit();
}

export function dismissInstall(eid: string): void {
  const s = legacyState?.cliInstalls?.[eid];
  if (eid && s?.finishedAt) task.dismissedInstalls[eid] = s.finishedAt;
  emit();
}

export function requestLogin(eid: string, profileId = "", rawRegion = ""): void {
  if (!eid) return;
  if (hasRegionChoice(legacyState, eid) && !rawRegion) {
    task.regionPicker = { engineId: eid, profileId };
    delete task.dismissedLogins[eid];
    emit();
    return;
  }
  const region = rawRegion === "global" ? "global" : "cn";
  void startLogin(eid, { region, profileId });
}

export async function startLogin(eid: string, opts: { region?: string; profileId?: string } = {}): Promise<void> {
  if (!eid) return;
  const region = opts.region === "global" ? "global" : "cn";
  const profileId = opts.profileId || "";
  if (task.regionPicker?.engineId === eid) task.regionPicker = null;
  delete task.dismissedLogins[eid];
  task.loginBusyId = eid;
  emit();
  try {
    const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/login`, {
      method: "POST",
      body: { region, profileId: profileId || undefined, autoOpen: true },
    });
    task.loginBusyId = "";
    applyPayload(res);
    if (!res?.state) await refreshState({ silent: true });
    if (res?.login?.mode === "browser" && res?.login?.authUrl) {
      showToast(L("请在浏览器中完成授权", "Finish sign-in in your browser"));
    } else if (res?.login?.mode === "qr" && res?.login?.qrDataUrl) {
      showToast(L("二维码已生成，请使用豆包 App 扫码确认", "QR code ready — scan with Doubao app"));
    }
  } catch (err) {
    task.loginBusyId = "";
    await refreshState({ silent: true });
    showError("", err);
  }
  notifyStore();
  emit();
}

export async function cancelLogin(eid: string): Promise<void> {
  if (!eid) return;
  task.loginBusyId = "";
  try {
    const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/login/cancel`, { method: "POST", body: {} });
    applyPayload(res);
    if (!res?.state) await refreshState({ silent: true });
  } catch (err) {
    showError("", err);
  }
  notifyStore();
  emit();
}

export async function reopenLogin(eid: string): Promise<void> {
  if (!eid) return;
  try {
    await api(`/api/cli-engines/${encodeURIComponent(eid)}/login/reopen`, { method: "POST", body: {} });
    showToast(L("已重新打开浏览器授权页", "Reopened login page in browser"));
    notifyStore();
  } catch (err) {
    showError("", err);
  }
}

export function dismissLogin(eid: string): void {
  const s = legacyState?.cliLogins?.[eid];
  if (eid && s?.finishedAt) task.dismissedLogins[eid] = s.finishedAt;
  emit();
}

export async function refreshDetect(): Promise<void> {
  try {
    await refreshState({ forceDetect: true, fetchRateLimits: false, silent: true });
    showToast(L("已重新检测本机 CLI", "Local CLIs re-scanned"));
  } catch (err) {
    showError("", err);
  }
  notifyStore();
}

export async function copyToClipboard(text: string): Promise<void> {
  if (!text) return;
  await copyText(text, L("已复制到剪贴板", "Copied to clipboard"));
  notifyStore();
}
