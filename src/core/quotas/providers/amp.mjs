export function parseAmpUsage(text) {
  if (/\b(not logged in|not signed in|please log in|unauthenticated)\b/i.test(text)) return { status: "unauthenticated" };
  text = text.replaceAll("**", "");
  const account = /^Signed in as[ \t]+([^\s@]+@[^\s@]+)[ \t]*$/im.exec(text)?.[1];
  const value = /Individual credits:[ \t]*\$([\d,]+(?:\.\d+)?)[ \t]+remaining\b/i.exec(text)?.[1];
  return { ...(account && { account }), windows: value === undefined ? [] : [{ label: "Individual credits", remaining: Number(value.replaceAll(",", "")), unit: "USD" }] };
}

export async function readAmpQuota({ run }) {
  return parseAmpUsage(await run("amp", ["usage"]));
}
