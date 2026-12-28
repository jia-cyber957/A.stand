import fs from "node:fs";
import { openExternalUrl, stripAnsi } from "./browser.mjs";

const URL_RE = /https:\/\/[^\s"'<>]+/i;
const QR_IMAGE_RE = /QR_IMAGE=(.+)/i;
const USER_CODE_RE = /(?:Code|code|验证码|授权码)\s*[:：]\s*([A-Z0-9-]{4,24})/;
const JUNIE_LOG_LINE_RE = /log file:\s*(.+?\.log)\b/i;
const JUNIE_AUTH_URL_RE = /https:\/\/junie\.jetbrains\.com\/cli-auth[^\s"'<>\\]+/i;
// Junie is a JVM: initialize can take ~8s and the auth URL is written ~4s after authenticate, so the
// log watcher must outlive the ACP handshake instead of expiring after a few seconds.
const JUNIE_LOG_POLL_INTERVAL_MS = 250;
const JUNIE_LOG_POLL_MAX_ATTEMPTS = 160;

/**
 * Junie reports only "log file: <path>" on stderr and writes the real auth URL into that log.
 * Poll it so the UI still gets a copyable/reopenable link; re-armed after `authenticate` is sent
 * because the URL only appears once the ACP auth request is actually issued.
 */
export function createJunieLogWatcher({ session, emit, onReady }) {
  return function pollJunieLogForAuthUrl(logPath) {
    if (!logPath || session.authUrl || session.cancelled) return;
    if (session.logPoll) clearTimeout(session.logPoll);
    let attempts = 0;
    const tick = () => {
      if (session.cancelled || session.authUrl) return;
      attempts += 1;
      let content = "";
      try {
        content = fs.readFileSync(logPath, "utf8");
      } catch {}
      const match = content.match(JUNIE_AUTH_URL_RE);
      if (match) {
        session.authUrl = match[0].replace(/[),.;]+$/, "");
        session.status = "waiting_browser";
        session.message = "请在浏览器中完成 JetBrains 账号授权（可复制或重新打开链接）";
        emit();
        onReady();
        return;
      }
      if (attempts >= JUNIE_LOG_POLL_MAX_ATTEMPTS) return;
      session.logPoll = setTimeout(tick, JUNIE_LOG_POLL_INTERVAL_MS);
    };
    session.logPoll = setTimeout(tick, JUNIE_LOG_POLL_INTERVAL_MS);
  };
}

/**
 * Parse one stdout/stderr chunk of a login child into session state.
 *
 * ACP-auth CLIs are driven over JSON-RPC (initialize -> authenticate -> authUrl / result); every
 * other CLI is scraped for a QR image path, an auth URL and a one-time user code.
 */
export function createLoginOutputHandler({ session, engineId, spec, proc, autoOpen, emit, onReady, kill, pollJunieLogForAuthUrl }) {
  const isAcpAuth = spec.mode === "acp_auth";
  let acpLineBuf = "";
  let acpAuthSent = false;

  return function handleChunk(chunk) {
    if (session.cancelled || session.status === "needs_manual_login") return;
    const rawStr = chunk.toString("utf8");
    const text = stripAnsi(rawStr);
    session.rawTail = (session.rawTail + text).slice(-2000);
    let changed = false;

    if (isAcpAuth) {
      if (engineId === "junie" && !session.logFilePath) {
        const logMatch = text.match(JUNIE_LOG_LINE_RE);
        if (logMatch) {
          session.logFilePath = logMatch[1].trim().replace(/^["']|["']$/g, "");
          pollJunieLogForAuthUrl(session.logFilePath);
        }
      }
      acpLineBuf += rawStr;
      const lines = acpLineBuf.split(/\r?\n/);
      acpLineBuf = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (msg.id === 1 && msg.result && !acpAuthSent && proc.stdin?.writable) {
          acpAuthSent = true;
          try {
            proc.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: spec.authMethodId || "internal" } })}\n`
            );
          } catch {}
          if (engineId === "junie" && session.logFilePath) pollJunieLogForAuthUrl(session.logFilePath);
        } else if (msg.params?.authUrl && !session.authUrl) {
          const cleaned = String(msg.params.authUrl).trim();
          session.authUrl = cleaned;
          session.status = "waiting_browser";
          session.message = "请在浏览器中完成官方登录授权";
          changed = true;
          if (spec.autoOpen && autoOpen && !session.browserOpened) {
            session.browserOpened = true;
            openExternalUrl(cleaned);
          }
          onReady();
        } else if (msg.id === 2) {
          if (session.timer) clearTimeout(session.timer);
          if (session.logPoll) clearTimeout(session.logPoll);
          session.finishedAt = Date.now();
          if (msg.error) {
            session.status = "failed";
            session.error = msg.error?.message || JSON.stringify(msg.error);
          } else {
            session.status = "succeeded";
            session.message = "登录成功！";
            session.error = "";
          }
          kill();
          emit();
          onReady();
          return;
        }
      }
      if (changed) emit();
      return;
    }

    const qrMatch = text.match(QR_IMAGE_RE) || session.rawTail.match(QR_IMAGE_RE);
    if (qrMatch && !session.qrDataUrl) {
      const qrPath = qrMatch[1].trim().replace(/^["']|["']$/g, "");
      try {
        if (qrPath && fs.existsSync(qrPath)) {
          const buf = fs.readFileSync(qrPath);
          if (buf.length > 0 && buf.length < 2 * 1024 * 1024) {
            session.qrDataUrl = `data:image/png;base64,${buf.toString("base64")}`;
            session.status = "waiting_qr";
            session.message = "请使用手机「豆包 App」扫码并在手机上确认登录";
            changed = true;
            onReady();
          }
        }
      } catch {}
    }

    const urlMatch = text.match(URL_RE);
    if (urlMatch && !session.authUrl) {
      const cleaned = urlMatch[0].replace(/[),.;]+$/, "");
      session.authUrl = cleaned;
      session.status = "waiting_browser";
      session.message = "请在浏览器中完成官方登录授权";
      changed = true;
      if (spec.autoOpen && autoOpen && !session.browserOpened) {
        session.browserOpened = true;
        openExternalUrl(cleaned);
      }
      onReady();
    }

    const codeMatch = text.match(USER_CODE_RE);
    if (codeMatch && !session.userCode) {
      session.userCode = codeMatch[1].trim();
      changed = true;
    }

    if (changed) emit();
  };
}
