#!/usr/bin/env python3
"""Final-blockers #4 sample evidence capture (archived): real isolated daemon +
local fixtures only (persisted cooldowns fixture, extra CLI account via API,
a genuinely failed headless-engine job via MCP, two locally installed plugins
via the real import UI). No DOM fabrication, no page.route() against our own
backend. Captures five states in light AND dark at the same 1280x800 viewport:

  1. plugins page: >=2 installed plugin cards in the same row / two columns
  2. roles page: a queue slot with a real persisted cooldown, diag expanded
  3. providers page: cooled primary account widget + backup account present
  4. observability: a failed recent-run row clicked open, redacted diag shown
  5. activity records: failed job selected, "view raw error" expanded, non-empty

Plus gateway visibility evidence (hub address on observability, settings
gateway section, sidebar/tray zero-leak). Writes JSON + PNGs into QA_OUT_DIR
and contact sheets pairing Before (old evidence dir) / Target (prototype
shots) / After (this run). 420s watchdog; daemon + tmp always torn down.
"""
import json, os, re, shutil, subprocess, sys, tempfile, threading, time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
EV_DIST_BASELINE = Path.home() / ".astand" / "exams" / "pool-a-37-46" / "run-20261212-ce5abb4"
EVID = Path(os.environ.get("QA_EVIDENCE_DIR", str(EV_DIST_BASELINE.parent / "run-20261212-4e30c1d-samples6-44")))
OUT = EVID / "shots-final-samples"
OUT.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("QA_OUT_DIR", str(OUT))
os.environ.setdefault("QA_ALLOW_PAID", "0")
_gemini_geom = Path.home() / ".gemini" / "config" / "skills" / "dev-daily" / "scripts" / "geom_probe.js"
if _gemini_geom.is_file():
    os.environ.setdefault("QA_GEOM_PROBE_JS", str(_gemini_geom))
sys.dont_write_bytecode = True
sys.path.insert(0, str(REPO / "tests" / "e2e"))

from qa_visual import config  # noqa: E402
from qa_visual.fixtures import api, mcp_ask, start_daemon, write_isolated_fixtures  # noqa: E402
from qa_visual.pages import goto_console, new_page, open_page  # noqa: E402
from qa_visual.quota_seed import seed_quotas, wait_quota_modes  # noqa: E402
from qa_visual.seed import seed_fixed_legacy_and_telemetry  # noqa: E402
from qa_visual.state import daemons  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

watchdog = threading.Timer(420, lambda: (print("QA_TIMEOUT", file=sys.stderr), os._exit(124)))
watchdog.daemon = True
watchdog.start()

RESULT = {"gitSha": config.GIT_SHA, "viewport": [1280, 800], "categories": {}, "gateway": {}, "absent": []}
FAIL_MODEL = "qa-quota-codex"  # seeded codex fixture model in the oracle queue


def clip_shot(page, rect, name, pad=10):
    path = OUT / name
    page.screenshot(path=str(path), clip={
        "x": max(0, rect["x"] - pad), "y": max(0, rect["y"] - pad),
        "width": min(1280, rect["w"] + 2 * pad), "height": min(800, rect["h"] + 2 * pad)})
    return name


def rect_of(el):
    return {"x": el["x"], "y": el["y"], "w": el["w"], "h": el["h"]}


def make_plugin_fixture(root, pid, name):
    d = root / pid
    d.mkdir(parents=True, exist_ok=True)
    (d / "plugin.json").write_text(json.dumps({
        "id": pid, "name": name, "author": "QA", "version": "1.0.0", "entry": "index.mjs",
        "license": "MIT", "allowedDomains": [],
        "credentials": [{"id": "token", "label": "QA Token"}]}), encoding="utf-8")
    (d / "index.mjs").write_text(
        'export async function quota(host) { const t = await host.credentials.get("token"); '
        'if (!t || typeof process !== "undefined") throw new Error("isolation failed"); '
        'return { plan: "QA Plan", windows: [{ label: "5h Window", used: 1, limit: 5 }] }; }\n',
        encoding="utf-8")
    return d


