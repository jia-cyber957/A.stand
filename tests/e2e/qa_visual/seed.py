"""Deterministic telemetry / settings / pricing fixtures + the boundary-day data set."""
import json
import shutil
import subprocess
from datetime import date, datetime, time as dtime, timedelta
from pathlib import Path

from . import config
from .fixtures import api
from .state import check

def _month_start(now, back):
    year = now.year + (now.month - 1 - back) // 12
    month = (now.month - 1 - back) % 12 + 1
    return year, month


CUSTOM_FIXTURE_MODEL = "cli:codex:gpt-5-codex"
# Deterministic prices (the daemon caps one price at 1M per 1M tokens) so the expected cost
# is an exact integer and the UI never rounds it into ambiguity.
PRICE_INPUT_PER_M = 500_000
PRICE_OUTPUT_PER_M = 1_000_000
PRICE_CACHE_PER_M = 0
CACHE_RATIO = 0


def custom_range_window(now=None):
    """The known cross-month custom window: both ends fall inside a day, not on midnight."""
    now = now or datetime.now()
    y2, m2 = _month_start(now, 2)
    y1, m1 = _month_start(now, 1)
    return datetime(y2, m2, 10, 12, 0, 0), datetime(y1, m1, 20, 12, 0, 0)


def expected_aggregate(rows, start, end):
    """Mirror obs-metrics: whole-day buckets inside, exact timestamps on the two boundary days."""
    tokens = 0.0
    cost = 0.0
    requests = 0
    for row in rows:
        ts = datetime.fromisoformat(row["ts"])
        if not (start <= ts <= end):
            continue
        total = row.get("totalInputTokens") or 0
        cached = row.get("cachedInputTokens") or 0
        output = row.get("outputTokens") or 0
        fresh = max(0, total - cached)
        tokens += fresh + output + cached * CACHE_RATIO
        cost += (fresh * PRICE_INPUT_PER_M + output * PRICE_OUTPUT_PER_M
                 + cached * PRICE_CACHE_PER_M) / 1e6
        requests += 1
    return round(tokens), cost, requests


def fmt_compact(value):
    n = float(value)
    if abs(n) >= 1_000_000:
        return f"{n / 1_000_000:.2f}M"
    if abs(n) >= 10_000:
        return f"{n / 1000:.1f}K"
    return f"{int(round(n)):,}"


def fmt_money(value):
    n = float(value)
    if not n:
        return "¥0.00"
    return f"¥{n:.0f}" if n >= 100 else f"¥{n:.2f}"


def seed_fixed_legacy_and_telemetry(data_dir):
    (data_dir / "settings.json").write_text(json.dumps(config.FIXED_LEGACY_SETTINGS, ensure_ascii=False), encoding="utf-8")
    now = datetime.now()
    rows = []

    def add(ts, engine, model_id, total, cached, output):
        rows.append({
            "ts": ts.isoformat(),
            "role": "oracle" if engine == "codex" else "hephaestus", "engine": engine,
            "modelId": model_id, "jobKind": "review", "cacheReported": True,
            "hitRate": round(100 * cached / total, 1) if total else 0,
            "totalInputTokens": total, "cachedInputTokens": cached, "outputTokens": output,
        })

    for back in range(11, -1, -1):
        year, month = _month_start(now, back)
        engine = "codex" if back % 2 else "agy"
        ts = now if back == 0 else datetime(year, month, 1, 10, 0, 0)
        add(ts, engine, CUSTOM_FIXTURE_MODEL if engine == "codex" else "qa-quota-agy",
            1000 + back * 100, 200 + back * 20, 300 + back * 30)

    # Known cross-month fixture: rows on both sides of each wall-clock boundary. A correct
    # implementation keeps the in-window rows only (m2 20:00 and m1 09:00), never the whole days.
    y2, m2 = _month_start(now, 2)
    y1, m1 = _month_start(now, 1)
    add(datetime(y2, m2, 10, 8, 0, 0), "codex", CUSTOM_FIXTURE_MODEL, 500, 100, 200)
    add(datetime(y2, m2, 10, 20, 0, 0), "codex", CUSTOM_FIXTURE_MODEL, 500, 100, 200)
    add(datetime(y1, m1, 20, 9, 0, 0), "codex", CUSTOM_FIXTURE_MODEL, 300, 80, 120)
    add(datetime(y1, m1, 20, 17, 0, 0), "codex", CUSTOM_FIXTURE_MODEL, 300, 80, 120)

    rows.sort(key=lambda row: row["ts"])
    (data_dir / "telemetry.jsonl").write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
    return rows


