<p align="center">
  <img src="./plugin/assets/logo.png?v=2" width="112" alt="A.stand" />
</p>

<h1 align="center">A.stand</h1>

<p align="center">
  <strong>Turn 21 official local AI coding CLI presets into persistent, isolated subagents for 8 upstream MCP hosts</strong><br/>
  Windows tray desktop console · local Streamable HTTP daemon on <code>127.0.0.1:3426</code><br/>
  Real Prompt Cache · quota pooling &amp; rotation · adaptive process budget · zero mutation of external CLI runtime configs
</p>

<p align="center">
  <a href="./README.zh-CN.md">中文说明</a> · <a href="./AGENT_INSTALL.md">AI Agent Install Guide</a> · <a href="./docs/ARCHITECTURE.md">Architecture</a> · <a href="./SECURITY.md">Security</a> · <a href="./llms.txt">llms.txt</a>
</p>

<p align="center">
  <a href="https://github.com/jia-cyber957/A.stand/actions/workflows/ci.yml"><img src="https://github.com/jia-cyber957/A.stand/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node >= 20" />
</p>

> **Fastest install: let your AI do it.**
> Paste this into **Antigravity, Claude Code, Cursor, Codex**, or any MCP host:
> ```text
> Read AGENT_INSTALL.md at https://github.com/jia-cyber957/A.stand, install and launch A.stand, connect my current MCP client, and walk me through configuring model providers and priority queues.
> ```
> It follows [AGENT_INSTALL.md](./AGENT_INSTALL.md) step by step: read-only probe, build/launch, MCP wiring, rules and Skill placement, then asks for your confirmation before any sensitive action.

---

## What problem does it solve?

A.stand is **one resident desktop console plus a local HTTP daemon** (loopback only, default `127.0.0.1:3426`). It turns the official AI coding CLIs already installed and signed in on your machine into persistent subagents that **any MCP host** can call:

- **Keeps the Lead context clean**: a subagent may read dozens of files and accumulate 200K+ tokens of tool output inside its own process; the Lead Agent receives only a concise **1–3K summary**, so the main conversation stays crisp and fast.
- **Real cache, never estimated**: follow-ups on the same task reuse the explicit `sessionId` across restarts; measured **95%–99.8% Prompt Cache** hit rates come from genuine upstream billing counters (Codex, DeepSeek, Anthropic, `dsh` projection cache and compressed session logs).
- **Pool and rotate quotas**: free tiers, bundled subscription credits, multiple accounts, and OpenAI-compatible API channels can share priority queues. Quota rings come only from real percentage windows (`dual_ring` / `single_ring`), balances render as `value_only` amounts, and unavailable balances are honestly labeled `none` — never fabricated bars.
- **Unified upstream & downstream adapter contracts**: 8 upstream hosts share one discovery / controlled-setup / wake-mode contract, and 21 preset CLIs (plus custom ACP/headless CLIs and API channels) share one execution / model-catalog / quota-projection contract. A read-only audit (`node scripts/check-adapters.mjs`) checks local evidence without launching CLIs or writing files.
- **Assign Skills & MCP per subagent role**: import local `SKILL.md` files, prompt templates, or non-secret subagent MCP entries in **Skills & Extensions** and mount them independently to **Oracle** (review, can edit files), **Hephaestus** (write), or both — delivered on Turn 1 or via on-demand path index with zero Prompt Cache penalty.
- **Zero mutation of external CLI runtime configs**: when executing jobs, A.stand never edits downstream CLI configuration files such as `~/.codex/config.toml`, `~/.dsh/`, or `~/.claude/`. It drives each CLI with ephemeral launch arguments, isolated profiles, and per-process environment variables. (Upstream host wiring is separate and explicit — see Step 2.)

---

## Screenshots (4K @ 2x HiDPI)

### Model Providers: 3-group layout, shared quota marks, and API channels

![A.stand Model Providers: queue-in-use, signed-in grouped by quota availability, not-signed-in group, API channels, and bottom-left shared quota widget](docs/screenshots/v2-providers.png)

The CLI area groups engines into **In queue (`队列在用`)**, **Signed in (`已登录`)** — split into cards with live quota readings and cards without a quota API above a divider — and **Not signed in (`未登录`)**, with OpenAI-compatible API channels below. Cards use circular 4-mode quota marks, source badges (`Native` / `Plugin`), multi-account slots (`主` / `备1`), and single-CLI model counts that open the CLI detail modal (model whitelist + single-CLI **Refresh models**). The bottom-left sidebar shows the shared queue quota widget.

