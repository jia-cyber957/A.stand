"""§1 角色与队列 / §2.4 策略胶囊与队列行拖拽 / §6 添加·切换模型弹层 — 角色与队列页（#30）。"""
import json
import re

from ..pages import open_page
from ..shots import snap_el
from ..state import check, note, track
from .exam_common import drag_order, dom_order, legacy_scan, scroll_into_view

PICKER_SCOPE_JS = r"""
() => {
  const picker = document.querySelector('.model-picker.cascade-picker');
  if (!picker) return { found: false };
  const pr = picker.getBoundingClientRect();
  const left = picker.querySelector('.cascade-left');
  const right = picker.querySelector('.cascade-right');
  const lr = left?.getBoundingClientRect();
  const rr = right?.getBoundingClientRect();
  const cs = (el) => el ? getComputedStyle(el) : null;
  const heads = [...(right?.querySelectorAll('.picker-group-label, .picker-account-head') || [])].map((h) => ({
    text: (h.innerText || '').replace(/\s+/g, ' ').trim(),
    label: h.querySelector('.truncate')?.textContent.trim() || '',
    circle: h.querySelector('.qw-circle')?.textContent.trim() || '',
    countTag: h.querySelector('.tag')?.textContent.trim() || '',
    usingPill: /使用中/.test(h.innerText || ''),
  }));
  const items = [...(right?.querySelectorAll('.picker-item') || [])].map((it) => ({
    model: it.dataset.model || '',
    profile: it.dataset.profile || '',
    text: (it.innerText || '').replace(/\s+/g, ' ').trim(),
    selected: it.classList.contains('selected'),
    checked: !!it.querySelector('svg'),
  }));
  const leftItems = [...(left?.querySelectorAll('.cascade-engine-btn') || [])].map((b) => ({
    engine: b.dataset.engine || '', text: (b.innerText || '').replace(/\s+/g, ' ').trim(),
  }));
  const overlay = picker.closest('.modal, .drawer, .overlay, .modal-overlay, [role="dialog"]');
  const or = overlay?.getBoundingClientRect();
  const overlayStyle = cs(overlay);
  const below = document.elementFromPoint(Math.round(pr.left + pr.width / 2), Math.round(pr.bottom + 12));
  return {
    found: true,
    picker: { top: Math.round(pr.top), bottom: Math.round(pr.bottom), height: Math.round(pr.height),
              maxHeight: cs(picker)?.maxHeight || '', overflowY: cs(picker)?.overflowY || '' },
    left: lr ? { top: Math.round(lr.top), bottom: Math.round(lr.bottom), height: Math.round(lr.height),
                 overflowY: cs(left)?.overflowY || '', scrollH: left.scrollHeight, clientH: left.clientHeight } : null,
    right: rr ? { top: Math.round(rr.top), bottom: Math.round(rr.bottom), height: Math.round(rr.height),
                  overflowY: cs(right)?.overflowY || '', scrollH: right.scrollHeight, clientH: right.clientHeight } : null,
    overlay: or ? { top: Math.round(or.top), bottom: Math.round(or.bottom), zIndex: overlayStyle?.zIndex || '',
                    position: overlayStyle?.position || '' } : null,
    heads, items, leftItems,
    belowHit: below ? (below.className || below.tagName) : '',
    belowInsidePicker: !!(below && picker.contains(below)),
    belowInsideOverlay: !!(below && overlay && overlay.contains(below)),
  };
}
"""

STRATEGY_SCOPE_JS = r"""
() => {
  const pills = [...document.querySelectorAll('.strategy-line .strategy-pill')];
  const rows = [...document.querySelectorAll('[data-queue-row]')];
  return {
    pills: pills.map((p) => ({ id: p.dataset.strategy || '', title: p.getAttribute('title') || '',
                               grip: !!p.querySelector('.strategy-grip'),
                               hidden: p.hidden || p.getClientRects().length === 0 })),
    queueRows: rows.map((r) => ({ id: r.dataset.queueRow || '', grip: !!r.querySelector('.queue-grip'),
                                  text: (r.innerText || '').replace(/\s+/g, ' ').trim() })),
    cardCount: document.querySelectorAll('.role-card').length,
    oracleCard: !!document.querySelector('.role-card.oracle'),
    hephaestusCard: !!document.querySelector('.role-card.hephaestus'),
    draggable: document.querySelectorAll('[draggable="true"]').length,
  };
}
"""


