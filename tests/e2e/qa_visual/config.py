"""Shared configuration for the A.stand layer-3 visual QA suite.

Every value here is derived from the checked-out worktree; nothing points at the
developer's real A.stand runtime data (the daemon always runs on a throwaway
`--data-dir` inside a temp tree).
"""
import hashlib
import os
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DAEMON = ROOT / "dist" / "daemon.mjs"
DESKTOP_HTML = ROOT / "dist" / "desktop.html"
DAEMON_SHA = hashlib.sha256(DAEMON.read_bytes()).hexdigest() if DAEMON.is_file() else ""


def _git_sha():
    try:
        out = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"],
                             capture_output=True, text=True, timeout=15)
        return out.stdout.strip() if out.returncode == 0 else ""
    except Exception:
        return ""


GIT_SHA = _git_sha()
PROTO_DIR = ROOT / "docs" / "design" / "prototype"
_GEOM_JS_RAW = os.environ.get("QA_GEOM_PROBE_JS", "").strip()
GEOM_JS_PATH = Path(_GEOM_JS_RAW) if _GEOM_JS_RAW else Path()
REAL_DATA = Path(os.environ.get("QA_REAL_DATA_DIR", str(Path.home() / ".astand")))
OUT_ROOT = Path(os.environ.get(
    "QA_OUT_DIR",
    str(Path.home() / ".astand" / "exams" / "qa-final-fe79a66" / "screenshots")))
RUN_ID = f"run-{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}"
OUT_DIR = OUT_ROOT / RUN_ID
# The run now starts with a real `node scripts/build.mjs` plus the executable Z1.5 pager zone,
# so the default hard timeout is raised from 180s to 420s (still a hard, reaping watchdog).
WATCHDOG_MS = int(os.environ.get("QA_WATCHDOG_MS", "420000"))
HEADLESS = os.environ.get("QA_HEADLESS", "1") != "0"
BROWSER_CHANNEL = os.environ.get("QA_BROWSER_CHANNEL", "chrome")
KEEP_TMP = os.environ.get("QA_KEEP_TMP") == "1"

if os.environ.get("QA_ALLOW_PAID") == "1":
    raise SystemExit("qa_visual_5zones is a zero-cost suite: leave QA_ALLOW_PAID unset.")
if not _GEOM_JS_RAW or not GEOM_JS_PATH.is_file():
    raise SystemExit(f"missing geom probe: {_GEOM_JS_RAW or '<unset>'} (set QA_GEOM_PROBE_JS)")

GEOM_JS = GEOM_JS_PATH.read_text(encoding="utf-8")
GEOM_SHA = hashlib.sha256(GEOM_JS.encode("utf-8")).hexdigest()[:16]
# #29～#36 replaced the old flat prototype files with per-zone directories
# (`04-providers/`, `05-observability/`, `06-settings/`). Keep one resolver so a moved or
# deleted prototype fails loudly (as a FAIL) instead of killing the whole run.
PROTO_FILES = {
    "providers": "04-providers/providers.html",
    "observability": "05-observability/observability.html",
    "settings": "06-settings/settings.html",
    "roles": "02-roles/roles.html",
    "tray": "07-tray/tray.html",
    "provider-detail": "04-providers/provider-detail-modal.html",
}
# The three Windows-style window controls of the 38px topbar (#33). They are single-character
# glyphs, so they are the only legitimate exemption from geom_probe's box-height heuristic.
WINDOW_GLYPHS = {"\u2014", "\u25a1", "\u00d7"}
BUILD_SHA = hashlib.sha256(DESKTOP_HTML.read_bytes()).hexdigest()[:16] if DESKTOP_HTML.is_file() else ""
HARD_GEOM = {"page-overflow-x", "floating-clipped"}
DIST_ARTIFACTS = ["daemon.mjs", "stdio-bridge.mjs", "worker-host.mjs", "wait-job.mjs", "desktop.html"]
BUILD_TIMEOUT_S = int(os.environ.get("QA_BUILD_TIMEOUT_S", "300"))

PAGES = ["clients", "activity", "roles", "extensions", "providers", "observability", "plugins", "settings"]
PAGE_LABEL = {
    "clients": "upstreams", "activity": "activity", "roles": "roles", "extensions": "extensions",
    "providers": "providers", "observability": "observability", "plugins": "plugins", "settings": "settings",
}
PAGE_READY = {
    "clients": '[data-action="open-register"]',
    "activity": ".act-shell",
    "roles": ".role-card.oracle",
    "extensions": '[data-action="ext-import"]',
    "providers": '[data-action="cli-open-catalog"]',
    "observability": ".obs-kpi-grid",
    "plugins": '[data-action="plugin-import"]',
    "settings": "[data-pricing-default]",
}
# The prototypes pull the Tailwind Play CDN from the public internet. The CDN is slow or
# unreachable from CI, so the capture path serves a locally cached copy of the very same
# script through a request route instead of letting the prototype depend on the network.
# Only third-party CDN/font requests are intercepted - never a response of our own backend.
TW_CACHE_DIR = Path(os.environ.get(
    "QA_TAILWIND_CACHE_DIR",
    str(Path.home() / ".astand" / "exams" / "_qa-tmp" / "cache" / "tailwind")))
TW_CDN_HOST = "cdn.tailwindcss.com"
# The Play CDN is a loader script that in turn pulls the pinned runtime bundle; both are
# cached so a prototype render never depends on the network.
TW_CDN_URLS = [
    "https://cdn.tailwindcss.com/?plugins=forms,container-queries",
    "https://cdn.tailwindcss.com/3.4.17?plugins=forms@0.5.10,container-queries@0.1.1",
]
QUOTA_MODELS = [
    {"id": "qa-quota-agy", "name": "QA Agy Quota", "engine": "agy", "modelName": "qa-agy"},
    {"id": "qa-quota-grok", "name": "QA Grok Quota", "engine": "grok", "modelName": "qa-grok"},
    {"id": "qa-quota-amp", "name": "QA Amp Quota", "engine": "amp", "modelName": "qa-amp"},
    {"id": "qa-quota-codex", "name": "QA Codex Quota", "engine": "codex", "modelName": "qa-codex"},
    # opencode owns no quota snapshot, so it stays in the 已登录·无额度 band of the provider
    # page, but it needs one catalog model so the model picker can show its 主 / 备1
    # account segments (§6 flow 7).
    {"id": "qa-quota-opencode", "name": "QA OpenCode Quota", "engine": "opencode", "modelName": "qa-opencode"},
]
STRIPPED_ENV = [
    "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "GH_TOKEN", "GITHUB_TOKEN",
    "ARKCLI_PROFILE", "CODEARTS_CLI_AK", "CODEARTS_CLI_SK", "JUNIE_API_KEY", "JUNIE_AUTH_TOKEN",
    "ASTAND_DESKTOP_SUPERVISED", "ASTAND_INSTALL_KIND", "ASTAND_DATA_DIR", "ASTAND_PORT",
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "CODEX_HOME",
    "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "GEMINI_CLI_HOME", "QWEN_CODE_HOME", "PATH", "Path",
]
FIXED_LEGACY_SETTINGS = {
    "enabled": True,
    "lang": "zh",
    "roles": {"oracle": {"queue": ["cli:codex:gpt-5-codex"], "modelId": "cli:codex:gpt-5-codex"}},
    "models": [{"id": "cli:codex:gpt-5-codex", "name": "GPT (Codex)", "mode": "cli", "engine": "codex", "modelName": "gpt-5-codex", "builtin": True}],
}
