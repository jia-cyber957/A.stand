#!/usr/bin/env python3
"""Three-image acceptance capture: Before (改前现网) | Target (定稿原型) | After (改后实机).

The capture is parameterised by `--repo`, so the very same script can photograph the
checked-out HEAD (After) and an isolated `922d93c` worktree (the missing Before
pages/themes/close-ups). Nothing here intercepts the A.stand backend: only the
prototype pages have their external font/CDN requests served from a local cache, so the
Target column shows the real prototype instead of a broken offline rendering.

Every close-up named by the exam (§4 / §6) is taken with `locator.screenshot()`; a
selector that does not exist in the captured build is reported as missing, never faked.

Usage:
  python tests/e2e/qa_three_image.py --repo <root> --out <dir> --tag after
  python tests/e2e/qa_three_image.py --repo <root> --out <dir> --prototypes
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_DEFAULT = Path(__file__).resolve().parents[2]
# No .pyc files: the QA suites assert a clean worktree (BUILD.1), and a stray
# `__pycache__/` would count as an untracked change.
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

DESKTOP = 1280, 800
TRAY = 360, 520
THEMES = ("light", "dark")
# The pages this ticket changed — each one gets a light + a dark set.
CHANGED_PAGES = ["providers", "observability", "settings", "roles", "clients"]


def repo_modules(repo: Path) -> Path:
    return repo / "node_modules"


def build_dist(repo: Path, timeout_s: int = 300) -> None:
    node = shutil.which("node") or "node"
    proc = subprocess.run([node, str(repo / "scripts" / "build.mjs")], cwd=str(repo),
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout_s)
    if proc.returncode != 0:
        raise RuntimeError(f"build failed in {repo}: {(proc.stdout or '') + (proc.stderr or '')[-800:]}")


class Recorder:
    """Collects every capture; a missing element is recorded, never faked."""

    def __init__(self, out_dir: Path, tag: str):
        self.out_dir = out_dir
        self.tag = tag
        self.shots = {}
        self.missing = []
        self.errors = []
        self.info = {}

    def full(self, page, name, key=None):
        path = self.out_dir / f"{self.tag}-{name}.png"
        try:
            page.screenshot(path=str(path))
            self.shots[key or name] = str(path)
            return str(path)
        except Exception as exc:  # noqa: BLE001
            self.errors.append({"shot": name, "error": str(exc)[:200]})
            return None

    def el(self, page, selector, name, key=None):
        path = self.out_dir / f"{self.tag}-{name}.png"
        try:
            locator = page.locator(selector).first
            if locator.count() == 0:
                self.missing.append({"shot": name, "selector": selector})
                return None
            locator.screenshot(path=str(path))
            self.shots[key or name] = str(path)
            return str(path)
        except Exception as exc:  # noqa: BLE001
            self.errors.append({"shot": name, "selector": selector, "error": str(exc)[:200]})
            return None


def set_theme(page, mode):
    """Switch the theme through the real settings control (the button lives on settings)."""
    try:
        page.click('[data-action="nav"][data-page="settings"]')
        page.wait_for_timeout(500)
    except Exception:
        pass
    try:
        page.evaluate("""(m) => {
          const btn = document.querySelector(`[data-action="set-theme"][data-theme="${m}"]`);
          if (btn) btn.click();
        }""", mode)
        page.wait_for_timeout(500)
    except Exception:
        pass
    return page.evaluate("() => document.documentElement.dataset.theme || ''")


def _register_upstream_client(base, token, tmp_root):
    """Create one upstream client and let it self-register its brand name + icon.

    Without a client the upstream page has no avatar at all, so the client icon
    close-up could not be photographed.
    """
    import base64

    from qa_visual.fixtures import api, mcp_post

    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
    icon_path = Path(tmp_root) / "qa-client-brand.png"
    icon_path.write_bytes(png)
    try:
        created = api(base, token, "/api/clients", "POST",
                      {"label": "QA 三图上游", "iconKey": "generic"})
        client = (created or {}).get("client") or {}
        client_token = (created or {}).get("token") or created.get("token") or ""
        client_id = client.get("id") or ""
        if not client_token or not client_id:
            return {"ok": False, "why": "no client id/token"}
        session, _ = mcp_post(base, client_token, {
            "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {},
                "clientInfo": {"name": "Acme QA CLI", "version": "9.9.9-qa",
                               "clientName": "Acme Cursor", "clientIcon": "cursor",
                               "clientIconPath": str(icon_path)}}})
        mcp_post(base, client_token,
                 {"jsonrpc": "2.0", "method": "notifications/initialized"}, session)
        return {"ok": True, "clientId": client_id}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "why": str(exc)[:200]}


def capture(repo: Path, out_dir: Path, tag: str) -> dict:
    """Start the repo's daemon on a throwaway data dir and photograph every changed page."""
    from qa_visual import config as qconfig
    from qa_visual.fixtures import start_daemon, write_isolated_fixtures
    from qa_visual.pages import goto_console, new_page
    from qa_visual.quota_seed import seed_quotas, wait_quota_modes
    from qa_visual.seed import seed_fixed_legacy_and_telemetry, seed_pricing
    from playwright.sync_api import sync_playwright

    # The captured build is the one inside `repo`, not the checkout of this process.
    qconfig.DAEMON = repo / "dist" / "daemon.mjs"
    qconfig.ROOT = repo
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_root = Path(tempfile.mkdtemp(prefix="astand-three-image-"))
    paths = {
        "dataDir": tmp_root / "data", "fakeHome": tmp_root / "fakeHome",
        "fakeBin": tmp_root / "fakeBin", "legacyDir": tmp_root / "legacy",
        "boundaryDir": tmp_root / "boundary", "proj": tmp_root / "qa-proj",
        "pidFile": tmp_root / "qa-sleep.pids",
    }
    for key in ("dataDir", "legacyDir", "boundaryDir", "proj"):
        paths[key].mkdir(parents=True, exist_ok=True)
    write_isolated_fixtures(paths)
    seed_fixed_legacy_and_telemetry(paths["dataDir"])
    rec = Recorder(out_dir, tag)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True,
                                         channel=os.environ.get("QA_BROWSER_CHANNEL", "chrome"))
            try:
                _, base, token = start_daemon(paths, paths["dataDir"])
                seed_quotas(base, token)
                seed_pricing(base, token)
                wait_quota_modes(base, token, {"agy": "dual_ring", "grok": "single_ring",
                                              "amp": "value_only", "codex": "none"}, tries=90)
                ctx, page = new_page(browser, DESKTOP[0], DESKTOP[1])
                try:
                    goto_console(page, base, token)
                    page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
                    upstream = _register_upstream_client(base, token, tmp_root)
                    rec.info["upstreamClient"] = upstream
                    page.reload(wait_until="domcontentloaded")
                    page.wait_for_selector(".sidebar-quota-cell", timeout=20000)
                    for theme in THEMES:
                        set_theme(page, theme)
                        for pid in CHANGED_PAGES:
                            try:
                                page.click(f'[data-action="nav"][data-page="{pid}"]')
                                page.wait_for_timeout(900)
                            except Exception as exc:  # noqa: BLE001
                                rec.errors.append({"shot": f"page-{pid}-{theme}", "error": str(exc)[:200]})
                                continue
                            rec.full(page, f"{pid}-{theme}", key=f"page-{pid}-{theme}")
                        _capture_closeups(rec, page, theme)
                    # the tray popover (360x520) in both themes
                    tray_ctx, tray = new_page(browser, TRAY[0], TRAY[1])
                    try:
                        for theme in THEMES:
                            tray.goto(f"{base}/?uiToken={token}&view=tray-popover",
                                      wait_until="domcontentloaded", timeout=20000)
                            # The theme is a per-browser preference; the tray view has no
                            # settings page, so the real preference key is set directly.
                            tray.evaluate("""(m) => {
                              try { localStorage.setItem('astand_theme', m); } catch (e) {}
                            }""", theme)
                            tray.reload(wait_until="domcontentloaded")
                            tray.wait_for_selector(".tray-popover", timeout=20000)
                            tray.wait_for_selector(".tray-quota-grid .tray-quota-cell", timeout=15000)
                            tray.wait_for_timeout(800)
                            rec.full(tray, f"tray-{theme}", key=f"tray-{theme}")
                            rec.el(tray, ".tray-foot", f"tray-bottom-{theme}", key=f"tray-bottom-{theme}")
                    finally:
                        tray_ctx.close()
                finally:
                    ctx.close()
            finally:
                browser.close()
    finally:
        from qa_visual import state as qstate
        qstate.tmp_root = tmp_root
        from qa_visual.runner import teardown
        teardown()
    return {"shots": rec.shots, "missing": rec.missing, "errors": rec.errors,
            "info": rec.info, "gitSha": _git_sha(repo), "tag": tag}


