import assert from "node:assert/strict";
import { test } from "node:test";
import { accountQuotaItem } from "../src/desktop-ui/core/quota-select.js";
import { accountGroupLabel, accountRoleText, accountSlotLabel, quotaRoleLabel, renderQuotaWidget } from "../src/desktop-ui/core/quota-widget.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";

/**
 * #29 — every account circle in the four unified quota surfaces must read 主 / 备1 / 备2.
 * Legacy `默` (default account) and `#` (fingerprint) initials are the regression under test.
 */

const TIMEOUT = 5_000;

function useAccounts(profilesByEngine = {}) {
  setState({
    settings: { lang: "zh" },
    cliAccountProfiles: profilesByEngine,
  });
  ui.quotaItems = [];
}

test("account circles render 主/备1/备2 from the ordered profile list", { timeout: TIMEOUT }, () => {
  useAccounts({
    codex: [
      { id: "default", label: "", isDefault: true },
      { id: "profile-a", label: "国际版" },
      { id: "profile-b", label: "备用号" },
    ],
  });
  const snapshot = (profileId) => ({ engineId: "codex", profileId, windows: [], displayMode: "none" });

  assert.equal(accountRoleText(snapshot("default"), "ChatGPT 本地登录态"), "主");
  assert.equal(accountRoleText(snapshot("profile-a"), "国际版"), "备1");
  assert.equal(accountRoleText(snapshot("profile-b"), "备用号"), "备2");

  const html = renderQuotaWidget(snapshot("profile-b"), { variant: "account", label: "备用号", size: 30 });
  assert.match(html, /<span class="qw-initial">备2<\/span>/);
  assert.doesNotMatch(html, /[默#]/);
});

test("backend role labels win over the positional fallback", { timeout: TIMEOUT }, () => {
  useAccounts({
    codex: [
      { id: "default", label: "", isDefault: true },
      { id: "profile-a", label: "国际版" },
    ],
  });
  assert.equal(quotaRoleLabel("主"), "主");
  assert.equal(quotaRoleLabel("主账号"), "主");
  assert.equal(quotaRoleLabel("备1"), "备1");
  assert.equal(quotaRoleLabel("备用2"), "备2");
  assert.equal(quotaRoleLabel("backup 3"), "备3");
  assert.equal(quotaRoleLabel("user@example.com"), "");

  // A default slot with an explicit backend role of 备1 keeps the backend word.
  const declared = { engineId: "codex", profileId: "default", accountLabel: "备1", windows: [] };
  assert.equal(accountRoleText(declared, "默认账号"), "备1");
});

test("a missing quota snapshot still carries enough context to label the account", { timeout: TIMEOUT }, () => {
  useAccounts({
    minimax: [
      { id: "default", label: "", isDefault: true },
      { id: "profile-x", label: "副号" },
    ],
  });
  ui.quotaItems = [];
  const stub = accountQuotaItem("minimax", "profile-x");
  assert.equal(stub.engineId, "minimax");
  assert.equal(stub.profileId, "profile-x");
  assert.equal(stub.displayMode, "none");
  assert.equal(accountRoleText(stub, "副号"), "备1");
});

test("legacy default-account text can never leak 默 or # into the circle", { timeout: TIMEOUT }, () => {
  useAccounts({});
  // No engine context at all (older plugin snapshots): the default-account wording maps to 主.
  assert.equal(accountRoleText({ windows: [] }, "默认账号"), "主");
  assert.equal(accountRoleText({ windows: [] }, "Default account"), "主");
  // A bare fingerprint label has no derivable slot; it must never render a naked #.
  assert.equal(accountRoleText({ windows: [] }, "#a1b2c3"), "主");
  // Channel / group heads without account context still show a readable initial.
  assert.equal(accountRoleText({ windows: [] }, "DeepSeek 官方账号"), "D");
});

test("picker account group heads reuse the shared 主/备n slot wording", { timeout: TIMEOUT }, () => {
  useAccounts({
    codex: [
      { id: "default", label: "默认账号", isDefault: true },
      { id: "profile-a", label: "2" },
      { id: "profile-b", label: "备用号" },
    ],
  });
  assert.equal(accountSlotLabel("codex", "default"), "主");
  assert.equal(accountSlotLabel("codex", "profile-a"), "备1");
  assert.equal(accountSlotLabel("codex", "profile-b"), "备2");
  // The head text and the circle share the same source: 主 / 备1 / 备2.
  assert.equal(accountGroupLabel("codex", "default", { id: "default", label: "默认账号" }), "主");
  assert.equal(accountGroupLabel("codex", "profile-a", { id: "profile-a", label: "2" }), "备1");
  assert.equal(accountGroupLabel("codex", "profile-b", { id: "profile-b", label: "备用号" }), "备2");
  // A stale cache without slot context replaces legacy glyphs and bare numbers. Account heads never
  // show a name while the slot is known (that is the normal path); a real name is only the
  // last-resort fallback so an unknowable slot is not rendered blank.
  assert.equal(accountGroupLabel("codex", "profile-gone", { id: "profile-gone", label: "默认账号" }), "账号");
  assert.equal(accountGroupLabel("codex", "profile-gone", { id: "profile-gone", label: "Default account" }), "账号");
  assert.equal(accountGroupLabel("codex", "profile-gone", { id: "profile-gone", label: "#a1b2c3" }), "账号");
  assert.equal(accountGroupLabel("codex", "profile-gone", { id: "profile-gone", label: "2" }), "账号");
  assert.equal(accountGroupLabel("codex", "profile-gone", { id: "profile-gone", label: "工作号" }), "工作号");
  assert.doesNotMatch(accountGroupLabel("codex", "profile-gone", { id: "profile-gone", label: "默认账号" }), /[默#]/);
});

test("channel segments always speak 主 (schema.quotaAccountLabel parity)", { timeout: TIMEOUT }, () => {
  useAccounts({ "deepseek-harness": [{ id: "default", label: "" }] });
  assert.equal(accountRoleText(
    { engineId: "deepseek-harness", profileId: "ch-1", channelId: "ch-1", windows: [] },
    "DeepSeek 官方账号"
  ), "主");
  const html = renderQuotaWidget(
    { windows: [], displayMode: "none", engineId: "deepseek-harness", profileId: "ch-9", channelId: "ch-9" },
    { variant: "account", label: "任意渠道名", size: 22 }
  );
  assert.match(html, /<span class="qw-initial">主<\/span>/);
  assert.doesNotMatch(html, /[默#]/);
});
