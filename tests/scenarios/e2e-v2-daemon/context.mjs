/**
 * Shared context for the v2 daemon end-to-end scenarios.
 *
 * The suite is one long, stateful conversation with a single resident daemon:
 * the client created in step 3 is paused in step 5, bridged in step 6 and
 * deleted in step 8. The context object carries that state between scenarios.
 */
import assert from "node:assert/strict";
import http from "node:http";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { BRIDGE_BUNDLE, ROOT } from "../../fixtures/paths.mjs";
import { parseRpc, request, withTimeout } from "../../fixtures/http.mjs";
import { trackChild } from "../../fixtures/daemon.mjs";

export const STEP_TIMEOUT_MS = 15_000;

/** Build the mutable context shared by the v2 daemon scenarios. */
export function createContext({ dataDir, daemon }) {
  const ctx = {
    dataDir,
    daemon,
    info: daemon.info,
    stepTimeoutMs: STEP_TIMEOUT_MS,
  };

  ctx.uiHeaders = (extra = {}) => ({ "X-Astand-UI-Token": ctx.info.uiToken, ...extra });

  ctx.mcpHeaders = (token, extra = {}) => ({
    Authorization: `Bearer ${token}`,
    "X-Astand-Token": token,
    Accept: "application/json, text/event-stream",
    ...extra,
  });

  ctx.request = (method, urlPath, { headers = {}, body, timeoutMs = STEP_TIMEOUT_MS } = {}) =>
    request(ctx.info.port, method, urlPath, { headers, body, timeoutMs });

  ctx.mcpPost = (token, message, sessionId, extraHeaders = {}) =>
    ctx.request("POST", "/mcp", {
      headers: ctx.mcpHeaders(token, {
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...extraHeaders,
      }),
      body: message,
    });

  /** Full MCP handshake: initialize → initialized → tools/list → tools/call. */
  ctx.runMcpHandshake = async (token, clientName, { transportHeader } = {}) => {
    const initRes = await ctx.mcpPost(
      token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: clientName, version: "9.9.9" },
        },
      },
      "",
      transportHeader ? { "X-Astand-Transport": transportHeader } : {}
    );
    assert.equal(initRes.status, 200, `initialize failed: ${initRes.status} ${initRes.text.slice(0, 300)}`);
    const initRpc = parseRpc(initRes);
    assert.ok(initRpc?.result, `initialize returned no result: ${initRes.text.slice(0, 400)}`);
    const sessionId = initRes.headers["mcp-session-id"];
    assert.ok(sessionId, "initialize did not return mcp-session-id header");

    // Initialized notification (202 Accepted, no payload expected).
    const notifyRes = await ctx.mcpPost(
      token,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      sessionId,
      transportHeader ? { "X-Astand-Transport": transportHeader } : {}
    );
    assert.ok([200, 202, 204].includes(notifyRes.status), `initialized notification status ${notifyRes.status}`);

    const listRes = await ctx.mcpPost(
      token,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      sessionId,
      { "mcp-protocol-version": "2025-06-18", ...(transportHeader ? { "X-Astand-Transport": transportHeader } : {}) }
    );
    assert.equal(listRes.status, 200, `tools/list failed: ${listRes.status}`);
    const listRpc = parseRpc(listRes);
    const names = (listRpc?.result?.tools || []).map((tool) => tool.name).sort();
    assert.deepEqual(
      names,
      [
        "agent_relay_ask",
        "agent_relay_extensions",
        "agent_relay_plugins",
        "agent_relay_poll",
        "agent_relay_pricing",
        "agent_relay_providers_and_queue",
        "agent_relay_session",
      ],
      `unexpected tool set: ${names.join(",")}`
    );

    const callRes = await ctx.mcpPost(
      token,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agent_relay_session", arguments: { action: "status" } } },
      sessionId,
      { "mcp-protocol-version": "2025-06-18", ...(transportHeader ? { "X-Astand-Transport": transportHeader } : {}) }
    );
    assert.equal(callRes.status, 200, `tools/call failed: ${callRes.status} ${callRes.text.slice(0, 300)}`);
    const callRpc = parseRpc(callRes);
    assert.ok(callRpc?.result, `tools/call returned no result: ${callRes.text.slice(0, 400)}`);
    const text = (callRpc.result.content || []).map((content) => content.text || "").join("\n");
    assert.match(text, /enabled|limits/i, `status payload unexpected: ${text.slice(0, 300)}`);

    return { sessionId, text };
  };

  /** Open the SSE stream and collect the `state_changed` payloads. */
  ctx.openSse = (onEvent) => new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: ctx.info.port,
        method: "GET",
        path: `/api/events?uiToken=${encodeURIComponent(ctx.info.uiToken)}`,
        headers: { Accept: "text/event-stream" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE handshake failed: ${res.statusCode}`));
          return;
        }
        const rl = readline.createInterface({ input: res });
        let eventName = "";
        rl.on("line", (line) => {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:") && eventName === "state_changed") {
            try {
              onEvent(JSON.parse(line.slice(5).trim()));
            } catch {}
            eventName = "";
          }
        });
        resolve({ req, res, close: () => { try { rl.close(); res.destroy(); req.destroy(); } catch {} } });
      }
    );
    req.on("error", reject);
    req.end();
  });

  /** Start the real `dist/stdio-bridge.mjs` child and speak JSON-RPC over stdio. */
  ctx.startBridge = (url, token) => {
    const child = spawn(process.execPath, [BRIDGE_BUNDLE, "--url", url, "--token", token], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    trackChild(child);
    const pending = new Map();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg?.id !== undefined && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      }
    });
    const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
    return {
      child,
      send(message) {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      },
      waitFor(id) {
        return withTimeout(
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error(`bridge: no response for id=${id}`));
            }, STEP_TIMEOUT_MS);
            pending.set(id, { resolve, timer });
          }),
          STEP_TIMEOUT_MS,
          `bridge response id=${id}`
        );
      },
      closeStdin() {
        child.stdin.end();
      },
      exited,
    };
  };

  return ctx;
}
