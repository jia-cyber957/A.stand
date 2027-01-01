import type { ReactNode } from "react";

export interface SegOption<T extends string = string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

interface SegControlProps<T extends string = string> {
  options: SegOption<T>[];
  value: T;
  onChange: (value: T) => void;
  block?: boolean;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
}

/** Generic `.seg` / `.seg-btn` segmented button control. */
export function SegControl<T extends string = string>({ options, value, onChange, block = false, ariaLabel, className = "", disabled = false }: SegControlProps<T>) {
  return (
    <div className={`seg ${block ? "block" : ""} ${className}`.trim()} role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            className={`seg-btn ${active ? "active" : ""}`}
            aria-pressed={active}
            disabled={disabled || opt.disabled}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
