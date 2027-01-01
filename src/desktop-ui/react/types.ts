import type { ReactNode } from "react";

export type PageId =
  | "clients"
  | "activity"
  | "roles"
  | "extensions"
  | "providers"
  | "observability"
  | "settings"
  | "plugins";

export type RoleName = "oracle" | "hephaestus";
export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | (string & {});

export interface JobSummary {
  jobId: string;
  status: JobStatus;
  role?: RoleName | string;
  title?: string;
  engine?: string;
  modelId?: string;
  modelName?: string;
  modelDisplayName?: string;
  resolvedModelName?: string;
  resolvedModel?: string;
  elapsedSec?: number;
  queuePosition?: number;
  createdAt?: number | string;
  [key: string]: unknown;
}

export interface QuotaWindow {
  label?: string;
  windowDurationMins?: number;
  remainingPercent?: number | null;
  usedPercent?: number | null;
  remaining?: number | null;
  limit?: number | null;
  resetsAt?: string | null;
  [key: string]: unknown;
}

export interface QuotaItem {
  engineId?: string;
  profileId?: string;
  channelId?: string;
  provider?: string;
  accountLabel?: string;
  displayMode?: "dual_ring" | "single_ring" | "value_only" | "none" | string;
  windows?: QuotaWindow[];
  [key: string]: unknown;
}

export interface StrategyItem {
  id: string;
  name: string;
  nameEn?: string;
  description?: string;
  descriptionEn?: string;
  prompt?: string;
  wakeupMode?: "batch" | "individual" | string;
  builtin?: boolean;
  [key: string]: unknown;
}

export interface ClientItem {
  id: string;
  label?: string;
  name?: string;
  customName?: string;
  iconKey?: string;
  customIconKey?: string;
  enabled?: boolean;
  connected?: boolean;
  status?: string;
  transport?: string;
  leadTier?: "strong" | "normal" | string;
  totalCalls?: number;
  lastSeenAt?: string;
  [key: string]: unknown;
}

export interface PluginItem {
  id: string;
  name?: string;
  version?: string;
  enabled?: boolean;
  status?: string;
  snapshots?: QuotaItem[];
  [key: string]: unknown;
}

export interface ExtensionItem {
  id?: string;
  name?: string;
  kind?: string;
  enabled?: boolean;
  disabled?: boolean;
  [key: string]: unknown;
}

export interface SettingsState {
  enabled?: boolean;
  lang?: "zh" | "en" | string;
  maxConcurrency?: number;
  defaultEntryConcurrency?: number;
  cliConcurrencyLimits?: Record<string, number>;
  smartStrategies?: StrategyItem[];
  activeStrategyId?: string;
  temporaryNote?: string;
  strategyRevision?: number;
  roles?: Record<string, { queue?: string[]; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface AppState {
  settings: SettingsState;
  activeJobs?: JobSummary[];
  activeCount?: number;
  clients?: ClientItem[];
  plugins?: PluginItem[];
  extensions?: { counts?: { active?: number }; items?: ExtensionItem[]; [key: string]: unknown };
  engines?: Record<string, Record<string, unknown>>;
  daemon?: { host?: string; port?: number; mcpUrl?: string; loopbackAddress?: string; startedAt?: string | number; [key: string]: unknown };
  buildInfo?: { version?: string; gitHash?: string; buildDate?: string; display?: string };
  domainVersions?: Record<string, number>;
  [key: string]: any;
}

export interface UiModal {
  type: string;
  id?: string;
  draft?: any;
  saving?: boolean;
  error?: string;
  confirmDelete?: boolean;
  title?: string;
  message?: string;
  confirmLabel?: string;
  danger?: boolean;
  revision?: number;
  run?: () => unknown;
  [key: string]: any;
}

export interface UiState {
  page: PageId;
  sidebarCollapsed: boolean;
  narrowSidebarOpen: boolean;
  theme: "light" | "dark" | string;
  masterUpdate: boolean | null;
  maskTokens: boolean;
  privacyMask: boolean;
  fatal: string | null;
  authError: boolean;
  offline: boolean;
  modal: UiModal | null;
  toast: string;
  toastKind: "ok" | "error" | string;
  quotaItems: QuotaItem[] | null;
  quotaLoading: boolean;
  quotaLoaded: boolean;
  quotaError: string;
  quotaPage: number;
  updates: any;
  checkingUpdates: boolean;
  cliUpgrade: any;
  trayMode?: boolean;
  resetScroll?: boolean;
  scrollTop?: number;
  [key: string]: any;
}

export interface StoreSnapshot {
  version: number;
  state: AppState | null;
  ui: UiState;
}

export interface TauriInternals {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  metadata?: { currentWindow?: { label?: string } };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __ASTAND_REACT_MOUNTED__?: boolean;
  }
  const __ASTAND_BUILD_VERSION__: string;
  const __ASTAND_BUILD_GIT_HASH__: string;
  const __ASTAND_BUILD_DATE__: string;
  const __ASTAND_BUILD_DISPLAY__: string;
}

export type ChildrenProps = { children?: ReactNode };
