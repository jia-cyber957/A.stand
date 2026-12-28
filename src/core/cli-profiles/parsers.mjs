function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return String(match[1]).trim().slice(0, 160);
  }
  return "";
}

export function explicitlyLoggedOut(text) {
  return /(?:not\s+(?:logged|signed)\s+in|logged\s+out|unauthenticated|no\s+active\s+session|未登录|未授权|"(?:loggedIn|authenticated)"\s*:\s*false)/i.test(text);
}

function looksLoggedIn(text) {
  return /(?:logged\s+in|\bauthenticated\b|已登录|登录成功)/i.test(text);
}

function parseJsonTail(raw) {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(raw.slice(start));
  } catch {
    const end = raw.lastIndexOf("}");
    try {
      return end > start ? JSON.parse(raw.slice(start, end + 1)) : null;
    } catch {
      return null;
    }
  }
}

export function parseDoubaoAuthStatus(text) {
  const raw = String(text || "");
  const userId = firstMatch(raw, [
    /(?:user[_\s-]?id|uid|账号\s*ID|用户\s*ID)\s*[:=：]\s*["']?([A-Za-z0-9@._-]{2,120})/i,
    /"user[_\s-]?id"\s*:\s*"([^"]{2,120})"/i,
  ]);
  const email = firstMatch(raw, [/(?:email|e-mail|邮箱)\s*[:=：]\s*["']?([^"'\s]+@[^"'\s]+)/i]);
  const username = firstMatch(raw, [/(?:username|user\s*name|nickname|用户名|昵称)\s*[:=：]\s*["']?([^"'\r\n]{1,120})/i]);
  return {
    userId: userId || "",
    username: username || email.split("@")[0] || "",
    email,
    loginMethod: "doubao",
    loggedIn: !explicitlyLoggedOut(raw) && (Boolean(userId || username || email) || looksLoggedIn(raw)),
  };
}

export function parseQoderStatus(text) {
  const raw = String(text || "");
  const username = firstMatch(raw, [
    /(?:username|user\s*name|用户名|账号)\s*[:=：]\s*([^\r\n]{1,120})/i,
    /"username"\s*:\s*"([^"]{1,120})"/i,
  ]);
  const email = firstMatch(raw, [
    /(?:email|e-mail|邮箱)\s*[:=：]\s*([^\s\r\n]{3,160})/i,
    /"email"\s*:\s*"([^"]{3,160})"/i,
  ]);
  const loginMethod = firstMatch(raw, [
    /(?:login\s*method|auth(?:entication)?\s*method|登录方式|认证方式)\s*[:=：]\s*([^\r\n]{1,80})/i,
    /"login[_\s-]?method"\s*:\s*"([^"]{1,80})"/i,
  ]);
  return {
    username,
    email,
    loginMethod,
    loggedIn: !explicitlyLoggedOut(raw) && (Boolean(username || email) || looksLoggedIn(raw)),
  };
}

export function parseMiniMaxProviderList(text) {
  const raw = String(text || "");
  const active = raw.split(/\r?\n/).some((line) => /minimax[_-]?oauth/i.test(line) &&
    !/(?:\b(?:not\s+active|inactive|disabled)\b|"active"\s*:\s*false)/i.test(line) &&
    (/"active"\s*:\s*true/i.test(line) || /\b(?:active|enabled)\b|已启用|生效/i.test(line)));
  return {
    username: "",
    email: "",
    loginMethod: "minimax_oauth",
    loggedIn: active,
  };
}

/** Parse `junie list-models` JSON, tolerating the JVM log line printed before the payload. */
export function parseJunieListModels(text, engineId = "junie") {
  const parsed = parseJsonTail(String(text || ""));
  if (!parsed) return [];
  const list = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (!rawId || rawId.length > 160 || seen.has(rawId)) continue;
    seen.add(rawId);
    const displayName =
      typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim().slice(0, 160) : rawId;
    out.push({
      id: `cli:${engineId}:${rawId}`,
      modelName: rawId,
      displayName,
      displayNameZh: displayName,
      isDefault: false,
      engine: engineId,
    });
  }
  return out;
}

/** Parse the plain-text `kiro-cli whoami` output ("Logged in with Google\nEmail: ..."). */
function parseKiroWhoamiText(raw) {
  const base = { username: "", email: "", loginMethod: "kiro", loggedIn: false, detail: "" };
  const method = firstMatch(raw, [/^\s*logged\s+in\s+with\s+([^\r\n]{1,60})/im]);
  if (!method) return base;
  const email = firstMatch(raw, [/^\s*(?:email|e-mail|邮箱)\s*[:=：]\s*([^\s@]+@[^\s@]+)/im]);
  return {
    username: email.split("@")[0] || "",
    email,
    loginMethod: "kiro",
    loggedIn: true,
    detail: method ? `account: ${method}` : "",
  };
}

/**
 * Parse `kiro-cli whoami`. Both the nested `account` payload and the flat payload newer builds
 * print are accepted, and the plain-text form is used when no JSON is emitted. Only identity
 * fields are whitelisted out — tokens never reach the result.
 */
export function parseKiroWhoami(text) {
  const base = { username: "", email: "", loginMethod: "kiro", loggedIn: false, detail: "" };
  const raw = String(text || "");
  if (explicitlyLoggedOut(raw)) return base;
  const parsed = parseJsonTail(raw);
  if (!parsed) return parseKiroWhoamiText(raw);
  const nested = ["account", "identity", "user"].find((key) => Object.prototype.hasOwnProperty.call(parsed, key));
  const account = nested ? parsed[nested] : parsed;
  if (!account || typeof account !== "object" || Array.isArray(account)) return base;
  const pick = (...keys) => {
    for (const key of keys) {
      const value = account[key];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 160);
    }
    return "";
  };
  const email = pick("emailAddress", "email", "mail");
  const username = pick("userName", "username", "displayName", "name", "nickname");
  const label = pick("accountName", "organizationName", "organization", "accountLabel");
  const accountType = pick("accountType", "account_type", "provider");
  if (!email && !username && !label && parsed.loggedIn !== true && parsed.authenticated !== true) return base;
  return {
    username: username || email.split("@")[0] || "",
    email,
    loginMethod: "kiro",
    loggedIn: true,
    organization: pick("organizationName", "organization"),
    planType: pick("planType", "subscriptionType") || accountType,
    detail: label ? `account: ${label}` : accountType ? `type: ${accountType}` : "",
  };
}
