import { useState } from "react";
import { api } from "../../../core/ui-runtime.js";
import { state } from "../../../core/ui-state.js";
import { bilingual } from "../../../core/formatting.js";
import { closeModal, setToast } from "../../store";
import type { UiModal } from "../../types";
import { ModalShell } from "../../components/ModalShell";
import { SegControl } from "../../components/SegControl";
import { Icon } from "../../components/Icon";
import { Field, RoleChips } from "./fields";
import { KIND_META, KIND_TABS, MOUNT_OPTIONS, kindLabel, normalizeExtensionBody, refreshExtensions, type ExtensionRecord } from "./shared";

interface Draft {
  id?: string;
  kind: string;
  name: string;
  description: string;
  roles: string[];
  mountMode: string;
  sourcePath: string;
  content: string;
  transport: string;
  url: string;
  command: string;
  args: string;
  envKeys: string;
}

function toDraft(item: ExtensionRecord | null | undefined, fallbackKind?: string): Draft {
  if (item) {
    return {
      id: item.id,
      kind: item.kind || "skill",
      name: item.name || "",
      description: item.description || "",
      roles: Array.isArray(item.roles) && item.roles.length ? [...item.roles] : ["oracle", "hephaestus"],
      mountMode: item.mountMode === "path_index" ? "path_index" : "inject",
      sourcePath: item.sourcePath || "",
      content: item.content || "",
      transport: item.transport === "stdio" ? "stdio" : "http",
      url: item.url || "",
      command: item.command || "",
      args: (item.args || []).join(" "),
      envKeys: (item.envKeys || []).join(" "),
    };
  }
  const kind = fallbackKind && (KIND_TABS as readonly string[]).includes(fallbackKind) ? fallbackKind : "skill";
  return {
    kind,
    name: "",
    description: "",
    roles: ["oracle", "hephaestus"],
    mountMode: "inject",
    sourcePath: "",
    content: "",
    transport: "http",
    url: "",
    command: "",
    args: "",
    envKeys: "",
  };
}

