# A.stand v2 — AI Agent Installation & Onboarding Playbook

> **Audience:** AI agents (Antigravity, Claude Code, Cursor, Codex, Windsurf, or any MCP-capable coding agent) asked by a user to install, connect, configure, or troubleshoot **A.stand v2**.
>
> **Golden Rule:** Never silently install global packages, upgrade system Node.js, mutate external CLI configuration, invent tokens, or enable autonomous delegation without explaining the option and getting the user's confirmation first.
>
> **中文提示：** 本手册是给 AI Agent 执行的可运行剧本。先只读探测环境，再构建/启动，接入 MCP，落位规则与 Skill，最后让用户确认供应商与队列。任何全局安装、升级 Node、改写用户配置的动作都必须先征得用户同意。

---

## Project facts you can rely on

- **Product:** A.stand v2 — one resident desktop console plus a local HTTP daemon that brokers persistent, isolated subagents for any MCP host.
- **Daemon endpoint:** `http://127.0.0.1:3426` (loopback only; default port `3426`; supports `--port 0` for ephemeral test ports and `--data-dir` / `ASTAND_DATA_DIR` for isolated data directories).
- **MCP endpoint:** `http://127.0.0.1:3426/mcp` (Streamable HTTP, per-upstream bearer token).
- **stdio fallback:** `dist/stdio-bridge.mjs` (a client-side proxy; it never stops the daemon).
- **MCP tools (exactly 7: 3 core + 4 controlled management):**
  - Core (3): `agent_relay_ask` (also `mode: "review"` for independent Oracle code review), `agent_relay_poll`, `agent_relay_session`. Standalone review has been folded into `agent_relay_ask`.
  - Controlled management (4): `agent_relay_providers_and_queue`, `agent_relay_pricing`, `agent_relay_extensions`, `agent_relay_plugins`.
  - MCP never installs CLIs, deletes accounts, exposes plugin install/uninstall, or reads plaintext secrets/plugin credentials.
- **Upstream hosts (8 built-in host descriptors):** Antigravity, Cursor, Codex, Claude Code, Windsurf, WorkBuddy, CodeBuddy, OpenCode. Any other MCP host can still connect via HTTP JSON, stdio bridge, or the AI setup prompt.
- **Wake modes (2):** `terminal_doorbell` (Mode A: Antigravity / Claude Code with Async Background Mode ON — async `ask` returns `jobId` + zero-token `wait-job.mjs` doorbell) and `mcp_long_poll` (Mode B: other MCP hosts or async OFF — bounded wait up to 120s or `waitSec: 0` + `agent_relay_poll`; no automatic background wakeup promised).
- **Roles:** `oracle` (白泽) and `hephaestus` (祝融) both default to `workspace-write` with a per-directory write mutex; explicit `sandbox: "read-only"` is available for strict read-only runs.
- **Supported downstream CLIs (21 official presets + extensible):** 3 built-in engines (Codex CLI `app-server`, Claude Code `stream-json`, DeepSeek Harness `dsh` ACP) and 18 official presets: OpenCode, Qoder (`qoder-cn`), Qoder Global, MiniMax Code, Kimi Code, JetBrains Junie, AWS Kiro CLI, Huawei Cloud CodeArts (headless), CodeBuddy CLI, Qwen Code, Gemini CLI, Cursor CLI, Doubao CLI, Google Antigravity CLI (`agy acp`, ACP via the universal ACP driver), GitHub Copilot CLI, Amp CLI (headless), Grok CLI, and Xiaomi MiMo CLI. Protocol totals: 1 `app-server`, 1 `stream-json`, 17 ACP, 2 `headless`. Plus custom ACP/headless CLI descriptors and OpenAI-compatible API channels.
- **Build note:** v2 uses `npm run build` and connects over `/mcp` or `dist/stdio-bridge.mjs`; retired legacy plugin install/uninstall npm scripts are gone.
- **Runtime:** Node.js `>= 20`; Node.js `>= 24.9.0` when using DeepSeek Harness (`dsh`) with API-key/proxy models.
- **License:** Apache License 2.0.
- **Security invariants:** loopback-only bind; secrets in private `secrets.json` (`0600`) and local encrypted plugin vault; zero downstream CLI runtime config mutation during execution; master hard switch default OFF.

---

## Step 1: Read-only environment probe

Do not write anything yet. Collect facts and report them to the user.

```bash
node -v
npm -v
git --version
```

