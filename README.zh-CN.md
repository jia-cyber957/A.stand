<p align="center">
  <img src="./plugin/assets/logo.png?v=2" width="112" alt="A.stand" />
</p>

<h1 align="center">A.stand</h1>

<p align="center">
  <strong>把 21 个官方 AI 编码 CLI 预设，变成 8 类上游 MCP 宿主的常驻、隔离子 Agent</strong><br/>
  Windows 托盘常驻桌面控制台 · 本地 Streamable HTTP 守护进程 <code>127.0.0.1:3426</code><br/>
  真实 Prompt Cache · 配额池化与轮换 · 自适应进程预算 · 零改写外部 CLI 运行配置
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./AGENT_INSTALL.md">AI Agent 安装手册</a> · <a href="./docs/ARCHITECTURE.md">架构文档</a> · <a href="./SECURITY.md">安全策略</a> · <a href="./llms.txt">llms.txt</a>
</p>

<p align="center">
  <a href="https://github.com/jia-cyber957/A.stand/actions/workflows/ci.yml"><img src="https://github.com/jia-cyber957/A.stand/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node >= 20" />
</p>

> **最省事的安装法：直接让你的 AI 帮你装。**
> 把下面这句话发给你的 **Antigravity / Claude Code / Cursor / Codex** 等任意 MCP 宿主：
> ```text
> 请先阅读 https://github.com/jia-cyber957/A.stand 中的 AGENT_INSTALL.md，帮我安装并启动 A.stand，接入我当前的 MCP 客户端，并引导我配置模型供应商与队列。
> ```
> 它会按 [AGENT_INSTALL.md](./AGENT_INSTALL.md) 完成环境探测、构建启动、MCP 接入、规则与 Skill 落位，并在每一步需要你确认时停下来询问。

---

## 它解决什么问题？

A.stand 是**一个常驻本机的桌面控制台 + 本地 HTTP 守护进程**（默认只监听 `127.0.0.1:3426`）。它把你机器上已经安装、已经登录的官方 AI 编码 CLI，统一变成可以被**任意 MCP 宿主**调用的持久化子 Agent：

- **主上下文保持干净**：子 Agent 读几十个文件、反复改代码、滚 200K+ token 的工具输出，全部隔离在子 Agent 自己的进程里；Lead Agent 只收到 **1–3K 的精炼总结**，主对话不变脏、不变慢。
- **真缓存，不是估算**：同任务凭 `sessionId` 续接，跨重启仍能命中上下文；实测 **95%–99.8% Prompt Cache**，命中率直接读取上游真实计费字段（Codex / DeepSeek / Anthropic / `dsh` 投影缓存与压缩日志）。
- **配额池化与诚实额度形态**：免费额度、订阅附赠额度、多账号与 OpenAI 兼容 API 渠道可放进同一优先级队列；只有真实百分比窗口才画圆环（`dual_ring` / `single_ring`），纯余额显示数值（`value_only`），无接口或不可读如实标 `none`——**绝不造假额度条**。
- **统一的上下游适配契约**：8 家上游宿主共用「只读发现 / 受控一键配置 / 双唤醒模式」契约；21 个预设 CLI（以及自定义 ACP/Headless 与 API 渠道）共用「执行 / 模型清单 / 额度投影」契约。只读自检脚本 `node scripts/check-adapters.mjs` 只查本地证据，不拉起 CLI、不写文件。
- **按角色给子 Agent 分配专属 Skills 与 MCP**：在控制台「技能与扩展」中心一键导入本地 `SKILL.md` / 模板或登记子 Agent MCP，独立挂载给 **白泽（审查，可写）** 或 **祝融（写代码）**，仅在新建会话首轮下发或按需读路径，零额外缓存损耗。
- **零改写外部 CLI 运行配置**：A.stand 执行派单任务时从不编辑 `~/.codex/config.toml`、`~/.dsh/`、`~/.claude/` 等下游 CLI 配置文件；运行期只使用临时启动参数、隔离 profile 与进程级环境变量。（上游宿主的 MCP 接入配置是独立且显式授权的流程，见第 2 步。）

