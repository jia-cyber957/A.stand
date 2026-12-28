"""#30 — roles & queues, the strategy bar and the model picker (verbatim extract)."""
import json
import re

from .config import OUT_DIR, PROTO_FILES
from .fixtures import api
from .geometry import geometry_issues
from .pages import open_page
from .shots import shoot_prototype, snap, snap_el
from .state import check, note, track

def zone2_roles(page, browser, base, token):
    track["page"] = "zone2"
    open_page(page, "roles")
    cards = page.evaluate("""(() => [...document.querySelectorAll('.role-card')].map((c) => ({
      smartSwitches: [...c.querySelectorAll('[role="switch"], .switch, input[type="checkbox"]')]
        .filter((e) => [e.getAttribute('aria-label') || '', e.title || '', e.textContent || ''].join(' ').includes('智能选型')).length,
      sessionList: c.querySelectorAll('.session-list').length,
      sessionText: /活跃持久化会话/.test(c.innerText),
      tiers: c.querySelectorAll('[data-action="cycle-tier"]').length,
    })))()""")
    check("Z2.1", "角色卡片无独立『智能选型』开关、无旧版『活跃持久化会话』列表",
          len(cards) == 2 and all(c["smartSwitches"] == 0 and c["sessionList"] == 0 and not c["sessionText"] for c in cards),
          json.dumps(cards, ensure_ascii=False))

    bar = page.evaluate("""(() => {
      const pills = [...document.querySelectorAll('.strategy-pill')];
      const exposed = pills.filter((p) => !p.hidden && p.getClientRects().length > 0);
      const more = document.querySelector('[data-strategy-more]');
      const toggle = more?.querySelector('button');
      return { total: pills.length, exposed: exposed.length, moreVisible: !!more && !more.hidden,
        moreLabel: toggle?.textContent.trim() || '', hidden: pills.filter((p) => p.hidden).length };
    })()""")
    check("Z2.2", "#47 主栏仅外露 3 档内置胶囊，溢出项收进带文案的『更多 (N) ▾』",
          bar["exposed"] == 3 and bar["moreVisible"]
          and re.match(r"更多 \(\d+\) ▾", bar["moreLabel"] or "") is not None,
          json.dumps(bar, ensure_ascii=False))

    # Move the mouse away first, then prove the closed ⓘ tooltip is really display:none.
    page.hover(".topbar")
    page.wait_for_timeout(200)
    tip = page.evaluate("""(() => {
      const info = document.querySelector('.strategy-card .strategy-info');
      const tip = info?.querySelector('.strategy-tooltip');
      if (!tip) return { present: false };
      const cs = getComputedStyle(tip), r = tip.getBoundingClientRect();
      return { present: true, display: cs.display, visibility: cs.visibility, h: Math.round(r.height) };
    })()""")
    check("Z2.3", "说明气泡关闭态 display:none 不占位、不被几何探针误判",
          tip["present"] and tip["display"] == "none" and tip["h"] == 0, json.dumps(tip, ensure_ascii=False))

    first = page.evaluate("""(() => {
      const row = document.querySelector('.role-card.oracle [data-queue-row]');
      const btn = row?.querySelector('[data-action="remove-model"]');
      return { present: !!btn, disabled: btn ? btn.disabled : true,
               text: row?.innerText || '' };
    })()""")
    check("Z2.4", "#47 模型池首行右侧存在可删 × 且行内无顺位/首选/上移",
          first["present"] and first["disabled"] is False
          and "①" not in first["text"] and "首选" not in first["text"] and "↑" not in first["text"],
          json.dumps(first))

    # Expand 更多, pick a strategy from the overflow and prove it is promoted into slot 5.
    page.click('[data-action="strategy-more"]')
    page.wait_for_selector("#strategy-overflow:not([hidden])", timeout=5000)
    overflow_name = page.evaluate("""(() => {
      const rows = [...document.querySelectorAll('#strategy-overflow [data-strategy-row]')]
        .filter((r) => !r.hidden && r.getClientRects().length > 0);
      return rows[0]?.querySelector('[data-action="strategy-activate"]')?.getAttribute('title') || '';
    })()""")
    if not overflow_name:
        raise RuntimeError("more popover exposed no strategy to select")
    page.evaluate("""(() => {
      const rows = [...document.querySelectorAll('#strategy-overflow [data-strategy-row]')]
        .filter((r) => !r.hidden && r.getClientRects().length > 0);
      rows[0].querySelector('[data-action="strategy-activate"]').click();
    })()""")
    page.wait_for_function("""(name) => [...document.querySelectorAll('.strategy-pill')]
      .some((p) => !p.hidden && p.getClientRects().length > 0 && p.getAttribute('title') === name
        && p.getAttribute('aria-pressed') === 'true')""", arg=overflow_name, timeout=8000)
    exposed_after = page.evaluate("""[...document.querySelectorAll('.strategy-pill')]
      .filter((p) => !p.hidden && p.getClientRects().length > 0).map((p) => p.getAttribute('title'))""")
    check("Z2.5", "#47 从『更多』选中溢出策略后立即生效并在主栏外露（≤5）",
          overflow_name in exposed_after and len(exposed_after) <= 5,
          json.dumps({"picked": overflow_name, "exposed": exposed_after}, ensure_ascii=False))
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=15000)
    open_page(page, "roles")
    page.wait_for_timeout(300)
    persisted = page.evaluate("""(() => {
      const exposed = [...document.querySelectorAll('.strategy-pill')].filter((p) => !p.hidden && p.getClientRects().length > 0);
      const hit = exposed.find((p) => p.getAttribute('aria-pressed') === 'true');
      return { names: exposed.map((p) => p.getAttribute('title')), active: hit?.getAttribute('title') || '', index: exposed.indexOf(hit) };
    })()""")
    check("Z2.6", "#47 F5 后该策略仍外露且保持生效",
          persisted["active"] == overflow_name and persisted["index"] >= 0,
          json.dumps(persisted, ensure_ascii=False))

    # Two signed-in accounts for a normal CLI must produce two vertical segments with quota circles.
    extra = api(base, token, "/api/cli-engines/codex/accounts", "POST", {"label": "QA 视觉备用号"})
    profile_id = (extra.get("profile") or {}).get("id") or ""
    try:
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=15000)
        open_page(page, "roles")
        page.wait_for_timeout(300)
        page.click(".role-card.oracle .add-slot-btn")
        page.wait_for_selector(".model-picker.cascade-picker", timeout=10000)
        page.wait_for_timeout(400)
        picker = page.evaluate("""(() => {
          const right = document.querySelector('.cascade-right');
          const left = document.querySelector('.cascade-left');
          return {
            leftIcons: left?.querySelectorAll('.cascade-engine-btn svg').length || 0,
            rightTabBars: right?.querySelectorAll('.seg, [role="tablist"], .account-tabs').length || 0,
            groups: right?.querySelectorAll('.picker-group').length || 0,
            accountHeads: [...(right?.querySelectorAll('.picker-account-head') || [])].map((h) => ({
              text: h.innerText.replace(/\\s+/g, ' ').trim(), widget: !!h.querySelector('.qw'),
              name: h.querySelector('.truncate')?.textContent.trim() || '',
            })),
          };
        })()""")
        check("Z2.7", "『+ 添加备选』左栏带品牌图标、右栏按账号纵向分段且无顶部账号切换胶囊条",
              picker["leftIcons"] > 0 and picker["rightTabBars"] == 0 and picker["groups"] > 0,
              json.dumps(picker, ensure_ascii=False)[:700])
        check("Z2.8", "同一普通 CLI 两个已登录账号渲染为两段，每段头部带圆形额度微件且账号名不同",
              len(picker["accountHeads"]) >= 2 and all(h["widget"] for h in picker["accountHeads"])
              and len({h["name"] for h in picker["accountHeads"]}) >= 2,
              json.dumps(picker["accountHeads"], ensure_ascii=False)[:700])
        snap_el(page, ".model-picker.cascade-picker", "z2-add-fallback.png")
        issues, raw, precise = geometry_issues(page)
        check("Z2.9", "『+ 添加备选』展开态几何 0 问题", not issues,
              json.dumps({"confirmed": issues[:4], "raw": raw[:4], "precise": precise[:4]}, ensure_ascii=False)[:800])
        page.click(".role-card.oracle .add-slot-btn")
        page.wait_for_timeout(250)
    finally:
        if profile_id:
            try:
                api(base, token, f"/api/cli-engines/codex/accounts/{profile_id}", "DELETE")
            except Exception as exc:
                note("Z2.CLEAN", "删除 QA 备用账号", str(exc)[:160])

    snap(page, "z2-roles-full.png")
    snap_el(page, ".strategy-card", "z2-strategy-bar.png")
    proto, ready = shoot_prototype(browser, PROTO_FILES["roles"], "z2-roles-proto.png", 1280, 800)
    return {"roles_full": OUT_DIR / "z2-roles-full.png", "roles_proto": proto, "cdn": ready}
