import { ui } from "../../../core/ui-state.js";
import { bilingual } from "../../../core/formatting.js";
import { t } from "../../../core/translations.js";
import { closeModal, useStoreSnapshot } from "../../store";
import type { UiModal } from "../../types";
import { PluginDetail, PluginHeading, PluginOverlay } from "./PluginOverlay";
import { PluginManageDrawer } from "./PluginManageDrawer";
import { PluginImportModal } from "./PluginImportModal";
import { usePluginData } from "./plugin-data";
import {
  authorizePlugin,
  installPlugin,
  nextPermission,
  removePlugin,
  usePluginTask,
  type PluginPreview,
} from "./plugin-actions";
import { authButtonText, authOptionLabel, pluginName } from "./plugin-model";

function MissingPlugin({ modal }: { modal: UiModal }) {
  return (
    <PluginOverlay label={t("navPlugins")} formKey={modal.key}>
      <PluginHeading title={bilingual("插件已移除", "Plugin removed")} />
    </PluginOverlay>
  );
}

function PluginAuthorizeModal({ modal }: { modal: UiModal }) {
  const data = usePluginData();
  const { ui: appUi } = useStoreSnapshot();
  const p = data.rows?.find((row) => row.id === modal.id);
  const { saving, error, run } = usePluginTask();
  if (!p) return <MissingPlugin modal={modal} />;

  const masked = Boolean(appUi.privacyMask);
  const options = p.authorizationOptions || [];
  const text = authButtonText(p);

  const onAuthorize = (option?: string) => {
    void run(async () => {
      await authorizePlugin(p.id, option);
      if ((ui.modal || null) === modal) closeModal();
    });
  };

  return (
    <PluginOverlay label={pluginName(p)} formKey={modal.key}>
      <PluginHeading title={pluginName(p)} />
      <div className="plugin-controls">
        {options.length === 0 ? (
          <button type="button" className="btn primary" disabled={saving} onClick={() => onAuthorize(undefined)}>
            {text}
          </button>
        ) : options.map((option, index) => (
          <button
            key={option.id}
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => onAuthorize(option.id)}
          >
            {`${text} · ${authOptionLabel(p, option, index, masked)}`}
          </button>
        ))}
      </div>
      {error ? <div className="plugin-error" role="alert">{error}</div> : null}
    </PluginOverlay>
  );
}

function PluginRemoveModal({ modal }: { modal: UiModal }) {
  const data = usePluginData();
  const p = data.rows?.find((row) => row.id === modal.id);
  const { saving, error, run } = usePluginTask();
  if (!p) return <MissingPlugin modal={modal} />;

  const name = pluginName(p);
  const onRemove = () => {
    void run(async () => {
      await removePlugin(p.id);
      if ((ui.modal || null) === modal) closeModal();
    });
  };

  return (
    <PluginOverlay label={t("pluginsUninstall")} formKey={modal.key}>
      <PluginHeading title={t("pluginsUninstall")} />
      <div>{bilingual(`卸载 ${name} 并删除其凭据？`, `Uninstall ${name} and delete its credentials?`)}</div>
      <div className="plugin-controls">
        <button type="button" className="btn danger" disabled={saving} onClick={onRemove}>
          {t("pluginsUninstall")}
        </button>
      </div>
      {error ? <div className="plugin-error" role="alert">{error}</div> : null}
    </PluginOverlay>
  );
}

function PluginPermissionModal({ modal }: { modal: UiModal }) {
  const preview = modal.preview as PluginPreview;
  const plugin = preview?.plugin;
  const { saving, error, run } = usePluginTask();
  if (!plugin) return <MissingPlugin modal={modal} />;

  const permissions = preview.addedPermissions || [];
  const credentials = plugin.credentials || [];
  const grants = [
    ...permissions.filter((key) => key !== "cross-cli" && !key.endsWith(":local-sign")),
    plugin.crossCli && bilingual("跨 CLI 访问", "Cross-CLI access"),
    ...credentials
      .filter((slot) => slot.localSign)
      .map((slot) => bilingual(`本地签名 · ${slot.label}`, `Local signing · ${slot.label}`)),
  ].filter(Boolean) as string[];
  const domains = (preview.addedDomains?.length ? preview.addedDomains : plugin.allowedDomains || []).join(", ") || "—";
  const approveLabel = preview.installedOnly
    ? bilingual("允许本地签名", "Allow local signing")
    : preview.isUpdate
      ? bilingual("允许并同步", "Allow and sync")
      : bilingual("允许并导入", "Allow and import");

  const onApprove = () => {
    void run(async () => {
      await installPlugin(preview, true);
      if ((ui.modal || null) !== modal) return;
      closeModal();
      const remaining = (modal.remaining as string[] | undefined) || [];
      if (remaining.length) await nextPermission(remaining, null);
    });
  };

  return (
    <PluginOverlay label={t("navPlugins")} formKey={modal.key}>
      <PluginHeading title={`${plugin.name || pluginName(plugin)} v${plugin.version || ""}`} />
      <div>{bilingual("此插件申请以下权限，仅允许可信来源。", "Allow these permissions only for a trusted source.")}</div>
      <div className="plugin-box">
        <PluginDetail label={t("pluginsDomains")} value={domains} />
        {grants.length ? <PluginDetail label={bilingual("权限", "Permissions")} value={grants.join(", ")} /> : null}
      </div>
      <div className="plugin-controls">
        <button type="button" className="btn primary" disabled={saving} onClick={onApprove}>
          {approveLabel}
        </button>
      </div>
      {error ? <div className="plugin-error" role="alert">{error}</div> : null}
    </PluginOverlay>
  );
}

export function PluginModals({ modal }: { modal: UiModal }) {
  if (modal.type !== "plugin") return null;
  if (modal.form === "manage") {
    return <PluginManageDrawer key={modal.key ?? modal.id ?? "manage"} modal={modal} />;
  }
  if (modal.form === "import") {
    return <PluginImportModal key={modal.key ?? "import"} modal={modal} />;
  }
  if (modal.form === "authorize") {
    return <PluginAuthorizeModal key={modal.key ?? `authorize-${modal.id || ""}`} modal={modal} />;
  }
  if (modal.form === "remove") {
    return <PluginRemoveModal key={modal.key ?? `remove-${modal.id || ""}`} modal={modal} />;
  }
  if (modal.form === "permission") {
    return <PluginPermissionModal key={modal.key ?? "permission"} modal={modal} />;
  }
  return null;
}
