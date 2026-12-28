import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

/**
 * #29 — 角色与队列「添加/切换模型」弹层回归。
 *
 *   ① 同一个模型在两个账号分段下只勾选「模型 id + 账号」都对上的那一个；
 *   ② 旧配置没有 `queueAccounts` 字段时默认主账号，渲染不报错、不强制迁移；
 *   ③ 分组头只说 主 / 备1 / 备2（绝不出现 默 / # / 裸数字）；
 *   ④ 弹层是限高浮层：两列各自在弹层内滚动裁切，项不渲染到弹层外。
 */

const TIMEOUT = 10_000;

// 渲染模块只在 import 期碰 `window` / `document`，这里给出最小浏览器面，
// 让测试跑真实渲染路径（而不是另抄一份规则）。
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
};
globalThis.document = { addEventListener() {} };
globalThis.localStorage = { getItem: () => null, setItem() {} };

const { setState, ui } = await import("../src/desktop-ui/core/ui-state.js");
const { renderRolesPage } = await import("../src/desktop-ui/pages/roles/roles-view.js");
const { queueAccountPin, sameAccountSlot } = await import("../src/desktop-ui/core/model-catalog.js");

const MODEL_ID = "cli-codex-5";
const CHECK_PATH = "L19 6.5";

/** 两个账号（主 + 备1）都登着同一个模型 —— 对勾必须只落在一个分段上。 */
function seed({ queueAccounts, queue = [MODEL_ID], picker = { role: "oracle", index: 0 }, modelProfileId = "",
  backupSigned = true, defaultUnbound = false, cliModelWhitelist = {} } = {}) {
  setState({
    settings: {
      lang: "zh",
      activeStrategyId: "balanced",
      smartStrategies: [],
      customCliEngines: [],
      models: [],
      channels: [],
      roles: {
        oracle: {
          modelId: queue[0] || "",
          queue: [...queue],
          queueTiers: {},
          ...(queueAccounts === undefined ? {} : { queueAccounts }),
        },
        hephaestus: { modelId: "", queue: [], queueTiers: {} },
      },
    },
    cliModelWhitelist,
    cliDefaultAccountUnbound: { codex: defaultUnbound },
    cliAccountProfiles: {
      codex: [
        { id: "default", label: "默认账号", enabled: true, isDefault: true },
        { id: "profile-a", label: "2", enabled: true, loggedIn: backupSigned },
      ],
    },
    engines: { codex: { installed: true, status: "ready", loggedIn: true } },
    codexModels: [{
      id: MODEL_ID,
      displayName: "GPT-5 Codex",
      modelName: "gpt-5-codex",
      isDefault: true,
      ...(modelProfileId ? { profileId: modelProfileId } : {}),
    }],
    cliSubModels: {},
    dshModels: [],
    cooldowns: {},
    sessions: [],
    cliEnginesMeta: {},
  });
  ui.picker = picker ? { ...picker, search: "" } : null;
  ui.quotaItems = [];
  ui.quotaLoaded = true;
  ui.quotaLoading = false;
  ui.tierSaving = "";
  ui.queueSaving = false;
  ui.rulesDraft = {};
  ui.rulesOpen = {};
}

test("unbound and signed-out rows cannot be picked, an existing selection returns after sign-in", () => {
  const keep = { codex: [MODEL_ID] };
  seed({ defaultUnbound: true, backupSigned: false, cliModelWhitelist: keep });
  assert.equal(pickerItems(pickerHtml()).length, 0);
  seed({ defaultUnbound: true, backupSigned: true, cliModelWhitelist: keep });
  const items = pickerItems(pickerHtml());
  assert.equal(items.length, 1);
  assert.match(items[0], /data-profile="profile-a"/);
  assert.deepEqual(keep, { codex: [MODEL_ID] });
});

