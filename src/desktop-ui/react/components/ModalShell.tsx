import { useEffect } from "react";
import type { ReactNode } from "react";
import { t } from "../../core/translations.js";
import { Icon } from "./Icon";
import { closeModal } from "../store";

interface ModalShellProps {
  title: ReactNode;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  variant?: "default" | "wide" | "narrow" | "drawer";
  className?: string;
  role?: "dialog" | "alertdialog";
  labelledBy?: string;
  onClose?: () => void;
}

/** Shared `.overlay` modal/drawer shell with backdrop-click and Escape close. */
export function ModalShell({ title, subtitle, children, footer, variant = "default", className = "", role = "dialog", labelledBy, onClose }: ModalShellProps) {
  const handleClose = () => { if (onClose) onClose(); else closeModal(); };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const modalClass = variant === "drawer"
    ? `modal drawer ${className}`.trim()
    : `modal ${variant === "wide" ? "wide" : variant === "narrow" ? "narrow" : ""} ${className}`.trim();

  return (
    <div
      className={`overlay ${variant === "drawer" ? "drawer" : ""}`.trim()}
      onClick={(event) => { if (event.target === event.currentTarget) handleClose(); }}
    >
      <div className={modalClass} role={role} aria-modal="true" aria-label={typeof title === "string" ? title : undefined} aria-labelledby={labelledBy}>
        <div className="modal-head">
          <div className="modal-head-main">
            <div className="modal-title" id={labelledBy}>{title}</div>
            {subtitle ? <div className="modal-sub">{subtitle}</div> : null}
          </div>
          <button type="button" className="icon-btn sm plain" onClick={handleClose} aria-label={t("close")}>
            <Icon name="close" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}