def seed_pricing(base, token):
    api(base, token, "/api/pricing", "PUT", {
        "defaultCacheMultiplier": CACHE_RATIO,
        "models": [
            {"modelId": CUSTOM_FIXTURE_MODEL, "inputPer1M": PRICE_INPUT_PER_M,
             "outputPer1M": PRICE_OUTPUT_PER_M, "cacheReadPer1M": PRICE_CACHE_PER_M,
             "cacheMultiplier": CACHE_RATIO},
            {"modelId": "qa-quota-agy", "inputPer1M": PRICE_INPUT_PER_M,
             "outputPer1M": PRICE_OUTPUT_PER_M, "cacheReadPer1M": PRICE_CACHE_PER_M,
             "cacheMultiplier": CACHE_RATIO},
        ],
    })


def boundary_ts(now, back, day, hour, minute=0):
    year, month = _month_start(now, back)
    return datetime(year, month, day, hour, minute, 0)


def seed_boundary_telemetry(data_dir, now):
    (data_dir / "settings.json").write_text(json.dumps(config.FIXED_LEGACY_SETTINGS, ensure_ascii=False), encoding="utf-8")
    rows = []
    for back in range(12, 0, -1):
        for day in range(1, 6):
            rows.append({
                "ts": boundary_ts(now, back, day, 10).isoformat(),
                "role": "oracle", "engine": "codex", "modelId": CUSTOM_FIXTURE_MODEL,
                "jobKind": "review", "cacheReported": True, "hitRate": 20.0,
                "totalInputTokens": 1000, "cachedInputTokens": 200, "outputTokens": 300,
            })
    rows.sort(key=lambda row: row["ts"])
    (data_dir / "telemetry.jsonl").write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
    return rows


def boundary_scenarios(now):
    """(check id, title, from, to, hint must be raised?) — recent's oldest turn is 6 months back."""
    return [
        ("Z4.B1", "起始侧：recent 够不到起始边界日 → 起始日整日桶保留 + 边界日提示",
         boundary_ts(now, 8, 3, 12), boundary_ts(now, 2, 3, 12), True),
        ("Z4.B2", "终止侧：recent 够不到终止边界日 → 终止日整日桶保留 + 边界日提示",
         boundary_ts(now, 8, 1, 0), boundary_ts(now, 7, 3, 12), True),
        ("Z4.B3", "同日覆盖不足：recent 够到该日但够不到 from → 整日桶 + 边界日提示",
         boundary_ts(now, 6, 1, 9), boundary_ts(now, 6, 1, 15), True),
        ("Z4.B4", "准确 recent：两侧边界日都能精确切片 → 无提示、只留窗口内的时间戳",
         boundary_ts(now, 4, 3, 12), boundary_ts(now, 2, 3, 12), False),
    ]


def _row_ts(row):
    raw = row.get("ts")
    if not isinstance(raw, str):
        return None
    try:
        return datetime.fromisoformat(raw)
    except ValueError:
        return None