### Minimalist Plugins list + credential-driven management drawer

![A.stand Plugins: minimalist local plugin list with status pills and open management drawer](docs/screenshots/v2-plugins.png)

Plugins load locally only and feed quota into Providers, the sidebar footer, and the tray popover. The single-row list shows only identity, source badge, status pill, and switch; clicking a row opens a right-hand **management drawer** for OAuth/browser authorization, domain-scoped encrypted credentials, `.info` import, test, and bound-folder sync. Permission grants are bound to the exact reviewed package digest and permission fingerprint.

### Roles & Queues: both roles can write, strategy bar, and tier controls

![A.stand Roles & Queues: strategy bar, Oracle and Hephaestus priority queues with tiers and quotas](docs/screenshots/v2-roles.png)

Pick **Balanced (`均衡主力`)**, **Max quality (`全线顶配`)**, **Free first (`免费优先`)**, or a custom strategy from the strategy bar. Each model row carries T1–T4 tiers, pinned account slots, cooldown display, and its circular quota widget. A clean **3-layer concurrency model** (global `maxConcurrency` + `defaultEntryConcurrency` default `2` + cross-role shared entry overrides) pairs with a bounded FIFO (20) queue and an optional low-memory protection switch (`memoryProtectionEnabled`, default OFF).

### Live Activity: project-grouped tasks, real cache %, privacy mask

![A.stand Live Activity: project-grouped task rail, collapsible tool steps, 97.3% real cache, final Markdown reply and privacy mask](docs/screenshots/v2-activity.png)

The left rail groups jobs objectively by project directory + upstream client. The right stream shows role, model route, real **Prompt Cache %** (from upstream counters, e.g. `97.3%`), collapsible step groups (`Edited N files · Ran N commands`), and the final Markdown answer. The topbar **Mask (`已打码`)** toggle blurs/masks accounts, keys, and base URLs for safe sharing.

### Connected Upstreams: 8 host descriptors + HTTP / stdio MCP

![A.stand Connected Upstreams: connected MCP clients, lead-tier controls, and one-click local host setup cards](docs/screenshots/v2-clients.png)

Create per-upstream token slots with **Strong / Normal lead (`强主脑` / `普通主脑`)** capability pills and copy the one-click AI setup prompt. Below, the **One-click local AI host setup (`本机 AI 宿主一键适配`)** section runs read-only discovery over the 8 built-in host descriptors with explicit **Configure / Update / Remove safely / Prompt fallback** buttons — conflicts are never auto-overwritten.

### Windows tray quota popover: the exact same shared widget

<p align="center">
  <img src="docs/screenshots/v2-tray.png" width="380" alt="A.stand Tray popover: global dispatch switch, shared 4-slot queue quota widget, running tasks" />
</p>

The tray popover (`/?view=tray-popover` in the shell) reuses the exact same quota widget renderer, in-queue filtering, account+region dedupe, privacy masking, and theme behavior as the main window's bottom-left sidebar. In the desktop shell it is a compact `360px` card above the tray icon.

---

## Four-step guide

### Step 1: Install & launch

**Lazy path (let your AI install it)**

Send the prompt above to any host AI, or open [AGENT_INSTALL.md](./AGENT_INSTALL.md). It is an executable playbook for AI agents covering environment probing, build, connection, provider sign-in, and a verification checklist.

**Manual launch (from source)**

```bash
git clone https://github.com/jia-cyber957/A.stand.git
cd A.stand
npm install
npm run build
node dist/daemon.mjs
```

The resident daemon binds to loopback only and serves the console at `http://127.0.0.1:3426`. The Tauri desktop build opens the window automatically; in pure daemon mode, open `http://127.0.0.1:3426/?uiToken=<UI_TOKEN>` in a browser, where `<UI_TOKEN>` is read from `~/.astand/daemon.json` (on Windows: `%USERPROFILE%\.astand\daemon.json`, or under a custom `ASTAND_DATA_DIR`).

**Portable desktop bundle (Windows tray)**

```bash
npm run package:desktop
# Output: dist-desktop/A.stand/a-stand.exe
```