def install_plugin(page, fixture_dir, pid):
    page.click('[data-action="plugin-import"]')
    page.wait_for_selector("#plugin-path", timeout=15000)
    page.fill("#plugin-path", str(fixture_dir))
    page.click('[data-action="plugin-preview"]')
    page.wait_for_selector("#plugin-consent", timeout=20000)
    page.check("#plugin-consent")
    page.click('[data-action="plugin-install"]')
    page.wait_for_selector(f'[data-action="plugin-toggle"][data-plugin="{pid}"]', timeout=25000)


def create_failed_job(paths, base, token):
    """Real dispatch: a zero-cost headless engine that exits 1 with a synthetic
    stderr line. Returns the failed job summary from /api/state (or None)."""
    node_exe = shutil.which("node") or "node"
    engine_id = "qa-final-fail"
    script = ("process.stderr.write('QA synthetic engine failure: upstream exploded (desensitised fixture)\\n');"
              "process.exit(1)")
    api(base, token, "/api/cli-engines", "POST", {
        "id": engine_id, "name": "QA Final Fail", "protocol": "headless",
        "command": node_exe, "args": ["-e", script]})
    model_id = f"cli:{engine_id}:default"
    for _ in range(20):
        api(base, token, "/api/settings", "POST", {
            "enabled": True, "roles": {"oracle": {"queue": [model_id], "modelId": model_id}}})
        q = (api(base, token, "/api/settings").get("settings", {}).get("roles", {}).get("oracle", {}).get("queue") or [""])
        if q[0] == model_id:
            break
        time.sleep(0.4)
    client = api(base, token, "/api/clients", "POST", {"label": "QA Final Upstream", "iconKey": "codex"})
    paths["proj"].mkdir(parents=True, exist_ok=True)
    res = mcp_ask(base, client["token"], {"role": "oracle", "cwd": str(paths["proj"]),
                                          "prompt": "QA final sample failing task",
                                          "title": "QA 失败样本任务", "slot": "qa-final", "waitSec": 25})
    text = "\n".join(c.get("text", "") for c in res.get("content", []))
    m = re.search(r"job_[0-9a-f]{8}", text)
    job_id = m.group(0) if m else ""
    for _ in range(60):
        state = api(base, token, "/api/state")
        for job in (state.get("recentJobs") or []) + (state.get("activeJobs") or []):
            if job.get("status") == "failed" and (not job_id or job.get("jobId") == job_id):
                return {"jobId": job.get("jobId"), "status": job.get("status"),
                        "diagnostic": (job.get("diagnostic") or "")[:300]}
        time.sleep(0.5)
    return {"jobId": job_id, "status": "not-failed-in-time", "askText": text[:300]}


