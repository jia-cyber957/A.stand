import { getCliManifest } from "../cli-catalog/manifest.mjs";
import { buildProfileLaunchOverlay } from "./overlay.mjs";
import { probeCodeArtsAccount } from "./probes/codearts.mjs";
import { probeCodebuddyAccount } from "./probes/codebuddy.mjs";
import { probeCodexConfig } from "./probes/codex.mjs";
import { probeDoubaoAccount } from "./probes/doubao.mjs";
import { probeDshAccount } from "./probes/dsh.mjs";
import { probeGeminiOrQwen } from "./probes/gemini-qwen.mjs";
import { probeJunieAccount } from "./probes/junie.mjs";
import { probeKiroAccount } from "./probes/kiro.mjs";
import { probeMiniMaxAccount } from "./probes/minimax.mjs";
import { probeOfficialAccount } from "./probes/official-state.mjs";
import { probeOpencodeConfig } from "./probes/opencode.mjs";
import { probeQoderAccount } from "./probes/qoder.mjs";

export const hasAccountProbe = (id) => getCliManifest(id)?.probe.hasAccountProbe ?? false;

/**
 * Read-only account probe dispatcher. Every branch returns the same identity shape and never
 * surfaces a secret; `hints` carries caller-side liveness evidence (see `probeJunieAccount`).
 */
export async function probeAccount(engineId, def, profileDir, hints = {}) {
  const base = {
    engineId,
    username: "",
    email: "",
    loginMethod: "",
    loggedIn: false,
    detail: "",
  };
  const local = probeOfficialAccount(engineId, hints);
  if (local) return { ...base, ...local };
  const overlay = buildProfileLaunchOverlay(engineId, profileDir);

  if (engineId === "codex") return { ...base, ...probeCodexConfig(profileDir) };
  if (engineId === "deepseek-harness") return { ...base, ...probeDshAccount(profileDir) };
  if (engineId === "codebuddy") return { ...base, ...probeCodebuddyAccount(profileDir) };
  if (engineId === "minimax") return { ...base, ...(await probeMiniMaxAccount(def, profileDir)) };
  if (engineId === "opencode") return { ...base, ...probeOpencodeConfig(profileDir, hints.freeSelected) };
  if (engineId === "junie") return { ...base, ...probeJunieAccount(profileDir, hints) };
  if (engineId === "kiro") return { ...base, ...(await probeKiroAccount(def, profileDir, overlay)) };
  if (engineId === "codearts") return { ...base, ...probeCodeArtsAccount(profileDir, def) };
  if (engineId === "doubao") return { ...base, ...(await probeDoubaoAccount(def, profileDir, hints.dataDir)) };
  if (engineId === "gemini" || engineId === "qwen") return { ...base, ...probeGeminiOrQwen(engineId) };
  if (engineId === "qoder" || engineId === "qoder-cn") {
    return { ...base, ...(await probeQoderAccount(engineId, def, overlay, profileDir)) };
  }
  return { ...base, detail: "Account probe not supported for this CLI" };
}
