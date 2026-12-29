import { claudeStatusData } from "./claude.mjs";
import { readOpenCodeQuota } from "./opencode.mjs";
import { readQoderQuota } from "./qoder.mjs";
import { readCodeBuddyQuota } from "./codebuddy.mjs";
import { getCliManifest } from "../../cli-catalog/manifest.mjs";
import { readAgyQuota } from "./agy.mjs";
import { readAmpQuota } from "./amp.mjs";
import { readCodexQuota } from "./codex.mjs";
import { readCopilotQuota } from "./copilot.mjs";
import { readDeepSeekQuota } from "./deepseek.mjs";
import { readDoubaoQuota } from "./doubao.mjs";
import { readGrokQuota } from "./grok.mjs";
import { readKimiMiMoQuota } from "./kimi-mimo.mjs";
import { readKiroQuota } from "./kiro.mjs";
import { readMiniMaxQuota } from "./minimax.mjs";
import { readVolcArkQuota } from "./volc-ark.mjs";

// Passive sources are never scheduled or asked to start a process.
export const passiveProviders = Object.freeze({ "claude-code": claudeStatusData });

export const officialProviders = Object.freeze({
  codex: { source: "official_rpc", read: readCodexQuota },
  agy: { source: "official_cli", read: readAgyQuota },
  grok: { source: "official_cli", read: readGrokQuota },
  minimax: { source: "official_cli", read: readMiniMaxQuota },
  kiro: { source: "official_api", read: readKiroQuota, regions: getCliManifest("kiro").quota.regions },
  amp: { source: "official_cli", read: readAmpQuota },
  "volc-ark": { source: "official_cli", read: readVolcArkQuota },
  opencode: { source: "official_api", read: readOpenCodeQuota },
  copilot: { source: "official_rpc", read: readCopilotQuota },
  qoder: { source: "official_cli", read: readQoderQuota },
  "qoder-cn": { source: "official_cli", read: readQoderQuota },
  codebuddy: { source: "official_api", read: readCodeBuddyQuota },
  doubao: { source: "official_api", read: readDoubaoQuota },
  deepseek: { source: "official_api", read: readDeepSeekQuota },
  "kimi-mimo": { source: "official_api", read: readKimiMiMoQuota,
    regions: [...getCliManifest("kimi").quota.regions, ...getCliManifest("mimo").quota.regions] },
});
