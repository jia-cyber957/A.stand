"""§1 全局设置 / §2.1 口径切换全链路 / §6 流程 9 后台刷新不打断输入 — 设置页（#36）。"""
import json

from ..fixtures import api
from ..pages import open_page
from ..shots import snap_el
from ..state import check, note, track
from .exam_common import legacy_scan

SETTINGS_SCOPE_JS = r"""
() => {
  const content = document.querySelector('.content');
  const titles = [...document.querySelectorAll('.content-inner > div > .section-head .section-title')]
    .map((e) => e.textContent.trim());
  const modeItem = content?.querySelector('.obs-mode-setting');
  const seg = modeItem?.querySelector('.obs-usage-mode');
  const modeButtons = [...(seg?.querySelectorAll('[data-action="set-usage-mode"]') || [])].map((b) => ({
    mode: b.dataset.mode || '', text: (b.innerText || '').replace(/\s+/g, ' ').trim(),
    pressed: b.getAttribute('aria-pressed'),
  }));
  const blockedBy = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.pointerEvents === 'none') return (n.className || n.tagName) + '';
    }
    return '';
  };
  const ratioPresets = [...document.querySelectorAll('[data-action="pricing-default-ratio"]')].map((b) => ({
    text: (b.innerText || '').trim(), disabled: !!b.disabled,
    // The 倍率胶囊 must be clickable too: the ancestor chain may not carry pointer-events:none.
    pointerBlockedBy: blockedBy(b),
  }));
  const inputs = [...document.querySelectorAll('[data-pricing-default], [data-pricing-row] input')].map((i) => ({
    field: i.dataset.pricingField || 'default',
    disabled: !!i.disabled,
    opacity: getComputedStyle(i).opacity,
    pointerBlockedBy: blockedBy(i),
  }));
  return {
    titles,
    modeItemFound: !!modeItem,
    modeTitle: modeItem?.querySelector('.setting-title')?.textContent.trim() || '',
    modeButtons,
    ratioPresets,
    inputs,
    pricingTable: !!content?.querySelector('[data-pricing-table]'),
    pricingCliCount: document.querySelectorAll('[data-pricing-cli]').length,
    usagePricingText: (content?.innerText || '').includes('用量与定价'),
    text: (content?.innerText || '').replace(/\s+/g, ' ').trim(),
  };
}
"""


def _open_pricing_table(page, cli_id="codex"):
    table = page.locator("[data-pricing-table]")
    if table.get_attribute("open") is None:
        page.click("[data-pricing-table] > summary")
    page.wait_for_selector("[data-pricing-table][open]", timeout=8000)
    details = page.locator(f'[data-pricing-cli="{cli_id}"]')
    if details.count() and details.get_attribute("open") is None:
        page.click(f'[data-pricing-cli="{cli_id}"] > summary')
    page.wait_for_selector(f'[data-pricing-cli="{cli_id}"][open]', timeout=8000)


def _obs_kpi(page):
    open_page(page, "observability")
    page.wait_for_timeout(700)
    return page.evaluate("""() => ({
      label: document.querySelector('.obs-kpi-grid .obs-kpi-primary .kpi-label')?.textContent.trim() || '',
      value: document.querySelector('.obs-kpi-grid .obs-kpi-primary .kpi-value')?.textContent.trim() || '',
      sub: document.querySelector('.obs-kpi-grid .obs-kpi-primary .kpi-sub')?.textContent.replace(/\\s+/g, ' ').trim() || '',
    })""")