def _git_sha(repo: Path) -> str:
    try:
        proc = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"],
                              capture_output=True, text=True, timeout=15)
        return proc.stdout.strip() if proc.returncode == 0 else ""
    except Exception:
        return ""


def _capture_closeups(rec: Recorder, page, theme: str) -> None:
    """Every close-up named by the exam §4 / §6, always via locator.screenshot()."""
    # ── topbar tool group + window buttons ───────────────────────────────────
    rec.el(page, ".topbar-actions", f"topbar-tools-{theme}", key=f"topbar-tools-{theme}")
    rec.el(page, ".topbar-window", f"topbar-window-{theme}", key=f"topbar-window-{theme}")
    rec.el(page, ".sidebar-foot", f"sidebar-foot-{theme}", key=f"sidebar-foot-{theme}")

    # ── providers: card above / below the divider + a not-signed-in card ─────
    try:
        page.click('[data-action="nav"][data-page="providers"]')
        page.wait_for_timeout(800)
    except Exception:
        pass
    page.evaluate("""() => {
      document.querySelectorAll('[data-qa-shot]').forEach((el) => el.removeAttribute('data-qa-shot'));
      const z = [...document.querySelectorAll('.pv-zone')].find((x) =>
        (x.querySelector('.section-title')?.textContent.trim() || '') === '已登录');
      if (!z) return;
      const divider = z.querySelector('.pv-quota-divider');
      [...z.querySelectorAll('.pv-card-grid')].forEach((g) => {
        const below = divider && (divider.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING);
        g.setAttribute('data-qa-shot', below ? 'providers-below' : 'providers-above');
      });
    }""")
    rec.el(page, '[data-qa-shot="providers-above"] .pv-card',
           f"providers-card-above-divider-{theme}", key=f"providers-card-above-divider-{theme}")
    rec.el(page, '[data-qa-shot="providers-below"] .pv-card',
           f"providers-card-below-divider-{theme}", key=f"providers-card-below-divider-{theme}")
    rec.el(page, ".pv-compact-card", f"providers-signedout-card-{theme}",
           key=f"providers-signedout-card-{theme}")
    rec.el(page, '[data-pv-account-row]', f"providers-account-row-{theme}",
           key=f"providers-account-row-{theme}")

    # ── the CLI detail modal + its account row ───────────────────────────────
    engine = page.evaluate("""() => {
      const multi = [...document.querySelectorAll('[data-pv-account-row]')]
        .find((r) => r.querySelectorAll('[data-pv-drag]').length >= 2);
      if (multi) return multi.dataset.pvEngine || '';
      const el = document.querySelector('.pv-card:not(.signed-out) [data-action="cd-open"]');
      return el ? el.dataset.engine : '';
    }""")
    if engine:
        try:
            page.click(f'[data-action="cd-open"][data-engine="{engine}"]')
            page.wait_for_selector(".modal .cli-detail-acc-row", timeout=15000)
            page.wait_for_timeout(700)
            rec.full(page, f"detail-modal-{theme}", key=f"detail-modal-{theme}")
            rec.el(page, ".cli-detail-acc-row", f"detail-acc-row-{theme}", key=f"detail-acc-row-{theme}")
            page.click('.modal [data-action="close-modal"]')
            page.wait_for_timeout(400)
        except Exception as exc:  # noqa: BLE001
            rec.errors.append({"shot": f"detail-modal-{theme}", "error": str(exc)[:200]})

    # ── roles: strategy bar + the model picker overlay (§6) ──────────────────
    try:
        page.click('[data-action="nav"][data-page="roles"]')
        page.wait_for_timeout(800)
    except Exception:
        pass
    rec.el(page, ".strategy-card", f"strategy-bar-{theme}", key=f"strategy-bar-{theme}")
    for sel in (".role-card.oracle .add-slot-btn", ".role-card .add-slot-btn", ".add-slot-btn"):
        try:
            if page.locator(sel).count():
                page.click(sel)
                break
        except Exception:
            continue
    try:
        page.wait_for_selector(".model-picker", timeout=8000)
        page.wait_for_timeout(700)
        rec.full(page, f"picker-{theme}", key=f"picker-{theme}")
        rec.el(page, ".model-picker .cascade-left", f"picker-left-{theme}", key=f"picker-left-{theme}")
        rec.el(page, ".model-picker .cascade-right", f"picker-right-{theme}", key=f"picker-right-{theme}")
        page.keyboard.press("Escape")
        page.wait_for_timeout(400)
    except Exception as exc:  # noqa: BLE001
        rec.errors.append({"shot": f"picker-{theme}", "error": str(exc)[:200]})

    # ── observability: first KPI card + the three-box chain hub (§6) ─────────
    try:
        page.click('[data-action="nav"][data-page="observability"]')
        page.wait_for_timeout(900)
    except Exception:
        pass
    rec.el(page, ".obs-kpi-grid .obs-kpi-primary", f"obs-first-card-{theme}", key=f"obs-first-card-{theme}")
    rec.el(page, ".obs-heat", f"obs-heatmap-{theme}", key=f"obs-heatmap-{theme}")
    rec.el(page, ".obs-chain", f"obs-chain-{theme}", key=f"obs-chain-{theme}")
    rec.el(page, ".obs-flow-hub", f"obs-hub-{theme}", key=f"obs-hub-{theme}")

    # ── settings: usage-basis switch + the pricing table ─────────────────────
    try:
        page.click('[data-action="nav"][data-page="settings"]')
        page.wait_for_timeout(900)
    except Exception:
        pass
    rec.el(page, ".obs-mode-setting", f"settings-basis-{theme}", key=f"settings-basis-{theme}")
    try:
        table = page.locator("[data-pricing-table]")
        if table.count() and table.get_attribute("open") is None:
            page.click("[data-pricing-table] > summary")
            page.wait_for_selector("[data-pricing-table][open]", timeout=8000)
        page.wait_for_timeout(400)
    except Exception as exc:  # noqa: BLE001
        rec.errors.append({"shot": f"pricing-table-{theme}", "error": str(exc)[:200]})
    rec.el(page, ".pricing-table", f"pricing-table-{theme}", key=f"pricing-table-{theme}")

    # ── upstreams: the client avatar (§6) ────────────────────────────────────
    try:
        page.click('[data-action="nav"][data-page="clients"]')
        page.wait_for_timeout(800)
    except Exception:
        pass
    rec.el(page, ".client-avatar", f"upstream-icon-{theme}", key=f"upstream-icon-{theme}")

    # ── sidebar quota bubble in its hover state ──────────────────────────────
    # The bubble with the LONGEST copy is the one that used to be clipped by the
    # sidebar edge (the middle cell), so the close-up must photograph that one -
    # not simply the first cell that happens to own a bubble.
    #
    # NOTE on the countdown granularity: the quota stub answers `/usage` with
    # `reset_time = now + 3h / now + 5d`, and the daemon freezes the rendered
    # "（3h 重置）/（2h 58m 重置）" copy into its cached quota snapshot. Which of the
    # two variants a capture sees therefore depends on WHEN the daemon last probed
    # the CLI - it cannot be forced from the browser (a refresh re-probes and
    # resets the copy to the coarse variant). The picked bubble and its exact
    # text are recorded in `info` so the reviewer can see which variant was shot.
    try:
        cells = page.locator(".sidebar-quota-cell")
        best_idx = -1
        best_len = -1
        best_text = ""
        for i in range(cells.count()):
            try:
                cells.nth(i).hover()
            except Exception:
                continue
            page.wait_for_timeout(450)
            info = page.evaluate(
                r"""(idx) => {
                  const cell = document.querySelectorAll('.sidebar-quota-cell')[idx];
                  const tip = cell?.querySelector('.qw-tip');
                  if (!cell || !tip) return null;
                  const cs = getComputedStyle(tip);
                  if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) return null;
                  const text = (tip.innerText || '').replace(/\s+/g, ' ').trim();
                  return { len: text.length, text };
                }""", i)
            if info and info["len"] > best_len:
                best_len = info["len"]
                best_idx = i
                best_text = info["text"]
        rec.info[f"sidebarQuotaTip-{theme}"] = {"cellIndex": best_idx, "text": best_text, "len": best_len}
        if best_idx >= 0:
            cells.nth(best_idx).hover()
            page.wait_for_timeout(450)
            page.evaluate(
                """(idx) => {
                  document.querySelectorAll('[data-qa-shot]').forEach((el) => el.removeAttribute('data-qa-shot'));
                  const cell = document.querySelectorAll('.sidebar-quota-cell')[idx];
                  if (cell) cell.setAttribute('data-qa-shot', 'quota-tip');
                }""", best_idx)
            rec.el(page, '[data-qa-shot="quota-tip"] .qw-tip', f"sidebar-quota-tip-{theme}",
                   key=f"sidebar-quota-tip-{theme}")
            rec.el(page, '[data-qa-shot="quota-tip"]', f"sidebar-quota-cell-{theme}",
                   key=f"sidebar-quota-cell-{theme}")
        else:
            rec.missing.append({"shot": f"sidebar-quota-tip-{theme}",
                                 "selector": ".sidebar-quota-cell .qw-tip (no visible bubble)"})
    except Exception as exc:  # noqa: BLE001
        rec.errors.append({"shot": f"sidebar-quota-tip-{theme}", "error": str(exc)[:200]})

    # ── the update modal ─────────────────────────────────────────────────────
    try:
        page.click('[data-action="check-updates"]')
        page.wait_for_selector(".modal", timeout=12000)
        page.wait_for_timeout(1000)
        rec.el(page, ".modal .cli-upgrade-list", f"update-modal-{theme}", key=f"update-modal-{theme}")
        page.click('.modal [data-action="close-modal"]')
        page.wait_for_timeout(400)
    except Exception as exc:  # noqa: BLE001
        rec.errors.append({"shot": f"update-modal-{theme}", "error": str(exc)[:200]})