---

## 界面预览（4K · 2x HiDPI 高清截图）

### 模型供应商：三组布局、共享额度微件与 API 渠道

![A.stand 模型供应商：队列在用、按额度读数分组的已登录区、未登录区、API 渠道与左下角共享额度微件](docs/screenshots/v2-providers.png)

CLI 卡片按 **队列在用（In queue）**、**已登录（Signed in）**（内部再按有无真实额度读数用「以下已登录 · 无额度接口」分隔线分上下两段）、**未登录（Not signed in）** 三组排布，下方是 OpenAI 兼容 API 渠道。卡片统一使用圆形四态额度微件、来源徽标（原生 / 插件）与多账号槽位（主 / 备1）；点击 `N 个模型 ›` 直达 CLI 详情（模型白名单与单 CLI「重新获取模型」）。左下角侧栏常驻共享队列额度微件。

### 极简插件列表 + 凭据驱动的管理抽屉

![A.stand 插件页：极简本地插件列表、状态胶囊与打开的管理抽屉](docs/screenshots/v2-plugins.png)

插件仅从本地加载，并把读取到的额度汇入模型供应商、左下角与托盘小窗。单行列表只保留图标、名称版本、来源标签、状态胶囊与开关；点击任意行打开右侧**管理抽屉**，处理浏览器授权、按白名单域名注入的加密凭据、`.info` 导入、测试与目录同步。权限授予严格绑定审阅时的包摘要与权限指纹。

### 角色与队列：双角色均可写、策略栏与梯队控制

![A.stand 角色与队列：策略栏、白泽与祝融优先级队列、梯队与额度微件](docs/screenshots/v2-roles.png)

通过顶部策略栏切换 **均衡主力**、**全线顶配**、**免费优先** 或自建策略。每个模型行支持 T1–T4 梯队、账号槽位绑定、冷却状态与圆形额度微件；底层采用清晰的**三层并发模型**（全局 `maxConcurrency` + `defaultEntryConcurrency` 默认 `2` + 跨角色共享条目覆盖），配套有界 FIFO（20 条）满载自动排队与默认关闭的低内存保护开关（`memoryProtectionEnabled`）。

### 实时任务：项目自动归组、真实缓存与隐私打码

![A.stand 实时任务：按项目归组任务、可折叠步骤、97.3% 真实缓存、最终 Markdown 回复与已打码](docs/screenshots/v2-activity.png)

左侧按「项目目录 + 上游来源」客观归组任务；右侧展示角色、模型路由、真实 **Prompt Cache 命中率**（如 `97.3%`，直接来自上游计费字段）、可折叠步骤组（`编辑了 N 个文件 · 运行了 N 条命令`）与 Markdown 最终回复。顶栏 **已打码（Mask）** 一键模糊账号、密钥与接口地址，方便安全分享。

### 已接上游：8 类宿主声明 + HTTP / stdio MCP

![A.stand 已接上游：已连接客户端、主脑档位切换与一键本机宿主适配卡片](docs/screenshots/v2-clients.png)

为每个上游生成独立令牌槽位，支持 **强主脑 / 普通主脑** 档位切换与一键复制 AI 接入 Prompt。下方「本机 AI 宿主一键适配」基于 8 个内置宿主声明做只读探测，提供显式的 **一键配置 / 一键更新 / 安全剥离 / Prompt 兜底** 按钮——遇到冲突绝不自动覆盖。

### Windows 托盘浮窗：与主窗口完全一致的共享额度微件

<p align="center">
  <img src="docs/screenshots/v2-tray.png" width="380" alt="A.stand 托盘浮窗：全局调度开关、共享四格队列额度微件与运行中任务" />
</p>

托盘浮窗（桌面壳内路由 `/?view=tray-popover`）与主窗口左下角复用**同一个额度微件渲染器、同一套在队过滤与账号+区域去重、同一份隐私打码与主题状态**。桌面壳中浮窗为紧贴托盘图标的 `360px` 紧凑卡片。

---

## 四步上手

### 第 1 步：安装与启动

**懒人法（让你的 AI 帮你装）**

