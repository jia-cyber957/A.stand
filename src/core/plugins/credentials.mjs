import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { preparePluginDirectory, readPluginFile, writePluginJson } from "./storage.mjs";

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
      const { entries } = await readVault(this.paths.secrets);
      const name = entryKey(id, slot);
      const box = entries[name];
      if (!box) return null;
      const key = await this.readKey(false);
      const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
      cipher.setAAD(Buffer.from(name));
      cipher.setAuthTag(Buffer.from(box.tag, "base64"));
      return Buffer.concat([cipher.update(Buffer.from(box.data, "base64")), cipher.final()]).toString("utf8");
    });
  }

  set(id, slot, value) {
    if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > MAX_VALUE) {
      throw new Error("Invalid or oversized plugin credential");
    }
    return this.serial(async () => {
      const vault = await readVault(this.paths.secrets);
      const key = await this.readKey(!Object.keys(vault.entries).length);
      const name = entryKey(id, slot);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(name));
      const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      vault.entries[name] = { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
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