def capture_prototypes(repo: Path, out_dir: Path, tag: str = "target") -> dict:
    """Photograph the finalized prototypes with their external fonts blocked.

    The Tailwind Play CDN is served from the local cache (the very same script), so the
    Target column shows the styled prototype instead of an unstyled offline rendering.
    """
    from qa_visual import shots as qshots
    from playwright.sync_api import sync_playwright

    proto_dir = repo / "docs" / "design" / "prototype"
    files = {
        "providers": "04-providers/providers.html",
        "observability": "05-observability/observability.html",
        "settings": "06-settings/settings.html",
    }
    shots = {}
    missing = []
    out_dir.mkdir(parents=True, exist_ok=True)
    tailwind = qshots._prewarm_tailwind()

    def _route(route):
        url = route.request.url
        if qconfig_host() in url:
            body = tailwind.get(url)
            if body:
                route.fulfill(status=200, content_type="application/javascript", body=body)
            else:
                route.continue_()
            return
        if "fonts.googleapis.com" in url or "fonts.gstatic.com" in url:
            route.abort()
            return
        route.continue_()

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, channel=os.environ.get("QA_BROWSER_CHANNEL", "chrome"))
        try:
            for key, rel in files.items():
                path = proto_dir / rel
                if not path.is_file():
                    missing.append({"proto": rel})
                    continue
                ctx = browser.new_context(viewport={"width": DESKTOP[0], "height": DESKTOP[1]},
                                          device_scale_factor=1)
                page = ctx.new_page()
                page.route("**/*", _route)
                try:
                    page.goto(path.as_uri(), wait_until="load", timeout=30000)
                    try:
                        page.wait_for_function("() => typeof window.tailwind !== 'undefined'", timeout=15000)
                    except Exception:
                        pass
                    page.wait_for_timeout(1200)
                    name = f"{tag}-{key}.png"
                    page.screenshot(path=str(out_dir / name))
                    shots[f"{key}"] = str(out_dir / name)
                finally:
                    ctx.close()
        finally:
            browser.close()
    return {"shots": shots, "missing": missing, "tag": tag}


