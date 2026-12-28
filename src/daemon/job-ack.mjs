// Kept apart from daemon/index.mjs so the handshake is testable without loading the HTTP/MCP stack.
const JOB_ACK_ENV = "ASTAND_WAIT_JOB_ACK";
const JOB_ACK_TIMEOUT_MS = 30_000;

/**
 * Race-free Job Object enrollment: when the supervisor sets ASTAND_WAIT_JOB_ACK=1, nothing may
 * be spawned until it has put this process in its Job and written `JOB_READY` (or
 * `JOB_UNMANAGED`) on stdin. Without the env this resolves immediately (CLI / tests).
 * The flag is removed from the environment so no descendant ever waits for an ACK.
 */
export function waitForJobAck(stream = process.stdin, { env = process.env, timeoutMs = JOB_ACK_TIMEOUT_MS } = {}) {
  const requested = env[JOB_ACK_ENV] === "1";
  delete env[JOB_ACK_ENV];
  if (!requested) return Promise.resolve({ waited: false, managed: false });
  return new Promise((resolve) => {
    let buffer = "";
    let timer = null;
    const finish = (value) => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onEnd);
      try { stream.pause(); } catch {}
      resolve({ waited: true, ...value });
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0 && buffer.length < 256) return;
      const line = buffer.slice(0, newline < 0 ? buffer.length : newline).trim();
      finish({ managed: line === "JOB_READY", line });
    };
    // EOF before the ACK means the supervisor is gone: the caller must not start at all.
    const onEnd = () => finish({ managed: false, line: "", eof: true });
    timer = setTimeout(() => finish({ managed: false, line: "", timedOut: true }), Math.max(1, timeoutMs));
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onEnd);
    stream.resume();
  });
}