def exam_settings(page, base, token):
    """EX1.11 / EX1.12 / EX2.1 / EX3.5 / EX4.7 / EX6.11 — global settings."""
    track["page"] = "exam:settings"
    open_page(page, "settings")
    page.wait_for_timeout(800)
    data = page.evaluate(SETTINGS_SCOPE_JS)

    check("EX1.11", "#36 全局设置改动范围：分区更名为『观测与统计』+ 顶部『总消耗统计口径』二选一",
          "观测与统计" in data["titles"] and data["modeItemFound"]
          and data["modeTitle"] == "总消耗统计口径"
          and {b["mode"] for b in data["modeButtons"]} == {"effective", "raw"},
          json.dumps({"titles": data["titles"], "modeTitle": data["modeTitle"],
                      "modeButtons": data["modeButtons"]}, ensure_ascii=False)[:800])
    check("EX1.12", "#36 禁动区：调度、自动化与安全等既有分组顺序与存在性未被改版影响",
          data["titles"][:2] == ["调度", "自动化与安全"]
          and "数据与记忆" in data["titles"] and "外观与语言" in data["titles"]
          and "诊断与日志" in data["titles"] and "网关信息" in data["titles"],
          json.dumps({"titles": data["titles"]}, ensure_ascii=False)[:600])

    # ── §2.1 the full basis switch flow ───────────────────────────────────────
    effective_kpi = _obs_kpi(page)
    open_page(page, "settings")
    page.wait_for_timeout(500)
    page.click('[data-action="set-usage-mode"][data-mode="raw"]')
    page.wait_for_timeout(900)
    _open_pricing_table(page)
    raw_ui = page.evaluate(SETTINGS_SCOPE_JS)
    raw_kpi = _obs_kpi(page)
    persisted = (api(base, token, "/api/settings").get("settings") or {}).get("usageMode") or ""

    disabled = [i for i in raw_ui["inputs"] if i["disabled"]]
    faded = [i for i in raw_ui["inputs"] if i["opacity"] != "1"]
    blocked = [i for i in raw_ui["inputs"] if i["pointerBlockedBy"]]
    preset_disabled = [p for p in raw_ui["ratioPresets"] if p["disabled"]]
    preset_blocked = [p for p in raw_ui["ratioPresets"] if p.get("pointerBlockedBy")]
    check("EX2.1", "§2.1 切到『总消耗（含全额缓存）』：倍率胶囊/倍率输入框/模型单价表全部输入框 0 disabled、opacity=1、无 pointer-events:none（含祖先继承）",
          not disabled and not faded and not blocked and not preset_disabled
          and not preset_blocked
          and raw_ui["inputs"] and raw_ui["ratioPresets"],
          json.dumps({"inputs": len(raw_ui["inputs"]), "disabled": disabled, "faded": faded,
                      "pointerBlocked": blocked, "ratioPresets": raw_ui["ratioPresets"],
                      "presetDisabled": preset_disabled, "presetPointerBlocked": preset_blocked},
                     ensure_ascii=False)[:900])
    check("EX2.1c", "§2.1 切到『总消耗』后观测首卡标题变『总消耗』且主数字为原始总量（含全额缓存，与有效口径不同）",
          raw_kpi["label"] == "总消耗" and raw_kpi["value"] != effective_kpi["value"]
          and raw_kpi["value"] and persisted == "raw",
          json.dumps({"effective": effective_kpi, "raw": raw_kpi, "persisted": persisted},
                     ensure_ascii=False)[:700])

    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
    open_page(page, "settings")
    page.wait_for_timeout(700)
    after_reload = page.evaluate("""() => ({
      pressed: document.querySelector('[data-action="set-usage-mode"][data-mode="raw"]')?.getAttribute('aria-pressed') || '',
      mode: document.querySelector('[data-action="set-usage-mode"][data-mode="raw"]')?.classList.contains('active') || false,
    })""")
    check("EX2.1d", "§2.1 F5 后『总消耗』口径保留（按钮仍为选中态）",
          after_reload["pressed"] == "true" and after_reload["mode"],
          json.dumps(after_reload, ensure_ascii=False)[:400])

    page.click('[data-action="set-usage-mode"][data-mode="effective"]')
    page.wait_for_timeout(900)
    _open_pricing_table(page)
    back_ui = page.evaluate(SETTINGS_SCOPE_JS)
    back_kpi = _obs_kpi(page)
    back_persisted = (api(base, token, "/api/settings").get("settings") or {}).get("usageMode") or ""
    check("EX2.1e", "§2.1 切回『有效总消耗』：同样 0 disabled、opacity=1、无 pointer-events:none（含祖先继承），倍率胶囊同样可点击，且首卡标题回到『有效总消耗』",
          back_kpi["label"] == "有效总消耗" and back_persisted == "effective"
          and not [i for i in back_ui["inputs"] if i["disabled"]]
          and not [i for i in back_ui["inputs"] if i["opacity"] != "1"]
          and not [i for i in back_ui["inputs"] if i["pointerBlockedBy"]]
          and not [p for p in back_ui["ratioPresets"] if p.get("pointerBlockedBy")],
          json.dumps({"kpi": back_kpi, "persisted": back_persisted,
                      "inputs": len(back_ui["inputs"]),
                      "presetPointerBlocked": [p for p in back_ui["ratioPresets"]
                                               if p.get("pointerBlockedBy")]},
                     ensure_ascii=False)[:700])

    scan = legacy_scan(page)
    check("EX3.5", "§3 设置页旧元素清零：无『用量与定价』文案、无包屑、仅 1 个 <header>",
          not data["usagePricingText"] and scan["crumbCount"] == 0 and scan["headerCount"] == 1,
          json.dumps({"usagePricingText": data["usagePricingText"],
                      "crumbCount": scan["crumbCount"], "headerCount": scan["headerCount"]},
                     ensure_ascii=False)[:500])

    # §6 flow 9 — observation only (the exam marks it as non-blocking).
    try:
        page.evaluate("""() => document.querySelector('[data-action="strategy-edit"]')?.click()""")
        page.wait_for_selector("#strategy-prompt", timeout=8000)
        page.fill("#strategy-prompt", "QA 观察：后台刷新不打断输入")
        typed = page.input_value("#strategy-prompt")
        page.wait_for_timeout(4000)
        survived = page.input_value("#strategy-prompt")
        title = page.inner_text(".modal-title")
        page.click('.modal [data-action="close-modal"]')
        page.wait_for_timeout(300)
        note("EX6.11", "§6 流程 9 观察项（考卷明确『仅观察，不作阻塞项』）",
             json.dumps({"modalTitle": title, "typed": typed, "afterBackgroundRefresh": survived,
                         "kept": typed == survived}, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001
        note("EX6.11", "§6 流程 9 观察项（考卷明确『仅观察，不作阻塞项』）", f"not observed: {exc}"[:300])

    shots = []
    try:
        open_page(page, "settings")
        page.wait_for_timeout(600)
        snap_el(page, ".obs-mode-setting", "ex4-settings-basis-toggle.png")
        shots.append("basis")
        snap_el(page, ".settings-group:has(.obs-mode-setting) [data-pricing-default]", "ex4-settings-ratio.png")
        shots.append("ratio")
        _open_pricing_table(page)
        snap_el(page, ".pricing-table", "ex4-settings-pricing-table.png")
        shots.append("table")
    except Exception as exc:  # noqa: BLE001
        shots.append(f"error:{exc}"[:160])
    check("EX4.7", "§4 局部特写：设置页『总消耗统计口径』切换 + 倍率 + 单价表三级展开各 1 张 locator.screenshot",
          all(s in shots for s in ("basis", "ratio", "table")),
          json.dumps({"shots": shots}, ensure_ascii=False)[:500])
    return data
