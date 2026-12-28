"""#31 — sidebar quota strip, pager and the quota-cell jump (verbatim extract)."""
import json
import time

from .fixtures import api
from .geometry import geometry_issues
from .pages import goto_console, new_page, open_page
from .shots import snap_el
from .state import check, note, track

def zone1_sidebar(page, base, token):
    track["page"] = "zone1"
    open_page(page, "roles")
    foot = page.evaluate("""(() => {
      const foot = document.querySelector('.sidebar-foot');
      const sidebar = document.querySelector('.sidebar');
      const cells = [...document.querySelectorAll('.sidebar-quota-cell')];
      const master = foot.querySelector('.sidebar-power-label strong');
      const last = cells[cells.length - 1];
      const lr = last?.getBoundingClientRect(), sr = sidebar?.getBoundingClientRect();
      return {
        text: foot.innerText,
        cells: cells.length,
        modes: cells.map((c) => c.querySelector('.qw')?.dataset.qwMode || '').sort(),
        heights: cells.map((c) => Math.round(c.getBoundingClientRect().height)),
        fourthInside: !!lr && !!sr && lr.right <= sr.right + 1 && lr.left >= sr.left - 1,
        masterLabel: master?.textContent.trim() || '',
        masterLineRects: master ? master.getClientRects().length : 0,
        hasQuota: !!foot.querySelector('.sidebar-quota'),
        master: foot.querySelectorAll('[data-action="toggle-master"]').length,
        pager: foot.querySelectorAll('[data-action="quota-page"]').length,
        leaksIp: /127\\.0\\.0\\.1:/.test(foot.innerText),
        leaksGatewayWord: /网关\\s*127\\.0\\.0\\.1/.test(foot.innerText),
      };
    })()""")
    check("Z1.1", "左下角仅『队列实时额度 4 格 + 单行全局调度』且无网关 IP 文案",
          foot["hasQuota"] and foot["cells"] == 4 and foot["master"] == 1 and not foot["leaksIp"]
          and not foot["leaksGatewayWord"], json.dumps(foot, ensure_ascii=False))
    check("Z1.2", "底栏 4 格覆盖 dual_ring / single_ring / value_only / none",
          foot["modes"] == ["dual_ring", "none", "single_ring", "value_only"], json.dumps(foot["modes"]))
    check("Z1.3", "第 4 格完整落在侧栏内且 4 格均为 48px 高轨道",
          foot["fourthInside"] and all(h >= 46 for h in foot["heights"]), json.dumps(foot["heights"]))
    check("Z1.4", "全局开关收口为单行『全局调度』（文本仅 1 行）",
          foot["masterLabel"] == "全局调度" and foot["masterLineRects"] == 1,
          json.dumps({"label": foot["masterLabel"], "rects": foot["masterLineRects"]}))
    snap_el(page, ".sidebar-foot", "z1-sidebar-foot.png")
    # Z1.5 itself (>=5 sources -> `< >` visible + really pageable) runs in zone1_pager; here the
    # strip must stay a single page with no pager while the queue holds exactly 4 sources.
    sources = len([i for i in (api(base, token, "/api/quotas").get("items") or []) if i.get("inQueue")])
    check("Z1.5a", "底栏翻页入口与队列额度来源数一致（<=4 隐藏 / >4 渲染 `< >`）",
          foot["pager"] == (0 if sources <= 4 else 2),
          json.dumps({"sources": sources, "pager": foot["pager"]}))

    # Clicking a quota cell must jump to providers AND open that engine's detail modal.
    engine = page.evaluate("document.querySelector('.sidebar-quota-cell')?.dataset.engine || ''")
    page.click(".sidebar-quota-cell")
    page.wait_for_selector(".modal .cli-detail-acc-row", timeout=12000)
    opened = page.evaluate("({ page: document.querySelector('.nav-item.active')?.dataset.page || '', modal: !!document.querySelector('.modal') })")
    check("Z1.6", "点击底栏额度格 → 跳转供应商并打开对应详情弹窗",
          opened["page"] == "providers" and opened["modal"] and bool(engine), json.dumps({"engine": engine, **opened}))
    page.click('.modal [data-action="close-modal"]')
    page.wait_for_selector(".modal", state="detached", timeout=10000)
    issues, raw, precise = geometry_issues(page)
    check("Z1.7", "底栏/供应商落点几何 0 问题（geom_probe + 逐行文本重叠）", not issues,
          json.dumps({"confirmed": issues[:4], "raw": raw[:4], "precise": precise[:4]}, ensure_ascii=False)[:800])


