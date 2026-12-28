"""#48 — global Portal (#astand-tooltip-portal) geometry proof on all 4 quota surfaces.

For each surface we hover the first widget that carries a payload, then assert:
exactly one Portal exists, it is visible (opacity>0), and its BoundingBox is 100%
inside [8, vw-8] x [8, vh-8]. A surface with no payload widget FAILs honestly
(no silent skip), matching the exam runner's no-fake-green rule.
"""
import json

from ..pages import new_page
from ..shots import snap_el
from ..state import check

PORTAL_JS = r"""
() => {
  const portals = [...document.querySelectorAll('#astand-tooltip-portal')];
  const tip = portals[0];
  if (!tip) return { found: false, count: 0 };
  const cs = getComputedStyle(tip);
  const r = tip.getBoundingClientRect();
  const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
  const inside = visible && r.width > 0 && r.left >= 8 - 0.5 && r.top >= 8 - 0.5
    && r.right <= window.innerWidth - 8 + 0.5 && r.bottom <= window.innerHeight - 8 + 0.5;
  return {
    found: true, count: portals.length, visible, inside,
    opacity: cs.opacity, visibility: cs.visibility,
    rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
    vw: window.innerWidth, vh: window.innerHeight,
    text: (tip.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    localTips: document.querySelectorAll('.qw-tip').length,
  };
}
"""


def _hover_first(page, selector):
    loc = page.locator(selector)
    for i in range(min(loc.count(), 12)):
        try:
            loc.nth(i).hover(timeout=3000)
        except Exception:  # noqa: BLE001
            continue
        page.wait_for_timeout(450)
        data = page.evaluate(PORTAL_JS)
        if data.get("visible"):
            return data
    return page.evaluate(PORTAL_JS)


def _assert_surface(cid, title, page, selector, shot=None):
    data = _hover_first(page, selector)
    ok = bool(data.get("found")) and data.get("count") == 1 and data.get("inside") and data.get("localTips", 1) == 0
    check(cid, title, ok, json.dumps(data, ensure_ascii=False)[:700])
    if shot and ok:
        try:
            snap_el(page, "#astand-tooltip-portal", shot)
        except Exception as exc:  # noqa: BLE001
            check(cid + ".SHOT", f"{title} 截图", False, str(exc)[:200])
    return data


def exam_portal48(browser, base, token):
    """EX48.1..EX48.4 — sidebar / tray / providers(+modal) / roles Portal geometry."""
    # ① sidebar footer (main window)
    ctx, page = new_page(browser, 1280, 800)
    try:
        page.goto(f"{base}/?uiToken={token}", wait_until="domcontentloaded", timeout=20000)
        page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
        page.wait_for_timeout(500)
        _assert_surface("EX48.1", "#48 Portal① 左侧底栏：悬停额度微件，唯一气泡完整落在视口 [8..] 内",
                        page, ".sidebar-quota-cell [data-qw-tip]", shot="ex48-sidebar-portal.png")

        # ③ provider cards, then the detail modal (hover inside the modal surface).
        # Selectors are scoped to the provider cards / main content: the sidebar
        # strip carries its own [data-qw-tip] widgets, and an unscoped ".qw[...] "
        # locator would hover the sidebar cell instead of the card under test.
        page.click('[data-action="nav"][data-page="providers"]')
        page.wait_for_timeout(800)
        _assert_surface("EX48.3a", "#48 Portal③ 供应商卡片：悬停账号微件，唯一气泡完整落在视口 [8..] 内",
                        page, ".content .pv-card [data-qw-tip]", shot="ex48-provider-portal.png")
        # The first card (Codex, quota mode `none`) legitimately has no tip
        # payload in its modal, so walk the cards until one whose detail modal
        # actually carries a [data-qw-tip] widget is found — then hover inside
        # that modal. Every candidate modal is closed again before continuing.
        opened = False
        engines = page.evaluate("""() => [...document.querySelectorAll(
          '.content .pv-card-top[data-engine]')].map((b) => b.dataset.engine || '')""")
        for eng in engines:
            try:
                page.locator(f'.content .pv-card-top[data-engine="{eng}"]').first.click(timeout=5000)
                page.wait_for_selector(".modal .cli-detail-acc-row", timeout=8000)
                page.wait_for_timeout(400)
                if page.locator(".modal .qw[data-qw-tip]").count() == 0:
                    page.keyboard.press("Escape")
                    page.wait_for_selector(".modal", state="detached", timeout=8000)
                    page.wait_for_timeout(300)
                    continue
                opened = True
                break
            except Exception:  # noqa: BLE001
                try:
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(300)
                except Exception:  # noqa: BLE001
                    pass
                continue
        if opened:
            _assert_surface("EX48.3b", "#48 Portal③ 详情弹窗：弹窗内悬停账号微件，气泡不被弹窗顶边裁切",
                            page, ".modal .qw[data-qw-tip]", shot="ex48-detail-portal.png")
        else:
            check("EX48.3b", "#48 Portal③ 详情弹窗：未能打开详情弹窗实测 Portal（不得静默跳过）", False, "no modal .qw[data-qw-tip]")
        # Always leave the modal closed so the nav click below is not blocked
        # by the overlay intercepting pointer events.
        try:
            if page.locator(".modal").count():
                page.keyboard.press("Escape")
                page.wait_for_selector(".modal", state="detached", timeout=8000)
        except Exception:  # noqa: BLE001
            pass

        # ④ roles queue rows / picker account heads (scoped to main content so
        # the sidebar strip's own widgets cannot satisfy this surface).
        page.click('[data-action="nav"][data-page="roles"]')
        page.wait_for_timeout(800)
        _assert_surface("EX48.4", "#48 Portal④ 角色与队列：悬停队列行额度微件，唯一气泡完整落在视口 [8..] 内",
                        page, ".content .queue-quota [data-qw-tip], .content .qw[data-qw-tip]", shot="ex48-roles-portal.png")
    finally:
        ctx.close()

    # ② tray popover (separate small window document)
    ctx2, tray = new_page(browser, 360, 520)
    try:
        tray.goto(f"{base}/?uiToken={token}&view=tray-popover", wait_until="domcontentloaded", timeout=20000)
        tray.wait_for_selector(".tray-quota-cell", timeout=20000)
        tray.wait_for_timeout(500)
        _assert_surface("EX48.2", "#48 Portal② 托盘浮窗：悬停额度微件，唯一气泡完整落在 360px 视口 [8..] 内",
                        tray, ".tray-quota-cell [data-qw-tip]", shot="ex48-tray-portal.png")
    finally:
        ctx2.close()
    return None
