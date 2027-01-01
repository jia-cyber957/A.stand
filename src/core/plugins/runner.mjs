import { fork } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { pluginError, pluginHttpError, safePluginError } from "./codes.mjs";
import { safeKill } from "../../engines/base.mjs";
import { createPluginHttp, credentialIsDomainScoped, pluginHttpsUrl } from "./http-toolbox.mjs";
import { credentialIdentityHashes, parseAnchoredSlot } from "./account-anchors.mjs";

const MAX_WIRE = 1024 * 1024;
// In source and in the daemon bundle, the isolated entry point is a sibling file.
const standalone = fileURLToPath(new URL("./worker-host.mjs", import.meta.url));

function execFlags(script) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const stable = major >= 23 || (major === 22 && minor >= 13);
  return [stable ? "--permission" : "--experimental-permission", `--allow-fs-read=${script}`,
    "--experimental-vm-modules", "--disallow-code-generation-from-strings", "--max-old-space-size=64"];
}

export function pluginWorkerEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => /^(systemroot|windir|lang|lc_all|tz)$/i.test(key)));
}

function checkString(value, max = 64 * 1024) {
  if (typeof value !== "string" || Buffer.byteLength(value) > max) throw new Error("Invalid plugin input");
  return value;
}

/** Host operations a worker may call. Exported so the IPC guard can be unit-tested in-process. */
export function createPluginOperations({ manifest, credentials, action, signal, openBrowser, httpOptions, remember, onCredentialChange, approvedSpecial = false }) {
  const request = createPluginHttp(manifest, { async get(...args) {
    const value = await credentials.get(...args);
    remember(value, args[1]);
    return value;
  } }, httpOptions);
  const id = manifest.id;
  // Anchored slots inherit every security property of their declared <baseSlot> and only read
  // or write the exact anchored vault entry; malformed or undeclared slots fail closed.
  const declared = (value) => {
    if (typeof value !== "string" || (value.startsWith("acct:") && !parseAnchoredSlot(value))) {
      throw new Error("Undeclared plugin credential slot");
    }
    const anchored = parseAnchoredSlot(value);
    const baseId = anchored ? anchored.baseSlot : value;
    const slot = manifest.credentials.find((candidate) => candidate.id === baseId);
    if (!slot) throw new Error("Undeclared plugin credential slot");
    return { slot, slotName: anchored ? value : slot.id };
  };
  let browserUsed = false;
  return {
    async "credentials.get"(name) {
      const { slot, slotName } = declared(name);
      // Local signing is a separately reviewed capability: a slot may only be read by the
      // worker after the user's second confirmation approved this exact manifest.
      if (slot.localSign === true && approvedSpecial !== true) {
        throw pluginError("special_permission_required",
          "Local-signing credentials require the special confirmation first", { slot: slotName });
      }
      // A domain-scoped secret may only be injected by the host: reading it here would let a
      // worker send another domain's token to a domain it was never scoped for.
      if (credentialIsDomainScoped(manifest, slot)) {
        throw pluginError("domain_not_allowed",
          "Domain-scoped credentials cannot be read directly; use host.http.fetch({ credentialSlot })", { slot: slotName });
      }
      const value = await credentials.get(id, slotName);
      remember(value, slotName);
      return value;
    },
    async "credentials.has"(name) {
      const { slotName } = declared(name);
      try {
        if (typeof credentials.configured === "function") {
          const configured = await credentials.configured();
          return configured.has(`${id}/${slotName}`);
        }
        if (typeof credentials.has === "function") return Boolean(await credentials.has(id, slotName));
        const value = await credentials.get(id, slotName);
        return typeof value === "string" && value.length > 0;
      } catch {
        return false;
      }
    },
    async "credentials.set"(name, value) {
      const { slot, slotName } = declared(name);
      await onCredentialChange?.();
      let storedSlot = slotName;
      if (!parseAnchoredSlot(slotName) && typeof credentials.setAnchored === "function") {
        storedSlot = (await credentials.setAnchored(id, slot.id, value)) || slotName;
      } else {
        await credentials.set(id, slotName, value);
      }
      remember(value, storedSlot);
      return true;
    },
    async "credentials.delete"(name) {
      const { slotName } = declared(name);
      await onCredentialChange?.();
      await credentials.delete(id, slotName);
      return true;
    },
    async "credentials.list"(prefix) {
      if (prefix != null && (typeof prefix !== "string" || prefix.length > 80 || /[\u0000-\u001f\u007f]/.test(prefix))) {
        throw new Error("Invalid credential slot prefix");
      }
      let names = [];
      if (typeof credentials.listSlots === "function") {
        names = await credentials.listSlots(id);
      } else if (typeof credentials.configured === "function") {
        const all = await credentials.configured();
        names = [...all].filter((key) => typeof key === "string" && key.startsWith(`${id}/`)).map((key) => key.slice(id.length + 1));
      } else {
        for (const slot of manifest.credentials) {
          try {
            const present = typeof credentials.has === "function"
              ? await credentials.has(id, slot.id) : Boolean(await credentials.get(id, slot.id));
            if (present) names.push(slot.id);
          } catch {}
        }
      }
      const declaredIds = new Set(manifest.credentials.map((slot) => slot.id));
      const clean = names.filter((name) => {
        if (typeof name !== "string" || (name.startsWith("acct:") && !parseAnchoredSlot(name))) return false;
        return declaredIds.has(parseAnchoredSlot(name)?.baseSlot || name) && (!prefix || name.startsWith(prefix));
      });
      return [...new Set(clean)].sort();
    },
    "http.fetch": (url, options) => request(url, options, signal),
    "crypto.sha256": (value) => createHash("sha256").update(checkString(value)).digest("hex"),
    "crypto.hmacSha256": (key, value) => createHmac("sha256", checkString(key, 8192)).update(checkString(value)).digest("hex"),
    "crypto.randomHex": (size) => {
      if (!Number.isInteger(size) || size < 8 || size > 64) throw new Error("Invalid plugin random length");
      return randomBytes(size).toString("hex");
    },
    async "browser.open"(value) {
      if (action !== "authorize" || browserUsed || !manifest.authorization || !openBrowser) throw new Error("Plugin browser action is unavailable");
      const url = pluginHttpsUrl(value, manifest.allowedDomains);
      browserUsed = true;
      return Boolean((await openBrowser(url.href))?.ok);
    },
    async sleep(ms) {
      if (action !== "authorize" || !Number.isInteger(ms) || ms < 250 || ms > 10_000) throw new Error("Invalid plugin polling interval");
      await delay(ms, undefined, { signal });
      return true;
    },
  };
}

