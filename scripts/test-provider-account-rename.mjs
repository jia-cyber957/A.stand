import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createAccountRename } from "../src/desktop-ui/modals/cli-detail/account-rename.js";
import { RelayStore } from "../src/core/store.mjs";
import { handleCliAndProfiles } from "../src/daemon/routes/cli-and-profiles.mjs";

function makeController() {
  const calls = [];
  const view = { engineId: "doubao", renameNotes: new Map() };
  const api = async (url, options) => {
    calls.push([url, options]);
    await Promise.resolve();
    return { ok: true, profile: { id: "default", note: options.body.note } };
  };
  const controller = createAccountRename({ view, api, scheduleRender() {}, showError(_message, error) { throw error; } });
  const el = { dataset: { cdRenameInput: "default" }, value: "队列主号", isConnected: true };
  const keydown = (key, more) => {
    const effect = { prevented: false, stopped: false };
    controller.onKeydown({ key, target: el, ...more, preventDefault() { effect.prevented = true; }, stopPropagation() { effect.stopped = true; } });
    return effect;
  };
  const focusout = () => controller.onFocusout({ target: el });
  return { controller, calls, view, el, keydown, focusout };
}

test("Enter and same-tick blur persist the inline name exactly once; IME doesn't save", async () => {
  const { controller, calls, view, el, keydown, focusout } = makeController();
  controller.begin("default", "旧名称");
  controller.onInput(el);
  assert.equal(controller.viewFor("default").value, "队列主号");
  assert.equal(keydown("Enter", { isComposing: true }).prevented, false);
  assert.equal(calls.length, 0);
  focusout(); // some interactions dispatch both blur and keyboard submit
  assert.deepEqual(keydown("Enter"), { prevented: true, stopped: true });
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["/api/cli-engines/doubao/accounts/default", { method: "PATCH", body: { note: "队列主号" } }]]);
  assert.equal(view.renameNotes.get("default"), "队列主号");
  assert.equal(controller.viewFor("default").editing, false);
});

test("Escape cancels, replaced input doesn't save, real blur commits even when cleared", async () => {
  const { controller, calls, el, keydown, focusout } = makeController();
  controller.begin("default", "原名");
  focusout();
  assert.deepEqual(keydown("Escape"), { prevented: true, stopped: true });
  await new Promise(setImmediate);
  assert.equal(calls.length, 0);
  controller.begin("default", "原名");
  el.isConnected = false;
  focusout();
  await new Promise(setImmediate);
  assert.equal(calls.length, 0);
  assert.equal(controller.viewFor("default").editing, true);
  el.isConnected = true;
  el.value = "";
  focusout();
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].body.note, "");
});

async function request(store, method, endpoint, body) {
  const url = new URL("http://127.0.0.1/api/cli-engines/" + endpoint);
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  let status;
  let data;
  const res = { writeHead(code) { status = code; }, end(result) { data = JSON.parse(result); } };
  assert.ok(await handleCliAndProfiles({ store, orchestrator: { store }, broadcast() {} }, req, res, url, url.pathname.split("/").filter(Boolean)));
  return { status, data };
}

test("No login note required; saved notes, legacy labels and binding epoch survive the real account route/store and same-account relink", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-provider-name-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RelayStore(dir);
  const main = "doubao/accounts/default";
  assert.equal((await request(store, "PATCH", main, { note: "工作号" })).data.profile.note, "工作号");
  const auto = await request(store, "POST", "doubao/accounts", { region: "cn" });
  assert.equal(auto.status, 200);
  assert.equal(auto.data.profile.label, "备用账号");
  const global = await request(store, "POST", "doubao/accounts", { region: "global", locale: "en" });
  assert.equal(global.data.profile.label, "Global account");
  const oldLabel = await request(store, "POST", "doubao/accounts", { label: "老备用备注" });
  assert.equal(oldLabel.data.profile.label, "老备用备注");
  assert.equal(store.updateCliAccountProfile("doubao", "default", { accountFingerprint: "cafef00d" }).ok, true);
  const unbind = store.deleteCliAccountProfile("doubao", "default");
  assert.match(unbind.profile.bindingEpoch, /^[a-f0-9-]{36}$/);
  const backwards = await request(store, "PATCH", main, { note: "should not change" });
  assert.equal(backwards.status, 400);
  const reopened = new RelayStore(dir);
  const relink = reopened.reconcileCliAccountLogin("doubao", auto.data.profile.id, "cafef00d");
  assert.equal(relink.duplicateOf, "default");
  assert.equal(relink.rebound, true);
  const latest = await request(reopened, "PATCH", main, { note: "工作号" });
  assert.equal(latest.data.profile.note, "工作号");
  assert.equal(latest.data.profile.bindingEpoch, unbind.profile.bindingEpoch);
  assert.equal(latest.data.profiles.find(row => row.id === oldLabel.data.profile.id).label, "老备用备注");
  assert.equal(latest.data.profiles.some(row => row.id === auto.data.profile.id), false);
});
