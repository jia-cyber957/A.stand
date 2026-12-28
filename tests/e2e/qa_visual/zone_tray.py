"""#31 — the 360x520 tray popover + the zero-cost running job (verbatim extract)."""
import json
import re
import shutil
import subprocess
import time

from .config import OUT_DIR, PROTO_FILES
from .fixtures import api, mcp_ask
from .geometry import geometry_issues
from .pages import new_page
from .shots import shoot_prototype, snap
from .state import check, track

def start_running_job(paths, base, token):
    node_exe = shutil.which("node") or "node"
    engine_id = "qa-visual-sleep"
    sleeper = 'const fs=require("node:fs");try{fs.appendFileSync(process.argv[1],process.pid+"\\n")}catch(e){};setTimeout(()=>{},600000)'
    api(base, token, "/api/cli-engines", "POST", {
        "id": engine_id, "name": "QA Visual Sleep", "protocol": "headless",
        "command": node_exe, "args": ["-e", sleeper, str(paths["pidFile"])],
    })
    model_id = f"cli:{engine_id}:qa-sleep-model"
    queued = False
    # Pool-A #50 default-deny: the custom sleep engine (and agy/grok/amp) can never
    # enter the Oracle queue — it now heads the Hephaestus (writer) queue, which
    # keeps the four live quota engines queued so the tray still renders all four
    # cells while the sleep engine owns the primary slot and receives the dispatch.
    # The Oracle queue keeps only its verified read-only engine (codex).
    hepha_queue = [model_id, "qa-quota-agy", "qa-quota-grok", "qa-quota-amp", "cli:codex:gpt-5-codex"]
    for _ in range(20):
        api(base, token, "/api/settings", "POST", {"enabled": True, "maxConcurrency": 4,
            "roles": {"oracle": {"queue": ["qa-quota-codex"]}, "hephaestus": {"queue": hepha_queue}}})
        queued = (api(base, token, "/api/settings").get("settings", {}).get("roles", {}).get("hephaestus", {}).get("queue") or [""])[0] == model_id
        if queued:
            break
        time.sleep(0.4)
    if not queued:
        raise RuntimeError("role queue never accepted the zero-cost sleep engine")
    client = api(base, token, "/api/clients", "POST", {"label": "QA Visual Upstream", "iconKey": "codex"})
    paths["proj"].mkdir(parents=True, exist_ok=True)
    res = mcp_ask(base, client["token"], {"role": "hephaestus", "cwd": str(paths["proj"]),
        "prompt": "QA visual running task", "title": "QA 视觉运行中任务", "slot": "qa-visual", "waitSec": 0})
    text = "\n".join(c.get("text", "") for c in res.get("content", []))
    if res.get("isError") or not re.search(r"job_[0-9a-f]{8}", text):
        raise RuntimeError(f"running job launch failed: {text[:300]}")
    for _ in range(60):
        if api(base, token, "/api/state").get("activeJobs"):
            return
        time.sleep(0.25)
    raise RuntimeError("state.activeJobs never reported the zero-cost running task")


