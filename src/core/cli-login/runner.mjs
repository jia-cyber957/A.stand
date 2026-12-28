import { runCli } from "../cli-profiles/run-cli.mjs";
import { parseDoubaoAuthStatus } from "../cli-profiles/parsers.mjs";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline";
import {
  clearCliAccountCache,
  ensureProfileDirReady,
  readDshAccountGrantFingerprint,
  swapDoubaoAccountVault,
} from "../cli-profiles.mjs";
import { resolveCliPresetBinary, resolveDshBinary } from "../paths.mjs";
import { safeKill, utf8EnvChecked } from "../../engines/base.mjs";
import { isLoopbackHttpUrl, killProcessTree, openExternalUrl, resolveLoginDef, stripAnsi } from "./browser.mjs";
import { buildLoginLaunchSpec } from "./launch-spec.mjs";
import { createJunieLogWatcher, createLoginOutputHandler } from "./output.mjs";
import {
  cancelCliLogin,
  hasActiveCliLogin,
  registerCliLoginSession,
  toPublicSnapshot,
} from "./sessions.mjs";

const isWin = process.platform === "win32";
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const INITIAL_CAPTURE_WAIT_MS = 3500;
export const STARTUP_STALL_MS = 20_000;
const DSH_WEB_ANNOUNCEMENT_RE = /^dsh web:[ \t]+(\S+)[ \t]*$/;
const DSH_CRED_POLL_INTERVAL_MS = 1500;
const DSH_LOGIN_MESSAGE = "请在打开的 DeepSeek Harness 本地网页中登录账号，完成后自动识别";

/**
 * Spawn official CLI login in the background, capture OAuth URL or QR image PNG,
 * auto-open browser for URL logins, and emit live updates until completion.
 *
 * `doubaoGuards` is forwarded to `swapDoubaoAccountVault` so a Doubao account switch can refuse to
 * run while a Doubao job is active and release idle `doubao.exe acp serve` children first.
 */
