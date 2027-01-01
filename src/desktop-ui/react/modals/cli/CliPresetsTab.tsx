import { useState } from "react";
import { builtinEngineIds, builtinProtocol, cliMeta, isInAppInstallable } from "../../../core/cli-meta.js";
import { state as legacyState } from "../../../core/ui-state.js";
import { Icon } from "../../components/Icon";
import { useStoreSnapshot } from "../../store";
import { copyToClipboard, L, startInstall, useCliTasks } from "./cli-task-store";
import { InstallBar, LoginBar } from "./CliLoginBars";

function protocolTag(proto: string) {
  if (proto === "native") return <span className="tag blue">Native</span>;
  if (proto === "acp") return <span className="tag blue">ACP</span>;
  if (proto === "stream-json") return <span className="tag violet">Stream JSON</span>;
  return <span className="tag plain">Headless</span>;
}

function allPresets() {
  const st = legacyState || {};
  const engines = st.engines || {};
  const extensible = Array.isArray(st.cliEnginePresets) ? st.cliEnginePresets : [];
  const out: any[] = [];
  const seen = new Set<string>();
  for (const cid of builtinEngineIds(st)) {
    if (seen.has(cid)) continue;
    const meta = cliMeta(st, cid);
    if (!meta) continue;
    seen.add(cid);
    out.push({
      id: cid,
      labelZh: meta.labelZh || cid,
      labelEn: meta.labelEn || cid,
      protocol: builtinProtocol(st, cid),
      installCmd: meta.installCmd || "",
      command: meta.command || "",
      detected: engines[cid] || {},
    });
  }
  for (const p of extensible) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push({ ...p, detected: engines[p.id] || {} });
  }
  return out.sort((a, b) => Number(Boolean(b.detected?.installed)) - Number(Boolean(a.detected?.installed)));
}

export function CliPresetsTab() {
  useStoreSnapshot();
  const tasks = useCliTasks();
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const list = allPresets().filter((p) => {
    if (!query) return true;
    return [p.id, p.labelZh, p.labelEn, p.command, p.installCmd, p.protocol]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(query));
  });

  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="field-hint">{L(
        "直接复用各家官方 CLI 与你的账号积分，无需反代。安装并登录后会自动出现在供应商与角色队列中。",
        "Reuse native official CLIs and your own account credits directly — no reverse proxy required. After installing and signing in they show up in Providers and role queues automatically.",
      )}</div>
      <div className="search-field" style={{ maxWidth: "none" }}>
        <Icon name="search" size={14} />
        <input
          className="input"
          type="search"
          placeholder={L("搜索 OpenAI Codex、Claude、OpenCode、豆包、Kimi…", "Search OpenAI Codex, Claude, OpenCode, Doubao, Kimi…")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <div className="cli-preset-list">
        {list.length ? list.map((p) => {
          const eng = p.detected || {};
          const installed = Boolean(eng.installed);
          const label = L(p.labelZh || p.labelEn || p.id, p.labelEn || p.labelZh || p.id);
          const modelCount = (legacyState?.cliSubModels?.[p.id] || []).filter((m: any) => !m.isDefault).length;
          return (
            <div key={p.id}>
              <div className={`cli-preset-row${installed ? " installed" : ""}`} data-engine={p.id}>
                <div className="engine-avatar brand"><Icon engine={p.id} size={24} /></div>
                <div className="cli-preset-main">
                  <div className="cli-preset-title">
                    <span className="truncate">{label}</span>
                    {protocolTag(p.protocol)}
                    {installed
                      ? <span className="status-pill on"><span className="dot" />{L("已安装", "Installed")}</span>
                      : <span className="status-pill off"><span className="dot" />{L("未安装", "Not installed")}</span>}
                    {modelCount > 0 ? <span className="tag plain nums">{L(`${modelCount} 模型`, `${modelCount} models`)}</span> : null}
                  </div>
                  <div className="cli-preset-sub mono truncate">
                    {installed ? String(eng.version || eng.binaryPath || p.command || "") : String(p.installCmd || p.command || "")}
                  </div>
                </div>
                <div className="cli-preset-actions">
                  {!installed && isInAppInstallable(legacyState, p.id) ? (
                    <button
                      type="button"
                      className="btn xs primary"
                      data-action="cli-install-start"
                      disabled={tasks.installBusyId === p.id}
                      onClick={(e) => { e.stopPropagation(); void startInstall(p.id, "install"); }}
                    >
                      <Icon name="download" size={13} /> {L("一键安装", "Install")}
                    </button>
                  ) : !installed && p.installCmd ? (
                    <button
                      type="button"
                      className="btn xs"
                      title={p.installCmd}
                      onClick={(e) => { e.stopPropagation(); void copyToClipboard(p.installCmd); }}
                    >
                      <Icon name="copy" size={13} /> {L("安装命令", "Install")}
                    </button>
                  ) : null}
                </div>
              </div>
              <InstallBar engineId={p.id} showLogin={false} />
              <LoginBar engineId={p.id} />
            </div>
          );
        }) : <div className="empty-state">{L("没有匹配的 CLI 预设", "No matching CLI presets")}</div>}
      </div>
    </div>
  );
}
