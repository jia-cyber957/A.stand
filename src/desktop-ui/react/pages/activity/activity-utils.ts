import { ui } from "../../../core/ui-state.js";
import { clientIconSvg, engineIconSvg, iconSvg } from "../../../core/icons.js";
import { t } from "../../../core/translations.js";
import { createJobMeta } from "../../../pages/activity/job-meta.js";
import { buildJobGroups, jobActivityTs } from "../../../pages/activity/job-groups.js";
import { visibleClients } from "../../../pages/upstreams/client-data.js";
import type { AppState } from "../../types";

export type Lang = (zh: string, enText: string) => string;
export interface UpstreamInfo { label: string; iconKey: string }
export interface JobMeta {
  isManualStop(job: any): boolean;
  resolveUpstream(job: any): UpstreamInfo;
  resolveJobEngine(job: any): { id: string; label: string };
  resolveJobRoute(job: any): { eng: { id: string; label: string }; channel: string; model: string };
  resolveEngineSwap(job: any): null | { fromEngine: string; toEngine: string; fromModelName: string; toModelName: string; chain: any[] };
}

const ENGINE_NAMES: Record<string, string> = {
  codex: "Codex", agy: "Antigravity", antigravity: "Antigravity", claude: "Claude Code",
  "claude-code": "Claude Code", cursor: "Cursor", workbuddy: "WorkBuddy", codebuddy: "CodeBuddy",
  dsh: "DeepSeek", deepseek: "DeepSeek", minimax: "MiniMax", opencode: "OpenCode", kimi: "Kimi",
};

export const makeLang = (isEnglish: boolean): Lang => (zh, enText) => (isEnglish ? enText : zh);

export function engineLabelText(id: string): string {
  const key = String(id || "").trim().toLowerCase();
  return ENGINE_NAMES[key] || id || "CLI";
}

function iconKeyFrom(rawValue: string): string {
  const raw = String(rawValue || "").trim().toLowerCase();
  if (/anti.?gravity|gemini|agy/.test(raw)) return "antigravity";
  if (/codex|openai|gpt/.test(raw)) return "codex";
  if (/claude|anthropic/.test(raw)) return "claude-code";
  if (/cursor/.test(raw)) return "cursor";
  if (/work.?buddy|buddy/.test(raw)) return "workbuddy";
  if (/windsurf|codeium/.test(raw)) return "windsurf";
  if (/vs.?code/.test(raw)) return "vscode";
  return raw || "generic";
}

function maskPrivacy(raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.includes("@")) { const [u, d] = s.split("@"); return `${u.slice(0, 2)}***@${d}`; }
  return s.length <= 4 ? "••••" : `${s.slice(0, 2)}••••${s.slice(-2)}`;
}

export function createActivityMeta(getState: () => AppState | null): JobMeta {
  return createJobMeta({
    getState,
    findClient: (id: string) => visibleClients().find((c: any) => c.id === id) || null,
    normalizeClientIconKey: iconKeyFrom,
    engineLabel: engineLabelText,
    isMasked: () => Boolean(ui.privacyMask),
    maskText: maskPrivacy,
  });
}

export const isLiveJob = (job: any): boolean => job?.status === "running" || job?.status === "queued";
export const isQueuedJob = (job: any): boolean => job?.status === "queued";

export function modelDisplayOf(job: any): string {
  return String(job?.modelDisplayName || job?.modelId || "").trim();
}

export function modelRawOf(job: any): string {
  return String(job?.resolvedModelName || job?.resolvedModel || job?.modelId || "").trim();
}

/** Hover title only exposes the internal model id when it differs from the display label. */
export function modelHoverTitle(job: any): string | undefined {
  const display = modelDisplayOf(job);
  const raw = modelRawOf(job);
  return raw && raw !== display ? raw : undefined;
}

