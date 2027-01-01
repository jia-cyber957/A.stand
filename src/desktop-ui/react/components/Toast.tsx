import { ui } from "../../core/ui-state.js";
import { Icon } from "./Icon";

/** Transient status toast bound to `ui.toast` / `ui.toastKind`. */
export function Toast() {
  if (!ui.toast) return null;
  const isError = ui.toastKind === "error";
  return (
    <div className={`toast ${isError ? "error" : ""}`.trim()} role="status" aria-live="polite">
      <Icon name={isError ? "alert" : "checkCircle"} />
      <span>{ui.toast}</span>
    </div>
  );
}