def open_picker(page):
    """Open the role model picker (the console keeps it open until it is dismissed)."""
    if not page.locator(".model-picker.cascade-picker").count():
        for sel in (".role-card.oracle .add-slot-btn", ".role-card .add-slot-btn", ".add-slot-btn"):
            if page.locator(sel).count():
                page.click(sel)
                break
    page.wait_for_selector(".model-picker.cascade-picker", timeout=15000)
    page.wait_for_timeout(600)


def close_picker(page):
    try:
        if page.locator(".model-picker.cascade-picker").count():
            page.keyboard.press("Escape")
            page.wait_for_timeout(400)
    except Exception:
        pass


def exam_roles(page, browser, base, token, multi_engine="opencode"):
    """EX1.7 / EX1.8 / EX2.4a / EX2.4b / EX6.3～EX6.8 / EX4.4 — roles & queues."""
    track["page"] = "exam:roles"
    open_page(page, "roles")
    page.wait_for_timeout(700)
    scope = page.evaluate(STRATEGY_SCOPE_JS)
    exposed = [p for p in scope["pills"] if not p["hidden"]]

    check("EX1.7", "#47 方案 A：策略胶囊与模型池行均无拖拽手柄（去顺位、平铺选型）",
          bool(exposed) and not any(p["grip"] for p in exposed)
          and bool(scope["queueRows"]) and not any(r["grip"] for r in scope["queueRows"])
          and not page.locator("[data-strategy-drag]").count()
          and not page.locator("[data-queue-drag]").count(),
          json.dumps({"pills": scope["pills"][:6], "queueRows": scope["queueRows"][:6]}, ensure_ascii=False)[:900])
    check("EX1.8", "#30 禁动区：白泽/祝融两张角色卡与其余布局未被拖拽改版影响",
          scope["cardCount"] == 2 and scope["oracleCard"] and scope["hephaestusCard"],
          json.dumps({k: scope[k] for k in ("cardCount", "oracleCard", "hephaestusCard")}, ensure_ascii=False)[:400])

    # #47 方案 A — strategy pills and pool rows have no drag handles at all; order is
    # canonical (3 built-ins first) and stable across reload, with no ↑/rank/grip.
    pills_before = dom_order(page, "[data-strategy-line]", ".strategy-line .strategy-pill", "data-strategy")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
    open_page(page, "roles")
    page.wait_for_timeout(600)
    pills_reload = dom_order(page, "[data-strategy-line]", ".strategy-line .strategy-pill", "data-strategy")
    role_text_now = page.evaluate("""() => document.querySelector('.role-card.oracle')?.innerText || ''""")
    check("EX2.4a", "#47 策略胶囊无拖拽：F5 后 3 档内置顺序不变（max_quality/balanced/free_first 在前）",
          bool(pills_before) and pills_reload == pills_before
          and pills_reload[:3] == ["max_quality", "balanced", "free_first"]
          and not page.locator("[data-strategy-drag]").count(),
          json.dumps({"before": pills_before, "reload": pills_reload},
                     ensure_ascii=False)[:700])
    check("EX2.4b", "#47 模型池去顺位：白泽行内无 ①～⑥、无『首选』、无 ↑ 上移钮",
          "①" not in role_text_now and "首选" not in role_text_now and "↑" not in role_text_now
          and not page.locator('[data-action="promote-model"]').count(),
          json.dumps({"textHead": role_text_now[:300]}, ensure_ascii=False)[:500])

    rows_before = dom_order(page, "[data-role-queue]", "[data-queue-row]", "data-queue-row")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
    open_page(page, "roles")
    page.wait_for_timeout(600)
    rows_reload = dom_order(page, "[data-role-queue]", "[data-queue-row]", "data-queue-row")
    check("EX2.4c", "#47 模型池无拖拽：F5 后行序不变且无 queue-grip/data-queue-drag",
          rows_before == rows_reload and not page.locator("[data-queue-drag]").count()
          and not page.locator(".queue-grip").count(),
          json.dumps({"before": rows_before, "reload": rows_reload},
                     ensure_ascii=False)[:700])
    check("EX2.4f", "#47 模型池标题：『可用模型池（按梯队与标签智能选型）』×2 且每行可删 ×",
          page.locator(".role-card .queue-head .field-label").nth(0).inner_text().count("可用模型池") == 1
          and page.evaluate("""() => [...document.querySelectorAll('[data-action="remove-model"]')].every((b) => !b.disabled)"""),
          json.dumps({"rows": rows_reload}, ensure_ascii=False)[:500])

    # ── §6 the model picker overlay ────────────────────────────────────────────
    open_picker(page)
    picker = page.evaluate(PICKER_SCOPE_JS)
    check("EX6.3", "§6 添加/切换模型弹层：左右两列各自滚动并裁切，弹层限高",
          picker.get("found") and picker["left"] and picker["right"]
          and picker["left"]["overflowY"] in ("auto", "scroll")
          and picker["right"]["overflowY"] in ("auto", "scroll")
          and picker["picker"]["maxHeight"] not in ("", "none"),
          json.dumps({"picker": picker["picker"], "left": picker["left"], "right": picker["right"]},
                     ensure_ascii=False)[:800])
    check("EX6.4", "§6 模型选择器弹层：右列账号分组头只显示 主/备1/备2（圆标+文字），不显示账号名、无『使用中』胶囊",
          bool(picker["heads"]) and all(h["label"] in ("主", "备1", "备2") for h in picker["heads"])
          and all(h["circle"] in ("主", "备1", "备2") for h in picker["heads"])
          and not any(h["usingPill"] for h in picker["heads"]),
          json.dumps(picker["heads"], ensure_ascii=False)[:800])
    check("EX6.5", "§6 追加旧元素清零：分组头无『默认账号』、无圆标『默』、无裸数字分组头",
          not any(h["label"] == "默认账号" for h in picker["heads"])
          and not any(h["circle"] == "默" for h in picker["heads"])
          and not any(re.fullmatch(r"\d+", h["label"] or "") for h in picker["heads"]),
          json.dumps(picker["heads"], ensure_ascii=False)[:800])

    # §6 flow 7 — pick a model under 备1: only that segment gets the tick, 主 keeps none.
    # The 备1 segment only exists for a CLI that owns 2+ accounts, so the picker is
    # switched to that CLI first (the right pane shows its account segments).
    engine_pick = page.evaluate("""(eid) => {
      const btn = document.querySelector(`.cascade-left .cascade-engine-btn[data-engine="${eid}"]`);
      if (!btn) return false;
      btn.click();
      return true;
    }""", multi_engine)
    if engine_pick:
        page.wait_for_timeout(700)
    backup_head = page.evaluate("""() => {
      const heads = [...document.querySelectorAll('.cascade-right .picker-group-label')];
      const hit = heads.find((h) => (h.querySelector('.truncate')?.textContent || '').trim() === '备1');
      if (!hit) return null;
      const group = hit.closest('.picker-group');
      const item = group?.querySelector('.picker-item');
      return item ? { model: item.dataset.model || '', profile: item.dataset.profile || '',
                      text: (item.innerText || '').replace(/\\s+/g, ' ').trim() } : null;
    }""")
    if backup_head and backup_head["model"]:
        page.click(f'.cascade-right .picker-item[data-model="{backup_head["model"]}"][data-profile="{backup_head["profile"]}"]')
        page.wait_for_timeout(900)
        # Picking closes the popover; it is re-opened on the slot that now holds the
        # model, so the tick can be read on the very same (model + account) pair.
        if not page.locator(".model-picker.cascade-picker").count():
            slot = page.evaluate("""(model) => {
              const row = document.querySelector(`[data-queue-row="${model}"] .queue-model`);
              if (!row) return null;
              row.click();
              return { index: row.dataset.index || '', role: row.dataset.role || '' };
            }""", backup_head["model"])
            page.wait_for_timeout(900)
            if page.locator(".model-picker.cascade-picker").count():
                page.evaluate("""(eid) => {
                  const btn = document.querySelector(`.cascade-left .cascade-engine-btn[data-engine="${eid}"]`);
                  if (btn) btn.click();
                }""", multi_engine)
                page.wait_for_timeout(700)
        ticks = page.evaluate("""(model) => [...document.querySelectorAll('.cascade-right .picker-item')]
          .filter((it) => it.classList.contains('selected'))
          .map((it) => ({ model: it.dataset.model || '', profile: it.dataset.profile || '',
                          text: (it.innerText || '').replace(/\\s+/g, ' ').trim() }))""",
                               backup_head["model"])
        same_model_other = [t for t in ticks if t["profile"] != backup_head["profile"]]
        check("EX6.6", "§6 流程 7：在『备1』分组下选模型 → 对勾只打在『模型+账号』这一处，主分组同名模型无对勾",
              len(ticks) == 1 and ticks[0]["profile"] == backup_head["profile"] and not same_model_other,
              json.dumps({"picked": backup_head, "ticks": ticks, "slot": slot}, ensure_ascii=False)[:800])
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
        open_page(page, "roles")
        page.wait_for_timeout(600)
        queue_text = page.evaluate("""() => [...document.querySelectorAll('[data-queue-row]')]
          .map((r) => (r.innerText || '').replace(/\\s+/g, ' ').trim())""")
        check("EX6.7", "§6 流程 7：F5 后队列行仍显示该模型（按模型+账号钉住）",
              any(backup_head["text"].split(" ")[0] in t for t in queue_text),
              json.dumps({"model": backup_head["text"], "queue": queue_text}, ensure_ascii=False)[:700])
    else:
        check("EX6.6z", "§6 流程 7：在『备1』分组下选模型 → 对勾只打在『模型+账号』这一处",
              False, f"no 备1 group found in the picker right column (engine={multi_engine}, "
                     f"engineInPicker={engine_pick})")
        check("EX6.7z", "§6 流程 7：F5 后队列行仍显示该模型（按模型+账号钉住）", False, "skipped: no 备1 group")

    # §6 flow 8 — scroll the left column to the bottom; the last item stays inside the overlay
    # and the overlay covers the content underneath it.
    open_picker(page)
    scroll = page.evaluate("""() => {
      const left = document.querySelector('.cascade-left');
      if (!left) return { found: false };
      left.scrollTop = left.scrollHeight;
      const picker = document.querySelector('.model-picker.cascade-picker');
      const pr = picker.getBoundingClientRect();
      const items = [...left.querySelectorAll('.cascade-engine-btn')];
      const last = items[items.length - 1];
      const lr = last?.getBoundingClientRect();
      // Probe a point that is BELOW the popover's top edge but still inside the viewport:
      // that is where the content underneath (queue rows / 添加备选 / 推理档位) would be.
      const px = Math.round(pr.left + pr.width / 2);
      const py = Math.min(Math.round(pr.top + 12), window.innerHeight - 6);
      const below = document.elementFromPoint(px, py);
      // ── NEW: prove that the content UNDER the popover is really covered ──────
      // The popover is an absolutely positioned layer that hangs over the rows below
      // it. We take the point that lies BOTH inside the popover's bottom edge AND
      // inside the rectangle of the underlying content (queue rows / 添加备选 /
      // 推理档位), then ask the browser which element is really painted there: the
      // answer must be the popover (or one of its descendants), not the content.
      const overlay = picker.closest('.modal, .drawer, .overlay, .modal-overlay, [role="dialog"]');
      const scope = picker.closest('.role-card') || document.body;
      const inter = (a, b) => {
        const left = Math.max(a.left, b.left);
        const right = Math.min(a.right, b.right);
        const top = Math.max(a.top, b.top);
        const bottom = Math.min(a.bottom, b.bottom);
        return { left, right, top, bottom, w: right - left, h: bottom - top };
      };
      const candidates = [...scope.querySelectorAll(
        '.queue-item-wrap, .add-slot-btn, .queue-item, .field, .seg, .seg-btn, .queue-tier')]
        .filter((el) => !picker.contains(el) && !el.contains(picker));
      const covered = [];
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const region = inter(pr, r);
        if (region.w < 2 || region.h < 2) continue;
        // Keep the probe point inside the covered region AND inside the viewport.
        const cx = Math.round((region.left + region.right) / 2);
        const cy = Math.round((region.top + region.bottom) / 2);
        const qx = Math.min(Math.max(cx, region.left + 1), region.right - 1);
        const qy = Math.min(Math.max(cy, region.top + 1), region.bottom - 1);
        if (qx < 0 || qy < 0 || qx >= window.innerWidth || qy >= window.innerHeight) continue;
        if (qx < region.left || qx > region.right || qy < region.top || qy > region.bottom) continue;
        covered.push({
          region, area: region.w * region.h,
          label: (el.className || el.tagName) + '',
          text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
          qx, qy,
        });
      }
      // The most specific covered element wins (smallest covered area = the actual row
      // or button, not the whole card).
      covered.sort((a, b) => a.area - b.area);
      const target = covered[0] || null;
      let coveredProbe = null;
      if (target) {
        const hit = document.elementFromPoint(target.qx, target.qy);
        coveredProbe = {
          x: target.qx, y: target.qy,
          coveredLabel: target.label,
          coveredText: target.text,
          coveredRegion: {
            left: Math.round(target.region.left), top: Math.round(target.region.top),
            right: Math.round(target.region.right), bottom: Math.round(target.region.bottom),
          },
          insidePickerBottom: target.qy <= pr.bottom && target.qy >= pr.top,
          hit: hit ? (hit.className || hit.tagName) : '',
          hitInsidePicker: !!(hit && picker.contains(hit)),
          hitInsideOverlay: !!(hit && overlay && overlay.contains(hit)),
          candidates: covered.length,
          candidateList: covered.slice(0, 6).map((c) => ({
            label: c.label, text: c.text,
            region: { left: Math.round(c.region.left), top: Math.round(c.region.top),
                      right: Math.round(c.region.right), bottom: Math.round(c.region.bottom) },
          })),
        };
      }
      return {
        found: true,
        lastText: last ? (last.innerText || '').replace(/\\s+/g, ' ').trim() : '',
        lastRect: lr ? { top: Math.round(lr.top), bottom: Math.round(lr.bottom) } : null,
        pickerRect: { top: Math.round(pr.top), bottom: Math.round(pr.bottom) },
        viewportHeight: window.innerHeight,
        pickerBottomBeyondViewport: Math.round(pr.bottom) > window.innerHeight,
        probe: { x: px, y: py },
        inside: !!(lr && lr.top >= pr.top - 1 && lr.bottom <= pr.bottom + 1),
        belowHit: below ? (below.className || below.tagName) : '',
        belowInsidePicker: !!(below && picker.contains(below)),
        coveredProbe,
      };
    }""")
    covered = scroll.get("coveredProbe") or {}
    check("EX6.8", "§6 流程 8：左列滚到底后最后一项的 bbox 完全落在弹层容器内，且弹层下方元素被弹层遮挡"
                   "（在被覆盖区域内做 elementFromPoint，必须命中弹层本身）",
          scroll.get("found") and scroll.get("inside") and scroll.get("belowInsidePicker")
          and bool(covered.get("hitInsidePicker")) and covered.get("insidePickerBottom") is True,
          json.dumps(scroll, ensure_ascii=False)[:1100])

    # §4.4 — the named close-ups.
    shots = []
    try:
        snap_el(page, ".model-picker.cascade-picker .cascade-left", "ex4-picker-left-bottom.png")
        shots.append("left")
        snap_el(page, ".model-picker.cascade-picker .cascade-right", "ex4-picker-right-heads.png")
        shots.append("right")
    except Exception as exc:  # noqa: BLE001
        shots.append(f"error:{exc}"[:160])
    check("EX4.4", "§4 局部特写：模型选择器弹层左列（滚到底）+ 右列分组头各 1 张 locator.screenshot",
          len(shots) == 2 and all(s in ("left", "right") for s in shots),
          json.dumps({"shots": shots}, ensure_ascii=False)[:500])
    close_picker(page)
    return scope
