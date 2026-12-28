"""§1 顶栏 / §2.6 窗口按钮 / §3 旧元素清零 / §4 局部特写 — 全站顶栏（#33）."""
import json

from ..geometry import geometry_issues
from ..shots import snap_el
from ..state import check, track
from .exam_common import legacy_scan

TOPBAR_SCOPE_JS = r"""
() => {
  const bar = document.querySelector('header.topbar');
  if (!bar) return { found: false };
  const cs = getComputedStyle(bar);
  const r = bar.getBoundingClientRect();
  const tools = [...bar.querySelectorAll('.topbar-actions .topbar-btn')];
  const win = [...bar.querySelectorAll('.topbar-window .win-btn')];
  const divider = bar.querySelector('.topbar-divider');
  const drag = bar.querySelector('.topbar-drag[data-tauri-drag-region]');
  const inDrag = (el) => !!(drag && drag.contains(el));
  const sidebar = document.querySelector('.sidebar');
  const content = document.querySelector('.content');
  const cr = content?.getBoundingClientRect();
  return {
    found: true,
    height: Math.round(r.height),
    width: Math.round(r.width),
    top: Math.round(r.top),
    borderWidth: cs.borderTopWidth + '/' + cs.borderBottomWidth,
    borderTop: cs.borderTopWidth,
    borderRight: cs.borderRightWidth,
    borderBottom: cs.borderBottomWidth,
    borderLeft: cs.borderLeftWidth,
    hasBorder: parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderBottomWidth) > 0,
    dragCount: bar.querySelectorAll('[data-tauri-drag-region]').length,
    dragRect: drag ? (() => { const d = drag.getBoundingClientRect();
      return { left: Math.round(d.left), right: Math.round(d.right), top: Math.round(d.top), bottom: Math.round(d.bottom) }; })() : null,
    toolActions: tools.map((b) => b.dataset.action || ''),
    toolLabels: tools.map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()),
    toolTexts: tools.map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()),
    toolInDrag: tools.map(inDrag),
    windowActions: win.map((b) => b.dataset.action || ''),
    windowGlyphs: win.map((b) => (b.innerText || '').trim()),
    windowInDrag: win.map(inDrag),
    divider: divider ? (() => { const d = divider.getBoundingClientRect();
      const st = getComputedStyle(divider);
      return { width: Math.round(d.width), height: Math.round(d.height),
               borderLeft: st.borderLeftWidth, bg: st.backgroundColor }; })() : null,
    sidebarLeft: sidebar ? Math.round(sidebar.getBoundingClientRect().left) : -1,
    sidebarTop: sidebar ? Math.round(sidebar.getBoundingClientRect().top) : -1,
    sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : -1,
    topbarInsideSidebar: !!(sidebar && bar.parentElement && (sidebar === bar.parentElement || sidebar.contains(bar))),
    contentTop: cr ? Math.round(cr.top) : -1,
    contentLeft: cr ? Math.round(cr.left) : -1,
    contentHeaderCount: document.querySelectorAll('.content header, .content-inner header').length,
    headerCount: document.querySelectorAll('header').length,
  };
}
"""


def exam_topbar(page):
    """EX1.1 / EX1.2 / EX2.6 / EX3.1 / EX4.1 — the single 38px topbar."""
    track["page"] = "exam:topbar"
    data = page.evaluate(TOPBAR_SCOPE_JS)
    # 「无边框」= 无窗口边框（INTERACTIONS 模块 13：Tauri decorations:false）且顶栏本身没有
    # 四边外框；原型 04-providers/providers.html:195 的定稿顶栏是 border-b，故下边 1px 合法，
    # 顶/左/右三边必须为 0。
    frame_borderless = (data.get("borderTop") == "0px" and data.get("borderLeft") == "0px"
                        and data.get("borderRight") == "0px"
                        and data.get("borderBottom") in ("0px", "1px"))
    check("EX1.1", "#33 顶栏改动范围：38px 单行（无四边外框，原型 border-b 允许下边 1px）+ 左/中 data-tauri-drag-region + 右侧 更新·账号打码·EN·☀ + 1px 分割线 + — □ ×",
          data.get("found") and data["height"] == 38 and frame_borderless
          and data["dragCount"] >= 1 and data["divider"] is not None
          and (data["divider"]["width"] == 1 or data["divider"]["borderLeft"] == "1px")
          and set(data["windowActions"]) == {"win-minimize", "win-toggle-maximize", "win-hide"}
          and set(data["windowGlyphs"]) == {"—", "□", "×"}
          and "check-updates" in data["toolActions"]
          and "toggle-privacy-mask" in data["toolActions"]
          and "set-lang" in data["toolActions"]
          and "cycle-theme" in data["toolActions"],
          json.dumps(data, ensure_ascii=False)[:1100])
    check("EX1.2", "#33 禁动区：左侧边栏与各页主内容区未被顶栏改写（顶栏不在侧栏内、内容区无第二 header、侧栏宽度未变）",
          not data["topbarInsideSidebar"] and data["contentHeaderCount"] == 0
          and data["headerCount"] == 1 and data["sidebarWidth"] > 0
          and data["sidebarLeft"] >= 0 and data["contentTop"] >= data["height"],
          json.dumps({k: data.get(k) for k in ("topbarInsideSidebar", "sidebarLeft", "sidebarWidth",
                                               "sidebarTop", "contentTop", "contentLeft",
                                               "contentHeaderCount", "headerCount")}, ensure_ascii=False)[:600])

    # §2.6 — the drag region must not swallow the tool / window buttons, and clicking the
    # window controls outside Tauri must not raise a console error.
    not_in_drag = not any(data["toolInDrag"]) and not any(data["windowInDrag"])
    before_errors = len([e for e in track["errors"] if e["page"] == track["page"]])
    for action in ("win-minimize", "win-toggle-maximize", "win-hide"):
        try:
            page.click(f'[data-action="{action}"]', force=True, timeout=4000)
        except Exception:
            pass
    page.wait_for_timeout(500)
    after_errors = [e for e in track["errors"] if e["page"] == track["page"]][before_errors:]
    check("EX2.6", "顶栏：工具按钮与三个窗口按钮都不在 data-tauri-drag-region 内；非 Tauri 环境点窗口按钮 0 console error",
          not_in_drag and not after_errors,
          json.dumps({"toolInDrag": data["toolInDrag"], "windowInDrag": data["windowInDrag"],
                      "newErrors": after_errors}, ensure_ascii=False)[:700])

    scan = legacy_scan(page)
    check("EX3.1", "§3 顶栏旧元素清零：每页包屑行 count === 0、每页 <header> 数量恰好 1",
          scan["crumbCount"] == 0 and scan["headerCount"] == 1 and scan["contentHeaderCount"] == 0,
          json.dumps({"crumbCount": scan["crumbCount"], "crumbText": scan["crumbText"],
                      "headerCount": scan["headerCount"],
                      "contentHeaderCount": scan["contentHeaderCount"]}, ensure_ascii=False)[:600])

    # §4.1 — the named close-up: right-hand tool group + window button group.
    ok = True
    detail = {}
    for name, selector in (("ex4-topbar-tools.png", ".topbar-actions"),
                           ("ex4-topbar-window.png", ".topbar-window")):
        try:
            snap_el(page, selector, name)
        except Exception as exc:  # noqa: BLE001
            ok = False
            detail[name] = str(exc)[:200]
    check("EX4.1", "§4 局部特写：顶栏右侧工具组 + 窗口按钮组各拍 1 张 locator.screenshot()",
          ok, json.dumps(detail, ensure_ascii=False)[:400])
    return data