def waffle(page, suffix):
    """Re-run the five interaction captures on the already-themed page."""
    out = {}
    # 1 plugins: two cards same row
    open_page(page, "plugins")
    page.wait_for_selector(".plugin-card-a", timeout=20000)
    page.wait_for_timeout(600)
    cards = page.evaluate("""(() => [...document.querySelectorAll('.plugin-card-a')].slice(0, 4).map((c) => {
      const r = c.getBoundingClientRect();
      return { name: (c.querySelector('.plugin-card-name')?.textContent || c.innerText.split('\\n')[0] || '').trim(),
        x: r.x, y: r.y, w: r.width, h: r.height };
    }))()""")
    same_row = len(cards) >= 2 and abs(cards[0]["y"] - cards[1]["y"]) <= 3 and cards[1]["x"] > cards[0]["x"]
    page.screenshot(path=str(OUT / f"plugins-page{suffix}.png"))
    if len(cards) >= 2:
        union = {"x": min(cards[0]["x"], cards[1]["x"]), "y": min(cards[0]["y"], cards[1]["y"]),
                 "w": max(cards[0]["x"] + cards[0]["w"], cards[1]["x"] + cards[1]["w"]) - min(cards[0]["x"], cards[1]["x"]),
                 "h": max(cards[0]["h"], cards[1]["h"])}
        clip_shot(page, union, f"plugins-two-cards{suffix}.png")
    out["plugins"] = {"cards": cards, "sameRowTwoColumns": bool(same_row), "count": len(cards)}

    # 2 roles cooldown
    open_page(page, "roles")
    page.wait_for_selector(".role-cd-blocked", timeout=20000)
    page.wait_for_timeout(400)
    page.click(f'[data-action="toggle-cooldown-diag"][data-model="{FAIL_MODEL}"]')
    page.wait_for_timeout(500)
    cd = page.evaluate("""(model) => {
      const wrap = document.querySelector(`[data-queue-row="${model}"]`);
      const sub = wrap?.querySelector('.role-cd-sub');
      const diag = wrap?.querySelector('.role-cd-diag pre');
      const r = wrap?.getBoundingClientRect();
      return { blocked: !!wrap?.classList.contains('role-cd-blocked'),
        subText: (sub?.innerText || '').replace(/\\s+/g, ' ').trim(),
        diagText: (diag?.textContent || '').trim(),
        rect: r ? {x: r.x, y: r.y, w: r.width, h: r.height} : null };
    }""", FAIL_MODEL)
    page.screenshot(path=str(OUT / f"roles-page{suffix}.png"))
    if cd["rect"]:
        clip_shot(page, cd["rect"], f"roles-cooldown{suffix}.png")
    out["rolesCooldown"] = {**cd, "pass": bool(cd["blocked"] and cd["subText"] and cd["diagText"])}

    # 3 providers exception primary + backup
    open_page(page, "providers")
    page.wait_for_selector(".pv-card", timeout=20000)
    page.wait_for_timeout(500)
    prov = page.evaluate("""(() => {
      const card = [...document.querySelectorAll('.pv-card')]
        .find((c) => c.querySelector('[data-pv-engine="codex"]'));
      if (!card) return { found: false };
      const widgets = [...card.querySelectorAll('.pv-account')].map((w) => ({
        profile: w.dataset.pvProfile || '',
        title: w.getAttribute('title') || '',
        tone: (w.className.match(/acc-tone-(warn|hard|live)\\b/) || [])[1] || '',
        dot: !!w.querySelector('.acc-dot'),
        qw: !!w.querySelector('.qw'),
      }));
      const r = card.getBoundingClientRect();
      return { found: true, widgets, rect: {x: r.x, y: r.y, w: r.width, h: r.height},
        name: card.querySelector('.pv-card-name')?.textContent.trim() || '' };
    })()""")
    page.screenshot(path=str(OUT / f"providers-page{suffix}.png"))
    if prov.get("rect"):
        clip_shot(page, prov["rect"], f"providers-codex-card{suffix}.png")
    out["providers"] = {**prov, "pass": bool(prov.get("found") and len(prov.get("widgets") or []) >= 2
                                             and prov["widgets"][0]["tone"] and prov["widgets"][0]["dot"])}

    # 4 observability recent-run diag expand (+ hub gateway)
    open_page(page, "observability")
    page.wait_for_selector(".obs-runs-card", timeout=20000)
    page.wait_for_timeout(400)
    page.evaluate("() => document.querySelector('.obs-runs-card')?.scrollIntoView({block: 'center'})")
    page.wait_for_timeout(400)
    rows_before = page.evaluate("() => document.querySelectorAll('[data-action=\"obs-toggle-run\"]').length")
    if rows_before:
        page.click('[data-action="obs-toggle-run"]')
        page.wait_for_timeout(500)
    obs = page.evaluate("""(() => {
      const diag = document.querySelector('.obs-run-diag pre');
      const card = document.querySelector('.obs-runs-card');
      const r = card?.getBoundingClientRect();
      const hubAddr = document.querySelector('.obs-hub-addr')?.innerText.trim() || '';
      const expanded = document.querySelector('[data-action="obs-toggle-run"][aria-expanded="true"]');
      return { clickableRows: document.querySelectorAll('[data-action="obs-toggle-run"]').length,
        expanded: !!expanded, diagText: (diag?.textContent || '').trim(),
        hubAddr, badge: document.querySelector('.obs-run-item .tag')?.innerText.trim() || '',
        rect: r ? {x: r.x, y: r.y, w: r.width, h: r.height} : null };
    })()""")
    page.screenshot(path=str(OUT / f"observability-page{suffix}.png"))
    if obs["rect"]:
        clip_shot(page, obs["rect"], f"observability-runs-diag{suffix}.png")
    out["observability"] = {**obs, "pass": bool(obs["expanded"] and obs["diagText"])}
    RESULT.setdefault("gateway", {})[f"obsHub{suffix or '-light'}"] = obs["hubAddr"]

    # 5 activity failed job diagnostic
    open_page(page, "activity")
    page.wait_for_selector(".act-item", timeout=20000)
    page.wait_for_timeout(500)
    page.click(".act-item")
    page.wait_for_timeout(700)
    act = page.evaluate("""(() => {
      const btn = document.querySelector('[data-action="act-toggle-diagnostic"]');
      return { hasDiagButton: !!btn, buttonText: btn?.innerText.trim() || '' };
    })()""")
    if act["hasDiagButton"]:
        page.click('[data-action="act-toggle-diagnostic"]')
        page.wait_for_timeout(500)
    act2 = page.evaluate("""(() => {
      const body = document.querySelector('.act-diagnostic-body');
      const pane = document.querySelector('.act-diagnostic')?.closest('div');
      const r = document.querySelector('.act-diagnostic')?.getBoundingClientRect();
      return { diagText: (body?.textContent || '').trim(), expanded: body ? true : false,
        rect: r ? {x: r.x, y: r.y, w: r.width, h: r.height} : null };
    })()""")
    page.screenshot(path=str(OUT / f"activity-page{suffix}.png"))
    if act2["rect"] and act2["rect"]["h"] > 0:
        clip_shot(page, act2["rect"], f"activity-diagnostic{suffix}.png")
    out["activityDiag"] = {**act, **act2, "pass": bool(act["hasDiagButton"] and act2["diagText"])}
    return out


