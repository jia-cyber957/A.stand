"""#36 — global settings, the pricing table and the usage-mode switch (verbatim extract)."""
import json

from .config import OUT_DIR, PROTO_FILES
from .fixtures import api
from .geometry import geometry_issues
from .pages import open_page
from .shots import shoot_prototype, snap, snap_el
from .state import check, track

def open_pricing_cli(page, cli_id):
    """Deterministically open the model-price table and one CLI level (idempotent)."""
    table = page.locator("[data-pricing-table]")
    if table.get_attribute("open") is None:
        page.click("[data-pricing-table] > summary")
    page.wait_for_selector("[data-pricing-table][open]", timeout=8000)
    details = page.locator(f'[data-pricing-cli="{cli_id}"]')
    if details.count() and details.get_attribute("open") is None:
        page.click(f'[data-pricing-cli="{cli_id}"] > summary')
    page.wait_for_selector(f'[data-pricing-cli="{cli_id}"][open]', timeout=8000)


def zone5_settings(page, browser, base, token):
    track["page"] = "zone5"
    open_page(page, "settings")
    order = page.evaluate("""(() => {
      const titles = [...document.querySelectorAll('.content-inner > div > .section-head .section-title')].map((e) => e.textContent.trim());
      const fb = [...document.querySelectorAll('.setting-item')].find((i) => i.innerText.includes('同模型限额切号'));
      return {
        titles, first: titles[0] || '', pricingIndex: titles.indexOf('用量与定价'),
        fallbackTitle: fb ? fb.querySelector('.setting-title')?.textContent.trim() : '',
        fallbackDesc: fb ? fb.querySelector('.setting-desc')?.textContent.trim() : '',
        oldFallback: /限额自动无缝顺延|到点自动切回/.test(document.querySelector('.content').innerText),
      };
    })()""")
    check("Z5.1", "设置大分区顺序 = 调度→自动化与安全→观测与统计→数据与记忆→外观与语言→诊断与日志→网关信息",
          order["titles"] == ["调度", "自动化与安全", "观测与统计", "数据与记忆", "外观与语言",
                              "诊断与日志", "网关信息"],
          json.dumps(order["titles"], ensure_ascii=False))
    check("Z5.2", "D11 新文案：同模型限额切号 + 429/401 同模型备用号 + 不再跨模型降级",
          order["fallbackTitle"] == "同模型限额切号"
          and "429" in order["fallbackDesc"] and "401" in order["fallbackDesc"]
          and "不再跨模型降级" in order["fallbackDesc"] and not order["oldFallback"],
          json.dumps({"title": order["fallbackTitle"], "desc": order["fallbackDesc"]}, ensure_ascii=False))

    collapsed = page.evaluate("""(() => {
      const table = document.querySelector('[data-pricing-table]');
      const row = document.querySelector('.pricing-row');
      return { open: table?.open === true, rowDisplay: row ? getComputedStyle(row).display : 'missing',
        rowH: row ? Math.round(row.getBoundingClientRect().height) : 0,
        rowRects: row ? row.getClientRects().length : 0 };
    })()""")
    check("Z5.3", "单价表默认收起时价格行彻底不渲染（0 高度/0 矩形），不占位、不压下一分区",
          collapsed["open"] is False and collapsed["rowH"] == 0 and collapsed["rowRects"] == 0,
          json.dumps(collapsed))

    cli = "codex" if page.locator('[data-pricing-cli="codex"]').count() else page.evaluate(
        "document.querySelector('[data-pricing-cli]')?.dataset.pricingCli || ''")
    check("Z5.4a", "单价表二级 CLI 列表存在", bool(cli), cli)
    open_pricing_cli(page, cli)
    rows = page.evaluate("""(() => [...document.querySelectorAll('.pricing-row')]
      .filter((r) => r.getClientRects().length > 0).map((r) => ({
        model: r.dataset.pricingRow, inputs: r.querySelectorAll('input').length,
        fields: [...r.querySelectorAll('input')].map((i) => i.dataset.pricingField),
      })))()""")
    check("Z5.4", "每个模型行右侧严格 4 格（输入/输出/缓存/倍率）",
          bool(rows) and all(r["inputs"] == 4 and r["fields"] == ["input", "output", "cache", "ratio"] for r in rows),
          json.dumps(rows[:3], ensure_ascii=False))
    snap(page, "z5-settings-full.png")
    snap_el(page, ".pricing-table", "z5-pricing-table.png")

    # Ratio semantics: cleared -> JSON null + only that one field; explicit 0 -> 0.
    target = "cli:codex:gpt-5-codex"
    if not page.locator(f'[data-pricing-row="{target}"]').count():
        target = rows[0]["model"] if rows else ""
    target_cli = page.evaluate("""(id) => document.querySelector(`[data-pricing-row="${id}"]`)
      ?.closest('[data-pricing-cli]')?.dataset.pricingCli || ''""", target) if target else ""
    if target_cli and target_cli != cli:
        open_pricing_cli(page, target_cli)
    ratio_sel = f'[data-pricing-row="{target}"] [data-pricing-field="ratio"]'
    page.wait_for_selector(ratio_sel, state="visible", timeout=10000)
    check("Z5.5a", "存在可编辑的单模型倍率格", bool(target) and page.locator(ratio_sel).count() > 0, target)
    page.fill(ratio_sel, "0")
    page.dispatch_event(ratio_sel, "change")
    page.wait_for_timeout(900)
    explicit = track["pricing_puts"][-1] if track["pricing_puts"] else ""
    explicit_body = json.loads(explicit) if explicit else {}
    explicit_row = (explicit_body.get("models") or {}).get(target, {})
    check("Z5.5", "显式填 0 时只提交该模型的 cacheMultiplier=0（不夹带其它字段）",
          explicit_row == {"cacheMultiplier": 0}, explicit[:400])

    page.fill(ratio_sel, "")
    page.dispatch_event(ratio_sel, "change")
    page.wait_for_timeout(900)
    cleared = track["pricing_puts"][-1] if track["pricing_puts"] else ""
    cleared_body = json.loads(cleared) if cleared else {}
    cleared_row = (cleared_body.get("models") or {}).get(target, {})
    check("Z5.6", "清空单模型倍率提交 cacheMultiplier:null（继承全局）且只含改动字段",
          cleared_row == {"cacheMultiplier": None} and set(cleared_body.keys()) <= {"models"},
          cleared[:400])

    current_default = page.evaluate("document.querySelector('[data-pricing-default]')?.value || ''")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=15000)
    open_page(page, "settings")
    page.wait_for_timeout(300)
    if target_cli:
        open_pricing_cli(page, target_cli)
    page.wait_for_selector(f'[data-pricing-row="{target}"] [data-pricing-field="ratio"]', state="visible", timeout=10000)
    persisted_ratio = page.input_value(f'[data-pricing-row="{target}"] [data-pricing-field="ratio"]')
    check("Z5.7", "F5 后单模型倍率保持留空（只接受空字符串，不接受全局默认值回填）",
          persisted_ratio == "",
          json.dumps({"value": persisted_ratio, "globalDefault": current_default}))

    geom_set, raw, precise = geometry_issues(page)
    check("Z5.8", "单价表展开态几何 0 问题（折叠内容不压住调度项）", not geom_set,
          json.dumps({"confirmed": geom_set[:4], "raw": raw[:4], "precise": precise[:4]}, ensure_ascii=False)[:800])

    # #36 — switching to 『总消耗』 must never lock the ratio / price table: the inputs stay
    # editable and fully opaque, and the basis really is persisted (and mirrored by the
    # observability KPI).
    raw_mode = page.locator('[data-action="set-usage-mode"][data-mode="raw"]')
    check("Z5.9a", "『总消耗统计口径』切换开关存在（观测与统计分区）", raw_mode.count() > 0,
          f"count={raw_mode.count()}")
    if raw_mode.count():
        raw_mode.first.click()
        page.wait_for_timeout(700)
        open_pricing_cli(page, target_cli or cli)
        mode_state = page.evaluate("""(() => {
          const inputs = [...document.querySelectorAll('[data-pricing-row] input')];
          const def = document.querySelector('[data-pricing-default]');
          const row = document.querySelector('.pricing-row');
          const table = document.querySelector('.pricing-table');
          const presets = [...document.querySelectorAll('[data-action="pricing-default-ratio"]')];
          const pressed = document.querySelector('[data-action="set-usage-mode"][data-mode="raw"]')
            ?.getAttribute('aria-pressed');
          const cs = (el) => (el ? getComputedStyle(el) : null);
          // §2.1 — the ancestor chain may NOT carry pointer-events:none, otherwise the
          // control looks editable but swallows every click.
          const blockedBy = (el) => {
            for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
              if (getComputedStyle(n).pointerEvents === 'none') return (n.className || n.tagName) + '';
            }
            return '';
          };
          return {
            pressed,
            inputs: inputs.length,
            disabled: inputs.filter((i) => i.disabled).length,
            opacity: [...new Set(inputs.map((i) => cs(i).opacity))],
            pointerBlocked: inputs.filter((i) => blockedBy(i)).map((i) => ({
              field: i.dataset.pricingField || 'default', by: blockedBy(i) })),
            defaultDisabled: def ? !!def.disabled : null,
            defaultOpacity: def ? cs(def).opacity : null,
            defaultPointerBlocked: def ? blockedBy(def) : '',
            presetCount: presets.length,
            presetPointerBlocked: presets.filter((p) => blockedBy(p)).map((p) => ({
              text: (p.innerText || '').trim(), by: blockedBy(p) })),
            rowOpacity: row ? cs(row).opacity : null,
            tableOpacity: table ? cs(table).opacity : null,
            rowDisabled: row ? row.getAttribute('aria-disabled') : null,
            tableDisabled: table ? table.getAttribute('aria-disabled') : null,
          };
        })()""")
        persisted = ""
        try:
            persisted = (api(base, token, "/api/settings").get("settings") or {}).get("usageMode") or ""
        except Exception as exc:  # noqa: BLE001
            persisted = f"error:{exc}"[:120]
        check("Z5.9", "切到『总消耗』后倍率与单价表输入仍可编辑（0 个 disabled）且 opacity=1（不被置灰），"
                     "且倍率胶囊/输入框的祖先链 pointer-events 均不为 none",
              mode_state["pressed"] == "true" and mode_state["inputs"] > 0
              and mode_state["disabled"] == 0
              and all(o == "1" for o in mode_state["opacity"])
              and mode_state["defaultDisabled"] is False and mode_state["defaultOpacity"] == "1"
              and mode_state["rowOpacity"] == "1" and mode_state["tableOpacity"] == "1"
              and mode_state["rowDisabled"] is None and mode_state["tableDisabled"] is None
              and not mode_state["pointerBlocked"]
              and not mode_state["defaultPointerBlocked"]
              and not mode_state["presetPointerBlocked"]
              and persisted == "raw",
              json.dumps({"ui": mode_state, "persistedUsageMode": persisted}, ensure_ascii=False)[:900])
        # The basis is live-linked to the observability KPI (#35/#36).
        open_page(page, "observability")
        page.wait_for_timeout(400)
        linked = page.evaluate("""(() => ({
          label: document.querySelector('.obs-kpi-grid .obs-kpi-primary .kpi-label')?.textContent.trim() || '',
          badge: document.querySelector('.obs-mode-badge')?.textContent.trim() || '',
          split: document.querySelector('.obs-kpi-primary .kpi-sub')?.textContent.replace(/\\s+/g, ' ').trim() || '',
        }))()""")
        check("Z5.10", "切到『总消耗』后观测页首卡口径实时联动为『总消耗』（含全额缓存）",
              linked["label"] == "总消耗" and "总消耗" in linked["badge"]
              and linked["split"].count("·") == 2,
              json.dumps(linked, ensure_ascii=False))
        # Restore the default basis so the rest of the suite runs against the shipped default.
        page.click('[data-action="nav"][data-page="settings"]')
        page.wait_for_timeout(400)
        if page.locator('[data-action="set-usage-mode"][data-mode="effective"]').count():
            page.click('[data-action="set-usage-mode"][data-mode="effective"]')
            page.wait_for_timeout(600)
    proto, ready = shoot_prototype(browser, PROTO_FILES["settings"], "z5-settings-proto.png", 1280, 800)
    return {"settings_full": OUT_DIR / "z5-settings-full.png", "settings_proto": proto, "cdn": ready}
