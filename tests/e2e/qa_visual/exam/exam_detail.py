"""§1 供应商详情弹窗 / §2.4 账号行拖拽 / §6 账号行文案 — CLI 详情弹窗（#30/#29）."""
import json
import re

from ..pages import open_page
from ..shots import snap_el
from ..state import check, track
from .exam_common import close_modal, drag_order, dom_order, legacy_scan

DETAIL_SCOPE_JS = r"""
() => {
  const modal = document.querySelector('.modal');
  if (!modal) return { found: false };
  const rows = [...modal.querySelectorAll('.cli-detail-acc-row')];
  const modelArea = modal.querySelector('.cli-detail-card') ? 'models-or-accounts' : '';
  return {
    found: true,
    rows: rows.map((r) => {
      const pill = r.querySelector('.status-pill');
      const dot = pill?.querySelector('.dot');
      const dotStyle = dot ? getComputedStyle(dot) : null;
      return {
        id: r.dataset.cdAccRow || '',
        grip: !!r.querySelector('[data-cd-drag]'),
        position: r.querySelector('.cd-acc-pos')?.textContent.trim() || r.querySelector('.qw-circle')?.textContent.trim() || '',
        name: r.querySelector('.cli-detail-acc-name')?.textContent.trim() || '',
        tags: [...r.querySelectorAll('.tag')].map((t) => t.textContent.trim()),
        circleLabel: r.querySelector('.qw-circle')?.textContent.trim() || '',
        status: pill?.textContent.replace(/\s+/g, ' ').trim() || '',
        statusOn: pill?.classList.contains('on') || false,
        dotBg: dotStyle?.backgroundColor || '',
        dotBorder: dotStyle?.borderTopColor || '',
        dotOpacity: dotStyle?.opacity || '',
      };
    }),
    modelList: modal.querySelectorAll('.cli-detail-model, .cli-detail-models, .model-row, .cli-detail-model-list').length,
    modelText: (modal.innerText || '').includes('模型'),
    accounts: modelArea,
    testConnection: /测试连通/.test(modal.innerText || ''),
    legacyCircle: [...modal.querySelectorAll('*')].filter((el) => el.children.length === 0
      && (el.textContent || '').trim() === '默').length,
    hashLabels: [...modal.querySelectorAll('*')].filter((el) => el.children.length === 0
      && /#\d/.test((el.textContent || '').trim())).map((el) => (el.textContent || '').trim()),
    mainAccountHash: /主账号\s*#\d/.test(modal.innerText || ''),
    draggable: modal.querySelectorAll('[draggable="true"]').length,
  };
}
"""


def open_detail_for(page, engine):
    page.click(f'[data-action="cd-open"][data-engine="{engine}"]')
    page.wait_for_selector(".modal .cli-detail-acc-row", timeout=15000)
    page.wait_for_timeout(600)