def zone1_tray(browser, base, token, running_ready):
    track["page"] = "zone1:tray"
    ctx, tray = new_page(browser, 360, 520)
    try:
        tray.goto(f"{base}/?uiToken={token}&view=tray-popover", wait_until="domcontentloaded", timeout=20000)
        tray.wait_for_selector(".tray-popover", timeout=20000)
        tray.wait_for_selector(".tray-quota-grid .tray-quota-cell", timeout=15000)
        if running_ready:
            tray.wait_for_selector(".tray-task", timeout=15000)
        tray.wait_for_timeout(450)
        info = tray.evaluate("""(() => {
          const root = document.querySelector('.tray-popover');
          const rootR = root.getBoundingClientRect();
          const cells = [...root.querySelectorAll('.tray-quota-grid .tray-quota-cell')];
          const foot = root.querySelector('.tray-foot');
          const openBtn = root.querySelector('[data-action="tray-open-console"]');
          const quitBtn = root.querySelector('[data-action="tray-quit"]');
          const sw = root.querySelector('[data-action="tray-toggle-master"]');
          const tasks = [...root.querySelectorAll('.tray-task')];
          const cs = (el) => el ? getComputedStyle(el) : null;
          return {
            text: root.innerText,
            cells: cells.length,
            modes: [...root.querySelectorAll('.tray-quota-cell .qw')].map((e) => e.dataset.qwMode).sort(),
            borders: cells.map((c) => cs(c).borderTopWidth),
            master: !!sw,
            switchRight: sw ? Math.round(rootR.right - sw.getBoundingClientRect().right) : -1,
            footLeft: openBtn ? Math.round(openBtn.getBoundingClientRect().left - rootR.left) : -1,
            footRight: quitBtn ? Math.round(rootR.right - quitBtn.getBoundingClientRect().right) : -1,
            footWidth: foot ? Math.round(foot.getBoundingClientRect().width) : 0,
            runningTitle: /运行中任务 \\(\\d+\\)/.test(root.innerText),
            tasks: tasks.length,
            taskTexts: tasks.map((t) => t.innerText.replace(/\\s+/g, ' ').trim()),
            taskTimes: tasks.map((t) => t.querySelector('.tray-task-time')?.textContent.trim() || ''),
            leaksIp: /127\\.0\\.0\\.1:/.test(root.innerText),
            width: Math.round(rootR.width), height: Math.round(rootR.height),
            openConsole: !!openBtn, quit: !!quitBtn,
          };
        })()""")
        check("Z1.8", "托盘浮窗 360×520：4 格额度（各 1px 边框）+ 全局调度右对齐 + 底部左右两端对齐 + 无网关 IP",
              info["cells"] == 4 and all(b == "1px" for b in info["borders"]) and info["master"]
              and info["switchRight"] <= 16 and info["footLeft"] <= 16 and info["footRight"] <= 16
              and info["footWidth"] > 250 and info["openConsole"] and info["quit"] and not info["leaksIp"],
              json.dumps({k: info[k] for k in ("borders", "switchRight", "footLeft", "footRight", "footWidth")}, ensure_ascii=False))
        check("Z1.9", "托盘渲染『运行中任务 (N)』紧凑任务行（角色·短标题·引擎·耗时，最多 3 条）",
              info["runningTitle"] and info["tasks"] >= (1 if running_ready else 0) and info["tasks"] <= 3
              and all(info["taskTimes"]),
              json.dumps({"tasks": info["tasks"], "texts": info["taskTexts"], "times": info["taskTimes"]}, ensure_ascii=False)[:700])
        geom_tray, raw, precise = geometry_issues(tray)
        check("Z1.10", "托盘 360×520 几何 0 问题（geom_probe + 逐行文本重叠）", not geom_tray,
              json.dumps({"confirmed": geom_tray[:4], "raw": raw[:4], "precise": precise[:4]}, ensure_ascii=False)[:800])
        tray_real = snap(tray, "z1-tray-real.png")

        # 打开控制台 in a plain browser preview must drop `view` and land on the console shell.
        tray.click('[data-action="tray-open-console"]')
        tray.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=15000)
        console_url = tray.url
        check("Z1.11", "托盘『打开控制台』在浏览器预览中回退为去 view 的控制台地址",
              "view=tray-popover" not in console_url, console_url[:160])

        # Browser preview cannot terminate the native shell or POST a half-exit to the daemon.
        tray.goto(f"{base}/?uiToken={token}&view=tray-popover", wait_until="domcontentloaded", timeout=20000)
        tray.wait_for_selector('[data-action="tray-quit"]', timeout=10000)
        quit_posts = []
        tray.on("request", lambda req: quit_posts.append(req.url) if req.method == "POST" and req.url.endswith("/api/quit") else None)
        tray.click('[data-action="tray-quit"]')
        tray.wait_for_selector(".tray-hint", timeout=12000)
        quit_hint = tray.inner_text(".tray-hint")
        check("Z1.12", "浏览器预览提示使用桌面托盘退出，不调用 /api/quit",
              "退出" in quit_hint and "浏览器预览" in quit_hint and not quit_posts,
              quit_hint[:200])
    finally:
        ctx.close()
    tray_proto, ready = shoot_prototype(browser, PROTO_FILES["tray"], "z1-tray-proto.png", 360, 520)
    return {"tray_real": tray_real, "tray_proto": tray_proto, "cdn": ready}
