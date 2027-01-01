import { useState } from "react";
import { state as legacyState } from "../../../core/ui-state.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../../core/ui-runtime.js";
import { Icon } from "../../components/Icon";
import { SegControl } from "../../components/SegControl";
import { closeModal, notifyStore, openModal } from "../../store";
import { L, parseArgsText } from "./cli-task-store";

export interface CustomDraft {
  editingId: string;
  id: string;
  name: string;
  shortTag: string;
  protocol: "acp" | "headless";
  command: string;
  argsText: string;
  loginCmd: string;
  installCmd: string;
}

export function makeCustomDraft(existing?: any | null): CustomDraft {
  return {
    editingId: existing?.id || "",
    id: existing?.id || "",
    name: existing?.labelZh || existing?.name || "",
    shortTag: existing?.shortTag || "",
    protocol: existing?.protocol === "headless" ? "headless" : "acp",
    command: existing?.command || "",
    argsText: Array.isArray(existing?.args) ? existing.args.join(" ") : existing?.argsText || "acp",
    loginCmd: existing?.loginCmd || "",
    installCmd: existing?.installCmd || "",
  };
}

export async function saveCustomEngine(draft: CustomDraft, setSaving: (v: boolean) => void): Promise<string> {
  const id = (draft.editingId || draft.id || "").trim().toLowerCase();
  const name = (draft.name || "").trim();
  const command = (draft.command || "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) {
    return L("引擎 ID 需为 2-32 位小写字母、数字或连字符", "Engine ID must be 2-32 lowercase letters, digits or hyphens");
  }
  if (!name || !command) return L("请填写显示名称与可执行命令", "Display name and command are required");
  setSaving(true);
  try {
    const res = await api("/api/cli-engines", {
      method: "POST",
      body: {
        id,
        name,
        labelZh: name,
        labelEn: name,
        shortTag: (draft.shortTag || "").trim() || name.slice(0, 3).toUpperCase(),
        protocol: draft.protocol === "headless" ? "headless" : "acp",
        command,
        args: parseArgsText(draft.argsText),
        loginCmd: (draft.loginCmd || "").trim(),
        installCmd: (draft.installCmd || "").trim(),
      },
    });
    applyPayload(res);
    if (!res?.state) await refreshState({ forceDetect: true, silent: true });
    setSaving(false);
    closeModal();
    showToast(L("自定义 CLI 引擎已保存", "Custom CLI engine saved"));
    notifyStore();
    return "";
  } catch (err: any) {
    setSaving(false);
    return err?.message || L("保存失败", "Failed to save");
  }
}

export function requestDeleteCustom(id: string, onDeleted?: () => void): void {
  if (!id) return;
  openModal({
    type: "confirm",
    title: L("删除自定义 CLI 引擎？", "Delete custom CLI engine?"),
    message: L(`确定删除自定义引擎「${id}」吗？`, `Delete custom engine "${id}"?`),
    confirmLabel: L("删除", "Delete"),
    danger: true,
    run: async () => {
      try {
        const res = await api(`/api/cli-engines/${encodeURIComponent(id)}`, { method: "DELETE" });
        applyPayload(res);
        if (!res?.state) await refreshState({ forceDetect: true, silent: true });
        showToast(L("已删除自定义 CLI 引擎", "Custom CLI engine removed"));
        if (onDeleted) onDeleted();
        notifyStore();
      } catch (err) {
        showError("", err);
      }
    },
  });
}

