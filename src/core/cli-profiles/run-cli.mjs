import { execFile } from "node:child_process";

export const ACCOUNT_PROBE_TIMEOUT_MS = 8_000;

/** Run a resolved CLI binary with a fixed argv. Never interpolates into a shell string. */
export function runCli(bin, args, timeoutMs = ACCOUNT_PROBE_TIMEOUT_MS, extraEnv = null) {
  return new Promise((resolve) => {
    if (!bin?.command) {
      resolve({ ok: false, stdout: "", stderr: "" });
      return;
    }
    const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const useShell = Boolean(bin.useShell) && process.platform === "win32";
    const command = useShell ? process.env.ComSpec || "cmd.exe" : bin.command;
    const execArgs = useShell
      ? ["/d", "/s", "/c", `"${[quote(bin.command), ...args.map(quote)].join(" ")}"`]
      : args;
    execFile(
      command,
      execArgs,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
        ...(useShell ? { windowsVerbatimArguments: true } : {}),
        maxBuffer: 256 * 1024,
        shell: false,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ""),
          stderr: String(stderr || (err && err.message) || ""),
        });
      }
    );
  });
}
