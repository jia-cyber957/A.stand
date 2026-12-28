"""Offline CLI fixtures, the isolated daemon and the HTTP/MCP helpers.

The daemon always runs on a throwaway `--data-dir` with a throwaway HOME, a fake
PATH (no real CLI is ever executed) and a blackholed proxy, so the suite can never
touch the developer's real A.stand runtime data and can never spend money.
"""
import json
import os
import shutil
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import config
from .state import daemons

def write_isolated_fixtures(paths):
    home = paths["fakeHome"]
    for d in ["AppData/Roaming", "AppData/Local", ".config", ".local/share", ".codex", ".dsh", ".gemini", ".qwen", ".agy"]:
        (home / d).mkdir(parents=True, exist_ok=True)
    (home / ".agy" / "auth.json").write_text(json.dumps({
        "access_token": "qa-agy-access-token", "refresh_token": "qa-agy-refresh-token",
        "email": "qa-agy@example.com", "expiry": "2099-01-01T00:00:00.000Z",
    }), encoding="utf-8")
    bin_dir = paths["fakeBin"]
    bin_dir.mkdir(parents=True, exist_ok=True)
    node_exe = shutil.which("node") or "node"

    def stub(name, body):
        script = bin_dir / f"{name}.cjs"
        script.write_text(body, encoding="utf-8")
        (bin_dir / f"{name}.cmd").write_text(f'@echo off\r\n"{node_exe}" "{script}" %*\r\n', encoding="utf-8")

    stub("agy", """
const args = process.argv.slice(2);
const version = "agy 1.5.1-qa";
if (args.includes("--version") || args.includes("-v")) { process.stdout.write(version + "\\n"); process.exit(0); }
if (args.some((a) => String(a).includes("/usage"))) {
  const now = Date.now();
  process.stdout.write(JSON.stringify({
    usage: { total_tokens: 0 },
    command: { data: { groups: [
      { label: "5h", buckets: [{ label: "5h", remaining_fraction: 0.82, reset_time: new Date(now + 3 * 3600e3).toISOString() }] },
      { label: "Weekly", buckets: [{ label: "Weekly", remaining_fraction: 0.64, reset_time: new Date(now + 5 * 86400e3).toISOString() }] },
    ] } },
  }));
  process.exit(0);
}
process.stdout.write(version + "\\n");
""")
    stub("grok", """
const args = process.argv.slice(2);
if (args.includes("usage")) {
  process.stdout.write(JSON.stringify({ plan: "QA Plan", usedPercent: 40, resetsAt: new Date(Date.now() + 2 * 3600e3).toISOString() }));
  process.exit(0);
}
process.stdout.write("grok 1.0.0-qa\\n");
""")
    stub("amp", """
const args = process.argv.slice(2);
if (args.includes("usage")) {
  process.stdout.write("Signed in as qa@example.com\\nIndividual credits: $42.80 remaining\\n");
  process.exit(0);
}
process.stdout.write("amp 1.0.0-qa\\n");
""")
    stub("codex", """
const args = process.argv.slice(2);
if (args.includes("--version")) process.stdout.write("codex-cli 0.0.0-qa\\n");
else if (args.includes("login")) process.stdout.write("Open https://example.com/qa-codex-login to continue\\n");
else process.exit(0);
""")
    # ── #29～#36 exam fixture: the provider page must render FOUR zones at once.
    # copilot  → 已登录 · 有额度 (signed in, live quota snapshot, NOT in the role queue)
    # Test the real SDK framing, not a gh private HTTP endpoint.
    stub("copilot", r"""
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { process.stdout.write("copilot 1.0.0-qa\n"); process.exit(0); }
if (!args.includes("--stdio")) process.exit(1);
process.stdin.on("data", buffer => {
  const msg = JSON.parse(String(buffer).split("\r\n\r\n")[1]);
  if (!["connect", "account.getQuota"].includes(msg.method)) process.exit(2);
  const result = msg.method === "connect" ? {protocolVersion: 3} :
    {quotaSnapshots:{premium_interactions:{remainingPercentage:62,entitlementRequests:300,usedRequests:114,resetDate:"2099-01-01T00:00:00Z"}}};
  const body = JSON.stringify({jsonrpc:"2.0",id:msg.id,result});
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
});
""")
    # opencode → 已登录 · 无额度 (no sign-in needed, the free tier works)
    stub("opencode", """
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { process.stdout.write("opencode 1.0.0-qa\\n"); process.exit(0); }
process.exit(1);
""")
    # gemini → 未登录 (installed, but the account probe finds no credentials)
    stub("gemini", """
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { process.stdout.write("gemini 1.0.0-qa\\n"); process.exit(0); }
process.exit(1);
""")


