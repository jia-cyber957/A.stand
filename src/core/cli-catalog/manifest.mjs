import { quotaCapability } from "./quotas.mjs";
// Static metadata only. Adapter registrations and credential reads belong to consumers.
// `readOnlyTerminal` is granted only to engines whose read-only mode is an enforced contract
// ("read-only" / "plan"). A "default" mode cannot guarantee a read-only shell.
const ACP_CAPS = { streaming: true, models: true, sessions: true, tools: true, permissions: true };
const ACP_READ_ONLY_CAPS = { ...ACP_CAPS, readOnlyTerminal: true };
const HEADLESS_CAPS = { streaming: true, models: false, sessions: false, tools: false, permissions: false };

const defaults = {
  builtin: false,
  args: [],
  windowsPaths: [],
  readOnlyMode: "",
  writeMode: "",
  isolation: { supported: false, strategy: null, dirs: [] },
  probe: { hasAccountProbe: false, credentialFiles: [] },
};

function freezeData(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
  return value;
}

export const CLI_MANIFESTS = freezeData([
  {
    id: "codex", builtin: true,
    protocol: "app-server", command: "codex", args: ["app-server"],
    windowsPaths: [String.raw`%APPDATA%\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`, String.raw`%APPDATA%\npm\node_modules\@openai\codex\vendor\x86_64-pc-windows-msvc\bin\codex.exe`],
    readOnlyMode: "read-only", writeMode: "workspace-write", capabilities: ACP_READ_ONLY_CAPS,
    labelZh: "OpenAI · Codex CLI",
    labelEn: "OpenAI · Codex CLI",
    shortTag: "Codex",
    // Neutral mainstream fallback only; live Codex auto-discovers real models via `model/list`.
    placeholderModel: "gpt-5-codex",
    install: { npmPkg: "@openai/codex", allowScripts: ["@openai/codex"], inAppInstallable: true,
      installCmd: "npm install -g @openai/codex", downloadUrl: "https://github.com/openai/codex" },
    login: { loginCmd: "codex login", autoOpenBrowser: true, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "codex-home", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: ["$CODEX_HOME/auth.json"] },
  },
  {
    id: "claude-code", builtin: true,
    protocol: "stream-json", command: "claude", args: ["-p", "--output-format", "stream-json", "--verbose"],
    readOnlyMode: "allowedTools", writeMode: "acceptEdits",
    capabilities: { ...HEADLESS_CAPS, sessions: true, tools: true },
    labelZh: "Anthropic · Claude Code",
    labelEn: "Anthropic · Claude Code",
    shortTag: "Claude",
    placeholderModel: "claude-opus-4-6",
    install: { npmPkg: "@anthropic-ai/claude-code", allowScripts: ["@anthropic-ai/claude-code"], inAppInstallable: true,
      installCmd: "npm install -g @anthropic-ai/claude-code", downloadUrl: "https://docs.anthropic.com/en/docs/claude-code" },
    login: { loginCmd: "claude", autoOpenBrowser: true, dualRegion: false, regions: null },
  },
  {
    id: "deepseek-harness", builtin: true,
    protocol: "acp", command: "dsh", args: ["--profile", "acp"],
    windowsPaths: [String.raw`%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js`],
    readOnlyMode: "read-only", writeMode: "workspace-write", capabilities: ACP_READ_ONLY_CAPS,
    labelZh: "DeepSeek Harness (dsh)",
    labelEn: "DeepSeek Harness (dsh)",
    shortTag: "DSH",
    placeholderModel: "deepseek-reasoner",
    install: { npmPkg: "@deepseek-ai/dsh", allowScripts: ["@deepseek-ai/dsh"], inAppInstallable: true,
      installCmd: "npm install -g @deepseek-ai/dsh@latest", downloadUrl: "https://github.com/deepseek-ai/deepseek-harness" },
    login: { loginCmd: "dsh --profile web", autoOpenBrowser: true, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "dsh-home", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: ["$DSH_HOME/.credentials.yaml"] },
  },
  {
    id: "opencode", labelZh: "OpenCode", labelEn: "OpenCode", shortTag: "OC",
    protocol: "acp", command: "opencode", args: ["acp"],
    windowsPaths: ["%LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\resources\\opencode-cli.exe"],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: "opencode-ai", allowScripts: ["opencode-ai"], inAppInstallable: true,
      installCmd: "npm install -g opencode-ai", downloadUrl: "https://opencode.ai" },
    login: { loginCmd: "opencode auth login", autoOpenBrowser: true, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "xdg-config", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: ["opencode/auth.json", "opencode/credentials.json"] },
  },
  {
    id: "qoder-cn", labelZh: "Qoder", labelEn: "Qoder", shortTag: "QC",
    protocol: "acp", command: "qoderclicn", args: ["--acp"], windowsPaths: [],
    readOnlyMode: "default", writeMode: "acceptEdits", capabilities: ACP_CAPS,
    install: { npmPkg: "@qodercn-ai/qoderclicn", allowScripts: ["@qodercn-ai/qoderclicn", "sharp"], inAppInstallable: true,
      installCmd: "npm install -g @qodercn-ai/qoderclicn --allow-scripts=@qodercn-ai/qoderclicn,sharp", downloadUrl: "https://qoder.cn" },
    login: { loginCmd: "qoderclicn login", autoOpenBrowser: false, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "config-dir", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: [] },
  },
  {
    id: "qoder", labelZh: "Qoder 国际版", labelEn: "Qoder Global", shortTag: "QD",
    protocol: "acp", command: "qodercli", args: ["--acp"], windowsPaths: [],
    readOnlyMode: "default", writeMode: "acceptEdits", capabilities: ACP_CAPS,
    install: { npmPkg: "@qoder-ai/qodercli", allowScripts: ["@qoder-ai/qodercli", "sharp"], inAppInstallable: true,
      installCmd: "npm install -g @qoder-ai/qodercli --allow-scripts=@qoder-ai/qodercli,sharp", downloadUrl: "https://qoder.com" },
    login: { loginCmd: "qodercli login", autoOpenBrowser: false, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "config-dir", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: [] },
  },
  {
    id: "minimax", labelZh: "MiniMax Code", labelEn: "MiniMax Code", shortTag: "MM",
    protocol: "acp", command: "mcode", args: ["acp"], windowsPaths: [],
    readOnlyMode: "plan", writeMode: "default", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: "@minimax-ai/code", allowScripts: ["@minimax-ai/code", "better-sqlite3"], inAppInstallable: true,
      installCmd: "npm install -g @minimax-ai/code@latest --allow-scripts=@minimax-ai/code,better-sqlite3", downloadUrl: "https://www.minimax.io" },
    login: { loginCmd: "mcode login", autoOpenBrowser: true, dualRegion: true, regions: ["cn", "global"] },
    isolation: { supported: true, strategy: "home", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: [".minimax/auth/prod/cn/mcode-public/auth.json", ".minimax/auth/prod/en/mcode-public/auth.json"] },
  },
  {
    id: "kimi", labelZh: "Kimi Code CLI", labelEn: "Kimi Code CLI", shortTag: "KM",
    protocol: "acp", command: "kimi", args: ["acp"], windowsPaths: [],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: "@moonshot-ai/kimi-code", allowScripts: ["@moonshot-ai/kimi-code"], inAppInstallable: true,
      installCmd: "npm install -g @moonshot-ai/kimi-code", downloadUrl: "https://github.com/MoonshotAI/kimi-cli" },
    login: { loginCmd: "kimi login", autoOpenBrowser: true, dualRegion: false, regions: null },
  },
  {
    id: "junie", labelZh: "JetBrains Junie", labelEn: "JetBrains Junie", shortTag: "JN",
    protocol: "acp", command: "junie", args: ["--acp=true"],
    windowsPaths: ["%USERPROFILE%\\.local\\bin\\junie.bat"],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: null, allowScripts: [], inAppInstallable: false,
      installCmd: "irm https://junie.jetbrains.com/install.ps1 | iex", downloadUrl: "https://junie.jetbrains.com" },
    login: { loginCmd: "junie", autoOpenBrowser: false, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "java-home", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: ["credentials.json", "auth.json", "oauth.json", "account.json", "settings.json", "dpapi_credentials/*"] },
  },
  {
    id: "kiro", labelZh: "AWS Kiro CLI", labelEn: "AWS Kiro CLI", shortTag: "KR",
    protocol: "acp", command: "kiro-cli", args: ["acp"],
    windowsPaths: ["%LOCALAPPDATA%\\Kiro-Cli\\kiro-cli.exe", "%ProgramFiles%\\Kiro-Cli\\kiro-cli.exe"],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: null, allowScripts: [], inAppInstallable: false,
      installCmd: "irm https://cli.kiro.dev/install.ps1 | iex", downloadUrl: "https://kiro.dev/cli" },
    login: { loginCmd: "kiro-cli login --license free --use-device-flow", autoOpenBrowser: true, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "appdata-home", dirs: ["AppData/Local", "AppData/Roaming"] },
    probe: { hasAccountProbe: true, credentialFiles: ["$LOCALAPPDATA/kiro-cli/data.sqlite3", "$LOCALAPPDATA/kiro-cli/data.sqlite3-wal"] },
  },
  {
    id: "codearts", labelZh: "华为云 CodeArts", labelEn: "Huawei Cloud CodeArts", shortTag: "CA",
    protocol: "headless", command: "codearts", args: ["run", "--format", "default", "{prompt}"],
    windowsPaths: ["%USERPROFILE%\\.codeartsdoer\\installers\\bin\\codearts.exe", "%USERPROFILE%\\.codeartsdoer\\installers\\codearts.cmd"],
    readOnlyMode: "plan", writeMode: "auto", capabilities: HEADLESS_CAPS,
    install: { npmPkg: null, allowScripts: [], inAppInstallable: false,
      installCmd: "irm https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/cli_tui/install_script/install.ps1 | iex", downloadUrl: "https://codearts.huaweicloud.com/portal/settings/cli-auth" },
    login: { loginCmd: "codearts auth login", autoOpenBrowser: true, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "xdg-home", dirs: ["data", "config", "state", "cache"] },
    probe: { hasAccountProbe: true, credentialFiles: ["opencode/auth.json", "opencode/credentials.json"] },
  },
  {
    id: "codebuddy", labelZh: "CodeBuddy CLI", labelEn: "CodeBuddy CLI", shortTag: "CB",
    protocol: "acp", command: "codebuddy", args: ["--acp"], windowsPaths: [],
    // The plan mode is not an enforced sandbox. Capability metadata is independent of role selection.
    readOnlyMode: "plan", writeMode: "build", capabilities: { ...ACP_CAPS, readOnly: false },
    install: { npmPkg: "@tencent-ai/codebuddy-code", allowScripts: ["@tencent-ai/codebuddy-code"], inAppInstallable: true,
      installCmd: "npm install -g @tencent-ai/codebuddy-code", downloadUrl: "https://www.codebuddy.ai" },
    login: { loginCmd: "codebuddy login", autoOpenBrowser: false, dualRegion: true, regions: ["cn", "global"] },
    isolation: { supported: true, strategy: "platform-home", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: ["auth.json", "credentials.json", "token.json", "account.json"] },
  },
  {
    id: "qwen", labelZh: "Qwen Code", labelEn: "Qwen Code", shortTag: "QW",
    protocol: "acp", command: "qwen", args: ["--acp"], windowsPaths: [],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: "@qwen-code/qwen-code", allowScripts: ["@qwen-code/qwen-code"], inAppInstallable: true,
      installCmd: "npm install -g @qwen-code/qwen-code", downloadUrl: "https://github.com/QwenLM/qwen-code" },
    login: { loginCmd: "qwen", autoOpenBrowser: true, dualRegion: false, regions: null },
    probe: { hasAccountProbe: true, credentialFiles: [".qwen/oauth_creds.json"] },
  },
  {
    id: "gemini", labelZh: "Gemini CLI", labelEn: "Gemini CLI", shortTag: "GM",
    protocol: "acp", command: "gemini", args: ["--acp"], windowsPaths: [],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: "@google/gemini-cli", allowScripts: ["@google/gemini-cli"], inAppInstallable: true,
      installCmd: "npm install -g @google/gemini-cli", downloadUrl: "https://github.com/google-gemini/gemini-cli" },
    login: { loginCmd: "gemini", autoOpenBrowser: true, dualRegion: false, regions: null },
    probe: { hasAccountProbe: true, credentialFiles: [".gemini/oauth_creds.json"] },
  },
  {
    id: "cursor-cli", labelZh: "Cursor CLI", labelEn: "Cursor CLI", shortTag: "CU",
    protocol: "acp", command: "cursor-agent", args: ["acp"], windowsPaths: [],
    readOnlyMode: "plan", writeMode: "build", capabilities: ACP_READ_ONLY_CAPS,
    install: { npmPkg: null, allowScripts: [], inAppInstallable: false,
      installCmd: "irm 'https://cursor.com/install?win32=true' | iex", downloadUrl: "https://cursor.com/cli" },
    login: { loginCmd: "cursor-agent login", autoOpenBrowser: true, dualRegion: false, regions: null },
  },
  {
    id: "doubao", labelZh: "豆包 CLI", labelEn: "Doubao CLI", shortTag: "DB",
    protocol: "acp", command: "doubao", args: ["acp", "serve"],
    windowsPaths: ["%LOCALAPPDATA%\\doubao_cli\\app\\current\\doubao.exe"],
    readOnlyMode: "plan", writeMode: "bypass_permissions",
    capabilities: { ...ACP_CAPS, readOnlyTerminal: false, readOnlySoftFallback: true },
    install: { npmPkg: "@bytedance/doubao-cli", allowScripts: ["@bytedance/doubao-cli", "sharp"], inAppInstallable: true,
      installCmd: "npm install -g @bytedance/doubao-cli --foreground-scripts", downloadUrl: "https://www.doubao.com" },
    login: { loginCmd: "doubao login --qr=png", autoOpenBrowser: true, dualRegion: false, regions: null },
    isolation: { supported: true, strategy: "credential-vault", dirs: [] },
    probe: { hasAccountProbe: true, credentialFiles: ["doubao-cli-pc-login/account", "doubao-cli-pc-login/{userId}/db_storage.json"] },
  },
  {
    id: "agy", labelZh: "Google Antigravity CLI", labelEn: "Google Antigravity CLI", shortTag: "AG",
    protocol: "acp", command: "agy", args: ["acp"],
    windowsPaths: ["%LOCALAPPDATA%\\agy\\bin\\agy.exe"],
    capabilities: ACP_CAPS,
    install: { npmPkg: null, allowScripts: [], inAppInstallable: false,
      installCmd: "irm https://antigravity.google/cli/install.ps1 | iex", downloadUrl: "https://antigravity.google" },
    login: { loginCmd: "agy", autoOpenBrowser: true, dualRegion: false, regions: null },
    probe: { hasAccountProbe: true, credentialFiles: [".agy/auth.json", "$LOCALAPPDATA/agy/auth.json", ".gemini/antigravity-cli/auth.json", ".gemini/antigravity-cli/oauth_creds.json"] },
  },
  {
    id: "copilot", labelZh: "GitHub Copilot CLI", labelEn: "GitHub Copilot CLI", shortTag: "GH",
    protocol: "acp", command: "copilot", args: ["--acp"], windowsPaths: [],
    capabilities: ACP_CAPS,
    install: { npmPkg: "@github/copilot", allowScripts: [], inAppInstallable: false,
      installCmd: "npm install -g @github/copilot", downloadUrl: "https://github.com/features/copilot/cli" },
    login: { loginCmd: "copilot login", autoOpenBrowser: true, dualRegion: false, regions: null },
  },
  {
    id: "amp", labelZh: "Amp CLI", labelEn: "Amp CLI", shortTag: "AM",
    protocol: "headless", command: "amp", args: ["-x", "{prompt}"], windowsPaths: [],
    // Amp's headless mode has no explicit read-only sandbox switch.
    capabilities: { ...HEADLESS_CAPS, readOnly: false },
    install: { npmPkg: "@sourcegraph/amp", allowScripts: [], inAppInstallable: false,
      installCmd: "npm install -g @sourcegraph/amp", downloadUrl: "https://ampcode.com" },
    login: { loginCmd: "amp login", autoOpenBrowser: true, dualRegion: false, regions: null },
    probe: { hasAccountProbe: true, credentialFiles: ["amp/secrets.json", "amp/accounts.json"] },
  },
  {
    id: "grok", labelZh: "Grok CLI", labelEn: "Grok CLI", shortTag: "GK",
    protocol: "acp", command: "grok", args: ["agent", "stdio"],
    windowsPaths: ["%USERPROFILE%\\.grok\\bin\\grok.exe"],
    capabilities: ACP_CAPS,
    install: { npmPkg: null, allowScripts: [], inAppInstallable: false,
      installCmd: "irm https://x.ai/cli/unified/install.ps1 | iex", downloadUrl: "https://x.ai" },
    login: { loginCmd: "grok", autoOpenBrowser: true, dualRegion: false, regions: null },
  },
  {
    id: "mimo", labelZh: "小米 MiMo CLI", labelEn: "Xiaomi MiMo CLI", shortTag: "MI",
    protocol: "acp", command: "mimo", args: ["acp"], windowsPaths: [],
    capabilities: ACP_CAPS,
    install: { npmPkg: "@mimo-ai/cli", allowScripts: [], inAppInstallable: false,
      installCmd: "npm install -g @mimo-ai/cli", downloadUrl: "https://mimo.xiaomi.com" },
    login: { loginCmd: "mimo auth login", autoOpenBrowser: true, dualRegion: false, regions: null },
    probe: { hasAccountProbe: true, credentialFiles: ["mimocode/auth.json"] },
  },
].map((entry) => ({ ...defaults, ...entry, quota: quotaCapability(entry.id) })));

const byId = new Map(CLI_MANIFESTS.map((manifest) => [manifest.id, manifest]));
const builtins = Object.freeze(CLI_MANIFESTS.filter(({ builtin }) => builtin));
const extensible = Object.freeze(CLI_MANIFESTS.filter(({ builtin }) => !builtin));

export const getCliManifest = (id) => byId.get(id) ?? null;
export const listCliManifests = () => CLI_MANIFESTS;
export const listBuiltinCliManifests = () => builtins;
export const listExtensibleCliManifests = () => extensible;

export function getCliUiMetadata(id) {
  const manifest = getCliManifest(id);
  return {
    inAppInstallable: manifest?.install.inAppInstallable ?? false,
    dualRegion: manifest?.login.dualRegion ?? false,
    regions: manifest?.login.regions ?? null,
    hasAccountProbe: manifest?.probe.hasAccountProbe ?? false,
    hasOfficialQuota: manifest?.quota.hasOfficialQuota ?? false,
  };
}
