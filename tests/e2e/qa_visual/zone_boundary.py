"""Boundary whole-day fallback over the 60-turn data set (verbatim extract)."""
import json
from datetime import datetime

from .fixtures import api, start_daemon
from .pages import goto_console, new_page, open_page
from .seed import boundary_expected, seed_pricing, boundary_scenarios, fmt_compact, fmt_money, seed_boundary_telemetry
from .state import check, track

def zone_boundary_whole_day(browser, paths, now):
    """Real isolated daemon + real Chrome over the 60-turn data set: the UI must show the exact
    aggregate and raise the 边界日按整日汇总 hint exactly when a boundary day cannot be sliced."""
    track["page"] = "zone-boundary"
    data_dir = paths["boundaryDir"]
    data_dir.mkdir(parents=True, exist_ok=True)
    seed_boundary_telemetry(data_dir, now)
    _, base, token = start_daemon(paths, data_dir)
    seed_pricing(base, token)
    # Pool-A #54: /api/state is a lightweight snapshot without telemetry; the
    # observability panel lazy-loads it from /api/telemetry?limit=30, so the
    # expected aggregates are computed from that same lazy payload.
    tel = api(base, token, "/api/telemetry?limit=30") or {}
    ctx, page = new_page(browser, 1280, 800)
    try:
        goto_console(page, base, token)
        open_page(page, "observability")
        page.click('[data-action="obs-range"][data-range="custom"]')
        page.wait_for_selector(".obs-calendar", timeout=8000)
        for cid, title, start, end, want_hint in boundary_scenarios(now):
            page.fill('[data-obs-field="from"]', start.strftime("%Y-%m-%dT%H:%M"))
            page.dispatch_event('[data-obs-field="from"]', "change")
            page.wait_for_timeout(200)
            page.fill('[data-obs-field="to"]', end.strftime("%Y-%m-%dT%H:%M"))
            page.dispatch_event('[data-obs-field="to"]', "change")
            page.wait_for_timeout(450)
            got = page.evaluate("""(() => ({
              values: [...document.querySelectorAll('.obs-kpi-grid .kpi-value')].map((e) => e.textContent.trim()),
              hint: document.querySelector('.obs-boundary-hint')?.textContent.trim() || '',
            }))()""")
            tokens, cost, requests, hint = boundary_expected(tel, start, end, now)
            want = [fmt_compact(tokens), fmt_money(cost), f"{requests:,}"]
            check(cid, title,
                  got["values"][0] == want[0] and got["values"][1] == want[1]
                  and got["values"][3] == want[2] and bool(got["hint"]) == bool(want_hint),
                  json.dumps({"got": got, "want": want, "wantHint": bool(want_hint),
                              "range": [start.isoformat(), end.isoformat()]}, ensure_ascii=False)[:700])
    finally:
        ctx.close()