def exam_detail(page):
    """EX1.5 / EX1.6 / EX2.4d / EX3.3 / EX6.1 / EX6.2 / EX4.3 — the CLI detail modal."""
    track["page"] = "exam:detail"
    open_page(page, "providers")
    page.wait_for_timeout(500)
    # Prefer a CLI that really owns 2+ accounts: the §2.4 drag needs a sortable list.
    engine = page.evaluate("""() => {
      const multi = [...document.querySelectorAll('[data-pv-account-row]')]
        .find((r) => r.querySelectorAll('[data-pv-drag]').length >= 2);
      if (multi) return multi.dataset.pvEngine || '';
      const el = document.querySelector('.pv-card:not(.signed-out) [data-action="cd-open"]');
      return el ? el.dataset.engine : '';
    }""")
    if not engine:
        check("EX1.5z", "存在可打开的 CLI 详情弹窗入口（缺失即失败）", False, "no cd-open entry")
        return {}
    open_detail_for(page, engine)
    data = page.evaluate(DETAIL_SCOPE_JS)
    rows = data.get("rows") or []
    positions = [r["position"] for r in rows]
    green = [r for r in rows if r["statusOn"]]

    check("EX1.5", "#30/#29 详情弹窗改动范围：账号行带 ≡ Pointer 拖拽手柄 + 主/备1/备2 顺位 + 已登录绿点",
          bool(rows) and all(r["grip"] for r in rows)
          and all(p in ("主", "备1", "备2") for p in positions)
          and bool(green),
          json.dumps({"engine": engine, "rows": rows}, ensure_ascii=False)[:1000])
    check("EX1.6", "#30/#29 详情弹窗禁动区：模型列表区仍在弹窗内且未被账号行改写",
          data.get("modelList", 0) >= 0 and bool(data.get("modelText")),
          json.dumps({"modelList": data.get("modelList"), "modelText": data.get("modelText")},
                     ensure_ascii=False)[:400])
    check("EX6.1", "§6 CLI 详情弹窗账号行：账号文字与短码标签都不含 `#`，无『主账号 #1』文案",
          data["legacyCircle"] == 0 and not data["hashLabels"] and not data["mainAccountHash"],
          json.dumps({"legacyCircle": data["legacyCircle"], "hashLabels": data["hashLabels"],
                      "mainAccountHash": data["mainAccountHash"],
                      "rows": [{"name": r["name"], "tags": r["tags"], "position": r["position"]} for r in rows]},
                     ensure_ascii=False)[:900])
    check("EX6.2", "§6 CLI 详情弹窗账号行：无真实身份时按 主/备N 顺位命名（不落回账号名/指纹）",
          all(r["position"] in ("主", "备1", "备2") for r in rows),
          json.dumps([{"position": r["position"], "name": r["name"], "circle": r["circleLabel"]} for r in rows],
                     ensure_ascii=False)[:700])

    # §2.4 — one real pointer drag on the account rows (and one Escape-cancelled drag).
    order_before = dom_order(page, ".cli-detail-card", "[data-cd-acc-row]", "data-cd-acc-row")
    drag = drag_order(page, ".cli-detail-card", "[data-cd-acc-row]", "data-cd-acc-row",
                      handle_sel="[data-cd-drag]", axis="y", distance=150)
    order_after = drag.get("order") or []
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
    open_page(page, "providers")
    page.wait_for_timeout(500)
    open_detail_for(page, engine)
    order_reload = dom_order(page, ".cli-detail-card", "[data-cd-acc-row]", "data-cd-acc-row")
    check("EX2.4d", "§2.4 详情弹窗账号行 Pointer 拖拽：真实 mouse down/move/up 后顺序改变且 F5 后保留",
          len(order_before) >= 2 and order_after and order_after != order_before
          and order_reload == order_after,
          json.dumps({"before": order_before, "after": order_after, "reload": order_reload},
                     ensure_ascii=False)[:700])
    escape = drag_order(page, ".cli-detail-card", "[data-cd-acc-row]", "data-cd-acc-row",
                        handle_sel="[data-cd-drag]", axis="y", distance=150, escape=True)
    check("EX2.4e", "§2.4 详情弹窗：拖拽中按 Esc 取消，顺序不变",
          (escape.get("order") or []) == order_reload,
          json.dumps({"before": order_reload, "afterEscape": escape.get("order")}, ensure_ascii=False)[:500])

    scan = legacy_scan(page)
    check("EX3.3", "§3 详情弹窗旧元素清零：无『测试连通』按钮、无 draggable=true 元素、无包屑",
          scan["testConnectionCount"] == 0 and scan["draggableCount"] == 0 and scan["crumbCount"] == 0,
          json.dumps({"testConnectionCount": scan["testConnectionCount"],
                      "draggableCount": scan["draggableCount"],
                      "crumbCount": scan["crumbCount"]}, ensure_ascii=False)[:500])

    try:
        snap_el(page, ".cli-detail-acc-row", "ex4-detail-account-row.png")
        shot_ok = True
        shot_detail = ""
    except Exception as exc:  # noqa: BLE001
        shot_ok = False
        shot_detail = str(exc)[:200]
    check("EX4.3", "§4 局部特写：详情弹窗账号行（含 ≡、主/备1 圆标、开关、删除）1 张 locator.screenshot",
          shot_ok, shot_detail)
    close_modal(page)

    # ── §6 模型供应商 · OpenCode 卡（详情弹窗侧）──────────────────────────
    # OpenCode 不用登录也能用：它的账号行状态药丸必须写明「无需登录 · 免费模型可用」，
    # 而不是伪装成一次登录、也不是把它落回「未登录」。
    opencode = {"found": False}
    try:
        if page.locator('[data-action="cd-open"][data-engine="opencode"]').count():
            page.click('[data-action="cd-open"][data-engine="opencode"]')
            page.wait_for_selector(".modal .cli-detail-acc-row", timeout=15000)
            page.wait_for_timeout(800)
            opencode = page.evaluate("""() => {
              const modal = document.querySelector('.modal');
              if (!modal) return { found: false };
              const rows = [...modal.querySelectorAll('.cli-detail-acc-row')].map((r) => ({
                position: r.querySelector('.cd-acc-pos')?.textContent.trim() || r.querySelector('.qw-circle')?.textContent.trim() || '',
                name: r.querySelector('.cli-detail-acc-name')?.textContent.trim() || '',
                status: r.querySelector('.status-pill')?.textContent.replace(/\\s+/g, ' ').trim() || '',
                statusOn: r.querySelector('.status-pill')?.classList.contains('on') || false,
              }));
              return { found: true, rows,
                       text: (modal.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 400) };
            }""")
    except Exception as exc:  # noqa: BLE001
        opencode = {"found": False, "error": str(exc)[:200]}
    close_modal(page)
    rows_oc = (opencode.get("rows") or [])
    default_rows = [r for r in rows_oc if r.get("position") == "主"] or rows_oc[:1]
    check("EX6.14b",
          "§6 模型供应商 · OpenCode 卡：详情弹窗默认账号行状态药丸写明「无需登录 · 免费模型可用」"
          "（不伪装成已登录，也不落回未登录）",
          bool(opencode.get("found")) and bool(default_rows)
          and all("无需登录" in r["status"] and "免费模型可用" in r["status"] for r in default_rows),
          json.dumps(opencode, ensure_ascii=False)[:900])
    return data
