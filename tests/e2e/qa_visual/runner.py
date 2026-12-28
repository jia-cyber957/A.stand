"""Suite runner: teardown, phase isolation, the report writer and the watchdog parent.

Adapted from the previous single-file suite (`qa_visual_5zones.py`); every phase
failure is recorded as a FAIL so the run always reports a truthful PASS/FAIL total.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from datetime import datetime
from pathlib import Path

from . import config
from .build import build_and_lock_dist, dist_drift
from .desensitise import canary_desensitise_selfcheck, copy_desensitised_real_config
from .fixtures import api, start_daemon
from .pages import goto_console, new_page, open_page, sweep_pages
from .quota_seed import seed_quotas, wait_quota_modes
from .seed import (custom_range_window, expected_aggregate, seed_fixed_legacy_and_telemetry,
                   seed_pricing)
from .shots import contact_sheet
from .state import (EXEMPTED, SHOTS, check, daemons, failures, ledger, note, track)
from .zone_boundary import zone_boundary_whole_day
from .zone_observability import zone4_observability
from .zone_providers import zone3_providers
from .zone_roles import zone2_roles
from .zone_settings import zone5_settings
from .zone_sidebar import zone1_pager, zone1_sidebar
from .zone_topbar import zone0_topbar
from .zone_tray import start_running_job, zone1_tray


def teardown():
    for proc in daemons:
        if proc.poll() is None:
            try:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15000)
                else:
                    proc.kill()
            except Exception:
                pass
    from . import state
    if state.tmp_root and not config.KEEP_TMP:
        for _ in range(8):
            shutil.rmtree(state.tmp_root, ignore_errors=True)
            if not Path(state.tmp_root).exists():
                break
            time.sleep(0.25)
    print(f"CLEANUP temp_removed={not state.tmp_root or not Path(state.tmp_root).exists()} daemons_killed={len(daemons)}")


def run_phase(cid, title, fn, *args, **kwargs):
    """Run one phase; any exception becomes a FAIL entry instead of killing the whole run.

    A phase that raises must never be silently skipped: the exception (with its traceback)
    is recorded as a FAIL so the run still reports a truthful PASS/FAIL total.
    """
    try:
        return fn(*args, **kwargs)
    except Exception as exc:  # noqa: BLE001
        check(cid, f"{title}（异常必须计为 FAIL，不得静默跳过）", False,
              traceback.format_exc()[-1400:])
        return None


def zone_get(zone, key, default=""):
    """Safe accessor for a zone result that may be missing after a failed phase."""
    value = (zone or {}).get(key, default)
    return value if value else default


def finalize(results, locked_dist, fatal=""):
    """Always write the report and print the PASS/FAIL summary — even after a fatal error."""
    # Strict screenshot manifest: only this run's registered files, each non-empty.
    expected = {str(Path(p).resolve()) for p in SHOTS}
    actual = {str(p.resolve()) for p in config.OUT_DIR.glob("*.png")}
    missing = [p for p in expected if not Path(p).is_file() or Path(p).stat().st_size == 0]
    unexpected = [p for p in actual if p not in expected]
    check("SHOT.1", "本次独立目录截图清单严格一致（无复用旧 PNG、无缺失、无非空）",
          not missing and not unexpected and len(expected) >= 24,
          json.dumps({"expected": len(expected), "actual": len(actual), "missing": missing, "unexpected": unexpected},
                     ensure_ascii=False)[:800])

    drift = dist_drift(locked_dist)
    check("BUILD.2", "运行期间 dist 产物 sha256 未漂移（本次截图/断言与本次构建产物一致）",
          not drift, json.dumps(drift, ensure_ascii=False)[:600])

    report = {
        "runId": config.RUN_ID, "outDir": str(config.OUT_DIR), "gitSha": config.GIT_SHA,
        "geomSha": config.GEOM_SHA, "desktopHtmlSha": config.BUILD_SHA, "daemonSha256": config.DAEMON_SHA,
        "distSha256": locked_dist,
        "passed": sum(1 for x in ledger if x["ok"] and not x.get("info")), "failed": len(failures),
        "fatal": fatal,
        "exemptedGeomIssues": EXEMPTED,
        "ledger": ledger, "pages_stub": results.get("pages_stub", {}),
        "pages_legacy": results.get("pages_legacy", {}),
        "pricingPuts": track["pricing_puts"], "consoleErrors": track["errors"], "http": track["http"],
        "screenshots": sorted(Path(p).name for p in SHOTS),
    }
    (config.OUT_DIR / "qa-visual-report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    # The geometry ledger is a deliverable of its own: every probe hit and every
    # exemption with its per-line Range evidence.
    (config.OUT_DIR / "geom-ledger.json").write_text(json.dumps({
        "runId": config.RUN_ID,
        "gitSha": config.GIT_SHA,
        "geomSha": config.GEOM_SHA,
        "probePath": str(config.GEOM_JS_PATH),
        "policy": "text-overlap 与 unexpected-wrap 一律门禁；只有逐行 Range 实测证明单字符窗口按钮"
                  "仅 1 行且完整落在按钮内的条目才允许豁免，且必须逐条附证据。",
        "exempted": EXEMPTED,
        "pageGeom": {k: {"geom": v.get("geom"), "raw": v.get("raw"), "precise": v.get("precise")}
                     for k, v in (results.get("pages_stub") or {}).items()},
        "pageGeomLegacy": {k: {"geom": v.get("geom"), "raw": v.get("raw"), "precise": v.get("precise")}
                           for k, v in (results.get("pages_legacy") or {}).items()},
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    # The build fingerprint is printed explicitly so the acceptance log always carries the
    # git HEAD plus every locked dist artifact sha256.
    print("FINGERPRINT " + json.dumps({
        "gitSha": config.GIT_SHA,
        "gitHead": config.GIT_SHA,
        "geomSha": config.GEOM_SHA,
        "desktopHtmlSha": config.BUILD_SHA,
        "distSha256": locked_dist,
    }, ensure_ascii=False))
    print(f"\n=== QA VISUAL 5 ZONES [{config.RUN_ID}]: {report['passed']} PASSED / {report['failed']} FAILED ===")
    for line in failures:
        print(f"FAILED {line}")
    print(f"REPORT {config.OUT_DIR / 'qa-visual-report.json'}")
    print("QA_VISUAL_5ZONES_DONE" if not failures else "QA_VISUAL_5ZONES_FAILED")


def main():
    from . import state
    config.OUT_DIR.mkdir(parents=True, exist_ok=False)
    # The run id is printed up front: a crashed run must still be identifiable.
    print(f"QA_RUN {config.RUN_ID}", flush=True)
    locked_dist = build_and_lock_dist()
    results = {"pages_stub": {}, "pages_legacy": {}, "zones": {}, "cdn": []}
    fatal = ""
    try:
        state.tmp_root = Path(os.environ.get("QA_TMP_ROOT") or tempfile.mkdtemp(prefix="astand-qa-visual-"))
        state.tmp_root.mkdir(parents=True, exist_ok=True)
        paths = {
            "dataDir": state.tmp_root / "data", "fakeHome": state.tmp_root / "fakeHome",
            "fakeBin": state.tmp_root / "fakeBin", "legacyDir": state.tmp_root / "legacy",
            "boundaryDir": state.tmp_root / "boundary", "tmpRoot": state.tmp_root,
            "proj": state.tmp_root / "qa-proj", "pidFile": state.tmp_root / "qa-sleep.pids",
        }
        for key in ("dataDir", "legacyDir", "boundaryDir", "proj"):
            paths[key].mkdir(parents=True, exist_ok=True)

        from .fixtures import write_isolated_fixtures
        write_isolated_fixtures(paths)
        seed_rows = seed_fixed_legacy_and_telemetry(paths["dataDir"])
        range_start, range_end = custom_range_window()
        expected_tokens, expected_cost, expected_requests = expected_aggregate(seed_rows, range_start, range_end)
        check("DATA.0", "第一套数据固定老配置 settings.json + 12 个月遥测样本已写入",
              (paths["dataDir"] / "settings.json").is_file() and (paths["dataDir"] / "telemetry.jsonl").is_file(),
              str(paths["dataDir"]))
        copied, leaks, stats = copy_desensitised_real_config(paths["legacyDir"])
        canary = canary_desensitise_selfcheck(paths["legacyDir"])
        note("DATA.2", "真实配置脱敏拷贝（剥离全部 token/key/secret/auth/cookie 字段）", ", ".join(copied))
        check("DATA.2a", "脱敏拷贝二次明文扫描 0 命中（残留凭据键 / 明文 token 形状 / 源凭据值）+ canary 自检必命中",
              not leaks and canary["ok"],
              json.dumps({"strippedKeys": stats["strippedKeys"], "sourceValues": stats["sourceValues"],
                          "patternHits": stats["patternHits"], "canaryHits": canary["canaryHits"],
                          "canary": canary, "leaks": leaks[:6]}, ensure_ascii=False)[:1300])
        note("DATA.3", "探针/构建产物锁定", json.dumps({
            "geomSha": config.GEOM_SHA, "desktopHtmlSha": config.BUILD_SHA, "daemonSha256": config.DAEMON_SHA,
            "gitSha": config.GIT_SHA, "omega": config.WATCHDOG_MS}))
        from .seed import boundary_pure_regression
        boundary_pure_regression(state.tmp_root)

        from playwright.sync_api import sync_playwright
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=config.HEADLESS, channel=config.BROWSER_CHANNEL)
            try:
                proc, base, token = start_daemon(paths, paths["dataDir"])
                seed_quotas(base, token)
                seed_pricing(base, token)
                modes = wait_quota_modes(base, token, {"agy": "dual_ring", "grok": "single_ring", "amp": "value_only", "codex": "none"})
                check("DATA.1", "离线 4 态 stub 真实产出 dual_ring/single_ring/value_only/none",
                      modes.get("agy") == "dual_ring" and modes.get("grok") == "single_ring"
                      and modes.get("amp") == "value_only" and modes.get("codex") == "none",
                      json.dumps(modes))
                for i in range(3):
                    api(base, token, "/api/settings", "POST", {"strategy": {
                        "op": "create", "name": f"QA 视觉策略 {i + 1}",
                        "description": "QA 视觉巡检用", "prompt": "QA 调度提示词"}})

                ctx, page = new_page(browser, 1280, 800)
                try:
                    track["page"] = "boot"
                    goto_console(page, base, token)
                    page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
                    results["pages_stub"] = sweep_pages(page, "stub", set(config.PAGES))
                    for pid, res in results["pages_stub"].items():
                        label = config.PAGE_LABEL[pid]
                        check(f"PAGE.{label}", f"{label} 页 0 console error / 0 HTTP>=400 / 几何 0 问题",
                              not res["errors"] and not res["http"] and not res["geom"],
                              json.dumps({"errors": res["errors"][:3], "http": res["http"][:3],
                                          "geom": res["geom"][:4], "raw": res["raw"][:3]}, ensure_ascii=False)[:900])
                    run_phase("Z0.EXC", "顶栏 zone", zone0_topbar, page)
                    z1 = run_phase("Z1.EXC", "侧栏 zone", zone1_sidebar, page, base, token)
                    z2 = run_phase("Z2.EXC", "角色与队列 zone", zone2_roles, page, browser, base, token)
                    z3 = run_phase("Z3.EXC", "供应商 zone", zone3_providers, page, browser, base, token)
                    z4 = run_phase("Z4.EXC", "观测 zone", zone4_observability, page, browser, base, token, {
                        "start": range_start, "end": range_end, "tokens": expected_tokens,
                        "cost": expected_cost, "requests": expected_requests, "rows": seed_rows})
                    z5 = run_phase("Z5.EXC", "全局设置 zone", zone5_settings, page, browser, base, token)
                    run_phase("Z1.JOB.EXC", "运行中任务构造", start_running_job, paths, base, token)
                    z1t = run_phase("Z1.TRAY.EXC", "托盘浮窗 zone", zone1_tray, browser, base, token, True)
                    run_phase("Z1.PAGER.EXC", "底栏翻页 zone", zone1_pager, browser, base, token)
                    results["zones"] = {"z1": z1, "z2": z2, "z3": z3, "z4": z4, "z5": z5, "z1tray": z1t}
                    # 6 prototype captures: roles / providers / provider-detail /
                    # observability / settings / tray.
                    results["cdn"] = [zone_get(r, "cdn", False) for r in (z2, z3, z4, z5, z1t)]
                    results["cdn"].append(zone_get(z3, "cdn_detail", False))
                finally:
                    ctx.close()

                track["page"] = "legacy-boot"
                track["errors"].clear()
                track["http"].clear()
                _, base2, token2 = start_daemon(paths, paths["legacyDir"])
                ctx2, page2 = new_page(browser, 1280, 800)
                try:
                    goto_console(page2, base2, token2)
                    results["pages_legacy"] = sweep_pages(page2, "legacy", {"roles", "settings", "observability"})
                    for pid, res in results["pages_legacy"].items():
                        label = config.PAGE_LABEL[pid]
                        check(f"LEGACY.{label}", f"老配置迁移后 {label} 页 0 红字 / 0 HTTP>=400 / 几何 0 问题",
                              not res["errors"] and not res["http"] and not res["geom"],
                              json.dumps({"errors": res["errors"][:3], "http": res["http"][:3],
                                          "geom": res["geom"][:4], "raw": res["raw"][:3]}, ensure_ascii=False)[:900])
                    open_page(page2, "observability")
                    page2.wait_for_timeout(300)
                    empty_chain = page2.evaluate("""(() => {
                      const hub = document.querySelector('.obs-flow-hub');
                      const count = document.querySelector('.obs-chain-count');
                      const down = document.querySelector('.obs-flow-down');
                      return {
                        text: hub?.innerText || '',
                        count: count?.textContent.replace(/\\s+/g, ' ').trim() || '',
                        down: down?.textContent.replace(/\\s+/g, ' ').trim() || '',
                      };
                    })()""")
                    zero_requests = re.search(r"(\d+)\s*请求", empty_chain["count"])
                    check("Z4.EMPTY", "空链路中枢显示真实 0 请求（不再用 `|| 1` 伪造计数），下游为诚实空态/待命态",
                          bool(zero_requests) and zero_requests.group(1) == "0"
                          and "A.stand" in empty_chain["text"]
                          and ("暂无调用" in empty_chain["down"] or "等待" in empty_chain["down"]),
                          json.dumps(empty_chain, ensure_ascii=False))
                finally:
                    ctx2.close()

                run_phase("Z4.BOUNDARY.EXC", "边界整日 zone", zone_boundary_whole_day,
                          browser, paths, datetime.now())

                check("PROTO.CDN", "6 张原型截图前 Tailwind CDN 均已加载就绪（非外链拼图）",
                      all(results["cdn"]), json.dumps(results["cdn"]))

                # ── pool-A #29～#36 third-layer exam (§0～§6) ───────────────────
                from .exam.exam_runner import run_exam
                exam_ctx, exam_page = new_page(browser, 1280, 800)
                try:
                    goto_console(exam_page, base, token)
                    exam_page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
                    run_phase("EX.EXC", "池 A #29～#36 第三层大考", run_exam, browser, exam_page, base, token,
                              {"tmpRoot": state.tmp_root})
                finally:
                    exam_ctx.close()

                pages_pairs = [
                    {"label": "区① 托盘浮窗 360×520", "proto": zone_get(z1t, "tray_proto"),
                     "real": zone_get(z1t, "tray_real")},
                    {"label": "区② 角色与队列 1280×800", "proto": zone_get(z2, "roles_proto"),
                     "real": zone_get(z2, "roles_full")},
                    {"label": "区③ 模型供应商 1280×800", "proto": zone_get(z3, "providers_proto"),
                     "real": zone_get(z3, "providers_full")},
                    {"label": "区③ 供应商详情弹窗 1280×800", "proto": zone_get(z3, "detail_proto"),
                     "real": config.OUT_DIR / "z3-detail-modal.png"},
                    {"label": "区④ 观测 1280×800", "proto": zone_get(z4, "obs_proto"),
                     "real": zone_get(z4, "obs_full")},
                    {"label": "区⑤ 全局设置单价表 1280×800", "proto": zone_get(z5, "settings_proto"),
                     "real": zone_get(z5, "settings_full")},
                ]
                run_phase("CONTACT.EXC", "原型对照拼图",
                          contact_sheet, browser, pages_pairs, "contact-sheet-pages.png",
                          "A.stand QA Round 2 — 5 核心区 原型 vs Chrome 实际渲染（同尺寸）")
                closeups = [
                    ("区① 侧栏底栏（常态）", config.OUT_DIR / "z1-sidebar-foot.png"),
                    ("区① 托盘浮窗", config.OUT_DIR / "z1-tray-real.png"),
                    ("区② 策略栏（5 胶囊 + 更多）", config.OUT_DIR / "z2-strategy-bar.png"),
                    ("区② 『+ 添加备选』多账号分段", config.OUT_DIR / "z2-add-fallback.png"),
                    ("区③ 供应商 3 合 1 卡片", config.OUT_DIR / "z3-card.png"),
                    ("区③ 详情弹窗账号行", config.OUT_DIR / "z3-detail-acc-row.png"),
                    ("区④ 跨月热力图", config.OUT_DIR / "z4-heatmap.png"),
                    ("区④ 实时调用链路", config.OUT_DIR / "z4-chain.png"),
                    ("区⑤ 模型单价表（三级展开）", config.OUT_DIR / "z5-pricing-table.png"),
                ]
                run_phase("CONTACT.CLOSEUP.EXC", "局部特写拼图",
                          contact_sheet, browser,
                          [{"label": label, "proto": "", "real": path, "left": "—", "right": "局部特写"}
                           for label, path in closeups], "contact-sheet-closeups.png",
                          "A.stand QA Round 2 — 局部特写拼图")
            finally:
                browser.close()
    except Exception:  # noqa: BLE001
        fatal = traceback.format_exc()
        check("MAIN.FATAL", "套件主体异常（任何异常都必须计为 FAIL，不得静默跳过）", False, fatal[-1400:])
    finally:
        finalize(results, locked_dist, fatal)
    return 1 if failures else 0


def run_child():
    code = 1
    try:
        code = main()
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        # A crash is a FAIL, never a silent stop: record it and still print the totals.
        check("MAIN.CRASH", "套件进程未崩溃（异常必须计为 FAIL 并给出 PASS/FAIL 汇总）", False,
              traceback.format_exc()[-1400:])
        print(f"\n=== QA VISUAL 5 ZONES [{config.RUN_ID}]: "
              f"{sum(1 for x in ledger if x['ok'] and not x.get('info'))} PASSED / {len(failures)} FAILED ===")
        code = 1
    finally:
        teardown()
    return code