Packaging requires a local Rust/Cargo toolchain and WebView2. Double-click `a-stand.exe` to keep it resident in the system tray. Closing the window only hides it and does **not** kill running subagents; choosing Quit from the tray menu stops the daemon.

**Requirements**

- **Node.js >= 20**; **Node.js >= 24.9.0** if you use DeepSeek Harness (`dsh`) for API-key or proxy models.
- Windows 10/11 with WebView2 for the tray bundle.
- At least one installed and signed-in official CLI, or one OpenAI-compatible API channel.

> **No separate legacy plugin installer is needed.** Any MCP host connects directly to the local daemon over Streamable HTTP or the bundled stdio bridge, or uses the console's built-in host wiring flows.

### Step 2: Connect your upstream MCP host

A.stand ships declarative host descriptors for **8 upstream hosts**: **Antigravity, Cursor, Codex, Claude Code, Windsurf, WorkBuddy, CodeBuddy, and OpenCode** (`src/core/upstream-hosts/catalog.mjs`). Any other MCP-capable host can also connect via HTTP JSON, stdio bridge, or the AI setup prompt.

1. Open A.stand → **Upstream Clients** (`已接上游`) in the left sidebar.
2. Click **Connect upstream** (`+ 接入新上游`). A nickname is optional; leave it blank to auto-detect on first handshake.
3. Click **Generate token & setup prompt**, then **Copy prompt**.
4. Paste the prompt into your current host AI, **or** use the **One-click local AI host setup (`本机 AI 宿主一键适配`)** cards directly below the client list for a built-in host.

The wiring flow is host-agnostic: every client uses the same AI setup prompt to wire three things at once — the MCP server entry, delegation rules (`AGENTS.md`), and the bundled `SKILL.md`. If the host cannot speak local Streamable HTTP, or pops an OAuth prompt on localhost, the prompt includes the equivalent stdio bridge command.

**Controlled host discovery, setup, and wake modes**

- **Read-only discovery & conflict safety**: host inspection reports `missing` / `configured` / `outdated` / `conflict` without writing. Explicit **Configure / Update** writes only the `a-stand` MCP entry, the `<!-- a-stand:start --> ... <!-- a-stand:end -->` marked rules block, and `skills/a-stand/`, with file backups and atomic writes. Foreign or malformed entries trigger `conflict` and are never overwritten.
- **Two unified wake modes**: server-side wake grouping is locked to `batch`. **Mode A `terminal_doorbell`** applies to doorbell-capable hosts (Antigravity / Claude Code) when Async Background Mode is ON — `agent_relay_ask` without `waitSec` launches asynchronously and returns a zero-token `wait-job.mjs` doorbell command that wakes the host conversation on completion. **Mode B `mcp_long_poll`** applies to all other MCP hosts (including Codex, Cursor, Windsurf, WorkBuddy) or whenever async mode is OFF — omitted `waitSec` defaults to a bounded long-poll (`120s` default, extendable up to `800s` for long-timeout hosts with anti-duplicate-dispatch guidance), or use `waitSec: 0` + `agent_relay_poll` with no promise of automatic background wakeup. Explicit per-slot override > async-off > doorbell capability.

**Manual config: Streamable HTTP**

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

**Manual config: stdio bridge**

For clients that cannot use local HTTP MCP, or older clients:

```bash
node dist/stdio-bridge.mjs --url http://127.0.0.1:3426/mcp --token <YOUR_TOKEN>
```

Equivalent MCP config:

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

> Every upstream gets its own token and its own MCP session attribution (plus per-HTTP-session `mcpSessionId` isolation for multi-window setups sharing one `clientId`). A.stand binds to `127.0.0.1` only. After writing the config, most hosts need an MCP refresh or one more message before the new tools appear.
> To unbind, click **Copy AI disconnect prompt** on the upstream card, or use **Remove safely** on a controlled host card. Both clean up only A.stand's own footprint.

### Step 3: Configure model providers

A.stand supports **21 official local AI coding CLI presets**: **3 built-in engines** plus **18 official presets** (protocol breakdown across all 21: 1 `app-server`, 1 `stream-json`, 17 ACP, 2 `headless`), plus custom ACP / headless CLIs and OpenAI-compatible API channels.

