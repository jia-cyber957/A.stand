/**
 * A.stand v2 — CLI catalog "official presets" tab.
 *
 * Merges the three built-in engines with the declarative extensible presets,
 * de-duplicates by id (built-ins win) and sorts installed engines first.
 */

import { builtinEngineIds, builtinProtocol, cliMeta, isInAppInstallable } from "../../core/cli-meta.js";

export function createPresetsTab(ctx, bars) {
  const { esc, L, iconSvg, engineIconSvg, engineTag, getState, isEn, view } = ctx;
  const { renderInstallBar, renderLoginBar } = bars;

  function allPresets() {
    const st = getState() || {};
    const engines = st.engines || {};
    const extensible = Array.isArray(st.cliEnginePresets) ? st.cliEnginePresets : [];
    const out = [];
    const seen = new Set();

    for (const cid of builtinEngineIds(st)) {
      if (seen.has(cid)) continue;
      const meta = cliMeta(st, cid);
      if (!meta) continue;
      seen.add(cid);
      out.push({
        id: cid,
        labelZh: meta.labelZh || cid,
        labelEn: meta.labelEn || cid,
        shortTag: meta.shortTag || engineTag(cid),
        protocol: builtinProtocol(st, cid),
        installCmd: meta.installCmd || "",
        loginCmd: meta.loginCmd || "",
        downloadUrl: meta.downloadUrl || "",
        detected: engines[cid] || {},
      });
    }
    for (const p of extensible) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      out.push({ ...p, detected: engines[p.id] || {} });
    }
    // Installed first, then priority order
    return out.sort((a, b) => Number(Boolean(b.detected?.installed)) - Number(Boolean(a.detected?.installed)));
  }

  function protocolTag(proto) {
    if (proto === "native") {
      return `<span class="tag blue" title="${esc(L("原生 App-Server 协议：支持流式输出、动态模型与 5h/7d 配额探测", "Native App-Server protocol: streaming, dynamic models & quota windows"))}">Native</span>`;
    }
    if (proto === "acp") {
      return `<span class="tag blue" title="${esc(L("标准 ACP 协议：支持流式步骤、多模型", "Standard ACP: streaming steps, dynamic models"))}">ACP</span>`;
    }
    if (proto === "stream-json") {
      return `<span class="tag violet">Stream JSON</span>`;
    }
    return `<span class="tag plain" title="${esc(L("命令行无头调用：支持直接使用官方账号积分", "Headless CLI execution using your native CLI account"))}">Headless</span>`;
  }

  function renderPresetsTab() {
    const query = view.search.trim().toLowerCase();
    const list = allPresets().filter((p) => {
      if (!query) return true;
      return [p.id, p.labelZh, p.labelEn, p.command, p.installCmd, p.protocol]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(query));
    });

    return `<div class="stack" style="gap:10px">
      <div class="field-hint">${esc(L("直接复用各家官方 CLI 与你的账号积分，无需反代。安装并登录后会自动出现在供应商与角色队列中。", "Reuse native official CLIs and your own account credits directly—no reverse proxy required. After installing and signing in they show up in Providers and role queues automatically."))}</div>
      <div class="search-field" style="max-width:none">
        ${iconSvg("search")}
        <input class="input" type="search" data-cli-field="search" data-focus-key="cli-preset-search" placeholder="${esc(L("搜索 OpenAI Codex、Claude、OpenCode、豆包、Kimi…", "Search OpenAI Codex, Claude, OpenCode, Doubao, Kimi…"))}" value="${esc(view.search)}" />
      </div>
      <div class="cli-preset-list">
        ${list.length
          ? list
              .map((p) => {
                const eng = p.detected || {};
                const installed = Boolean(eng.installed);
                const label = isEn() ? p.labelEn || p.labelZh || p.id : p.labelZh || p.labelEn || p.id;
                const modelCount = (getState()?.cliSubModels?.[p.id] || []).filter((m) => !m.isDefault).length;
                return `<div class="cli-preset-row ${installed ? "installed" : ""}">
                  <div class="engine-avatar brand">${engineIconSvg(p.id, 24)}</div>
                  <div class="cli-preset-main">
                    <div class="cli-preset-title">
                      <span class="truncate">${esc(label)}</span>
                      ${protocolTag(p.protocol)}
                      ${installed
                        ? `<span class="status-pill on"><span class="dot"></span>${esc(L("已安装", "Installed"))}</span>`
                        : `<span class="status-pill off"><span class="dot"></span>${esc(L("未安装", "Not installed"))}</span>`}
                      ${modelCount > 0 ? `<span class="tag plain nums">${esc(L(`${modelCount} 模型`, `${modelCount} models`))}</span>` : ""}
                    </div>
                    <div class="cli-preset-sub mono truncate">
                      ${installed
                        ? esc(eng.version || eng.binaryPath || p.command || "")
                        : esc(p.installCmd || p.command || "")}
                    </div>
                  </div>
                  <div class="cli-preset-actions">
                    ${!installed && isInAppInstallable(getState(), p.id)
                      ? `<button class="btn xs primary" data-action="cli-install-start" data-engine="${esc(p.id)}" data-mode="install" ${view.installBusyId === p.id ? "disabled" : ""}>${iconSvg("download")} ${esc(L("一键安装", "Install"))}</button>`
                      : !installed && p.installCmd
                      ? `<button class="btn xs" data-action="cli-copy" data-text="${esc(p.installCmd)}" title="${esc(p.installCmd)}">${iconSvg("copy")} ${esc(L("安装命令", "Install"))}</button>`
                      : ""}
                  </div>
                </div>
                ${renderInstallBar(p.id, { showLogin: false })}
                ${renderLoginBar(p.id)}`;
              })
              .join("")
          : `<div class="empty-state">${esc(L("没有匹配的 CLI 预设", "No matching CLI presets"))}</div>`}
      </div>
    </div>`;
  }

  return { allPresets, protocolTag, renderPresetsTab };
}