def qconfig_host():
    from qa_visual import config as qconfig
    return qconfig.TW_CDN_HOST


# ── the three-image pairs ──────────────────────────────────────────────────────
# Every row: the light/dark page shots, the close-ups the exam names (§4 / §6) and
# the scope of this round's change. `before` comes from the pre-change build
# (922d93c) or from the archived `before-run` folder, `proto` from the finalized
# prototype and `real` from the HEAD build.
PAIR_ROWS = [
    # key,               label,                                    target prototype
    ("page-providers", "模型供应商 1280×800", "providers"),
    ("page-observability", "观测 1280×800", "observability"),
    ("page-settings", "全局设置 1280×800", "settings"),
    ("page-roles", "角色与队列 1280×800", ""),
    ("page-clients", "上游接入 1280×800", ""),
    ("topbar-tools", "顶栏右侧工具组（更新·账号打码·EN·☀）", ""),
    ("topbar-window", "顶栏窗口按钮组（— □ ×）", ""),
    ("providers-card-above-divider", "供应商卡（已登录·分隔线上）", ""),
    ("providers-card-below-divider", "供应商卡（已登录·分隔线下）", ""),
    ("providers-signedout-card", "未登录紧凑卡（方案 A）", ""),
    ("providers-account-row", "外层卡片账号圆标行（主/备1 拖拽）", ""),
    ("detail-acc-row", "CLI 详情弹窗账号行（≡ / 主·备1 / 开关 / 删除）", ""),
    ("obs-first-card", "观测首卡（有效总消耗 + 入 · 出 · 缓）", ""),
    ("obs-hub", "三盒链路中枢（中盒 Logo + A.stand + 回环地址 + 策略胶囊）", ""),
    ("settings-basis", "设置页 总消耗统计口径切换 + 倍率", ""),
    ("pricing-table", "模型单价表（三级展开）", ""),
    ("picker-left", "模型选择器弹层左列（滚到底）", ""),
    ("picker-right", "模型选择器弹层右列分组头（主/备1）", ""),
    ("upstream-icon", "上游客户端图标头像（自注册 <img> / 内置 SVG 回退）", ""),
    ("sidebar-quota-tip", "侧栏底栏额度悬停气泡", ""),
    ("update-modal", "检查更新弹窗（只对可升级条目出『升级』）", ""),
    ("tray", "托盘浮窗 360×520", ""),
    ("tray-bottom", "托盘浮窗底部（内容自适应，无大块空白）", ""),
]

