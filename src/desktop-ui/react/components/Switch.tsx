interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  sm?: boolean;
  label?: string;
  title?: string;
  className?: string;
}

/** Accessible `.switch` toggle using the high-contrast light/dark switch styles. */
export function Switch({ checked, onChange, disabled = false, sm = false, label, title, className = "" }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title || label}
      disabled={disabled}
      className={`switch ${sm ? "sm" : ""} ${checked ? "on" : ""} ${className}`.trim()}
      onClick={(event) => { event.stopPropagation(); onChange(!checked); }}
    />
  );
}
