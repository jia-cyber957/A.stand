import { useEffect, useRef, useState } from "react";
import { bindPointerSort } from "../../../core/pointer-sort.js";
import { hasRegionChoice } from "../../../core/cli-meta.js";
import { state as legacyState } from "../../../core/ui-state.js";
import { isEn, t } from "../../../core/translations.js";
import { api, applyPayload, refreshState, showError, showToast } from "../../../core/ui-runtime.js";
import { Icon } from "../../components/Icon";
import { notifyStore, useStoreSnapshot } from "../../store";
import { engineModelIds, relayAccountIndexes } from "../../../pages/roles/cooldown-display.js";
import { L, engineLabel } from "./detail-data";
import { AccountRow, SlotCooldownBlock } from "./AccountRow";
import { InstallBar, LoginBar } from "./CliLoginBars";

const MULTI_DEFAULT = ["codex", "deepseek-harness", "qoder", "qoder-cn", "opencode", "codebuddy", "minimax", "doubao", "junie", "kiro", "codearts"];

export function CliAccountsSection({ eid, accountsData, onRefreshAccounts }: {
  eid: string;
  accountsData: any;
  onRefreshAccounts: (force?: boolean) => Promise<void>;
}) {
  useStoreSnapshot();
  const [addingProfile, setAddingProfile] = useState(false);
  const [profileRegionDraft, setProfileRegionDraft] = useState<"cn" | "global">("cn");
  const [addingLogin, setAddingLogin] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; latencyMs: number; error: string } | null>(null);
  const cbRef = useRef(onRefreshAccounts);
  cbRef.current = onRefreshAccounts;

  useEffect(() => {
    setAddingProfile(false);
    setTestResult(null);
  }, [eid]);

  useEffect(() => {
    return bindPointerSort({
      itemSelector: "[data-cd-acc-row]",
      handleSelector: "[data-rcd-grip]",
      containerSelector: "[data-rcd-acc-list]",
      axis: "y",
      threshold: 4,
      idOf: (node: HTMLElement) => node.getAttribute("data-cd-acc-row") || "",
      onDrop: (order: string[]) => {
        if (!order.length) return;
        void (async () => {
          try {
            const res = await api(`/api/cli-profiles/${encodeURIComponent(eid)}/reorder`, { method: "PUT", body: { profileIds: order } });
            applyPayload(res);
            await cbRef.current(true);
            await refreshState({ silent: true });
            showToast(L("账号顺序已保存", "Account order saved"));
            notifyStore();
          } catch (err) {
            showError("", err);
          }
        })();
      },
    });
  }, [eid]);

  const st = legacyState || {};
  const eng = st.engines?.[eid] || {};
  const fromState = st.cliAccounts?.[eid];
  const fromDetail = accountsData?.account;
  const liveAcc = (fromState?.checkedAt || "") > (fromDetail?.checkedAt || "") ? fromState : fromDetail || fromState;
  const loginSess = st.cliLogins?.[eid] || null;
  const loggingIn = ["starting", "waiting_browser", "waiting_qr"].includes(loginSess?.status);
  const defaultUnbound = st.cliDefaultAccountUnbound?.[eid] === true ||
    (Array.isArray(st.settings?.cliAccountProfiles?.[eid]) &&
      st.settings.cliAccountProfiles[eid].some((p: any) => p.id === "default" && p.defaultAccountUnbound === true));
  const rawProfiles: any[] = Array.isArray(accountsData?.profiles) && accountsData.profiles.length > 0
    ? accountsData.profiles
    : Array.isArray(st.cliAccountProfiles?.[eid]) && st.cliAccountProfiles[eid].length > 0
    ? st.cliAccountProfiles[eid]
    : defaultUnbound ? [] : [{ id: "default", label: L("默认账号", "Default account"), enabled: true, isDefault: true }];
  const current = st.cliAccountProfiles?.[eid];
  const profiles = Array.isArray(current) && current.length
    ? current.map((p: any) => ({ ...rawProfiles.find((item) => item.id === p.id), ...p }))
    : rawProfiles;

  const supportsMulti = accountsData?.supportsMultiAccountIsolation ?? MULTI_DEFAULT.includes(eid);
  const modelNameById = new Map<string, string>();
  for (const m of [...(Array.isArray(st.settings?.models) ? st.settings.models : []), ...(st.cliSubModels?.[eid] || []), ...(st.codexModels || [])]) {
    if (m?.id) modelNameById.set(String(m.id), String(m.name || m.displayName || m.modelName || m.id));
  }
  const engineModels = engineModelIds(st, eid);
  const relayInputs = profiles.map((prof: any) => {
    const isDef = prof.id === "default" || prof.isDefault === true;
    const account = isDef ? liveAcc : prof;
    return { profileId: prof.id, enabled: prof.enabled !== false, loggedIn: Boolean(account?.loggedIn ?? (isDef && eng.loggedIn)) };
  });
  const relayIdx: Set<number> = relayAccountIndexes(st, eid, relayInputs, engineModels);
  const enabledMultiCount = profiles.filter((p: any) => p.enabled !== false).length;

  const createAndLogin = async () => {
    if (addingLogin) return;
    const region = hasRegionChoice(st, eid) && profileRegionDraft === "global" ? "global" : "cn";
    setAddingLogin(true);
    try {
      const res = await api(`/api/cli-engines/${encodeURIComponent(eid)}/accounts`, {
        method: "POST",
        body: { region, locale: isEn() ? "en" : "zh" },
      });
      await cbRef.current(false);
      if (res?.profile?.id) {
        await api(`/api/cli-engines/${encodeURIComponent(eid)}/login`, {
          method: "POST",
          body: { region, profileId: res.profile.id, autoOpen: true },
        });
        await refreshState({ silent: true });
      }
      setAddingProfile(false);
      notifyStore();
    } catch (err) {
      showError("", err);
    } finally {
      setAddingLogin(false);
    }
  };

  const testCli = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api("/api/test-connection", { method: "POST", body: { mode: "cli", engine: eid } });
      setTestResult({ ok: Boolean(res?.ok), latencyMs: res?.latencyMs || 0, error: res?.error || "" });
    } catch (err: any) {
      setTestResult({ ok: false, latencyMs: 0, error: err?.message || String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="cli-detail-card" data-rcd-acc-list="">
        {profiles.map((prof: any, index: number) => (
          <AccountRow
            key={prof.id}
            eid={eid}
            prof={prof}
            index={index}
            count={profiles.length}
            eng={eng}
            liveAcc={liveAcc}
            loggingIn={loggingIn}
            isRelay={relayIdx.has(index)}
            engineModels={engineModels}
            modelNameById={modelNameById}
            onRefreshAccounts={() => cbRef.current(false)}
          />
        ))}
        <SlotCooldownBlock eid={eid} engineModels={engineModels} />
        {defaultUnbound && !profiles.length ? (
          <div className="cli-detail-multi-tip">{L(
            "主账号（已解绑）：外部登录文件保留。使用同一账号登录即可恢复主槽位。",
            "Main account (unbound): external login files are kept. Sign in with the same account to restore the main slot.",
          )}</div>
        ) : null}
        {supportsMulti && enabledMultiCount > 1 ? (
          <div className="cli-detail-multi-tip">{L(
            `已启用 ${enabledMultiCount} 个隔离账号：遇 429 限流、5xx 异常或 401 失效时自动轮换下一个。`,
            `${enabledMultiCount} isolated accounts active: auto-rotates on 429/5xx/401.`,
          )}</div>
        ) : null}
        {supportsMulti ? (
          addingProfile ? (
            <div style={{ padding: "9px 13px", borderTop: "1px solid var(--border)", background: "var(--bg-subtle)" }}>
              <div className="cli-detail-add-form" style={{ padding: 0, borderTop: 0 }}>
                {hasRegionChoice(st, eid) ? (
                  <div className="seg" role="group" style={{ flexShrink: 0 }}>
                    <button type="button" className={`seg-btn${profileRegionDraft !== "global" ? " active" : ""}`} onClick={() => setProfileRegionDraft("cn")}>{L("标准版", "Standard")}</button>
                    <button type="button" className={`seg-btn${profileRegionDraft === "global" ? " active" : ""}`} onClick={() => setProfileRegionDraft("global")}>{L("国际版", "Global")}</button>
                  </div>
                ) : null}
                <button type="button" className="btn xs primary" disabled={addingLogin} onClick={() => void createAndLogin()}>
                  {addingLogin ? L("正在登录…", "Starting sign-in…") : L("创建并登录", "Create & sign in")}
                </button>
                <button type="button" className="btn xs ghost" onClick={() => setAddingProfile(false)}>{L("取消", "Cancel")}</button>
              </div>
            </div>
          ) : (
            <button type="button" className="cli-detail-add-btn" data-action="cd-open-add-profile" onClick={(e) => { e.stopPropagation(); setAddingProfile(true); setProfileRegionDraft("cn"); }}>
              <Icon name="plus" size={13} />
              <span>{L(`添加另一个 ${engineLabel(eid)} 账号（多账号轮换）`, `Add another ${engineLabel(eid)} account (multi-account rotation)`)}</span>
            </button>
          )
        ) : null}
      </div>

      <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button type="button" className="btn xs" data-action="cd-test-cli" disabled={testing} onClick={(e) => { e.stopPropagation(); void testCli(); }}>
          <Icon name="zap" size={12} /> {testing ? t("testing") : L("测试 CLI 连接", "Test CLI connection")}
        </button>
        <button type="button" className="btn xs ghost" onClick={() => void cbRef.current(true)}>{L("刷新账号状态", "Refresh accounts")}</button>
        {testResult ? (
          <span className="field-hint" role="status" style={{ color: testResult.ok ? "var(--green)" : "var(--red)" }}>
            {testResult.ok
              ? `${t("connOk")}${testResult.latencyMs ? ` · ${testResult.latencyMs}ms` : ""}`
              : `${t("connFail")}${testResult.error ? `: ${testResult.error}` : ""}`}
          </span>
        ) : null}
      </div>

      <LoginBar engineId={eid} />
      <InstallBar engineId={eid} showLogin={false} />
    </div>
  );
}
