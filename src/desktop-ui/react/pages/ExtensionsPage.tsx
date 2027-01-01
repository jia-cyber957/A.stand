import { useEffect, useState } from "react";
import { loadVisiblePanel, panels } from "../../core/lazy-panels.js";
import { api } from "../../core/ui-runtime.js";
import { bilingual } from "../../core/formatting.js";
import { t } from "../../core/translations.js";
import { openModal, setToast, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";
import { Icon } from "../components/Icon";
import { Switch } from "../components/Switch";
import { MountBadge, RoleBadges } from "./extensions/fields";
import { ExtensionEditorModal } from "./extensions/ExtensionEditorModal";
import { BatchImportModal } from "./extensions/BatchImportModal";
import { KIND_META, KIND_TABS, matchesSearch, metaLine, kindLabel, refreshExtensions, type ExtensionRecord } from "./extensions/shared";

let modalSeq = 0;

export default function ExtensionsPage() {
  const { state: appState } = useStoreSnapshot();
  const panel = panels.extensions;
  const [tab, setTab] = useState<string>("skill");
  const [search, setSearch] = useState("");
  const [showDisabled, setShowDisabled] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    void loadVisiblePanel("extensions");
  }, []);

  const items: ExtensionRecord[] = (panel.data?.items ?? appState?.extensions?.items ?? []) as ExtensionRecord[];
  const counts: Record<string, number> = panel.data?.counts ?? appState?.extensions?.counts ?? {};

  const openEditor = (item: ExtensionRecord | null) => {
    openModal({
      type: "extension",
      mode: item ? "edit" : "new",
      key: ++modalSeq,
      id: item?.id,
      item: item || undefined,
      kind: tab,
    });
  };

  const openImport = () => {
    openModal({ type: "extension", mode: "import", key: ++modalSeq });
  };

  const toggleItem = async (item: ExtensionRecord) => {
    if (!item.id || busyId) return;
    setBusyId(item.id);
    try {
      await api(`/api/extensions/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: { enabled: !item.enabled },
      });
      await refreshExtensions();
    } catch (err: any) {
      setToast(err?.message || String(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  if (panel.error) {
    return (
      <div className="content-inner">
        <div className="card pad empty-state">
          {panel.error}{" "}
          <button type="button" className="btn xs" onClick={() => void loadVisiblePanel("extensions", true)}>
            {bilingual("重试", "Retry")}
          </button>
        </div>
      </div>
    );
  }
  if (!panel.data) {
    return (
      <div className="content-inner">
        <div className="card pad empty-state">{t("loading")}</div>
      </div>
    );
  }

  const inTab = items.filter((item) => item.kind === tab);
  const active = inTab.filter((item) => item.enabled && matchesSearch(item, search));
  const disabled = inTab.filter((item) => !item.enabled && matchesSearch(item, search));

  const renderCard = (item: ExtensionRecord) => {
    const meta = KIND_META[item.kind || ""] || KIND_META.skill;
    const detail = metaLine(item);
    return (
      <div className="ext-card" key={item.id}>
        <button
          type="button"
          className="ext-open"
          aria-label={`${bilingual("编辑", "Edit")} ${item.name || ""}`}
          onClick={() => openEditor(item)}
        >
          <span className="ext-icon"><Icon name={meta.icon} size={16} /></span>
          <span className="ext-main">
            <span className="ext-title-row">
              <span className="ext-name truncate">{item.name}</span>
              {item.builtin ? <span className="tag plain ext-builtin">{bilingual("内置", "Built-in")}</span> : null}
              <RoleBadges item={item} />
              <MountBadge item={item} />
            </span>
            <span className="ext-desc truncate">
              {item.description || detail || bilingual("（无描述）", "(no description)")}
            </span>
          </span>
        </button>
        <span className="ext-actions">
          <Switch
            sm
            checked={Boolean(item.enabled)}
            disabled={busyId === item.id}
            onChange={() => void toggleItem(item)}
            label={`${bilingual("启用", "Enable")} ${item.name || ""}`}
            title={bilingual("启用 / 停用", "Enable / disable")}
          />
        </span>
      </div>
    );
  };

  const emptyState = () => {
    const meta = KIND_META[tab] || KIND_META.skill;
    const desc = tab === "mcp"
      ? bilingual("登记子 Agent 可挂载的 MCP 服务（只存元数据，不存密钥）。", "Register MCP servers for subagents (metadata only, never secrets).")
      : bilingual("新建一条，或导入本地 SKILL.md 文件夹。", "Create one, or import a local SKILL.md folder.");
    return (
      <div className="card">
        <div className="empty-state">
          <div className="empty-icon"><Icon name={meta.icon} size={18} /></div>
          <div style={{ fontWeight: 600, color: "var(--ink)", marginBottom: 4 }}>{bilingual("还没有内容", "Nothing here yet")}</div>
          <div style={{ maxWidth: 440, margin: "0 auto 14px" }}>{desc}</div>
          <button type="button" className="btn primary" onClick={() => openEditor(null)}>
            <Icon name="plus" /> {bilingual("新建", "New")}
          </button>
        </div>
      </div>
    );
  };

  const disabledSection = disabled.length ? (
    <>
      <div className="ext-disabled-head">
        <button
          type="button"
          className="ext-collapse"
          aria-expanded={showDisabled}
          onClick={() => setShowDisabled((value) => !value)}
        >
          <Icon name={showDisabled ? "chevron" : "chevronRight"} size={14} />
          <span>{bilingual("已停用", "Disabled")} ({disabled.length})</span>
        </button>
      </div>
      {showDisabled ? <div className="card-list ext-list muted">{disabled.map(renderCard)}</div> : null}
    </>
  ) : null;

  const foot = bilingual(
    "常驻注入的 Skill 只出现在每个角色的第 1 轮规则里（单条 ≤2000 字符、总计 ≤6000 字符），第 2 轮起复用会话以保住 Prompt Cache。",
    "Injected skills only ride the role's Turn-1 rules (≤2000 chars each, ≤6000 total); Turn 2+ reuses the session to preserve Prompt Cache.",
  );

  return (
    <div className="content-inner ext-page">
      <div className="seg ext-tabs" role="tablist">
        {KIND_TABS.map((kind) => (
          <button
            key={kind}
            type="button"
            role="tab"
            aria-selected={tab === kind}
            className={`seg-btn ${tab === kind ? "active" : ""}`.trim()}
            onClick={() => setTab(kind)}
          >
            {kindLabel(kind)}<span className="ext-tab-count">{counts[kind] || 0}</span>
          </button>
        ))}
      </div>
      <div className="ext-toolbar">
        <div className="search-field ext-search">
          <Icon name="search" />
          <input
            className="input"
            type="search"
            value={search}
            placeholder={bilingual("搜索名称、描述或路径", "Search name, description or path")}
            aria-label={bilingual("搜索扩展", "Search extensions")}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div className="spacer" />
        {tab === "skill" ? (
          <button type="button" className="btn" onClick={openImport}>
            <Icon name="upload" /> {bilingual("导入本地 Skill", "Import local Skill")}
          </button>
        ) : null}
        <button type="button" className="btn primary" onClick={() => openEditor(null)}>
          <Icon name="plus" /> {bilingual("新建", "New")}
        </button>
      </div>
      {active.length ? <div className="card-list ext-list">{active.map(renderCard)}</div> : emptyState()}
      {disabledSection}
      <div className="field-hint ext-foot">{foot}</div>
    </div>
  );
}

export function PageModals({ modal }: { modal: UiModal }) {
  if (modal.type !== "extension") return null;
  if (modal.mode === "import") {
    return <BatchImportModal key={modal.key ?? "import"} modal={modal} />;
  }
  return <ExtensionEditorModal key={modal.key ?? modal.id ?? modal.mode} modal={modal} />;
}