export function ExtensionEditorModal({ modal }: { modal: UiModal }) {
  const passed = modal.item as ExtensionRecord | undefined;
  const listed = modal.id
    ? ((state?.extensions?.items || []) as ExtensionRecord[]).find((row) => row.id === modal.id)
    : undefined;
  const [draft, setDraft] = useState<Draft>(() => toDraft(passed || listed, modal.kind));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const creating = !draft.id;

  const patch = (part: Partial<Draft>) => setDraft((current) => ({ ...current, ...part }));

  const toggleRole = (role: string) => {
    setDraft((current) => {
      const roles = new Set(current.roles || []);
      if (roles.has(role)) roles.delete(role);
      else roles.add(role);
      return { ...current, roles: roles.size ? [...roles] : [role] };
    });
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const body = normalizeExtensionBody(draft);
      if (draft.id) {
        await api(`/api/extensions/${encodeURIComponent(draft.id)}`, { method: "PATCH", body });
      } else {
        await api("/api/extensions", { method: "POST", body });
      }
      closeModal();
      setToast(bilingual("已保存", "Saved"));
      void refreshExtensions();
    } catch (err: any) {
      setError(err?.message || String(err));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (saving || !draft.id) return;
    setSaving(true);
    setError("");
    try {
      await api(`/api/extensions/${encodeURIComponent(draft.id)}`, { method: "DELETE" });
      closeModal();
      setToast(bilingual("已删除", "Deleted"));
      void refreshExtensions();
    } catch (err: any) {
      setError(err?.message || String(err));
      setSaving(false);
    }
  };

  const kindOptions = KIND_TABS.map((kind) => ({ value: kind as string, label: kindLabel(kind) }));
  const mountOptions = MOUNT_OPTIONS.map(([value, zh, en]) => ({ value, label: bilingual(zh, en) }));

  return (
    <ModalShell
      title={creating ? bilingual("新建扩展", "New extension") : bilingual("编辑扩展", "Edit extension")}
      subtitle={bilingual("启用的 Skill / 模板会在角色第 1 轮规则中生效", "Enabled skills/templates apply to the role's Turn-1 rules")}
      footer={
        <>
          {!creating ? (
            <button type="button" className="btn danger" disabled={saving} onClick={() => void remove()}>
              <Icon name="trash" /> {bilingual("删除", "Delete")}
            </button>
          ) : null}
          <div className="spacer" />
          <button type="button" className="btn" disabled={saving} onClick={() => closeModal()}>{bilingual("取消", "Cancel")}</button>
          <button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
            {saving ? bilingual("保存中…", "Saving…") : bilingual("保存", "Save")}
          </button>
        </>
      }
    >
      <Field label={bilingual("类型", "Kind")}>
        <SegControl
          className="ext-seg"
          ariaLabel={bilingual("类型", "Kind")}
          value={draft.kind}
          disabled={saving}
          onChange={(kind) => patch({ kind })}
          options={kindOptions}
        />
      </Field>
      <Field label={bilingual("名称", "Name")}>
        <input
          className="input"
          value={draft.name}
          maxLength={2000}
          placeholder={bilingual("例如：测试防作弊护栏", "e.g. Test integrity guardrail")}
          onChange={(event) => patch({ name: event.target.value })}
        />
      </Field>
      <Field label={bilingual("描述", "Description")}>
        <input
          className="input"
          value={draft.description}
          maxLength={2000}
          placeholder={bilingual("一句话说明用途", "One-line purpose")}
          onChange={(event) => patch({ description: event.target.value })}
        />
      </Field>
      <Field label={bilingual("作用角色", "Roles")}>
        <RoleChips roles={draft.roles} onToggle={toggleRole} />
      </Field>
      {draft.kind === "mcp" ? (
        <>
          <Field label={bilingual("传输方式", "Transport")}>
            <SegControl
              className="ext-seg"
              ariaLabel={bilingual("传输方式", "Transport")}
              value={draft.transport}
              onChange={(transport) => patch({ transport })}
              options={[
                { value: "http", label: "HTTP" },
                { value: "stdio", label: "stdio" },
              ]}
            />
          </Field>
          <Field label={bilingual("URL（HTTP）", "URL (HTTP)")}>
            <input className="input" value={draft.url} maxLength={2000} placeholder="127.0.0.1:3000/mcp" onChange={(event) => patch({ url: event.target.value })} />
          </Field>
          <Field label={bilingual("命令（stdio）", "Command (stdio)")}>
            <input className="input" value={draft.command} maxLength={2000} placeholder="npx -y @scope/mcp-server" onChange={(event) => patch({ command: event.target.value })} />
          </Field>
          <Field label={bilingual("参数（空格分隔）", "Args (space separated)")}>
            <input className="input" value={draft.args} maxLength={2000} placeholder="--port 0 --verbose" onChange={(event) => patch({ args: event.target.value })} />
          </Field>
          <Field label={bilingual("环境变量名（只存名字，不存密钥）", "Env var names (names only, never secrets)")}>
            <input className="input" value={draft.envKeys} maxLength={2000} placeholder="GITHUB_TOKEN API_BASE_URL" onChange={(event) => patch({ envKeys: event.target.value })} />
          </Field>
        </>
      ) : (
        <>
          <Field
            label={bilingual("挂载模式", "Mount mode")}
            hint={bilingual("常驻注入适合短规则；长文档用按需读路径，第 1 轮只追加一行索引。", "Inject short rules; use path index for long docs (Turn 1 gets a one-line entry).")}
          >
            <SegControl
              className="ext-seg"
              ariaLabel={bilingual("挂载模式", "Mount mode")}
              value={draft.mountMode}
              onChange={(mountMode) => patch({ mountMode })}
              options={mountOptions}
            />
          </Field>
          <Field label={bilingual("源路径（可选）", "Source path (optional)")}>
            <input
              className="input"
              value={draft.sourcePath}
              maxLength={2000}
              placeholder={"C:\\skills\\my-skill\\SKILL.md"}
              onChange={(event) => patch({ sourcePath: event.target.value })}
            />
          </Field>
          <Field label={draft.kind === "template" ? bilingual("模板内容", "Template content") : bilingual("规则内容", "Rule content")}>
            <textarea
              className="input ext-textarea"
              rows={8}
              value={draft.content}
              placeholder={bilingual("写清约束、检查清单或输出格式…", "Constraints, checklist or output format…")}
              onChange={(event) => patch({ content: event.target.value })}
            />
          </Field>
        </>
      )}
      {error ? <div className="field-hint" role="alert" style={{ color: "var(--red)" }}>{error}</div> : null}
    </ModalShell>
  );
}

export function extensionKindIcon(kind: string): string {
  return (KIND_META[kind] || KIND_META.skill).icon;
}
