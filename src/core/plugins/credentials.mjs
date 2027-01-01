import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { preparePluginDirectory, readPluginFile, writePluginJson } from "./storage.mjs";
import { ANCHORED_SLOT_RE, anchoredSlotKey, derivePluginCredentialAnchor, parseAnchoredSlot } from "./account-anchors.mjs";

const MAX_VALUE = 24 * 1024;
const EMPTY = () => ({ version: 1, entries: Object.create(null) });

async function readVault(file) {
  try {
    const value = JSON.parse(await readPluginFile(file, 4 * 1024 * 1024));
    if (value.version !== 1 || !value.entries || Array.isArray(value.entries) || typeof value.entries !== "object") {
      throw new Error("Invalid plugin credential vault");
    }
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return EMPTY();
    throw error;
  }
}

function entryKey(id, slot) {
  return `${id}/${slot}`;
}

function decryptEntry(vault, key) {
  const box = vault.entries[key];
  if (!box) return null;
  const name = key;
  return (keyBuffer) => {
    const cipher = createDecipheriv("aes-256-gcm", keyBuffer, Buffer.from(box.iv, "base64"));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(Buffer.from(box.tag, "base64"));
    return Buffer.concat([cipher.update(Buffer.from(box.data, "base64")), cipher.final()]).toString("utf8");
  };
}

function encryptEntry(vault, id, slot, key, value) {
  const name = entryKey(id, slot);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(name));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  vault.entries[name] = { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export class PluginCredentials {
  constructor(paths) {
    this.paths = paths;
    this.queue = Promise.resolve();
  }

  serial(callback) {
    const next = this.queue.then(callback);
    this.queue = next.catch(() => {});
    return next;
  }

  async readKey(create) {
    try {
      const key = await readPluginFile(this.paths.key, 32);
      if (key.length !== 32) throw new Error("Invalid plugin credential key");
      if (process.platform !== "win32" && (await fs.stat(this.paths.key)).mode & 0o077) {
        throw new Error("Plugin credential key permissions must be 0600");
      }
      return key;
    } catch (error) {
      if (!create || error.code !== "ENOENT") throw error;
      await preparePluginDirectory(this.paths.extensions);
      const key = randomBytes(32);
      await fs.writeFile(this.paths.key, key, { flag: "wx", mode: 0o600 });
      return key;
    }
  }

  async configured() {
    const { entries } = await readVault(this.paths.secrets);
    return new Set(Object.keys(entries));
  }

  get(id, slot) {
    return this.serial(async () => {
      const vault = await readVault(this.paths.secrets);
      if (!vault.entries[entryKey(id, slot)]) return null;
      const key = await this.readKey(false);
      return decryptEntry(vault, entryKey(id, slot))(key);
    });
  }

  /** Non-secret slot names only (never values or vault material), optionally filtered by prefix. */
  listSlots(id, prefix = "") {
    return this.serial(async () => {
      const { entries } = await readVault(this.paths.secrets);
      const base = `${id}/`;
      const out = [];
      for (const key of Object.keys(entries)) {
        if (!key.startsWith(base)) continue;
        const slot = key.slice(base.length);
        if (!ANCHORED_SLOT_RE.test(slot) && !/^[a-z][a-z0-9_-]{0,47}$/.test(slot)) continue;
        if (prefix && !slot.startsWith(prefix)) continue;
        out.push(slot);
      }
      return out.sort();
    });
  }

  /**
   * Anchor-aware write on a base slot: distinct accounts get distinct anchored slots and never
   * overwrite each other; a duplicate legacy base entry holding the same anchor is removed.
   * Returns the actual slot name written.
   */
  setAnchored(id, baseSlot, value) {
    const parsed = parseAnchoredSlot(baseSlot);
    if (parsed) {
      return this.set(id, baseSlot, value).then(() => baseSlot);
    }
    const anchor = derivePluginCredentialAnchor(id, baseSlot, value);
    if (!anchor) return this.set(id, baseSlot, value).then(() => baseSlot);
    const targetSlot = anchoredSlotKey(baseSlot, anchor);
    return this.serial(async () => {
      if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > MAX_VALUE) {
        throw new Error("Invalid or oversized plugin credential");
      }
      const vault = await readVault(this.paths.secrets);
      const key = await this.readKey(!Object.keys(vault.entries).length);
      encryptEntry(vault, id, targetSlot, key, value);
      const legacyName = entryKey(id, baseSlot);
      if (vault.entries[legacyName]) {
        let legacyValue = null;
        try { legacyValue = decryptEntry(vault, legacyName)(key); } catch {}
        if (legacyValue !== null && derivePluginCredentialAnchor(id, baseSlot, legacyValue) === anchor) {
          delete vault.entries[legacyName];
        }
      }
      await writePluginJson(this.paths.secrets, vault);
      return targetSlot;
    });
  }

  /** Remove either one exact anchored slot or a base slot together with its anchored variants. */
  removeSlot(id, slot) {
    const parsed = parseAnchoredSlot(slot);
    if (parsed) return this.delete(id, slot);
    return this.serial(async () => {
      const vault = await readVault(this.paths.secrets);
      const prefix = `acct:${slot}:`;
      const legacyKey = entryKey(id, slot);
      const keys = Object.keys(vault.entries).filter((key) => key === legacyKey ||
        (key.startsWith(`${id}/${prefix}`) && ANCHORED_SLOT_RE.test(key.slice(id.length + 1))));
      if (!keys.length) return;
      for (const key of keys) delete vault.entries[key];
      await writePluginJson(this.paths.secrets, vault);
    });
  }

  set(id, slot, value) {
    if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > MAX_VALUE) {
      throw new Error("Invalid or oversized plugin credential");
    }
    return this.serial(async () => {
      const vault = await readVault(this.paths.secrets);
      const key = await this.readKey(!Object.keys(vault.entries).length);
      encryptEntry(vault, id, slot, key, value);
      await writePluginJson(this.paths.secrets, vault);
    });
  }

  delete(id, slot) {
    return this.serial(async () => {
      const vault = await readVault(this.paths.secrets);
      const keys = slot ? [entryKey(id, slot)] : Object.keys(vault.entries).filter((key) => key.startsWith(`${id}/`));
      const present = keys.filter((key) => Object.hasOwn(vault.entries, key));
      if (!present.length) return;
      for (const key of present) delete vault.entries[key];
      await writePluginJson(this.paths.secrets, vault);
    });
  }
}