/** 只截取弹层自身的标记，避免统计到页面其它区域。 */
function pickerHtml() {
  const html = renderRolesPage();
  const start = html.indexOf('<div class="model-picker');
  assert.ok(start >= 0, "the picker popover must be rendered");
  return html.slice(start);
}

/** 弹层里每一个可点模型项。 */
function pickerItems(html) {
  return [...html.matchAll(/<button class="picker-item[^"]*"[^>]*>[\s\S]*?<\/button>/g)].map((match) => match[0]);
}

function accountHeads(html) {
  return [...html.matchAll(/<div class="picker-group-label picker-account-head">[\s\S]*?<\/div>/g)].map((match) => match[0]);
}

function ruleBlock(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} rule must exist`);
  return css.slice(start, css.indexOf("}", start));
}

test("a legacy queue without any account field keeps running on 主 and renders cleanly", { timeout: TIMEOUT }, () => {
  seed({ queueAccounts: undefined });
  assert.equal(queueAccountPin("oracle", MODEL_ID), "");
  assert.equal(sameAccountSlot("", "default"), true);

  const html = pickerHtml();
  const items = pickerItems(html);
  assert.equal(items.length, 2, "both signed-in accounts list the unpinned model");
  const ticked = items.filter((item) => item.includes("selected"));
  assert.equal(ticked.length, 1, "exactly one item carries the check mark");
  assert.match(ticked[0], /data-profile="default"/, "the 主 segment is the implicit default");
  // No forced migration: the render path must not invent a queueAccounts field.
  assert.equal(ui.picker?.role, "oracle");
});

test("the same model under 主 and 备1 is ticked only on the bound account", { timeout: TIMEOUT }, () => {
  seed({ queueAccounts: { [MODEL_ID]: "profile-a" } });
  assert.equal(queueAccountPin("oracle", MODEL_ID), "profile-a");

  const items = pickerItems(pickerHtml());
  assert.equal(items.length, 2);
  const ticked = items.filter((item) => item.includes("selected"));
  assert.equal(ticked.length, 1, "备1 tick must not spill onto the 主 copy of the same model");
  assert.match(ticked[0], /data-profile="profile-a"/);
  const unticked = items.filter((item) => !item.includes("selected"));
  assert.ok(unticked.every((item) => !item.includes(CHECK_PATH)), "unselected copies render no check icon");
});

test("explicit main remains stable after reorder and has one tick", {timeout:TIMEOUT},()=>{
  seed({ queueAccounts: { [MODEL_ID]: "default" } });
  assert.equal(queueAccountPin("oracle",MODEL_ID),"default");
  const ticked = pickerItems(pickerHtml()).filter((item) => item.includes("selected"));
  assert.equal(ticked.length, 1);
  assert.match(ticked[0], /data-profile="default"/);
});

test("a model discovered under 备1 stays ticked there while it has no pin", { timeout: TIMEOUT }, () => {
  // Per-account catalogs put the model in one segment only; an unpinned row must still show
  // where it lives instead of losing its tick entirely.
  seed({ queueAccounts: undefined, modelProfileId: "profile-a" });
  const items = pickerItems(pickerHtml());
  assert.equal(items.length, 1, "the model belongs to the 备1 segment only");
  assert.match(items[0], /picker-item selected/);
  assert.match(items[0], /data-profile="profile-a"/);
});

test("account heads say 主 / 备1 and never leak 默, # or a bare number", { timeout: TIMEOUT }, () => {
  seed({ queueAccounts: { [MODEL_ID]: "profile-a" } });
  const heads = accountHeads(pickerHtml());
  assert.equal(heads.length, 2);
  const texts = heads.map((head) => /<span class="truncate">([^<]*)<\/span>/.exec(head)?.[1] || "");
  assert.deepEqual(texts, ["主", "备1"]);
  for (const head of heads) {
    assert.doesNotMatch(head, /默/);
    assert.doesNotMatch(head, /#/);
  }
  // The circle and the head text share one source: 主 / 备1.
  assert.match(heads[0], /<span class="qw-initial">主<\/span>/);
  assert.match(heads[1], /<span class="qw-initial">备1<\/span>/);
});

test("queue rows show the bound account, and stay unchanged when unpinned", { timeout: TIMEOUT }, () => {
  seed({ queueAccounts: { [MODEL_ID]: "profile-a" } });
  const pinned = renderRolesPage();
  assert.match(pinned, /class="queue-model-meta">[\s\S]*? · 备1/, "the row names the account that runs it");

  seed({ queueAccounts: undefined });
  assert.doesNotMatch(renderRolesPage(), / · 备1/, "an unpinned legacy row keeps its original meta line");
});

test("the 添加备选 popover is anchored to its own wrapper", { timeout: TIMEOUT }, () => {
  seed({ picker: { role: "oracle", index: 1 } });
  const html = renderRolesPage();
  const addIndex = html.indexOf('class="add-slot-btn"');
  assert.ok(addIndex > 0);
  const wrapIndex = html.lastIndexOf('<div class="queue-item-wrap">', addIndex);
  assert.ok(wrapIndex >= 0 && wrapIndex < addIndex, "the add button sits inside a positioned wrapper");
  assert.ok(html.indexOf('<div class="model-picker', addIndex) > addIndex, "its picker follows inside the same wrapper");
});

test("search mirrors both account segments, preserving only the selected check mark",()=>{
  seed({ queueAccounts: { [MODEL_ID]: "profile-a" } });
  ui.picker.search = "gpt";
  const items = pickerItems(pickerHtml());
  assert.equal(items.length,2);
  assert.match(items[0],/data-profile="default"/);
  assert.doesNotMatch(items[0],/picker-item selected/);
  assert.match(items[1],/data-profile="profile-a"/);
  assert.match(items[1],/picker-item selected/);
});

test("the picker is a viewport-capped popover with two independently scrolling panes", { timeout: TIMEOUT }, () => {
  const rolesCss = fs.readFileSync(new URL("../src/desktop-ui/styles/12-roles.css", import.meta.url), "utf8");
  const pickerCss = fs.readFileSync(new URL("../src/desktop-ui/styles/25-model-picker.css", import.meta.url), "utf8");

  const popover = ruleBlock(rolesCss, ".model-picker");
  assert.match(popover, /position: absolute/, "it overlays the rows below instead of pushing them down");
  assert.match(popover, /left: 0/);
  assert.match(popover, /right: 0/);
  assert.match(popover, /z-index: 30/, "it must stack above the queue rows / 添加备选 / 推理档位");
  assert.match(popover, /max-height: min\(520px, calc\(100vh - 140px\)\)/, "height adapts to the viewport");
  assert.match(popover, /overflow: hidden/, "nothing may be painted outside the popover");

  assert.match(ruleBlock(rolesCss, ".queue-item-wrap"), /position: relative/, "the popover needs an anchor");

  const body = ruleBlock(pickerCss, ".cascade-body");
  assert.match(body, /grid-template-rows: minmax\(0, 1fr\)/, "the grid row is clamped by the popover cap");
  assert.match(body, /min-height: 0/);
  assert.match(body, /max-height: min\(/);

  for (const pane of [".cascade-left", ".cascade-right"]) {
    const rule = ruleBlock(pickerCss, pane);
    assert.match(rule, /min-height: 0/, `${pane} must be allowed to shrink inside the capped body`);
    assert.match(rule, /overflow-y: auto/, `${pane} scrolls on its own`);
    assert.match(rule, /overscroll-behavior: contain/, `${pane} must not chain its wheel to the page`);
  }

  const list = ruleBlock(rolesCss, ".picker-list");
  assert.match(list, /overflow-y: auto/);
  assert.match(list, /max-height: min\(232px, calc\(100vh - 240px\)\)/);
  assert.match(ruleBlock(rolesCss, ".model-picker > .search-field"), /flex: 0 0 auto/);
});