把上面的安装 Prompt 发给任意宿主 AI，或直接打开 [AGENT_INSTALL.md](./AGENT_INSTALL.md)。这是为 AI Agent 写的可执行手册，包含环境探测、构建、接入、供应商登录与验收清单。

**手动启动（源码）**

```bash
git clone https://github.com/jia-cyber957/A.stand.git
cd A.stand
npm install
npm run build
node dist/daemon.mjs
```

启动后，常驻守护进程只监听本机回环地址，控制台地址为 `http://127.0.0.1:3426`。Tauri 桌面版会自动打开窗口；纯 daemon 模式可在浏览器打开 `http://127.0.0.1:3426/?uiToken=<UI_TOKEN>`，`<UI_TOKEN>` 从 `~/.astand/daemon.json`（Windows 为 `%USERPROFILE%\.astand\daemon.json`，若设置了自定义 `ASTAND_DATA_DIR` 则在该目录下）读取。

**桌面便携包（Windows 托盘）**

```bash
npm run package:desktop
# 产物：dist-desktop/A.stand/a-stand.exe
```

打包需要本地 Rust/Cargo 工具链与 WebView2。双击 `a-stand.exe` 后常驻系统托盘：关闭窗口只是隐藏，不会杀掉后台子 Agent；右键托盘选择退出才会停止守护进程。

**环境要求**

- **Node.js >= 20**；如果要通过 DeepSeek Harness（`dsh`）接入 API Key / 中转站模型，需要 **Node.js >= 24.9.0**。
- Windows 10/11 + WebView2（桌面托盘包）。
- 至少一个已安装并已登录的官方 CLI，或一条 OpenAI 兼容 API 渠道。

> **不再依赖旧的独立插件安装脚本。** 任意 MCP 宿主都可通过 Streamable HTTP 或内置 stdio 桥直连本地守护进程，也可直接使用控制台内置的宿主接入流程。

### 第 2 步：上游怎么接

A.stand 为 **8 家上游宿主**内置了声明式描述符（`src/core/upstream-hosts/catalog.mjs`）：**Antigravity、Cursor、Codex、Claude Code、Windsurf、WorkBuddy、CodeBuddy、OpenCode**。其他支持 MCP 的宿主同样可以通过 HTTP JSON、stdio 桥或 AI 接入 Prompt 连接。

1. 打开 A.stand → 左侧 **已接上游（Upstream Clients）**。
2. 点击 **+ 接入新上游（Connect upstream）**，可填写上游昵称，留空则首次握手时自动识别。
3. 点击 **生成注册码与接入 Prompt**，再点 **复制 Prompt（Copy prompt）**。
4. 把 Prompt 直接发给你当前的宿主 AI，**或者**直接在下方 **本机 AI 宿主一键适配** 卡片上对内置宿主点击 **一键配置**。

接入流程不区分宿主类型：同一条 AI Setup Prompt 会一次性完成三件事——写入 MCP 服务器、落位委托规则 `AGENTS.md`、安装配套 `SKILL.md`。如果宿主不支持本地 HTTP MCP，或在 localhost 上弹出 OAuth 授权，Prompt 里也附带了等价的 stdio 桥命令。

**受控发现、一键配置与双唤醒模式**

- **只读发现与冲突保护**：探测只读取配置并给出 `missing` / `configured` / `outdated` / `conflict`，不写任何文件。只有你显式点击「一键配置 / 更新」时，才会在备份与原子写入保护下更新 `a-stand` MCP 条目、`<!-- a-stand:start --> ... <!-- a-stand:end -->` 标记规则块和 `skills/a-stand/` 目录；外部指向冲突或损坏配置一律报 `conflict` 并拒绝覆盖。
- **两种统一唤醒模式**：服务端统一锁定 `batch` 聚合唤醒。**Mode A `terminal_doorbell`** 面向具备终端门铃能力的宿主（Antigravity / Claude Code）且开启异步后台模式（Async Background Mode）——`agent_relay_ask` 省略 `waitSec` 时立即异步返回 jobId 并附零 Token 的 `wait-job.mjs` 门铃，任务完成由门铃唤醒原对话。**Mode B `mcp_long_poll`** 面向其余所有 MCP 宿主（含 Codex / Cursor / Windsurf / WorkBuddy）或未开启异步模式时——省略 `waitSec` 默认走有上限的阻塞等待（默认最长 120 秒，长超时宿主最高可放宽至 800 秒并附防重复派单提示），或 `waitSec: 0` 异步发射后用 `agent_relay_poll` 拉取结果，**不承诺后台自动唤醒**。优先级：槽位显式覆盖 > 异步开关关闭 > 宿主门铃能力。

