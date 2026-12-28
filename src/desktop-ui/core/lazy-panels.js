import { state } from './ui-state.js';

let host;
export function configurePanels(callbacks) { host = callbacks; }

export const panels = {
  sessions: { key: '', data: null, loading: false, error: '' },
  telemetry: { key: '', data: null, loading: false, error: '' },
  extensions: { key: '', data: null, loading: false, error: '' },
};
let epoch = 0;
export function clearPanels() {
  epoch++;
  for (const panel of Object.values(panels)) Object.assign(panel, { key: '', data: null, signature: '', loading: false, error: '' });
}

export function mergePanels(next) {
  if (!panels.sessions.data && !panels.extensions.data && !panels.telemetry.data) return next;
  return { ...next, ...(panels.sessions.data && { sessions: panels.sessions.data }),
    ...(panels.extensions.data && { extensions: { ...next.extensions, items: panels.extensions.data.items } }),
    ...(panels.telemetry.data && { telemetry: panels.telemetry.data.telemetry,
      recentJobs: panels.telemetry.data.jobs, perf: panels.telemetry.data.perf }) };
}

export async function loadVisiblePanel(page, retry = false) {
  const kind = page === 'observability' ? 'telemetry' : page === 'extensions' ? 'extensions' : '';
  if (!kind || !state) return;
  const panel = panels[kind];
  const key = `${state.daemon?.startedAt}|${state.domainVersions?.[kind === 'extensions' ? 'extensions' : 'jobs'] ?? 0}`;
  if (panel.loading || (!retry && panel.key === key)) return;
  let redraw = !panel.data || Boolean(panel.error);
  panel.key = key;
  panel.loading = true;
  panel.error = '';
  const generation = epoch;
  if (redraw) host.scheduleRender();
  try {
    let data;
    if (kind === 'extensions') {
      data = await host.api('/api/extensions');
      if (!Array.isArray(data?.items)) throw new Error('Extensions unavailable');
    } else {
      const [telemetry, jobs] = await Promise.all([host.api('/api/telemetry?limit=30'), host.api('/api/jobs?limit=120&offset=0')]);
      if (!telemetry || !Array.isArray(jobs?.items)) throw new Error('Telemetry unavailable');
      data = { telemetry, jobs: jobs.items, perf: telemetry.perf };
    }
    if (generation !== epoch) return;
    const signature = JSON.stringify(data);
    redraw ||= signature !== panel.signature;
    panel.signature = signature;
    panel.data = data;
    if (state) Object.assign(state, mergePanels(state));
  } catch (error) {
    if (generation !== epoch) return;
    panel.error = error.message;
    redraw = true;
  } finally {
    if (generation === epoch) { panel.loading = false; if (redraw) host.scheduleRender(); }
  }
}
