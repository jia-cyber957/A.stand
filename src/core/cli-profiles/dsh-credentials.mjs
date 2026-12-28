import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveDshCredentialHome(profileDir = "", env = process.env, home = os.homedir()) {
  const root = profileDir || env.DSH_HOME;
  return root ? path.resolve(root) : path.join(home, ".dsh");
}

// Read the v1 fields written by DSH. A previously empty `records: {}` can retain flow style.
function dshYamlFlowFields(source) {
  const text = source.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return [];
  const body = text.slice(1, -1);
  const fields = [];
  const brackets = [];
  let start = 0;
  for (const match of body.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[{}\[\],]/g)) {
    const symbol = match[0];
    if (symbol === "{" || symbol === "[") brackets.push(symbol);
    else if (symbol === "}" && brackets.pop() !== "{") return [];
    else if (symbol === "]" && brackets.pop() !== "[") return [];
    else if (symbol === "," && brackets.length === 0) {
      fields.push(body.slice(start, match.index).trim());
      start = match.index + 1;
    }
  }
  fields.push(body.slice(start).trim());
  return brackets.length ? [] : fields.filter(Boolean);
}

function dshYamlField(lines, key) {
  const indent = lines[0]?.search(/\S/);
  let field;
  for (const [index, line] of lines.entries()) {
    if (line.search(/\S/) !== indent) continue;
    const match = /^ *([^:]+):(?=\s|$)([\s\S]*)$/.exec(line);
    if (!match || ![key, `"${key}"`, `'${key}'`].includes(match[1].trimEnd())) continue;
    if (field) return undefined;
    let end = index + 1;
    while (end < lines.length && lines[end].search(/\S/) > indent) end++;
    field = { value: match[2].trim(), children: lines.slice(index + 1, end) };
  }
  return field;
}

function dshYamlSection(lines, key) {
  const field = dshYamlField(lines, key);
  if (!field) return [];
  if (/^(?:#.*)?$/.test(field.value) && !field.children[0]?.trimStart().startsWith("{")) return field.children;
  return dshYamlFlowFields([field.value, ...field.children].filter((line) => !line.startsWith("#")).join("\n"));
}

function dshYamlString(lines, key) {
  const field = dshYamlField(lines, key);
  if (!field || field.children.length) return "";
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.exec(field.value)?.[1];
  if (quoted?.startsWith('"')) return JSON.parse(quoted);
  if (quoted) return quoted.slice(1, -1).replace(/''/g, "'");

  const plain = field.value.replace(/\s+#.*$/, "");
  if (/^[!&*|>{}\[\],@`%'"#]|\s/.test(plain)) return "";
  if (/^(?:~|null|true|false|[-+]?(?:\.inf|\.nan|\d*\.?\d+(?:e[-+]?\d+)?|0x[\da-f]+|0o[0-7]+))$/i.test(plain)) return "";
  return plain;
}

/** The device record is a grant too. Only the account record carries the platform token. */
export function readDshAccountGrantFingerprint(root) {
  try {
    return parseDshAccountGrantFingerprint(fs.readFileSync(path.join(root, ".credentials.yaml"), "utf8"));
  } catch {
    return "";
  }
}

export function parseDshAccountGrantFingerprint(text) {
  try {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim() && !/^\s*#/.test(line));
    if (lines[0] === "---") lines.shift();
    if (lines.at(-1) === "...") lines.pop();
    if (lines.some((line) => /^(?:---|\.\.\.)(?:\s|$)/.test(line))) return "";
    const versionOne = /^1(?:\s+#.*)?$/;
    if (!versionOne.test(dshYamlField(lines, "version")?.value || "")) return "";
    const records = dshYamlSection(lines, "records");
    const account = dshYamlSection(records, "deepseek-account-platform/default");
    if (dshYamlString(account, "kind") !== "grant") return "";
    const payload = dshYamlSection(account, "payload");
    if (!versionOne.test(dshYamlField(payload, "version")?.value || "")) return "";
    const token = dshYamlString(payload, "token");
    const issuer = dshYamlString(payload, "issuer");
    if (token.trim() && URL.canParse(issuer)) {
      return createHash("sha256").update(JSON.stringify([issuer, token])).digest("hex");
    }
  } catch {}
  return "";
}
