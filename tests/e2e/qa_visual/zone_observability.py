"""#35 — the observability page, the 50-week heatmap and the live chain (verbatim extract)."""
import json
import re
from datetime import datetime, timedelta

from .config import OUT_DIR, PROTO_FILES
from .fixtures import api
from .geometry import geometry_issues
from .pages import open_page
from .shots import shoot_prototype, snap, snap_el
from .seed import fmt_compact, fmt_money
from .state import check, track

# ------------------------------------------------------------------ observability heat window

HEAT_WEEKS = 50


def expected_heat_month_labels(now=None):
    """The month-axis labels the #35 50-week Monday-aligned heatmap must render.

    Mirrors `weekWindow()` + `heatmapCells()` from `obs-metrics.js`: the window starts on
    the Monday of the 50th week back and ends today, and one label is emitted for every
    calendar month whose 1st day falls inside that window.
    """
    now = now or datetime.now()
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    start = today - timedelta(days=today.weekday() + (HEAT_WEEKS - 1) * 7)
    labels = []
    day = start
    while day <= today:
        if day.day == 1:
            labels.append(f"{day.month}月")
        day += timedelta(days=1)
    return labels


def zone4_observability(page, browser, base, token, fixture):

    track["page"] = "zone4"
    open_page(page, "observability")
    # Pool-A #54: telemetry left the lightweight /api/state snapshot and is
    # lazy-loaded from /api/telemetry?limit=30 (the same call the UI makes).
    by_day = bool((api(base, token, "/api/telemetry?limit=30") or {}).get("byDay"))
    info = page.evaluate("""(() => {
      const content = document.querySelector('.content');
      const hub = content.querySelector('.obs-flow-hub');
      const heat = content.querySelector('.obs-heat');
      const grid = content.querySelector('.obs-heat-grid');
      const monthEls = [...content.querySelectorAll('.obs-heat-month')];
      const months = monthEls.map((e) => e.textContent.trim());
      const monthRects = monthEls.map((e) => e.getBoundingClientRect());
      const weekEls = [...content.querySelectorAll('.obs-heat-weekdays span')];
      const weekRects = weekEls.map((e) => e.getBoundingClientRect());
      const cells = [...content.querySelectorAll('.obs-heat-grid .obs-heat-cell')];
      const firstColumn = cells.slice(0, 7).map((e) => e.getBoundingClientRect());
      const days = cells.filter((e) => !e.classList.contains('blank'))
        .map((e) => e.getAttribute('title') || '').filter(Boolean);
      const monthKeys = new Set(days.map((t) => { const d = new Date(t.split(' · ')[0]); return `${d.getFullYear()}-${d.getMonth()}`; }));
      const primary = content.querySelector('.obs-kpi-grid .obs-kpi-primary');
      return {
        kpis: content.querySelectorAll('.obs-kpi-grid .kpi-card').length,
        chainCols: content.querySelectorAll('.obs-chain-col, .obs-flow-box').length,
        flowBoxes: content.querySelectorAll('.obs-flow-box').length,
        flowUp: content.querySelectorAll('.obs-flow-up').length,
        flowHub: content.querySelectorAll('.obs-flow-hub').length,
        flowDown: content.querySelectorAll('.obs-flow-down').length,
        hub: hub ? hub.innerText : '',
        pageText: document.body.innerText || '',
        chainCount: content.querySelector('.obs-chain-count')?.textContent.trim() || '',
        primaryLabel: primary?.querySelector('.kpi-label')?.textContent.trim() || '',
        primaryValue: primary?.querySelector('.kpi-value')?.textContent.trim() || '',
        primarySplit: primary?.querySelector('.kpi-sub')?.textContent.replace(/\\s+/g, ' ').trim() || '',
        engineRows: content.querySelectorAll('.obs-engine-list .obs-engine-row').length,
        engineMetrics: [...content.querySelectorAll('.obs-engine-row')].map((r) => r.querySelectorAll('.obs-engine-metrics > span').length),
        heatCells: cells.length,
        heatCols: grid ? getComputedStyle(grid).gridTemplateColumns.split(/\\s+/).filter(Boolean).length : 0,
        months, weekdayLabels: weekEls.length,
        monthTops: monthRects.map((r) => r.top),
        monthBottoms: monthRects.map((r) => r.bottom),
        monthBoxes: monthRects.map((r) => ({ left: r.left, right: r.right })),
        monthClipped: monthEls.filter((e) => {
          const cs = getComputedStyle(e);
          return /hidden|clip/.test(cs.overflowX) || cs.textOverflow === 'ellipsis';
        }).length,
        weekCenters: weekRects.map((r) => (r.top + r.bottom) / 2),
        rowCenters: [0, 2, 4, 6].map((i) => firstColumn[i] ? (firstColumn[i].top + firstColumn[i].bottom) / 2 : null),
        dayKeys: cells.map((e) => e.getAttribute('data-day')).filter(Boolean),
        litDays: cells.filter((e) => e.getAttribute('data-day') && e.getAttribute('data-level') !== '0')
          .map((e) => e.getAttribute('data-day')),
        monthKeys: [...monthKeys], days: days.length,
        heatInSplit: !!heat?.closest('.obs-split'),
        heatDirect: heat?.parentElement === content.querySelector('.content-inner'),
        heatWidth: heat ? Math.round(heat.getBoundingClientRect().width) : 0,
        contentWidth: Math.round(content.querySelector('.content-inner')?.getBoundingClientRect().width || 0),
        heatGrid: grid ? { scrollW: grid.scrollWidth, clientW: grid.clientWidth, right: Math.round(grid.getBoundingClientRect().right), vw: window.innerWidth } : null,
        quotaWidgets: content.querySelectorAll('.qw').length,
        lineChart: content.querySelectorAll('canvas, svg polyline, .obs-line-chart, .chart-line').length,
        nan: /NaN|undefined|Infinity/.test(content.innerText),
      };
    })()""")
    hub_loopback = re.search(r"127\.0\.0\.1:\d+", info["hub"]) is not None
    lan_ip = re.search(r"\b(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.", info["pageText"])
    check("Z4.1", "观测页 4 KPI + 三盒实时链路齐全、中枢显示回环地址且不含局域网 IP、统计页无额度环/折线图",
          info["kpis"] == 4 and info["chainCols"] == 3 and info["flowBoxes"] == 3
          and info["flowUp"] == 1 and info["flowHub"] == 1 and info["flowDown"] == 1
          and "A.stand" in info["hub"] and hub_loopback and lan_ip is None
          and info["quotaWidgets"] == 0 and info["lineChart"] == 0,
          json.dumps({k: info[k] for k in ("kpis", "chainCols", "flowBoxes", "flowUp", "flowHub",
                                          "flowDown", "hub", "quotaWidgets", "lineChart")}
                     | {"hubLoopback": hub_loopback, "lanIp": lan_ip.group(0) if lan_ip else ""},
                     ensure_ascii=False))
    check("Z4.2", "用量热力图独占整行（不再挤在链路右侧窄列）",
          info["heatDirect"] and not info["heatInSplit"] and info["heatWidth"] >= info["contentWidth"] - 24,
          json.dumps({"direct": info["heatDirect"], "split": info["heatInSplit"], "heatW": info["heatWidth"], "contentW": info["contentWidth"]}))
    want_months = expected_heat_month_labels()
    check("Z4.3", "热力图渲染 50 周列 + 月份轴标签（与 50 周窗口实算一致）+ 周标签且 1280×800 绝不横向溢出",
          len(info["months"]) == len(want_months) and info["months"] == want_months
          and all(re.search(r"\d+月", m) for m in info["months"])
          and info["weekdayLabels"] == 4 and info["heatCols"] == HEAT_WEEKS and info["heatGrid"]
          and info["heatGrid"]["scrollW"] <= info["heatGrid"]["clientW"] + 2
          and info["heatGrid"]["right"] <= info["heatGrid"]["vw"] + 2,
          json.dumps({"months": info["months"], "wantMonths": want_months, "weekdays": info["weekdayLabels"],
                      "cols": info["heatCols"], "grid": info["heatGrid"]}, ensure_ascii=False))
    month_tops = info["monthTops"]
    same_baseline = (len(month_tops) == 12 and max(month_tops) - min(month_tops) <= 1
                     and len({round(t) for t in month_tops}) == 1)
    month_boxes = sorted(info["monthBoxes"], key=lambda box: box["left"])
    no_overlap = all(month_boxes[i + 1]["left"] >= month_boxes[i]["right"] - 0.5
                     for i in range(len(month_boxes) - 1))
    check("Z4.3a", "12 个月份轴标签落在同一行同一基线（y 坐标一致、不裁切、不重叠）",
          same_baseline and info["monthClipped"] == 0 and no_overlap,
          json.dumps({"tops": month_tops, "bottoms": info["monthBottoms"], "clipped": info["monthClipped"],
                      "boxes": info["monthBoxes"]}, ensure_ascii=False)[:600])
    weekday_offsets = [None if row is None else round(abs(week - row), 2)
                       for week, row in zip(info["weekCenters"], info["rowCenters"])]
    check("Z4.3b", "星期标签（一/三/五/日）与热力图 1/3/5/7 行逐行对齐",
          len(info["weekCenters"]) == 4 and all(o is not None and o <= 1.5 for o in weekday_offsets),
          json.dumps({"weekCenters": info["weekCenters"], "rowCenters": info["rowCenters"],
                      "offsets": weekday_offsets}, ensure_ascii=False))
    fixture_days = [fixture["start"].strftime("%Y-%m-%d"), fixture["end"].strftime("%Y-%m-%d")]
    check("Z4.4", "热力图跨月覆盖 ≥2 个月且单列引擎消耗行 4 项指标齐全",
          len(info["monthKeys"]) >= 2 and info["engineRows"] > 0 and info["engineMetrics"]
          and all(n == 4 for n in info["engineMetrics"]),
          json.dumps({"monthKeys": info["monthKeys"], "engineRows": info["engineRows"], "metrics": info["engineMetrics"]}))
    check("Z4.4a", "热力图日期键为夹具的本机本地日期且对应格子有亮度",
          all(day in info["dayKeys"] and day in info["litDays"] for day in fixture_days),
          json.dumps({"fixtureDays": fixture_days, "dayKeys": info["dayKeys"][-8:],
                      "litDays": info["litDays"][-8:]}, ensure_ascii=False))
    check("Z4.5", "观测页无 NaN / undefined / Infinity", not info["nan"], "")
    # #35 — the first KPI card splits the consumption into 入 / 出 / 缓 under the main number.
    split_parts = [part.strip() for part in (info["primarySplit"] or "").split("·")]
    check("Z4.9", "观测首卡按『入 / 出 / 缓』三段拆解（主数下方的真实入/出/缓拆分，三段均有值）",
          len(split_parts) == 3
          and split_parts[0].startswith("入") and split_parts[1].startswith("出")
          and split_parts[2].startswith("缓")
          and all(len(part) > 1 for part in split_parts)
          and info["primaryLabel"] in ("总消耗", "有效总消耗") and bool(info["primaryValue"]),
          json.dumps({"label": info["primaryLabel"], "value": info["primaryValue"],
                      "split": info["primarySplit"], "parts": split_parts}, ensure_ascii=False))
    check("Z4.BYDAY", "range 聚合真实读取懒拉 /api/telemetry 的 byDay 按天索引", by_day,
          "byDay present" if by_day else "/api/telemetry byDay missing (hard failure)")
    geom_obs, raw, precise = geometry_issues(page)
    check("Z4.6", "观测页几何 0 问题（热力图横向溢出 + 逐行文本重叠）", not geom_obs,
          json.dumps({"confirmed": geom_obs[:4], "raw": raw[:4], "precise": precise[:4]}, ensure_ascii=False)[:800])
    full = snap(page, "z4-observability-full.png")
    snap_el(page, ".obs-heat", "z4-heatmap.png")
    snap_el(page, ".obs-chain", "z4-chain.png")

    for range_key in ["7d", "30d", "all", "today"]:
        page.click(f'[data-action="obs-range"][data-range="{range_key}"]')
        page.wait_for_timeout(250)
    page.click('[data-action="obs-range"][data-range="custom"]')
    page.wait_for_selector(".obs-calendar", timeout=5000)
    page.click('[data-action="obs-custom-preset"][data-preset="90d"]')
    page.wait_for_timeout(350)
    cross = page.evaluate("""(() => ({
      months: document.querySelectorAll('.obs-heat-month').length,
      cells: document.querySelectorAll('.obs-heat-grid .obs-heat-cell').length,
      nan: /NaN|undefined|Infinity/.test(document.querySelector('.content').innerText),
    }))()""")
    check("Z4.7", "自定义 90 天跨月聚合后月份轴/格子仍完整且无 NaN",
          cross["months"] == 12 and cross["cells"] > 0 and not cross["nan"], json.dumps(cross))

    # Known cross-month fixture, both boundary days at wall-clock times inside the day.
    start, end = fixture["start"], fixture["end"]
    page.fill('[data-obs-field="from"]', start.strftime("%Y-%m-%dT%H:%M"))
    page.dispatch_event('[data-obs-field="from"]', "change")
    page.wait_for_timeout(300)
    page.fill('[data-obs-field="to"]', end.strftime("%Y-%m-%dT%H:%M"))
    page.dispatch_event('[data-obs-field="to"]', "change")
    page.wait_for_timeout(500)
    agg = page.evaluate("""(() => ({
      values: [...document.querySelectorAll('.obs-kpi-grid .kpi-value')].map((e) => e.textContent.trim()),
      hint: document.querySelector('.obs-boundary-hint')?.textContent.trim() || '',
    }))()""")
    want_tokens = fmt_compact(fixture["tokens"])
    want_cost = fmt_money(fixture["cost"])
    check("Z4.8", "自定义跨月时分边界日按精确时间切片（日期/Token/费用/请求数聚合值符合夹具）",
          agg["values"][0] == want_tokens and agg["values"][1] == want_cost
          and agg["values"][3] == str(fixture["requests"]) and not agg["hint"],
          json.dumps({"got": agg, "want": [want_tokens, want_cost, str(fixture["requests"])]}, ensure_ascii=False)[:700])
    page.click('[data-action="obs-range"][data-range="7d"]')
    proto, ready = shoot_prototype(browser, PROTO_FILES["observability"], "z4-observability-proto.png", 1280, 800)
    return {"obs_full": full, "obs_proto": proto, "cdn": ready}