SCOPES = {
    "page-providers": "队列在用 / 已登录 3 列上下两段 + 居中圆点分隔线 / 未登录方案 A 紧凑卡 / API 渠道单行堆叠；外层卡片账号圆标 Pointer 横向拖拽；主·备1·备2",
    "page-observability": "去副标题行；首卡 有效总消耗/总消耗 + 入·出·缓；三盒链路；统计设置跳转",
    "page-settings": "观测与统计 更名 + 顶部 总消耗统计口径 二选一",
    "page-roles": "策略胶囊与队列行 Pointer 拖拽",
    "page-clients": "上游自注册上报 clientName/clientIcon 后展示专属品牌名与图标",
    "topbar-tools": "38px 单行顶栏右侧工具组",
    "topbar-window": "38px 单行顶栏窗口按钮组",
    "providers-card-above-divider": "已登录区分隔线上方的卡",
    "providers-card-below-divider": "已登录区分隔线下方的卡",
    "providers-signedout-card": "未登录方案 A 紧凑卡",
    "providers-account-row": "外层卡片账号圆标（Pointer 横向拖拽）",
    "detail-acc-row": "详情弹窗账号行 ≡ 拖拽 + 主/备1/备2 + 已登录绿点",
    "obs-first-card": "观测首卡口径与入·出·缓拆解",
    "obs-hub": "§6 三盒链路中盒",
    "settings-basis": "总消耗统计口径二选一 + 倍率",
    "pricing-table": "模型单价表",
    "picker-left": "§6 弹层左列限高滚动",
    "picker-right": "§6 右列分组头只显示 主/备1/备2",
    "upstream-icon": "§6 自注册图标 <img> 与 SVG 回退",
    "sidebar-quota-tip": "气泡左边缘不被侧栏裁切",
    "update-modal": "只对 hasUpdate || inAppUpgradable 出『升级』",
    "tray": "托盘浮窗 360×520 内容自适应",
    "tray-bottom": "托盘底部无大块空白",
}