**手动配置：Streamable HTTP**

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

**手动配置：stdio 桥**

适合不支持本地 HTTP MCP、或旧版客户端：

```bash
node dist/stdio-bridge.mjs --url http://127.0.0.1:3426/mcp --token <YOUR_TOKEN>
```

对应的 MCP 配置：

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

> 每个上游都有独立令牌与独立的 MCP 会话归属；同一 `clientId` 多窗口共用连接时还会按每个 HTTP 会话的 `mcpSessionId` 做隔离。A.stand 只会绑定 `127.0.0.1`。写入配置后，多数宿主需要刷新 MCP 或再发一条消息才会加载新工具。
> 需要解绑时，点击上游卡片上的 **一键复制 AI 剥离 Prompt**，或在受控宿主卡片上点击 **安全剥离**，只清理 A.stand 自己的配置足迹。

### 第 3 步：模型供应商怎么弄

A.stand 支持 **21 个官方本地 AI 编码 CLI 预设**：**3 个内置引擎 + 18 个官方扩展预设**（合计 1 个 `app-server`、1 个 `stream-json`、17 个 ACP、2 个 Headless），另支持自定义 ACP / Headless CLI 与任意 OpenAI 兼容 API 渠道。

| CLI / 渠道 | 协议 / 容器 | 命令 / 典型登录方式 |
| :--- | :--- | :--- |
| **OpenAI Codex CLI**（内置） | `app-server` | `npm install -g @openai/codex` → `codex login` |
| **Anthropic Claude Code**（内置） | `stream-json` | `npm install -g @anthropic-ai/claude-code` → `claude` |
| **DeepSeek Harness (`dsh`)**（内置） | ACP（`dsh --profile acp`） | `npm install -g @deepseek-ai/dsh@latest` → API Key 或官方账号 |
| **Google Antigravity CLI (`agy`)** | ACP（`agy acp`） | 官方脚本安装 `agy` → `agy` 登录 |
| **OpenCode** | ACP | `opencode auth login`（或免登录免费额度直接使用） |
| **Qoder**（`qoder-cn`） | ACP | `qoderclicn login` |
| **Qoder 国际版**（`qoder`） | ACP | `qodercli login` |
| **MiniMax Code** | ACP | `mcode login`（国内 / 国际区可选） |
| **Kimi Code** | ACP | `kimi login` |
| **JetBrains Junie** | ACP（`+ list-models` 兜底） | 官方安装器 → `junie` |
| **AWS Kiro CLI** | ACP | `kiro-cli login --license free --use-device-flow` |
| **华为云 CodeArts** | Headless | `codearts auth login` |
| **CodeBuddy CLI** | ACP | `codebuddy login`（标准版 / 国际版可选） |
| **Qwen Code** | ACP | `qwen` |
| **Gemini CLI** | ACP | `gemini` |
| **Cursor CLI** | ACP | `cursor-agent login` |
| **豆包 CLI**（Doubao CLI） | ACP（`doubao acp serve`，软只读对齐） | `doubao login --qr=png` |
| **GitHub Copilot CLI** | ACP | `npm install -g @github/copilot` → `copilot login` |
| **Amp CLI** | Headless（`amp -x`） | `npm install -g @sourcegraph/amp` → `amp login` |
| **Grok CLI** | ACP（`grok agent stdio`） | 官方安装器 → `grok login` |
| **小米 MiMo CLI** | ACP | `npm install -g @mimo-ai/cli` → `mimo auth login` |
| **自定义 ACP / Headless CLI** | ACP / Headless | 自定义 command + args（经校验的描述符） |
| **OpenAI 兼容 API 渠道** | API Channel（经 `dsh` 或进程级回环网关挂载） | Base URL + API Key → Fetch Models（`GET /models`） |

