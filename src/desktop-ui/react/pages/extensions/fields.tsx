import type { ReactNode } from "react";
import { bilingual } from "../../../core/formatting.js";
import { roleLabel, type ExtensionRecord } from "./shared";

export function RoleBadges({ item }: { item: ExtensionRecord }) {
  const roles = Array.isArray(item.roles) ? item.roles : [];
  if (!roles.length || (roles.includes("oracle") && roles.includes("hephaestus"))) {
    return <span className="tag plain ext-role">{bilingual("通用", "General")}</span>;
  }
  return (
    <>
      {roles.map((role) => (
        <span key={role} className={`tag ${role === "oracle" ? "blue" : "violet"} ext-role`}>
          {roleLabel(role)}
        </span>
      ))}
    </>
  );
}

export function MountBadge({ item }: { item: ExtensionRecord }) {
  if (item.kind === "mcp") {
    return <span className="tag plain mono ext-mount">{item.transport === "stdio" ? "stdio" : "HTTP"}</span>;
  }
  const inject = item.mountMode !== "path_index";
  const hint = inject
    ? bilingual("Turn 1 常驻注入", "Injected on Turn 1")
    : bilingual("按需读取托管副本", "Read the hosted copy on demand");
  return (
    <span className="tag plain ext-mount" title={hint}>
      {inject ? bilingual("常驻注入", "Inject") : bilingual("按需读路径", "Path index")}
    </span>
  );
}

export function RoleChips({ roles, onToggle, disabled = false }: { roles: string[]; onToggle: (role: string) => void; disabled?: boolean }) {
  const chip = (role: string, zh: string, en: string) => {
    const on = roles.includes(role);
    return (
      <button
        type="button"
        className={`ext-chip ${on ? "on" : ""}`.trim()}
        aria-pressed={on}
        disabled={disabled}
        onClick={() => onToggle(role)}
      >
        {bilingual(zh, en)}
      </button>
    );
  };
  return (
    <div className="ext-chip-row">
      {chip("oracle", "白泽", "Oracle")}
      {chip("hephaestus", "祝融", "Hephaestus")}
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label className="field-label">{label}</label>
      {children}
      {hint ? <div className="field-hint">{hint}</div> : null}
    </div>
  );
}
