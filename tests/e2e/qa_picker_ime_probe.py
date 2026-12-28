#!/usr/bin/env python3
"""Pool A final-blocker recheck #2/#3 probe (archived): model-picker placement
interaction (bottom flip-up + top downward, real mouse/keyboard/scroll) and a
real-Chrome IME composition run driven against the real isolated daemon SSE,
with before/after comparison support. Runs ONE variant per invocation:

  python tests/e2e/qa_picker_ime_probe.py --label after  --load fixed --out <dir>
  python tests/e2e/qa_picker_ime_probe.py --label before --load fixed \
      --daemon-dir <verified-dist-baseline> --out <dir>

Daemon is the real isolated dist daemon on an ephemeral port (never 3426) with
fakeHome/fakeBin fixtures and QA_ALLOW_PAID=0; the daemon and tmp tree are
always torn down. Writes <out>/picker-ime-<label>-<load>.json + screenshots.
420s watchdog."""
import argparse, hashlib, json, os, re, shutil, statistics, subprocess, sys, tempfile, threading, time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(REPO / "tests" / "e2e"))
os.environ.setdefault("QA_ALLOW_PAID", "0")
_gemini_geom = Path.home() / ".gemini" / "config" / "skills" / "dev-daily" / "scripts" / "geom_probe.js"
if _gemini_geom.is_file():
    os.environ.setdefault("QA_GEOM_PROBE_JS", str(_gemini_geom))

from qa_visual import config  # noqa: E402
from qa_visual.fixtures import api, isolated_env, write_isolated_fixtures  # noqa: E402
from qa_visual.geometry import PRECISE_JS  # noqa: E402
from qa_visual.pages import goto_console, new_page, open_page  # noqa: E402
from qa_visual.seed import seed_fixed_legacy_and_telemetry  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

watchdog = threading.Timer(420, lambda: (print("QA_TIMEOUT", file=sys.stderr), os._exit(124)))
watchdog.daemon = True
watchdog.start()

PICKER_STATE_JS = """(() => {
  const picker = document.querySelector('.model-picker');
  const input = picker?.querySelector('[data-ui="picker-search"]');
  const topbar = document.querySelector('.topbar');
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    return {x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right}; };
  const pr = picker ? rect(picker) : null, sr = input ? rect(input) : null, tr = topbar ? rect(topbar) : null;
  let hitTop = null;
  if (input && sr) {
    const cx = sr.left + sr.w / 2, cy = sr.top + sr.h / 2;
    const top = document.elementFromPoint(cx, cy);
    hitTop = top === input || (top && input.contains(top)) || (top && top.contains(input)) ? 'input' : (top ? top.tagName + '.' + (top.className||'') : 'none');
  }
  return {
    picker: pr, flipUp: picker ? picker.classList.contains('flip-up') : null,
    inlineMaxHeight: picker ? (picker.style.maxHeight || '') : '',
    search: sr, topbar: tr, hitTopAtSearchCenter: hitTop,
    vw: window.innerWidth, vh: window.innerHeight,
    anchorParentRect: picker?.parentElement ? rect(picker.parentElement) : null,
    preciseOverlaps: null,
  };
})()"""


def pct(values, q):
    if not values:
        return None
    s = sorted(values)
    return round(s[min(len(s) - 1, int(round((len(s) - 1) * q)))], 1)