def zone1_pager(browser, base, token):
    """Z1.5 executable: with >=5 in-queue quota sources the sidebar strip must render `< >` and page.

    Extra Codex accounts are virtual QA fixtures (real daemon, real /api/quotas, no request
    interception): each new profile is its own in-queue quota source, so the strip gets a 2nd page.
    """
    track["page"] = "zone1:pager"
    created = []
    original_hepha_queue = []
    ctx, page = new_page(browser, 1280, 800)
    try:
        for i in range(2):
            extra = api(base, token, "/api/cli-engines/codex/accounts", "POST", {"label": f"QA 翻页号 {i + 1}"})
            pid = (extra.get("profile") or {}).get("id") or ""
            if pid:
                created.append(pid)
        # A quota item only counts as an in-queue strip source when a queued
        # model is pinned to that exact account (queueAccounts pin per model),
        # so pin two distinct Codex models (the seeded QA model + the legacy
        # GPT fixture model) to the two extra profiles. That yields agy +
        # grok + amp + codex-extra1 + codex-extra2 = 5 in-queue sources.
        if len(created) == 2:
            settings_now = api(base, token, "/api/settings").get("settings") or {}
            hepha_now = ((settings_now.get("roles") or {}).get("hephaestus") or {})
            original_hepha_queue = [e if isinstance(e, str) else (e.get("id") or e.get("modelId") or "")
                                    for e in (hepha_now.get("queue") or [])]
            queue_now = [q for q in original_hepha_queue if q]
            for extra_model in ("cli:codex:gpt-5-codex",):
                if extra_model not in queue_now:
                    queue_now.append(extra_model)
            api(base, token, "/api/settings", "POST", {"roles": {"hephaestus": {
                "queue": queue_now,
                "queueAccounts": {
                    "qa-quota-codex": created[0],
                    "cli:codex:gpt-5-codex": created[1],
                }}}})
        sources = []
        for _ in range(60):
            sources = [i for i in (api(base, token, "/api/quotas").get("items") or []) if i.get("inQueue")]
            if len(sources) >= 5:
                break
            time.sleep(0.25)

        def strip():
            return page.evaluate("""(() => {
              const foot = document.querySelector('.sidebar-foot');
              const pager = [...foot.querySelectorAll('[data-action="quota-page"]')];
              const prev = pager.find((b) => b.dataset.delta === '-1');
              const next = pager.find((b) => b.dataset.delta === '1');
              const shown = (b) => !!b && b.getClientRects().length > 0;
              return {
                buttons: pager.length,
                visible: pager.filter(shown).length,
                prevDisabled: prev ? prev.disabled : null,
                nextDisabled: next ? next.disabled : null,
                cells: foot.querySelectorAll('.sidebar-quota-cell').length,
                titles: [...foot.querySelectorAll('.sidebar-quota-cell')].map((c) => c.title || ''),
                circles: foot.querySelectorAll('.qw-circle').length,
              };
            })()""")

        goto_console(page, base, token)
        page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
        page.wait_for_timeout(300)
        first = strip()
        snap_el(page, ".sidebar-foot", "z1-sidebar-foot-pager.png")
        page.click('[data-action="quota-page"][data-delta="1"]')
        page.wait_for_timeout(300)
        second = strip()
        page.click('[data-action="quota-page"][data-delta="-1"]')
        page.wait_for_timeout(300)
        back = strip()
        check("Z1.5", "≥5 个额度来源时底栏渲染 `< >` 且可切页（第 2 页内容不同、`<` 回到第 1 页）",
              len(sources) >= 5 and first["buttons"] == 2 and first["visible"] == 2
              and first["cells"] == 4 and first["prevDisabled"] is True and first["nextDisabled"] is False
              and second["cells"] >= 1 and second["titles"] != first["titles"]
              and second["prevDisabled"] is False and second["nextDisabled"] is True
              and back["titles"] == first["titles"] and back["cells"] == 4,
              json.dumps({"sources": len(sources), "first": first, "second": second, "back": back},
                         ensure_ascii=False)[:900])
    finally:
        ctx.close()
        if original_hepha_queue:
            try:
                api(base, token, "/api/settings", "POST", {"roles": {"hephaestus": {
                    "queue": original_hepha_queue, "queueAccounts": {}}}})
            except Exception as exc:  # noqa: BLE001
                note("Z1.5.CLEAN", "恢复翻页前祝融队列", str(exc)[:160])
        for pid in created:
            try:
                api(base, token, f"/api/cli-engines/codex/accounts/{pid}", "DELETE")
            except Exception as exc:
                note("Z1.5.CLEAN", "删除 QA 翻页账号", str(exc)[:160])
