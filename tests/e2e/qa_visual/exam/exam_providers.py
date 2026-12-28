"""§1 模型供应商 / §2.5 未登录卡登录 / §3 旧元素清零 / §4 局部特写 — 供应商页（#34/#30/#29）."""
import json
import re

from ..fixtures import api
from ..pages import open_page
from ..shots import snap_el
from ..state import check, note, track
from .exam_common import close_modal, dom_order, drag_order, legacy_scan, set_theme, signed_sides, signed_zones

# §6 — the provider page zone view, measured per zone with the real computed style of
# the 「未在队列」 grey dot. Both themes are measured with the same code path.
ZONE_CARD_JS = r"""
() => {
  const zones = {};
  for (const z of document.querySelectorAll('.pv-zone')) {
    const title = z.querySelector('.section-title')?.textContent.trim() || '';
    const list = zones[title] || (zones[title] = { cards: [], compact: [] });
    for (const c of z.querySelectorAll('.pv-card')) {
      const dot = c.querySelector('.pv-dot');
      const cs = dot ? getComputedStyle(dot) : null;
      const r = dot ? dot.getBoundingClientRect() : null;
      const ccs = getComputedStyle(c);
      list.cards.push({
        engine: c.querySelector('[data-pv-engine]')?.dataset.pvEngine || '',
        name: c.querySelector('.pv-card-name')?.textContent.trim() || '',
        dotTitle: dot ? (dot.getAttribute('title') || '') : '',
        dotOn: dot ? dot.classList.contains('on') : false,
        dotBg: cs ? cs.backgroundColor : '',
        dotOpacity: cs ? cs.opacity : '',
        dotW: r ? Math.round(r.width) : -1,
        dotH: r ? Math.round(r.height) : -1,
        cardBg: ccs.backgroundColor,
      });
    }
    for (const c of z.querySelectorAll('.pv-compact-card')) {
      list.compact.push({
        engine: c.querySelector('[data-engine]')?.dataset.engine || '',
        name: c.querySelector('.pv-compact-name')?.textContent.trim() || '',
      });
    }
  }
  return { zones, theme: document.documentElement.dataset.theme || '' };
}
"""


def _opaque(colour):
    """True when a computed colour really paints (not transparent / fully transparent)."""
    text = (colour or "").strip().lower()
    if not text or text in ("transparent", "none"):
        return False
    if text.startswith("rgba"):
        try:
            alpha = float(text.split(",")[-1].strip().rstrip(")"))
        except Exception:  # noqa: BLE001
            return False
        return alpha >= 0.5
    return True


def _zone_cards(page):
    return page.evaluate(ZONE_CARD_JS)


def _grey_dots(snapshot):
    """Every 「未在队列」 grey dot of the signed-in zone with its measured style."""
    rows = []
    for zone_title, zone in (snapshot.get("zones") or {}).items():
        for card in zone.get("cards") or []:
            if card.get("dotTitle") == "未在队列":
                rows.append({"zone": zone_title, **card})
    return rows

