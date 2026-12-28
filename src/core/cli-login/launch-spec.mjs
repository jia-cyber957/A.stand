import { buildProfileLaunchOverlay, resolveDshCredentialHome } from "../cli-profiles.mjs";
import { resolveCliPresetBinary } from "../paths.mjs";
import { resolveLoginAutoOpen } from "./browser.mjs";

const CODEARTS_AUTH_PORTAL_URL = "https://codearts.huaweicloud.com/portal/settings/cli-auth";
const CODEARTS_GUIDANCE =
  "华为云 CodeArts 需在门户页面获取并配置 CODEARTS_CLI_AK / CODEARTS_CLI_SK（或完成门户授权）；配置完成后点「刷新检测」即可。";

export function buildLoginLaunchSpec(engineId, def, region = "cn", profileDir = "", resolveBinary = resolveCliPresetBinary) {
  const bin = resolveBinary(def);
  if (!bin) {
    return { ok: false, error: `CLI binary not found for "${engineId}". Please install it first.` };
  }

  const baseEnv = { ...process.env };
  const overlay = buildProfileLaunchOverlay(engineId, profileDir);

  if (engineId === "deepseek-harness") {
    // dsh has no `login`/`tui` subcommand. Its official account login is the loopback web UI:
    // `dsh --profile web --port 0 --no-open` prints the auth URL, then writes credentials to
    // $DSH_HOME/.credentials.yaml once the user signs in.
    return {
      ok: true,
      mode: "browser",
      command: bin.command,
      args: [...(bin.prefixArgs || []), "--profile", "web", "--port", "0", "--no-open"],
      useShell: bin.useShell,
      env: { ...baseEnv, DSH_HOME: resolveDshCredentialHome(profileDir) },
      autoOpen: resolveLoginAutoOpen(engineId, true),
    };
  }

  if (engineId === "doubao") {
    // Clearing proxy variables prevents local proxy interference with Doubao's native QR auth endpoint.
    const cleanEnv = {
      ...baseEnv,
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      ALL_PROXY: "",
      all_proxy: "",
    };
    return {
      ok: true,
      mode: "qr",
      command: bin.command,
      args: ["login", "--qr=png"],
      useShell: bin.useShell,
      env: cleanEnv,
      autoOpen: resolveLoginAutoOpen(engineId, true),
    };
  }

  if (engineId === "minimax") {
    const safeRegion = region === "global" ? "global" : "cn";
    return {
      ok: true,
      mode: "browser",
      command: bin.command,
      args: ["login", "--no-browser", "--region", safeRegion],
      useShell: bin.useShell,
      env: { ...baseEnv, ...overlay.env, NO_BROWSER: "1" },
      autoOpen: resolveLoginAutoOpen(engineId, true),
    };
  }

  if (engineId === "qoder" || engineId === "qoder-cn") {
    return {
      ok: true,
      mode: "browser",
      command: bin.command,
      args: [...overlay.extraArgs, "login"],
      useShell: bin.useShell,
      env: { ...baseEnv, ...overlay.env, NO_BROWSER: "1" },
      autoOpen: resolveLoginAutoOpen(engineId, false),
    };
  }

  if (engineId === "codebuddy") {
    return {
      ok: true,
      mode: "acp_auth",
      command: bin.command,
      args: ["--acp"],
      useShell: bin.useShell,
      env: { ...baseEnv, ...overlay.env, NO_BROWSER: "1" },
      autoOpen: resolveLoginAutoOpen(engineId, true),
      authMethodId: region === "global" ? "external" : "internal",
    };
  }

  if (engineId === "junie") {
    // JetBrains account auth is driven over ACP; the auth URL only shows up in Junie's log file.
    return {
      ok: true,
      mode: "acp_auth",
      command: bin.command,
      args: ["--acp=true"],
      useShell: bin.useShell,
      env: { ...baseEnv, ...overlay.env },
      autoOpen: resolveLoginAutoOpen(engineId, true),
      authMethodId: "jetbrains-account",
    };
  }

  if (engineId === "kiro") {
    // The device-flow login must keep its stdin pipe open, otherwise kiro-cli never flushes the
    // one-time code / verification URL.
    return {
      ok: true,
      mode: "browser",
      command: bin.command,
      args: ["login", "--license", "free", "--use-device-flow"],
      useShell: bin.useShell,
      env: { ...baseEnv, ...overlay.env },
      autoOpen: resolveLoginAutoOpen(engineId, true),
    };
  }

  if (engineId === "codearts") {
    // CodeArts has no OAuth callback of its own: surface the Huawei Cloud CLI auth portal page and
    // tell the user which AK/SK pair to configure rather than failing with "未返回登录链接".
    return {
      ok: true,
      mode: "browser",
      command: bin.command,
      args: ["auth", "login"],
      useShell: bin.useShell,
      env: { ...baseEnv, ...overlay.env },
      autoOpen: resolveLoginAutoOpen(engineId, true),
      fallbackAuthUrl: CODEARTS_AUTH_PORTAL_URL,
      guidance: CODEARTS_GUIDANCE,
    };
  }

  // Generic fallback for other extensible CLIs (opencode, kimi, cursor-cli, custom...)
  const rawLogin = String(def.loginCmd || "").trim();
  const parts = rawLogin ? rawLogin.split(/\s+/).filter(Boolean) : [def.command, "login"];
  const baseArgs = parts.length > 1 ? parts.slice(1) : ["login"];
  return {
    ok: true,
    mode: "browser",
    command: bin.command,
    args: [...(bin.prefixArgs || []), ...overlay.extraArgs, ...baseArgs],
    keepStdin: engineId === "amp" || engineId === "mimo",
    manualCommand: rawLogin || [def.command, ...baseArgs].join(" "),
    useShell: bin.useShell,
    env: { ...baseEnv, ...overlay.env, NO_BROWSER: "1" },
    autoOpen: resolveLoginAutoOpen(engineId, true),
  };
}
