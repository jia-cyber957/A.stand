import { quotaScope } from "./schema.mjs";

const text = (value) => typeof value === "string" ? value.trim() :
  Number.isSafeInteger(value) ? String(value) : "";

/** Use account metadata or a JWT subject. Opaque tokens only identify a credential revision. */
export function quotaCredentialIdentity(records, token) {
  const entries = records.flatMap((record) => [record, record?.user, record?.account]);
  for (const entry of entries) {
    const id = [entry?.accountId, entry?.account_id, entry?.userId, entry?.user_id, entry?.uid].map(text).find(Boolean);
    if (id) return quotaScope(`id:${id}`);
  }
  for (const entry of entries) {
    const email = text(entry?.email ?? entry?.emailAddress).toLowerCase();
    if (email.includes("@")) return quotaScope(`email:${email}`);
  }
  try {
    const parts = token?.split(".");
    if (parts?.length !== 3) return "";
    const { sub, iss } = JSON.parse(Buffer.from(parts[1], "base64url"));
    if (text(sub) && text(iss)) return quotaScope(JSON.stringify(["subject", iss, sub]));
  } catch {}
  return "";
}
