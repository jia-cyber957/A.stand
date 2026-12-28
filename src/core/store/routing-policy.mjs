// Browser and daemon share IDs, never keys. All selections resolve through the channel library.
export const MOUNTS = Object.freeze(["codex", "claude-code", "opencode", "codebuddy"]);
export const API_TIERS = Object.freeze(["T1", "T2", "T3"]);
export function mountId(engine, modelId) {
  return 'via:' + engine + ':' + modelId;
}
export function parseMount(id) {
  const m = /^via:([^:]+):(.+)$/.exec(String(id));
  return m && MOUNTS.includes(m[1]) ? { engine:m[1], modelId:m[2] } : null;
}
export function channelSource(channels, id) {
  if (typeof id !== "string" || !id) return null;
  for (const channel of channels || []) {
    const model = channel.models.find(row => row.id === id);
    if (model) return { channel, model };
  }
  return null;
}
export function mayUseChannel(channel) {
  if (!channel || channel.enabled === false) return false;
  try {
    const u = new URL(channel.baseUrl);
    const host = u.hostname.toLowerCase();
    if (!host || u.username || u.password || u.hash || u.search || u.href.includes("\\") ||
        /^(?:169\.254\.|0\.0\.0\.0$|metadata\.|100\.100\.100\.200$|\[(?:fe80:|fd00:ec2:|::ffff:|::\]))/.test(host)) return false;
    // Private HTTP only for explicitly configured loopback / LAN gateways; never follow redirects.
    return u.protocol === "https:" || (u.protocol === "http:" &&
      /^(?:127\.0\.0\.1|localhost|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(host));
  } catch { return false; }
}
export function cleanFallbacks(channels, value) {
  const slots = {};
  for (const key of API_TIERS) {
    const id = value?.[key];
    if (channelSource(channels, id)) slots[key] = id;
  }
  return slots;
}
export function updateRouting(settings, patch) {
  if (Object.hasOwn(patch, "temporaryNote")) {
    const value = patch.temporaryNote;
    if (typeof value !== "string" || value.trim().length > 200 || value.includes("\0"))
      throw Object.assign(new Error("临时纸条最多 200 字"), { status:400 });
    settings.temporaryNote = value.trim();
  }
  if (!Object.hasOwn(patch,"apiFallbacks")) return;
  const updates = patch.apiFallbacks;
  if (!updates || typeof updates !== "object" || Array.isArray(updates))
    throw Object.assign(new Error("Invalid API fallback settings"), { status:400 });
  const next = cleanFallbacks(settings.channels, settings.apiFallbacks);
  for (const [tier,id] of Object.entries(updates)) {
    if (!API_TIERS.includes(tier)) throw Object.assign(new Error("Unknown tier"), {status:400});
    if (id === null || id === "") { delete next[tier]; continue; }
    const source = channelSource(settings.channels,id);
    if (!mayUseChannel(source?.channel)) throw Object.assign(new Error("该渠道已停用、不可用或不存在"), { status:400 });
    next[tier] = id;
  }
  settings.apiFallbacks = next;
}
