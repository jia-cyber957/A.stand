"""§3 / §6 — the site-wide legacy-element sweep over every page.

Every page must carry exactly one `<header>`, no breadcrumb row, no HTML5
`draggable="true"` element, no `默` / `#1` / `#2` account badge, no `0 个模型`
and no `127.0.0.1:3426` gateway address.
"""
import json

from ..config import PAGES, PAGE_LABEL
from ..pages import open_page
from ..state import check, track
from .exam_common import legacy_scan

# The per-page zero-count keys demanded by §3 (+ the §6 additions).
PAGE_KEYS = ["crumbCount", "legacyCircleCount", "legacyHashLabelCount", "draggableCount",
             "gatewayIpCount", "zeroModelsCount", "defaultAccountHeadCount",
             "bareNumberHeadCount", "usingPillCount", "legacyMainAccountCount",
             "legacyFingerprintCount"]

# Every `<header>` of the current page, so the report can show WHAT the extra one is
# instead of silently dropping it.
HEADER_INVENTORY_JS = r"""
() => [...document.querySelectorAll('header')].map((h) => ({
  cls: h.className || '',
  parent: h.parentElement ? (h.parentElement.className || h.parentElement.tagName) : '',
  inContent: !!h.closest('.content, .content-inner'),
  isTopbar: h.classList.contains('topbar'),
  text: (h.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
}))
"""


def exam_legacy_zero(page):
    """EX3.7 / EX3.7b — one sweep over all 8 pages."""
    track["page"] = "exam:legacy-zero"
    per_page = {}
    offenders = {}
    headers = {}
    header_offenders = {}
    for pid in PAGES:
        open_page(page, pid)
        page.wait_for_timeout(350)
        scan = legacy_scan(page)
        inventory = page.evaluate(HEADER_INVENTORY_JS)
        headers[PAGE_LABEL[pid]] = inventory
        per_page[PAGE_LABEL[pid]] = {k: scan.get(k) for k in PAGE_KEYS}
        bad = {k: scan.get(k) for k in PAGE_KEYS if scan.get(k)}
        if scan.get("headerCount") != 1:
            bad["headerCount"] = scan.get("headerCount")
        if bad:
            offenders[PAGE_LABEL[pid]] = bad
        # §3 intent: exactly ONE page-level header (the topbar) and no second header
        # inside the content area. A semantic sub-panel header (the activity task detail
        # panel's `.act-head`) is reported in the inventory, never silently dropped.
        page_headers = [h for h in inventory if h["isTopbar"]]
        semantic_panel = [h for h in inventory if h["cls"] == "act-head" and h["parent"] == "act-pane"]
        content_headers = [h for h in inventory if h["inContent"] and h not in semantic_panel]
        stray = [h for h in inventory
                 if not h["isTopbar"] and h not in semantic_panel]
        if len(page_headers) != 1 or content_headers or stray:
            header_offenders[PAGE_LABEL[pid]] = {
                "pageHeaders": len(page_headers), "contentHeaders": content_headers,
                "semanticPanelHeaders": semantic_panel, "stray": stray, "inventory": inventory,
            }
    check("EX3.7", "§3/§6 全站旧元素清零：8 个页面各自 <header> 恰好 1、无包屑、无 draggable=true、无『默』/『#1』圆标、无『0 个模型』、无 3426 网关地址、无『默认账号』/裸数字分组头/『使用中』胶囊、无『主账号 #1』",
          not offenders,
          json.dumps({"offenders": offenders, "perPage": per_page}, ensure_ascii=False)[:1400])
    check("EX3.7b", "§3 意图口径：每页只有 1 个页面级 header.topbar、内容区无第二个 <header>（任务详情面板的语义化 .act-head 单独列出，不静默豁免）",
          not header_offenders,
          json.dumps({"offenders": header_offenders, "headerInventory": headers},
                     ensure_ascii=False)[:1400])
    return per_page
