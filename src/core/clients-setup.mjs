import path from "node:path";
import { DEFAULT_DAEMON_URL } from "./constants.mjs";
import { buildMcpEntry } from "./upstream-hosts/catalog.mjs";
import { cleanText } from "./clients-util.mjs";

/**
 * Codex hosts cannot be woken from the background (Mode B `mcp_long_poll`): setup prompts teach
 * staying in `agent_relay_poll` long-poll on original tool handles instead of ending the turn,
 * while Mode A doorbells stay scoped to doorbell-capable hosts only.
 */
function isCodexClient(client) {
  const fields = [client?.iconKey, client?.customIconKey, client?.label, client?.customName, client?.detectedClientName]
    .map((value) => String(value || "").toLowerCase());
  return fields.some((value) => value === "codex" || value.includes("codex") || value.includes("openai"));
}

export function buildClientSetupBundle(client, token, { httpUrl, bridgeScript, rulesFile, skillsFile } = {}) {
  const url = cleanText(httpUrl, 400) || `${DEFAULT_DAEMON_URL}/mcp`;
  const bridge = bridgeScript || path.join(process.cwd(), "dist", "stdio-bridge.mjs");
  const rules = rulesFile || path.join(process.cwd(), "plugin", "rules", "AGENTS.md");
  const skills = skillsFile || path.join(process.cwd(), "plugin", "skills", "agent-relay", "SKILL.md");
  const skillDirectory = path.dirname(skills);
  const customSlot = client.customName;
  const stdioCommand = `node "${bridge}" --url "${url}" --token "${token}"`;

  // The generic prompt keeps its portable Streamable HTTP shape and shares the managed writer.
  const generic = { mcp: { http: { type: "streamableHttp", urlKey: "url", headersKey: "headers" } } };
  const config = transport => ({ mcpServers: {
    "a-stand": buildMcpEntry(generic, { transport, url, token, bridgeScript: bridge }),
  } });
  const httpConfigJson = JSON.stringify(config("http"), null, 2);
  const stdioBridgeConfigJson = JSON.stringify(config("stdio"), null, 2);
  const codex = isCodexClient(client);
  const ruleCount = codex ? 5 : 4;
  const codexWakeZh =
    "Codex 走 Mode B（mcp_long_poll）长轮询：子 Agent 未完结或返回 check-in 时，必须留在当前轮次持续调用 agent_relay_poll 拉取结果直到完成（工具超时 900s 的单次阻塞可达 600–800s）；已有工具句柄原地等待、切勿结束本轮干等或重复派单，切勿使用门铃或 wait-job.mjs。";
  const codexWakeEn =
    "Codex uses Mode B (mcp_long_poll): stay in agent_relay_poll long-poll in the current turn until jobs finish (single waits up to 600–800s for 900s-configured tool timeouts); wait on original tool/cell handles rather than ending the turn or re-dispatching duplicates, and never use a doorbell or wait-job.mjs.";

  const promptZh = [
    `请把 A.stand 常驻代理接入当前 MCP 客户端${customSlot ? `（客户端槽位：${customSlot}）` : ""}。按下面 4 步操作，不要跳过。`,
    "",
    "【1. 添加 MCP 服务器（Streamable HTTP）】",
    "服务器名称：a-stand",
    `URL：${url}`,
    "请求头：",
    `  Authorization: Bearer ${token}`,
    `  X-Astand-Token: ${token}`,
    "",
    "可直接粘贴的 MCP 配置：",
    httpConfigJson,
    "",
    "【2. 如果客户端不支持本地 HTTP MCP，或在 localhost 上弹出 OAuth 授权】",
    "改用随附的 stdio 桥接命令（保持 A.stand 后台守护进程运行，不要停止它）：",
    stdioCommand,
    "",
    "对应的 stdio 配置：",
    stdioBridgeConfigJson,
    "",
    "【3. 同步委托规则与配套 Skill（跨会话长期生效）】",
    `- 常驻规则：读取 ${rules}，并将其内容写入当前客户端的全局/常驻规则文件（建议用 <!-- a-stand:start --> 与 <!-- a-stand:end --> 包裹，方便后续一键剥离）；若不可读取，按以下 ${ruleCount} 条执行：`,
    "  1) oracle：负责方案评审、代码审查与调研；与祝融一样可修改工作区文件，审查时请明确任务边界。",
    "  2) hephaestus：工作区可写的工程师，负责多文件实现、重构与调试，并在交卷前跑测试。",
    "  3) 委托时写清目标、约束与文件路径；同一任务续写才复用 sessionId。",
    "  4) 新任务一律省略 sessionId，让子代理获得干净的上下文与缓存。",
    "- 若当前客户端为 Codex 桌面/CLI，请额外写入规则：Mode B（mcp_long_poll）长任务留在 agent_relay_poll 长轮询直至完成（900s 工具超时可至 600–800s），原地等待已有工具句柄、切勿重复派单或使用门铃；不要主动结束本轮让用户发「继续」，仅在用户主动发起恢复请求时走 recover/ack。",
    ...(codex ? [`  5) ${codexWakeZh}`] : []),
    `- 配套 Skill：如果当前客户端支持本地 Skill 目录（如 Antigravity / Claude Code / Codex / Cursor 等），请将整个 ${skillDirectory} 目录递归复制到客户端的 skills/a-stand/，保留 SKILL.md 和同级 references/*.md 的相对路径，以完整支持异步等待、并行 Worktree 与智能选型（门铃仅限 Mode A 宿主）。`,
    ...(codex
      ? ["- 唤醒边界：本客户端（Codex）后台完成不会自动开新轮；Mode B 长任务请在当前轮次用 agent_relay_poll 持续拉取直到完成，不要结束本轮干等。"]
      : []),
    "",
    "【4. 握手校验】",
    "写入 MCP 配置后，大多数宿主需要用户手动刷新 MCP 或再发送一条消息，才会加载新工具。",
    '如果此时还看不到 a-stand 的工具，请明确提示用户刷新 MCP 或再发一条消息；工具加载后再调用一次 agent_relay_session(action="status") 完成握手并自动回填客户端代号。',
    "返回 enabled/limits 即表示接入成功。",
  ].join("\n");

  const promptEn = [
    `Connect this MCP client to the A.stand resident daemon${customSlot ? ` (client slot: ${customSlot})` : ""}. Follow these 4 steps exactly.`,
    "",
    "[1. Add the MCP server (Streamable HTTP)]",
    "Server name: a-stand",
    `URL: ${url}`,
    "Headers:",
    `  Authorization: Bearer ${token}`,
    `  X-Astand-Token: ${token}`,
    "",
    "Ready-to-paste MCP config:",
    httpConfigJson,
    "",
    "[2. If this client cannot use a local HTTP MCP server, or prompts for OAuth on localhost]",
    "Use the bundled stdio bridge command instead (keep the A.stand background daemon running; never stop it):",
    stdioCommand,
    "",
    "Equivalent stdio config:",
    stdioBridgeConfigJson,
    "",
    "[3. Install delegation rules & bundled Skill (persists across chats)]",
    `- Persistent rules: read ${rules} and add it to this client's global/user rules (wrap with <!-- a-stand:start --> and <!-- a-stand:end --> so it can be cleanly removed later); if unreadable, follow these ${ruleCount} lines:`,
    "  1) oracle: advisor for design, code review and research. Like hephaestus, it can edit the workspace; specify task boundaries.",
    "  2) hephaestus: workspace-write engineer for multi-file implementation, refactors and debugging; runs tests before handing off.",
    "  3) State goal, constraints and file paths in each delegation; reuse sessionId only when continuing the exact same task.",
    "  4) Omit sessionId for every new task so the subagent starts with a clean context and cache.",
    "- For Codex desktop or CLI, add this rule: stay in agent_relay_poll long-poll on Mode B (mcp_long_poll, up to 600–800s per wait on 900s tool-timeout hosts) until completion and wait on original tool handles rather than re-dispatching duplicates; do not end the turn to ask the user for a continue message, only use recover/ack when the user initiates recovery.",
    ...(codex ? [`  5) ${codexWakeEn}`] : []),
    `- Bundled Skill: if this client supports local Skill directories (e.g. Antigravity / Claude Code / Codex / Cursor), recursively copy the entire ${skillDirectory} directory into skills/a-stand/, preserving SKILL.md and its sibling references/*.md paths so async waiting, parallel worktrees and smart model selection work in every new thread (doorbells are Mode A only).`,
    ...(codex
      ? ["- Wake-up boundary: this Codex client never starts a new turn when a background job finishes; keep polling via agent_relay_poll in the current turn until completion instead of ending the turn."]
      : []),
    "",
    "[4. Handshake check]",
    "After writing the MCP config, most hosts require the user to manually refresh MCP or send another message before new tools load.",
    'If the a-stand tools are not visible yet, explicitly tell the user to refresh MCP or send another message; once the tools load, call agent_relay_session(action="status") once to complete the handshake and auto-fill the client name.',
    "A reply with enabled/limits means you are connected.",
  ].join("\n");

  const disconnectPromptZh = [
    "请把 A.stand 常驻代理从当前客户端干净剥离，按下面 3 步操作，不要改动其他无关配置：",
    "",
    "【1. 移除 MCP 配置】",
    "打开当前客户端的 MCP 配置文件，仅删除名为 a-stand 的服务器条目（保留所有其他 MCP 服务器）。",
    "",
    "【2. 清理配套规则与 Skill】",
    "- 如果此前在全局/常驻规则中写入了 <!-- a-stand:start --> ... <!-- a-stand:end --> 区块（或独立的 a-stand 规则文件），将其一并删除。",
    "- 如果此前在本地 Skills 目录安装了名为 a-stand（或 agent-relay）的 Skill 目录，将其删除。",
    "",
    "【3. 确认完成】",
    "不要关闭本机其他程序或修改其他配置。完成后告知用户刷新 MCP 或重启客户端即可彻底解绑，不再出现连接报错。",
  ].join("\n");

  const disconnectPromptEn = [
    "Cleanly disconnect and remove A.stand from this MCP client. Follow these 3 steps without touching unrelated settings:",
    "",
    "[1. Remove MCP server entry]",
    "Open this client's MCP configuration file and delete ONLY the server entry named a-stand (keep all other MCP servers intact).",
    "",
    "[2. Remove bundled rules and Skill]",
    "- If an <!-- a-stand:start --> ... <!-- a-stand:end --> block (or dedicated a-stand rules file) was added to global/user rules, remove it.",
    "- If a local Skill folder named a-stand (or agent-relay) was installed in this client's skills directory, remove it.",
    "",
    "[3. Confirm cleanup]",
    "Do not modify unrelated tools or stop other local apps. Tell the user to refresh MCP or restart the client so no stale connection errors remain.",
  ].join("\n");

  return {
    httpUrl: url,
    token,
    stdioCommand,
    httpConfigJson,
    stdioBridgeConfigJson,
    promptZh,
    promptEn,
    disconnectPromptZh,
    disconnectPromptEn,
  };
}