**模型供应商三组工作流**

- **队列在用（`队列在用`）**：已安装、账号可用且被任一角色队列引用的 CLI。通过 DSH 渠道挂载进角色队列的模型会计入 DSH 卡片徽标（`含 N 个队列挂载模型`）和队列模型统计，而不是伪装成独立 CLI。
- **已登录（`已登录`）与未登录（`未登录`）**：已登录区放未被队列占用的可用账号（含免登录免费额度），其中拿到真实额度读数的卡片排在「以下已登录 · 无额度接口」分隔线上方，无额度接口的排在下方并如实展示 `none`；已安装但未登录的 CLI 收进未登录紧凑卡片；未安装的预设折叠在「添加 CLI」提示中按需安装。
- **统一圆形额度微件（左下角 = 托盘）**：模型供应商卡片、角色行、**左下角侧栏额度微件**与 **Windows 托盘浮窗**共用同一份 `/api/quotas` 缓存与同一个渲染器。仅四态：`dual_ring`（双百分比窗口）、`single_ring`（单百分比窗口，必须有真实剩余/总量，绝不拿 token 数画环）、`value_only`（无分母的余额/积分）、`none`（无接口/未知/未订阅）。队列内条目按计费账号+区域去重；侧栏每页 4 格分页、托盘取前 4 格；隐私打码与主题在两侧表现完全一致。自动刷新保持轻量：首开对齐磁盘缓存、安装/登录/429/归零/报错触发单账号刷新、20 分钟低频安全保底。
- **单 CLI 定向模型刷新**：点击卡片 `N 个模型 ›` 打开详情，点 **重新获取模型** 调用 `POST /api/cli-engines/{engineId}/models/refresh`——只刷新当前这一个引擎的当前启用账号，绝不做全机探测风暴。接口如实返回 `updated` / `unchanged` / `builtin` / `empty` / `timeout` / `busy` / `login_required` / `unavailable` / `unsupported` / `superseded` 等状态并立即附带轻量最新状态快照。并发手动刷新会**并入（join）同一账号作用域的在途请求**，并会把已在后台排队的探测**原地提权优先执行**（手动请求之间保持 FIFO）。空结果或失败绝不覆盖上一份可用模型列表。
- **多账号隔离与 API 渠道安全**：应用内走官方 CLI 的 OAuth / 扫码登录；CodeBuddy 与 MiniMax 提供 **标准版 / 国际版** 区域选择。账号使用独立 profile 目录（如 `CODEX_HOME`、`DSH_HOME`、`XDG_*`），队列可按账号槽位（`slot:<profile>:<region>:<model>`）精确绑定与设梯队。API Key 只写入私有 `secrets.json`（`0600`），跨源改 Base URL 强制重填 Key。`utf8EnvChecked` 剥离死回环代理，`proxyFingerprint` 在网络切换后回收空闲子进程。

**角色与队列、故障顺延边界与进程预算**

