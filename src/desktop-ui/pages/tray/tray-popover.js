import { iconSvg } from "../../core/icons.js";
import { bilingual, esc, fmtElapsedSec, roleName } from "../../core/formatting.js";
import { shortEngineLabel } from "../../core/model-catalog.js";
import { queueQuotaItems } from "../../core/quota-store.js";
import { renderQuotaMarkCell } from "../../core/queue-quota.js";
import { hideTooltipPortal } from "../../core/tooltip-portal.js";
import { api, initializeUiToken, loadPreferences } from "../../core/ui-runtime.js";
import { setState, state, ui } from "../../core/ui-state.js";

/**
 * #25 / INTERACTIONS 模块 8 — the single-click Windows tray popover.
 *
 * The console document doubles as the popover when it is opened with `?view=tray-popover`:
 * a compact card with the master switch, the live queue quota, the running-task count and
 * the two footer actions. It never shows the gateway address.
 *
 * This view deliberately bypasses the console's shared render scheduler: it owns `#root`
 * for the lifetime of the popover window.
 */
const POLL_MS = 15_000;
const POPOVER_WIDTH = 360;
const L = bilingual;

let hint = "";
/** Last height pushed to the native popover window; avoids redundant resize round-trips. */
let fittedHeight = 0;

/** Compact `角色 · 短标题 · 引擎 · 耗时` row; only the first three live tasks are shown. */
function renderTaskRow(job) {
  const title = String(job.title || "").trim() || L("未命名任务", "Untitled job");
  const short = title.length > 22 ? `${[...title].slice(0, 22).join("")}…` : title;
  const elapsed = fmtElapsedSec(job.elapsedSec).replace(".0s", "s");
  return `<div class="tray-task" title="${esc(`${roleName(job.role)} · ${title}`)}">
    <span class="tray-task-dot"></span>
    <span class="tray-task-text">
      <strong>${esc(roleName(job.role))}</strong>
      <span class="tray-task-sep">·</span>
      <span class="tray-task-title">${esc(short)}</span>
      <span class="tray-task-sep">·</span>
      <span class="tray-task-engine">${esc(shortEngineLabel(job.engine) || job.engine || "—")}</span>
    </span>
    <span class="tray-task-time">${esc(elapsed)}</span>
  </div>`;
}

function isTauriShell() {
  return typeof window !== "undefined" && Boolean(window.__TAURI__ || window.__TAURI_INTERNALS__);
}

/**
 * #31 — shrink/grow the native popover to its real content height.
 *
 * The CSS no longer reserves 520px, so the card is exactly as tall as its blocks. Tauri's window
 * plugin performs the resize (capability `core:window:allow-set-size` + the localhost remote
 * capability); the Rust `WindowEvent::Resized` hook re-anchors the window above the tray icon.
 * Plain browsers have no internals, so this degrades to the normal in-page preview.
 */
function fitNativeWindow(root) {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : null;
  const popover = root?.querySelector?.(".tray-popover");
  if (!internals?.invoke || !popover) return;
  const height = Math.ceil(popover.getBoundingClientRect().height);
  if (!height || Math.abs(height - fittedHeight) < 1) return;
  fittedHeight = height;
  const label = internals.metadata?.currentWindow?.label || "tray-popover";
  void internals
    .invoke("plugin:window|set_size", { label, value: { Logical: { width: POPOVER_WIDTH, height } } })
    .catch(() => { /* older shells without window permissions keep the CSS-sized card */ });
}

/** Same tray URL plus a `trayAction` marker; Tauri's on_navigation intercepts it. */
function trayActionUrl(action) {
  const url = new URL(window.location.href);
  url.searchParams.set("trayAction", action);
  return url.toString();
}