PROVIDER_SCOPE_JS = r"""
() => {
  const content = document.querySelector('.content');
  const head = content?.querySelector('.content-inner > .section-head');
  const headButtons = head ? [...head.querySelectorAll('button')] : [];
  const zones = [...document.querySelectorAll('.pv-zone')].map((z) => ({
    title: z.querySelector('.section-title')?.textContent.trim() || '',
    grids: [...z.querySelectorAll('.pv-card-grid')].map((g) => ({
      cls: g.className,
      cols: getComputedStyle(g).gridTemplateColumns.split(/\s+/).filter(Boolean).length,
      cards: [...g.querySelectorAll('.pv-card')].map((c) => ({
        name: c.querySelector('.pv-card-name')?.textContent.trim() || '',
        engine: c.querySelector('[data-pv-engine]')?.dataset.pvEngine || '',
        badges: [...c.querySelectorAll('[data-pv-drag]')].map((b) => ({
          pos: b.querySelector('.pv-acc-pos')?.textContent.trim() || '',
          circleLabel: b.querySelector('.qw-circle')?.textContent.trim() || '',
          title: b.getAttribute('title') || '',
        })),
      })),
      compact: [...g.querySelectorAll('.pv-compact-card')].map((c) => ({
        name: c.querySelector('.pv-compact-name')?.textContent.trim() || '',
        engine: c.querySelector('[data-engine]')?.dataset.engine || '',
        loginPills: c.querySelectorAll('.pv-login-pill').length,
        accountBadges: c.querySelectorAll('.pv-account').length,
        countNodes: c.querySelectorAll('.pv-card-count').length,
        text: (c.innerText || '').replace(/\s+/g, ' ').trim(),
      })),
    })),
  }));
  const channelRows = [...document.querySelectorAll('.channel-row')].map((r) => {
    const cs = getComputedStyle(r);
    return { display: cs.display, flexDirection: cs.flexDirection,
             h: Math.round(r.getBoundingClientRect().height),
             name: r.querySelector('.channel-row-name')?.textContent.trim() || '',
             count: r.querySelector('.channel-row-count')?.textContent.trim() || '' };
  });
  const dragRows = [...document.querySelectorAll('[data-pv-account-row]')].map((r) => ({
    engine: r.dataset.pvEngine || '', badges: r.querySelectorAll('[data-pv-drag]').length,
    overflowX: getComputedStyle(r).overflowX, overflowY: getComputedStyle(r).overflowY,
  }));
  return {
    headTitle: head?.querySelector('.section-title')?.textContent.trim() || '',
    headCount: head?.querySelector('.section-sub')?.textContent.trim() || '',
    headButtons: headButtons.map((b) => ({
      text: (b.innerText || '').replace(/\s+/g, ' ').trim(),
      action: b.dataset.action || '',
      x: Math.round(b.getBoundingClientRect().left),
    })),
    headChildOrder: head ? [...head.children].map((c) => c.className || c.tagName) : [],
    zones, channelRows, dragRows,
    apiChannelSection: [...document.querySelectorAll('.pv-zone')].some((z) => /API 渠道/.test(z.innerText || '')),
  };
}
"""


def seed_api_channel(base, token):
    """One real API channel so the 『API 渠道单行堆叠』 contract is measured on data."""
    try:
        res = api(base, token, "/api/channels", "POST", {
            "name": "QA API 渠道", "providerId": "custom", "baseUrl": "https://qa.example.invalid/v1",
            "apiKey": "qa-fixture-key-not-real", "modelNames": ["qa-channel-model"]})
        return (res or {}).get("channel") or {}
    except Exception as exc:  # noqa: BLE001
        note("EX1.CHANNEL", "API 渠道夹具创建失败", str(exc)[:200])
        return {}


