import { useState } from "react";
import { api } from "../../../core/ui-runtime.js";
import { ui } from "../../../core/ui-state.js";
import { bilingual } from "../../../core/formatting.js";
import { openModal, setToast } from "../../store";
import type { UiModal } from "../../types";
import { findPlugin, refreshPlugins } from "./plugin-data";
import type { PluginRecord } from "./plugin-model";

export interface PluginPreview {
  previewToken?: string;
  plugin: PluginRecord;
  requiresSpecialConfirmation?: boolean;
  installedOnly?: boolean;
  isUpdate?: boolean;
  addedDomains?: string[];
  addedPermissions?: string[];
  [key: string]: unknown;
}

export interface PickedPath {
  path?: string;
  file?: string;
  cancelled?: boolean;
  [key: string]: unknown;
}

let modalSequence = 0;

export async function postPlugin<T = any>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  return api(path, { method: "POST", body });
}

export function revealPlugin(form: string, fields: Record<string, unknown> = {}): void {
  openModal({ type: "plugin", form, key: ++modalSequence, ...fields });
}

export function pickedPath(result: PickedPath | null | undefined): string {
  return String(result?.path || result?.file || "");
}

export function pluginPath(id: string): string {
  return `/api/plugins/${encodeURIComponent(id)}`;
}

export async function installPlugin(preview: PluginPreview, approved = false): Promise<void> {
  await postPlugin("/api/plugins/install", {
    previewToken: preview.previewToken,
    confirmed: true,
    ...(approved ? { confirmedSpecial: true } : {}),
  });
  setToast(preview.installedOnly
    ? bilingual("已允许本地签名", "Local signing allowed")
    : preview.isUpdate
      ? bilingual("已从本地同步", "Synced from folder")
      : bilingual("已导入插件，可通过开关启用", "Plugin imported. Use the switch to enable it."));
}

export async function nextPermission(ids: string[], modal?: UiModal | null): Promise<void> {
  if (!ids.length) return;
  const preview = await postPlugin<PluginPreview>("/api/plugins/preview", { pluginId: ids[0] });
  if ((ui.modal || null) === (modal || null) && ui.page === "plugins") {
    revealPlugin("permission", { preview, remaining: ids.slice(1) });
  }
}

export async function syncPlugins(id?: string, modal?: UiModal | null): Promise<void> {
  const { results = [] } = await postPlugin<{ results?: Array<{ id: string; status: string }> }>(
    "/api/plugins/sync",
    id ? { pluginId: id } : {},
  );
  const failed = results.filter((item) => item.status === "error" || item.status === "unbound");
  const pending = results.filter((item) => item.status === "pending").map((item) => item.id);
  if (failed.length) {
    const names = failed.map((item) => findPlugin(item.id)?.name || item.id).join(", ");
    setToast(bilingual(`同步失败，请检查源目录 · ${names}`, `Sync failed. Check source folders · ${names}`), "error");
  } else if (!results.length) {
    setToast(bilingual("暂无绑定的本地目录", "No linked local folders"));
  } else if (!pending.length) {
    setToast(results.some((item) => item.status === "updated")
      ? bilingual("已从本地同步", "Synced from folder")
      : bilingual("本地插件已是最新", "Local plugins are up to date"));
  }
  await nextPermission(pending, modal);
}

export async function togglePlugin(p: PluginRecord): Promise<void> {
  await postPlugin(`${pluginPath(p.id)}/enable`, { enabled: !p.enabled });
}

export async function authorizePlugin(id: string, option?: string): Promise<void> {
  const result = await postPlugin(`${pluginPath(id)}/authorize`, { option });
  if (result?.accepted === false) throw new Error(bilingual("插件正在运行", "Plugin is already running"));
}

export async function quickAuthorizePlugin(p: PluginRecord): Promise<void> {
  const options = p.authorizationOptions || [];
  if (options.length > 1) {
    revealPlugin("authorize", { id: p.id });
    return;
  }
  await authorizePlugin(p.id, options[0]?.id);
}

export async function cancelPluginAuthorization(id: string): Promise<void> {
  const result = await postPlugin(`${pluginPath(id)}/cancel-authorization`);
  if (result?.accepted === false) throw new Error(bilingual("插件正在运行", "Plugin is already running"));
}

export async function testPlugin(id: string): Promise<void> {
  const result = await postPlugin(`${pluginPath(id)}/test`);
  if (result?.accepted === false) throw new Error(bilingual("插件正在运行", "Plugin is already running"));
  setToast(bilingual("已开始测试读取", "Test started"));
}

export async function savePluginCredential(
  id: string,
  slot: string,
  data: { value?: string; file?: string; remove?: boolean },
): Promise<void> {
  if (data.value !== undefined && data.value.trim() === "") {
    throw new Error(bilingual("请输入凭据", "Enter a credential"));
  }
  await postPlugin(`${pluginPath(id)}/credentials/${encodeURIComponent(slot)}`, data);
  setToast(data.remove
    ? bilingual("凭据已移除", "Credential removed")
    : bilingual("已存入本地加密库", "Saved to local vault"));
}

export async function pickPluginPath(kind: "folder" | "zip" | "info"): Promise<string> {
  const result = await postPlugin<PickedPath>("/api/plugins/pick-path", { kind });
  return pickedPath(result);
}

export async function removePlugin(id: string): Promise<void> {
  await api(pluginPath(id), { method: "DELETE" });
  setToast(bilingual("已删除", "Deleted"));
}

export function usePluginTask() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const run = async (task: () => Promise<void>) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await task();
      await refreshPlugins(true);
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, setError, run };
}


