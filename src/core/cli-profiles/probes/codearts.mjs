import os from "node:os";
import path from "node:path";
import { resolveCliPresetBinary } from "../../paths/binary.mjs";
import { hasCredential, hasOAuthTokens, readJsonQuiet } from "./shared.mjs";

const PROVIDERS = ["codearts", "huawei", "huaweicloud", "devcloud", "codeartsdoer", "huawei-cloud", "huawei-codearts"];

function hasCodeArtsCredential(auth) {
  return hasOAuthTokens(auth) ||
    [auth?.key, auth?.token, auth?.apiKey, auth?.sessionToken].some(hasCredential) ||
    (hasCredential(auth?.ak || auth?.accessKeyId) && hasCredential(auth?.sk || auth?.secretAccessKey));
}

export function probeCodeArtsAccount(profileDir = "", def) {
  const result = { loginMethod: "codearts", loggedIn: false };
  if (!resolveCliPresetBinary(def || { command: "codearts" })) return { ...result, detail: "CLI not installed" };
  if (hasCredential(process.env.CODEARTS_CLI_AK) && hasCredential(process.env.CODEARTS_CLI_SK)) {
    return { ...result, loginMethod: "huawei_aksk", loggedIn: true, detail: "CODEARTS_CLI_AK + CODEARTS_CLI_SK" };
  }
  const home = profileDir ? path.resolve(profileDir) : os.homedir();
  const own = path.join(home, ".codeartsdoer");
  const roots = profileDir
    ? [path.join(home, "data", "opencode"), path.join(home, "opencode")]
    : [own, path.join(own, "cli-data"), path.join(own, "opencode"), path.join(own, "data", "opencode")];
  for (const root of roots) {
    for (const name of ["auth.json", "credentials.json"]) {
      const auth = readJsonQuiet(path.join(root, name));
      if ((!profileDir && hasCodeArtsCredential(auth)) ||
          PROVIDERS.some((provider) => hasCodeArtsCredential(auth?.[provider]))) {
        return { ...result, loggedIn: true, detail: "CodeArts local credentials" };
      }
    }
  }
  return result;
}
