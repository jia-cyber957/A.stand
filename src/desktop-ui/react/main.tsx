import { createRoot } from "react-dom/client";
import "./styles/react-overrides.css";
import { applyTheme, initializeUiToken, loadPreferences } from "../core/ui-runtime.js";
import { installTooltipPortal } from "../core/tooltip-portal.js";
import { ui } from "../core/ui-state.js";
import { t } from "../core/translations.js";
import { App } from "./App";
import { TrayPopover } from "./tray/TrayPopover";
import { markReactMounted } from "./store";

function bootReact() {
  loadPreferences();
  const isTray = new URLSearchParams(window.location.search).get("view") === "tray-popover";
  if (isTray) ui.trayMode = true;
  initializeUiToken();
  applyTheme();
  installTooltipPortal();

  const container = document.getElementById("root");
  if (!container) throw new Error("Missing #root container");
  const root = createRoot(container);
  if (isTray) root.render(<TrayPopover />);
  else root.render(<App />);
  markReactMounted();
}

try {
  bootReact();
} catch (err: any) {
  ui.fatal = `${t("fatalTitle")}: ${err?.message || String(err)}`;
  const container = document.getElementById("root");
  if (container) container.textContent = ui.fatal;
  throw err;
}
