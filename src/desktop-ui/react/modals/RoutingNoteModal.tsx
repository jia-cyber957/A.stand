import { useRef, useState } from "react";
import { saveSettings } from "../../core/ui-runtime.js";
import { state, ui } from "../../core/ui-state.js";
import { t } from "../../core/translations.js";
import { bilingual } from "../../core/formatting.js";
import { ModalShell } from "../components/ModalShell";
import { closeModal, notifyStore } from "../store";
import type { UiModal } from "../types";

/** Temporary routing note: max 200 chars, IME-safe, optimistic revision guard, save & delete. */
export function RoutingNoteModal({ modal }: { modal: UiModal }) {
  const [draft, setDraft] = useState(() => String(modal.draft ?? state?.settings?.temporaryNote ?? "").slice(0, 200));
  const [revision, setRevision] = useState<number>(modal.revision ?? state?.settings?.strategyRevision ?? 0);
  const [busy, setBusy] = useState(false);
  const composing = useRef(false);

  const persist = async (text: string) => {
    if (busy) return;
    setBusy(true);
    ui.routingBusy = true;
    try {
      const ok = await saveSettings({ temporaryNote: text, expectedStrategyRevision: revision });
      if (ok) closeModal();
      else setRevision(state?.settings?.strategyRevision ?? revision);
    } finally {
      ui.routingBusy = false;
      setBusy(false);
      notifyStore();
    }
  };

  return (
    <ModalShell
      title={bilingual("临时调度小纸条", "Temporary note")}
      variant="narrow"
      onClose={() => { if (!busy) closeModal(); }}
      footer={
        <>
          {state?.settings?.temporaryNote ? (
            <button type="button" className="btn danger" disabled={busy} onClick={() => void persist("")}>{t("delete")}</button>
          ) : null}
          <div className="spacer" />
          <button type="button" className="btn" disabled={busy} onClick={() => closeModal()}>{t("cancel")}</button>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void persist(draft.trim())}>{bilingual("保存生效", "Save")}</button>
        </>
      }
    >
      <div onKeyDownCapture={(event) => {
        // Never let Enter/Escape dismiss or submit while an IME candidate window is open.
        if (composing.current || event.nativeEvent.isComposing) {
          if (event.key === "Escape") event.stopPropagation();
        }
      }}>
        <textarea
          className="textarea"
          rows={5}
          maxLength={200}
          value={draft}
          disabled={busy}
          autoComplete="off"
          placeholder={bilingual("例如：本轮优先安排 T2 模型", "One scheduling preference…")}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; setDraft((prev) => prev.slice(0, 200)); }}
          onChange={(e) => setDraft(e.target.value.slice(0, 200))}
        />
        <div className="field-hint mono" style={{ textAlign: "right", marginTop: 6 }}>{draft.length}/200</div>
      </div>
    </ModalShell>
  );
}