# The archived `before-run` folder (gitSha e93b6d3) as the Before source of the
# rows the pre-change build cannot produce (it was captured with the same browser
# and the same viewport).
LEGACY_BEFORE = {
    "page-providers": "stub-providers.png",
    "page-observability": "z4-observability-full.png",
    "page-settings": "z5-settings-full.png",
    "page-roles": "z2-roles-full.png",
    "page-clients": "stub-upstreams.png",
    "topbar-tools": "",
    "topbar-window": "",
    "providers-card-above-divider": "z3-card.png",
    "providers-card-below-divider": "",
    "providers-signedout-card": "",
    "providers-account-row": "z3-card.png",
    "detail-acc-row": "z3-detail-acc-row.png",
    "obs-first-card": "",
    "obs-hub": "z4-chain.png",
    "settings-basis": "",
    "pricing-table": "z5-pricing-table.png",
    "picker-left": "",
    "picker-right": "",
    "upstream-icon": "",
    "sidebar-quota-tip": "z1-sidebar-foot.png",
    "update-modal": "",
    "tray": "z1-tray-real.png",
    "tray-bottom": "z1-tray-real.png",
}


def _load_manifest(path):
    if not path:
        return {"shots": {}}
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return {"shots": {}}


def build_pairs(out_dir: Path, before_manifest: str, after_manifest: str,
                target_manifest: str, legacy_before: str, theme: str) -> list:
    """Build the pairs.json rows for one theme."""
    before = _load_manifest(before_manifest).get("shots", {})
    after = _load_manifest(after_manifest).get("shots", {})
    target = _load_manifest(target_manifest).get("shots", {})
    legacy = Path(legacy_before) if legacy_before else None
    rows = []
    for key, label, proto_key in PAIR_ROWS:
        real = after.get(f"{key}-{theme}") or ""
        bef = before.get(f"{key}-{theme}") or ""
        if not bef and legacy and LEGACY_BEFORE.get(key):
            candidate = legacy / LEGACY_BEFORE[key]
            if candidate.is_file():
                bef = str(candidate)
        proto = target.get(proto_key) if proto_key else ""
        rows.append({
            "label": f"{label}（{'浅色' if theme == 'light' else '深色'}）",
            "before": bef,
            "proto": proto or "",
            "real": real,
            "scope": SCOPES.get(key, ""),
        })
    return rows


