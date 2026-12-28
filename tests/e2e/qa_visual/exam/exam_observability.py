"""§1 观测 / §2.2 统计设置跳转 / §2.3 中枢胶囊 / §6 中盒与局域网 IP — 观测页（#35）。"""
import json
import re

from ..config import DESKTOP_HTML
from ..pages import open_page
from ..shots import snap_el
from ..state import check, note, track
from .exam_common import in_viewport, legacy_scan

OBS_SCOPE_JS = r"""
() => {
  const content = document.querySelector('.content');
  const hub = content?.querySelector('.obs-flow-hub');
  const addr = hub?.querySelector('.obs-hub-addr');
  const logo = hub?.querySelector('.obs-hub-logo');
  const name = hub?.querySelector('.obs-hub-name');
  const pill = hub?.querySelector('.obs-policy-pill');
  const primary = content?.querySelector('.obs-kpi-grid .obs-kpi-primary');
  const addrStyle = addr ? getComputedStyle(addr) : null;
  const text = document.body.innerText || '';
  return {
    hubFound: !!hub,
    logo: (logo?.textContent || '').trim(),
    name: (name?.textContent || '').trim(),
    addr: (addr?.textContent || '').trim(),
    addrFont: addrStyle?.fontFamily || '',
    addrSize: addrStyle?.fontSize || '',
    pill: (pill?.innerText || '').replace(/\s+/g, ' ').trim(),
    pillAction: pill?.dataset.action || '',
    primaryLabel: primary?.querySelector('.kpi-label')?.textContent.trim() || '',
    primaryValue: primary?.querySelector('.kpi-value')?.textContent.trim() || '',
    primarySub: primary?.querySelector('.kpi-sub')?.textContent.replace(/\s+/g, ' ').trim() || '',
    flowBoxes: content?.querySelectorAll('.obs-flow-box').length || 0,
    heatCells: content?.querySelectorAll('.obs-heat-grid .obs-heat-cell').length || 0,
    heatCols: content?.querySelector('.obs-heat-grid')
      ? getComputedStyle(content.querySelector('.obs-heat-grid')).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0,
    engineRows: content?.querySelectorAll('.obs-engine-row').length || 0,
    engineMetrics: [...(content?.querySelectorAll('.obs-engine-row') || [])]
      .map((r) => r.querySelectorAll('.obs-engine-metrics > span').length),
    statsBtn: !!content?.querySelector('[data-action="obs-goto-pricing"]'),
    lanIp: (text.match(/\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) || []),
    subtitle: (text.match(/观测\s*用量与链路/g) || []).length,
    headCount: document.querySelectorAll('header').length,
    crumbCount: document.querySelectorAll('.topbar-crumb, .crumb-sep, .breadcrumb, [data-crumb], .crumbs, .page-crumb').length,
  };
}
"""


