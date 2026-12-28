/**
 * "导入本地 Skill" batch modal: native path pickers, recursive scan checklist and
 * one shared role / mount-mode configuration for everything that gets imported.
 */

import { MOUNT_BADGES, MOUNT_OPTIONS } from "./shared.js";
import { modalShell } from "./editor-modal.js";

export function emptyScan() {
  return { loading: false, error: "", empty: false, items: [], scannedPath: "", truncated: false };
}

export function selectedRows(scan) {
  return (scan?.items || []).filter((row) => row.selected);
}

function mountLabel(shared, mode) {
  const pair = MOUNT_BADGES[mode] || MOUNT_BADGES.path_index;
  return shared.L(pair[0], pair[1]);
}

function pathRow(shared, draft) {
  const { esc, iconSvg, L } = shared;
  return `<div class="field">
    <label class="field-label">${esc(L("SKILL.md 或父文件夹路径", "SKILL.md or parent folder path"))}</label>
    <div class="ext-path-row">
      <input class="input ext-path-input" data-ext-field="importPath" data-focus-key="ext-importPath"
        value="${esc(draft.importPath || "")}" maxlength="2000"
        placeholder="${esc("C:\\\\skills\\\\my-skills")}"
        aria-label="${esc(L("SKILL.md 或父文件夹路径", "SKILL.md or parent folder path"))}" />
      <button class="btn ext-pick" data-action="ext-pick" data-kind="file">${iconSvg("inbox", 16)} ${esc(L("选文件", "Pick file"))}</button>
      <button class="btn ext-pick" data-action="ext-pick" data-kind="folder">${iconSvg("folder", 16)} ${esc(L("选文件夹", "Pick folder"))}</button>
      <button class="btn ext-pick" data-action="ext-scan" ${draft.scan.loading ? "disabled" : ""}>${iconSvg("search", 16)} ${esc(L("扫描", "Scan"))}</button>
    </div>
    <div class="field-hint">${esc(L("选父文件夹会自动递归扫描子目录里的 SKILL.md（跳过符号链接与常见构建目录）。", "Picking a parent folder recursively scans sub-folders for SKILL.md (symlinks and common build folders are skipped)."))}</div>
  </div>`;
}

function scanRow(shared, row, index) {
  const { esc, L } = shared;
  const exists = Boolean(row.alreadyExists);
  const tail = exists
    ? L("已导入 · 勾选可覆盖", "Imported · tick to overwrite")
    : `${esc(String(row.charCount))} ${esc(L("字", "chars"))} · ${esc(mountLabel(shared, row.recommendedMountMode))}`;
  return `<label class="ext-scan-row ${exists ? "exists" : ""}">
    <input type="checkbox" class="ext-scan-check" data-ext-field="scanPick" data-scan-index="${index}"
      ${row.selected ? "checked" : ""} aria-label="${esc(row.name)}" />
    <span class="ext-scan-main">
      <span class="ext-scan-title">
        <span class="ext-scan-name truncate">${esc(row.name)}</span>
        ${exists ? `<span class="tag plain ext-scan-exists">${esc(L("已存在", "Exists"))}</span>` : ""}
      </span>
      <span class="ext-scan-path truncate">${esc(row.relativePath)}</span>
    </span>
    <span class="ext-scan-meta">${tail}</span>
  </label>`;
}

function scanArea(shared, draft) {
  const { esc, iconSvg, L } = shared;
  const scan = draft.scan;
  if (scan.loading) {
    return `<div class="ext-scan-box"><div class="ext-scan-state">${iconSvg("refresh", 16)} ${esc(L("正在扫描目录…", "Scanning folders…"))}</div></div>`;
  }
  if (scan.error) {
    return `<div class="ext-scan-box"><div class="ext-scan-state error">${esc(scan.error)}</div></div>`;
  }
  if (scan.empty) {
    return `<div class="ext-scan-box"><div class="ext-scan-state">${esc(L("该路径下未找到任何 SKILL.md。", "No SKILL.md found under this path."))}</div></div>`;
  }
  if (!scan.items.length) {
    return `<div class="ext-scan-box"><div class="ext-scan-state">${esc(L("选择或粘贴路径后自动扫描；也可以直接点击「扫描」。", "Pick or paste a path to scan automatically, or press “Scan”."))}</div></div>`;
  }

  const picked = selectedRows(scan).length;
  const summary = L(`已发现 ${scan.items.length} 个 Skill（已选 ${picked} 个）`, `Found ${scan.items.length} skills (${picked} selected)`);
  return `<div class="ext-scan-head">
      <span class="ext-scan-summary">${esc(summary)}${scan.truncated ? ` ${esc(L("（已达扫描上限）", "(scan cap reached)"))}` : ""}</span>
      <span class="ext-scan-tools">
        <button class="link-btn" data-action="ext-scan-all">${esc(L("全选", "Select all"))}</button>
        <button class="link-btn" data-action="ext-scan-new">${esc(L("仅选新增", "New only"))}</button>
      </span>
    </div>
    <div class="ext-scan-list">${scan.items.map((row, index) => scanRow(shared, row, index)).join("")}</div>`;
}

export function renderImportModal(shared, view, draft) {
  const { esc, L, field, segmented, roleChips } = shared;
  const picked = selectedRows(draft.scan).length;
  const busy = view.saving || draft.scan.loading;

  const body = `${pathRow(shared, draft)}
    <div class="field">
      <div class="ext-scan-wrap">${scanArea(shared, draft)}</div>
    </div>
    ${field(L("作用角色", "Roles"), roleChips(draft))}
    ${field(
      L("挂载模式", "Mount mode"),
      segmented([["auto", "自动推荐", "Auto"], ...MOUNT_OPTIONS], draft.mountMode || "auto", "ext-mount", "mountMode"),
      L("自动推荐：≤1200 字符常驻注入，超出则按需读路径。", "Auto: inject when ≤1200 chars, otherwise path index.")
    )}`;

  const label = view.saving
    ? L("导入中…", "Importing…")
    : L(`导入已选 (${picked})`, `Import selected (${picked})`);
  const foot = `<div class="spacer"></div>
    <button class="btn" data-action="close-modal">${esc(L("取消", "Cancel"))}</button>
    <button class="btn primary" data-action="ext-run-import" ${busy || picked === 0 ? "disabled" : ""}>${esc(label)}</button>`;

  return modalShell(shared, {
    title: L("导入本地 Skill", "Import local Skill"),
    sub: L("选择单个 SKILL.md 或父文件夹，自动扫描子目录并批量勾选导入", "Pick a single SKILL.md or a parent folder to scan and batch-import"),
    body,
    error: view.error,
    foot,
  });
}
