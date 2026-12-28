# A.stand 项目协作与文档导航

- **活文档入口（`docs/` 四件套）**：产品定义与路线见 [docs/PRODUCT.md](docs/PRODUCT.md)，架构红线见 [docs/GUARDRAILS.md](docs/GUARDRAILS.md)，生效决策见 [docs/DECISIONS.md](docs/DECISIONS.md)，当前进度与四态验收见 [docs/CURRENT.md](docs/CURRENT.md)（完整架构细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）。

## 新会话冷启动（先文档、后源码）

1. **必读最小集（与全局 `dev-daily` 统一，严禁开场硬读 AOCI）**：先读全局 `dev-daily` 技能（`SKILL.md`），再按冷启动三件套读取 `docs/CURRENT.md`（改代码或碰架构时按需补读 `docs/ARCHITECTURE.md` / `docs/GUARDRAILS.md`）。根目录 `aoci.txt` / `aoci.code.txt` 仅作为定位字典，**严禁新会话开场整份硬读**，只在查找未知文件或符号位置时按关键词局部检索。
2. **先文档后源码引导**：在直接阅读、定位或修改具体业务源码之前，**尽可能先把与当前任务相关的 `docs/` 文档读入上下文**，避免脱离文档背景盲翻或误改代码：
   - 涉及功能范围、核心流程与待办（池 A / 池 B）→ 先读 `docs/PRODUCT.md`
   - 涉及架构细节、模块契约与请求生命周期 → 先读 `docs/ARCHITECTURE.md`
   - 涉及模块边界、依赖方向与安全红线约束 → 先读 `docs/GUARDRAILS.md`
   - 涉及重大技术选型与历史拍板原因 → 先读 `docs/DECISIONS.md`

## AOCI 里程碑节奏与推送防呆

- **日常不跑**：修小 Bug、UI 样式微调、连续迭代打磨，以及单纯增改 `docs/` 活文档或调研记录时，**不触发** AOCI 同步，避免频繁刷索引消耗上下文与产生提交噪音。
- **仅里程碑收口纯 CLI 同步 1 次**：仅在**架构/核心模块大更新、完整功能经用户确认验收、准备 `git push` 推送远端前、或阶段结束做跨会话交接**时，由主 Agent 按 `git-workflow` 用 `aoci.exe` 零 MCP 纯命令行完成 `verify` → 算 SHA-256 → `update-entry` / `remove-entry` → `check` 增量同步与 `docs/CURRENT.md` 汇总；收口完成后提醒用户新开空白对话。
- **远端推送防呆**：当前 `origin` 未确认切入私有研发库前，严禁直接向公开库推送内部待办与 `docs/research/` 调研文档；任何 `git push` 均须获用户明确确认。

## Windows 本地桌面启动铁律（严禁在 AI 终端拉起 `a-stand.exe`）

- **根因**：Antigravity 的 `run_command` 终端运行在隔离的隐藏 Windows 桌面（`WinSta0\exebox-*`），而非用户可见的 `WinSta0\Default`。在终端内无论直接运行、`Start-Process` 还是 `explorer.exe` 启动 `a-stand.exe`，窗口与托盘图标都只会出现在看不见的隐藏桌面里，**更糟的是它还会占住单实例互斥锁，导致用户自己在真实桌面双击也弹不出窗口**。
- **硬性做法**：给用户打包或更新本机 `C:\Users\<user>\AppData\Local\A.stand\` 时，AI **只负责编译、停掉旧进程、复制新文件并确认无隐身 `a-stand.exe` 残留**，然后直接给出 `a-stand.exe` 路径请用户在自己真实桌面亲手双击启动；**严禁在终端内替用户拉起 `a-stand.exe` 或声称「已帮你拉起桌面窗口」**。
