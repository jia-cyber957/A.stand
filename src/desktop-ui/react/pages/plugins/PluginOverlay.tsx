import { useEffect } from "react";
import type { ReactNode } from "react";
import { bilingual } from "../../../core/formatting.js";
import { closeModal } from "../../store";

interface PluginOverlayProps {
  drawer?: boolean;
  label: string;
  formKey?: string | number;
  children: ReactNode;
}

/** Plugin overlay shell with local Escape + backdrop close (keeps plugin drawer sizing). */
export function PluginOverlay({ drawer = false, label, formKey, children }: PluginOverlayProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      closeModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
      className={`overlay plugin-overlay${drawer ? " drawer" : ""}`}
      onClick={(event) => { if (event.target === event.currentTarget) closeModal(); }}
    >
      <section
        className={drawer ? "plugin-drawer modal-body drawer-panel" : "modal narrow plugin-modal"}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-plugin-form={formKey != null ? String(formKey) : undefined}
      >
        {children}
      </section>
    </div>
  );
}

export function PluginHeading({ title, sub, onClose }: { title: ReactNode; sub?: string; onClose?: () => void }) {
  return (
    <div className="plugin-heading">
      <div>
        <strong>{title}</strong>
        {sub ? <div className="plugin-desc">{sub}</div> : null}
      </div>
      <button type="button" className="btn xs" onClick={() => { if (onClose) onClose(); else closeModal(); }}>
        {bilingual("关闭", "Close")}
      </button>
    </div>
  );
}

export function PluginShield({ warn }: { warn: boolean }) {
  return (
    <span className={`plugin-icon${warn ? " warn" : ""}`} aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        {warn ? (
          <>
            <path d="M12 8v4" />
            <path d="M12 16h.01" />
          </>
        ) : (
          <path d="m9 12 2 2 4-4" />
        )}
      </svg>
    </span>
  );
}

export function PluginDetail({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="plugin-kv">
      <span>{label}</span>
      <span className={mono ? "mono" : undefined}>{value}</span>
    </div>
  );
}
