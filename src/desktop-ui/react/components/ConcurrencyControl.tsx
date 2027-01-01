import { useEffect, useState } from "react";
import { t } from "../../core/translations.js";

const PRESETS = [1, 2, 3, 4, 6] as const;

export function clampEntryConcurrency(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(16, Math.round(n)));
}

/** Pure-number concurrency badge (no ×, no 独/默). */
export function ConcurrencyPill({ value, label, onClick }: { value: number; label?: string; onClick?: (anchor: HTMLButtonElement) => void }) {
  const text = label || t("entryConcurrencyTip");
  return (
    <button type="button" className="conc-pill" title={text} aria-label={`${text}: ${value}`} onClick={(e) => onClick?.(e.currentTarget)}>
      {clampEntryConcurrency(value)}
    </button>
  );
}

interface ConcurrencyPopoverProps {
  open: boolean;
  anchor?: HTMLElement | null;
  modelName?: string;
  value: number;
  defaultValue: number;
  onSelect: (next: number) => void;
  onClose: () => void;
}

/** 224px anchored popover: 1 2 3 4 6 presets + custom 1–16 input + 恢复默认. */
export function ConcurrencyPopover({ open, anchor, modelName, value, defaultValue, onSelect, onClose }: ConcurrencyPopoverProps) {
  const [custom, setCustom] = useState(String(clampEntryConcurrency(value)));
  const [pos, setPos] = useState({ left: 8, top: 8 });

  useEffect(() => { setCustom(String(clampEntryConcurrency(value))); }, [value, open]);
  useEffect(() => {
    if (!open) return;
    const rect = anchor?.getBoundingClientRect?.();
    const vw = window.innerWidth || 800;
    const vh = window.innerHeight || 600;
    const left = Math.min(Math.max(8, rect ? rect.left : 8), Math.max(8, vw - 232));
    const below = (rect?.bottom ?? 8) + 4;
    const top = below + 118 <= vh ? below : Math.max(8, (rect?.top ?? below) - 122);
    setPos({ left, top });
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.isComposing) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, anchor, onClose]);

  if (!open) return null;
  const current = clampEntryConcurrency(value);
  return (
    <div className="conc-pop open" style={{ left: pos.left, top: pos.top }} role="dialog" aria-label={modelName || t("defaultEntryConcurrency")}>
      <div className="conc-pop-title">{modelName || t("defaultEntryConcurrency")}</div>
      <div className="seg-row" role="group" aria-label={t("defaultEntryConcurrency")}>
        {PRESETS.map((n) => (
          <button key={n} type="button" className={`seg-btn ${current === n ? "active" : ""}`} aria-pressed={current === n} onClick={() => onSelect(n)}>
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
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSelect(clampEntryConcurrency(custom));
            }
          }}
        />
        <button type="button" className="btn" onClick={() => onSelect(clampEntryConcurrency(defaultValue))}>{t("resetDefault")}</button>
      </div>
    </div>
  );
}