| CLI / channel | Protocol / container | Command / typical sign-in |
| :--- | :--- | :--- |
| **OpenAI Codex CLI** *(builtin)* | `app-server` | `npm install -g @openai/codex` → `codex login` |
| **Anthropic Claude Code** *(builtin)* | `stream-json` | `npm install -g @anthropic-ai/claude-code` → `claude` |
| **DeepSeek Harness (`dsh`)** *(builtin)* | ACP (`dsh --profile acp`) | `npm install -g @deepseek-ai/dsh@latest` → API key or official account |
| **Google Antigravity CLI (`agy`)** | ACP (`agy acp`) | Install `agy` via official script → `agy` |
| **OpenCode** | ACP | `opencode auth login` (or free tier without login) |
| **Qoder** (`qoder-cn`) | ACP | `qoderclicn login` |
| **Qoder Global** (`qoder`) | ACP | `qodercli login` |
| **MiniMax Code** | ACP | `mcode login` (CN / Global regions) |
| **Kimi Code** | ACP | `kimi login` |
| **JetBrains Junie** | ACP (`+ list-models` fallback) | Official installer → `junie` |
| **AWS Kiro CLI** | ACP | `kiro-cli login --license free --use-device-flow` |
| **Huawei Cloud CodeArts** | Headless | `codearts auth login` |
| **CodeBuddy CLI** | ACP | `codebuddy login` (CN / Global regions) |
| **Qwen Code** | ACP | `qwen` |
| **Gemini CLI** | ACP | `gemini` |
| **Cursor CLI** | ACP | `cursor-agent login` |
| **Doubao CLI** | ACP (`doubao acp serve`, soft read-only) | `doubao login --qr=png` |
| **GitHub Copilot CLI** | ACP | `npm install -g @github/copilot` → `copilot login` |
| **Amp CLI** | Headless (`amp -x`) | `npm install -g @sourcegraph/amp` → `amp login` |
| **Grok CLI** | ACP (`grok agent stdio`) | Official installer → `grok login` |
| **Xiaomi MiMo CLI** | ACP | `npm install -g @mimo-ai/cli` → `mimo auth login` |
| **Custom ACP / Headless CLI** | ACP / Headless | User-defined command + args (validated descriptor) |
| **OpenAI-compatible API channel** | API Channel (via `dsh` or loopback gateway mount) | Base URL + API key → Fetch Models (`GET /models`) |

**Model Providers 3-group workflow**

- **In queue (`队列在用`)**: installed CLIs with a usable account that are referenced by either role's queue. Models imported through DSH channels but mounted into role queues are counted on the DSH card (`含 N 个队列挂载模型` / `N queued via API`) and in queued model counts rather than pretending to be separate CLIs.
- **Signed in (`已登录`)**: installed CLIs with a usable signed-in (or free-tier `noAuthRequired`) account that are not currently queued. Cards with real quota readings render above the `以下已登录 · 无额度接口` divider; cards without a readable quota render below it with honest `none` labels. Uninstalled presets are hidden behind a one-click `Add CLI` catalog hint.
- **Shared circular quota marks & widget**: one `/api/quotas` cache and one renderer feed provider cards, role rows, the **bottom-left sidebar quota widget**, and the **Windows tray popover**. Four modes only: `dual_ring` (two real percentage windows), `single_ring` (one real remaining/limit window — never derived from token counts), `value_only` (currency/credit balance without a denominator), and `none` (unsupported/unknown/unsubscribed). In-queue items are deduplicated by charge account + region; sidebar pages by 4, tray shows top 4; privacy masking and theme apply identically on both surfaces. Auto-refresh is deliberately light-touch: disk cache on first launch, targeted single-account refresh on install/login/429/zero/error, and a 20-minute safety pass.
- **Single-CLI targeted model refresh**: in CLI details (`N models ›`), **Refresh models** calls `POST /api/cli-engines/{engineId}/models/refresh` to refresh only that engine's active account — never a machine-wide probe storm. It reports truthful discovery outcomes (`updated`, `unchanged`, `builtin`, `empty`, `timeout`, `busy`, `login_required`, `unavailable`, `unsupported`, `superseded`) and returns a fresh light state snapshot immediately. In-flight manual requests **join** the same account-scoped probe promise, and manual requests **prioritize** a queued background probe in place (FIFO preserved among manual requests). Empty or failed discovery never wipes your last good model list.
- **Isolated multi-account pools**: OAuth or QR sign-in runs through the official CLI; CodeBuddy and MiniMax expose **Standard (`标准版`) / Global (`国际版`)** region selectors. Accounts use isolated profile directories (`CODEX_HOME`, `DSH_HOME`, `XDG_*`), and account rows can be pinned per model (`slot:<profile>:<region>:<model>`) with independent tiers.
- **API channels & network resilience**: add DeepSeek, OpenRouter, self-hosted gateways, or any OpenAI-compatible endpoint. API keys are written only to private `secrets.json` (`0600`); changing Base URL origin forces key re-entry. `utf8EnvChecked` drops dead loopback proxies while preserving live ones, and `proxyFingerprint` recycles idle processes after network changes.