def boundary_expected(tel, start, end, now):
    """Documented semantics of a custom range, computed from the daemon's own payload:
    every day inside the window contributes its whole-day bucket; a boundary day that `recent`
    cannot slice exactly keeps that whole-day bucket (and raises the hint), otherwise the day's
    `recent` turns inside [start, end] replace it. Closed interval, local-day buckets."""
    recent = tel.get("recent") or []
    by_day = tel.get("byDay") or []
    stamps = [ts for ts in (_row_ts(row) for row in recent) if ts is not None]
    earliest = min(stamps) if stamps else None
    start_day, end_day = start.date(), end.date()
    boundary = set()
    if start.time() != dtime(0, 0):
        boundary.add(start_day)
    if end < now - timedelta(minutes=1):
        boundary.add(end_day)
    covered = set()
    for day in boundary:
        need = start if day == start_day else datetime.combine(day, dtime(0, 0))
        if earliest is not None and earliest <= need:
            covered.add(day)

    totals = {"tokens": 0.0, "cost": 0.0, "requests": 0}

    def add(total, cached, output, requests):
        fresh = max(0, total - cached)
        totals["tokens"] += fresh + output + cached * CACHE_RATIO
        totals["cost"] += (fresh * PRICE_INPUT_PER_M + output * PRICE_OUTPUT_PER_M
                           + cached * PRICE_CACHE_PER_M) / 1e6
        totals["requests"] += requests

    for day in by_day:
        day_date = date.fromisoformat(day["date"])
        if day_date < start_day or day_date > end_day or day_date in covered:
            continue
        models = day.get("byModel") or {}
        for value in (list(models.values()) or [day]):
            add(value.get("totalInputTokens") or 0, value.get("cachedInputTokens") or 0,
                value.get("outputTokens") or 0, value.get("turns") or 0)
    for row in recent:
        ts = _row_ts(row)
        if ts is None or not (start <= ts <= end) or ts.date() not in covered:
            continue
        add(row.get("totalInputTokens") or 0, row.get("cachedInputTokens") or 0,
            row.get("outputTokens") or 0, 1)
    return round(totals["tokens"]), totals["cost"], totals["requests"], bool(boundary - covered)


