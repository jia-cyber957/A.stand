import { bilingual } from "../../../core/formatting.js";
import { loadVisiblePanel } from "../../../core/lazy-panels.js";
import { refreshState } from "../../../core/ui-runtime.js";

export async function refreshExtensions(): Promise<void> {
  await refreshState({ silent: true });
  await loadVisiblePanel("extensions", true);
}

export const KIND_TABS = ["skill", "mcp", "template"] as const;
export type ExtensionKind = (typeof KIND_TABS)[number];

export const KIND_META: Record<string, { icon: string; zh: string; en: string }> = {
  skill: { icon: "spark", zh: "Skill 技能", en: "Skills" },
  mcp: { icon: "link", zh: "子 Agent MCP", en: "Subagent MCP" },
  template: { icon: "layers", zh: "模板与产物", en: "Templates" },
};

export const ROLE_LABELS: Record<string, { zh: string; en: string }> = {
  oracle: { zh: "白泽", en: "Oracle" },
  hephaestus: { zh: "祝融", en: "Hephaestus" },
};

export const MOUNT_OPTIONS: [string, string, string][] = [
  ["inject", "常驻注入", "Inject"],
  ["path_index", "按需读路径", "Path index"],
];

export const MOUNT_BADGES: Record<string, [string, string]> = {
  inject: ["常驻注入", "Inject"],
  path_index: ["按需读路径", "Path index"],
};

export interface ExtensionRecord {
  id?: string;
  name?: string;
  kind?: string;
  description?: string;
  roles?: string[];
  enabled?: boolean;
  builtin?: boolean;
  sourcePath?: string;
  managedPath?: string;
  mountMode?: string;
  content?: string;
  transport?: string;
  url?: string;
  command?: string;
  args?: string[];
  envKeys?: string[];
  [key: string]: unknown;
}

export interface ScanRow {
  name: string;
  relativePath: string;
  charCount: number;
  recommendedMountMode?: string;
  alreadyExists?: boolean;
  sourcePath: string;
  selected?: boolean;
  [key: string]: unknown;
}

export interface ExtensionScan {
  loading: boolean;
  error: string;
  empty: boolean;
  items: ScanRow[];
  scannedPath: string;
  truncated: boolean;
}

export function emptyScan(): ExtensionScan {
  return { loading: false, error: "", empty: false, items: [], scannedPath: "", truncated: false };
}

export function kindLabel(kind: string): string {
  const meta = KIND_META[kind] || KIND_META.skill;
  return bilingual(meta.zh, meta.en);
}

export function roleLabel(role: string): string {
  const labels = ROLE_LABELS[role];
  return labels ? bilingual(labels.zh, labels.en) : role;
}

export function mountLabel(mode: string | undefined): string {
  const pair = MOUNT_BADGES[mode || ""] || MOUNT_BADGES.path_index;
  return bilingual(pair[0], pair[1]);
}

export function metaLine(item: ExtensionRecord): string {
  if (item.kind === "mcp") {
    if (item.transport === "stdio") return [item.command, ...(item.args || [])].filter(Boolean).join(" ");
    return item.url || "";
  }
  return item.sourcePath || item.managedPath || "";
}

export function matchesSearch(item: ExtensionRecord, rawSearch: string): boolean {
  const search = rawSearch.trim().toLowerCase();
  if (!search) return true;
  return [item.name, item.description, item.sourcePath, item.managedPath, item.url, item.command]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(search));
}

export function normalizeExtensionBody(draft: any): Record<string, unknown> {
  const body: Record<string, unknown> = {
    kind: draft.kind,
    name: draft.name,
    description: draft.description,
    roles: draft.roles,
  };
  if (draft.kind === "mcp") {
    Object.assign(body, {
      transport: draft.transport,
      url: draft.url,
      command: draft.command,
      args: String(draft.args || "").split(/\s+/).filter(Boolean),
      envKeys: String(draft.envKeys || "").split(/[\s,]+/).filter(Boolean),
    });
  } else {
    Object.assign(body, { mountMode: draft.mountMode, sourcePath: draft.sourcePath, content: draft.content });
  }
  return body;
}