**Roles, queues, failover, and process budget**

- **Oracle (`白泽`)** and **Hephaestus (`祝融`)** both default to `workspace-write` with a per-directory write mutex. Optional Git worktree parallelism (`astand/<jobId>` branches) lets independent writers run in parallel on non-overlapping file sets, and terminal-state managed worktrees under `~/.astand/worktrees/` older than 24h are cleaned up automatically in the background. `read-only` sandbox is available explicitly and tightens resumed jobs.
- **Queue progression vs. tier API fallback — strictly separated**: same-model multi-account rotation handles confirmed hard limits without changing model quality. Fresh, non-pinned turns without side effects may progress down the role queue to the next healthy entry (`autoFallbackOnLimit`) when the current model is unavailable or fails before execution; fixed sessions, side-effecting turns, and Codex native review never cross models. Separately, user-configured **T1/T2/T3 tier API fallbacks** (`apiFallbacks`) trigger only on confirmed quota/limit evidence — T4, 401/auth failures, manual cooldowns, and plugin estimates never trigger tier API fallback, and `fallbackChain` records which path ran.
- **3-layer concurrency, bounded FIFO queue & OS memory watermark guard**: global concurrency defaults to `min(logical CPUs, floor(total RAM / 3))` clamped to `[1, 12]` (hard limit `1–16`), combined with `defaultEntryConcurrency` (default `2`) and cross-role shared per-entry overrides (`cliConcurrencyLimits`, with per-strategy concurrency removed). Status exposes live `freeSlots`, and overflow dispatches queue in a bounded FIFO (20) buffer for automatic promotion as slots open. Long-lived CLI processes share a **dual-lane pool** (`business` vs. isolated `probe` lane). A zero-subprocess OS memory watermark guard samples every 15s (`green` / `yellow` / `red`); low-memory protection toggle `memoryProtectionEnabled` is **default OFF**, and local resource/budget faults (`SYSTEM_MEMORY_PRESSURE`, `PROCESS_BUDGET_BUSY`) never count toward model failure cooldowns or circuit breakers.
- **Multi-window isolation & hardened resume**: each MCP HTTP session carries `mcpSessionId` to isolate idempotency keys, `status.activeJobs` attribution, and implicit `interrupt`/`steer` scope across windows sharing one `clientId` (`poll`/`recover`/`ack` also enforce `clientId` ownership). Jobs register atomically after initial status persistence (`admission.mjs`). On `resumeJobId`, the effective sandbox is the **strictest intersection** of checkpoint sandbox, explicit `sandbox` input, and current global authorization; only built-in Codex can tighten sandbox via `thread/resume` — all other engines reject unsupported downgrades **before dispatch** with `unsafe_resume` (`[RESUME_SANDBOX_UNSUPPORTED]`), leaving the checkpoint untouched. Versioned **`result_ack`** receipts track the exact `outputVersion` read by the Lead and are strictly separate from **`user_accept`** (idempotent user approval).

### Step 4: MCP tools, Skills & Plugins

A.stand exposes **7 MCP tools** to upstream hosts (`src/daemon/mcp-factory.mjs`): **3 core tools** plus **4 controlled management tools** — human control takes precedence over AI autonomy.

**3 core tools**

