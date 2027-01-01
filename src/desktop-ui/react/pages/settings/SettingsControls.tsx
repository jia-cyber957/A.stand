import { useEffect, useRef, useState } from "react";
import { Switch } from "../../components/Switch";
import { t } from "../../../core/translations.js";
import { state, saveSettings, notifyStore, runSettingsAction } from "./settings-headless";

interface NumberRowProps {
  settingKey: string;
  title: string;
  desc: string;
  min: number;
  max: number;
  presets: number[];
  fallback?: number;
  formatLabel?: (n: number) => string;
  hw?: { recommended?: number; cpus?: number; totalMemGb?: number } | null;
}

export function NumberSettingRow({ settingKey, title, desc, min, max, presets, fallback, formatLabel, hw }: NumberRowProps) {
  const raw = Number(state?.settings?.[settingKey]);
  const value = Number.isFinite(raw) ? raw : (fallback ?? min);
  const [draft, setDraft] = useState(String(value));
  const focusedRef = useRef(false);
  const lastCommitRef = useRef<{ val: number; at: number }>({ val: NaN, at: 0 });

  useEffect(() => {
    if (!focusedRef.current) setDraft(String(value));
  }, [value]);

  const commit = (rawText = draft) => {
    const parsed = Number(rawText);
    if (!rawText.trim() || !Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const clamped = Math.max(min, Math.min(max, Math.round(parsed)));
    setDraft(String(clamped));
    if (clamped === value) return;
    const now = Date.now();
    if (lastCommitRef.current.val === clamped && now - lastCommitRef.current.at < 400) return;
    lastCommitRef.current = { val: clamped, at: now };
    void Promise.resolve(saveSettings({ [settingKey]: clamped })).then(() => notifyStore());
  };

  const label = (n: number) => formatLabel ? formatLabel(n) : String(n);
  const rec = hw?.recommended;

  return (
    <div className="setting-item" data-setting-row={settingKey}>
      <div className="setting-meta">
        <div className="setting-title-row">
          <div className="setting-title">{title}</div>
          {rec != null ? (
            <>
              <span className="tag plain setting-hw-rec" title={`${hw?.cpus ?? "—"} 核 · ${hw?.totalMemGb ?? "—"} GB`}>
                {t("hwRecommendation", rec)}
              </span>
              <button
                type="button"
                className="btn xs setting-hw-btn"
                data-redetect-concurrency="1"
                onClick={() => void runSettingsAction("redetect-concurrency")}
              >
                {t("hwRedetect")}
              </button>
            </>
          ) : null}
        </div>
        <div className="setting-desc">{desc}</div>
        {rec != null && value > rec ? <div className="setting-warn-hint">{t("hwOverHint", value, rec)}</div> : null}
      </div>
      <div className="setting-number-controls">
        <div className="seg" role="group" aria-label={title}>
          {presets.map((n) => (
            <button
              key={n}
              type="button"
              className={`seg-btn ${value === n ? "active" : ""}`}
              data-setting-preset={settingKey}
              data-value={n}
              aria-pressed={value === n}
              onClick={() => {
                setDraft(String(n));
                lastCommitRef.current = { val: n, at: Date.now() };
                void Promise.resolve(saveSettings({ [settingKey]: n })).then(() => notifyStore());
              }}
            >
              {label(n)}
            </button>
          ))}
        </div>
        <input
          className="setting-number"
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          data-setting-number={settingKey}
          aria-label={`${title} · ${t("customNumber")}`}
          value={draft}
          onFocus={() => { focusedRef.current = true; }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { focusedRef.current = false; commit(); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              commit(e.currentTarget.value);
              e.currentTarget.blur();
            }
          }}
        />
      </div>
    </div>
  );
}

interface BoolRowProps {
  settingKey?: string;
  title: string;
  desc: string;
  checked: boolean;
  onToggle: (next: boolean) => void;
  disabled?: boolean;
}

export function BoolSettingRow({ settingKey, title, desc, checked, onToggle, disabled }: BoolRowProps) {
  return (
    <div className="setting-item" data-setting-bool-row={settingKey || title}>
      <div className="setting-meta">
        <div className="setting-title">{title}</div>
        <div className="setting-desc">{desc}</div>
      </div>
      <span data-setting-switch={settingKey || undefined} style={{ display: "inline-flex" }}>
        <Switch sm checked={checked} label={title} disabled={disabled} onChange={onToggle} />
      </span>
    </div>
  );
}