function renderTray(root) {
  const items = queueQuotaItems();
  const runningJobs = Array.isArray(state?.activeJobs) ? state.activeJobs : [];
  const running = state?.activeCount ?? runningJobs.length;
  const tasks = runningJobs.slice(0, 3);
  const on = ui.masterUpdate ?? Boolean(state?.settings?.enabled);
  const locked = !state || ui.masterUpdate != null || Boolean(ui.quotaError);
  const quotaBody = ui.quotaError
    ? `<div class="tray-empty">${esc(ui.quotaError)} <button class="btn xs" data-action="tray-retry">${esc(L("重试", "Retry"))}</button></div>`
    : ui.quotaItems === null
    ? `<div class="tray-empty">${esc(ui.quotaLoading ? L("读取中…", "Reading…") : L("尚未读取额度", "Quota not read yet"))}</div>`
    : items.length
        ? `<div class="tray-quota-grid">${items.map(renderQuotaMarkCell).join("")}</div>`
        : `<div class="tray-empty">${esc(L("队列中暂无额度来源", "No quota source in the queue"))}</div>`;

  root.innerHTML = `<div class="tray-popover" role="dialog" aria-label="A.stand">
    <header class="tray-head">
      ${iconSvg("brand", 18)}
      <strong>A.stand</strong>
      <div class="spacer"></div>
      <span class="tray-master-label">${esc(L("全局调度", "Global dispatch"))}</span>
      <button class="switch sm ${on ? "on" : ""}" data-action="tray-toggle-master" role="switch"
        aria-checked="${on}" aria-label="${esc(L("全局调度", "Global dispatch"))}" ${locked ? "disabled" : ""}></button>
    </header>
    <section class="tray-section">
      <div class="tray-section-title">${esc(L("队列实时额度", "Queue Quota"))}</div>
      ${quotaBody}
    </section>
    <section class="tray-section tray-running">
      <div class="tray-running-head">
        <span>${esc(L(`运行中任务 (${running})`, `Running tasks (${running})`))}</span>
      </div>
      ${!state ? `<div class="tray-empty">${esc(hint || L("读取中…", "Reading…"))}</div>` : tasks.length
        ? `<div class="tray-task-list">${tasks.map(renderTaskRow).join("")}</div>`
        : `<div class="tray-empty">${esc(L("当前没有运行中的任务", "No running tasks"))}</div>`}
      ${running > tasks.length ? `<div class="tray-task-more">${esc(L(`另有 ${running - tasks.length} 个任务`, `${running - tasks.length} more tasks`))}</div>` : ""}
    </section>
    ${hint ? `<p class="tray-hint" role="status">${esc(hint)}</p>` : ""}
    <footer class="tray-foot">
      <button class="btn sm" data-action="tray-open-console">${esc(L("打开控制台", "Open console"))}</button>
      <div class="spacer"></div>
      <button class="btn sm danger" data-action="tray-quit">${esc(L("退出 A.stand", "Quit A.stand"))}</button>
    </footer>
  </div>`;
}

async function loadState() {
  try {
    const data = await api("/api/tray-summary");
    const next = data?.settings ? data : data?.state?.settings ? data.state : null;
    if (!next) throw new Error(L("摘要读取失败", "Summary unavailable"));
    setState(next);
    ui.quotaItems = data.quotaItems || [];
    ui.quotaError = "";
    hint = "";
  } catch (error) {
    hint = error.message;
    ui.quotaError = hint;
  } finally { ui.quotaLoading = false; }
}

export async function bootTrayPopover({ root }) {
  if (!root) return;
  ui.trayMode = true;
  initializeUiToken();
  const tauri = isTauriShell();
  let nativeQuitRequested = false;
  // Set before the first paint so the browser-preview min-height rule never leaks into Tauri.
  document.documentElement.dataset.shell = tauri ? "tauri" : "browser";
  const paint = () => {
    renderTray(root);
    if (tauri) requestAnimationFrame(() => fitNativeWindow(root));
  };
  // A hidden WebView can outlive a change to the console's theme or privacy setting.
  window.addEventListener("storage", () => {
    const { theme, privacyMask } = ui;
    loadPreferences();
    if (theme === ui.theme && privacyMask === ui.privacyMask) return;
    hideTooltipPortal();
    document.documentElement.dataset.theme = ui.theme;
    paint();
  });
  ui.quotaLoading = true;
  paint();

  document.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    switch (target.dataset.action) {
      case "tray-retry": await loadState(); paint(); return;
      case "tray-toggle-master": {
        if (!state || ui.masterUpdate != null) return;
        const next = !state.settings.enabled;
        ui.masterUpdate = next;
        paint();
        try {
          const res = await api("/api/settings", { method: "POST", body: { enabled: next } });
          const payload = res?.state?.settings ? { ...state, settings: res.state.settings } : null;
          if (payload) setState(payload);
          else if (state?.settings) state.settings.enabled = next;
        } catch (err) {
          hint = err?.message || String(err || "");
        } finally {
          ui.masterUpdate = null;
          paint();
        }
        return;
      }
      case "tray-open-console": {
        if (isTauriShell()) {
          // The desktop shell intercepts this marker and opens/reveals the main console window.
          window.location.assign(trayActionUrl("open-console"));
          return;
        }
        // Plain browser preview: the console is the same document without the popover view.
        const url = new URL(window.location.href);
        url.searchParams.delete("view");
        url.searchParams.delete("trayAction");
        window.location.assign(url.toString());
        return;
      }
      case "tray-quit": {
        if (tauri) {
          if (nativeQuitRequested) return;
          nativeQuitRequested = true;
          target.disabled = true;
          // Only the authenticated native popover navigation handler can exit the shell.
          // A daemon POST here would stop serving while leaving the tray and window alive.
          window.location.assign(trayActionUrl("quit"));
          return;
        }
        hint = L(
          "当前为浏览器预览，请在桌面托盘中选择退出 A.stand。",
          "Browser preview cannot quit A.stand. Use the desktop tray menu."
        );
        paint();
        return;
      }
      default:
        return;
    }
  });

  await loadState();
  paint();
  // The daemon owns the quota cadence; the popover only re-reads on its own low-frequency tick.
  const timer = setInterval(() => {
    if (document.hidden) return;
    void loadState().then(paint);
  }, POLL_MS);
  window.addEventListener("pagehide", () => clearInterval(timer));
}
