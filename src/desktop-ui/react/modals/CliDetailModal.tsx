import { useCallback, useEffect, useRef, useState } from "react";
import { state as legacyState } from "../../core/ui-state.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../core/ui-runtime.js";
import { t } from "../../core/translations.js";
import { Icon } from "../components/Icon";
import { ModalShell } from "../components/ModalShell";
import { closeModal, notifyStore, setPage, setToast, useStoreSnapshot } from "../store";
import type { UiModal } from "../types";
import { allDiscoveredModels, ACTIVE_LOGIN_STATUSES, engineLabel, initialWhitelist, L, queueMembershipLabels } from "./cli/detail-data";
import { CliAccountsSection } from "./cli/CliAccountsSection";
import { CliModelsSection } from "./cli/CliModelsSection";

export function CliDetailModal({ modal }: { modal: UiModal }) {
  useStoreSnapshot();
  const eid = String(modal.engineId || "");
  const eidRef = useRef(eid);
  eidRef.current = eid;
  const seqRef = useRef(0);
  const dirtyRef = useRef(false);
  const refreshingRef = useRef(false);
  const prevLoginStatusRef = useRef<string>("");

  const [accountsData, setAccountsData] = useState<any>(null);
  const [accountsError, setAccountsError] = useState("");
  const [selectedSet, setSelectedSet] = useState<Set<string>>(() => initialWhitelist(eid));
  const [modelTab, setModelTab] = useState<"all" | "selected">("all");
  const [savingWhitelist, setSavingWhitelist] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);

  const fetchAccounts = useCallback(async (force = false): Promise<void> => {
    const requestedEid = eid;
    if (!requestedEid) return;
    const seq = ++seqRef.current;
    try {
      const qs = force ? "?force=1" : "";
      const res = await api(`/api/cli-engines/${encodeURIComponent(requestedEid)}/accounts${qs}`);
      if (seq === seqRef.current && eidRef.current === requestedEid) {
        if (res?.ok) {
          setAccountsData(res);
          setAccountsError("");
        } else {
          setAccountsError(res?.error || L("获取账号列表失败", "Could not load accounts"));
        }
        notifyStore();
      }
    } catch (err: any) {
      if (seq === seqRef.current && eidRef.current === requestedEid) setAccountsError(err?.message || "");
    }
  }, [eid]);

  useEffect(() => {
    setAccountsData(null);
    setAccountsError("");
    setModelTab("all");
    setSelectedSet(initialWhitelist(eid));
    dirtyRef.current = false;
    prevLoginStatusRef.current = legacyState?.cliLogins?.[eid]?.status || "";
    void fetchAccounts(false);
    return () => { seqRef.current += 1; };
  }, [eid, fetchAccounts]);

  const loginSession = legacyState?.cliLogins?.[eid] || null;
  const loginStatus = loginSession?.status || "";
  useEffect(() => {
    const prev = prevLoginStatusRef.current;
    prevLoginStatusRef.current = loginStatus;
    const finished = (ACTIVE_LOGIN_STATUSES.has(prev) && !ACTIVE_LOGIN_STATUSES.has(loginStatus)) || (loginStatus === "succeeded" && prev !== "succeeded");
    if (finished) void fetchAccounts(true);
  }, [loginStatus, fetchAccounts]);

  const st = legacyState || {};
  const eng = st.engines?.[eid] || {};
  const preset = (st.cliEnginePresets || []).find((p: any) => p.id === eid) || {};
  const meta = st.cliEnginesMeta?.[eid] || {};
  const proto = eng.protocol || preset.protocol || meta.protocol || (eid === "deepseek-harness" ? "acp" : eid === "codex" ? "native" : "");
  const label = engineLabel(eid);
  const queueParts = queueMembershipLabels(st, eid);

  const toggleModel = (id: string) => {
    dirtyRef.current = true;
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const bulkModels = (all: boolean) => {
    dirtyRef.current = true;
    const discovered = allDiscoveredModels(st, eid);
    setSelectedSet(all ? new Set(discovered.map((m) => String(m.id))) : new Set());
    if (!all) setModelTab("all");
  };

  const refreshModels = async () => {
    if (!eid || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshingModels(true);
    try {
      const result = await api(`/api/cli-engines/${encodeURIComponent(eid)}/models/refresh`, { method: "POST" });
      if (eidRef.current !== eid) return;
      const fresh = ["updated", "unchanged"].includes(result?.status) && result.count > 0;
      if (!result?.ok || result.engineId !== eid || !result.state?.settings || (!fresh && result.status !== "builtin")) {
        const messages: Record<string, string> = {
          empty: L("CLI 未返回可用模型，已保留原列表", "No models returned. Previous list kept."),
          timeout: L("获取模型超时，请稍后重试", "Model discovery timed out. Try again."),
          busy: L("CLI 正忙，请稍后重试", "CLI busy. Try again."),
          login_required: L("请先登录并启用当前账号", "Sign in and enable the current account first."),
          unavailable: L("CLI 不可用，请检查安装状态", "CLI unavailable. Check the installation."),
          unsupported: L("此 CLI 不支持自动获取模型", "This CLI cannot list models."),
          superseded: L("账号或配置已变化，请重新获取", "Account or configuration changed. Refresh again."),
        };
        setToast(messages[result?.status] || L("获取模型失败，请稍后重试", "Could not load models. Try again."), "error");
        return;
      }
      applyPayload(result);
      if (!dirtyRef.current) setSelectedSet(initialWhitelist(eid));
      const message = result.status === "builtin" ? L("使用内置模型清单", "Using the built-in model list")
        : result.status === "unchanged" ? L("模型列表已是最新", "Model list is up to date")
        : L(`已获取 ${result.count} 个模型`, `Loaded ${result.count} models`);
      showToast(message);
      notifyStore();
    } catch (err: any) {
      if (eidRef.current === eid) showError(L("获取模型失败", "Could not load models"), err);
    } finally {
      refreshingRef.current = false;
      setRefreshingModels(false);
    }
  };

  const saveWhitelist = async () => {
    if (savingWhitelist || !eid) return;
    const modelIds = [...selectedSet];
    setSavingWhitelist(true);
    try {
      const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/whitelist`, {
        method: "POST",
        body: { modelIds },
      });
      applyPayload(res);
      dirtyRef.current = false;
      void refreshState({ silent: true });
      closeModal();
      setToast(L("模型白名单已保存", "Model whitelist saved"));
    } catch (err: any) {
      showError("", err);
      setSavingWhitelist(false);
    }
  };

  return (
    <ModalShell
      title={
        <span className="cli-detail-title-row" style={{ display: "inline-flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <Icon engine={eid} size={24} />
          <span>{label}</span>
          {proto ? <span className={`tag ${proto === "acp" ? "blue" : "plain"}`}>{String(proto).toUpperCase()}</span> : null}
          {eng.version ? <span className="tag plain mono">{eng.version}</span> : null}
        </span>
      }
      variant="wide"
      className="cli-detail-modal"
      footer={
        <>
          <span className="field-hint">{L("点击空白处或按 Esc 返回", "Click outside or press Esc to close")}</span>
          <div className="spacer" />
          <button type="button" className="btn" onClick={() => closeModal()}>{L("关闭", "Close")}</button>
          <button type="button" className="btn primary" data-action="cd-save-whitelist" disabled={savingWhitelist} onClick={(e) => { e.stopPropagation(); void saveWhitelist(); }}>
            {savingWhitelist ? L("保存中…", "Saving…") : t("save")}
          </button>
        </>
      }
    >
      <div className="cli-detail-sec" data-cd-sec="accounts">
        <div className="cli-detail-label">{eid === "codex" ? L("账号与额度", "Account & quota") : L("账号与状态", "Account & status")}</div>
        <div className="cli-detail-content" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {accountsError ? <div className="field-hint" style={{ color: "var(--amber)" }}>{accountsError}</div> : null}
          <CliAccountsSection eid={eid} accountsData={accountsData} onRefreshAccounts={fetchAccounts} />
        </div>
      </div>

      <div className="cli-detail-sec" data-cd-sec="models" style={{ marginTop: 14 }}>
        <div className="cli-detail-label">{L("模型白名单", "Model whitelist")}</div>
        <div className="cli-detail-content">
          <CliModelsSection
            eid={eid}
            modelTab={modelTab}
            onTabChange={setModelTab}
            selectedSet={selectedSet}
            onToggle={toggleModel}
            onBulk={bulkModels}
            onRefresh={() => void refreshModels()}
            refreshing={refreshingModels}
            onSave={() => void saveWhitelist()}
            saving={savingWhitelist}
          />
        </div>
      </div>

      <div className="cli-detail-sec" data-cd-sec="queues" style={{ marginTop: 14 }}>
        <div className="cli-detail-label">{L("调度队列", "Queues")}</div>
        <div className="cli-detail-content">
          <div className="cli-detail-queue-bar">
            <span>{queueParts.length
              ? L(`当前已加入：${queueParts.join(" · ")}`, `In queues: ${queueParts.join(" · ")}`)
              : <span style={{ color: "var(--ink-3)" }}>{L("尚未加入任何角色队列", "Not in any role queue yet")}</span>}</span>
            <button type="button" className="link-btn" data-action="cd-goto-roles" onClick={(e) => { e.stopPropagation(); closeModal(); setPage("roles"); }}>
              {L("前往角色与队列 →", "Go to Roles & Queues →")}
            </button>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