- **双角色均可写**：白泽（Oracle）与祝融（Hephaestus）都默认 `workspace-write` + 同目录写互斥；开启 Git Worktree 并行写后可拆到互不重叠的文件集（分支 `astand/<jobId>`），受管 `~/.astand/worktrees/` 终态超 24 小时后后台静默自动清理；显式传 `sandbox: "read-only"` 可强制只读并收紧续接权限。
- **队列顺延与档位 API 保底严格分离**：同一模型的多账号轮换处理确认硬限额，不换模型质量。全新非固定会话（未传 `sessionId`/`resumeJobId`）、未产生任何工具或输出副作用、且未关闭 `autoFallbackOnLimit` 时，模型不可用或执行前失败可按角色队列顺序顺延到下一个满足白名单、渠道启用、非冷却与条目并发上限的健康备选；固定会话、已产生副作用的轮次与 Codex 原生审查绝不跨模型重放。独立的用户预选 **T1/T2/T3 API 保底**（`apiFallbacks`）仅在明确限额/限流证据下触发——T4、401 鉴权失败、手动冷却、插件估算绝不触发，`fallbackChain` 明确区分两条路径。
- **三层并发、有界 FIFO 排队与 OS 内存水位护栏**：全局默认并发取 `min(逻辑 CPU 数, 总内存 GB 向下取整 / 3)` 并夹在 `[1, 12]`（硬上限 `1–16`），叠加 `defaultEntryConcurrency`（默认 `2`）与跨角色共享的独立条目覆盖（`cliConcurrencyLimits`，移除策略内并发配置）。状态透出实时 `freeSlots`，满载新派单自动进入有界 FIFO（20 条）队列等待槽位释放后自动顶补。长连接进程共用**双通道预算池**（`business` 业务通道与隔离 `probe` 探测通道）。零子进程 OS 内存水位守卫每 15 秒采样（绿 / 黄 / 红三档）；低内存保护开关 `memoryProtectionEnabled` **默认关闭**，本机内存压力或进程预算类故障（`SYSTEM_MEMORY_PRESSURE`、`PROCESS_BUDGET_BUSY`）一律豁免模型连败熔断与冷却。
- **多窗口隔离、恢复沙箱收紧与版本化回执**：每个 MCP HTTP 会话注入 `mcpSessionId`，隔离同 `clientId` 多窗口的幂等键、`status.activeJobs` 归属与省略 `jobId` 的 `interrupt`/`steer` 作用域（`poll`/`recover`/`ack` 强制校验 `clientId`）。任务登记统一收敛到 `admission.mjs`（初始状态先落盘再入运行表与写锁）。`resumeJobId` 续接取检查点沙箱、显式 `sandbox` 入参与当前全局授权上限的**最严交集**；仅内置 Codex 支持通过 `thread/resume` 重新设置沙箱，其余引擎在续接需要降权时会在**派单前直接拒绝**（`unsafe_resume` / `[RESUME_SANDBOX_UNSUPPORTED]`），绝不启动进程且原样保留检查点。版本化 **`result_ack`** 回执记录 Lead 实际读到的 `outputVersion`（同版本重复 ACK 幂等返回原回执，新版本单调推进），与 **`user_accept`**（用户最终验收，首个生效）严格区分。

### 第 4 步：MCP 工具、Skills 与插件协作

A.stand 向上游暴露 **7 个 MCP 工具**（`src/daemon/mcp-factory.mjs`）：**3 个核心工具 + 4 个受控管理工具**，遵循「人的控制权 > AI」原则。

**3 个核心工具**

| 工具 | 用途 |
| :--- | :--- |
| `agent_relay_ask` | 向 `oracle` 或 `hephaestus` 派单（支持 `slot`、`waitSec`、`worktree`、`modelId`、`sessionId`、`resumeJobId`、`effort`、`sandbox`、`strategyVersion`、`idempotencyKey`、`conversationId`）。传 `mode: "review"`（配合 `targetType` / `branch` / `sha` / `instructions`）执行 Oracle 独立代码审查——Codex 保留原生 `review/start` 且绝不跨模型降级。*（独立代码审查统一经由 `agent_relay_ask` 完成。）* |
| `agent_relay_poll` | 等待或检查 `jobId` / `jobIds`；`waitSec: 0` + `detail: "full"` 可非阻塞透视 |
| `agent_relay_session` | `status` / `doctor` / `recover` / `ack`（`kind: "result_ack"` 或 `"user_accept"`）/ `compact` / `fork` / `steer` / `interrupt` / `reset` / `suspend_wait` |

**4 个受控管理工具**

