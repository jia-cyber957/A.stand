import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";

/**
 * Bounded, non-blocking, symlink-refusing reads of credential files, plus the opaque digests
 * that stand in for them in the quota cache. Shared by the quota registry and the account
 * target builder so both fingerprint a credential exactly the same way.
 */

export const MAX_RESPONSE_BYTES = 512 * 1024;

export const hashCredential = (value) => value ? createHash("sha256").update(value).digest("hex") : "";

export async function readText(file) {
  let handle;
  try {
    if (!(await fs.lstat(file)).isFile()) return "";
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    if (!(await handle.stat()).isFile()) return "";
    const buffer = Buffer.allocUnsafe(MAX_RESPONSE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset <= MAX_RESPONSE_BYTES ? buffer.toString("utf8", 0, offset) : "";
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}

export async function readJson(file) {
  try { return JSON.parse(await readText(file)); } catch { return null; }
}

// Copilot rewrites preferences during a probe. Only a selected, verified
// principal or a credential digest proves ownership. A timestamp is not auth.
export function copilotCredentialProof(account) {
  return account?.loggedIn === true && account?.stableAccount?.accountId
    ? hashCredential("copilot:" + account.stableAccount.accountId) : "";
}

export async function credentialFingerprint(files) {
  return Promise.all(files.filter(Boolean).map(async (file) => {
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.size > 0) {
        const entry = { file, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
        // Some CLIs rewrite a token while preserving the same size and a coarse filesystem mtime.
        // A bounded content digest makes the credential stamp detect that change without ever
        // exposing the file contents to the cache, the API or a log line.
        if (stat.size <= 128 * 1024) {
          try {
            entry.digest = createHash("sha256").update(await fs.readFile(file)).digest("hex");
          } catch {}
        }
        return entry;
      }
      return { file };
    } catch {
      return { file };
    }
  }));
}
