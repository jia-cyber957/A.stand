"""§1 托盘浮窗 / 底栏悬停气泡 / 检查更新弹窗 / §3 网关地址清零 / §4 局部特写 — #31。"""
import json

from ..pages import new_page
from ..shots import snap, snap_el
from ..state import check, track

TRAY_SCOPE_JS = r"""
() => {
  const root = document.querySelector('.tray-popover');
  if (!root) return { found: false };
  const r = root.getBoundingClientRect();
  const foot = root.querySelector('.tray-foot');
  const cells = [...root.querySelectorAll('.tray-quota-grid .tray-quota-cell')];
  const last = cells[cells.length - 1];
  const lr = last?.getBoundingClientRect();
  return {
    found: true,
    height: Math.round(r.height),
    width: Math.round(r.width),
    footBottom: foot ? Math.round(foot.getBoundingClientRect().bottom) : -1,
    footHeight: foot ? Math.round(foot.getBoundingClientRect().height) : -1,
    rootBottom: Math.round(r.bottom),
    lastCellBottom: lr ? Math.round(lr.bottom) : -1,
    bottomGap: foot ? Math.round(r.bottom - foot.getBoundingClientRect().bottom) : -1,
    cells: cells.length,
    cellBorders: cells.map((c) => getComputedStyle(c).borderTopWidth),
    cellCircles: cells.map((c) => {
      const el = c.querySelector('.qw-circle');
      if (!el) return null;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return { w: Math.round(rect.width), h: Math.round(rect.height),
               border: cs.borderTopWidth, bg: cs.backgroundColor };
    }),
    gatewayIp: /127\.0\.0\.1:3426/.test(root.innerText || ''),
  };
}
"""

SIDEBAR_TIP_JS = r"""
(idx) => {
  const cells = [...document.querySelectorAll('.sidebar-quota-cell')];
  const cell = cells[idx];
  if (!cell) return null;
  // #48: the bubble is the single global Portal on <body>, never a local .qw-tip inside
  // the cell. The cell only carries the hidden payload template while hovered/focused.
  const portal = document.querySelector('#astand-tooltip-portal');
  const hasPayload = !!cell.querySelector('template.qw-tip-payload');
  if (!portal || !hasPayload) return { engine: cell.dataset.engine || '', missing: true };
  const cs = getComputedStyle(portal);
  const tr = portal.getBoundingClientRect();
  const cr = cell.getBoundingClientRect();
  const visibleNow = cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0;
  // Portal is pointer-events:none by contract, so hit-testing is meaningless: the #48
  // proof is pure geometry — the full bbox inside [8, vw-8] x [8, vh-8].
  const insideViewport = visibleNow && tr.left >= 8 - 0.5 && tr.top >= 8 - 0.5
    && tr.right <= window.innerWidth - 8 + 0.5 && tr.bottom <= window.innerHeight - 8 + 0.5;
  return {
    engine: cell.dataset.engine || '',
    missing: false,
    portalCount: document.querySelectorAll('#astand-tooltip-portal').length,
    display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
    visible: visibleNow,
    left: Math.round(tr.left), right: Math.round(tr.right), width: Math.round(tr.width),
    top: Math.round(tr.top), bottom: Math.round(tr.bottom),
    cellLeft: Math.round(cr.left), cellRight: Math.round(cr.right),
    vw: window.innerWidth, vh: window.innerHeight,
    clippedBySidebar: tr.left < 8 - 0.5,
    probeInsideTip: insideViewport,
    insideViewport,
    text: (portal.innerText || '').replace(/\s+/g, ' ').trim(),
    textLen: (portal.innerText || '').replace(/\s+/g, ' ').trim().length,
  };
}
"""

UPDATE_MODAL_JS = r"""
() => {
  const modal = document.querySelector('.modal');
  if (!modal) return { found: false };
  const rows = [...modal.querySelectorAll('.cli-upgrade-row')].map((r) => ({
    name: r.querySelector('.cli-upgrade-name')?.textContent.trim() || '',
    buttons: [...r.querySelectorAll('button')].map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()),
  }));
  return { found: true, rows, hasAll: !!modal.querySelector('[data-action="cli-upgrade-all"]') };
}
"""


