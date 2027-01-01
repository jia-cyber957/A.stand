declare module "*job-groups.js" {
  export const PINNED_RUNNING_MAX: number;
  export const HISTORY_PREVIEW_MAX: number;
  export function projectRootOf(job: any): string;
  export function jobProjectName(job: any): string;
  export function jobActivityTs(job: any): number;
  export function buildJobGroups(jobs: any[], resolveUpstream: (job: any) => any): any[];
  export function decideExpandedGroups(groups: any[], opts?: any): Set<string>;
  export function splitPinnedRunning(running: any[], expanded?: boolean): { shown: any[]; hidden: any[] };
  export function splitGroupHistory(group: any, expanded?: boolean): { shown: any[]; hidden: any[] };
}

declare module "*job-meta.js" {
  export function createJobMeta(deps: any): any;
}

declare module "*markdown.js" {
  export function renderMarkdown(esc: (value: unknown) => string, text: string): string;
}

declare module "*stream-blocks.js" {
  export function buildStreamBlocks(activities: any[]): any[];
}

declare module "*stream-signature.js" {
  export function computeDetailSignature(job: any): string;
  export function countGeneratedChars(job: any): number;
  export function streamWindowHint(job: any): { shownChars: number; totalChars: number } | null;
}

declare module "*text-utils.js" {
  export function normText(value: unknown): string;
  export function formatErrorSnippet(value: unknown): string;
  export function splitAstandFooter(text: string): { body: string; footer: string };
}

declare module "*engine-swap.js" {
  export function formatHandoffAt(value: unknown): string;
}

declare module "*icons-brands.js" {
  export const CLIENT_ICON_KEYS: string[];
}

declare module "*host-cards.js" {
  export function normalizeUpstreamHosts(raw: unknown): any[];
}
