import { goAuthFile, goIdentity } from "./providers/opencode.mjs";
import { codeBuddyLogins } from "./providers/codebuddy.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildProfileLaunchOverlay, resolveDshCredentialHome, resolveProfileDir } from "../cli-profiles.mjs";
import { parseDshAccountGrantFingerprint } from "../cli-profiles/dsh-credentials.mjs";
import { agyAuthPaths, ampStateDirs, mimoAuthPaths, readAmp } from "../cli-profiles/probes/official-state.mjs";
import { quotaCredentialIdentity } from "./credential-identity.mjs";
import { codexQuotaTarget } from "./codex-snapshot.mjs";
import { officialProviders } from "./providers/index.mjs";
import { deepSeekConfiguredKey, parseDeepSeekApiKey } from "./providers/deepseek.mjs";
import { readKiroCredentials } from "./providers/kiro.mjs";
import { miniMaxAuthPath, miniMaxConfigPath, readMiniMaxQuotaIdentity, resolveMiniMaxCredential } from "./providers/minimax.mjs";
import { readDoubaoQuotaIdentity, resolveDoubaoAccount, resolveDoubaoLoginRoot } from "./providers/doubao.mjs";
import { quotaAccountLabel, quotaScope } from "./schema.mjs";
import { CLI_QUOTAS, officialQuotaEngine } from "../cli-catalog/quotas.mjs";
import { readCopilotLocalAccount } from "../cli-profiles/probes/copilot.mjs";
import { copilotCredentialProof, credentialFingerprint, hashCredential, readJson, readText } from "./credential-files.mjs";
import { codeBuddyIdentityHashes, qoderIdentityHashes } from "../plugins/account-anchors.mjs";

/**
 * Account/credential target builder for the host quota channels.
 *
 * This is the "what account is this and which files prove it" half of the quota registry; the
 * `QuotaRegistry` class only schedules probes and caches their snapshots. Splitting them keeps
 * each file focused and keeps the provider matrix out of the probe scheduler.
 */

/** Real local credential/profile files each provider's quota probe actually reads. */
function credentialFilesFor(provider, { home, localAppData, appData, region, apiKey, env, doubaoFiles = [] }) {
  switch (provider) {
    case "kiro": {
      if (!localAppData) return [];
      const database = path.join(localAppData, "kiro-cli", "data.sqlite3");
      return [database];
    }
    case "deepseek":
      return apiKey ? [] : [path.join(resolveDshCredentialHome("", env, home), ".credentials.yaml")];
    case "kimi-mimo":
      return region === "mimo" ? mimoAuthPaths(home, env) :
        [path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "credentials", "kimi-code.json")];
    case "copilot":
      return []; // The selected principal, never mutable SDK preferences, is the proof.
    case "minimax":
      return [miniMaxConfigPath(home, env),
        ...["cn", "en"].map((zone) => miniMaxAuthPath(home, zone))];
    case "doubao":
      return doubaoFiles;
    case "amp":
      return ampStateDirs(home, env).flatMap((dir) => ["secrets.json", "accounts.json"].map((file) => path.join(dir, file)));
    case "grok":
      return [path.join(home, ".grok", "auth.json"), path.join(home, ".grok", "credentials.json")];
    case "agy":
      return agyAuthPaths(home, env);
    case "volc-ark":
      return [path.join(home, ".arkcli", "profile.yaml"), path.join(home, ".arkcli", "config.yaml")];
    default:
      return [];
  }
}

/** A disabled or unbound #1 account must not be probed or scheduled behind the user's back. */
function defaultAccountUsable(store, provider) {
  const list = store?.settings?.cliAccountProfiles?.[provider];
  if (!Array.isArray(list)) return true;
  const main = list.find((profile) => profile?.id === "default");
  if (!main) return true;
  return main.enabled !== false && main.defaultAccountUnbound !== true;
}