def exam_providers(page, base, token):
    """EX1.3 / EX1.4 / EX2.5 / EX3.2 / EX4.2 — the provider page."""
    track["page"] = "exam:providers"
    channel = seed_api_channel(base, token)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
    open_page(page, "providers")
    page.wait_for_timeout(800)
    data = page.evaluate(PROVIDER_SCOPE_JS)
    raw_zones = signed_zones(page)
    zones = raw_zones["zones"]
    signed = zones.get("已登录") or {"grids": []}
    sides = signed_sides(signed)
    with_quota = sides["above"]
    without_quota = sides["below"]
    queue = zones.get("队列在用") or {"grids": []}
    signed_out = zones.get("未登录") or {"grids": []}
    all_cards = [c for z in zones.values() for g in z["grids"] for c in g["cards"]]
    # The slot label of a badge is the full `备n` caption when it exists, otherwise the
    # circle glyph (主 / 备). The canonical order is 主 → 备1 → 备2.
    def slot_of(b):
        s = b.get("pos") or b.get("circle") or ""
        if s in ("主", "备1", "备2"):
            return s
        # #42a: a lone no-quota account's circle carries the brand initial by design; the
        # 主/备N position is then carried by the badge tooltip ("主 · identity").
        title = (b.get("title") or "").strip()
        for p in ("主", "备1", "备2"):
            if title == p or title.startswith(p + " ·") or title.startswith(p + "·"):
                return p
        return s

    slot_lists = []
    for c in all_cards:
        slots = [slot_of(b) for b in c.get("badges", [])]
        if slots:
            slot_lists.append(slots)
    positions = sorted({s for slots in slot_lists for s in slots})
    # The VISIBLE badge wording is the contract (主 / 备1 / 备2); the tooltip may carry the
    # account identity when one exists, so it is recorded as evidence, not as the wording.
    visible_badge_texts = [s for slots in slot_lists for s in slots]
    legacy_badge = [t for t in visible_badge_texts
                    if t not in ("主", "备1", "备2") or re.search(r"默|#\d|^\d+$", t)]
    badge_titles = [b.get("title", "") for c in all_cards for b in c.get("badges", [])]
    compact_cards = [c for g in signed_out["grids"] for c in g["compact"]]

    check("EX1.3", "#34/#30/#29 供应商页改动范围：队列在用 + 已登录 3 列上下两段 + 居中圆点分隔线 + 未登录方案 A 紧凑卡 + API 渠道单行堆叠",
          bool(queue["grids"]) and len(signed["grids"]) == 2 and bool(with_quota) and bool(without_quota)
          and all(g["cols"] == 3 for g in signed["grids"])
          and signed.get("dot", 0) >= 1
          and bool(compact_cards) and all(c["loginPills"] == 1 for c in compact_cards)
          and bool(data["channelRows"]) and all(r["display"] == "flex" for r in data["channelRows"]),
          json.dumps({"queueZones": len(queue["grids"]), "signedGrids": len(signed["grids"]),
                      "withQuota": [[c["name"] for c in g["cards"]] for g in with_quota],
                      "withoutQuota": [[c["name"] for c in g["cards"]] for g in without_quota],
                      "dividerDot": signed.get("dot", 0),
                      "compact": [c["name"] for c in compact_cards],
                      "channelRows": data["channelRows"]}, ensure_ascii=False)[:1000])

    check("EX1.3b", "外层卡片账号圆标使用 主/备1/备2 顺位文案（无 默 / #1 / #2），且圆标行支持 Pointer 横向拖拽容器",
          bool(slot_lists)
          and all(slots == ["主", "备1", "备2"][:len(slots)] for slots in slot_lists)
          and not legacy_badge
          and all(r["badges"] >= 1 for r in data["dragRows"]),
          json.dumps({"slotLists": slot_lists, "positions": positions,
                      "legacyBadgeText": legacy_badge, "dragRows": data["dragRows"]},
                     ensure_ascii=False)[:700])
    note("EX1.3b.INFO", "外层账号圆标 tooltip（真实身份存在时才显示；默认账号为产品自身文案）",
         json.dumps(sorted(set(badge_titles)), ensure_ascii=False))

    # §2.4 — the provider card account badges drag horizontally (the third Pointer surface).
    multi = page.evaluate("""() => {
      const rows = [...document.querySelectorAll('[data-pv-account-row]')];
      const best = rows.slice().sort((a, b) =>
        b.querySelectorAll('[data-pv-drag]').length - a.querySelectorAll('[data-pv-drag]').length)[0];
      if (!best) return null;
      return { engine: best.dataset.pvEngine || '',
               badges: best.querySelectorAll('[data-pv-drag]').length };
    }""")
    if multi and multi["badges"] >= 2:
        container = f'[data-pv-account-row][data-pv-engine="{multi["engine"]}"]'
        badges_before = dom_order(page, container, "[data-pv-drag]", "data-pv-profile")
        drag = drag_order(page, container, "[data-pv-drag]", "data-pv-profile",
                          handle_sel=f'{container} [data-pv-drag]', axis="x", distance=150)
        badges_after = drag.get("order") or []
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
        open_page(page, "providers")
        page.wait_for_timeout(600)
        badges_reload = dom_order(page, container, "[data-pv-drag]", "data-pv-profile")
        check("EX2.4g", "§2.4 供应商卡片账号圆标 Pointer 横向拖拽：真实 down/move/up 后顺序改变且 F5 后保留",
              len(badges_before) >= 2 and bool(badges_after) and badges_after != badges_before
              and badges_reload == badges_after,
              json.dumps({"engine": multi["engine"], "before": badges_before,
                          "after": badges_after, "reload": badges_reload}, ensure_ascii=False)[:700])
        escape = drag_order(page, container, "[data-pv-drag]", "data-pv-profile",
                            handle_sel=f'{container} [data-pv-drag]', axis="x", distance=150, escape=True)
        check("EX2.4h", "§2.4 供应商卡片账号圆标：拖拽中按 Esc 取消，顺序不变",
              (escape.get("order") or []) == badges_reload,
              json.dumps({"before": badges_reload, "afterEscape": escape.get("order")},
                         ensure_ascii=False)[:500])
    else:
        check("EX2.4g", "§2.4 供应商卡片账号圆标 Pointer 横向拖拽：真实 down/move/up 后顺序改变且 F5 后保留",
              False, f"no CLI with 2+ account badges: {json.dumps(multi, ensure_ascii=False)}")
        check("EX2.4h", "§2.4 供应商卡片账号圆标：拖拽中按 Esc 取消，顺序不变",
              False, "skipped: no multi-account card")

    head_buttons = data["headButtons"]
    check("EX1.4", "#34 禁动区：顶部『CLI 引擎 N』标题 + 『添加 API 渠道』『添加 CLI』两个按钮的位置与顺序未变",
          data["headTitle"].startswith("CLI 引擎") and len(head_buttons) == 2
          and head_buttons[0]["action"] == "open-channel" and head_buttons[1]["action"] == "cli-open-catalog"
          and head_buttons[0]["x"] < head_buttons[1]["x"],
          json.dumps({"headTitle": data["headTitle"], "headCount": data["headCount"],
                      "headButtons": head_buttons, "headChildOrder": data["headChildOrder"]},
                     ensure_ascii=False)[:800])

    # §2.5 — the signed-out compact card's pill now opens the detail modal
    # (『查看详情』, cd-open); inside the modal the account row carries the real
    # `cli-login-start` button, which must fire that CLI's login request.
    login_hits = []
    listener = lambda req: login_hits.append(req.url) if "/login" in req.url else None  # noqa: E731
    target = page.evaluate("""() => {
      const card = document.querySelector('.pv-compact-card');
      if (!card) return null;
      const pill = card.querySelector('.pv-login-pill');
      return {
        engine: card.querySelector('[data-engine]')?.dataset.engine || '',
        action: pill?.dataset.action || '',
        pillText: pill?.textContent.replace(/\\s+/g, ' ').trim() || '',
      };
    }""")
    engine = (target or {}).get("engine", "")
    modal_login = False
    page.on("request", listener)
    try:
        if target:
            page.locator(
                f'.pv-compact-card:has([data-engine="{engine}"]) .pv-login-pill').first.click()
            page.wait_for_selector(".modal .cli-detail-acc-row", timeout=10000)
            page.wait_for_timeout(400)
            login_btn = page.locator(
                f'.modal [data-action="cli-login-start"][data-engine="{engine}"]')
            modal_login = login_btn.count() > 0
            if modal_login:
                login_btn.first.click()
            page.wait_for_timeout(2500)
    except Exception:  # noqa: BLE001 - recorded as FAIL below, never silently green
        modal_login = False
    finally:
        page.remove_listener("request", listener)
        close_modal(page)
    check("EX2.5", "未登录卡的『查看详情』胶囊打开详情弹窗，弹窗内登录按钮真实触发该 CLI 的登录流程请求（夹具假 CLI，0 费用）",
          bool(engine) and (target or {}).get("action") == "cd-open"
          and modal_login
          and any(f"/api/cli-engines/{engine}/login" in url for url in login_hits),
          json.dumps({"engine": engine, "pillAction": (target or {}).get("action", ""),
                      "pillText": (target or {}).get("pillText", ""),
                      "modalLoginButton": modal_login,
                      "requests": login_hits[:5]}, ensure_ascii=False)[:700])

    scan = legacy_scan(page)
    check("EX3.2", "§3 供应商页旧元素清零：无账号圆标『默』/『#1』『#2』、未登录卡无账号圆标与『0 个模型』、无『刷新检测』、无 draggable=true 元素",
          scan["legacyCircleCount"] == 0 and scan["legacyHashLabelCount"] == 0
          and scan["zeroModelsCount"] == 0 and scan["refreshDetectCount"] == 0
          and scan["draggableCount"] == 0 and scan["crumbCount"] == 0,
          json.dumps({"legacyCircleCount": scan["legacyCircleCount"],
                      "legacyHashLabelCount": scan["legacyHashLabelCount"],
                      "zeroModelsCount": scan["zeroModelsCount"],
                      "refreshDetectCount": scan["refreshDetectCount"],
                      "draggableCount": scan["draggableCount"],
                      "draggableSample": scan["draggableSample"],
                      "crumbCount": scan["crumbCount"],
                      "compactAccountBadges": [c["accountBadges"] for c in compact_cards]},
                     ensure_ascii=False)[:900])
    check("EX3.2b", "§3 未登录紧凑卡只有『登录』胶囊：无账号圆标、无『N 个模型』计数节点",
          all(c["accountBadges"] == 0 and c["countNodes"] == 0 and c["loginPills"] == 1
              and not re.search(r"\d+\s*个模型", c["text"]) for c in compact_cards),
          json.dumps(compact_cards, ensure_ascii=False)[:800])

    # §4.2 — the named close-ups: one card above the divider, one below it, one not-signed-in card.
    # The two grids are tagged in the DOM first, because `:nth-of-type` cannot address them
    # reliably (the zone also holds a `.section-head` and the divider as sibling divs).
    shots = []
    try:
        page.evaluate("""() => {
          document.querySelectorAll('[data-qa-shot]').forEach((el) => el.removeAttribute('data-qa-shot'));
          const z = [...document.querySelectorAll('.pv-zone')].find((x) =>
            (x.querySelector('.section-title')?.textContent.trim() || '') === '已登录');
          if (!z) return;
          const divider = z.querySelector('.pv-quota-divider');
          [...z.querySelectorAll('.pv-card-grid')].forEach((g) => {
            const below = divider
              && (divider.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING);
            g.setAttribute('data-qa-shot', below ? 'providers-below' : 'providers-above');
          });
        }""")
        if with_quota:
            snap_el(page, '[data-qa-shot="providers-above"] .pv-card',
                    "ex4-providers-card-above-divider.png")
            shots.append("above")
        if without_quota:
            snap_el(page, '[data-qa-shot="providers-below"] .pv-card',
                    "ex4-providers-card-below-divider.png")
            shots.append("below")
        if compact_cards:
            snap_el(page, ".pv-compact-card", "ex4-providers-signedout-card.png")
            shots.append("signedout")
    except Exception as exc:  # noqa: BLE001
        shots.append(f"error:{exc}"[:160])
    check("EX4.2", "§4 局部特写：已登录分隔线上/下各一张卡 + 一张未登录卡（locator.screenshot）",
          len(shots) == 3 and all(s in ("above", "below", "signedout") for s in shots),
          json.dumps({"shots": shots}, ensure_ascii=False)[:500])

    # ── §6 模型供应商 · OpenCode 卡 ───────────────────────────────────────
    # 「已安装但无凭据」的 OpenCode 必须落在「已登录/可用」区，且绝不能掉进
    # 「未登录」区；真正需要登录的 CLI（Gemini）必须仍然留在「未登录」区。
    zone_snapshot = _zone_cards(page)
    zones = zone_snapshot.get("zones") or {}
    signed_cards = (zones.get("已登录") or {}).get("cards") or []
    signed_out_zone = zones.get("未登录") or {}
    opencode_signed = [c for c in signed_cards if c.get("engine") == "opencode"]
    opencode_signed_out = ([c for c in (signed_out_zone.get("cards") or [])
                            if c.get("engine") == "opencode"]
                           + [c for c in (signed_out_zone.get("compact") or [])
                              if c.get("engine") == "opencode"])
    login_needed_still_signed_out = [c for c in (signed_out_zone.get("compact") or [])
                                      if c.get("engine") != "opencode"]
    check("EX6.14",
          "§6 模型供应商 · OpenCode 卡：已安装但无凭据时进「已登录/可用」区、"
          "不在「未登录」区；仍需登录的 CLI 继续留在「未登录」区",
          bool(opencode_signed) and not opencode_signed_out and bool(login_needed_still_signed_out),
          json.dumps({"theme": zone_snapshot.get("theme"),
                      "opencodeInSignedIn": [c.get("name") for c in opencode_signed],
                      "opencodeInSignedOut": [c.get("name") for c in opencode_signed_out],
                      "signedOutZone": signed_out_zone}, ensure_ascii=False)[:900])

    # ── §6 模型供应商 · 已登录卡灰点 ──────────────────────────────────────
    # 「未在队列」灰点必须在浅色与深色主题都真的可见：不透明、有真实尺寸、
    # 且颜色不同于卡片底色（旧的 --line-strong 未定义会渲染成看不见的点）。
    original_theme = zone_snapshot.get("theme") or "light"
    other_theme = "dark" if original_theme != "dark" else "light"
    primary_snapshot = zone_snapshot
    other_snapshot = None
    try:
        open_page(page, "settings")
        set_theme(page, other_theme)
        open_page(page, "providers")
        page.wait_for_timeout(800)
        other_snapshot = _zone_cards(page)
    except Exception as exc:  # noqa: BLE001
        note("EX6.15.INFO", "深色主题切换失败", str(exc)[:200])
    try:
        open_page(page, "settings")
        set_theme(page, original_theme)
        open_page(page, "providers")
        page.wait_for_timeout(500)
    except Exception as exc:  # noqa: BLE001
        note("EX6.15.INFO", "主题还原失败", str(exc)[:200])

    def _theme_rows(snapshot):
        rows = _grey_dots(snapshot) if snapshot else []
        return [{
            "zone": r.get("zone"), "engine": r.get("engine"), "name": r.get("name"),
            "dotTitle": r.get("dotTitle"), "dotBg": r.get("dotBg"), "dotOpacity": r.get("dotOpacity"),
            "dotW": r.get("dotW"), "dotH": r.get("dotH"), "cardBg": r.get("cardBg"),
            "painted": (_opaque(r.get("dotBg")) and str(r.get("dotOpacity")) not in ("0", "0.0")
                        and (r.get("dotW") or 0) >= 4 and (r.get("dotH") or 0) >= 4
                        and r.get("dotBg") != r.get("cardBg")),
        } for r in rows]

    rows_a = _theme_rows(primary_snapshot)
    rows_b = _theme_rows(other_snapshot)
    check("EX6.15",
          "§6 模型供应商 · 已登录卡灰点：「未在队列」灰点在浅色与深色主题均可见"
          "（不透明、有真实尺寸、颜色不同于卡片底色）",
          bool(rows_a) and bool(rows_b)
          and all(r["painted"] for r in rows_a) and all(r["painted"] for r in rows_b)
          and all(r["dotTitle"] == "未在队列" for r in rows_a + rows_b),
          json.dumps({"originalTheme": original_theme, "otherTheme": other_theme,
                      "rows": rows_a, "otherRows": rows_b}, ensure_ascii=False)[:1200])

    # ── §6 追加局部特写：OpenCode 卡 ──────────────────────────────────────
    opencode_shot = ""
    try:
        page.evaluate("""() => {
          document.querySelectorAll('[data-qa-shot]').forEach((el) => el.removeAttribute('data-qa-shot'));
          const card = document.querySelector('.pv-card [data-pv-engine="opencode"]')
            ?.closest('.pv-card');
          if (card) card.setAttribute('data-qa-shot', 'providers-opencode');
        }""")
        if page.locator('[data-qa-shot="providers-opencode"]').count():
            snap_el(page, '[data-qa-shot="providers-opencode"]', "ex4-providers-opencode-card.png")
            opencode_shot = "ex4-providers-opencode-card.png"
    except Exception as exc:  # noqa: BLE001
        opencode_shot = f"error: {exc}"[:160]
    check("EX4.10", "§6 追加局部特写：OpenCode 卡（已登录·可用 区的 OpenCode 卡片）1 张 locator.screenshot",
          opencode_shot == "ex4-providers-opencode-card.png", opencode_shot)
    return data