def run_contact_sheet(pairs_path: Path, out_png: Path, script: Path, node_path: str = "") -> int:
    """Run the shared contact_sheet.mjs (3-column Before | Target | After)."""
    env = dict(os.environ)
    if node_path:
        env["NODE_PATH"] = node_path
    proc = subprocess.run(["node", str(script), str(pairs_path), str(out_png)],
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          env=env, timeout=180)
    sys.stdout.write(proc.stdout or "")
    sys.stderr.write(proc.stderr or "")
    return proc.returncode


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=str(REPO_DEFAULT))
    parser.add_argument("--out", required=True)
    parser.add_argument("--tag", default="after")
    parser.add_argument("--prototypes", action="store_true")
    parser.add_argument("--no-build", action="store_true")
    parser.add_argument("--manifest", default="")
    parser.add_argument("--pairs", action="store_true")
    parser.add_argument("--before-manifest", default="")
    parser.add_argument("--after-manifest", default="")
    parser.add_argument("--target-manifest", default="")
    parser.add_argument("--legacy-before", default="")
    parser.add_argument("--theme", default="light")
    parser.add_argument("--sheet-script", default=os.environ.get("QA_SHEET_SCRIPT", ""))
    parser.add_argument("--node-path", default=os.environ.get("QA_NODE_PATH", ""))
    parser.add_argument("--sheet-name", default="contact-sheet.png")
    args = parser.parse_args()
    repo = Path(args.repo).resolve()
    out_dir = Path(args.out).resolve()
    if args.pairs:
        out_dir.mkdir(parents=True, exist_ok=True)
        rows = build_pairs(out_dir, args.before_manifest, args.after_manifest,
                           args.target_manifest, args.legacy_before, args.theme)
        pairs_path = out_dir / f"pairs-{args.theme}.json"
        pairs_path.write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
        if args.theme == "light":
            # The deliverable is `pairs.json` (the light sheet); the dark rows keep
            # their own file next to it.
            (out_dir / "pairs.json").write_text(
                json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
        if not args.sheet_script:
            print("[pairs] --sheet-script / QA_SHEET_SCRIPT not set; skipping contact sheet render.")
            return 0
        code = run_contact_sheet(pairs_path, out_dir / args.sheet_name,
                                 Path(args.sheet_script), args.node_path)
        print(f"PAIRS {pairs_path} rows={len(rows)} sheet_exit={code}")
        sys.exit(code)
    if not args.no_build:
        build_dist(repo)
    # The prototype capture always tags its files `target-*`; its manifest must be
    # named after the same tag, otherwise `--target-manifest target-manifest.json`
    # silently resolves to an empty manifest and the Target column of the contact
    # sheet comes out blank.
    if args.prototypes:
        result = capture_prototypes(repo, out_dir)
        default_manifest = out_dir / "target-manifest.json"
    else:
        result = capture(repo, out_dir, args.tag)
        default_manifest = out_dir / f"{args.tag}-manifest.json"
    manifest = Path(args.manifest) if args.manifest else default_manifest
    manifest.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