def capture_activity_target(browser):
    """Capture the real activity prototype (docs/design/prototype/activity-v3.html)
    at the same 1280x800 width via the local prototype entry (Tailwind CDN is the
    only routed request, exactly like the 5zones prototype shots)."""
    from qa_visual.shots import shoot_prototype
    path, ready = shoot_prototype(browser, "activity-v3.html", "activity-target.png", 1280, 800)
    # shoot_prototype registers under config.OUT_DIR/<run-id>/; normalize a copy to OUT root.
    dest = OUT / "activity-target.png"
    if Path(path) != dest:
        shutil.copyfile(path, dest)
    RESULT["activityTarget"] = {"path": str(dest), "prototypeShot": str(path), "cdnReady": ready,
                                "note": "prototype has the activity layout but no failed-job diagnostic state"}
    return dest


def make_sheets(browser):
    """Before|Target|After three-column sheets per category per theme (1280 viewport)."""
    import base64
    before_dir = Path.home() / ".astand" / "exams" / "pool-a-37-46" / "before"
    target_dir = EV_DIST_BASELINE / "shots-target"
    roles_target = EV_DIST_BASELINE / "shots-5zones" / "run-20261212-094746-116632" / "z2-roles-proto.png"
    cats = [
        ("plugins", "before-plugins-{t}.png", target_dir / "target-plugins.png", "plugins-page{s}.png"),
        ("providers", "before-providers-{t}.png", target_dir / "target-providers.png", "providers-page{s}.png"),
        ("observability", "before-observability-{t}.png", target_dir / "target-observability.png", "observability-page{s}.png"),
        ("roles", "before-roles-{t}.png", roles_target, "roles-page{s}.png"),
        ("activity", "before-activity-{t}.png", OUT / "activity-target.png", "activity-page{s}.png"),
    ]

    def uri(p):
        p = Path(p) if p else None
        return "data:image/png;base64," + base64.b64encode(p.read_bytes()).decode() if p and p.exists() else ""

    def esc(s):
        return str(s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")

    sheets = []
    for theme, suffix in (("light", ""), ("dark", "-dark")):
        for name, before_fmt, target, after_fmt in cats:
            before = before_dir / before_fmt.format(t=theme)
            after = OUT / after_fmt.format(s=suffix)
            tgt_ok = bool(target and Path(target).exists())
            cols = [
                ("Before（现网旧图，同视口）", uri(before) if before.exists() else ""),
                ("Target（原型基准）" if tgt_ok else "Target absent（旧证据无此页原型图）", uri(target) if tgt_ok else ""),
                ("After（本轮实测）", uri(after) if after.exists() else ""),
            ]
            figures = "".join(
                f'<figure><figcaption>{esc(cap)}</figcaption>' +
                (f'<img src="{src}"/>' if src else '<div class="miss">absent</div>') + "</figure>"
                for cap, src in cols)
            html = f'''<!doctype html><html><head><meta charset="utf-8"><style>
              body{{margin:0;padding:20px;background:#111318;color:#e5e7eb;font-family:system-ui,sans-serif}}
              h1{{font-size:17px;margin:0 0 14px}} .cols{{display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px}}
              figure{{margin:0}} figcaption{{font-size:12px;color:#9ca3af;margin-bottom:6px}}
              img{{width:100%;height:auto;border:1px solid #2f3440;border-radius:6px;display:block}}
              .miss{{padding:40px;text-align:center;border:1px dashed #ef4444;color:#fca5a5;border-radius:6px}}
              </style></head><body><h1>{esc(name)} · {theme} · 1280x800 Before|Target|After</h1>
              <div class="cols">{figures}</div></body></html>'''
            ctx = browser.new_context(viewport={"width": 1920, "height": 1000}, device_scale_factor=1)
            page = ctx.new_page()
            try:
                page.set_content(html, wait_until="load")
                out_name = f"sheet-{name}-{theme}.png"
                page.screenshot(path=str(OUT / out_name), full_page=True)
                sheets.append({"category": name, "theme": theme, "sheet": out_name,
                               "before": str(before), "beforeExists": before.exists(),
                               "target": str(target) if target else None, "targetExists": tgt_ok,
                               "targetNote": ("activity-v3 prototype has the activity layout but does NOT include "
                                              "the failed-job diagnostic state; the expanded diagnostic is After-only evidence"
                                              if name == "activity" else ""),
                               "after": str(after), "afterExists": after.exists()})
            finally:
                ctx.close()
    RESULT["sheets"] = sheets
    RESULT["absent"] = [s for s in sheets if not s["targetExists"] or not s["beforeExists"]]


def main():
    if "--sheets-only" in sys.argv:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=config.HEADLESS, channel=config.BROWSER_CHANNEL)
            try:
                capture_activity_target(browser)
                make_sheets(browser)
            finally:
                browser.close()
        (EVID / "sheets-manifest.json").write_text(
            json.dumps({"sheets": RESULT["sheets"], "absent": RESULT["absent"]}, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps({"sheets": len(RESULT["sheets"]), "absent": RESULT["absent"]}, ensure_ascii=False)[:800])
        return 0
    tmp_root = Path(tempfile.mkdtemp(prefix="astand-final-samples-"))
    paths = {"dataDir": tmp_root / "data", "fakeHome": tmp_root / "fakeHome", "fakeBin": tmp_root / "fakeBin",
             "legacyDir": tmp_root / "legacy", "boundaryDir": tmp_root / "boundary",
             "proj": tmp_root / "qa-proj", "pidFile": tmp_root / "qa-sleep.pids"}
    for k in ("dataDir", "legacyDir", "boundaryDir", "proj"):
        paths[k].mkdir(parents=True, exist_ok=True)
    try:
        write_isolated_fixtures(paths)
        seed_fixed_legacy_and_telemetry(paths["dataDir"])
        # Persisted cooldown fixture (real cooldowns.json shape read by the daemon):
        now_ms = int(time.time() * 1000)
        until = now_ms + 30 * 60 * 1000
        cd_entry = {"modelId": FAIL_MODEL, "accountScope": "codex::default",
                    "untilMs": until, "untilIso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(until / 1000)),
                    "tailSeq": 1, "reason": "rate_limit_reached", "manualOnly": False, "failStreak": 3,
                    "diagnostic": "QA fixture diagnostic: upstream rate limit reached (desensitised synthetic)",
                    "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_ms / 1000))}
        (paths["dataDir"] / "cooldowns.json").write_text(json.dumps(
            {"tailSeq": 1, "items": {f"{FAIL_MODEL}::codex::default": cd_entry}}), encoding="utf-8")
        RESULT["cooldownFixture"] = cd_entry
        proc, base, token = start_daemon(paths, paths["dataDir"])
        RESULT["base"] = base
        seed_quotas(base, token)
        RESULT["quotaModes"] = wait_quota_modes(base, token,
                                                {"agy": "dual_ring", "grok": "single_ring", "amp": "value_only", "codex": "none"})
        extra = api(base, token, "/api/cli-engines/codex/accounts", "POST", {"label": "QA 备用号"})
        RESULT["extraCodexAccount"] = (extra.get("profile") or {}).get("id") or ""
        RESULT["failedJob"] = create_failed_job(paths, base, token)
        seed_quotas(base, token)  # restore role queues (failed-job run narrowed oracle)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=config.HEADLESS, channel=config.BROWSER_CHANNEL)
            try:
                ctx, page = new_page(browser, 1280, 800)
                try:
                    goto_console(page, base, token)
                    # install two plugins through the real import UI
                    for pid, nm in [("qa-final-plugin-a", "QA Final Plugin A"), ("qa-final-plugin-b", "QA Final Plugin B")]:
                        fx = make_plugin_fixture(tmp_root / "plugins", pid, nm)
                        open_page(page, "plugins")
                        install_plugin(page, fx, pid)
                    page.reload(wait_until="domcontentloaded")
                    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
                    RESULT["themeLight"] = page.evaluate("() => document.documentElement.dataset.theme || 'light(default)'")
                    RESULT["categories"]["light"] = waffle(page, "")
                    RESULT["gateway"]["sidebarFootLight"] = page.evaluate(
                        "() => (document.querySelector('.sidebar-foot')?.innerText || '')")
                    # dark pass: persist the theme exactly like the appearance setting does
                    # (localStorage astand_theme), reload, and HARD-assert the token —
                    # a silent light-theme duplicate must never pass as "dark".
                    page.evaluate("() => { try { localStorage.setItem('astand_theme', 'dark'); } catch(e){} }")
                    page.reload(wait_until="domcontentloaded")
                    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
                    RESULT["themeDark"] = page.evaluate("() => document.documentElement.dataset.theme || ''")
                    assert RESULT["themeDark"] == "dark", f"dark theme did not apply (token={RESULT['themeDark']!r})"
                    RESULT["categories"]["dark"] = waffle(page, "-dark")
                    # settings gateway section (unchanged surface)
                    open_page(page, "settings")
                    page.wait_for_selector('[data-pricing-default]', timeout=20000)
                    RESULT["gateway"]["settingsInfoVal"] = page.evaluate(
                        "() => document.querySelector('[data-action=\"copy-gateway\"]')?.previousElementSibling?.textContent.trim() || ''")
                    page.screenshot(path=str(OUT / "settings-gateway-dark.png"))
                    # tray zero-leak at its real 360x520 viewport
                    tctx, tray = new_page(browser, 360, 520)
                    try:
                        tray.goto(f"{base}/?uiToken={token}&view=tray-popover", wait_until="domcontentloaded", timeout=20000)
                        tray.wait_for_selector(".tray-popover", timeout=20000)
                        tray.wait_for_timeout(600)
                        RESULT["gateway"]["trayTextDark"] = tray.evaluate(
                            "() => document.querySelector('.tray-popover')?.innerText || ''")
                        tray.screenshot(path=str(OUT / "tray-dark.png"))
                    finally:
                        tctx.close()
                    capture_activity_target(browser)
                    make_sheets(browser)
                    (EVID / "sheets-manifest.json").write_text(
                        json.dumps({"sheets": RESULT["sheets"], "absent": RESULT["absent"]},
                                   ensure_ascii=False, indent=1), encoding="utf-8")
                finally:
                    ctx.close()
            finally:
                browser.close()
    finally:
        for p in daemons:
            if p.poll() is None:
                subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=15000)
        shutil.rmtree(tmp_root, ignore_errors=True)
        watchdog.cancel()
    (EVID / "final-samples.json").write_text(json.dumps(RESULT, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"json": str(EVID / "final-samples.json"),
                      "light": {k: v.get("pass", v.get("sameRowTwoColumns")) for k, v in RESULT.get("categories", {}).get("light", {}).items()},
                      "dark": {k: v.get("pass", v.get("sameRowTwoColumns")) for k, v in RESULT.get("categories", {}).get("dark", {}).items()},
                      "failedJob": RESULT.get("failedJob")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