BOUNDARY_NODE_TEST = r"""
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = "__ROOT__";
const mod = await import(pathToFileURL(path.join(ROOT, "src/desktop-ui/pages/observability/obs-metrics.js")).href);
const { telemetryRange, byDayRows, filterByRange, rowTs, startOfDay } = mod;

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthStart = (back) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth() - back, 1); };
const at = (back, day, hour = 0, minute = 0) => {
  const m = monthStart(back);
  return new Date(m.getFullYear(), m.getMonth(), day, hour, minute, 0, 0).getTime();
};

// 12 whole months x days 1..5 = 60 turns; the daemon's `recent` keeps only the newest 30,
// so its oldest turn sits 6 months back and older boundary days are not sliceable.
const rows = [];
const dayMap = new Map();
for (let back = 12; back >= 1; back--) {
  for (let day = 1; day <= 5; day++) {
    const ts = at(back, day, 10);
    rows.push({
      ts: new Date(ts).toISOString(), role: "oracle", engine: "codex", modelId: "cli:codex:gpt-5-codex",
      jobKind: "review", cacheReported: true, hitRate: 20,
      totalInputTokens: 1000, cachedInputTokens: 200, outputTokens: 300,
    });
    const key = ymd(new Date(ts));
    const bucket = dayMap.get(key)
      || { date: key, turns: 0, reportedTurns: 0, cacheReported: true, byModel: {} };
    bucket.turns += 1;
    bucket.reportedTurns += 1;
    const model = (bucket.byModel["cli:codex:gpt-5-codex"] ??= {
      engine: "codex", turns: 0, totalInputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
    });
    model.turns += 1;
    model.totalInputTokens += 1000;
    model.cachedInputTokens += 200;
    model.outputTokens += 300;
    dayMap.set(key, bucket);
  }
}
rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
const tel = {
  byDay: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
  recent: rows.slice(-30).reverse(),
};

const daysOf = (res, ts) => res.rows.filter((r) => startOfDay(rowTs(r)) === startOfDay(ts));
const maxTs = (res) => res.rows.reduce((m, r) => Math.max(m, rowTs(r) ?? 0), 0);
const minTs = (res) => res.rows.reduce((m, r) => Math.min(m, rowTs(r) ?? Infinity), Infinity);

test("起始侧：recent 够不到起始边界日 → 起始日整日桶保留并提示", () => {
  const from = at(8, 3, 12), to = at(2, 3, 12);
  const res = telemetryRange(tel, { from, to }, "custom");
  assert.equal(res.boundaryWholeDay, true);
  const dayRows = daysOf(res, from);
  assert.equal(dayRows.length, 1);
  assert.equal(dayRows[0].requests, 1);
  assert.equal(dayRows[0].totalInputTokens, 1000);
  assert.equal(res.rows.length, 31); // 30 个整日桶 + 终止日 1 行精确切片
  assert.ok(minTs(res) >= startOfDay(from));
});

test("终止侧：recent 够不到终止边界日 → 终止日整日桶保留并提示", () => {
  const from = at(8, 1, 0), to = at(7, 3, 12);
  const res = telemetryRange(tel, { from, to }, "custom");
  assert.equal(res.boundaryWholeDay, true);
  const dayRows = daysOf(res, to);
  assert.equal(dayRows.length, 1);
  assert.equal(dayRows[0].requests, 1);
  assert.equal(res.rows.length, 8); // 8 月 1..5 日 + 7 月 1..3 日
});

test("同日覆盖不足：recent 够到该日但够不到 from → 整日桶并提示", () => {
  const from = at(6, 1, 9), to = at(6, 1, 15);
  const res = telemetryRange(tel, { from, to }, "custom");
  assert.equal(res.boundaryWholeDay, true);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].requests, 1);
  assert.equal(res.rows[0].totalInputTokens, 1000);
});

test("准确 recent：两侧边界日都能精确切片 → 无提示、不混入整日桶", () => {
  const from = at(4, 3, 12), to = at(2, 3, 12);
  const res = telemetryRange(tel, { from, to }, "custom");
  assert.equal(res.boundaryWholeDay, false);
  assert.equal(daysOf(res, from).length, 0); // 该日 10:00 的行早于 from
  assert.equal(daysOf(res, to).length, 1);
  assert.ok(minTs(res) >= from && maxTs(res) <= to);
  assert.equal(res.rows.length, 10); // 9 个整日桶 + 终止日 1 行
});

test("历史日 23:59 终止：覆盖时仍按精确切片，不误报整日提示", () => {
  const from = at(4, 1, 0), to = at(2, 3, 23, 59);
  const res = telemetryRange(tel, { from, to }, "custom");
  assert.equal(res.boundaryWholeDay, false);
  assert.equal(daysOf(res, to).length, 1);
  assert.ok(maxTs(res) <= to);
});

test("本分钟终止：to 落在当前分钟时不按边界日处理", () => {
  const from = at(2, 1, 0), to = Date.now();
  const res = telemetryRange(tel, { from, to }, "custom");
  assert.equal(res.boundaryWholeDay, false);
  assert.equal(res.rows.length, 10); // 2 月 + 1 月整日桶，本月无桶
  assert.ok(maxTs(res) <= to);
});

test("闭区间 + 本地日语义：边界时间戳上的行不丢，起始日桶不再被丢", () => {
  const from = at(2, 3, 10), to = at(2, 4, 10);
  const sliced = filterByRange(tel.recent, { from, to });
  assert.equal(sliced.length, 2);
  assert.ok(sliced.every((r) => rowTs(r) >= from && rowTs(r) <= to));
  assert.equal(startOfDay(Date.parse("2026-06-01T00:00:00")), new Date(2026, 5, 1).getTime());
  assert.equal(byDayRows(tel, { from: at(8, 3, 12), to: at(8, 3, 12) }).length, 1);
  assert.equal(byDayRows(tel, { from: at(8, 3, 12), to: at(8, 5, 12) }).length, 3);
});
"""


def boundary_pure_regression(tmp_dir):
    """Pure-function regression against the shipped source (zero daemon, zero browser)."""
    test_file = Path(tmp_dir) / "obs-boundary-whole-day.test.mjs"
    node_exe = shutil.which("node") or "node"
    out = ""
    ok = False
    try:
        test_file.write_text(BOUNDARY_NODE_TEST.replace("__ROOT__", str(config.ROOT).replace("\\", "/")), encoding="utf-8")
        proc = subprocess.run([node_exe, "--test", "--test-timeout=30000", str(test_file)],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
        out = (proc.stdout or "") + (proc.stderr or "")
        ok = proc.returncode == 0
    except subprocess.TimeoutExpired:
        out = "node --test timed out after 180s"
    finally:
        try:
            test_file.unlink()
        except OSError:
            pass
    check("Z4.BOUNDARY.NODE",
          "obs-metrics 边界整日回退纯函数回归（起始侧/终止侧/同日覆盖不足/准确 recent/23:59/本分钟/闭区间）",
          ok, out[-1500:])
