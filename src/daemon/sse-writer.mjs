export const SSE_HEARTBEAT = 'event: ping\ndata: {}\n\n';
const writers = new WeakMap();

/** One pending frame per event type: newer refresh vectors supersede blocked ones. */
export function createSseWriter(res, { timeoutMs = 20000, maxBytes = 65536, onClose = () => {} } = {}) {
  let blocked = false;
  let closed = false;
  let timer;
  const pending = new Map();
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    pending.clear();
    res.off('drain', drain);
    onClose();
  };
  const disconnect = () => { close(); res.destroy(); };
  const send = (frame) => {
    if (closed) return;
    if (blocked) {
      for (const part of frame.split('\n\n').filter(Boolean)) {
        const key = /^event: (.+)$/m.exec(part)?.[1] || 'retry';
        let next = part + '\n\n';
        if (pending.has(key) && key !== 'ping') {
          try {
            const before = JSON.parse(/^data: (.+)$/m.exec(pending.get(key))[1]);
            const after = JSON.parse(/^data: (.+)$/m.exec(part)[1]);
            const versions = { ...before.domainVersions };
            for (const [domain, version] of Object.entries(after.domainVersions || {})) versions[domain] = Math.max(versions[domain] || 0, version);
            next = `event: ${key}\ndata: ${JSON.stringify({ ...after,
              domains: [...new Set([...(before.domains || []), ...(after.domains || [])])],
              reasons: [...new Set([...(before.reasons || []), ...(after.reasons || [])])], domainVersions: versions,
            })}\n\n`;
          } catch { /* Non-refresh frames simply replace their predecessor. */ }
        }
        pending.set(key, next);
      }
      if ([...pending.values()].reduce((n, value) => n + Buffer.byteLength(value), 0) > maxBytes) disconnect();
      return;
    }
    try {
      if (!res.write(frame)) {
        blocked = true;
        timer = setTimeout(disconnect, timeoutMs);
        timer.unref?.();
      }
    } catch { disconnect(); }
  };
  function drain() {
    blocked = false;
    clearTimeout(timer);
    const frame = [...pending.values()].join('');
    pending.clear();
    if (frame) send(frame);
  }
  res.on('drain', drain);
  res.once('close', close);
  res.once('error', disconnect);
  const writer = { send, close };
  writers.set(res, writer);
  return writer;
}

export function writeSse(res, frame) { writers.get(res)?.send(frame); }
