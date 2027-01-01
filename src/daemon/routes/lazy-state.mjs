import { sendJson } from '../http-util.mjs';
import { jobSummary } from '../state-snapshot.mjs';
import { stableQuotaDisplay, trayQuotaItems } from '../../core/quotas/projection.mjs';

// Read-only tray projection: shares the main window's retry contract but never schedules
// probes/refresh lanes and degrades to an empty quota list when no stable snapshot exists.
async function trayQuotaItemsFor(ctx) {
  if (!ctx.quotas || !ctx.plugins) return [];
  const snapshot = await stableQuotaDisplay(ctx, { toleratePluginFailure: true });
  return snapshot ? trayQuotaItems(snapshot.items) : [];
}

export function pagination(url) {
  const integer = (key, fallback, max) => {
    const raw = url.searchParams.get(key);
    if (raw === null) return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= (key === 'limit' ? 1 : 0) ? Math.min(n, max) : fallback;
  };
  return { limit: integer('limit', 120, 500), offset: integer('offset', 0, 100000) };
}

const SESSION_FIELDS = ['sessionId', 'role', 'slot', 'title', 'engine', 'modelId', 'modelDisplayName', 'resolvedModel',
  'cwd', 'turns', 'contextPct', 'createdAt', 'updatedAt', 'lastActivityAt', 'status'];

export async function handleLazyState(ctx, req, res, url, segments) {
  if (req.method !== 'GET' || segments.length !== 2) return false;
  const resource = segments[1];
  const { limit, offset } = pagination(url);
  if (resource === 'sessions') {
    let rows = ctx.store.listSessions();
    const role = url.searchParams.get('role');
    if (role) rows = rows.filter(row => row.role === role);
    if (url.searchParams.get('contextControls') === '1') rows = rows.filter(row => Number(row.turns) > 1 && Number(row.contextPct) >= 60);
    sendJson(res, 200, { ok: true, limit, offset, total: rows.length, hasMore: offset + limit < rows.length,
      items: rows.slice(offset, offset + limit).map(row => Object.fromEntries(SESSION_FIELDS.filter(key => key in row).map(key => [key, row[key]]))) });
  } else if (resource === 'jobs') {
    const rows = await ctx.orchestrator.listRecentJobs(offset + limit + 1);
    sendJson(res, 200, { ok: true, limit, offset, hasMore: rows.length > offset + limit,
      items: rows.slice(offset, offset + limit).map(jobSummary) });
  } else if (resource === 'telemetry') {
    sendJson(res, 200, { ...ctx.telemetry.getSummary(Math.min(limit, 500)), perf: ctx.orchestrator.getPerfSummary?.() || null });
  } else if (resource === 'tray-summary') {
    const state = ctx.orchestrator.getTraySummary?.() || await ctx.buildStatePayload(false, false);
    let quotaItems = [];
    try {
      quotaItems = await trayQuotaItemsFor(ctx);
    } catch {
      quotaItems = [];
    }
    sendJson(res, 200, { settings: { enabled: state.settings?.enabled, lang: state.settings?.lang },
      activeCount: state.activeCount ?? state.activeJobs.length,
      activeJobs: state.activeJobs.slice(0, 3).map(({ jobId, role, title, engine, elapsedSec }) => ({ jobId, role, title, engine, elapsedSec })),
      quotaItems, domainVersions: ctx.getDomainVersions?.() || state.domainVersions });
  } else return false;
  return true;
}
