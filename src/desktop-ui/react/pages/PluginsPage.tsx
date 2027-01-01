import { useEffect } from "react";
import type { ReactNode } from "react";
import { bilingual } from "../../core/formatting.js";
import { t } from "../../core/translations.js";
import { setToast, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";
import { Switch } from "../components/Switch";
import { PluginShield } from "./plugins/PluginOverlay";
import { PluginModals } from "./plugins/PluginModals";
import { isPluginBusy, refreshPlugins, setPluginBusy, usePluginData } from "./plugins/plugin-data";
import { quickAuthorizePlugin, revealPlugin, syncPlugins, togglePlugin } from "./plugins/plugin-actions";
import { pluginDescription, pluginName, pluginStatus, type PluginRecord } from "./plugins/plugin-model";

export default function PluginsPage() {
  const { state: appState } = useStoreSnapshot();
  const data = usePluginData();
  const quotaVersion = appState?.domainVersions?.quotas;

  useEffect(() => {
    void refreshPlugins();
  }, [quotaVersion]);

  const busy = data.busy;
  const rows = data.rows;
  const total = rows?.length || 0;
  const enabledCount = rows?.filter((p) => p.enabled).length || 0;
  const summary = bilingual(
    `已启用 ${enabledCount} / 共 ${total} 个 · 仅本地加载`,
    `${enabledCount} of ${total} enabled · Local only`,
  );

  const runPageTask = async (task: () => Promise<void>) => {
    if (isPluginBusy()) return;
    setPluginBusy(true);
    try {
      await task();
      await refreshPlugins(true);
    } catch (err: any) {
      setToast(err?.message || String(err), "error");
    } finally {
      setPluginBusy(false);
    }
  };

  const renderRow = (p: PluginRecord) => {
    const status = pluginStatus(p);
    const name = pluginName(p);
    return (
      <div
        key={p.id}
        className={`plugin-row${p.enabled ? "" : " is-off"}`}
        onClick={() => revealPlugin("manage", { id: p.id })}
      >
        <PluginShield warn={status.tone === "warn"} />
        <div className="plugin-info">
          <div className="plugin-name-line">
            <span className="plugin-name truncate">{name}</span>
            <span className="plugin-version mono" title={`v${p.version}`}>v{p.version}</span>
            {p.sourceBound ? (
              <span className="plugin-source">{bilingual("本地目录", "Local folder")}</span>
            ) : null}
          </div>
          <span className="plugin-desc truncate">{pluginDescription(p)}</span>
        </div>
        <div className="plugin-actions">
          <span className={`plugin-pill ${status.tone || ""}`.trim()}>{status.text}</span>
          {status.authorize ? (
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                void runPageTask(() => quickAuthorizePlugin(p));
              }}
            >
              {bilingual("去授权", "Authorize")}
            </button>
          ) : null}
          <button
            type="button"
            className="plugin-manage"
            onClick={(event) => {
              event.stopPropagation();
              revealPlugin("manage", { id: p.id });
            }}
          >
            {bilingual("管理", "Manage")} ›
          </button>
          <Switch
            checked={Boolean(p.enabled)}
            disabled={busy}
            label={name}
            onChange={() => { void runPageTask(() => togglePlugin(p)); }}
          />
        </div>
      </div>
    );
  };

  let body: ReactNode = null;
  if (rows && rows.length) {
    body = <div className="plugin-list">{rows.map(renderRow)}</div>;
  } else if (data.error) {
    body = null;
  } else if (rows) {
    body = <div className="card empty-state">{t("pluginsEmpty")}</div>;
  } else {
    body = <div className="plugin-loading" role="status">{t("loading")}</div>;
  }

  return (
    <section className="content-inner plugin-section">
      <div className="plugin-head">
        <div>
          <strong>{t("navPlugins")}</strong>
          <span>{summary}</span>
        </div>
        <div className="plugin-controls">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => { void runPageTask(() => syncPlugins(undefined, null)); }}
          >
            {t("pluginsSyncAll")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => revealPlugin("import")}
          >
            {bilingual("+ 导入本地插件", "+ Import local")}
          </button>
        </div>
      </div>
      {data.error ? (
        <div className="plugin-error" role="alert">
          {data.error}{" "}
          <button type="button" className="btn xs" onClick={() => void refreshPlugins(true)}>
            {bilingual("重试", "Retry")}
          </button>
        </div>
      ) : null}
      {body}
      <div className="plugin-note">
        {bilingual(
          "额度数据由已启用插件自动汇入「模型供应商」、左下角与托盘小窗。点击任意行管理凭据、白名单与本地同步。",
          "Enabled plugins feed quota into Providers, sidebar footer & tray. Click any row to manage credentials, domains & local sync.",
        )}
      </div>
    </section>
  );
}

export function PageModals({ modal }: { modal: UiModal }) {
  if (modal.type !== "plugin") return null;
  return <PluginModals modal={modal} />;
}
