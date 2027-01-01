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
  const activeJobs = (light.activeJobs || []).map(jobSummary);
  const runningCount = light.runningCount ?? activeJobs.filter((j) => j.status === 'running').length;
  const queuedCount = light.queuedCount ?? activeJobs.filter((j) => j.status === 'queued').length;
  const maxConcurrency = light.settings?.maxConcurrency || 1;
  const freeSlots = light.freeSlots ?? Math.max(0, maxConcurrency - runningCount);
  const queueLimit = light.queueLimit ?? 20;
  return {
    ...light,
    runningCount,
    queuedCount,
    freeSlots,
    queueLimit,
    limits: {
      freeSlots,
      defaultEntryConcurrency: light.limits?.defaultEntryConcurrency ?? light.settings?.defaultEntryConcurrency ?? 2,
      queuedCount,
      queueLimit,
      ...(light.limits || {}),
    },
    extensions: extensionSummary(dashboard.extensions), activeJobs,
    interruptedJobs: (light.interruptedJobs || []).map(jobSummary).slice(0, 20),
  };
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
