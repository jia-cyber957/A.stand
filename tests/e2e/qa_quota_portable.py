"""Offline packaged-UI smoke; takes a private portable *folder name* under dist-desktop.

Example: python -B tests/e2e/qa_quota_portable.py A.stand-Quota-20261213
Requires the existing qa_visual prerequisites. Never starts a-stand.exe or an agent.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright
from qa_visual import config, fixtures
from qa_visual.pages import goto_console, open_page


def check_hover(browser, base, token, size, mode, selector, out):
    width, height = size
    ctx = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=1)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(type(error).__name__))
    try:
        if mode == "main":
            goto_console(page, base, token)
        else:
            page.goto(f"{base}/?uiToken={token}&view=tray-popover", wait_until="domcontentloaded")
        widget = page.locator(selector).first
        widget.wait_for(state="visible", timeout=9000)
        widget.hover()
        portal = page.locator("#astand-tooltip-portal")
        portal.wait_for(state="visible", timeout=3500)
        page.wait_for_timeout(350)
        text = portal.inner_text()
        rect = portal.bounding_box()
        page.screenshot(path=str(out / f"quota-smoke-{mode}.png"))
        assert "72%" in text and "41%" in text and ("状态栏快照" in text or "Status line" in text)
        assert rect["x"] >= 0 and rect["y"] >= 0
        assert rect["x"] + rect["width"] <= width and rect["y"] + rect["height"] <= height
        assert not errors, errors
        print(mode, "72% / 41%, status line, visible, no JS errors", rect)
    finally:
        ctx.close()


def check_activation(browser, base, token, root, api):
    # The only new plugin here is an inline, no-domain, no-credential fixture in a temp dir.
    source = root / "fixture"
    source.mkdir()
    fixture_id = "quota-ui-fixture"
    (source / "plugin.json").write_text(json.dumps({
        "id": fixture_id, "name": "Quota UI fixture", "version": "1.0.0",
        "author": "A.stand test", "license": "MIT", "entry": "index.mjs",
        "allowedDomains": [], "credentials": [],
    }), encoding="utf-8")
    (source / "index.mjs").write_text(
        'export function quota(){return {engineId:"fixture-ui",windows:[{label:"Weekly",remainingPercent:67}]}}',
        encoding="utf-8",
    )
    preview = api("plugins/preview", "POST", {"path": str(source)})
    api("plugins/install", "POST", {"previewToken": preview["previewToken"], "confirmed": True})
    assert not any(x["pluginId"] == fixture_id for x in api("quotas")["items"])
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    errors = []
    page.on("pageerror", lambda error: errors.append(type(error).__name__))
    try:
        goto_console(page, base, token)
        open_page(page, "plugins")
        toggle = page.locator('[data-action="plugin-toggle"][data-plugin="quota-ui-fixture"]')
        assert toggle.get_attribute("aria-checked") == "false"
        with page.expect_response(lambda r: r.url.endswith("/api/plugins/quota-ui-fixture/enable")) as response:
            toggle.click()
        assert response.value.ok
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            row = next((x for x in api("quotas")["items"] if x["pluginId"] == fixture_id), None)
            if row and row["primaryPct"] == 67 and not row["refreshing"]:
                break
            page.wait_for_timeout(100)
        else:
            raise AssertionError("plugin did not produce a reading after explicit UI activation")
        assert row["source"] == "plugin" and row["advisoryOnly"]
        assert toggle.get_attribute("aria-checked") == "true"
        assert not any(x["pluginId"] == fixture_id for x in api("tray-summary")["quotaItems"])
        assert not errors, errors
        print("PASS: real UI switch -> quota plugin -> advisory 67%, absent from the unqueued tray")
    finally:
        page.close()


def run(root, out, *, bundled):
    home, data, bin_dir = root / "home", root / "data", root / "bin"
    for folder in [home, data, bin_dir]:
        folder.mkdir()
    paths = {"fakeHome": home, "fakeBin": bin_dir}
    (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": "offline-fixture"}}))
    payload = {
        "workspace": "should-not-copy", "context_window": {"used_percentage": 6},
        "rate_limits": {
            "five_hour": {"used_percentage": 28, "resets_at": int(time.time()) + 2400},
            "seven_day": {"used_percentage": 59, "resets_at": int(time.time()) + 84000},
        },
    }
    result = subprocess.run(
        [shutil.which("node"), str(config.DAEMON), "--quota-claude-statusline", "--data-dir", str(data)],
        env=fixtures.isolated_env(paths), input=json.dumps(payload).encode(), capture_output=True, timeout=9,
    )
    assert result.returncode == 0 and not result.stdout and not result.stderr
    assert "should-not-copy" not in (data / "claude-statusline.json").read_text()
    _, base, token = fixtures.start_daemon(paths, data)

    def api(route, *args):
        return fixtures.api(base, token, "/api/" + route, *args)

    def pick(rows):
        return next(row for row in rows if row["engineId"] == "claude-code")

    plugins = api("plugins")["plugins"]
    if bundled:
        assert {p["id"] for p in plugins} == {
            "minimax-credits", "qoder-quota", "workbuddy-quota", "codearts-quota", "doubao-quota"
        }
        assert [p["id"] for p in plugins if p["enabled"]] == ["minimax-credits"]
        print("PASS: five bundled plugins, expected defaults")
    else:
        assert not plugins, "unexpected plugins in the unbundled build"
    api("settings", "POST", {"roles": {
        "oracle": {"queue": []}, "hephaestus": {"queue": ["cli:claude-code:claude-opus-4-6"]},
    }})
    row = pick(api("quotas")["items"])
    assert row == pick(api("tray-summary")["quotaItems"])
    assert (row["primaryPct"], row["secondaryPct"], row["evidence"]) == (72, 41, "status_line")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        try:
            check_hover(browser, base, token, (1280, 800), "main", '.sidebar-quota-cell[data-engine="claude-code"] .qw', out)
            check_hover(browser, base, token, (360, 520), "tray", ".tray-quota-cell .qw-dual_ring", out)
            check_activation(browser, base, token, root, api)
        finally:
            browser.close()
    (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"accountUuid": "another"}}))
    assert pick(api("quotas")["items"])["displayMode"] == "none"
    assert pick(api("tray-summary")["quotaItems"])["displayMode"] == "none"
    print("PASS: switching account drops the old quota on both routes")


def main():
    out = (config.ROOT / "dist-desktop").resolve()
    bundled = sys.argv[1] != "--core"
    daemon = (out / sys.argv[1] / "daemon.mjs").resolve() if bundled else config.DAEMON.resolve()
    if not daemon.is_file() or (bundled and daemon.parent.parent != out):
        raise SystemExit("Expected a packaged daemon under dist-desktop/<name>/")
    config.DAEMON = daemon
    out = Path(os.environ.get("QA_OUT_DIR", str(out)))
    out.mkdir(parents=True, exist_ok=True)
    os.environ.update({"ASTAND_DISABLE_AUTO_QUOTA": "0", "ASTAND_DISABLE_AUTO_UPDATE": "1"})
    for key in tuple(os.environ):
        if any(word in key.upper() for word in (
            "TOKEN", "SECRET", "AUTH", "_KEY", "CLAUDE_", "ASTAND_DATA", "GH_CONFIG", "OPENCODE_",
            "COPILOT_", "GITHUB_", "MMX_", "ARKCLI_", "AGENT_RELAY_", "PLUGIN_DATA", "GOOGLE_",
        )):
            os.environ.pop(key, None)
    original = fixtures.isolated_env

    def offline(paths):
        env = original(paths)
        env.pop("GH_TOKEN", None)  # no fake Copilot here; only the passive Claude path
        return env

    fixtures.isolated_env = offline
    with tempfile.TemporaryDirectory() as folder:
        try:
            run(Path(folder), out, bundled=bundled)
        finally:
            fixtures.isolated_env = original
            for proc in fixtures.daemons:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=6)


if __name__ == "__main__":
    main()