| Tool | Purpose |
| :--- | :--- |
| `agent_relay_ask` | Delegate to `oracle` or `hephaestus` (`slot`, `waitSec`, `worktree`, `modelId`, `sessionId`, `resumeJobId`, `effort`, `sandbox`, `strategyVersion`, `idempotencyKey`, `conversationId`). Set `mode: "review"` (with `targetType` / `branch` / `sha` / `instructions`) for an independent Oracle code review — Codex keeps its native `review/start` and never falls back across models. *(Reviews run inside `agent_relay_ask`.)* |
| `agent_relay_poll` | Wait on or inspect `jobId` / `jobIds`; `waitSec: 0` + `detail: "full"` gives a non-blocking deep view |
| `agent_relay_session` | `status` / `doctor` / `recover` / `ack` (`kind: "result_ack"` or `"user_accept"`) / `compact` / `fork` / `steer` / `interrupt` / `reset` / `suspend_wait` |

**4 controlled management tools**

| Tool | Allowed scope & hard guardrails |
| :--- | :--- |
| `agent_relay_providers_and_queue` | Read installed CLIs, signed-in accounts, live quotas, and **explicitly user-checked enabled models** (`legacyModels` separated honestly when whitelist is unset); update role queue order, tiers, or pinned accounts guarded by `expectedStrategyRevision` |
| `agent_relay_pricing` | Query pricing and cache multipliers for **all discovered models** (including unenabled ones); batch-write updates atomically |
| `agent_relay_extensions` | `list` / `update` (enable, roles, mount mode) / `import` local `SKILL.md` path / `upsert` Skills, MCP entries, or templates. Strict metadata whitelist: URLs reduced to origin, argv to argument count, tokens never echoed; **disable-only, no silent hard delete** |
| `agent_relay_plugins` | `list` / `setEnabled` / `test` / `refresh` on installed plugins (id, allowed domains, status, `lastError`). **MCP never installs or uninstalls plugins and never reads or exports credentials** |

MCP deliberately never exposes CLI installation, account deletion, or plaintext secret reading.

**Three host integration layers + in-app management**

1. **`plugin/rules/AGENTS.md`: the always-loaded delegation gate.** Defines Lead context protection, role boundaries, visual-spec handoff, clean `sessionId` discipline, and no substitution by host-native generic subagents.
2. **`plugin/skills/agent-relay/SKILL.md`: the on-demand playbook.** Parallel `oracle` slots, `waitSec: 0` parallel launches collected via `agent_relay_poll`, zero-token `wait-job.mjs` doorbell, Git worktree writers, crash recovery and `recover`/`result_ack` discipline.
3. **In-app “Skills & Extensions” (`技能与扩展`)**: assign Skills, non-secret subagent MCP metadata, and prompt templates per role (`oracle`, `hephaestus`, or both). Turn-1 inline injection (`≤ 2,000` chars/item, `≤ 6,000` chars/role) or automatic on-demand path index fallback protects Prompt Cache. Two optional built-in guardrails (single-file redline & test anti-cheat) ship enabled by default.

**Minimalist Plugins (`插件`) & credential-driven management**

- **Local-only list & simple imports**: `已启用 X / 共 Y 个 · 仅本地加载`. Import a local plugin **folder or `.zip` package**, bind to a local source folder for one-click **Sync (`同步本地目录` / `立即同步`)**, or click a row's toggle to enable/disable. Status pills report exactly what the credential state requires (`已就绪`, `自动复用 CLI`, `可选凭据`, `需浏览器授权`, `需配置凭据`, `需允许本地签名`, `需登录 CLI`, `未启用`, `读取异常`).
- **Management drawer**: shows status, source, allowed-domain whitelist, and linked accounts (privacy-masked), with **multi-account credential anchoring** and automatic native CLI account matching so accounts never overwrite each other. Credential controls follow the plugin's declared manifest: browser OAuth (`authorizationOptions`, with the host storing credentials in the local encrypted vault and injecting headers by domain whitelist so the plugin worker never touches raw tokens) or manual credential slots (with `.info` import and domain-scoped or `localSign` hints), plus Test, Sync now, and Uninstall.
- **Reviewed-byte permission grants**: preview computes a package `digest` and permission fingerprint bound to a short-lived `previewToken`. Installation and directory sync re-read the package and refuse to proceed if either changed since review (`Plugin source changed since review`); special capabilities (`localSign`, cross-CLI access) and permission increases require explicit `confirmedSpecial` approval. Credentials live in a local encrypted store, never in `settings.json` or MCP payloads.

---

## Architecture at a glance

