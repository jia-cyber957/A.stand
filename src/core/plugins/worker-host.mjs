import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const MAX_WIRE = 1024 * 1024;

const bootstrap = `
  "use strict";
  (() => {
    const send = globalThis.__enqueue;
    delete globalThis.__enqueue;
    const parse = JSON.parse;
    const stringify = JSON.stringify;
    const pending = new Map();
    let nextId = 0;
    const rpc = (method, ...args) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, [resolve, reject]);
      if (!send(stringify({ id, method, args }))) {
        pending.delete(id);
        reject(new Error("Host request was rejected"));
      }
    });
    const failure = (details) => Object.assign(new Error("Plugin host operation failed"), details);
    const host = Object.freeze({
      credentials: Object.freeze({
        get: (slot) => rpc("credentials.get", slot),
        has: (slot) => rpc("credentials.has", slot),
        list: (prefix) => rpc("credentials.list", prefix || ""),
        set: (slot, value) => rpc("credentials.set", slot, value),
        delete: (slot) => rpc("credentials.delete", slot),
      }),
      http: Object.freeze({
        async fetch(url, options) {
          const response = await rpc("http.fetch", url, options);
          return Object.freeze({
            status: response.status, ok: response.ok, slot: response.slot || null,
            text: async () => response.body,
            async json() {
              try { return parse(response.body); } catch {
                throw failure({ pluginCode: response.errorCode || "response_not_json", host: response.host,
                  slot: response.slot, httpStatus: response.status });
              }
            },
          });
        },
      }),
      crypto: Object.freeze({
        sha256: (data) => rpc("crypto.sha256", data),
        hmacSha256: (key, data) => rpc("crypto.hmacSha256", key, data),
        randomHex: (bytes) => rpc("crypto.randomHex", bytes),
      }),
      browser: Object.freeze({ open: (url) => rpc("browser.open", url) }),
      sleep: (ms) => rpc("sleep", ms),
    });
    return {
      deliver(wire) {
        const { id, ok, value, error } = parse(wire);
        const call = pending.get(id);
        if (!call) return;
        pending.delete(id);
        if (ok) call[0](value);
        else call[1](failure(error));
      },
      async invoke(action, entry, options) {
        try {
          const value = typeof entry[action] === "function"
            ? (await entry[action](host, parse(options))) ?? null : { unsupported: true };
          send(stringify(value), "done");
        } catch (error) {
          const { pluginCode, host, slot, httpStatus } = error || {};
          send(stringify({ pluginCode, host, slot, httpStatus }), "failed");
        }
      },
    };
  })()
`;

export function runPluginWorker() {
  if (!process.send || !process.permission || !vm.SourceTextModule) {
    process.exitCode = 1;
    return;
  }
  let active = false;
  let sandbox;
  let context;
  let bridge;
  function fail() {
    if (process.connected) process.send({ type: "failed" }, () => process.disconnect());
  }
  process.on("disconnect", () => process.exit(0));
  process.on("message", async (message) => {
    if (message?.type === "rpc-result" && typeof message.wire === "string") {
      if (!bridge) return;
      try {
        Object.assign(sandbox, { __deliver: bridge.deliver, __response: message.wire });
        vm.runInContext(`{
          const deliver = globalThis.__deliver, response = globalThis.__response;
          delete globalThis.__deliver;
          delete globalThis.__response;
          deliver(response);
        }`, context, { timeout: 1000 });
      } catch { fail(); }
      return;
    }
    if (message?.type !== "start" || active) return;
    active = true;
    try {
      sandbox = Object.create(null);
      sandbox.__enqueue = (wire, type = "rpc") => {
        // The only externally callable function receives and returns primitives.
        // Never pass a Node object, callback, error or Promise into the context.
        if (!process.connected || typeof wire !== "string" || wire.length > MAX_WIRE) return false;
        try {
          if (type === "rpc") process.send({ type, wire }, () => {});
          else process.send({ type, wire }, () => process.disconnect());
          return true;
        } catch {
          return false;
        }
      };
      context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" });
      bridge = vm.runInContext(bootstrap, context, { timeout: 1000 });
      const sources = new Map(message.modules);
      const modules = new Map();
      function moduleFor(name) {
        if (!sources.has(name)) throw new Error("Plugin module is outside the package");
        if (!modules.has(name)) modules.set(name, new vm.SourceTextModule(sources.get(name), { context, identifier: name }));
        return modules.get(name);
      }
      const entry = moduleFor(message.entry);
      await entry.link((specifier, from) => {
        if (!/^\.\.?\//.test(specifier) || !/\.m?js$/.test(specifier)) {
          throw new Error("Plugin imports must name a relative package module");
        }
        return moduleFor(path.posix.normalize(path.posix.join(path.posix.dirname(from.identifier), specifier)));
      });
      // Node 20 queues the module evaluation promise's continuation in this context.
      // Let Node enqueue it, then drain the context's microtasks under a VM timeout.
      const evaluation = entry.evaluate({ timeout: 1000 });
      const checkpoint = Promise.resolve().then(() => vm.runInContext("", context, { timeout: 1000 }));
      await Promise.all([evaluation, checkpoint]);
      Object.assign(sandbox, { __invoke: bridge.invoke, __entry: entry.namespace, __action: message.action, __options: message.options });
      vm.runInContext(`{
        const { __invoke: invoke, __entry: entry, __action: action, __options: options } = globalThis;
        for (const key of ["__invoke", "__entry", "__action", "__options"]) delete globalThis[key];
        invoke(action, entry, options);
      }`, context, { timeout: 1000 });
    } catch { fail(); }
  });
}

if (process.argv[1] && path.basename(process.argv[1]) === "worker-host.mjs" &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    process.argv[2] === "--plugin-worker") runPluginWorker();
