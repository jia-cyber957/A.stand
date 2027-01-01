import { t } from "../../core/translations.js";
import { showError } from "../../core/ui-runtime.js";
import { ModalShell } from "../components/ModalShell";
import { closeModal } from "../store";
import type { UiModal } from "../types";

/** Generic confirmation dialog; executes `modal.run` once after closing. */
export function ConfirmModal({ modal }: { modal: UiModal }) {
  const runConfirmed = () => {
    const run = modal.run;
    closeModal();
    if (typeof run === "function") Promise.resolve().then(run).catch((err) => showError("", err));
  };
  return (
    <ModalShell
      title={modal.title || t("confirm")}
      variant="narrow"
      footer={
        <>
          <div className="spacer" />
          <button type="button" className="btn" onClick={() => closeModal()}>{t("cancel")}</button>
          <button type="button" className={`btn ${modal.danger ? "danger" : "primary"}`} onClick={runConfirmed}>{modal.confirmLabel || t("confirm")}</button>
        </>
      }
    >
      <p style={{ fontSize: 12, color: "var(--ink-2)", lineHeight: 1.6 }}>{modal.message}</p>
    </ModalShell>
  );
}