export function runPlugin(bundle, { credentials, action = "quota", workerScript = standalone,
  timeoutMs = action === "authorize" ? 310_000 : 12_000, signal: outer, openBrowser, httpOptions,
  onCredentialChange, option = "", approvedSpecial = false } = {}) {
  if (!["quota", "authorize"].includes(action)) throw new Error("Unsupported plugin action");
  const controller = new AbortController();
  const { signal } = controller;
  const secrets = new Set();
  // Host-side credential digests per credential slot. They let the ledger prove that a plugin
  // reading belongs to the same host account as an official target without trusting the worker's
  // self-reported profile/engine/label. The digest never leaves the host vault boundary.
  const credentialHashes = new Map();
  // Host-computed account identity digests per exact slot (base or anchored). Pure host math
  // over the injected plaintext — worker output can never inject or overwrite these sets.
  const credentialAnchorHashes = new Map();
  const recordCredential = (slot, value) => {
    if (typeof slot !== "string" || !slot || typeof value !== "string" || !value) return;
    const digest = createHash("sha256").update(value).digest("hex");
    const set = credentialHashes.get(slot) ?? new Set();
    set.add(digest);
    credentialHashes.set(slot, set);
    const anchors = credentialIdentityHashes(bundle.manifest.id, slot, value);
    if (anchors.length) {
      const target = credentialAnchorHashes.get(slot) ?? new Set();
      for (const hash of anchors) target.add(hash);
      credentialAnchorHashes.set(slot, target);
    }
  };
  const remember = (value, slot) => {
    if (typeof value !== "string") return;
    secrets.add(value);
    recordCredential(slot, value);
    if (value[0] !== "{") return;
    try {
      const visit = (obj) => {
        for (const [key, field] of Object.entries(obj)) {
          if (field && typeof field === "object") visit(field);
          else if (typeof field === "string" && /token|access|secret|key|password|authorization|uid/i.test(key)) {
            secrets.add(field);
            recordCredential(slot, field);
          }
        }
      };
      visit(JSON.parse(value));
    } catch {}
  };
  const operations = createPluginOperations({ manifest: bundle.manifest, credentials, action, signal, openBrowser, httpOptions, remember, onCredentialChange, approvedSpecial });
  const hashes = () => Object.fromEntries([...credentialHashes].map(([slot, set]) => [slot, [...set]]));
  const anchorHashes = () => Object.fromEntries([...credentialAnchorHashes].map(([slot, set]) => [slot, [...set]]));
  if (outer?.aborted) return Promise.resolve({ status: "error", secrets, credentialHashes: hashes(), credentialAnchorHashes: anchorHashes() });
  return new Promise((resolve) => {
    let child;
    let timer;
    let done = false;
    let calls = 0;
    let lastError;
    const diagnostic = (value, fallback) => safePluginError(bundle.manifest, value, fallback);
    const pending = new Set();
    const send = (message) => {
      if (child?.connected) child.send(message, () => {});
    };
    const finish = async (status, value = null, error = lastError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      outer?.removeEventListener("abort", cancel);
      controller.abort(new Error("Plugin worker finished"));
      if (child) await safeKill(child, { timeoutMs: 750, treeGraceMs: 500, forceWindowsTree: true });
      await Promise.allSettled([...pending]);
      resolve({ status, value, secrets, lastError: error, credentialHashes: hashes(), credentialAnchorHashes: anchorHashes() });
    };
    const fail = (code, error) => { void finish("error", null, diagnostic(error, code)); };
    const cancel = () => fail("rpc_rejected");
    const rpcLimit = action === "authorize" ? 650 : 40;
    try {
      child = fork(workerScript, ["--plugin-worker"], {
        cwd: bundle.directory, env: pluginWorkerEnv(), windowsHide: true,
        execArgv: execFlags(workerScript), stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch {
      fail("worker_crash");
      return;
    }
    child.on("error", () => fail("worker_crash"));
    child.on("exit", () => fail("worker_crash"));
    child.on("message", (message) => {
      if (done) return;
      if (message?.type === "failed") {
        let error;
        try { error = JSON.parse(message.wire); } catch {}
        return fail("worker_crash", error);
      }
      if (typeof message?.wire !== "string" || message.wire.length > MAX_WIRE) return cancel();
      let data;
      try { data = JSON.parse(message.wire); } catch { return cancel(); }
      if (message.type === "done") return void finish("ok", data);
      if (message.type !== "rpc" || !data || !Number.isSafeInteger(data.id) || !Array.isArray(data.args) ||
          ++calls > rpcLimit || pending.size >= 8 || !Object.hasOwn(operations, data.method)) return cancel();
      const call = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operations[data.method](...data.args);
      }).then(
        (value) => {
          if (data.method === "http.fetch") {
            const code = pluginHttpError(value.status);
            if (code) {
              value.errorCode = code;
              lastError = diagnostic({ code, host: value.host, slot: value.slot, httpStatus: value.status });
            }
          }
          send({ type: "rpc-result", wire: JSON.stringify({ id: data.id, ok: true, value }) });
        },
        (error) => {
          lastError = diagnostic(error, error?.name === "TimeoutError" ? "timeout" : "rpc_rejected");
          send({ type: "rpc-result", wire: JSON.stringify({ id: data.id, ok: false,
            error: { pluginCode: lastError.code, slot: lastError.slot, host: lastError.host, httpStatus: lastError.httpStatus } }) });
        },
      ).finally(() => pending.delete(call));
      pending.add(call);
    });
    timer = setTimeout(() => { void finish("timeout", null, diagnostic(null, "timeout")); }, timeoutMs);
    outer?.addEventListener("abort", cancel, { once: true });
    if (outer?.aborted) return cancel();
    const modules = [...bundle.files].filter(([name]) => /\.m?js$/.test(name))
      .map(([name, content]) => [name, content.toString("utf8")]);
    send({ type: "start", entry: bundle.manifest.entry, modules, action, options: JSON.stringify({ option }) });
  });
}