| 工具 | 允许范围与硬护栏 |
| :--- | :--- |
| `agent_relay_providers_and_queue` | 查询已装 CLI、登录账号、实时额度与**用户手动勾选启用的模型**（未配白名单的引擎单独归入 `legacyModels` 并附勾选引导，绝不伪装已勾选）；按 `expectedStrategyRevision` 乐观锁原子更新角色队列顺序、梯队与绑定账号 |
| `agent_relay_pricing` | 查询**全部已发现模型**（含未勾选启用）的输入/输出/缓存单价与缓存倍率，支持原子批量写回 |
| `agent_relay_extensions` | `list` / `update`（启停、角色、挂载方式）/ `import` 本地 `SKILL.md` 路径 / `upsert` Skill、MCP 或模板。严格元数据白名单：URL 只保留 origin、argv 只回传参数个数，密钥绝不回传；**只支持停用，不提供静默硬删除** |
| `agent_relay_plugins` | 对**已安装**插件执行 `list` / `setEnabled` / `test` / `refresh`（含允许域名、状态与 `lastError`）。**MCP 绝不提供插件安装、卸载或读取/导出凭据的能力** |

MCP 同样不开放 CLI 安装、账号删除或任何明文密钥读取。

**三层宿主接入机制 + 应用内按角色分配**

1. **`plugin/rules/AGENTS.md`（常驻委托门禁）**：定义主上下文保护、角色边界、视觉规格交接、干净 `sessionId` 纪律，以及禁止把工作转给宿主自带通用子 Agent。
2. **`plugin/skills/agent-relay/SKILL.md`（按需作战手册）**：并行 `oracle` 槽位、`waitSec: 0` 并行发射配合 `agent_relay_poll` 收集、零 Token `wait-job.mjs` 门铃、Git Worktree 并行写、崩溃恢复与 `recover` / `result_ack` 纪律。
3. **应用内「技能与扩展（Skills & Extensions）」**：按角色给子 Agent 挂载 Skill、非密钥 MCP 元数据与提示词模板；支持常驻注入（单条 ≤ 2000 字符、角色总预算 ≤ 6000 字符）或自动回退按需读路径，保护 Prompt Cache。内置「单文件红线与模块化」「测试防作弊」两条可选护栏默认开启。

**极简插件（`插件`）与凭据驱动管理**

- **本地优先与极简导入**：`已启用 X / 共 Y 个 · 仅本地加载`。支持导入本地**文件夹或 `.zip` 压缩包**；绑定本地源目录后可一键 **同步本地目录 / 立即同步**；行尾开关直接启停。状态胶囊如实反映凭据诉求（`已就绪`、`自动复用 CLI`、`可选凭据`、`需浏览器授权`、`需配置凭据`、`需允许本地签名`、`需登录 CLI`、`未启用`、`读取异常`）。
- **凭据驱动的管理抽屉**：展示运行状态、本地来源、白名单域名与关联账号（打码态自动隐藏），支持**全插件多账号凭据锚定与原生 CLI 自动匹配防覆盖**，并按插件声明渲染凭据控件：浏览器 OAuth（`authorizationOptions`——凭据由宿主存入本地加密库并按白名单域名代注入请求头，插件进程不接触明文 token），或手动凭据槽（支持 `.info` 导入与 `localSign` 本地签名提示），底部提供测试、立即同步与卸载按钮。
- **绑定已审阅字节的权限授予**：预览阶段计算包 `digest` 与权限指纹并签发短时效 `previewToken`；安装或目录同步时会重新读取包并核对两者，若自审阅后被改动则直接拒绝（`Plugin source changed since review`）。特殊权限（本地签名 `localSign`、跨 CLI 访问）与新增权限必须显式确认（`confirmedSpecial`）。凭据只存本地加密库，绝不写入 `settings.json` 或 MCP 返回值。

---

## 架构一览

