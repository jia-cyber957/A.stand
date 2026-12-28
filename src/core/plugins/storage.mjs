import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { packagePath, pluginId, validateManifest } from "./manifest.mjs";
import { MAX_PACKAGE_BYTES, MAX_PACKAGE_FILES, readPluginZip } from "./zip.mjs";

const MANIFEST_LIMIT = 32 * 1024;
const MAX_DEPTH = 12;

export function pluginPaths(dataDir) {
  const extensions = path.resolve(dataDir, "extensions");
  const directory = path.join(extensions, "plugins");
  return {
    extensions, directory, registry: path.join(extensions, "plugins-registry.json"),
    secrets: path.join(extensions, "plugins-secrets.json"), key: path.join(extensions, "plugins-secrets.key"),
    installed: (id) => path.join(directory, pluginId(id)),
  };
}

export function isLocalPluginPath(value) {
  return typeof value === "string" && value.length <= 2048 && path.isAbsolute(value) && !/^[\\/]{2}/.test(value);
}

export async function readPluginFile(file, maxBytes = MAX_PACKAGE_BYTES) {
  const meta = await fs.lstat(file);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1 || meta.size > maxBytes) {
    throw new Error("Plugin file is not a bounded regular file");
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (current.ino !== meta.ino || current.dev !== meta.dev || current.size !== meta.size || !current.isFile()) {
      throw new Error("Plugin file changed while opening it");
    }
    const data = Buffer.alloc(current.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== current.size || (await handle.stat()).mtimeMs !== current.mtimeMs) {
      throw new Error("Plugin file changed while reading it");
    }
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function readDirectory(root) {
  const resolved = await fs.realpath(root);
  if (!isLocalPluginPath(resolved)) throw new Error("Choose a local plugin folder");
  const files = new Map();
  const seen = new Set();
  let count = 0;
  let bytes = 0;
  async function visit(dir, parent, depth) {
    if (depth > MAX_DEPTH) throw new Error("Plugin directory nesting exceeds limit");
    const entries = await fs.opendir(dir);
    for await (const entry of entries) {
      if (++count > MAX_PACKAGE_FILES) throw new Error("Plugin file count exceeds limit");
      const relative = packagePath(parent + entry.name);
      const key = relative.normalize("NFC").toLowerCase();
      if (seen.has(key)) throw new Error("Duplicate plugin package path");
      seen.add(key);
      const file = path.join(dir, entry.name);
      const meta = await fs.lstat(file);
      if (meta.isSymbolicLink() || await fs.realpath(file) !== path.join(resolved, ...relative.split("/"))) {
        throw new Error("Links are not allowed in plugin packages");
      }
      if (meta.isDirectory()) await visit(file, relative + "/", depth + 1);
      else {
        const data = await readPluginFile(file, MAX_PACKAGE_BYTES - bytes);
        bytes += data.length;
        files.set(relative, data);
      }
    }
  }
  await visit(resolved, "", 0);
  return files;
}

function unwrap(files) {
  if (files.has("plugin.json")) return files;
  const first = files.keys().next().value;
  const prefix = first?.split("/")[0] + "/";
  if (!first || !files.has(prefix + "plugin.json") || [...files.keys()].some((file) => !file.startsWith(prefix))) {
    throw new Error("Plugin package requires plugin.json");
  }
  return new Map([...files].map(([name, body]) => [name.slice(prefix.length), body]));
}

export async function readPluginPackage(input) {
  if (!isLocalPluginPath(input)) {
    throw new Error("Choose an absolute plugin folder or ZIP path");
  }
  const file = path.resolve(input);
  const entry = await fs.lstat(file);
  if (entry.isSymbolicLink()) throw new Error("Links are not allowed in plugin packages");
  const directory = entry.isDirectory();
  if (!directory && path.extname(file).toLowerCase() !== ".zip") throw new Error("Choose a folder or .zip file");
  const contents = directory ? await readDirectory(file) : readPluginZip(await readPluginFile(file));
  const files = directory ? contents : unwrap(contents);
  const raw = files.get("plugin.json");
  if (!raw || raw.length > MANIFEST_LIMIT) throw new Error("Missing or oversized plugin.json");
  const manifest = validateManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  if (!files.has(manifest.entry)) throw new Error("Plugin entry is missing");
  const digest = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    const data = files.get(name);
    digest.update(JSON.stringify([name, data.length])).update(data);
  }
  return { manifest, files, digest: digest.digest("hex") };
}

export async function writePluginJson(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export async function preparePluginDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error("Invalid plugin storage directory");
}

export async function stagePluginPackage(paths, bundle) {
  await preparePluginDirectory(paths.extensions);
  await preparePluginDirectory(paths.directory);
  const stage = await fs.mkdtemp(path.join(paths.directory, ".install-"));
  try {
    for (const [name, content] of bundle.files) {
      const target = path.join(stage, ...name.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, content, { flag: "wx", mode: 0o600 });
    }
    return stage;
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Swap a staged package into place while keeping the previous copy until the registry commit
 * succeeds. A failed registry write rolls the directory back to the last approved version.
 */
export async function activatePluginPackage(paths, id, stage) {
  const target = paths.installed(id);
  const previous = path.join(paths.directory, `.previous-${randomUUID()}`);
  let previousMoved = false;
  let activated = false;
  const rollback = async () => {
    if (activated) await fs.rm(target, { recursive: true, force: true }).catch(() => {});
    if (previousMoved) await fs.rename(previous, target).catch(() => {});
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  };
  try {
    try {
      await fs.rename(target, previous);
      previousMoved = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await fs.rename(stage, target);
    activated = true;
  } catch (error) {
    await rollback();
    throw error;
  }
  return {
    async commit() {
      if (previousMoved) await fs.rm(previous, { recursive: true, force: true }).catch(() => {});
    },
    rollback,
  };
}