def start_daemon_variant(paths, data_dir, daemon_path):
    node_exe = shutil.which("node") or "node"
    proc = subprocess.Popen(
        [node_exe, str(daemon_path), "--port", "0", "--data-dir", str(data_dir), "--print-ready"],
        env=isolated_env(paths), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    info_file = Path(data_dir) / "daemon.json"
    deadline = time.time() + 40
    while time.time() < deadline:
        if info_file.exists():
            try:
                info = json.loads(info_file.read_text(encoding="utf-8"))
                if info.get("port") and info.get("uiToken"):
                    return proc, f"http://127.0.0.1:{info['port']}", info["uiToken"]
            except Exception:
                pass
        if proc.poll() is not None:
            break
        time.sleep(0.15)
    raise RuntimeError("daemon failed to start")


def search_verdict(st):
    if not st or not st.get("search") or not st.get("picker"):
        return False
    s, p, t = st["search"], st["picker"], st["topbar"]
    return (s["top"] >= (t["bottom"] - 1 if t else 0) and s["bottom"] <= st["vh"]
            and s["left"] >= 0 and s["right"] <= st["vw"]
            and p["top"] >= 0 and p["bottom"] <= st["vh"] + 1
            and st.get("hitTopAtSearchCenter") == "input")


def run_picker_scenario(page, out_dir, name, setup_js, trigger_sel, expect_flip=None):
    res = {"name": name, "viewport": [page.viewport_size["width"], page.viewport_size["height"]]}
    page.evaluate(setup_js)
    page.wait_for_timeout(350)
    page.click(trigger_sel)
    page.wait_for_selector(".model-picker", timeout=15000)
    page.wait_for_timeout(700)
    st = page.evaluate(PICKER_STATE_JS)
    st["preciseOverlaps"] = [i for i in page.evaluate(PRECISE_JS, "body") if i.get("type") == "text-overlap"]
    res["stateAfterOpen"] = st
    res["searchFullyVisible"] = search_verdict(st)
    shot = out_dir / f"picker-{name}.png"
    page.screenshot(path=str(shot))
    res["screenshot"] = shot.name
    # real mouse click at search center
    s = st["search"]
    if s:
        page.mouse.click(s["left"] + s["w"] / 2, s["top"] + s["h"] / 2)
        page.wait_for_timeout(300)
        res["focusAfterMouseClick"] = page.evaluate(
            "() => document.activeElement?.dataset?.ui || document.activeElement?.tagName || ''")
        page.keyboard.type("Codex", delay=60)
        page.wait_for_timeout(600)
        res["searchValueAfterType"] = page.evaluate(
            "() => document.querySelector('[data-ui=\"picker-search\"]')?.value || ''")
        res["pickButtonsAfterFilter"] = page.evaluate(
            "() => document.querySelectorAll('.picker-list [data-action=\"pick-model\"]').length")
        st2 = page.evaluate(PICKER_STATE_JS)
        res["searchStillVisibleAfterType"] = search_verdict(st2)
        res["stateAfterType"] = st2
        # keyboard path: Tab into the list, Enter picks
        page.keyboard.press("Tab")
        page.wait_for_timeout(250)
        res["focusAfterTab"] = page.evaluate(
            "() => document.activeElement ? (document.activeElement.dataset?.action || document.activeElement.dataset?.ui || document.activeElement.tagName) : ''")
        res["focusInPickerAfterTab"] = page.evaluate(
            "() => !!document.activeElement?.closest?.('.model-picker')")
        page.keyboard.press("Enter")
        page.wait_for_timeout(700)
        res["pickerClosedAfterEnter"] = page.evaluate("() => !document.querySelector('.model-picker')")
    # reopen (no query) and test the inner scroll boundary; the trigger toggles,
    # so only click when the picker is actually closed (variants differ here).
    page.evaluate(setup_js)
    page.wait_for_timeout(300)
    if not page.evaluate("() => !!document.querySelector('.model-picker')"):
        page.click(trigger_sel)
    page.wait_for_selector(".model-picker", timeout=15000)
    page.wait_for_timeout(600)
    scroll_info = page.evaluate("""(() => {
      const picker = document.querySelector('.model-picker');
      if (!picker) return { pane: null, scrollH: 0, clientH: 0, scrollTopBefore: 0, rect: null, pageZoneScroll: null, searchTop: null };
      const cands = [...picker.querySelectorAll('*')].filter((el) => el.scrollHeight > el.clientHeight + 2);
      const pane = cands[cands.length - 1] || null;
      const r = pane ? pane.getBoundingClientRect() : null;
      return { pane: pane ? (pane.className || pane.tagName) : null,
        scrollH: pane ? pane.scrollHeight : 0, clientH: pane ? pane.clientHeight : 0,
        scrollTopBefore: pane ? pane.scrollTop : 0,
        rect: r ? {x: r.x, y: r.y, w: r.width, h: r.height} : null,
        pageZoneScroll: document.querySelector('[data-zone="page"]')?.scrollTop ?? null,
        searchTop: picker.querySelector('[data-ui="picker-search"]')?.getBoundingClientRect().top ?? null };
    })()""")
    res["innerScroll"] = scroll_info
    if scroll_info.get("rect"):
        r = scroll_info["rect"]
        page.mouse.move(r["x"] + r["w"] / 2, r["y"] + r["h"] / 2)
        page.mouse.wheel(0, 600)
        page.wait_for_timeout(400)
        after = page.evaluate("""(before) => {
          const picker = document.querySelector('.model-picker');
          const cands = [...picker.querySelectorAll('*')].filter((el) => el.scrollHeight > el.clientHeight + 2);
          const pane = cands[cands.length - 1] || null;
          return { scrollTopAfter: pane ? pane.scrollTop : null,
            searchTopAfter: picker.querySelector('[data-ui="picker-search"]')?.getBoundingClientRect().top ?? null,
            pageZoneScrollAfter: document.querySelector('[data-zone="page"]')?.scrollTop ?? null };
        }""", scroll_info["scrollTopBefore"])
        res["innerScroll"].update(after)
        res["innerScrollPass"] = bool(
            after.get("scrollTopAfter") is not None
            and after["scrollTopAfter"] > scroll_info["scrollTopBefore"]
            and abs((after.get("searchTopAfter") or 0) - (scroll_info.get("searchTop") or 0)) <= 1
            and after.get("pageZoneScrollAfter") == scroll_info.get("pageZoneScroll"))
    page.keyboard.press("Escape")
    page.wait_for_timeout(300)
    res["pass"] = bool(res.get("searchFullyVisible")
                       and (expect_flip is None or st.get("flipUp") == expect_flip)
                       and res.get("focusAfterMouseClick") == "picker-search"
                       and res.get("searchValueAfterType") and (res.get("pickButtonsAfterFilter") or 0) > 0
                       and res.get("focusInPickerAfterTab") and res.get("pickerClosedAfterEnter")
                       and res.get("innerScrollPass"))
    return res


def sample_ime(page):
    return page.evaluate("""(() => {
      const input = document.querySelector('[data-ui="picker-search"]');
      const toggle = document.querySelector('[data-action="toggle-master"]');
      return {
        nodeAlive: !!(window.__imeProbe && input === window.__imeProbe.node),
        value: input ? input.value : null,
        selStart: input ? input.selectionStart : null,
        selEnd: input ? input.selectionEnd : null,
        focused: !!(input && document.activeElement === input),
        toggleChecked: toggle ? toggle.getAttribute('aria-checked') : null,
        mutations: window.__imeProbe ? {...window.__imeProbe.mutations} : {},
        inputEvents: window.__imeProbe ? window.__imeProbe.inputEvents : null,
        compUpdates: window.__imeProbe ? window.__imeProbe.compUpdates : null,
      };
    })()""")


def run_ime(page, ctx, base, token, out_dir):
    open_page(page, "roles")
    page.wait_for_timeout(300)
    page.click('.role-card.oracle [data-action="open-picker"][data-index="0"]')
    page.wait_for_selector(".model-picker [data-ui='picker-search']", timeout=15000)
    page.wait_for_timeout(500)
    page.evaluate("""(() => {
      const input = document.querySelector('[data-ui="picker-search"]');
      const zones = ['sidebar', 'topbar', 'page', 'modal', 'toast'];
      const mutations = {};
      window.__imeProbe = { node: input, inputEvents: 0, compUpdates: 0, mutations, longtasks: [], installedAt: performance.now() };
      input.addEventListener('input', () => window.__imeProbe.inputEvents++);
      input.addEventListener('compositionupdate', () => window.__imeProbe.compUpdates++);
      for (const z of zones) {
        mutations[z] = 0;
        const host = document.querySelector(`[data-zone="${z}"]`);
        if (host) new MutationObserver((recs) => { window.__imeProbe.mutations[z] += recs.length; })
          .observe(host, {childList: true, subtree: true, characterData: true, attributes: true});
      }
      try {
        new PerformanceObserver((list) => { for (const e of list.getEntries())
          window.__imeProbe.longtasks.push({start: Math.round(e.startTime), dur: Math.round(e.duration)}); })
          .observe({type: 'longtask', buffered: true});
      } catch (e) {}
    })()""")
    box = page.locator('[data-ui="picker-search"]').bounding_box()
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.wait_for_timeout(300)
    cdp = ctx.new_cdp_session(page)
    cycles = []
    for i in range(3):
        cdp.send("Input.imeSetComposition", {"text": "nihao", "selectionStart": 5, "selectionEnd": 5})
        page.wait_for_timeout(400)
        during0 = sample_ime(page)
        api(base, token, "/api/settings", "POST", {"enabled": False})
        page.wait_for_timeout(1300)
        during_off = sample_ime(page)
        api(base, token, "/api/settings", "POST", {"enabled": True})
        page.wait_for_timeout(1300)
        during_on = sample_ime(page)
        cdp.send("Input.imeSetComposition", {"text": "", "selectionStart": 0, "selectionEnd": 0})
        page.wait_for_timeout(1300)
        after_end = sample_ime(page)
        cycles.append({
            "duringCompositionStart": during0,
            "sidebarUpdatedDuringComposition_off": during_off,
            "sidebarUpdatedDuringComposition_on": during_on,
            "afterCompositionEnd": after_end,
            "unrelatedUpdatedDuring": during_off.get("toggleChecked") == "false",
            "nodePreservedDuring": bool(during_off.get("nodeAlive") and during_on.get("nodeAlive")),
            "valuePreservedDuring": during_off.get("value") == during0.get("value"),
            "focusKeptDuring": bool(during_off.get("focused") and during_on.get("focused")),
            "caughtUpAfterEnd": after_end.get("toggleChecked") == "true",
        })
        page.screenshot(path=str(out_dir / f"ime-cycle{i}.png"))
        # reset composition state for next cycle: clear search text via keyboard if present
        page.evaluate("""() => { const i2 = document.querySelector('[data-ui="picker-search"]');
          if (i2) { i2.focus(); } }""")
    perf = page.evaluate("""(() => {
      const res = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/state'));
      return { stateFetchCount: res.length, stateFetchDurationsMs: res.map((e) => Math.round(e.duration * 10) / 10),
        longtasks: window.__imeProbe ? window.__imeProbe.longtasks.filter((t) => t.start >= window.__imeProbe.installedAt) : [],
        inputEvents: window.__imeProbe?.inputEvents ?? null,
        compUpdates: window.__imeProbe?.compUpdates ?? null };
    })()""")
    perf["stateFetchP50Ms"] = pct(perf["stateFetchDurationsMs"], 0.5)
    perf["stateFetchP95Ms"] = pct(perf["stateFetchDurationsMs"], 0.95)
    perf["stateFetchMaxMs"] = pct(perf["stateFetchDurationsMs"], 1.0)
    perf["longTaskOver50Count"] = sum(1 for t in perf["longtasks"] if t["dur"] > 50)
    perf["longTaskOver50TotalMs"] = sum(t["dur"] for t in perf["longtasks"] if t["dur"] > 50)
    return {"cycles": cycles, "perf": perf, "repeats": len(cycles)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="after")
    ap.add_argument("--load", choices=["fixed", "real", "synth"], default="fixed")
    ap.add_argument("--daemon-dir", default=str(REPO / "dist"))
    ap.add_argument("--out", required=True)
    ap.add_argument("--ime-only", action="store_true")
    args = ap.parse_args()
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    daemon_path = Path(args.daemon_dir) / "daemon.mjs"
    result = {
        "label": args.label, "load": args.load, "daemonDir": str(Path(args.daemon_dir).resolve()),
        "gitSha": config.GIT_SHA, "viewport": [1280, 800], "theme": "default(boot)",
        "browserChannel": os.environ.get("QA_BROWSER_CHANNEL", "chrome"),
        "daemonSha256": hashlib.sha256(daemon_path.read_bytes()).hexdigest() if daemon_path.is_file() else "",
    }
    desktop = Path(args.daemon_dir) / "desktop.html"
    result["desktopSha256"] = hashlib.sha256(desktop.read_bytes()).hexdigest() if desktop.is_file() else ""

    tmp_root = Path(tempfile.mkdtemp(prefix="astand-picker-ime-"))
    paths = {"dataDir": tmp_root / "data", "fakeHome": tmp_root / "fakeHome", "fakeBin": tmp_root / "fakeBin",
             "legacyDir": tmp_root / "legacy", "boundaryDir": tmp_root / "boundary",
             "proj": tmp_root / "qa-proj", "pidFile": tmp_root / "qa-sleep.pids"}
    for k in ("dataDir", "legacyDir", "boundaryDir", "proj"):
        paths[k].mkdir(parents=True, exist_ok=True)
    proc = None
    try:
        write_isolated_fixtures(paths)
        from qa_visual.desensitise import copy_desensitised_real_config
        if args.load in ("fixed", "synth"):
            seed_fixed_legacy_and_telemetry(paths["dataDir"])
            data_dir = paths["dataDir"]
            result["sample"] = {"kind": "fixed-fixture", "files": sorted(p.name for p in data_dir.iterdir())}
            if args.load == "synth":
                # Labelled SYNTHETIC amplification (not a real-world sample): 300 synthetic
                # model rows in the persisted settings fixture so /api/state and the picker
                # list carry a much larger payload than the 10KB desensitised real copy.
                sp = data_dir / "settings.json"
                settings = json.loads(sp.read_text(encoding="utf-8"))
                settings["models"] = list(settings.get("models") or []) + [
                    {"id": f"qa-synth-{i}", "name": f"QA Synth Model {i}", "mode": "cli",
                     "engine": "codex", "builtin": False} for i in range(300)]
                sp.write_text(json.dumps(settings, ensure_ascii=False), encoding="utf-8")
                result["sample"] = {"kind": "fixed-fixture+SYNTHETIC-amplified(300 models)",
                                    "settingsBytes": sp.stat().st_size,
                                    "modelCount": len(settings["models"])}
        else:
            copied, leaks, stats = copy_desensitised_real_config(paths["legacyDir"])
            data_dir = paths["legacyDir"]
            scale = {}
            for name in copied:
                p = data_dir / name
                payload = json.loads(p.read_text(encoding="utf-8"))
                scale[name] = {"bytes": p.stat().st_size,
                               "topKeys": sorted(payload.keys())[:20] if isinstance(payload, dict) else type(payload).__name__,
                               "models": len(payload.get("models", [])) if isinstance(payload, dict) else None,
                               "roles": sorted((payload.get("roles") or {}).keys()) if isinstance(payload, dict) else None}
            result["sample"] = {"kind": "desensitised-real-copy", "copied": copied, "leaks": leaks,
                                "strippedKeys": stats["strippedKeys"], "scale": scale}
        proc, base, token = start_daemon_variant(paths, data_dir, daemon_path)
        result["base"] = base
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=config.HEADLESS, channel=config.BROWSER_CHANNEL)
            try:
                if not args.ime_only:
                    ctx, page = new_page(browser, 1280, 800)
                    try:
                        goto_console(page, base, token)
                        result["scenarios"] = []
                        result["scenarios"].append(run_picker_scenario(
                            page, out_dir, "top-down",
                            "() => { const z = document.querySelector('[data-zone=\"page\"]'); if (z) z.scrollTop = 0; window.scrollTo(0,0); }",
                            '.role-card.oracle [data-action="open-picker"][data-index="0"]'))
                        # The two role cards sit in one row mid-viewport at 1280x800, so a
                        # genuine near-bottom anchor needs a shorter window (the real
                        # user case: a resized/short app window). Same page, same theme;
                        # the 1280x480 viewport is recorded per-scenario.
                        ctx_b, page_b = new_page(browser, 1280, 480)
                        try:
                            goto_console(page_b, base, token)
                            result["scenarios"].append(run_picker_scenario(
                                page_b, out_dir, "bottom-flipup",
                                "() => { const z = document.querySelector('[data-zone=\"page\"]'); if (z) z.scrollTop = 0; }",
                                '.role-card.oracle .add-slot-btn',
                                expect_flip=True))
                        finally:
                            ctx_b.close()
                    finally:
                        ctx.close()
                ctx2, page2 = new_page(browser, 1280, 800)
                try:
                    goto_console(page2, base, token)
                    result["ime"] = run_ime(page2, ctx2, base, token, out_dir)
                finally:
                    ctx2.close()
            finally:
                browser.close()
    finally:
        if proc is not None and proc.poll() is None:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=15000)
        shutil.rmtree(tmp_root, ignore_errors=True)
        watchdog.cancel()
    out_path = out_dir / f"picker-ime-{args.label}-{args.load}.json"
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"result": str(out_path),
                      "scenariosPass": [(s["name"], s.get("pass")) for s in result.get("scenarios", [])],
                      "imeDuringUpdated": [c["unrelatedUpdatedDuring"] for c in result.get("ime", {}).get("cycles", [])]},
                     ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
