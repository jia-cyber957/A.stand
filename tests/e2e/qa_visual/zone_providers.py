"""#34/#30/#29 — the provider page and the CLI detail modal (verbatim extract)."""
import json

from .config import OUT_DIR, PROTO_FILES
from .fixtures import api
from .geometry import QW_CIRCLE_JS, circle_problems, geometry_issues
from .pages import open_page
from .shots import shoot_prototype, snap, snap_el
from .state import check, track

def zone3_providers(page, browser, base, token):
    track["page"] = "zone3"
    open_page(page, "providers")
    info = page.evaluate("""(() => {
      const content = document.querySelector('.content');
      const head = content.querySelector('.content-inner > .section-head');
      const cards = [...content.querySelectorAll('.pv-card')];
      const border = cards[0] ? getComputedStyle(cards[0]) : null;
      const counts = cards.map((c) => {
        const el = c.querySelector('.pv-card-count');
        if (!el) return null;
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        return { text: el.textContent.trim(), nowrap: cs.whiteSpace, h: Math.round(r.height), line: parseFloat(cs.lineHeight) || 0, svg: !!c.querySelector('.pv-card-top svg') };
      });
      return {
        headButtons: head ? [...head.querySelectorAll('button')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim()) : [],
        refreshDetect: /刷新检测/.test(content.innerText),
        accountCountText: /·\\s*\\d+\\s*账号/.test(content.innerText),
        cards: cards.length,
        borderWidth: border?.borderTopWidth || '', borderColor: border?.borderTopColor || '', cardBg: border?.backgroundColor || '',
        counts,
        wallSections: content.querySelectorAll('.plugin-section').length,
        wallGrids: content.querySelectorAll('.plugin-quota-grid').length,
        wallCards: content.querySelectorAll('.plugin-quota-grid .plugin-card').length,
        wallTitle: /官方额度|插件额度/.test(content.innerText),
        refreshAll: !!content.querySelector('[data-action="plugin-refresh-all"]'),
      };
    })()""")
    check("Z3.1", "供应商页无『刷新检测』且顶部仅『添加 API 渠道 / 添加 CLI』",
          not info["refreshDetect"] and any("添加 API 渠道" in b for b in info["headButtons"])
          and any("添加 CLI" in b for b in info["headButtons"]), json.dumps(info["headButtons"], ensure_ascii=False))
    check("Z3.2", "旧版『官方额度 / 插件额度』卡片墙 count === 0 且无刷新入口",
          info["wallSections"] == 0 and info["wallGrids"] == 0 and info["wallCards"] == 0
          and not info["wallTitle"] and not info["refreshAll"],
          json.dumps({k: info[k] for k in ("wallSections", "wallGrids", "wallCards", "wallTitle", "refreshAll")}))
    check("Z3.3", "3 合 1 卡片使用主题变量 1px 边框、余额微件无方框且无『· M 账号』",
          info["cards"] > 0 and info["borderWidth"] == "1px" and "rgba(0, 0, 0, 0)" not in info["borderColor"]
          and not info["accountCountText"], json.dumps({"cards": info["cards"], "border": [info["borderWidth"], info["borderColor"]]}))
    card_circles = page.evaluate(QW_CIRCLE_JS, ".content")
    bad_circles = circle_problems(card_circles)
    check("Z3.3b", "供应商卡片每个 .qw-circle 尺寸>0 且有可见容器（plain 圆描边/底色非 transparent，不退化为裸首字母）",
          bool(card_circles) and not bad_circles,
          json.dumps({"circles": len(card_circles or []), "bad": bad_circles[:4]}, ensure_ascii=False)[:700])
    bad_counts = [c for c in info["counts"] if not c or c["nowrap"] != "nowrap" or (c["line"] and c["h"] > c["line"] * 1.6) or not c["svg"]]
    check("Z3.4", "『N 个模型』与箭头 `>` 均 nowrap、不收缩，绝不折成两行",
          not bad_counts, json.dumps(bad_counts, ensure_ascii=False)[:600])

    # #34 — 未登录方案 A 紧凑卡绝不出现『0 个模型』这类假计数；已登录卡所在网格严格 3 列。
    zones = page.evaluate("""(() => {
      const zoneOf = (el) => el?.closest('.pv-zone')?.querySelector('.section-title')?.textContent.trim() || '';
      const compact = [...document.querySelectorAll('.pv-compact-card')].map((c) => ({
        zone: zoneOf(c),
        text: (c.innerText || '').replace(/\\s+/g, ' ').trim(),
        countNodes: c.querySelectorAll('.pv-card-count').length,
        loginPills: c.querySelectorAll('.pv-login-pill').length,
        pvCards: c.querySelectorAll('.pv-card').length,
        modelWord: /(\\d+)\\s*个模型|(\\d+)\\s*models/.test((c.innerText || '')),
      }));
      const grids = [...document.querySelectorAll('.pv-zone .pv-card-grid')].map((g) => ({
        zone: zoneOf(g),
        cls: g.className,
        cols: getComputedStyle(g).gridTemplateColumns.split(/\\s+/).filter(Boolean).length,
        signedCards: g.querySelectorAll('.pv-card').length,
        compactCards: g.querySelectorAll('.pv-compact-card').length,
      }));
      return { compact, grids };
    })()""")
    check("Z3.8", "未登录紧凑卡存在且无『0 个模型』假计数（无 pv-card-count、只留『登录』胶囊）",
          bool(zones["compact"]) and all(not c["modelWord"] and c["countNodes"] == 0 and c["pvCards"] == 0
                  and c["loginPills"] == 1 and bool(c["zone"]) for c in zones["compact"]),
          json.dumps(zones["compact"], ensure_ascii=False)[:900])
    check("Z3.9", "已登录供应商卡所在网格严格 3 列（grid-template-columns 实测 3 轨且内含已登录卡）",
          bool(zones["grids"]) and all(g["cols"] == 3 for g in zones["grids"])
          and any(g["signedCards"] > 0 for g in zones["grids"]),
          json.dumps({"grids": zones["grids"]}, ensure_ascii=False)[:800])

    # 「队列在用」动态分区：非空队列时必须出现，且与「已登录」区去重；队列清空后必须隐藏。
    queue_info = page.evaluate("""(() => {
      const titleOf = (zone) => zone.querySelector('.section-title')?.textContent.trim() || '';
      const enginesOf = (zone) => [...new Set([...zone.querySelectorAll('.pv-card [data-pv-engine]')]
        .map((e) => e.dataset.pvEngine).filter(Boolean))];
      const zones = [...document.querySelectorAll('.pv-zone')].map((z) => ({ title: titleOf(z), engines: enginesOf(z) }));
      const queue = zones.filter((z) => z.title === '队列在用');
      const signed = zones.filter((z) => z.title === '已登录');
      const signedEngines = signed.flatMap((z) => z.engines);
      const queueEngines = queue.flatMap((z) => z.engines);
      return {
        queueZones: queue.length,
        queueEngines,
        signedEngines,
        overlaps: queueEngines.filter((e) => signedEngines.includes(e)),
      };
    })()""")
    check("Z3.10", "队列非空时『队列在用』分区动态出现，且与『已登录』区严格去重",
          queue_info["queueZones"] == 1 and bool(queue_info["queueEngines"])
          and not queue_info["overlaps"],
          json.dumps(queue_info, ensure_ascii=False)[:800])

    original_roles = (api(base, token, "/api/settings").get("settings") or {}).get("roles") or {}
    try:
        api(base, token, "/api/settings", "POST", {"roles": {
            "oracle": {"queue": []}, "hephaestus": {"queue": []}}})
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
        open_page(page, "providers")
        empty_queue_info = page.evaluate("""(() => {
          const titles = [...document.querySelectorAll('.pv-zone .section-title')]
            .map((e) => e.textContent.trim());
          return { queueZones: titles.filter((t) => t === '队列在用').length, titles };
        })()""")
        check("Z3.11", "队列为空时『队列在用』分区自动隐藏",
              empty_queue_info["queueZones"] == 0,
              json.dumps(empty_queue_info, ensure_ascii=False)[:800])
    finally:
        restored = {role: {"queue": (original_roles.get(role) or {}).get("queue") or []}
                    for role in ("oracle", "hephaestus")}
        api(base, token, "/api/settings", "POST", {"roles": restored})
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
        open_page(page, "providers")
    full = snap(page, "z3-providers-full.png")
    if info["cards"]:
        snap_el(page, ".pv-card", "z3-card.png")

    # Add CLI catalog: installed rows must not duplicate the login action in their action column.
    page.click('[data-action="cli-open-catalog"]')
    page.wait_for_selector(".cli-preset-row", timeout=10000)
    page.wait_for_timeout(300)
    catalog = page.evaluate("""(() => {
      const rows = [...document.querySelectorAll('.cli-preset-row')];
      return rows.map((r) => ({
        installed: /已安装|Installed/.test(r.innerText),
        actionLogin: r.querySelectorAll('.cli-preset-actions [data-action="cli-login-start"]').length,
        anyLogin: [...r.querySelectorAll('button')].filter((b) => /^\\s*登录\\s*$/.test(b.innerText)).length,
      }));
    })()""")
    check("Z3.5", "添加 CLI 目录已安装项不再渲染重复『登录』按钮（count === 0）",
          catalog and all(x["actionLogin"] == 0 and x["anyLogin"] == 0 for x in catalog),
          json.dumps([x for x in catalog if x["actionLogin"] or x["anyLogin"]], ensure_ascii=False)[:600])
    page.click('.modal [data-action="close-modal"]')
    page.wait_for_selector(".modal", state="detached", timeout=10000)

    # Detail modal: no Codex percentage strip, no black login, no manual switch/test connection.
    engine = page.evaluate("""(() => {
      const signed = [...document.querySelectorAll('.pv-card:not(.signed-out)')];
      const el = signed.find((c) => c.querySelector('[data-action="cd-open"]'));
      return el ? el.querySelector('[data-action="cd-open"]').dataset.engine : (document.querySelector('[data-action="cd-open"]')?.dataset.engine || '');
    })()""")
    check("Z3.6a", "存在可打开的已登录 CLI 详情入口", bool(engine), engine)
    if engine:
        page.click(f'[data-action="cd-open"][data-engine="{engine}"]')
        page.wait_for_selector(".cli-detail-acc-row", timeout=12000)
        page.wait_for_timeout(400)
        detail = page.evaluate("""(() => {
          const modal = document.querySelector('.modal');
          const rows = [...modal.querySelectorAll('.cli-detail-acc-row')];
          const first = rows[0];
          return {
            rows: rows.length,
            loggedIn: /已登录/.test(first?.innerText || ''),
            loginButtons: [...modal.querySelectorAll('button')].filter((b) => /^\\s*登录\\s*$/.test(b.innerText)).length,
            remainingPct: /剩余\\s*\\d+\\s*%/.test(modal.innerText),
            codexBar: modal.querySelectorAll('.cli-detail-quota').length,
            testConnection: /测试连通/.test(modal.innerText),
            switchButton: [...modal.querySelectorAll('button')].filter((b) => /^\\s*切换\\s*$/.test(b.innerText)).length,
            firstDelete: !!first?.querySelector('[data-action="cd-unbind-default"], [data-action="cd-del-profile"]'),
            firstToggle: !!first?.querySelector('[data-action="cd-toggle-default"], [data-action="cd-toggle-profile"]'),
            grip: !!first?.querySelector('.cd-acc-grip'),
            widgets: modal.querySelectorAll('.cli-detail-acc-row .qw').length,
          };
        })()""")
        check("Z3.6", "详情弹窗无旧百分比条 / 黑登录 / 手动切换 / 测试连通，主号可删可停且带圆形微件",
              detail["rows"] > 0 and (detail["loginButtons"] == 0 or not detail["loggedIn"]) and not detail["remainingPct"]
              and detail["codexBar"] == 0 and not detail["testConnection"] and detail["switchButton"] == 0
              and detail["firstDelete"] and detail["firstToggle"] and detail["grip"] and detail["widgets"] > 0,
              json.dumps(detail, ensure_ascii=False)[:700])
        modal_circles = page.evaluate(QW_CIRCLE_JS, ".modal")
        bad_modal_circles = circle_problems(modal_circles)
        check("Z3.6d", "详情弹窗账号行每个 .qw-circle 尺寸>0 且有可见容器（plain 圆描边/底色非 transparent）",
              bool(modal_circles) and not bad_modal_circles,
              json.dumps({"circles": len(modal_circles or []), "bad": bad_modal_circles[:4]}, ensure_ascii=False)[:700])
        snap(page, "z3-detail-modal.png")
        snap_el(page, ".cli-detail-acc-row", "z3-detail-acc-row.png")
        issues, raw, precise = geometry_issues(page, ".modal")
        check("Z3.7", "详情弹窗活动层几何 0 问题（背景遮罩内容不计）", not issues,
              json.dumps({"confirmed": issues[:4], "raw": raw[:4], "precise": precise[:4]}, ensure_ascii=False)[:800])
        page.click('.modal [data-action="close-modal"]')
        page.wait_for_selector(".modal", state="detached", timeout=10000)

    # Codex detail must always be openable; with the quota fixture active it renders circular
    # account widgets and never the legacy percentage strip.
    codex_entries = page.locator('[data-action="cd-open"][data-engine="codex"]')
    check("Z3.6c", "Codex 详情入口存在且可打开（缺失即失败）", codex_entries.count() > 0,
          f"entries={codex_entries.count()}")
    if codex_entries.count():
        codex_entries.first.click()
        page.wait_for_selector(".modal .cli-detail-acc-row", timeout=12000)
        page.wait_for_timeout(350)
        codex_detail = page.evaluate("""(() => {
          const modal = document.querySelector('.modal');
          return {
            rows: modal.querySelectorAll('.cli-detail-acc-row').length,
            oldBar: modal.querySelectorAll('.cli-detail-quota').length,
            oldPct: /剩余\\s*\\d+\\s*%/.test(modal.innerText),
            widgets: modal.querySelectorAll('.cli-detail-acc-row .qw').length,
            modes: [...modal.querySelectorAll('.cli-detail-acc-row .qw')].map((e) => e.dataset.qwMode || ''),
          };
        })()""")
        check("Z3.6b", "Codex 详情在额度夹具下渲染圆形微件（widgets>=1），无旧百分比文字条",
              codex_detail["rows"] > 0 and codex_detail["widgets"] >= 1
              and codex_detail["oldBar"] == 0 and not codex_detail["oldPct"],
              json.dumps(codex_detail, ensure_ascii=False))
        page.click('.modal [data-action="close-modal"]')
        page.wait_for_selector(".modal", state="detached", timeout=10000)

    proto, ready = shoot_prototype(browser, PROTO_FILES["providers"], "z3-providers-proto.png", 1280, 800)
    proto_modal, ready_modal = shoot_prototype(browser, PROTO_FILES["provider-detail"], "z3-detail-proto.png", 1280, 800)
    return {"providers_full": full, "providers_proto": proto, "detail_proto": proto_modal,
            "cdn": ready, "cdn_detail": ready_modal}