```text
8 upstream hosts (Antigravity / Cursor / Codex / Claude Code / Windsurf / WorkBuddy / CodeBuddy / OpenCode)
or any MCP client (Streamable HTTP  http://127.0.0.1:3426/mcp, or stdio bridge)
  │  per-upstream Bearer token · per-session mcpSessionId attribution
  ▼
A.stand resident daemon (binds to 127.0.0.1 only)
  ├── Desktop console (Tauri 2 tray + React 19 / TypeScript / Vite 6 offline bundle) + shared quota widget (sidebar = tray)
  ├── 7 MCP tools: 3 core (ask w/ mode=review, poll, session) + 4 controlled management
  ├── Unified upstream contract (read-only discovery · controlled setup · 2 wake modes)
  ├── Orchestrator (admission & write mutex · queues/cooldowns · separate T1–T3 API fallback · doorbell · recovery)
  ├── Adaptive process budget (business/probe lanes · per-entry limits · 15s OS memory watermark guard)
  └── Unified downstream contract (execution / catalog / quota projection)
        ├── 21 preset CLIs: Codex app-server · Claude stream-json · 17 ACP (incl. DSH & agy) · 2 headless
        └── Custom ACP / headless + OpenAI-compatible API channels (isolated profiles; never edit CLI configs)
```

---

## Safety & privacy boundaries

- **Loopback only.** The daemon binds to `127.0.0.1` and never exposes a LAN or public interface. Each upstream has its own bearer token; the console API has a separate UI token.
- **Secret isolation.** API keys live only in private `secrets.json` (`0600`) or the encrypted plugin credential vault. Diagnostic bundles exclude secrets, API keys, client tokens, and bearer credentials. The UI ships a privacy mask.
- **Workspace policy.** Both roles can write files and share a per-directory write mutex by default. Worktree parallelism and elevated permissions require explicit opt-in, and resumed jobs never silently widen sandbox permissions.
- **Zero runtime config mutation.** Job execution never edits downstream CLI config files. Upstream MCP/rule/Skill wiring happens only via your host AI following the prompt or an explicit click on the controlled host setup, which writes only A.stand's own marked entries with backups and conflict refusal.
- **Master hard switch.** When OFF, the MCP server rejects every new `agent_relay_ask` delegation (including `mode: "review"`). Running jobs are unaffected, but the Lead cannot start new work.
- Full details: [SECURITY.md](./SECURITY.md).

---

## Verify & useful commands

```bash
# Daemon health probe (no token required)
curl -s http://127.0.0.1:3426/api/health

# Read-only upstream/downstream adapter audit (no CLI launch, no quota refresh, no writes)
node scripts/check-adapters.mjs

# 7-tool MCP surface, review fold-in, whitelist and redaction regression (in-process, port 0, 30s watchdog)
node --test scripts/test-mcp-7-tools.mjs

# daemon / multi-CLI / recovery E2E
npm run test:v2

# Protocol contract check
npm run check:contracts
```

---

## Docs

- [AGENT_INSTALL.md](./AGENT_INSTALL.md) — executable install, upstream wiring, provider sign-in, and verification playbook for AI agents.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — system architecture, module map, engine contracts, and data model.
- [SECURITY.md](./SECURITY.md) — zero-mutation guarantee, key isolation, sandbox boundaries, and private vulnerability reporting.
- [UPGRADING_ENGINES.md](./UPGRADING_ENGINES.md) — adapting engine adapters and manifest contracts when an upstream CLI changes.
- [llms.txt](./llms.txt) — machine-readable project index for AI crawlers and coding agents.

---

## Acknowledgments

- **Oh-My-OpenAgent / Oh-My-OpenCode** — inspiration for the dual-role design pairing **Oracle** (advisor/reviewer) with **Hephaestus** (engineer).
- **OpenAI Codex CLI** — `codex app-server` JSON-RPC, native `review/start`, structured events, and mid-turn steering.
- **Anthropic Claude Code** — the `stream-json` CLI protocol and session resume.
- **DeepSeek Harness / Agent Client Protocol (ACP)** — a standard, model-agnostic agent protocol.
- **Google Antigravity & Model Context Protocol (MCP)** — host platform conventions and the tool protocol A.stand is built on.
- **Tauri 2** — the lightweight Windows tray shell and WebView2 console.

And to everyone who reports a bug, tests an engine adapter, or shares a real CLI run.

---

## License

Released under the [Apache License 2.0](./LICENSE). Copyright 2026 A.stand Contributors.
