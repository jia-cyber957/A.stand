/**
 * A.stand v2 — CLI detail "启用模型" section.
 *
 * Owns model discovery (built-in engines, dsh account models, CLI sub-models) and
 * the working-copy whitelist set rendered as toggleable pills.
 */

export const ACTIVE_LOGIN_STATUSES = new Set(["starting", "waiting_browser", "waiting_qr"]);

function modelMultiplier(m, pricingModels) {
  const candidates = [
    m?.cacheMultiplier, m?.multiplier, m?.rateMultiplier, m?.priceMultiplier,
    pricingModels?.[m?.id]?.cacheMultiplier,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (c != null && c !== "" && Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * #48 — disambiguate same-name discovered models (e.g. two `Hy4 flash` pills for
 * `hy4flash-free` x0.00 vs `hy4flash` x0.03). Exact-duplicate ids collapse to one;
 * remaining name collisions get a multiplier suffix first, then the model id.
 * Returns a Map keyed by the (kept) model object identity via index alignment:
 * `{ models, labelFor(index) }` is avoided — callers use `modelPillLabels`.
 */
export function dedupeDiscoveredModels(models) {
  const seenId = new Set();
  const kept = [];
  for (const m of models || []) {
    const key = String(m?.id || "");
    if (key && seenId.has(key)) continue;
    if (key) seenId.add(key);
    kept.push(m);
  }
  return kept;
}

export function modelPillLabels(models, nameOf, pricingModels) {
  const kept = dedupeDiscoveredModels(models);
  const counts = new Map();
  for (const m of kept) {
    const base = String(nameOf(m) || m?.id || "");
    counts.set(base, (counts.get(base) || 0) + 1);
  }
  return kept.map((m) => {
    const base = String(nameOf(m) || m?.id || "");
    if ((counts.get(base) || 0) <= 1) return base;
    const mult = modelMultiplier(m, pricingModels);
    if (mult != null) return `${base} · x${mult.toFixed(2)}`;
    const mid = String(m?.modelId || m?.id || "").trim();
    return mid && mid !== base ? `${base} · ${mid}` : base;
  });
}

export function createModelSection(ctx) {
  const { esc, L, isEn, iconSvg, getState, view } = ctx;

  const refreshing = new Set();

  async function refreshModels() {
    const eid = view.engineId;
    if (!eid || refreshing.has(eid)) return;
    refreshing.add(eid);
    ctx.scheduleRender();
    try {
      const result = await ctx.api(`/api/cli-engines/${encodeURIComponent(eid)}/models/refresh`, { method: "POST" });
      if (view.engineId !== eid) return;
      const fresh = ["updated", "unchanged"].includes(result?.status) && result.count > 0;
      if (!result?.ok || result.engineId !== eid || !result.state?.settings || (!fresh && result.status !== "builtin")) {
        const messages = {
          empty: L("CLI 未返回可用模型，已保留原列表", "No models returned. Previous list kept."),
          timeout: L("获取模型超时，请稍后重试", "Model discovery timed out. Try again."),
          busy: L("CLI 正忙，请稍后重试", "CLI busy. Try again."),
          login_required: L("请先登录并启用当前账号", "Sign in and enable the current account first."),
          unavailable: L("CLI 不可用，请检查安装状态", "CLI unavailable. Check the installation."),
          unsupported: L("此 CLI 不支持自动获取模型", "This CLI cannot list models."),
          superseded: L("账号或配置已变化，请重新获取", "Account or configuration changed. Refresh again."),
        };
        ctx.showToast(messages[result?.status] || L("获取模型失败，请稍后重试", "Could not load models. Try again."), "error");
        return;
      }
      ctx.applyPayload(result);
      if (!view.modelsDirty) initWhitelistSet(eid);
      const count = result.count;
      const message = result.status === "builtin" ? L("使用内置模型清单", "Using the built-in model list")
        : result.status === "unchanged" ? L("模型列表已是最新", "Model list is up to date")
        : L(`已获取 ${count} 个模型`, `Loaded ${count} models`);
      ctx.showToast(message);
    } catch (error) {
      if (view.engineId === eid) ctx.showError(L("获取模型失败", "Could not load models"), error);
    } finally {
      refreshing.delete(eid);
      ctx.scheduleRender();
    }
  }

  function allDiscoveredModels(eid) {
    const st = getState() || {};
    if (eid === "deepseek-harness") {
      const fromDsh = (st.dshModels || []).filter(
        (m) => m && (m.authType === "account" || m.providerId === "deepseek-account")
      );
      if (fromDsh.length) {
        return fromDsh.map((x) => ({
          id: x.id,
          modelName: x.modelName || x.name,
          displayName: x.displayName || x.name || x.modelName || x.id,
          displayNameZh: x.displayName || x.name || x.modelName || x.id,
        }));
      }
      const acctCh = (st.dshChannels || []).find((c) => c.authType === "account" || c.providerId === "deepseek-account");
      if (acctCh?.models?.length) {
        return acctCh.models.map((x) => ({
          id: x.id,
          modelName: x.modelName || x.name,
          displayName: x.name || x.modelName || x.id,
          displayNameZh: x.name || x.modelName || x.id,
        }));
      }
      return [];
    }
    const sub = (Array.isArray(st.cliSubModels?.[eid]) ? st.cliSubModels[eid] : [])
      .filter((m) => m?.id && !/^cli:[^:]+:default$/.test(m.id) && m.id !== "cli-codex-default" && m.id !== "cli-claude-default");
    const concrete = sub.filter((m) => m && !m.isDefault);
    if (concrete.length) return concrete;
    if (eid === "codex") {
      const cm = Array.isArray(st.codexModels) && st.codexModels.length ? st.codexModels : (st.models || []).filter((x) => x.engine === "codex");
      return cm.map((x) => ({
        id: x.id,
        modelName: x.modelName || x.name,
        displayName: x.displayName || x.name || x.modelName || x.id,
        displayNameZh: x.displayName || x.name || x.modelName || x.id,
      }));
    }
    return sub;
  }

  function initWhitelistSet(eid) {
    const st = getState() || {};
    const saved = st.cliModelWhitelist?.[eid];
    const discovered = allDiscoveredModels(eid);
    if (Array.isArray(saved)) {
      view.selectedSet = new Set(saved);
    } else {
      view.selectedSet = new Set(discovered.map((m) => m.id));
    }
  }

  function renderModelsSection(eid) {
    const st = getState() || {};
    const eng = st.engines?.[eid] || {};
    const local = view.accountsData?.account;
    const live = st.cliAccounts?.[eid];
    const liveAcc = (live?.checkedAt || "") > (local?.checkedAt || "") ? live : local || live;
    const loginSess = st.cliLogins?.[eid] || null;
    const loggingIn = ACTIVE_LOGIN_STATUSES.has(loginSess?.status);
    // The #1 default slot alone does not decide sign-in: a promoted/backup profile can be
    // signed in while `cliAccounts[eid].status` still reads `logged_out`.
    const stateProfiles = Array.isArray(st.cliAccountProfiles?.[eid]) ? st.cliAccountProfiles[eid] : [];
    const viewProfiles = Array.isArray(view.accountsData?.profiles) ? view.accountsData.profiles : [];
    const profiles = stateProfiles.length
      ? stateProfiles.map((prof) => ({ ...viewProfiles.find((row) => row?.id === prof.id), ...prof }))
      : viewProfiles;
    const enabledProfiles = profiles.filter((prof) => prof && prof.enabled !== false);
    const hasSignedInAccount =
      eng.loggedIn === true ||
      eng.noAuthRequired === true ||
      eng.status === "ready" ||
      liveAcc?.loggedIn === true ||
      liveAcc?.noAuthRequired === true ||
      enabledProfiles.some((prof) => prof.loggedIn === true || prof.noAuthRequired === true);
    const allProfilesLoggedOut =
      profiles.length > 0 && profiles.every((prof) => prof?.status === "logged_out" || prof?.loggedIn === false);
    const concreteLoggedOut =
      liveAcc?.status === "logged_out" || eng.status === "unauthenticated" || allProfilesLoggedOut;
    const isLoggedOut = !loggingIn && !hasSignedInAccount && eid !== "opencode" && concreteLoggedOut;
    const loading = refreshing.has(eid);
    const discoveredRaw = allDiscoveredModels(eid);
    const discovered = dedupeDiscoveredModels(discoveredRaw);
    const baseNameOf = (m) => (isEn() ? m.displayName || m.modelName || m.id : m.displayNameZh || m.displayName || m.modelName || m.id);
    const pillLabels = modelPillLabels(discovered, baseNameOf, st.settings?.pricing?.models);
    const labelById = new Map(discovered.map((m, i) => [m.id, pillLabels[i]]));
    const selSet = view.selectedSet || new Set(discovered.map((m) => m.id));
    const list = view.modelTab === "selected" ? discovered.filter((m) => selSet.has(m.id)) : discovered;

    const loggedOutNotice =
      isLoggedOut && discovered.length > 0
        ? `<div class="field-hint" style="color:var(--amber)">${esc(L("当前尚未登录：下方为该 CLI 预置/缓存模型清单，完成登录后即可正常调用。", "Not signed in yet: these discovered/cached models will work once signed in."))}</div>`
        : "";

    const pillsHtml = list.length
      ? `<div class="cli-model-pills">
          ${list
            .map((m) => {
              const checked = selSet.has(m.id);
              const name = labelById.get(m.id) || baseNameOf(m);
              return `<button class="cli-model-pill ${checked ? "selected" : ""}" data-action="cd-toggle-model" data-model="${esc(m.id)}">
                <span>${checked ? "✓" : "+"}</span>
                <span>${esc(name)}</span>
              </button>`;
            })
            .join("")}
        </div>`
      : `<div class="field-hint" style="padding:4px 0">${esc(
          discovered.length
            ? L("尚未勾选任何模型，切回「全部发现」点击即可启用。", "No models enabled yet — switch to All discovered.")
            : L("尚未选择模型：该 CLI 尚未发现可用模型，请先完成登录后点「重新获取模型」，再勾选具体模型。", "No model selected yet: no usable model has been discovered for this CLI — sign in, refresh models, then select a specific model.")
        )}</div>`;

    return `<div class="stack" style="gap:9px">
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <div class="seg" role="tablist">
          <button class="seg-btn ${view.modelTab === "all" ? "active" : ""}" data-action="cd-model-tab" data-tab="all">${esc(L("全部发现", "All discovered"))} (${discovered.length})</button>
          <button class="seg-btn ${view.modelTab === "selected" ? "active" : ""}" data-action="cd-model-tab" data-tab="selected">${esc(L("已启用", "Enabled"))} (${discovered.filter((m) => selSet.has(m.id)).length})</button>
        </div>
        <div class="spacer"></div>
        ${discovered.length
          ? `<button class="btn xs" data-action="cd-bulk-models" data-val="all">${esc(L("全选", "Select all"))}</button>
             <button class="btn xs" data-action="cd-bulk-models" data-val="none">${esc(L("全不选", "Clear"))}</button>`
          : ""}
      </div>
      ${loggedOutNotice}
      ${pillsHtml}
      <div class="row" style="gap:8px;flex-wrap:wrap;padding-top:2px">
        <button class="btn xs" data-action="cd-refresh-models" ${loading ? 'disabled aria-busy="true"' : ""}>${iconSvg("refresh")} ${esc(loading ? L("正在获取模型…", "Loading models…") : L("重新获取模型", "Refresh models"))}</button>
      </div>
    </div>`;
  }

  return { allDiscoveredModels, initWhitelistSet, renderModelsSection, refreshModels };
}
