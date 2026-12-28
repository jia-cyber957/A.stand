/**
 * A.stand v2 — "技能与扩展" (Skills, Subagent MCP & Templates) page + modals.
 *
 * Self-contained Magpie view: it owns tab/search/collapse/draft state and renders
 * through a small host bridge (esc / api / iconSvg / scheduleRender / modals), so
 * app.js only wires routing + event delegation. All dynamic text goes through
 * `esc()`; there are zero inline handlers (everything is data-action driven).
 *
 * Rendering lives in this folder: shared.js, page.js, editor-modal.js and
 * import-modal.js (batch scan + checklist).
 */

import { renderEditorModal } from "./editor-modal.js";
import { emptyScan, renderImportModal, selectedRows } from "./import-modal.js";
import { renderPage } from "./page.js";
import { createShared, KIND_TABS } from "./shared.js";
import { ui } from "../../core/ui-state.js";

const SCAN_DEBOUNCE_MS = 450;

export function createExtensionsView(host) {
  const { api, scheduleRender, openModal, closeModal, showToast } = host;
  const shared = createShared(host);
  const { L, items } = shared;
  const view = { tab: "skill", search: "", showDisabled: false, saving: false, error: "", picking: false };
  let draft = null;
  let scanTimer = null;
  let scanSeq = 0;

  function isCurrentScan(seq) {
    return seq === scanSeq && Boolean(draft?.scan)
      && ui.modal?.type === "extension" && ui.modal.mode === "import";
  }

  function clearScanTimer() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = null;
  }

  function renderModal(modal) {
    if (!draft) return "";
    return modal.mode === "import"
      ? renderImportModal(shared, view, draft)
      : renderEditorModal(shared, view, draft);
  }

  function openEditor(item) {
    clearScanTimer();
    scanSeq++;
    view.error = "";
    draft = item
      ? { ...item, roles: [...(item.roles || [])], args: [...(item.args || [])], envKeys: [...(item.envKeys || [])] }
      : {
          kind: view.tab,
          name: "",
          description: "",
          roles: ["oracle", "hephaestus"],
          mountMode: "inject",
          sourcePath: "",
          content: "",
          transport: "http",
          url: "",
          command: "",
          args: [],
          envKeys: [],
        };
    openModal({ type: "extension", mode: item ? "edit" : "new" });
  }

  function openImport() {
    clearScanTimer();
    scanSeq++;
    view.error = "";
    draft = {
      kind: "skill",
      roles: ["oracle", "hephaestus"],
      mountMode: "auto",
      importPath: "",
      scan: emptyScan(),
    };
    openModal({ type: "extension", mode: "import" });
  }

  function toggleRole(role) {
    if (!draft) return;
    const roles = new Set(draft.roles || []);
    if (roles.has(role)) roles.delete(role);
    else roles.add(role);
    draft.roles = roles.size ? [...roles] : [role];
    scheduleRender();
  }

  function normalizeBody() {
    const body = { kind: draft.kind, name: draft.name, description: draft.description, roles: draft.roles };
    if (draft.kind === "mcp") {
      Object.assign(body, {
        transport: draft.transport,
        url: draft.url,
        command: draft.command,
        args: String(draft.args || "").split(/\s+/).filter(Boolean),
        envKeys: String(draft.envKeys || "").split(/[\s,]+/).filter(Boolean),
      });
    } else {
      Object.assign(body, { mountMode: draft.mountMode, sourcePath: draft.sourcePath, content: draft.content });
    }
    return body;
  }

  async function run(task, done) {
    view.saving = true;
    view.error = "";
    scheduleRender();
    try {
      const result = await task();
      view.saving = false;
      draft = null;
      clearScanTimer();
      closeModal();
      host.refresh?.();
      showToast(typeof done === "function" ? done(result) : done);
    } catch (err) {
      view.saving = false;
      view.error = err?.message || String(err);
      scheduleRender();
    }
  }

  const save = () =>
    run(
      () =>
        draft.id
          ? api(`/api/extensions/${encodeURIComponent(draft.id)}`, { method: "PATCH", body: normalizeBody() })
          : api("/api/extensions", { method: "POST", body: normalizeBody() }),
      L("已保存", "Saved")
    );

  async function runScan() {
    const seq = ++scanSeq;
    if (!isCurrentScan(seq)) return;
    const target = String(draft.importPath || "").trim();
    if (!target) {
      draft.scan = { ...emptyScan(), error: L("请先选择或粘贴路径。", "Pick or paste a path first.") };
      scheduleRender();
      return;
    }
    draft.scan = { ...emptyScan(), loading: true, scannedPath: target };
    scheduleRender();
    try {
      const res = await api("/api/extensions/scan-local", { method: "POST", body: { path: target } });
      if (!isCurrentScan(seq)) return;
      const rows = (res.items || []).map((row) => ({ ...row, selected: !row.alreadyExists }));
      draft.scan = {
        loading: false,
        error: "",
        empty: rows.length === 0,
        items: rows,
        scannedPath: target,
        truncated: Boolean(res.truncated),
      };
    } catch (err) {
      if (!isCurrentScan(seq)) return;
      const empty = Number(err?.status) === 404;
      draft.scan = {
        loading: false,
        error: empty ? "" : err?.message || String(err),
        empty,
        items: [],
        scannedPath: target,
        truncated: false,
      };
    }
    scheduleRender();
  }

  function scheduleScan() {
    clearScanTimer();
    const seq = ++scanSeq;
    if (!isCurrentScan(seq)) return;
    draft.scan = { ...emptyScan(), loading: Boolean(draft.importPath.trim()) };
    scheduleRender();
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (isCurrentScan(seq)) void runScan();
    }, SCAN_DEBOUNCE_MS);
  }

  async function pickPath(kind) {
    const seq = scanSeq;
    const openedDraft = draft;
    if (!isCurrentScan(seq) || view.picking) return;
    view.picking = true;
    scheduleRender();
    let picked = "";
    try {
      const res = await api("/api/extensions/pick-path", { method: "POST", body: { kind } });
      picked = String(res?.path || "");
    } catch (err) {
      if (isCurrentScan(seq)) {
        showToast(err?.message || L("原生选择不可用，请直接粘贴本地路径。", "Native picker unavailable; paste the path instead."), "error");
      }
    }
    if (draft !== openedDraft) return;
    view.picking = false;
    if (picked && isCurrentScan(seq)) {
      clearScanTimer();
      draft.importPath = picked;
      await runScan();
      return;
    }
    scheduleRender();
  }

  function setSelection(pick) {
    if (!draft) return;
    draft.scan.items = draft.scan.items.map((row) => ({ ...row, selected: pick(row) }));
    scheduleRender();
  }

  const runImport = () => {
    if (!isCurrentScan(scanSeq) || draft.scan.loading) return;
    const paths = selectedRows(draft.scan).map((row) => row.sourcePath);
    const body = { paths, roles: draft.roles };
    if (draft.mountMode && draft.mountMode !== "auto") body.mountMode = draft.mountMode;
    return run(
      () => api("/api/extensions/import-batch", { method: "POST", body }),
      (res) =>
        L(
          `已导入 ${res.items?.length || 0} 个 Skill（其中 ${res.updated || 0} 个覆盖更新）`,
          `Imported ${res.items?.length || 0} skills (${res.updated || 0} overwritten)`
        )
    );
  };

  async function toggleItem(id) {
    const item = items().find((row) => row.id === id);
    if (!item) return;
    try {
      await api(`/api/extensions/${encodeURIComponent(id)}`, { method: "PATCH", body: { enabled: !item.enabled } });
      host.refresh?.();
    } catch (err) {
      showToast(err?.message || String(err), "error");
    }
  }

  async function removeItem(id) {
    try {
      await api(`/api/extensions/${encodeURIComponent(id)}`, { method: "DELETE" });
      draft = null;
      clearScanTimer();
      closeModal();
      host.refresh?.();
      showToast(L("已删除", "Deleted"));
    } catch (err) {
      view.error = err?.message || String(err);
      scheduleRender();
    }
  }

  /** Returns true when the action belongs to this view (app.js then stops). */
  async function handleAction(action, target) {
    const d = target.dataset;
    switch (action) {
      case "ext-tab":
        view.tab = KIND_TABS.includes(d.extTab) ? d.extTab : "skill";
        scheduleRender();
        return true;
      case "ext-toggle-disabled":
        view.showDisabled = !view.showDisabled;
        scheduleRender();
        return true;
      case "ext-new":
        openEditor(null);
        return true;
      case "ext-import":
        openImport();
        return true;
      case "ext-edit":
        openEditor(items().find((row) => row.id === d.id) || null);
        return true;
      case "ext-toggle":
        await toggleItem(d.id);
        return true;
      case "ext-role":
        toggleRole(d.role);
        return true;
      case "ext-kind":
        draft.kind = d.kind;
        scheduleRender();
        return true;
      case "ext-mount":
        draft.mountMode = d.mountMode;
        scheduleRender();
        return true;
      case "ext-transport":
        draft.transport = d.transport;
        scheduleRender();
        return true;
      case "ext-save":
        await save();
        return true;
      case "ext-run-import":
        await runImport();
        return true;
      case "ext-delete":
        await removeItem(d.id || draft?.id);
        return true;
      case "ext-scan":
        clearScanTimer();
        await runScan();
        return true;
      case "ext-pick":
        await pickPath(d.kind === "folder" ? "folder" : "file");
        return true;
      case "ext-scan-all":
        setSelection(() => true);
        return true;
      case "ext-scan-new":
        setSelection((row) => !row.alreadyExists);
        return true;
      default:
        return false;
    }
  }

  /** Text inputs mirror into the draft so SSE re-renders never drop edits. */
  function handleInput(el) {
    const key = el?.dataset?.extField;
    if (!key) return false;
    if (key === "search") {
      view.search = el.value;
      scheduleRender();
      return true;
    }
    if (key === "scanPick") {
      const index = Number(el.dataset.scanIndex);
      if (draft?.scan?.items?.[index]) {
        draft.scan.items[index].selected = Boolean(el.checked);
        scheduleRender();
      }
      return true;
    }
    if (draft) draft[key] = el.value;
    if (key === "importPath") scheduleScan();
    return true;
  }

  function reset() {
    clearScanTimer();
    scanSeq++;
    draft = null;
    view.error = "";
    view.saving = false;
    view.picking = false;
  }

  return { renderPage: () => renderPage(shared, view), renderModal, handleAction, handleInput, reset };
}
