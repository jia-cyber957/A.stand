import { readDshAccountGrantFingerprint, resolveDshCredentialHome } from "../dsh-credentials.mjs";

export function probeDshAccount(profileDir = "") {
  const fingerprint = readDshAccountGrantFingerprint(resolveDshCredentialHome(profileDir));
  const loggedIn = Boolean(fingerprint);
  return {
    username: "",
    email: "",
    accountFingerprint: fingerprint ? fingerprint.slice(0, 8) : "",
    loginMethod: "DeepSeek Account",
    loggedIn,
    detail: loggedIn ? "DSH_HOME/.credentials.yaml" : "",
  };
}
