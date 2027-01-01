import { useEffect, useRef, useState } from "react";
import { api } from "../../../core/ui-runtime.js";
import { bilingual } from "../../../core/formatting.js";
import { closeModal, setToast } from "../../store";
import type { UiModal } from "../../types";
import { ModalShell } from "../../components/ModalShell";
import { SegControl } from "../../components/SegControl";
import { Icon } from "../../components/Icon";
import { Field, RoleChips } from "./fields";
import { MOUNT_OPTIONS, emptyScan, mountLabel, refreshExtensions, type ExtensionScan, type ScanRow } from "./shared";

const SCAN_DEBOUNCE_MS = 450;

export function BatchImportModal({ modal }: { modal: UiModal }) {
  void modal;
  const [importPath, setImportPath] = useState("");
  const [roles, setRoles] = useState<string[]>(["oracle", "hephaestus"]);
  const [mountMode, setMountMode] = useState("auto");
  const [scan, setScan] = useState<ExtensionScan>(emptyScan);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");

  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const pathRef = useRef("");

  const clearTimer = () => {
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => () => {
    mountedRef.current = false;
    if (timerRef.current != null) clearTimeout(timerRef.current);
    timerRef.current = null;
    seqRef.current += 1;
  }, []);

  const executeScan = async (target: string, seq: number) => {
    setScan({ ...emptyScan(), loading: true, scannedPath: target });
    try {
      const res = await api("/api/extensions/scan-local", { method: "POST", body: { path: target } });
      if (!mountedRef.current || seq !== seqRef.current) return;
      const rows: ScanRow[] = (res?.items || []).map((row: any) => ({ ...row, selected: !row.alreadyExists }));
      setScan({
        loading: false,
        error: "",
        empty: rows.length === 0,
        items: rows,
        scannedPath: target,
        truncated: Boolean(res?.truncated),
      });
    } catch (err: any) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      const empty = Number(err?.status) === 404;
      setScan({
        loading: false,
        error: empty ? "" : err?.message || String(err),
        empty,
        items: [],
        scannedPath: target,
        truncated: false,
      });
    }
  };

  const scheduleScan = (value: string) => {
    clearTimer();
    const seq = ++seqRef.current;
    const target = value.trim();
    if (!target) {
      setScan(emptyScan());
      return;
    }
    setScan({ ...emptyScan(), loading: true, scannedPath: target });
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current && seq === seqRef.current) void executeScan(target, seq);
    }, SCAN_DEBOUNCE_MS);
  };

  const triggerScan = async (rawPath?: string) => {
    clearTimer();
    const seq = ++seqRef.current;
    const target = String(rawPath ?? pathRef.current).trim();
    if (!target) {
      setScan({ ...emptyScan(), error: bilingual("请先选择或粘贴路径。", "Pick or paste a path first.") });
      return;
    }
    await executeScan(target, seq);
  };

  const onPathChange = (value: string) => {
    pathRef.current = value;
    setImportPath(value);
    scheduleScan(value);
  };

  const pickPath = async (kind: "file" | "folder") => {
    if (picking) return;
    setPicking(true);
    try {
      const res = await api("/api/extensions/pick-path", { method: "POST", body: { kind } });
      if (!mountedRef.current) return;
      const picked = String(res?.path || "");
      if (picked) {
        clearTimer();
        pathRef.current = picked;
        setImportPath(picked);
        const seq = ++seqRef.current;
        await executeScan(picked, seq);
      }
    } catch (err: any) {
      if (mountedRef.current) {
        setToast(err?.message || bilingual("原生选择不可用，请直接粘贴本地路径。", "Native picker unavailable; paste the path instead."), "error");
      }
    } finally {
      if (mountedRef.current) setPicking(false);
    }
  };

  const toggleRole = (role: string) => {
    setRoles((current) => {
      const next = new Set(current);
      if (next.has(role)) next.delete(role);
      else next.add(role);
      return next.size ? [...next] : [role];
    });
  };

  const toggleRow = (index: number, selected: boolean) => {
    setScan((current) => ({
      ...current,
      items: current.items.map((row, i) => (i === index ? { ...row, selected } : row)),
    }));
  };

  const setSelection = (pick: (row: ScanRow) => boolean) => {
    setScan((current) => ({ ...current, items: current.items.map((row) => ({ ...row, selected: pick(row) })) }));
  };

  const pickedRows = scan.items.filter((row) => row.selected);
  const picked = pickedRows.length;
  const busy = saving || scan.loading;

  const runImport = async () => {
    if (saving || scan.loading || !pickedRows.length) return;
    setSaving(true);
    setError("");
    try {
      const body: Record<string, unknown> = { paths: pickedRows.map((row) => row.sourcePath), roles };
      if (mountMode && mountMode !== "auto") body.mountMode = mountMode;
      const res = await api("/api/extensions/import-batch", { method: "POST", body });
      if (!mountedRef.current) return;
      const imported = res?.items?.length || 0;
      const updated = res?.updated || 0;
      closeModal();
      setToast(bilingual(
        `已导入 ${imported} 个 Skill（其中 ${updated} 个覆盖更新）`,
        `Imported ${imported} skills (${updated} overwritten)`,
      ));
      void refreshExtensions();
    } catch (err: any) {
      if (!mountedRef.current) return;
      setError(err?.message || String(err));
      setSaving(false);
    }
  };

  const scanArea = () => {
    if (scan.loading) {
      return (
        <div className="ext-scan-box">
          <div className="ext-scan-state"><Icon name="refresh" size={16} /> {bilingual("正在扫描目录…", "Scanning folders…")}</div>
        </div>
      );
    }
    if (scan.error) {
      return <div className="ext-scan-box"><div className="ext-scan-state error">{scan.error}</div></div>;
    }
    if (scan.empty) {
      return (
        <div className="ext-scan-box">
          <div className="ext-scan-state">{bilingual("该路径下未找到任何 SKILL.md。", "No SKILL.md found under this path.")}</div>
        </div>
      );
    }
    if (!scan.items.length) {
      return (
        <div className="ext-scan-box">
          <div className="ext-scan-state">
            {bilingual("选择或粘贴路径后自动扫描；也可以直接点击「扫描」。", "Pick or paste a path to scan automatically, or press “Scan”.")}
          </div>
        </div>
      );
    }
    const summary = bilingual(
      `已发现 ${scan.items.length} 个 Skill（已选 ${picked} 个）`,
      `Found ${scan.items.length} skills (${picked} selected)`,
    );
    return (
      <>
        <div className="ext-scan-head">
          <span className="ext-scan-summary">
            {summary}{scan.truncated ? ` ${bilingual("（已达扫描上限）", "(scan cap reached)")}` : ""}
          </span>
          <span className="ext-scan-tools">
            <button type="button" className="link-btn" onClick={() => setSelection(() => true)}>{bilingual("全选", "Select all")}</button>
            <button type="button" className="link-btn" onClick={() => setSelection((row) => !row.alreadyExists)}>{bilingual("仅选新增", "New only")}</button>
          </span>
        </div>
        <div className="ext-scan-list">
          {scan.items.map((row, index) => {
            const exists = Boolean(row.alreadyExists);
            const tail = exists
              ? bilingual("已导入 · 勾选可覆盖", "Imported · tick to overwrite")
              : `${row.charCount} ${bilingual("字", "chars")} · ${mountLabel(row.recommendedMountMode)}`;
            return (
              <label key={`${row.sourcePath}-${index}`} className={`ext-scan-row ${exists ? "exists" : ""}`.trim()}>
                <input
                  type="checkbox"
                  className="ext-scan-check"
                  checked={Boolean(row.selected)}
                  aria-label={row.name}
                  onChange={(event) => toggleRow(index, event.target.checked)}
                />
                <span className="ext-scan-main">
                  <span className="ext-scan-title">
                    <span className="ext-scan-name truncate">{row.name}</span>
                    {exists ? <span className="tag plain ext-scan-exists">{bilingual("已存在", "Exists")}</span> : null}
                  </span>
                  <span className="ext-scan-path truncate">{row.relativePath}</span>
                </span>
                <span className="ext-scan-meta">{tail}</span>
              </label>
            );
          })}
        </div>
      </>
    );
  };

  const mountOptions = [
    { value: "auto", label: bilingual("自动推荐", "Auto") },
    ...MOUNT_OPTIONS.map(([value, zh, en]) => ({ value, label: bilingual(zh, en) })),
  ];

  return (
    <ModalShell
      title={bilingual("导入本地 Skill", "Import local Skill")}
      subtitle={bilingual("选择单个 SKILL.md 或父文件夹，自动扫描子目录并批量勾选导入", "Pick a single SKILL.md or a parent folder to scan and batch-import")}
      footer={
        <>
          <div className="spacer" />
          <button type="button" className="btn" disabled={saving} onClick={() => closeModal()}>{bilingual("取消", "Cancel")}</button>
          <button type="button" className="btn primary" disabled={busy || picked === 0} onClick={() => void runImport()}>
            {saving ? bilingual("导入中…", "Importing…") : bilingual(`导入已选 (${picked})`, `Import selected (${picked})`)}
          </button>
        </>
      }
    >
      <div className="field">
        <label className="field-label">{bilingual("SKILL.md 或父文件夹路径", "SKILL.md or parent folder path")}</label>
        <div className="ext-path-row">
          <input
            className="input ext-path-input"
            value={importPath}
            maxLength={2000}
            placeholder={"C:\\skills\\my-skills"}
            aria-label={bilingual("SKILL.md 或父文件夹路径", "SKILL.md or parent folder path")}
            onChange={(event) => onPathChange(event.target.value)}
          />
          <button type="button" className="btn ext-pick" disabled={picking || saving} onClick={() => void pickPath("file")}>
            <Icon name="inbox" size={16} /> {bilingual("选文件", "Pick file")}
          </button>
          <button type="button" className="btn ext-pick" disabled={picking || saving} onClick={() => void pickPath("folder")}>
            <Icon name="folder" size={16} /> {bilingual("选文件夹", "Pick folder")}
          </button>
          <button type="button" className="btn ext-pick" disabled={scan.loading || saving} onClick={() => void triggerScan()}>
            <Icon name="search" size={16} /> {bilingual("扫描", "Scan")}
          </button>
        </div>
        <div className="field-hint">
          {bilingual(
            "选父文件夹会自动递归扫描子目录里的 SKILL.md（跳过符号链接与常见构建目录）。",
            "Picking a parent folder recursively scans sub-folders for SKILL.md (symlinks and common build folders are skipped).",
          )}
        </div>
      </div>
      <div className="field">
        <div className="ext-scan-wrap">{scanArea()}</div>
      </div>
      <Field label={bilingual("作用角色", "Roles")}>
        <RoleChips roles={roles} onToggle={toggleRole} />
      </Field>
      <Field
        label={bilingual("挂载模式", "Mount mode")}
        hint={bilingual("自动推荐：≤1200 字符常驻注入，超出则按需读路径。", "Auto: inject when ≤1200 chars, otherwise path index.")}
      >
        <SegControl
          className="ext-seg"
          ariaLabel={bilingual("挂载模式", "Mount mode")}
          value={mountMode}
          onChange={setMountMode}
          options={mountOptions}
        />
      </Field>
      {error ? <div className="field-hint" role="alert" style={{ color: "var(--red)" }}>{error}</div> : null}
    </ModalShell>
  );
}