export async function startCliLogin({
  engineId,
  customEngines = [],
  region = "cn",
  autoOpen = true,
  profileId = "",
  profileDir = "",
  dataDir = "",
  resolveBinary = null,
  onUpdate = null,
  onSucceeded = null,
  doubaoGuards = null,
  startupStallMs = STARTUP_STALL_MS,
} = {}) {
  const def = resolveLoginDef(engineId, customEngines);
  if (!def) {
    return { ok: false, error: `Unknown CLI engine "${engineId}"` };
  }

  // Cancel any prior login session for this engine (important for Doubao's single-login lock).
  if (hasActiveCliLogin(engineId)) {
    cancelCliLogin(engineId);
    await new Promise((r) => setTimeout(r, 200));
  }

  // For Doubao multi-account, transparently snapshot the current vault and switch to the target profile first.
  if (engineId === "doubao" && dataDir && profileId) {
    const swapped = await swapDoubaoAccountVault({ dataDir, targetProfileId: profileId, guards: doubaoGuards });
    if (!swapped.ok) return { ok: false, error: swapped.error };
  }

  const resolveLoginBinary =
    resolveBinary ||
    (engineId === "deepseek-harness"
      ? (loginDef) => resolveDshBinary(dataDir) || resolveCliPresetBinary(loginDef)
      : resolveCliPresetBinary);
  const spec = buildLoginLaunchSpec(engineId, def, region, profileDir, resolveLoginBinary);
  if (!spec.ok) return spec;
  if (profileDir) {
    try {
      fs.mkdirSync(profileDir, { recursive: true });
    } catch {}
    // kiro/codearts abort on a missing app-data / XDG tree before they can even start logging in.
    if (engineId === "kiro" || engineId === "codearts") ensureProfileDirReady(engineId, profileDir);
  }

  const dshCredRoot = engineId === "deepseek-harness" ? spec.env.DSH_HOME : "";
  if (dshCredRoot) spec.env = await utf8EnvChecked(spec.env);

  // MiniMax/Kiro CLIs exit immediately with "Already signed in" on re-login unless logged out in
  // this profile first.
  if (engineId === "minimax" || engineId === "kiro") {
    await new Promise((resolve) => {
      const useShell = Boolean(spec.useShell) && isWin;
      const quote = (v) => `"${String(v).replace(/"/g, '""')}"`;
      const cmd = useShell ? process.env.ComSpec || "cmd.exe" : spec.command;
      const logoutArgs = ["logout"];
      const args = useShell
        ? ["/d", "/s", "/c", `"${[quote(spec.command), ...logoutArgs.map(quote)].join(" ")}"`]
        : logoutArgs;
      execFile(
        cmd,
        args,
        {
          env: spec.env,
          windowsHide: true,
          timeout: 4000,
          ...(useShell ? { windowsVerbatimArguments: true } : {}),
          shell: false,
        },
        () => resolve()
      );
    });
  }

  const session = {
    engineId,
    profileId: profileId || "",
    mode: spec.mode,
    region: region === "global" ? "global" : "cn",
    status: spec.fallbackAuthUrl ? "waiting_browser" : "starting",
    authUrl: spec.fallbackAuthUrl || "",
    userCode: "",
    qrDataUrl: "",
    message: spec.fallbackAuthUrl
      ? spec.guidance || "请在浏览器中完成官方登录授权"
      : spec.mode === "qr"
      ? "正在生成扫码登录二维码…"
      : engineId === "deepseek-harness"
      ? "正在启动 DeepSeek Harness 本地网页登录…"
      : "正在获取官方登录链接…",
    error: "",
    startedAt: Date.now(),
    finishedAt: 0,
    cancelled: false,
    browserOpened: false,
    logFilePath: "",
    logPoll: null,
    credPoll: null,
    proc: null,
    timer: null,
    onUpdate,
    rawTail: "",
  };
  registerCliLoginSession(engineId, session);

  let resolveInitial;
  const initialReady = new Promise((resolve) => {
    resolveInitial = resolve;
  });
  const initialWaitMs = spec.mode === "acp_auth" ? 7500 : INITIAL_CAPTURE_WAIT_MS;
  const initialTimer = setTimeout(() => resolveInitial(), initialWaitMs);
  const onReady = () => {
    clearTimeout(initialTimer);
    clearTimeout(session.startupTimer);
    resolveInitial();
  };

  const emit = () => {
    if (typeof onUpdate === "function") {
      try {
        onUpdate(toPublicSnapshot(session));
      } catch {}
    }
  };
  // A single-shot completion hook: the HTTP layer uses it to rebind a deleted #1 account and to
  // refresh only that account's quota after an in-app login.
  const notifySucceeded = () => {
    if (session.status !== "succeeded" || session.succeededNotified || typeof onSucceeded !== "function") return;
    session.succeededNotified = true;
    try {
      onSucceeded(toPublicSnapshot(session));
    } catch {}
  };

  // OpenCode auth login needs a provider selection in a real terminal.
  if (engineId === "opencode") {
    const command = isWin && !spec.useShell ? "& '" + spec.command.replaceAll("'", "''") + "' auth login" : "opencode auth login";
    session.manualCommand = command;
    session.status = "needs_manual_login";
    session.message = "请在终端选择供应商并登录，完成后点「重新检测」。免费模型无需登录。";
    session.finishedAt = Date.now();
    onReady();
    emit();
    return { ok: true, login: toPublicSnapshot(session) };
  }
  let proc;
  const isAcpAuth = spec.mode === "acp_auth";
  const dshGrantBaseline = dshCredRoot ? readDshAccountGrantFingerprint(dshCredRoot) : "";
  try {
    if (isAcpAuth && spec.useShell && isWin) {
      const quote = (v) => `"${String(v).replace(/"/g, '""')}"`;
      const inner = [quote(spec.command), ...spec.args.map(quote)].join(" ");
      proc = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${inner}"`], {
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: spec.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else {
      proc = spawn(spec.command, spec.args, {
        shell: Boolean(spec.useShell),
        windowsHide: true,
        env: spec.env,
        stdio: [isAcpAuth || spec.keepStdin || engineId === "kiro" ? "pipe" : "ignore", "pipe", "pipe"],
      });
    }
  } catch (err) {
    clearTimeout(initialTimer);
    session.status = "failed";
    session.error = err?.message || String(err);
    session.finishedAt = Date.now();
    emit();
    return { ok: false, error: session.error, login: toPublicSnapshot(session) };
  }

  session.proc = proc;
  const fallbackToTerminal = () => {
    session.manualCommand = spec.manualCommand;
    session.status = "needs_manual_login";
    session.message = "请在终端执行下面的命令，登录后点「刷新检测」。";
    session.finishedAt = Date.now();
    clearTimeout(session.timer);
    onReady();
  };
  if (spec.keepStdin) {
    session.startupTimer = setTimeout(() => {
      if (session.status !== "starting" || session.cancelled) return;
      fallbackToTerminal();
      void safeKill(proc);
      emit();
    }, startupStallMs);
  }
  if (spec.fallbackAuthUrl) {
    // The portal URL is known up front: show it immediately instead of waiting for CLI output.
    if (spec.autoOpen && autoOpen && !session.browserOpened) {
      session.browserOpened = true;
      openExternalUrl(session.authUrl);
    }
    clearTimeout(initialTimer);
    emit();
    resolveInitial();
  }
  session.timer = setTimeout(() => {
    if (session.status === "starting" || session.status === "waiting_browser" || session.status === "waiting_qr") {
      session.status = "failed";
      session.error = "登录超时（10 分钟），请重试";
      session.finishedAt = Date.now();
      if (session.credPoll) clearTimeout(session.credPoll);
      void killProcessTree(proc);
      emit();
    }
  }, LOGIN_TIMEOUT_MS);

  const completeDshLogin = () => {
    const grant = readDshAccountGrantFingerprint(dshCredRoot);
    if (!grant || grant === dshGrantBaseline) return false;
    session.status = "succeeded";
    session.message = "登录成功！";
    session.error = "";
    session.finishedAt = Date.now();
    clearCliAccountCache(engineId);
    return true;
  };
  if (dshCredRoot) {
    const checkDshCredentials = () => {
      if (session.cancelled || session.status === "succeeded" || session.status === "failed") return;
      if (!completeDshLogin()) {
        session.credPoll = setTimeout(checkDshCredentials, DSH_CRED_POLL_INTERVAL_MS);
        return;
      }
      clearTimeout(initialTimer);
      clearTimeout(session.timer);
      session.credPoll = null;
      void killProcessTree(proc);
      emit();
      notifySucceeded();
      resolveInitial();
    };
    session.credPoll = setTimeout(checkDshCredentials, DSH_CRED_POLL_INTERVAL_MS);
  }

  if (isAcpAuth && proc.stdin?.writable) {
    try {
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`
      );
    } catch {}
  }

  if (dshCredRoot) {
    // Separate line readers keep stdout and stderr from joining into a partial announcement.
    const handleDshLine = (line) => {
      if (session.cancelled || session.status !== "starting") return;
      const url = DSH_WEB_ANNOUNCEMENT_RE.exec(stripAnsi(line))?.[1];
      if (!url || !isLoopbackHttpUrl(url)) return;
      session.authUrl = url;
      session.status = "waiting_browser";
      session.message = DSH_LOGIN_MESSAGE;
      if (spec.autoOpen && autoOpen && !session.browserOpened) {
        session.browserOpened = true;
        openExternalUrl(url);
      }
      onReady();
      emit();
    };
    for (const input of [proc.stdout, proc.stderr]) {
      if (input) createInterface({ input, crlfDelay: Infinity }).on("line", handleDshLine);
    }
  } else {
    const handleChunk = createLoginOutputHandler({
      session,
      engineId,
      spec,
      proc,
      autoOpen,
      emit,
      onReady,
      kill: () => void killProcessTree(proc),
      pollJunieLogForAuthUrl: createJunieLogWatcher({ session, emit, onReady }),
    });
    proc.stdout?.on("data", handleChunk);
    proc.stderr?.on("data", handleChunk);
  }

  proc.on("error", (err) => {
    clearTimeout(initialTimer);
    clearTimeout(session.startupTimer);
    if (session.timer) clearTimeout(session.timer);
    if (session.credPoll) clearTimeout(session.credPoll);
    if (session.cancelled) return;
    session.status = "failed";
    session.error = err?.message || String(err);
    session.finishedAt = Date.now();
    emit();
    resolveInitial();
  });

  proc.on(dshCredRoot || spec.keepStdin || engineId === "doubao" ? "close" : "exit", async (code) => {
    clearTimeout(initialTimer);
    clearTimeout(session.startupTimer);
    if (session.timer) clearTimeout(session.timer);
    if (session.logPoll) clearTimeout(session.logPoll);
    if (session.credPoll) clearTimeout(session.credPoll);
    if (session.cancelled) {
      resolveInitial();
      return;
    }
    if (spec.fallbackAuthUrl) {
      // Portal-based auth has no completion callback: keep the guidance link available and let the
      // user refresh once AK/SK (or portal auth) has been configured.
      session.finishedAt = session.finishedAt || Date.now();
      session.status = "waiting_browser";
      session.message = spec.guidance || session.message;
      session.error = "";
      emit();
      resolveInitial();
      return;
    }
    if (["succeeded", "failed", "needs_manual_login"].includes(session.status)) {
      if (session.status === "succeeded" && !session.succeededNotified) {
        notifySucceeded();
      }
      resolveInitial();
      return;
    }
    session.finishedAt = Date.now();
    if (dshCredRoot) {
      if (!completeDshLogin()) {
        session.status = "failed";
        session.error = session.authUrl
          ? "DeepSeek Harness 本地网页登录未完成（未检测到新凭证），请重试"
          : "DeepSeek Harness 未能启动本地网页登录，请确认 dsh 支持 --profile web";
      }
      emit();
      resolveInitial();
      return;
    }
    const sawAuthProof =
      Boolean(session.authUrl) ||
      Boolean(session.qrDataUrl) ||
      /(?:login\s+success|logged\s+in|authenticated|successfully\s+(?:logged|signed)|登录成功|认证成功|授权成功)/i.test(
        session.rawTail
      );
    if (engineId === "doubao" && code === 0) {
      const status = await runCli(spec, ["auth", "status", "--verify"], 10000, spec.env);
      if (session.cancelled) return resolveInitial();
      if (!status.ok || !parseDoubaoAuthStatus(status.stdout + "\n" + status.stderr).loggedIn) {
        session.status = "failed";
        session.error = "豆包 CLI 未确认登录，请重新扫码并在手机上确认。";
        emit();
        resolveInitial();
        return;
      }
    }
    if (code === 0 && (sawAuthProof || engineId === "doubao")) {
      session.status = "succeeded";
      session.message = "登录成功！";
      session.error = "";
    } else if (code === 0 && spec.keepStdin) {
      fallbackToTerminal();
    } else if (code === 0) {
      session.status = "failed";
      session.error = `该 CLI 未返回登录链接或授权回执（可能仅支持交互式终端登录），请在终端运行 "${def.command}" 完成登录后点「刷新检测」。`;
    } else {
      session.status = "failed";
      const lastLine = stripAnsi(session.rawTail)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(-2)
        .join(" ");
      session.error = lastLine || `登录进程退出（code=${code}）`;
    }
    emit();
    if (session.status === "succeeded") notifySucceeded();
    resolveInitial();
  });

  await initialReady;
  return { ok: session.status !== "failed", error: session.error || undefined, login: toPublicSnapshot(session) };
}