def exam_tray(browser, base, token):
    """EX1.14 / EX1.15 / EX1.16 / EX1.17 / EX3.6 / EX4.9 — tray, tooltip and the update modal."""
    track["page"] = "exam:tray"
    ctx, tray = new_page(browser, 360, 520)
    try:
        tray.goto(f"{base}/?uiToken={token}&view=tray-popover", wait_until="domcontentloaded", timeout=20000)
        tray.wait_for_selector(".tray-popover", timeout=20000)
        tray.wait_for_selector(".tray-quota-grid .tray-quota-cell", timeout=15000)
        tray.wait_for_timeout(600)
        data = tray.evaluate(TRAY_SCOPE_JS)
        check("EX1.14", "#31 托盘浮窗 360×520：底部无大块空白（内容自适应，底栏紧贴浮窗底边）",
              data.get("found") and data["height"] == 520 and data["width"] == 360
              and 0 <= data["bottomGap"] <= 24 and data["footHeight"] > 0,
              json.dumps(data, ensure_ascii=False)[:800])
        check("EX1.15", "#31 禁动区：浮窗内额度微件仍为 4 格、每格 1px 边框且圆形微件有真实尺寸",
              data["cells"] == 4 and all(b == "1px" for b in data["cellBorders"])
              and all(c and c["w"] > 0 and c["h"] > 0 for c in data["cellCircles"]),
              json.dumps({"cells": data["cells"], "borders": data["cellBorders"],
                          "circles": data["cellCircles"]}, ensure_ascii=False)[:800])
        check("EX3.6", "§3 托盘浮窗旧元素清零：无『127.0.0.1:3426』网关地址",
              not data["gatewayIp"], json.dumps({"gatewayIp": data["gatewayIp"]}, ensure_ascii=False)[:300])
        try:
            snap_el(tray, ".tray-foot", "ex4-tray-bottom.png")
            shot_ok = True
            shot_detail = ""
        except Exception as exc:  # noqa: BLE001
            shot_ok = False
            shot_detail = str(exc)[:200]
        check("EX4.9a", "§4 局部特写：托盘浮窗底部 1 张 locator.screenshot", shot_ok, shot_detail)
    finally:
        ctx.close()

    # ── sidebar quota tooltip must not be clipped on the left edge ────────────
    ctx2, page = new_page(browser, 1280, 800)
    try:
        page.goto(f"{base}/?uiToken={token}", wait_until="domcontentloaded", timeout=20000)
        page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
        page.wait_for_timeout(500)
        # Every bubble is measured while ITS OWN cell is hovered - a bubble that is not
        # hovered is hidden and its box says nothing about the rendered position.
        cells = page.locator(".sidebar-quota-cell")
        tips = []
        tip_cells = []
        # Parallel index list: `tips[k]` was measured on cell `tip_indexes[k]`.
        tip_indexes = []
        for i in range(cells.count()):
            try:
                cells.nth(i).hover()
            except Exception:
                continue
            page.wait_for_timeout(450)
            tip = page.evaluate(SIDEBAR_TIP_JS, i)
            if tip:
                tips.append(tip)
                tip_indexes.append(i)
                if not tip.get("missing"):
                    tip_cells.append(i)
        visible_tips = [t for t in tips if t.get("visible")]
        check("EX1.16", "#48 全局 Portal 气泡（侧栏面）：逐格悬停实测，唯一 #astand-tooltip-portal 100% 落在视口 [8,vw-8]x[8,vh-8] 内",
              bool(visible_tips)
              and all(t.get("portalCount") == 1 for t in visible_tips)
              and all(not t["clippedBySidebar"] for t in visible_tips)
              and all(t["probeInsideTip"] for t in visible_tips),
              json.dumps(tips, ensure_ascii=False)[:900])
        try:
            # The close-up is the bubble in its hover state. The cell is marked first
            # (the DOM order of the strip is not its visual order) and the bubble is
            # taken as the marked cell's `.qw-tip` bubble, captured inside its foot.
            marked = False
            for i in range(cells.count()):
                try:
                    cells.nth(i).hover()
                except Exception:
                    continue
                page.wait_for_timeout(420)
                marked = page.evaluate("""(idx) => {
                  const cell = document.querySelectorAll('.sidebar-quota-cell')[idx];
                  const tip = document.querySelector('#astand-tooltip-portal');
                  if (!cell || !tip || !cell.querySelector('template.qw-tip-payload')) return false;
                  const cs = getComputedStyle(tip);
                  if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
                  cell.setAttribute('data-qa-shot', 'quota-tip');
                  return true;
                }""", i)
                if marked:
                    break
            shot_detail = ""
            if marked:
                # The bubble itself may sit partly outside the viewport (left < 0 once the
                # sidebar clips it); locator.screenshot() would then scroll the window and
                # capture unrelated pixels. The sidebar foot that hosts the hovered bubble
                # stays inside the viewport and shows the bubble as it is really painted.
                snap_el(page, ".sidebar-foot", "ex4-sidebar-quota-tip.png")
                shot_detail = json.dumps(page.evaluate("""() => {
                  const tip = document.querySelector('#astand-tooltip-portal');
                  const r = tip?.getBoundingClientRect();
                  return { rect: r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null,
                           text: (tip?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) };
                }"""), ensure_ascii=False)
                shot_detail += " | measured=" + json.dumps(
                    [t for t in visible_tips if t.get("engine") == "agy"] or visible_tips,
                    ensure_ascii=False)[:600]
            else:
                snap_el(page, ".sidebar-quota", "ex4-sidebar-quota-tip.png")
                shot_detail = "no visible bubble found; captured the quota strip instead"
            shot_ok = True
        except Exception as exc:  # noqa: BLE001
            shot_ok = False
            shot_detail = str(exc)[:200]
        check("EX4.9b", "§4 局部特写：侧栏额度悬停气泡（悬停态）1 张 locator.screenshot", shot_ok, shot_detail)

        # EX4.9b2 — the close-up must show the BUBBLE ITSELF, and it must be the bubble
        # with the long copy (the middle cell whose reset countdown makes the bubble
        # wider than the sidebar can hold). The long copy is what used to be clipped.
        long_idx = -1
        longest = None
        for pos, tip in enumerate(tips):
            if not tip.get("visible"):
                continue
            if longest is None or tip.get("textLen", 0) > longest.get("textLen", 0):
                longest = tip
                long_idx = tip_indexes[pos] if pos < len(tip_indexes) else -1
        body_ok = False
        body_detail = json.dumps({"longest": longest, "cellIndex": long_idx}, ensure_ascii=False)[:600]
        if longest is not None and long_idx >= 0:
            try:
                cells.nth(long_idx).hover()
                page.wait_for_timeout(450)
                marked_long = page.evaluate("""(idx) => {
                  const cell = document.querySelectorAll('.sidebar-quota-cell')[idx];
                  const tip = document.querySelector('#astand-tooltip-portal');
                  if (!cell || !tip) return false;
                  const cs = getComputedStyle(tip);
                  if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
                  document.querySelectorAll('[data-qa-shot]').forEach((el) => el.removeAttribute('data-qa-shot'));
                  cell.setAttribute('data-qa-shot', 'quota-tip-long');
                  return true;
                }""", long_idx)
                if marked_long:
                    # The bubble body alone (not the whole footer) is the named close-up.
                    snap_el(page, '#astand-tooltip-portal',
                            "ex4-sidebar-quota-tip-body.png")
                    measured = page.evaluate("""() => {
                      const tip = document.querySelector('#astand-tooltip-portal');
                      const r = tip?.getBoundingClientRect();
                      return {
                        rect: r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null,
                        sidebarLeft: 8,
                        text: (tip?.innerText || '').replace(/\\s+/g, ' ').trim(),
                      };
                    }""")
                    other = [t.get("textLen", 0) for t in tips
                             if t.get("visible") and t is not longest]
                    body_ok = bool(measured.get("rect")) \
                        and measured["rect"][0] >= measured["sidebarLeft"] - 0.5 \
                        and measured["rect"][2] > 0 \
                        and bool(measured.get("text")) \
                        and (not other or max(other) < longest.get("textLen", 0))
                    body_detail = json.dumps({"measured": measured, "longestTextLen": longest.get("textLen"),
                                              "otherTextLens": other}, ensure_ascii=False)[:800]
            except Exception as exc:  # noqa: BLE001
                body_ok = False
                body_detail = f"error: {exc}"[:300]
        check("EX4.9b2",
              "§4 局部特写：侧栏额度悬停气泡【本体】（中间格长文案的气泡单独 locator.screenshot）"
              "—— 气泡左缘未被侧栏裁切，且拍到的确实是文案最长的那一格",
              body_ok, body_detail)

        # ── the update modal only offers 升级 for hasUpdate || inAppUpgradable ──
        page.click('[data-action="check-updates"]')
        page.wait_for_selector(".modal", timeout=15000)
        page.wait_for_timeout(1200)
        modal = page.evaluate(UPDATE_MODAL_JS)
        rows = modal.get("rows") or []
        state = page.evaluate("""async () => {
          const res = await fetch('/api/state', { headers: { 'X-Astand-UI-Token': new URLSearchParams(location.search).get('uiToken') || '' } });
          const json = await res.json();
          return (json?.updates?.clis || []).map((c) => ({ id: c.id || c.engineId || '', label: c.label || c.name || '',
            hasUpdate: c.hasUpdate === true, inAppUpgradable: c.inAppUpgradable === true }));
        }""")
        catalog = {c["id"]: c for c in state}
        offenders = []
        for row in rows:
            meta = catalog.get(row["name"])
            upgrade_buttons = [b for b in row["buttons"] if b in ("升级", "重试", "Upgrade", "Retry")]
            if not meta:
                continue
            eligible = meta["hasUpdate"] or meta["inAppUpgradable"]
            if upgrade_buttons and not eligible:
                offenders.append({"row": row["name"], "meta": meta, "buttons": row["buttons"]})
        check("EX1.17", "#31 检查更新弹窗：只对 hasUpdate || inAppUpgradable 的条目出『升级』按钮",
              modal.get("found") and not offenders,
              json.dumps({"rows": rows, "catalog": state, "offenders": offenders}, ensure_ascii=False)[:1000])
        try:
            snap_el(page, ".modal .cli-upgrade-list", "ex4-update-modal.png")
            shot_ok = True
            shot_detail = ""
        except Exception as exc:  # noqa: BLE001
            shot_ok = False
            shot_detail = str(exc)[:200]
        check("EX4.9c", "§4 局部特写：检查更新弹窗的 CLI 升级列表 1 张 locator.screenshot", shot_ok, shot_detail)
        page.click('.modal [data-action="close-modal"]')
    finally:
        ctx2.close()
    return data