```text
8 家上游宿主（Antigravity / Cursor / Codex / Claude Code / Windsurf / WorkBuddy / CodeBuddy / OpenCode）
或任意 MCP 客户端（Streamable HTTP  http://127.0.0.1:3426/mcp，或 stdio 传话桥）
  │  每个上游独立 Bearer Token · 每会话 mcpSessionId 隔离归属
  ▼
A.stand 常驻守护进程（仅监听 127.0.0.1）
  ├── 桌面控制台（Tauri 2 托盘 + React 19 / TypeScript / Vite 6 离线单包）+ 共享额度微件（左下角 = 托盘）
  ├── 7 个 MCP 工具：3 核心（ask 含 mode=review、poll、session）+ 4 受控管理
  ├── 统一上游契约（只读发现 · 受控一键配置 · 双唤醒模式）
  ├── 调度核心（统一准入与写锁 · 队列/冷却 · 独立 T1–T3 API 保底 · 门铃 · 恢复）
  ├── 自适应进程预算（业务/探测双通道 · 按条目并发 · 15 秒 OS 内存水位护栏）
  └── 统一下游契约（执行 / 模型清单 / 额度投影）
        ├── 21 个预设 CLI：Codex app-server · Claude stream-json · 17 个 ACP（含 DSH 与 agy）· 2 个 Headless
        └── 自定义 ACP / Headless + OpenAI 兼容 API 渠道（隔离 profile；不改写 CLI 配置）
```

---

## 安全与隐私边界

- **只绑回环**：守护进程只监听 `127.0.0.1`，不暴露局域网或公网；MCP 使用每个上游独立的 Bearer Token，控制台 API 使用独立 UI Token。
- **密钥隔离**：API Key 只存放在私有 `secrets.json`（`0600`），插件凭据存本地加密库；诊断包自动排除密钥、令牌与 Bearer 凭据；界面内置隐私打码。
- **工作区权限**：默认 `workspace-write` + 同目录写互斥。Worktree 并行与完全访问需显式授权，恢复任务绝不静默放宽沙箱权限。
- **运行期零改写**：派单执行不修改下游 CLI 配置文件。上游 MCP/规则/Skill 接入要么由你的宿主 AI 按 Prompt 执行，要么由你显式点击受控配置，只写 A.stand 专属标记块并自动备份、拒绝覆盖冲突。
- **总硬开关**：关闭后，MCP 服务端直接拦截所有新的 `agent_relay_ask` 派单（含 `mode: "review"`）；已运行任务不受影响。
- 完整说明见 [SECURITY.md](./SECURITY.md)。

---

## 验证与常用命令

```bash
# 守护进程健康检查（无需令牌）
curl -s http://127.0.0.1:3426/api/health

# 上下游适配器只读自检（不拉 CLI、不刷额度、不改配置）
node scripts/check-adapters.mjs

# 7 个 MCP 工具面、审查并入与脱敏回归（进程内临时端口，30s 看门狗）
node --test scripts/test-mcp-7-tools.mjs

# 守护进程 / 多 CLI / 恢复链路 E2E
npm run test:v2

# 协议契约检查
npm run check:contracts
```

---

## 文档导航

- [AGENT_INSTALL.md](./AGENT_INSTALL.md) — 写给 AI Agent 的可执行安装、上游接入、供应商登录与验收手册
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — 系统架构、平级模块地图、引擎契约与数据模型
- [SECURITY.md](./SECURITY.md) — 零侵入保证、密钥隔离、沙箱边界与私密漏洞报告
- [UPGRADING_ENGINES.md](./UPGRADING_ENGINES.md) — 上游 CLI 升级时的适配器与清单契约适配指南
- [llms.txt](./llms.txt) — 面向 AI 爬虫与编程 Agent 的机器可读项目索引

---

## 致谢

- **Oh-My-OpenAgent / Oh-My-OpenCode** — 双角色设计（**白泽 Oracle** 顾问/审查与 **祝融 Hephaestus** 工程实现）的灵感来源。
- **OpenAI Codex CLI** — `codex app-server` JSON-RPC、原生 `review/start`、结构化事件与任务中途 steer。
- **Anthropic Claude Code** — `stream-json` CLI 协议与会话续接。
- **DeepSeek Harness / Agent Client Protocol（ACP）** — 标准化的、模型无关的 Agent 协议。
- **Google Antigravity 与 Model Context Protocol（MCP）** — 宿主平台约定，以及 A.stand 赖以构建的工具协议。
- **Tauri 2** — 轻量 Windows 托盘桌面壳与 WebView2 控制台。

以及每一位提交 Bug 报告、引擎适配反馈或 CLI 实测结果的同学。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。Copyright 2026 A.stand Contributors.