def isolated_env(paths):
    env = dict(os.environ)
    for key in config.STRIPPED_ENV:
        env.pop(key, None)
    home = str(paths["fakeHome"])
    env.update({
        "HOME": home, "USERPROFILE": home,
        "APPDATA": str(paths["fakeHome"] / "AppData" / "Roaming"),
        "LOCALAPPDATA": str(paths["fakeHome"] / "AppData" / "Local"),
        "CODEX_HOME": str(paths["fakeHome"] / ".codex"),
        "DSH_HOME": str(paths["fakeHome"] / ".dsh"),
        "XDG_CONFIG_HOME": str(paths["fakeHome"] / ".config"),
        "XDG_DATA_HOME": str(paths["fakeHome"] / ".local" / "share"),
        "GEMINI_CLI_HOME": str(paths["fakeHome"] / ".gemini"),
        "QWEN_CODE_HOME": str(paths["fakeHome"] / ".qwen"),
        "HTTP_PROXY": "http://127.0.0.1:1", "HTTPS_PROXY": "http://127.0.0.1:1",
        "NO_PROXY": "127.0.0.1,localhost", "http_proxy": "http://127.0.0.1:1",
        "https_proxy": "http://127.0.0.1:1", "no_proxy": "127.0.0.1,localhost",
        "NODE_USE_ENV_PROXY": "1",
        # Fixture credential for the fake Copilot SDK stub.
        # It is a made-up token for a local stub, never a real GitHub credential.
        "GH_TOKEN": "qa-fixture-token-not-a-real-credential",
    })
    system_root = os.environ.get("SystemRoot") or os.environ.get("windir") or ""
    dirs = [str(paths["fakeBin"]), str(Path(shutil.which("node") or "node").parent)]
    if system_root:
        dirs += [str(Path(system_root) / "System32"), str(Path(system_root) / "WindowsPowerShell" / "v1.0")]
    env["PATH"] = os.pathsep.join(d for d in dirs if d)
    return env


def start_daemon(paths, data_dir):
    node_exe = shutil.which("node") or "node"
    proc = subprocess.Popen(
        [node_exe, str(config.DAEMON), "--port", "0", "--data-dir", str(data_dir), "--print-ready"],
        env=isolated_env(paths), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    daemons.append(proc)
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
    out = (proc.stdout.read() or b"").decode("utf-8", "replace") if proc.stdout else ""
    err = (proc.stderr.read() or b"").decode("utf-8", "replace") if proc.stderr else ""
    raise RuntimeError(f"daemon failed to start:\n{(out + err)[-1500:]}")


def api(base, token, path, method="GET", body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(base + path, data=data, method=method)
    req.add_header("Accept", "application/json")
    req.add_header("X-Astand-UI-Token", token)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return json.loads(res.read().decode("utf-8") or "null")
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"{method} {path} -> {exc.code} {exc.read().decode('utf-8', 'replace')[:300]}")


def mcp_post(base, token, payload, session_id=None):
    req = urllib.request.Request(base + "/mcp", data=json.dumps(payload).encode("utf-8"), method="POST")
    for k, v in {
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
        "Authorization": f"Bearer {token}", "mcp-protocol-version": "2025-06-18",
    }.items():
        req.add_header(k, v)
    if session_id:
        req.add_header("mcp-session-id", session_id)
    with urllib.request.urlopen(req, timeout=30) as res:
        return res.headers.get("mcp-session-id") or session_id, res.read().decode("utf-8")


def mcp_ask(base, token, args):
    session, _ = mcp_post(base, token, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "qa-visual", "version": "1.0.0"}}})
    mcp_post(base, token, {"jsonrpc": "2.0", "method": "notifications/initialized"}, session)
    _, text = mcp_post(base, token, {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
        "name": "agent_relay_ask", "arguments": args}}, session)
    data = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
    rpc = json.loads(data[-1] if data else text)
    if rpc.get("error"):
        raise RuntimeError(f"mcp error: {rpc['error']}")
    return rpc.get("result") or {}

