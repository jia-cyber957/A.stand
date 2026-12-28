import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareVersions } from "../core/cli-install.mjs";

const RELEASE_ROOT = "https://github.com/jia-cyber957/A.stand/releases";
const RELEASE_CDNS = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);

async function fetchReleaseFile(url, signal) {
  let current = new URL(url);
  for (let hop = 0; hop < 6; hop++) {
    const officialRelease = current.hostname === "github.com" &&
      /^\/jia-cyber957\/A\.stand\/releases\/(?:latest\/)?download\//i.test(current.pathname);
    if (current.protocol !== "https:" || current.port || current.username || current.password ||
        !(officialRelease || (hop > 0 && RELEASE_CDNS.has(current.hostname)))) {
      throw new Error("Update URL is outside the official release hosts");
    }
    const response = await fetch(current, { redirect: "manual", signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location) throw new Error("Missing release redirect");
      current = new URL(location, current);
      continue;
    }
    if (!response.ok || !response.body) throw new Error(`Release download failed (HTTP ${response.status})`);
    return response;
  }
  throw new Error("Too many release redirects");
}

async function readReleaseFile(url, limit, signal) {
  const response = await fetchReleaseFile(url, signal);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("Release metadata is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Only the supervised NSIS daemon calls this in production. Tests supply a
// generated key and an isolated temp directory, without launching an installer.
export function createDesktopUpdater({ publicKey, platformKey, currentVersion, drain, handoff, tempDir = os.tmpdir() }) {
  const closing = new AbortController();
  let state = { phase: "idle", percent: 0 };
  const set = (phase, percent, error) => { state = { phase, percent, ...(error ? { error } : {}) }; };
  async function install(expectedVersion) {
    let folder;
    try {
      const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(180_000)]);
      const manifestUrl = `${RELEASE_ROOT}/latest/download/latest.json`;
      const [manifest, signature] = await Promise.all([
        readReleaseFile(manifestUrl, 64 * 1024, signal),
        readReleaseFile(`${manifestUrl}.sig`, 1024, signal),
      ]);
      const key = crypto.createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
      if (key.asymmetricKeyType !== "ed25519" || !crypto.verify(null, manifest, key, signature)) {
        throw new Error("Release manifest signature is invalid");
      }
      const { version, platforms } = JSON.parse(manifest);
      if (typeof version !== "string" || !/^v\d+\.\d+\.\d+$/.test(version) || version !== expectedVersion ||
          compareVersions(version, currentVersion) <= 0) {
        throw new Error("The release changed or is no longer newer. Check for updates again.");
      }
      const asset = platforms?.[platformKey];
      const name = `A.stand-${platformKey}-setup.exe`;
      const url = `${RELEASE_ROOT}/download/${version}/${name}`;
      if (asset?.url !== url || !/^[a-f0-9]{64}$/.test(asset.sha256) ||
          !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > 256 * 1024 * 1024) {
        throw new Error("No verified installer is available for this architecture");
      }
      const response = await fetchReleaseFile(url, signal);
      folder = await fs.promises.mkdtemp(path.join(tempDir, "astand-update-"));
      const installer = path.join(folder, name);
      const handle = await fs.promises.open(installer, "wx", 0o600);
      let received = 0;
      try {
        for await (const chunk of response.body) {
          received += chunk.length;
          if (received > asset.size) throw new Error("Installer download is larger than expected");
          await handle.writeFile(chunk);
          set("downloading", Math.min(95, Math.floor(95 * received / asset.size)));
        }
      } finally {
        await handle.close();
      }
      set("verifying", 96);
      const hash = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(installer, { signal })) hash.update(chunk);
      if (received !== asset.size || hash.digest("hex") !== asset.sha256) {
        throw new Error("Installer size or SHA-256 does not match the signed release manifest");
      }
      set("ready_to_restart", 100);
      await drain(signal);
      signal.throwIfAborted();
      set("installing", 100);
      await handoff({ installer, sha256: asset.sha256 });
      folder = null; // The desktop helper now owns cleanup.
    } catch (err) {
      if (folder) await fs.promises.rm(folder, { force: true, recursive: true }).catch(() => {});
      set("failed", 0, err?.message || String(err));
    }
  }
  return {
    status: () => ({ ...state }),
    start(expectedVersion) {
      if (!["idle", "failed"].includes(state.phase)) return false;
      set("downloading", 0);
      void install(expectedVersion);
      return true;
    },
    close: () => closing.abort(),
  };
}