export async function officialQuotaTargets(store, env = process.env, home = os.homedir(), include = () => true) {
  const regionHint = env.AWS_REGION || env.AWS_DEFAULT_REGION;
  const kiroRegion = officialProviders.kiro.regions.includes(regionHint) ? regionHint : "us-east-1";
  const targets = Object.entries(officialProviders).flatMap(([provider, info]) =>
    (provider === "kimi-mimo" ? info.regions : [provider === "kiro" ? kiroRegion : "default"]).map((region) => ({
      provider, source: info.source, profileId: "default", region,
    }))).filter((target) => defaultAccountUsable(store, officialQuotaEngine(target)));
  for (const [engineId, { providerId: provider, profiles }] of Object.entries(CLI_QUOTAS)) {
    if (!profiles) continue;
    for (const profile of store?.settings?.cliAccountProfiles?.[engineId] || []) {
      if (profile.id === "default" || profile.enabled === false || profile.defaultAccountUnbound === true) continue;
      targets.push({ provider, source: officialProviders[provider].source, profileId: profile.id,
        region: provider === "kiro" ? kiroRegion : "default" });
    }
  }
  for (const channel of store?.settings?.channels || []) {
    if (channel.enabled !== false && deepSeekConfiguredKey(store, channel.id)) targets.push({
      provider: "deepseek", source: "official_api", profileId: channel.id, region: "default", channelId: channel.id,
    });
  }
  // The CLI can retain both regional logins in one profile. Never attach an
  // international reading to a domestic plan or a stale mmx credential.
  for (const target of targets.filter(row => row.provider === "minimax")) {
    const root = target.profileId === "default" ? env.HOME || env.USERPROFILE || home :
      resolveProfileDir(store.dataDir, "minimax", target.profileId);
    const has = async zone => Boolean(await fs.stat(miniMaxAuthPath(root, zone)).catch(() => null));
    const [cn, en] = await Promise.all([has("cn"), has("en")]);
    if (cn) target.mcodeRegion = "cn";
    if (en && cn) targets.push({ ...target, region: "en", mcodeRegion: "en" });
    if (en && !cn) Object.assign(target, { region: "en", mcodeRegion: "en" });
  }
  return Promise.all(targets.filter(include).map(async (target) => {
    const { provider, region, profileId, channelId } = target;
    const engineId = officialQuotaEngine(target);
    const profile = () => store?.settings?.cliAccountProfiles?.[engineId]?.find((row) => row.id === profileId);
    const original = profile();
    const bindingEpoch = original?.bindingEpoch;
    const isolated = profileId !== "default" && !channelId;
    const profileDir = isolated ? resolveProfileDir(store.dataDir, engineId, profileId) : "";
    const launchEnv = isolated ? { ...env, ...buildProfileLaunchOverlay(engineId, profileDir).env } : env;
    if (isolated && provider === "minimax") launchEnv.MMX_CONFIG_DIR = path.join(profileDir, ".mmx");
    if (isolated && provider === "deepseek") delete launchEnv.DEEPSEEK_API_KEY;
    const localAppData = launchEnv.LOCALAPPDATA;
    const apiKey = provider === "deepseek" && (channelId ? deepSeekConfiguredKey(store, channelId) : launchEnv.DEEPSEEK_API_KEY);
    // Isolated profiles redirect HOME/APPDATA into their own directory, so credential files must
    // be hashed from the redirected home — otherwise two accounts share one cache scope.
    const accountHome = launchEnv.HOME || launchEnv.USERPROFILE || home;
    // Doubao keeps one uid directory per login and the active uid is not stable across accounts.
    // Enumerate them inside the account's own home/vault instead of hard-coding a machine ID.
    // The live login tree belongs to the ACTIVE profile only, so every other profile (including
    // #1) reads its own vault snapshot — otherwise the #1 row would show #2's live quota.
    const doubaoRoot = provider === "doubao"
      ? await resolveDoubaoLoginRoot({ dataDir: store?.dataDir, profileId, env: launchEnv, home: accountHome })
      : "";
    const doubaoAccount = provider === "doubao"
      ? await resolveDoubaoAccount({ root: doubaoRoot, readJson })
      : null;
    const files = credentialFilesFor(provider, {
      home: accountHome, localAppData, appData: launchEnv.APPDATA, region, apiKey, env: launchEnv,
      doubaoFiles: doubaoAccount?.database ? [doubaoAccount.database] : [],
    });
    const goFile = provider === "opencode" ? goAuthFile(accountHome, launchEnv) : null;
    if (goFile) files.push(goFile);
    const cliCredential = provider === "copilot" ? launchEnv.COPILOT_GITHUB_TOKEN || launchEnv.GH_TOKEN || launchEnv.GITHUB_TOKEN :
      provider === "amp" ? launchEnv.AMP_API_KEY : "";
    const qoderDirectory = provider === "qoder" || provider === "qoder-cn"
      ? profileDir || path.join(accountHome, "." + provider) : "";
    const qoderAuthFile = qoderDirectory ? path.join(qoderDirectory, ".auth", "user") : "";
    if (qoderAuthFile) files.push(qoderAuthFile);
    const buddyLogins = provider === "codebuddy" ? await codeBuddyLogins(accountHome, launchEnv) : [];
    const buddy = buddyLogins[0] || null;
    for (const login of buddyLogins) files.push(login.file);
    const copilotProof = () => copilotCredentialProof(readCopilotLocalAccount(accountHome, launchEnv));
    const fingerprint = provider === "copilot" ? [] : await credentialFingerprint(files);
    const hasVerifiedFile = fingerprint.some(({ mtimeMs }) => typeof mtimeMs === "number");
    const kiroCredentials = () => readKiroCredentials(files[0]).catch(() => null);
    const kiro = provider === "kiro" && hasVerifiedFile ? await kiroCredentials() : null;
    // Kiro may replace the login in WAL without touching the base file. Track the actual credential,
    // so writes unrelated to the login do not invalidate usage.
    if (kiro?.accessToken) fingerprint.push(hashCredential(kiro.accessToken));
    const sdkIdentity = provider === "copilot" ? copilotProof() : "";
    const credentialStamp = sdkIdentity ? quotaScope(sdkIdentity) : fingerprint.length ? quotaScope(JSON.stringify(fingerprint)) : undefined;
    const miniMaxIdentity = () => readMiniMaxQuotaIdentity({ home: accountHome, env: launchEnv, readJson, isolated, mcodeRegion: target.mcodeRegion });
    const miniMaxCredential = provider === "minimax"
      ? await resolveMiniMaxCredential({ home: accountHome, env: launchEnv, readJson, isolated, mcodeRegion: target.mcodeRegion })
      : null;
    const ampIdentity = () => quotaCredentialIdentity([readAmp(accountHome, launchEnv).stableAccount]);
    const grokIdentity = async () => {
      const auth = await readJson(path.join(accountHome, ".grok", "auth.json"));
      const agentId = (await readText(path.join(accountHome, ".grok", "agent_id"))).trim();
      const id = auth?.userId ?? auth?.user_id ?? auth?.email ?? auth?.account?.id ?? auth?.account?.email ?? agentId;
      return id ? hashCredential(`grok:${id}`) : "";
    };
    const readAccountIdentity = provider === "opencode" ? () => goIdentity(goFile) :
      qoderDirectory ? async () => hashCredential(await readText(qoderAuthFile)) :
      provider === "codebuddy" ? async () => {
        const current = await codeBuddyLogins(accountHome, launchEnv);
        return current.find((item) => item.identity === buddy?.identity)?.identity || current[0]?.identity || "";
      } :
      provider === "minimax" ? miniMaxIdentity :
      provider === "doubao" ? () => readDoubaoQuotaIdentity({ root: doubaoRoot, readJson }) :
      provider === "amp" && !cliCredential ? ampIdentity :
      provider === "grok" ? grokIdentity :
      provider === "kiro" && kiro?.accountIdentity ? async () => (await kiroCredentials())?.accountIdentity : null;
    const accountIdentity = provider === "kiro" ? kiro?.accountIdentity :
      provider === "doubao" ? (doubaoAccount?.uid || "") : await readAccountIdentity?.();
    const deepSeekCredentials = provider === "deepseek" && files.length ? await readText(files[0]) : "";
    const deepSeekApiKey = apiKey || (provider === "deepseek" ? parseDeepSeekApiKey(deepSeekCredentials) : "");
    const deepSeekAccount = provider === "deepseek" && !deepSeekApiKey &&
      Boolean(parseDshAccountGrantFingerprint(deepSeekCredentials));
    const accountVerified = provider === "copilot" ? Boolean(sdkIdentity) :
      provider === "amp" ? Boolean(cliCredential || readAmp(accountHome, launchEnv).loggedIn) :
      qoderDirectory ? Boolean(accountIdentity) :
      provider === "opencode" ? Boolean(accountIdentity) :
      provider === "codebuddy" ? Boolean(buddy) :
      provider === "deepseek" ? Boolean(deepSeekApiKey || deepSeekAccount) :
      provider === "minimax" ? Boolean(miniMaxCredential?.token || miniMaxCredential?.accountIdentity || miniMaxCredential?.source === "mmx") :
      provider === "doubao" ? Boolean(doubaoAccount?.cookie) :
      hasVerifiedFile || Boolean(cliCredential);
    const cliAccount = provider === "copilot" ? sdkIdentity :
      accountIdentity || (provider === "volc-ark" ? launchEnv.ARKCLI_PROFILE || "" : hashCredential(cliCredential));
    const scopeDir = channelId ? "" : profileDir || accountHome;
    // Existing users keep their scope. Unbind/relink creates a fresh generation, even for the same UID.
    const owner = [provider, region, profileId, scopeDir, hashCredential(deepSeekApiKey), cliAccount];
    if (bindingEpoch) owner.push(bindingEpoch);
    const accountScope = quotaScope(JSON.stringify(owner));
    const stableAccountIdentity = Boolean(sdkIdentity || accountIdentity || deepSeekApiKey || cliCredential);
    const verifyAccount = provider === "copilot"
      ? async () => Boolean(sdkIdentity) && copilotProof() === sdkIdentity
      : accountIdentity ? async () => await readAccountIdentity() === accountIdentity
      : !stableAccountIdentity && hasVerifiedFile
        ? async () => quotaScope(JSON.stringify(await credentialFingerprint(files))) === credentialStamp
        : undefined;
    const isBound = () => {
      if (channelId) return deepSeekConfiguredKey(store, channelId) === apiKey &&
        store.settings.channels.some(c => c.id === channelId && c.enabled !== false);
      const current = profile();
      if (!current) return profileId === "default" && !original;
      return current.enabled !== false && !current.defaultAccountUnbound && current.bindingEpoch === bindingEpoch;
    };
    const profileLabel = original?.label;
    const channelLabel = channelId ? store?.getChannelById(channelId)?.name : "";
    const accountLabel = quotaAccountLabel(store?.settings?.cliAccountProfiles?.[engineId], profileId,
      profileLabel || channelLabel, { channelId });
    // Host-observed credential digests. A bound plugin is fused with this account only when the
    // host injected the very same credential; the digest never leaves the backend.
    const bindingIdentities = [];
    const addBindingIdentity = (value) => {
      const digest = hashCredential(typeof value === "string" ? value.trim() : "");
      if (digest && !bindingIdentities.includes(digest)) bindingIdentities.push(digest);
    };
    const pushDigest = (digest) => {
      if (/^[a-f0-9]{64}$/.test(digest || "") && !bindingIdentities.includes(digest)) bindingIdentities.push(digest);
    };
    if (provider === "minimax") addBindingIdentity(miniMaxCredential?.token);
    if (provider === "deepseek") addBindingIdentity(deepSeekApiKey);
    if (provider === "kiro") addBindingIdentity(kiro?.accessToken);
    // Host-verified stable account anchors alongside token digests let plugin readings from
    // the same native account fuse onto this exact CLI card (uid / region / email proofs).
    if (provider === "codebuddy" && buddy) {
      for (const digest of codeBuddyIdentityHashes(buddy)) pushDigest(digest);
    }
    if (qoderDirectory) {
      const qoderRaw = await readText(qoderAuthFile);
      pushDigest(hashCredential(qoderRaw));
      pushDigest(hashCredential(qoderRaw.trim()));
      for (const digest of qoderIdentityHashes(qoderRaw, provider === "qoder-cn" ? "cn" : "global")) pushDigest(digest);
    }
    // Hash only tenant-scoped, host-confirmed proofs. No labels, handles, or filesystem paths.
    const proof = provider==="minimax" ? hashCredential(miniMaxCredential?.token || "") :
      provider==="deepseek" ? hashCredential(deepSeekApiKey || "") :
      ["doubao","codebuddy","kiro","opencode"].includes(provider) ? accountIdentity : "";
    const chargeGroup=accountVerified && proof ? quotaScope(JSON.stringify(["charge", provider, region, proof])) : "";
    return { ...target, ...(chargeGroup && {chargeGroup}),accountLabel, accountScope, accountVerified, stableAccountIdentity, verifyAccount, isBound, credentialStamp,
      ...(["amp", "grok", "codebuddy"].includes(provider) ? { credentialFiles: files } : {}),
      bindingIdentities, ...(goFile && { goFile, goAccount: accountIdentity }), ...(qoderDirectory && { qoderDirectory }),
      ...(buddy ? { buddyIdentity: buddy.identity, accountRegion: buddy.region } : {}),
      ...(qoderDirectory ? { accountRegion: provider === "qoder-cn" ? "cn" : "global" } : {}),
      home: accountHome, env: launchEnv, localAppData,
      hasApiKey: Boolean(deepSeekApiKey), deepSeekAccount, isolated,
      ...(provider === "doubao" ? { doubaoHint: !doubaoAccount?.cookie ? (doubaoAccount ? "session" : "missing") : "", root: doubaoRoot, doubaoUid: doubaoAccount?.uid || "",
        doubaoDatabase: doubaoAccount?.database || "" } : {}),
      ...(provider === "codex" ? codexQuotaTarget(launchEnv, home, profileId, profileDir) : {}) };
  }));
}
