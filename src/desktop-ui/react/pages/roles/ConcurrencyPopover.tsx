import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../core/translations.js";
import { clampEntryConcurrency } from "../../components/ConcurrencyControl";
import { saveEntryConcurrency } from "./role-headless";
import { notifyStore } from "../../store";

const PRESETS = [1, 2, 3, 4, 6] as const;

export interface ConcTarget {
  canonicalKey: string;
  modelName: string;
  value: number;
  anchor: HTMLButtonElement;
}

interface Props {
  target: ConcTarget | null;
  onClose: () => void;
}

export function RoleConcurrencyPopover({ target, onClose }: Props) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const doneRef = useRef(false);
  const [custom, setCustom] = useState("");
  const [pos, setPos] = useState({ left: 8, top: 8 });

  useEffect(() => {
    doneRef.current = false;
    setCustom(target ? String(clampEntryConcurrency(target.value)) : "");
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const place = () => {
      const rect = target.anchor.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const left = Math.min(Math.max(10, rect.right - 224), Math.max(10, vw - 236));
      const below = rect.bottom + 6;
      const top = below + 124 <= vh ? below : Math.max(10, rect.top - 126);
      setPos({ left, top });
    };
    place();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (!node) return;
      if (popRef.current?.contains(node) || target.anchor.contains(node)) return;
      onClose();
    };
    window.addEventListener("resize", place);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("resize", place);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [target, onClose]);

  const applyValue = useCallback((next: number | null) => {
    if (!target || doneRef.current) return;
    doneRef.current = true;
    onClose();
    void saveEntryConcurrency(target.canonicalKey, next).then(() => notifyStore());
  }, [target, onClose]);

  const commitCustom = useCallback(() => {
    if (!target || doneRef.current) return;
    const raw = custom.trim();
    if (!raw) return;
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    applyValue(clampEntryConcurrency(n));
  }, [target, custom, applyValue]);

  if (!target) return null;

  return createPortal(
    <div
      ref={popRef}
      className="conc-pop open"
      style={{ left: pos.left, top: pos.top }}
      role="dialog"
      aria-label={t("defaultEntryConcurrency")}
      data-conc-key={target.canonicalKey}
    >
      <div className="conc-pop-title" title={target.modelName}>{target.modelName || t("defaultEntryConcurrency")}</div>
      <div className="seg-row" role="group" aria-label={t("defaultEntryConcurrency")}>
        {PRESETS.map((n) => (
          <button
            key={n}
            type="button"
            className={`seg-btn ${clampEntryConcurrency(target.value) === n ? "active" : ""}`}
            aria-pressed={clampEntryConcurrency(target.value) === n}
            data-conc-preset={n}
            onClick={() => applyValue(n)}
          >
            {n}
          </button>
        ))}
      </div>
      <div className="conc-pop-custom">
        <input
          className="input mono"
          type="number"
          min={1}
          max={16}
          placeholder="1-16"
          aria-label={t("defaultEntryConcurrency")}
          data-conc-custom="1"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              commitCustom();
            }
          }}
          onBlur={(e) => {
            if (e.relatedTarget && popRef.current?.contains(e.relatedTarget)) return;
            commitCustom();
          }}
        />
        <button type="button" className="btn" data-conc-reset="1" onClick={() => applyValue(null)}>
          {t("resetDefault")}
        </button>
      </div>
    </div>,
    document.body,
  );
}
