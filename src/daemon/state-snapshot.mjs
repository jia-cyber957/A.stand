import crypto from 'node:crypto';

export function jobSummary(job) {
  // Explicit exclusion of stream/body fields, also for legacy snapshots.
  const { prompt, promptPreview, finalText, result, activities, recentActivities, detail, ...summary } = job;
  for (const key of ['lastSummary', 'lastAction', 'error', 'title']) {
    if (typeof summary[key] === 'string') summary[key] = summary[key].slice(0, key === 'title' ? 200 : 400);
  }
  return summary;
}

export function lightDashboard(dashboard) {
  const { sessions, recentJobs, telemetry, receipts, ...light } = dashboard;
  return { ...light, extensions: extensionSummary(dashboard.extensions), activeJobs: (light.activeJobs || []).map(jobSummary),
    interruptedJobs: (light.interruptedJobs || []).map(jobSummary).slice(0, 20) };
}

export function extensionSummary(extensions) {
  return { version: extensions?.version || 1, counts: extensions?.counts || {} };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

export function createSnapshotCache() {
  let cached;
  return {
    invalidate() { cached = null; },
    encode(payload) {
      const json = JSON.stringify(payload);
      const etag = '"' + crypto.createHash('sha256').update(json).digest('hex') + '"';
      if (cached?.etag !== etag) cached = { etag, bytes: Buffer.from(json), value: freeze(JSON.parse(json)) };
      return cached;
    },
  };
}
