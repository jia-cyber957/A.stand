import { useState } from "react";
import { bilingual } from "../../../core/formatting.js";
import { t } from "../../../core/translations.js";
import { useStoreSnapshot } from "../../store";
import type { UiModal } from "../../types";
import { PluginDetail, PluginHeading, PluginOverlay } from "./PluginOverlay";
import { usePluginData } from "./plugin-data";
import {
  authorizePlugin,
  cancelPluginAuthorization,
  nextPermission,
  pickPluginPath,
  revealPlugin,
  savePluginCredential,
  syncPlugins,
  testPlugin,
  usePluginTask,
} from "./plugin-actions";
import {
  authButtonText,
  authOptionLabel,
  manualSlots,
  pluginAccounts,
  pluginDescription,
  pluginDiagnostic,
  pluginName,
  pluginSourceLine,
  pluginStatus,
  securityNote,
} from "./plugin-model";

export function PluginManageDrawer({ modal }: { modal: UiModal }) {
  const data = usePluginData();
  const { ui: appUi } = useStoreSnapshot();
  const p = data.rows?.find((row) => row.id === modal.id);
  const masked = Boolean(appUi.privacyMask);
  const { saving, error, run } = usePluginTask();
  const [secrets, setSecrets] = useState<Record<string, string>>({});

  if (!p) {
    return (
      <PluginOverlay drawer label={t("navPlugins")} formKey={modal.key}>
        <PluginHeading title={bilingual("插件已移除", "Plugin removed")} />
      </PluginOverlay>
    );
  }

  const status = pluginStatus(p);
  const accounts = pluginAccounts(p);
  const configured = p.configuredSlots || [];
  const options = p.authorizationOptions || [];
  const runDisabled = saving || !p.enabled || Boolean(p.running) || Boolean(p.needsLocalSigning);
  const authText = authButtonText(p);
  const lastError = p.lastError;

  const setSecret = (slotId: string, value: string) => {
    setSecrets((prev) => ({ ...prev, [slotId]: value }));
  };

  const onSaveSecret = (slotId: string) => {
    void run(async () => {
      await savePluginCredential(p.id, slotId, { value: secrets[slotId] || "" });
      setSecrets((prev) => ({ ...prev, [slotId]: "" }));
    });
  };

  const onImportSecret = (slotId: string) => {
    void run(async () => {
      const file = await pickPluginPath("info");
      if (!file) return;
      await savePluginCredential(p.id, slotId, { file });
    });
  };

  const onDeleteSecret = (slotId: string) => {
    void run(() => savePluginCredential(p.id, slotId, { remove: true }));
  };

  const onAuthorize = (option?: string) => {
    void run(async () => { await authorizePlugin(p.id, option); });
  };

  const onCancelAuth = () => {
    void run(async () => { await cancelPluginAuthorization(p.id); });
  };

  const onTest = () => {
    void run(async () => { await testPlugin(p.id); });
  };

  const onSync = () => {
    void run(async () => { await syncPlugins(p.id, modal); });
  };

  const onSigning = () => {
    void run(async () => { await nextPermission([p.id], modal); });
  };

  return (
    <PluginOverlay drawer label={pluginName(p)} formKey={modal.key}>
      <PluginHeading
        title={<>{pluginName(p)} <span className="plugin-version mono">v{p.version}</span></>}
        sub={pluginDescription(p)}
      />
      <div className="plugin-box">
        <PluginDetail label={bilingual("状态", "Status")} value={status.text} />
        <PluginDetail label={bilingual("本地来源", "Local source")} value={pluginSourceLine(p)} mono />
        <PluginDetail label={t("pluginsDomains")} value={(p.allowedDomains || []).join(", ") || bilingual("无", "None")} mono />
        {accounts.length ? (
          <PluginDetail
            label={bilingual("关联账号", "Account")}
            value={masked ? "••••••" : accounts.join(" · ")}
            mono
          />
        ) : null}
        {lastError ? (
          <div className="plugin-error">
            {bilingual(lastError.messageZh || "", lastError.messageEn || "")}
            <div className="plugin-error-detail">{pluginDiagnostic(lastError)}</div>
          </div>
        ) : null}
      </div>
      <div className="plugin-box">
        <strong>{t("pluginsCredentials")}</strong>
        <div>{securityNote(p)}</div>
        {p.needsLocalSigning ? (
          <button type="button" className="btn" disabled={saving} onClick={onSigning}>
            {bilingual("设置本地签名权限", "Set signing permission")}
          </button>
        ) : null}
        {manualSlots(p).map((slot) => {
          const saved = configured.includes(slot.id);
          const id = `plugin-secret-${slot.id}`;
          return (
            <div className="plugin-credential" key={slot.id}>
              <label htmlFor={id}>{slot.label}{saved ? bilingual(" · 已保存", " · Saved") : ""}</label>
              <div className="plugin-controls">
                <input
                  type="password"
                  className="input"
                  id={id}
                  autoComplete="off"
                  disabled={saving}
                  placeholder={bilingual("输入凭据存入本地加密库…", "Enter secret for local vault…")}
                  value={secrets[slot.id] || ""}
                  onChange={(event) => setSecret(slot.id, event.target.value)}
                />
                <button type="button" className="btn" disabled={saving} onClick={() => onSaveSecret(slot.id)}>
                  {bilingual("保存", "Save")}
                </button>
              </div>
              {slot.fileExtension || saved ? (
                <div className="plugin-controls">
                  {slot.fileExtension ? (
                    <button type="button" className="btn xs" disabled={saving} onClick={() => onImportSecret(slot.id)}>
                      {bilingual("导入 .info", "Import .info")}
                    </button>
                  ) : null}
                  {saved ? (
                    <button type="button" className="btn xs" disabled={saving} onClick={() => onDeleteSecret(slot.id)}>
                      {bilingual("移除凭据", "Remove credential")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="plugin-controls plugin-footer">
        {p.running === "authorize" ? (
          <button type="button" className="btn" disabled={saving} onClick={onCancelAuth}>
            {bilingual("取消授权", "Cancel authorization")}
          </button>
        ) : p.authorization ? (
          options.length === 0 ? (
            <button type="button" className="btn primary" disabled={runDisabled} onClick={() => onAuthorize(undefined)}>
              {authText}
            </button>
          ) : (
            options.map((option, index) => (
              <button
                key={option.id}
                type="button"
                className="btn primary"
                disabled={runDisabled}
                onClick={() => onAuthorize(option.id)}
              >
                {`${authText} · ${authOptionLabel(p, option, index, masked)}`}
              </button>
            ))
          )
        ) : null}
        <button type="button" className="btn" disabled={runDisabled} onClick={onTest}>
          {t("pluginsTest")}
        </button>
        {p.sourceBound ? (
          <button type="button" className="btn" disabled={saving} onClick={onSync}>
            {t("pluginsSyncNow")}
          </button>
        ) : null}
        <button type="button" className="btn danger" disabled={saving} onClick={() => revealPlugin("remove", { id: p.id })}>
          {t("pluginsUninstall")}
        </button>
      </div>
      {error ? <div className="plugin-error" role="alert">{error}</div> : null}
    </PluginOverlay>
  );
}