Check whether an A.stand daemon is already running:

```bash
curl -s http://127.0.0.1:3426/api/health
```

- HTTP 200 with `{"ok":true,...}` means a daemon is alive.
- Also check `%USERPROFILE%\.astand\daemon.json` (Windows) or `~/.astand/daemon.json` (macOS/Linux) for `port`, `mcpUrl`, `uiToken`, and `pid`.
- A healthy existing daemon on the same data directory must be **reused**, not killed or duplicated.

Detect installed CLIs (missing ones are fine; do not install anything yet):

```bash
codex --version
claude --version
dsh --version
agy --version
opencode --version
qoderclicn --version
qodercli --version
mcode --version
kimi --version
junie --version
kiro-cli --version
codearts --version
codebuddy --version
qwen --version
gemini --version
cursor-agent --version
doubao --version
copilot --version
amp --version
grok --version
mimo --version
```

**Important `dsh` check:** DeepSeek Harness requires Node.js `>= 24.9.0`. On Node 20/22, `dsh --version` may exit 0 while printing nothing. If the user wants API-key / proxy models through `dsh` and Node is too old, present two choices and wait:

1. Upgrade system Node.js to Node 24 LTS (recommended).
2. Keep system Node untouched and point A.stand at a portable Node 24 runtime (for example via `AGENT_RELAY_DSH_NODE`).

**Report format (keep it short):** Node version, npm version, whether A.stand is already running, and which CLIs are present/missing.

---

## Step 2: Clone, build, and launch the resident daemon

Ask the user where to clone the repository. Then use **one** of the launch modes below.

### Mode A — Source daemon (developer-friendly)

```bash
git clone https://github.com/jia-cyber957/A.stand.git
cd A.stand
npm install
npm run build
node dist/daemon.mjs
```

- `npm run build` produces `dist/daemon.mjs`, `dist/stdio-bridge.mjs`, `dist/wait-job.mjs`, and `dist/desktop.html`.
- The daemon serves the console at `http://127.0.0.1:3426`.
- In pure daemon mode, the browser URL needs the UI token: `http://127.0.0.1:3426/?uiToken=<UI_TOKEN>`, where `<UI_TOKEN>` is read from `~/.astand/daemon.json` (or `<ASTAND_DATA_DIR>/daemon.json` when overridden).
- Run the daemon in the background or in a separate terminal. Do **not** leave a foreground dev server attached to the agent session.

### Mode B — Portable Windows desktop bundle (recommended for humans)

```bash
npm run package:desktop
# Output: dist-desktop/A.stand/a-stand.exe
```

`a-stand.exe` is a Tauri 2 tray application. Closing the window hides it; quitting from the tray menu stops the daemon. It opens the console automatically.

### After launch

```bash
curl -s http://127.0.0.1:3426/api/health
```

Do not proceed until the health probe returns `{"ok":true,...}`. If the port is occupied by an unhealthy or unrelated process, stop and report the conflict; do not kill processes blindly.

---

## Step 3: Connect the host MCP client

**Never invent or reuse a token.** The token is generated by A.stand per upstream client. Never share tokens between hosts.

### Option A — AI setup prompt (host-agnostic, default)

1. Open the console (`http://127.0.0.1:3426`).
2. Go to **Upstream Clients** (`已接上游`).
3. Click **Connect upstream** (`+ 接入新上游`).
4. Optionally enter a nickname; leave it blank to auto-detect on first handshake.
5. Click **Generate token & setup prompt**.
6. Click **Copy prompt** (`复制 Prompt`).

Send that prompt to the host AI being connected. It performs all three wiring steps at once: MCP server entry, delegation rules, and the bundled Skill. Also explain adaptive wake modes: doorbell-capable hosts with `asyncBackgroundMode` ON get `terminal_doorbell` (`wait-job.mjs` zero-token doorbell); other MCP hosts use `mcp_long_poll` (bounded wait or `agent_relay_poll` — never promise background auto-wake, and Codex needs the user to send a short follow-up message).

### Option B — Controlled one-click local host setup (8 built-in hosts)

For **Antigravity, Cursor, Codex, Claude Code, Windsurf, WorkBuddy, CodeBuddy, or OpenCode**, the console's **One-click local AI host setup (`本机 AI 宿主一键适配`)** section below the client list offers **Configure / Update / Remove safely / Prompt fallback**:

- Discovery (`GET /api/upstream-hosts`) is strictly read-only.
- Explicit **Configure** (`POST /api/upstream-hosts/:hostId/configure`) writes only the `a-stand` MCP entry, the marked `<!-- a-stand:start -->` rules block, and `skills/a-stand/` (with backups and atomic writes).
- A `conflict` status (foreign endpoint, malformed JSON/TOML, unpaired markers) is never overwritten — use **Prompt fallback** instead and report the conflict to the user.

### Manual wiring — Streamable HTTP

```json
{
  "mcpServers": {
    "a-stand": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:3426/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>",
        "X-Astand-Token": "<YOUR_TOKEN>"
      }
    }
  }
}
```

### Manual wiring — stdio bridge

Use this when the host cannot speak local HTTP MCP, or when localhost triggers an OAuth prompt:

```bash
node dist/stdio-bridge.mjs --url http://127.0.0.1:3426/mcp --token <YOUR_TOKEN>
```

```json
{
  "mcpServers": {
    "a-stand": {
      "command": "node",
      "args": [
        "dist/stdio-bridge.mjs",
        "--url",
        "http://127.0.0.1:3426/mcp",
        "--token",
        "<YOUR_TOKEN>"
      ]
    }
  }
}
```

### Connection rules

- Keep the daemon running; the stdio bridge is only a proxy and exits cleanly when its stdin closes.
- Every upstream has its own token, its own client slot, and its own MCP session attribution. Never share tokens between hosts. Even when multiple windows share one `clientId`, A.stand isolates idempotency keys, `status.activeJobs` ownership, and implicit-job `interrupt`/`steer` scope via per-session `mcpSessionId` (`poll`/`recover`/`ack` also enforce `clientId` ownership).
- The 4 controlled management tools are available when the host loads them: `agent_relay_providers_and_queue` (queue/tier/account writes require `expectedStrategyRevision` from a prior read for optimistic locking), `agent_relay_pricing` (all discovered models' pricing), `agent_relay_extensions` (metadata-only, secret-stripped, disable-only), and `agent_relay_plugins` (`list`/`setEnabled`/`test`/`refresh` only — never plugin install/uninstall or credential export).
- After writing the config, most hosts need an MCP refresh, a client restart, or one more message before the tools appear.
- Once the tools are visible, call `agent_relay_session(action="status")` once to complete the handshake. A reply containing `enabled` and `limits` means success.
- If the host still shows no tools, report the exact client name and version. Do not loop retries.

---

## Step 4: Install the host-level delegation gate and Skill cleanly

The setup prompt already contains these instructions. Follow it rather than improvising.

### 4.1 Delegation gate — `plugin/rules/AGENTS.md`

Read `plugin/rules/AGENTS.md` and merge it into the host's global/user rules file. Wrap it with explicit markers so it can be removed cleanly:

```text
<!-- a-stand:start -->
...contents of plugin/rules/AGENTS.md...
<!-- a-stand:end -->
```

This gate is host-agnostic. It covers:

- Lead Agent as digital twin / tech lead and protection of the expensive main context.
- Claude Code + OMO-style context-protection boundaries.
- Converting user screenshots into exact visual specs before delegating UI work.
- Clean `sessionId` discipline: omit for new tasks, reuse only for the exact same task.
- No substitute subagents: do not route A.stand work to host-native generic subagents.
- Browser restraint: only for major visual/interaction issues.

If the user already has a rules file, **append** the marked block; never overwrite unrelated rules.

### 4.2 Orchestration Skill — `plugin/skills/agent-relay/SKILL.md`

Install it where the host loads local Skills, for example:

```text
<HOST_SKILLS_DIR>/a-stand/SKILL.md
```

The folder name may be `a-stand` or `agent-relay` depending on the host. The Skill is an on-demand playbook for:

- Parallel `oracle` slots.
- True parallel launch: `waitSec: 0` + one `agent_relay_poll(jobIds=[...])`.
- Zero-token async doorbell `wait-job.mjs`.
- Git worktree parallel writers.
- Crash recovery and quota exhaustion handling.

### 4.3 Containment rules

- **Never duplicate unrelated host skills into subagents.** Business/tool Skills stay on the Lead Agent.
- Do not copy the user's other Skills into the `a-stand` Skill folder.
- Do not inject host-only tools or credentials into subagent briefs.
- If the host has no rules or Skills mechanism, skip gracefully and rely on the MCP tool descriptions plus the setup prompt.
- To remove later, use the console's **Copy AI disconnect prompt** (`一键复制 AI 剥离 Prompt`). It removes only the `a-stand` MCP entry, the marked rules block, and the Skill folder.

---

## Step 5: Guide the user through Providers, login, whitelist, and role pairing

**Consent first.** Never run a global package install, upgrade Node, or alter an external CLI config unless the user explicitly approves it. Prefer A.stand's in-app install and login flows, which use the official CLIs in isolated profiles.

### 5.1 Providers page (`模型供应商`) — 3-group layout + API channels

Walk the user through the page's groups:

1. **In queue (`队列在用`):** installed CLIs with a usable account that are referenced by Oracle or Hephaestus queues. DSH channel models mounted into role queues show as a queued-mount count on the DSH card (`含 N 个队列挂载模型`).
2. **Signed in (`已登录`):** usable signed-in (or free-tier `noAuthRequired`, e.g. OpenCode) accounts not currently queued. Cards with live quota readings sit above the `以下已登录 · 无额度接口` divider; cards without a quota API sit below it with honest `none` labels.
3. **Not signed in (`未登录`):** installed CLIs without a usable account, rendered as compact cards with details/login entry. Uninstalled presets are reached via the top-right **Add CLI (`+ 添加 CLI`)** catalog and **Add channel (`+ 添加 API 渠道`)**.
4. **Circular quota marks & shared bottom-left / tray widget:**
   - Four truthful modes only: `dual_ring` and `single_ring` (only from real percentage windows with a denominator), `value_only` (balance/credits without a limit), `none` (unsupported/unsubscribed/unknown — never fabricated bars).
   - Source badges (`原生` / `插件` / `原生+插件`) come from backend fields; Codex supports multi-account rings (`主` / `备1`), and `mcode` / CodeBuddy expose Standard vs Global regions.
   - The bottom-left sidebar widget and Windows tray popover share the same renderer, in-queue account+region dedupe, privacy mask, and theme. Tray shows top 4; sidebar pages by 4.
5. **Single-CLI targeted model refresh (`重新获取模型`):**
   - Inside CLI details (`N 个模型 ›`), calls `POST /api/cli-engines/{engineId}/models/refresh` for **only that engine's active account** and returns an immediate light state snapshot.
   - Truthful statuses: `updated` / `unchanged` / `builtin` succeed; `empty` (previous list kept), `timeout`, `busy`, `login_required`, `unavailable`, `unsupported` (headless), and `superseded` report exact causes instead of silently wiping models.
   - Concurrent manual refreshes join the same account-scoped in-flight probe and prioritize queued background probes in place.
6. **Isolated accounts & API channels:**
   - OAuth / QR sign-in uses official CLIs with isolated profile dirs (`CODEX_HOME`, `DSH_HOME`, `XDG_*`); multi-account pools rotate accounts on confirmed limits.
   - API channels: Base URL + API key + `Fetch Models` (`GET /models`). Keys live only in private `secrets.json` (`0600`); changing origin forces key re-entry. API channel models can be carried by `dsh` or mounted onto an adapted CLI via a process-scoped loopback gateway (`via:引擎:渠道模型` keys).
   - `utf8EnvChecked` drops dead loopback proxies while keeping live proxies.

### 5.2 Model whitelist

In a CLI's details, enable only the models the user wants. An empty whitelist means all discovered models are enabled (an explicit empty queue in a role means zero selected models — do not confuse the two). Do not silently narrow the whitelist. Via MCP `agent_relay_providers_and_queue`, only explicitly user-checked models appear in `models` (`selected: true`); unconfigured-whitelist CLIs appear in `legacyModels` with guidance.

### 5.3 Role pairing presets

When the user asks which models to use, offer these clear presets:

| Preset | Oracle (`白泽`, workspace-write) | Hephaestus (`祝融`, workspace-write) | Why |
|---|---|---|---|
| **Maximum quota saver** | Long-context `dsh` / API model | Same `dsh` / API model, Codex as fallback ② | 95%–99.8% cache makes tool loops cheap; Lead burns near-zero tokens |
| **Balanced quality & cost** (recommended) | Fast/cheap `dsh`, OpenCode, or Qoder slot | Codex (`medium`/`high`) with `dsh` fallback | Parallel research plus top-tier coding precision and automatic failover |
| **Maximum cross-model quality** | Claude Code or Codex (`high`) | Codex (`high`) or Claude Code | Different model families catch each other's blind spots |

### 5.4 Queue, failover, process budget, and resume rules to explain

- **Per-entry concurrency & adaptive budget:** global default concurrency adapts to hardware (`min(cpus, floor(RAM_GB/3))` clamped to `1–12`); `cliConcurrencyLimits` apply per queue model entry, not per whole CLI. Long-lived shells share a dual-lane pool (`business` jobs vs isolated `probe` probes that never evict business slots).
- **Low-memory protection:** `memoryProtectionEnabled` defaults to **OFF (`false`)**. OS memory watermarks (`green`/`yellow`/`red`, 15s samples) defer background probes under yellow/red and block heavy spawns in red; local memory/budget errors (`SYSTEM_MEMORY_PRESSURE`, `PROCESS_BUDGET_BUSY`) never count as model failures or trigger cooldowns. Pure API channels remain usable under memory pressure.
- **`smart` selection & queue failover:** Lead picks a healthy model from the role's queue (T1–T4 tiers apply). Same-model accounts rotate on confirmed hard limits. Fresh non-pinned turns with no side effects may progress down the role queue (`autoFallbackOnLimit`) on model unavailability/pre-execution failure; fixed sessions, side-effecting turns, and Codex native review never cross models.
- **Separate T1–T3 API fallback:** user-preselected tier API fallbacks (`apiFallbacks` T1–T3) are independent of queue progression (`fallbackChain` distinguishes them). Only confirmed quota/limit evidence triggers them — T4, 401 auth failures, manual cooldowns, and plugin estimates never do.
- **Hardened `resumeJobId`:** must match the original role, workspace, and session/conversation checkpoint; effective sandbox is the strictest intersection of checkpoint, explicit `sandbox`, and current global ceiling. Only built-in Codex tightens sandbox via `thread/resume`; other engines reject a needed downgrade **before dispatch** with `unsafe_resume` (`[RESUME_SANDBOX_UNSUPPORTED]`) and preserve the checkpoint. Never bypass `unsafe_resume` with `forceNew` silently — explain it to the user.
- **Versioned ACK receipts:** `agent_relay_session(action="ack", jobId=..., kind="result_ack")` records that the Lead read `outputVersion` (idempotent per version, advances only on newer output) and is **not** user approval; `kind="user_accept"` is separate and first-wins. `recover` / `poll` never consume unread output or restart stopped jobs.
- **Exhaustion & master switch:** `[ALL_ENGINES_EXHAUSTED]` returns a zero-AI, zero-network local handoff brief (goal, completed steps, `git status --short`, output tail). Master switch defaults OFF. Keep it OFF until verification passes, then ask the user before enabling.

### 5.5 Assigning Skills & MCP (`技能与扩展`) and local Plugins (`插件`)

In **Skills & Extensions** (`技能与扩展`), users assign dedicated Skills, non-secret subagent MCP metadata, and prompt templates **per role** (`oracle`, `hephaestus`, or both):

- Import local `SKILL.md` files/folders or create/update templates in the console (or MCP `agent_relay_extensions`, which never exposes secrets and never hard-deletes items).
- Delivery is Prompt-Cache-safe: compiled **once on Turn 1 of a new session** (`≤ 2,000` chars per item, `≤ 6,000` chars total per role), with oversized items automatically falling back to an on-demand path index.
- Two built-in guardrails ship enabled by default (“single-file redline & modularization” and “test anti-cheat”) and can be disabled or edited anytime.

In **Plugins** (`插件`), help the user manage local quota plugins safely:

- Minimalist list shows local-only status (`已启用 X / 共 Y 个 · 仅本地加载`), source badges, status pills (`自动复用 CLI` / `已就绪` / `可选凭据` / `需浏览器授权` / `需配置凭据` / `需允许本地签名` / `未启用`), and enable switches. Imports are local **folder or `.zip`** only; bound folders support one-click directory sync.
- Open a row to use the **management drawer**: prefer OAuth authorization (host stores tokens in the local encrypted vault and injects headers only for `allowedDomains` — plugin workers never touch raw tokens) or enter manual credentials into the local vault. Domain-limited credentials are safer than unrestricted ones.
- Only approve permission dialogs for sources the user trusts: grants are bound to the exact reviewed package `digest` and permission fingerprint; if a folder changes after preview, A.stand refuses install/sync until re-reviewed. Never enter a user's real token into an untrusted local plugin.

---

## Step 6: Verification checklist

Run these checks before declaring success. Use bounded timeouts for long commands; never leave a foreground server or watcher running.

- [ ] `curl -s http://127.0.0.1:3426/api/health` returns `{"ok":true,...}`.
- [ ] The upstream client shows as connected in **Upstream Clients** (green / `已连接`).
- [ ] `agent_relay_session(action="status")` returns `enabled` and `limits`.
- [ ] A no-edits smoke task succeeds in a disposable workspace (Oracle is not a read-only sandbox):

  ```text
  agent_relay_ask(
    role="oracle",
    cwd="<ABSOLUTE_WORKSPACE>",
    prompt="Read-only smoke test: list the top-level files and summarize this project in 5 bullets. Do not modify anything.",
    waitSec=120
  )
  ```

- [ ] `git status --short` in the workspace is unchanged by the Oracle smoke test.
- [ ] Tools list shows exactly the 7 expected MCP tools (`agent_relay_ask`, `agent_relay_poll`, `agent_relay_session`, `agent_relay_providers_and_queue`, `agent_relay_pricing`, `agent_relay_extensions`, `agent_relay_plugins`) and no standalone review tool.
- [ ] Read-only adapter audit `node scripts/check-adapters.mjs` reports 0 hard errors (review its per-CLI notes for uninstalled or uncached engines). Use a 60s command timeout.
- [ ] Optional 7-tool contract test: `node --test scripts/test-mcp-7-tools.mjs` (in-process ephemeral port, 30s watchdog; allow a 60s outer timeout).
- [ ] Optional E2E: `npm run test:v2` passes. Use a timeout of at least 5 minutes.
- [ ] Optional contract check: `npm run check:contracts`.
- [ ] Only after the user approves, turn the master switch ON in **Roles & Queues** (`角色与队列`).

If any check fails, report the exact command, output, and the smallest next action. Do not guess, and do not weaken tests or assertions to force a pass.

---

## Troubleshooting cheat sheet

| Symptom | Root cause | Exact fix |
|---|---|---|
| MCP returns 401 | Wrong token, revoked token, or paused client slot | Regenerate the token in Upstream Clients and resend the setup prompt |
| Host shows no `agent_relay_*` tools | Config written but MCP not reloaded | Refresh MCP, restart the client, or send one more message |
| Port 3426 already in use | Another daemon is running | Check `~/.astand/daemon.json`; reuse the healthy daemon; do not kill blindly |
| `dsh --version` prints nothing, exit 0 | Node.js < 24.9.0 | Upgrade to Node 24 LTS, or use a portable Node 24 runtime |
| Codex quota unavailable | `chatgpt.com` unreachable | Restore network access, then click refresh; do not fabricate values |
| CLI hangs on outbound requests | Dead loopback proxy left by a stopped TUN/VPN | A.stand strips it automatically via `utf8EnvChecked`; verify a live proxy if the issue persists |
| `EPERM` during build/browser tests | `workspace-write` sandbox blocks parent-dir or pipe spawn | Run the build on the host, or ask the user to enable Hephaestus full access |
| Tools work, then stop after a network change | Stale proxy environment in an idle child | A.stand recycles idle processes via `proxyFingerprint`; retry the delegation |
| Want to unbind | Cleanup | Use the console's AI disconnect prompt; never hand-delete unrelated config |
| daemon duplicated after restart | The user started another instance | Let the single-instance guard reuse the live daemon; do not start a second one |
| `unsafe_resume` / `[RESUME_SANDBOX_UNSUPPORTED]` | `resumeJobId` would tighten sandbox on a non-Codex engine (or mismatches role/cwd/session) | Do not bypass silently; start a fresh session with the requested `sandbox` after user confirmation |
| Model refresh reports `empty` / `superseded` | CLI returned no models, or account/config changed mid-probe | Previous list was preserved; verify account sign-in and retry the single-CLI refresh |

---

## Final report to the user

Return a compact handoff:

1. **Summary** — installed/launched, upstream connected, providers configured.
2. **Files touched** — list only the files you actually changed (host MCP config, rules block, Skill folder).
3. **Verification** — health check, handshake, Oracle smoke test, optional test results.
4. **Remaining risks** — unlogged CLIs, unavailable quotas, pending user choices, master-switch state.

Never include raw API keys, bearer tokens, private LAN addresses, or full local user paths in the report.