export function fallbackModelNames(entry: any, job: any, side: "from" | "to"): { label: string; raw?: string } {
  const prefix = side === "from" ? "from" : "to";
  const label = String(entry?.[`${prefix}ModelDisplayName`] || entry?.[`${prefix}ModelName`] || entry?.[`${prefix}ModelId`] || "").trim()
    || (side === "to" ? modelDisplayOf(job) : "");
  const rawCandidate = String(entry?.[`${prefix}RawModelName`] || entry?.[`${prefix}ModelId`] || "").trim();
  const raw = rawCandidate && rawCandidate !== label
    ? rawCandidate
    : side === "to" && !entry?.toModelName && !entry?.toModelDisplayName
      ? modelHoverTitle(job)
      : undefined;
  return { label: label || engineLabelText(entry?.[`${prefix}Engine`]), raw };
}

export function buildLiveGroups(jobs: any[], meta: JobMeta): any[] {
  const groups = buildJobGroups(jobs, meta.resolveUpstream);
  for (const g of groups) {
    const all = [...(g.running || []), ...(g.history || [])];
    const live = all.filter(isLiveJob).sort((a, b) => jobActivityTs(b) - jobActivityTs(a));
    const history = all.filter((j) => !isLiveJob(j)).sort((a, b) => jobActivityTs(b) - jobActivityTs(a));
    g.running = live;
    g.history = history;
    g.jobs = [...live, ...history];
    g.total = all.length;
    g.runningCount = live.length;
    g.hasRunning = live.length > 0;
    g.queuedCount = live.filter(isQueuedJob).length;
  }
  groups.sort((a: any, b: any) => b.latestTs - a.latestTs || b.runningCount - a.runningCount || a.key.localeCompare(b.key));
  return groups;
}

export function statusMetaOf(job: any, L: Lang): { cls: string; label: string } {
  if (job?.status === "queued") return { cls: "queued", label: L("排队中", "Queued") };
  if (job?.status === "running") return { cls: "green", label: L("运行中", "Running") };
  if (job?.status === "failed") return { cls: "red", label: t("jobStatusFailed") };
  if (job?.status === "interrupted") {
    const manual = job?.stopReason === "manual_stop" || job?.error === "Stopped manually";
    return { cls: "amber", label: manual ? L("已手动停止", "Stopped") : t("jobStatusInterrupted") };
  }
  return { cls: "blue", label: t("jobStatusCompleted") };
}

export function queuePositionText(job: any, L: Lang): string {
  const pos = Number(job?.queuePosition);
  return isQueuedJob(job) && Number.isFinite(pos) && pos > 0 ? L(`排队 #${Math.round(pos)}`, `Queue #${Math.round(pos)}`) : "";
}

export function fmtDurationSec(sec: unknown): string {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 60) return `${Math.round(n * 10) / 10}s`;
  const total = Math.round(n);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return `${m}m ${s}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtDurationMs(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  return n < 1000 ? `${Math.round(n)}ms` : fmtDurationSec(n / 1000);
}

export function fmtRelativeTime(value: unknown, L: Lang): string {
  if (!value) return t("never");
  const ts = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(ts)) return t("never");
  const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (mins < 1) return t("justNow");
  if (mins < 60) return L(`${mins} 分钟前`, `${mins}m ago`);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return L(`${hours} 小时前`, `${hours}h ago`);
  return L(`${Math.floor(hours / 24)} 天前`, `${Math.floor(hours / 24)}d ago`);
}

export function iconMarkup(name: string, size = 18): string { return iconSvg(name, size); }
export function engineSvg(id: string, size = 20): string { return engineIconSvg(id, size); }
export function clientSvg(key: string, size = 14): string { return clientIconSvg(key, size); }

export function resolveChannelName(job: any, appState: AppState | null): string {
  const direct = String(job?.channelName || "").trim();
  if (direct) return direct;
  const modelId = job?.modelId;
  if (!modelId) return "";
  for (const ch of (appState?.settings as any)?.channels || []) {
    if (ch?.models?.some((m: any) => m.id === modelId)) return String(ch.name || "").trim();
  }
  const found = ((appState?.settings as any)?.models || []).find((m: any) => m.id === modelId);
  return found?.channelName ? String(found.channelName) : "";
}

export function currentUiState() { return ui; }
