#!/usr/bin/env python3
"""
Layer-3 visual QA round 2 — 5 core zones + 8-page red-text / geometry sweep.

Real isolated daemon (`--port 0 --data-dir <tmp>`) + real headless system Chrome,
zero paid calls (QA_ALLOW_PAID=0), zero request interception (requests are only observed).

This file is only the launcher: every business domain now lives in its own module
under `tests/e2e/qa_visual/` so no single file exceeds the 800-line hard limit.
The assertion bodies were moved verbatim — no assertion was removed, relaxed or skipped.

Round-2 hardening (first-round Oracle audit):
  * every run gets a brand-new output directory, screenshots are a strict manifest and old
    PNGs can never satisfy it;
  * `geom_probe.js` is still executed, but the pass/fail decision uses a real per-line
    `Range.getClientRects()` text-overlap engine (ancestor visibility + activation scope
    aware), so a closed tooltip or a clipped background row is not reported as painted text;
  * the old `SHOT.1-after-report` and `os._exit` watchdog paths are gone: a supervising
    parent process owns a hard timeout and reaps the whole process tree + every temp dir;
  * interaction acceptance replaces presence-only assertions (sidebar jump, tray running
    task + footer actions, 更多 selection promotes to slot 5, two account segments,
    catalog has no duplicate login, no Codex percentage strip, no legacy quota wall,
    cross-month heatmap, ratio cleared -> null payload + F5 readback, settings order + D11);
  * the run rebuilds dist itself (`node scripts/build.mjs`) and locks every artifact sha, so a
    green run is evidence for the checked-out source and not for whatever dist was on disk;
  * quota circles are asserted at pixel level (every `.qw-circle` has a real size and a visible
    container: border/background for plain, SVG track stroke for ring), not by counting `.qw`;
  * the desensitised real-config copy is re-scanned for plaintext credentials after writing, and a
    synthetic canary payload proves the strip + scan pipeline really strips and really detects;
  * BUILD.1 also fails on a dirty workspace (only the user-staged `docs/PRODUCT.md` is allowed),
    so a green run cannot be attributed to a `gitSha` the run never exercised;

Dual data sets:
  (a) a fixed legacy settings sample + the zero-network 4-state quota CLI stubs used by
      qa_pool_a.mjs (dual_ring / single_ring / value_only / none) + 12 months of telemetry;
  (b) a throwaway desensitised copy of this machine's real settings.json / extensions.json
      (every token/key/secret field stripped); a missing/unreadable sample fails loudly.

Run:  python tests/e2e/qa_visual_5zones.py
"""
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# No .pyc files: the suite asserts a clean worktree (BUILD.1), and a stray
# `__pycache__/` would count as an untracked change.
sys.dont_write_bytecode = True

sys.path.insert(0, str(Path(__file__).resolve().parent))

from qa_visual import config  # noqa: E402
from qa_visual.runner import run_child  # noqa: E402


if __name__ == "__main__":
    if os.environ.get("QA_VISUAL_CHILD") != "1":
        # Parent supervisor: a hard timeout that still reaps Chromium/daemon grandchildren and temp dirs.
        parent_tmp = tempfile.mkdtemp(prefix="astand-qa-visual-root-")
        env = dict(os.environ, QA_VISUAL_CHILD="1", QA_TMP_ROOT=parent_tmp,
                   TMP=str(Path(parent_tmp) / "systmp"), TEMP=str(Path(parent_tmp) / "systmp"),
                   TMPDIR=str(Path(parent_tmp) / "systmp"), PYTHONIOENCODING="utf-8")
        Path(env["TMP"]).mkdir(parents=True, exist_ok=True)
        proc = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), *sys.argv[1:]],
                                env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace")
        try:
            out, _ = proc.communicate(timeout=config.WATCHDOG_MS / 1000.0)
            code = proc.returncode
        except subprocess.TimeoutExpired:
            print(f"QA_WATCHDOG_FIRED after {config.WATCHDOG_MS}ms", file=sys.stderr)
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20000)
            else:
                proc.kill()
            try:
                out = proc.communicate(timeout=10)[0]
            except Exception:
                out = ""
            code = 124
        print(out or "")
        if not config.KEEP_TMP:
            import shutil
            for _ in range(8):
                shutil.rmtree(parent_tmp, ignore_errors=True)
                if not Path(parent_tmp).exists():
                    break
                time.sleep(0.25)
        sys.exit(code)
    else:
        sys.exit(run_child())
