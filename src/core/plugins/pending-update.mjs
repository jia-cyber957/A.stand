import path from "node:path";
import { isLocalPluginPath } from "./storage.mjs";

/** Bounded, sanitized shape of a pending source update (persisted with the registry). */

const MAX_PENDING_DOMAINS = 32;
const MAX_PENDING_PERMISSIONS = 64;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function sourcePathOf(value) {
  return isLocalPluginPath(value) ? path.resolve(value) : null;
}

export function sanitizePending(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.version !== "string" || !value.version.trim() || value.version.length > 64) return null;
  const domains = Array.isArray(value.addedDomains)
    ? [...new Set(value.addedDomains.filter((domain) => typeof domain === "string" && DOMAIN.test(domain)))].slice(0, MAX_PENDING_DOMAINS)
    : [];
  const permissions = Array.isArray(value.addedPermissions)
    ? [...new Set(value.addedPermissions.filter((entry) => typeof entry === "string" && /^[\w:-]{1,120}$/.test(entry)))]
      .slice(0, MAX_PENDING_PERMISSIONS)
    : [];
  const digest = /^[a-f0-9]{64}$/.test(value.digest) ? value.digest : null;
  const fingerprint = typeof value.permissions === "string" ? value.permissions : null;
  return { version: value.version, addedDomains: domains, addedPermissions: permissions,
    ...(digest && { digest }), ...(fingerprint && { permissions: fingerprint }) };
}

export function publicPending(pending) {
  return pending ? { version: pending.version, addedDomains: [...pending.addedDomains],
    addedPermissions: [...pending.addedPermissions] } : null;
}
