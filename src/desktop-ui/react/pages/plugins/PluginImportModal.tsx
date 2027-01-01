import { useState } from "react";
import { ui } from "../../../core/ui-state.js";
import { bilingual } from "../../../core/formatting.js";
import { t } from "../../../core/translations.js";
import { closeModal } from "../../store";
import type { UiModal } from "../../types";
import { PluginHeading, PluginOverlay } from "./PluginOverlay";
import { installPlugin, pickPluginPath, postPlugin, revealPlugin, usePluginTask, type PluginPreview } from "./plugin-actions";

export function PluginImportModal({ modal }: { modal: UiModal }) {
  const [path, setPath] = useState("");
  const { saving, error, run } = usePluginTask();

  const onPick = (kind: "folder" | "zip") => {
    void run(async () => {
      const picked = await pickPluginPath(kind);
      if (picked && (ui.modal || null) === modal) setPath(picked);
    });
  };

  const onInstall = () => {
    void run(async () => {
      const target = path.trim();
      if (!target) throw new Error(bilingual("请选择文件夹或 .zip 文件", "Choose a folder or .zip file"));
      const preview = await postPlugin<PluginPreview>("/api/plugins/preview", { path: target });
      if ((ui.modal || null) !== modal) return;
      if (preview.requiresSpecialConfirmation) {
        revealPlugin("permission", { preview });
        return;
      }
      await installPlugin(preview);
      if ((ui.modal || null) === modal) closeModal();
    });
  };

  return (
    <PluginOverlay label={t("pluginsImport")} formKey={modal.key}>
      <PluginHeading title={t("pluginsImport")} />
      <div>
        {bilingual(
          "选择插件文件夹或 .zip 压缩包。文件夹支持一键同步。",
          "Pick a local plugin folder or .zip package. Folders support one-click sync.",
        )}
      </div>
      <input
        className="input mono"
        id="plugin-path"
        value={path}
        placeholder={t("pluginsPath")}
        aria-label={t("pluginsPath")}
        onChange={(event) => setPath(event.target.value)}
      />
      <div className="plugin-controls">
        <button type="button" className="btn" disabled={saving} onClick={() => onPick("folder")}>
          {t("pluginsChooseFolder")}
        </button>
        <button type="button" className="btn" disabled={saving} onClick={() => onPick("zip")}>
          {t("pluginsChooseZip")}
        </button>
        <button type="button" className="btn primary" disabled={saving} onClick={onInstall}>
          {bilingual("导入", "Import")}
        </button>
      </div>
      {error ? <div className="plugin-error" role="alert">{error}</div> : null}
    </PluginOverlay>
  );
}
