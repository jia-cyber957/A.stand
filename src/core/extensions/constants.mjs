/**
 * Shared constants for the Skills / Subagent MCP / Templates registry.
 */

export const EXTENSION_KINDS = ["skill", "mcp", "template"];
export const EXTENSION_ROLES = ["oracle", "hephaestus"];
export const INJECT_ITEM_MAX = 2_000;
export const INJECT_TOTAL_MAX = 6_000;
export const STORE_VERSION = 1;

export const SECTION_SEP = "\n\n";
export const INJECTED_SECTION_HEAD = "[A.stand · Skills & Templates (Turn 1)]\n";
export const INDEX_SECTION_HEAD = "[A.stand · On-demand Skills & Templates]";
export const MCP_SECTION_HEAD = "[A.stand · Subagent MCP (metadata only)]";
// Leave enough of the Turn-1 budget for discoverable path_index / MCP rows even
// when injected skills are greedy; the exact remainder is recomputed after fit.
export const AUX_BUDGET_RESERVE = 1_500;

export const CONTENT_STORE_MAX = 120_000;
export const MCP_SECRET_FIELDS = /^(?:apiKey|token|secret|password|authorization|headers)$/i;

/** Auto mount-mode boundary: short bodies are injected, long ones become a path index. */
export const AUTO_INJECT_MAX = 1_200;

/** Unified internal hosting layout: `<dataDir>/extensions/<kind-plural>/<id>/<file>`. */
export const MANAGED_ROOT_DIR = "extensions";
export const MANAGED_DIR_NAMES = { skill: "skills", template: "templates" };
export const MANAGED_FILE_NAMES = { skill: "SKILL.md", template: "template.md" };

/** Safety rails for the recursive local `SKILL.md` scan. */
export const SCAN_MAX_DEPTH = 8;
export const SCAN_MAX_ENTRIES = 400;
export const SCAN_SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target"]);

export const BUILTIN_SEED = [
  {
    id: "builtin-modular-files",
    kind: "skill",
    name: "单文件红线与模块化",
    description: "示例护栏（默认关闭）：限制单文件体积，按模块/页面拆文件，防止堆出巨型文件",
    enabled: false,
    roles: ["hephaestus"],
    builtin: true,
    mountMode: "inject",
    sourcePath: "",
    content:
      "单文件体积红线：新功能按模块/页面拆分为独立小文件，新增源码文件 >500 行审慎评估、硬上限 ≤800 行，历史大文件只减不增，严禁把所有视图或样式硬塞进单个巨型文件（除非工单明确指定单文件）。",
  },
  {
    id: "builtin-test-integrity",
    kind: "skill",
    name: "测试防作弊护栏",
    description: "示例护栏（默认关闭）：严禁删减或放宽已有断言凑全绿，验证必须带明确超时",
    enabled: false,
    roles: ["oracle", "hephaestus"],
    builtin: true,
    mountMode: "inject",
    sourcePath: "",
    content:
      "测试防作弊：严禁删除、跳过或放宽已有断言来凑测试通过；运行命令和测试必须附带超时上限，测完清理临时文件与子进程，不留常驻前台进程。",
  },
];
