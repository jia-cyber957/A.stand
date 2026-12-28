import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseDoubaoQuota, readDoubaoQuota } from "../src/core/quotas/providers/doubao.mjs";

const TIMEOUT = 20_000;
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-doubao43-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const json = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const readJson = async (file) => JSON.parse(await fs.promises.readFile(file, "utf8"));
// Local fixtures only, shaped like the app's own subscription payload. No real account,
// no quota-cache.json and no upstream call is involved in these samples.
const HOUR = 60 * 60 * 1000;
const T0 = 1_700_000_000_000;
const group = (name, pct, start, end) => ({
  ...(name ? { feature_group_name: name } : {}),
  window_limits: [{ used_percent: pct, start_time: start, end_time: end, used_amount: pct, total_amount: 100 }],
});

test("[#43] Doubao: exact repeat dropped, distinct feature groups kept & labelled, section order ignored", TIMEOUT, () => {
  const parsed = parseDoubaoQuota({ code: 0, data: {
    // Incentive section first on purpose: upstream key order must not reorder the windows.
    incentive_quota_section: { window_limit_groups: [group("", 50, 0, 0)] },
    window_limit_section: { usage_exhausted: false, window_limit_groups: [
      group("Agent", 25, T0, T0 + 5 * HOUR),
      group("Code", 60, T0, T0 + 5 * HOUR),
      group("Agent", 25, T0, T0 + 5 * HOUR),
      group("Agent", 80, T0, T0 + 7 * 24 * HOUR),
    ] },
  } });
  assert.deepEqual(parsed.windows.map(({ label }) => label),
    ["5 小时", "5 小时 · Code", "每周", "额度"]);
  assert.deepEqual(parsed.windows.map(({ used }) => used), [25, 60, 80, 50]);
  assert.equal(parsed.windows[0].resetsAt, T0 + 5 * HOUR);
  assert.equal(parsed.windows[1].resetsAt, T0 + 5 * HOUR);
});

test("[#43] Doubao: each profile root reads its own cookie, stale account file falls back to uid dirs", TIMEOUT, async (t) => {
  const root = temp(t);
  const mainRoot = path.join(root, "main", "doubao-cli-pc-login");
  const backupRoot = path.join(root, "backup", "doubao-cli-pc-login");
  json(path.join(mainRoot, "account"), { user_id: "uid-main" });
  json(path.join(mainRoot, "uid-main", "db_storage.json"), { values: { c: "sessionid=main-cookie" } });
  // Backup profile: the account file names a uid whose directory is gone (stale).
  json(path.join(backupRoot, "account"), { user_id: "uid-gone" });
  json(path.join(backupRoot, "uid-backup", "db_storage.json"), { values: { c: "sessionid=backup-cookie" } });

  const seenCookies = [];
  const fetchJson = async (url, options) => {
    seenCookies.push(options.headers.Cookie);
    return { response: { status: 200, ok: true }, json: { code: 0, data: {
      window_limit_section: { window_limit_groups: [group("", 10, 0, 0)] },
    } } };
  };
  const main = await readDoubaoQuota({ root: mainRoot, readJson, fetchJson });
  const backup = await readDoubaoQuota({ root: backupRoot, readJson, fetchJson });
  assert.deepEqual(seenCookies, ["sessionid=main-cookie", "sessionid=backup-cookie"]);
  assert.deepEqual([main.windows[0].used, main.windows[0].limit], [10, 100]);
  assert.deepEqual([backup.windows[0].used, backup.windows[0].limit], [10, 100]);
  assert.doesNotMatch(JSON.stringify([main, backup]), /main-cookie|backup-cookie/);
});

test("[#43] Doubao: missing cache / no login tree degrades to not_configured without any request", TIMEOUT, async (t) => {
  const root = temp(t);
  let requested = false;
  const result = await readDoubaoQuota({
    root: path.join(root, "never-created"),
    readJson: async () => null,
    fetchJson: async () => { requested = true; assert.fail("no cookie must not hit the network"); },
  });
  assert.equal(requested, false);
  assert.deepEqual(result, { status: "unauthenticated", error: "not_configured" });
});