def exam_observability(page):
    """EX1.9 / EX1.10 / EX2.2 / EX2.3 / EX3.4 / EX6.9 / EX6.10 / EX4.5 / EX4.6."""
    track["page"] = "exam:observability"
    open_page(page, "observability")
    page.wait_for_timeout(800)
    data = page.evaluate(OBS_SCOPE_JS)

    check("EX1.9", "#35 观测页改动范围：去副标题行 + 首卡『有效总消耗/总消耗』+『入 · 出 · 缓』三段 + 三盒链路 + 『统计设置』跳转入口",
          data["subtitle"] == 0 and data["primaryLabel"] in ("有效总消耗", "总消耗")
          and data["primarySub"].count("·") == 2
          and data["flowBoxes"] == 3 and data["statsBtn"],
          json.dumps({k: data[k] for k in ("primaryLabel", "primaryValue", "primarySub", "flowBoxes",
                                           "statsBtn", "subtitle")}, ensure_ascii=False)[:700])
    check("EX1.10", "#35 禁动区：50 周热力图与下游引擎消耗行（4 项指标）未被改版影响",
          data["heatCols"] == 50 and data["heatCells"] > 0 and data["engineRows"] > 0
          and all(n == 4 for n in data["engineMetrics"]),
          json.dumps({"heatCols": data["heatCols"], "heatCells": data["heatCells"],
                      "engineRows": data["engineRows"], "engineMetrics": data["engineMetrics"]},
                     ensure_ascii=False)[:600])
    check("EX6.9", "§6 三盒链路中盒：Logo + 『A.stand』+ 等宽小字本地回环地址 127.0.0.1:<端口> + 策略胶囊",
          data["hubFound"] and data["logo"] and data["name"] == "A.stand"
          and re.fullmatch(r"127\.0\.0\.1:\d{1,5}", data["addr"] or "") is not None
          and "mono" in (data["addrFont"] or "").lower()
          and bool(data["pill"]) and data["pillAction"] == "obs-goto-strategy",
          json.dumps({k: data[k] for k in ("logo", "name", "addr", "addrFont", "addrSize", "pill", "pillAction")},
                     ensure_ascii=False)[:800])
    check("EX6.10", "§6 追加旧元素清零：观测页 DOM 中局域网 IP（192.168. / 10. / 172.16-31.）count === 0",
          not data["lanIp"], json.dumps({"lanIp": data["lanIp"]}, ensure_ascii=False)[:400])
    check("EX3.4", "§3 观测页旧元素清零：无『观测 用量与链路』副标题行、无面包屑、仅 1 个 <header>",
          data["subtitle"] == 0 and data["crumbCount"] == 0 and data["headCount"] == 1,
          json.dumps({k: data[k] for k in ("subtitle", "crumbCount", "headCount")}, ensure_ascii=False)[:400])

    # §2.2 — 统计设置 jumps to the settings page and scrolls the 观测与统计 block into view.
    page.click('[data-action="obs-goto-pricing"]')
    page.wait_for_selector("#settings-observability", timeout=12000)
    page.wait_for_timeout(900)
    view = in_viewport(page, "#settings-observability")
    page_state = page.evaluate("""() => document.querySelector('.nav-item.active')?.dataset.page || ''""")
    check("EX2.2", "§2.2 观测页『统计设置』→ 跳到全局设置并滚动定位到『观测与统计』区块（区块在视口内）",
          page_state == "settings" and view.get("found") and view.get("visible"),
          json.dumps({"page": page_state, "view": view}, ensure_ascii=False)[:700])

    # §2.3 — the hub strategy capsule jumps to the roles page and lands on the strategy card.
    open_page(page, "observability")
    page.wait_for_timeout(700)
    pill_text = page.evaluate("""() => (document.querySelector('.obs-policy-pill')?.innerText || '').replace(/\\s+/g, ' ').trim()""")
    page.click(".obs-policy-pill")
    page.wait_for_selector(".role-card.oracle", timeout=12000)
    page.wait_for_timeout(700)
    strategy_view = in_viewport(page, '[data-zone="page"] .strategy-card')
    roles_state = page.evaluate("""() => document.querySelector('.nav-item.active')?.dataset.page || ''""")
    bundle_has_fallback = "额度优先" in (DESKTOP_HTML.read_text(encoding="utf-8") if DESKTOP_HTML.is_file() else "")
    check("EX2.3", "§2.3 三盒链路中枢策略胶囊（原型的『额度优先 ›』= 当前生效策略 + › 跳转标记）→ 点击跳到角色与队列策略卡",
          roles_state == "roles" and strategy_view.get("found") and strategy_view.get("visible")
          and pill_text.endswith("›") and bundle_has_fallback,
          json.dumps({"pill": pill_text, "page": roles_state, "strategyCard": strategy_view,
                      "bundleHasFallbackWording": bundle_has_fallback}, ensure_ascii=False)[:800])
    note("EX2.3.INFO", "中枢胶囊文案口径",
         f"实机显示『{pill_text}』（当前生效策略）；原型默认文案『额度优先 ›』为未激活策略时的回落文案，"
         f"已随构建产物校验存在={bundle_has_fallback}")

    shots = []
    try:
        # The first card lives on the observability page - EX2.3 left the console on roles.
        open_page(page, "observability")
        page.wait_for_timeout(600)
        snap_el(page, ".obs-kpi-grid .obs-kpi-primary", "ex4-obs-first-card.png")
        shots.append("kpi")
    except Exception as exc:  # noqa: BLE001
        shots.append(f"error:{exc}"[:160])
    try:
        open_page(page, "observability")
        page.wait_for_timeout(500)
        snap_el(page, ".obs-flow-hub", "ex4-obs-hub.png")
        shots.append("hub")
    except Exception as exc:  # noqa: BLE001
        shots.append(f"error:{exc}"[:160])
    check("EX4.5", "§4 局部特写：观测首卡（入 · 出 · 缓 行）1 张 + §4 追加：三盒链路中枢 1 张 locator.screenshot",
          "kpi" in shots and "hub" in shots, json.dumps({"shots": shots}, ensure_ascii=False)[:400])
    return data
