import { listCliManifests } from "../cli-catalog/manifest.mjs";

const SCRIPT_INSTALL_RE = /\b(?:npm|npx|pnpm|yarn|irm|iex|curl|wget|install\.ps1|install\.sh)\b/i;
const NPM_PACKAGE_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

/** Classify where a CLI is installed/upgraded from. Never trusts UI-provided text. */
export function cliInstallSource(install = {}) {
  if (typeof install?.npmPkg === "string" && install.npmPkg) return "npm";
  const command = String(install?.installCmd || "").trim();
  if (!command) return "manual";
  return SCRIPT_INSTALL_RE.test(command) ? "script" : "manual";
}

export function isValidNpmPackageName(value) {
  return typeof value === "string" && value.length <= 214 && NPM_PACKAGE_RE.test(value);
}

/**
 * Single source of truth for every manifest CLI that has an install/upgrade source.
 * `name`/`installCmd`/`downloadUrl` are read-only manifest metadata, never UI input.
 */
export function listCliInstallSources() {
  return listCliManifests().map((manifest) => {
    const install = manifest.install || {};
    const source = cliInstallSource(install);
    return Object.freeze({
      id: manifest.id,
      engineId: manifest.id,
      name: manifest.labelEn || manifest.labelZh || manifest.id,
      label: manifest.labelEn || manifest.labelZh || manifest.id,
      labelZh: manifest.labelZh || manifest.labelEn || manifest.id,
      source,
      packageName: source === "npm" ? install.npmPkg : "",
      installCmd: install.installCmd || "",
      downloadUrl: install.downloadUrl || "",
      inAppUpgradable: source === "npm" && Boolean(install.inAppInstallable),
      allowScripts: Object.freeze([...(install.allowScripts || [])]),
    });
  });
}