export function CliCustomTab({ form, onChange, onEditExisting }: {
  form: CustomDraft;
  onChange: (next: CustomDraft) => void;
  onEditExisting: (existing: any) => void;
}) {
  const existing = Array.isArray(legacyState?.customCliEngines) ? legacyState.customCliEngines : [];
  const [listError, setListError] = useState("");
  const set = (patch: Partial<CustomDraft>) => onChange({ ...form, ...patch });
  const isAcp = form.protocol !== "headless";

  const removeInline = async (id: string) => {
    setListError("");
    try {
      const res = await api(`/api/cli-engines/${encodeURIComponent(id)}`, { method: "DELETE" });
      applyPayload(res);
      if (!res?.state) await refreshState({ forceDetect: true, silent: true });
      if (form.editingId === id) onChange(makeCustomDraft());
      showToast(L("已删除自定义 CLI 引擎", "Custom CLI engine removed"));
      notifyStore();
    } catch (err: any) {
      setListError(err?.message || String(err));
    }
  };

  return (
    <div className="stack" style={{ gap: 11 }}>
      {existing.length ? (
        <div className="field">
          <span className="field-label">{L("已添加的自定义引擎", "Configured custom engines")}</span>
          <div className="cli-preset-list">
            {existing.map((item: any) => (
              <div className="cli-preset-row installed" key={item.id}>
                <div className="cli-preset-main">
                  <div className="cli-preset-title"><span>{item.labelZh || item.name || item.id}</span><span className="tag plain mono">{item.id}</span></div>
                  <div className="cli-preset-sub mono truncate">{item.command} {(item.args || []).join(" ")}</div>
                </div>
                <div className="cli-preset-actions" style={{ display: "flex", gap: 6 }}>
                  <button type="button" className="btn xs" onClick={() => onEditExisting(item)}>{L("编辑", "Edit")}</button>
                  <button
                    type="button"
                    className="btn xs danger"
                    data-action="cli-delete-custom"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (window.confirm(L(`确定删除自定义引擎「${item.id}」吗？`, `Delete custom engine "${item.id}"?`))) {
                        void removeInline(item.id);
                      }
                    }}
                  >
                    <Icon name="trash" size={12} /> {L("删除", "Delete")}
                  </button>
                </div>
              </div>
            ))}
          </div>
          {listError ? <div className="field-hint" style={{ color: "var(--red)" }}>{listError}</div> : null}
        </div>
      ) : null}

      <div className="field-hint">{L(
        "接入任何支持标准 ACP（推荐）或命令行 -p 无头调用的本地 CLI 工具。参数按空格拆分并安全直传，不经过 shell 拼接。",
        "Connect any local CLI supporting standard ACP (recommended) or headless -p execution. Arguments are split safely without shell interpolation.",
      )}</div>
      <div className="field-grid">
        <div className="field">
          <label className="field-label">{L("引擎标识 (ID)", "Engine ID")}</label>
          <input className="input mono" placeholder="my-cli" value={form.id} disabled={Boolean(form.editingId)} maxLength={32} spellCheck={false} onChange={(e) => set({ id: e.target.value })} />
          <span className="field-hint">{L("小写字母、数字、连字符，如 my-agent", "Lowercase letters, digits, hyphens (e.g. my-agent)")}</span>
        </div>
        <div className="field">
          <label className="field-label">{L("显示名称", "Display name")}</label>
          <input className="input" placeholder={L("例如：我的自定义 CLI", "e.g. My Custom CLI")} value={form.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        </div>
      </div>
      <div className="field">
        <span className="field-label">{L("通信协议", "Protocol")}</span>
        <SegControl
          block
          value={form.protocol}
          onChange={(protocol) => {
            const nextProto = protocol === "headless" ? "headless" : "acp";
            const nextArgs = !form.argsText || form.argsText === "acp" || form.argsText === "-p {prompt}"
              ? (nextProto === "acp" ? "acp" : "-p {prompt}")
              : form.argsText;
            set({ protocol: nextProto, argsText: nextArgs });
          }}
          options={[
            { value: "acp", label: L("ACP 协议（推荐 · 支持流式与只读护栏）", "ACP (Recommended · streaming & read-only guard)") },
            { value: "headless", label: L("Headless（-p 无头命令）", "Headless (-p CLI)") },
          ]}
        />
      </div>
      <div className="field-grid">
        <div className="field">
          <label className="field-label">{L("可执行命令或路径", "Command or executable path")}</label>
          <input className="input mono" placeholder={isAcp ? "mycli" : "doubao"} value={form.command} spellCheck={false} onChange={(e) => set({ command: e.target.value })} />
        </div>
        <div className="field">
          <label className="field-label">{L("启动参数", "Arguments")}</label>
          <input className="input mono" placeholder={isAcp ? "acp" : "-p {prompt}"} value={form.argsText} spellCheck={false} onChange={(e) => set({ argsText: e.target.value })} />
        </div>
      </div>
      <div className="field-grid">
        <div className="field">
          <label className="field-label">{L("简称徽标（可选）", "Short badge (optional)")}</label>
          <input className="input mono" placeholder="CLI" value={form.shortTag} maxLength={6} onChange={(e) => set({ shortTag: e.target.value })} />
        </div>
        <div className="field">
          <label className="field-label">{L("登录命令提示（可选）", "Login command hint (optional)")}</label>
          <input className="input mono" placeholder="mycli login" value={form.loginCmd} spellCheck={false} onChange={(e) => set({ loginCmd: e.target.value })} />
        </div>
      </div>
    </div>
  );
}
