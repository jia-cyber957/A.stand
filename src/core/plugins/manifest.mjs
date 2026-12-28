import { pluginError } from "./codes.mjs";

const ID = /^[a-z][a-z0-9-]{1,62}$/;
const SLOT = /^[a-z][a-z0-9_-]{0,47}$/;
const SAFE_COMPONENT = /^[\p{L}\p{N}_.@+ -]{1,120}$/u;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const BINDING_SLUG = /^[a-z0-9_-]{1,40}$/;

export function pluginId(value) {
  if (typeof value !== "string" || !ID.test(value) || RESERVED.test(value)) throw new Error("Invalid plugin ID");
  return value;
}

export function packagePath(value) {
  if (typeof value !== "string" || value.length > 350) throw new Error("Invalid plugin package path");
  const parts = value.split("/");
  if (parts.some((part) => !SAFE_COMPONENT.test(part) || part === "." || part === ".." ||
      part.endsWith(".") || part.endsWith(" ") || RESERVED.test(part))) {
    throw new Error("Unsafe plugin package path");
  }
  return value;
}

function string(value, max, field) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid plugin ${field}`);
  }
  return value.trim();
}

function slots(raw = [], domains) {
  if (!Array.isArray(raw) || raw.length > 16) throw new Error("Invalid plugin credential scope");
  const seen = new Set();
  return raw.map((slot) => {
    if (!slot || typeof slot !== "object" || typeof slot.id !== "string" || !SLOT.test(slot.id) || seen.has(slot.id)) {
      throw new Error("Invalid or duplicate plugin credential slot");
    }
    seen.add(slot.id);
    const scoped = Object.hasOwn(slot, "domains");
    const scope = scoped ? slot.domains : domains;
    if (!Array.isArray(scope) || scope.some((domain) => !domains.includes(domain))) {
      throw new Error("Credential scope exceeds allowed domains");
    }
    if (slot.fileExtension !== undefined && slot.fileExtension !== ".info") throw new Error("Unsupported credential file type");
    if (slot.localSign !== undefined && typeof slot.localSign !== "boolean") {
      throw new Error("Invalid plugin local signing scope");
    }
    // Only an explicitly declared domain list makes the slot domain-scoped. A slot that inherits
    // the manifest's whole allow-list stays readable by its own worker (legacy behaviour).
    const domainScoped = scoped;
    // Host-held login credentials are inject-only by construction: an internal slot must name
    // an explicit domain subset so a worker can never read the plaintext.
    if (slot.internal === true && !domainScoped) {
      throw new Error("Internal host credentials must be domain-scoped");
    }
    return { id: slot.id, label: string(slot.label, 100, "credential label"), domains: [...new Set(scope)],
      domainScoped, internal: slot.internal === true, ...(slot.localSign === true ? { localSign: true } : {}),
      ...(slot.fileExtension ? { fileExtension: slot.fileExtension } : {}) };
  });
}

function quotaBinding(raw, credentials) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid plugin quota binding");
  const engineId = raw.engineId;
  const region = raw.region;
  const channelId = raw.channelId;
  if (typeof engineId !== "string" || !BINDING_SLUG.test(engineId) ||
      typeof region !== "string" || !BINDING_SLUG.test(region) ||
      (channelId !== undefined && (typeof channelId !== "string" || !BINDING_SLUG.test(channelId)))) {
    throw new Error("Invalid plugin quota binding");
  }
  if (typeof raw.credentialSlot !== "string" || !credentials.some((slot) => slot.id === raw.credentialSlot)) {
    throw new Error("Plugin quota binding requires a declared credential slot");
  }
  return { engineId, region, ...(channelId && { channelId }), credentialSlot: raw.credentialSlot };
}

export function validateManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || (raw.apiVersion ?? 1) !== 1) {
    throw pluginError("unsupported_version", "Unsupported plugin manifest version");
  }
  const entry = packagePath(raw.entry);
  if (!entry.endsWith(".mjs")) throw new Error("Plugin entry must be an ES module (.mjs)");
  const version = string(raw.version, 64, "version");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("Invalid plugin version");
  }
  if (!Array.isArray(raw.allowedDomains) || raw.allowedDomains.length > 32 ||
      raw.allowedDomains.some((domain) => typeof domain !== "string" || !DOMAIN.test(domain))) {
    throw new Error("Plugin domains must be exact DNS names");
  }
  const allowedDomains = [...new Set(raw.allowedDomains.map((domain) => domain.toLowerCase()))];
  if (raw.pages !== undefined && (!Array.isArray(raw.pages) || raw.pages.length > 16 ||
      raw.pages.some((page) => !page || typeof page !== "object" || Array.isArray(page)))) {
    throw new Error("Invalid plugin pages");
  }
  if (raw.marketplace !== undefined && (!raw.marketplace || typeof raw.marketplace !== "object" || Array.isArray(raw.marketplace))) {
    throw new Error("Invalid plugin marketplace metadata");
  }
  const options = raw.authorizationOptions ?? [];
  if (!Array.isArray(options) || options.length > 8 || options.some((option) =>
    !option || typeof option.id !== "string" || !SLOT.test(option.id)) ||
    new Set(options.map((option) => option.id)).size !== options.length) throw new Error("Invalid plugin authorization options");
  if (raw.crossCli !== undefined && typeof raw.crossCli !== "boolean") throw new Error("Invalid plugin cross-CLI scope");
  const credentials = slots(raw.credentials, allowedDomains);
  return {
    apiVersion: 1, id: pluginId(raw.id), name: string(raw.name, 100, "name"), version,
    author: string(raw.author, 100, "author"), license: string(raw.license, 80, "license"),
    entry, risk: "high", hasCode: true, allowedDomains, credentials,
    authorization: raw.authorization === true,
    authorizationOptions: options.map(({ id, label }) => ({ id, label: string(label, 80, "authorization label") })),
    ...(raw.crossCli === true ? { crossCli: true } : {}),
    ...(raw.quotaBinding ? { quotaBinding: quotaBinding(raw.quotaBinding, credentials) } : {}),
    ...(raw.pages ? { pages: structuredClone(raw.pages) } : {}),
    ...(raw.marketplace ? { marketplace: structuredClone(raw.marketplace) } : {}),
  };
}

/** Special-risk capabilities that require the second confirmation and a reviewed manifest. */
export function manifestRequiresSpecial(manifest) {
  return manifest?.crossCli === true || (manifest?.credentials || []).some((slot) => slot.localSign === true);
}

/** Effective worker access: an explicitly domain-scoped slot is host-injected only, so the
 * worker can never read its plaintext; anything else is worker-readable. Mirrors the
 * toolbox rule without importing it (manifest stays a leaf module). */
function workerCanReadPlaintext(manifest, slot) {
  if (!slot) return false;
  const allowed = new Set(manifest?.allowedDomains || []);
  const domains = Array.isArray(slot.domains) ? slot.domains : [];
  const domainScoped = slot.domainScoped === true || (domains.length > 0 && domains.length < allowed.size);
  return !domainScoped;
}

function quotaBindingKey(manifest) {
  const binding = manifest?.quotaBinding;
  if (!binding) return null;
  return JSON.stringify({ engineId: binding.engineId, region: binding.region,
    channelId: binding.channelId || null, credentialSlot: binding.credentialSlot });
}

function permissionFingerprint(manifest) {
  return JSON.stringify({
    domains: [...new Set(manifest.allowedDomains || [])].sort(),
    credentials: (manifest.credentials || []).map((slot) => ({
      id: slot.id, domains: [...new Set(slot.domains || [])].sort(), localSign: slot.localSign === true,
      fileExtension: slot.fileExtension || null, domainScoped: slot.domainScoped === true,
      workerReadable: workerCanReadPlaintext(manifest, slot), internal: slot.internal === true,
    })).sort((a, b) => a.id.localeCompare(b.id)),
    authorization: manifest.authorization === true,
    authorizationOptions: (manifest.authorizationOptions || []).map((option) => option.id).sort(),
    crossCli: manifest.crossCli === true,
    quotaBinding: quotaBindingKey(manifest),
  });
}

/**
 * Compare an already-approved manifest with a candidate. Only additions matter here: removing a
 * domain, a slot or the browser capability always narrows the permission and may sync silently.
 */
export function permissionDelta(current, candidate) {
  const before = current?.allowedDomains || [];
  const after = candidate?.allowedDomains || [];
  const addedDomains = after.filter((domain) => !before.includes(domain));
  const addedPermissions = [];
  if (candidate?.authorization === true && current?.authorization !== true) addedPermissions.push("authorization");
  if (candidate?.crossCli === true && current?.crossCli !== true) addedPermissions.push("cross-cli");
  const beforeById = new Map((current?.credentials || []).map((slot) => [slot.id, slot]));
  for (const slot of candidate?.credentials || []) {
    const previous = beforeById.get(slot.id);
    if (!previous) {
      addedPermissions.push(`credential:${slot.id}`);
    } else {
      const exposed = (slot.domains || []).filter((domain) => !(previous.domains || []).includes(domain));
      for (const domain of exposed) {
        addedDomains.push(domain);
        addedPermissions.push(`credential:${slot.id}:domain:${domain}`);
      }
      if (slot.localSign === true && previous.localSign !== true) addedPermissions.push(`credential:${slot.id}:local-sign`);
      if ((slot.fileExtension || null) !== (previous.fileExtension || null)) {
        addedPermissions.push(`credential:${slot.id}:file-type`);
      }
      // Actual access, not just the domain set: host-injected -> worker-readable plaintext
      // on identical domains is an expansion, as is losing host-managed/internal status.
      if (!workerCanReadPlaintext(current, previous) && workerCanReadPlaintext(candidate, slot)) {
        addedPermissions.push(`credential:${slot.id}:worker-readable`);
      }
      if (previous.internal === true && slot.internal !== true) {
        addedPermissions.push(`credential:${slot.id}:internal-removed`);
      }
    }
  }
  if (quotaBindingKey(candidate) && quotaBindingKey(candidate) !== quotaBindingKey(current)) {
    addedPermissions.push("quota-binding-changed");
  }
  for (const option of candidate?.authorizationOptions || []) {
    if (!(current?.authorizationOptions || []).some((previous) => previous.id === option.id)) {
      addedPermissions.push(`authorization:${option.id}`);
    }
  }
  return { addedDomains: [...new Set(addedDomains)].sort(), addedPermissions: [...new Set(addedPermissions)].sort() };
}

export { permissionFingerprint };

export function publicManifest(manifest) {
  const { apiVersion, id, name, version, author, license, risk, hasCode, allowedDomains, credentials,
    authorization, authorizationOptions, crossCli } = manifest;
  return { apiVersion, id, name, version, author, license, risk, hasCode, allowedDomains, credentials,
    authorization, authorizationOptions, ...(crossCli && { crossCli }) };
}
