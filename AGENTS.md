# A.stand 项目协作与文档导航

- **活文档入口（`docs/` 四件套）**：产品定义与路线见 [docs/PRODUCT.md](docs/PRODUCT.md)，架构红线见 [docs/GUARDRAILS.md](docs/GUARDRAILS.md)，生效决策见 [docs/DECISIONS.md](docs/DECISIONS.md)，当前公开发布状态见 [docs/CURRENT.md](docs/CURRENT.md)（完整架构细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）。

## 新会话冷启动（先文档、后源码）

在直接阅读、定位或修改具体业务源码之前，优先把与当前任务相关的 `docs/` 文档读入上下文：
- 涉及功能范围与产品定位 → 先读 `docs/PRODUCT.md`
- 涉及架构细节、模块契约与请求生命周期 → 先读 `docs/ARCHITECTURE.md`
- 涉及模块边界、依赖方向与安全红线约束 → 先读 `docs/GUARDRAILS.md`
- 涉及重大技术选型与历史拍板原因 → 先读 `docs/DECISIONS.md`

## 仓库固定流程路由表

| 触发口令 | 优先读取并执行 |
| --- | --- |
| 检验上下游 / 跑一下上下游自动适配 / 适配新 CLI | [上下游自动适配](docs/workflows/auto-adapt.md) |

## 提交与推送防呆

- 提交或推送前必须运行 `npm run build`、`npm run check:guard` 与相关回归测试，确保无本机绝对路径、局域网 IP、密钥或失效 Markdown 链接。
- 任何 `git push` 均须获用户明确确认。

## Windows 本地桌面启动铁律（严禁在 AI 终端拉起 `a-stand.exe`）

- **根因**：部分 AI 宿主终端运行在隔离的隐藏 Windows 桌面（`WinSta0\exebox-*`），而非用户可见的 `WinSta0\Default`。在终端内直接运行、`Start-Process` 或 `explorer.exe` 启动 `a-stand.exe`，窗口与托盘图标都只会出现在看不见的隐藏桌面里，还会占住单实例互斥锁，导致用户自己在真实桌面双击也弹不出窗口。
- **硬性做法**：更新本机 `C:\Users\<user>\AppData\Local\A.stand\` 时，AI **只负责编译、停掉旧进程、复制新文件并确认无隐身 `a-stand.exe` 残留**，然后给出 `a-stand.exe` 路径请用户在真实桌面亲手双击启动。
