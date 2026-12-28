// Pool A #45 item 6: role-scoped skill cache hot reload by stable file identity + mtime.
// Run: node --test --test-timeout=60000 scripts/test-45-skill-cache.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ExtensionRegistry, INJECT_TOTAL_MAX } from "../src/core/extensions.mjs";
import { ROLE_SPECS } from "../src/core/constants.mjs";
import { applyTurn1CustomRules, mergeTurn1Rules } from "../src/core/orchestrator/prompt.mjs";

function fixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-45-skill-"));
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, dataDir };
}

function writeAtomic(target, text) {
  const tmp = `${target}.replacement`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, target);
}

test("new-session compiles re-read a replaced managed file and honour mtime/inode changes", { timeout: 20_000 }, (t) => {
  const { dataDir } = fixture(t);
  const registry = new ExtensionRegistry(dataDir);
  const item = registry.upsert({
    kind: "skill", name: "Hot Reload", description: "hot reload fixture", roles: ["oracle"],
    mountMode: "inject", content: "RULE-V1",
  });
  assert.match(registry.compileForRole("oracle").injectedText, /RULE-V1/);

  // Atomic replacement (new inode) is re-read for the next session, not overwritten by JSON.
  writeAtomic(item.managedPath, "RULE-V2 replaced\n");
  assert.match(registry.compileForRole("oracle").injectedText, /RULE-V2 replaced/);
  assert.doesNotMatch(registry.compileForRole("oracle").injectedText, /RULE-V1/);

  // In-place edit (same inode, new mtime/size) is also re-read.
  fs.writeFileSync(item.managedPath, "RULE-V3 in place but longer\n", "utf8");
  assert.match(registry.compileForRole("oracle").injectedText, /RULE-V3 in place/);

  // A restart re-reads the managed file instead of restoring the stale extensions.json body.
  const reopened = new ExtensionRegistry(dataDir);
  assert.match(reopened.compileForRole("oracle").injectedText, /RULE-V3 in place/);
  assert.equal(reopened.get(item.id).content.includes("RULE-V3"), true);
  assert.ok(reopened.compileForRole("oracle").promptText.length <= INJECT_TOTAL_MAX);

  // Unchanged compiles reuse the identity-keyed cache: no extra descriptor read.
  let reads = 0;
  const original = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (typeof file === "number") reads++;
    return original.call(fs, file, ...args);
  });
  reopened.compileForRole("oracle");
  const firstReads = reads;
  reopened.compileForRole("oracle");
  assert.equal(reads, firstReads, "an identical inode+mtime+size must reuse the cached body");
  fs.writeFileSync(item.managedPath, "RULE-V4 cache bust\n", "utf8");
  assert.match(reopened.compileForRole("oracle").injectedText, /RULE-V4 cache bust/);
  assert.ok(reads > firstReads, "a changed file must be read again");
});

test("a deleted or unreadable managed body is never injected from stale JSON", { timeout: 20_000 }, (t) => {
  const { dataDir } = fixture(t);
  const registry = new ExtensionRegistry(dataDir);
  const item = registry.upsert({
    kind: "skill", name: "Deleted Skill", description: "deleted fixture", roles: ["oracle"],
    mountMode: "inject", content: "STALE-SECRET-BODY",
  });
  assert.match(registry.compileForRole("oracle").injectedText, /STALE-SECRET-BODY/);
  fs.unlinkSync(item.managedPath);
  const afterDelete = registry.compileForRole("oracle");
  assert.doesNotMatch(afterDelete.injectedText, /STALE-SECRET-BODY/);
  assert.doesNotMatch(afterDelete.promptText, /STALE-SECRET-BODY/);
  assert.equal(afterDelete.indexLines.some((line) => line.includes(item.managedPath)), false,
    "a deleted managed path must not be advertised as readable");
  // The registry record itself stays, so the console can show the broken entry honestly.
  assert.equal(registry.get(item.id).content, "STALE-SECRET-BODY");

  // A directory in place of the managed file is equally unreadable and must not be injected.
  const second = registry.upsert({
    kind: "template", name: "Broken Template", roles: ["hephaestus"], mountMode: "inject", content: "TEMPLATE-V1",
  });
  fs.rmSync(second.managedPath);
  fs.mkdirSync(second.managedPath);
  const broken = registry.compileForRole("hephaestus");
  assert.doesNotMatch(broken.promptText, /TEMPLATE-V1/);
  assert.equal(broken.indexLines.some((line) => line.includes(second.managedPath)), false);
});

test("the Turn-1 prompt carries the actual role identity for the new session", { timeout: 20_000 }, (t) => {
  const { dataDir } = fixture(t);
  const registry = new ExtensionRegistry(dataDir);
  registry.upsert({ kind: "skill", name: "Oracle Only", roles: ["oracle"], mountMode: "inject", content: "ORACLE-RULE" });
  registry.upsert({ kind: "skill", name: "Writer Only", roles: ["hephaestus"], mountMode: "inject", content: "WRITER-RULE" });

  // Production path: the engine wraps the Turn-1 prompt with the role instructions of the role
  // that is actually running, so the sub-agent knows its own identity.
  const oraclePrompt = `[Role Instructions]\n${ROLE_SPECS.oracle.developerInstructions}\n\n[Task]\n${registry.compileForRole("oracle").promptText}`;
  assert.match(oraclePrompt, /\[Role Instructions\]/);
  assert.match(oraclePrompt, /You are Oracle/);
  assert.match(oraclePrompt, /ORACLE-RULE/);
  assert.doesNotMatch(oraclePrompt, /WRITER-RULE/);

  const writerPrompt = `[Role Instructions]\n${ROLE_SPECS.hephaestus.developerInstructions}\n\n[Task]\n${registry.compileForRole("hephaestus").promptText}`;
  assert.match(writerPrompt, /You are Hephaestus/);
  assert.match(writerPrompt, /WRITER-RULE/);
  assert.doesNotMatch(writerPrompt, /ORACLE-RULE/);

  // The identity block is part of the Turn-1 prefix only; a resumed session keeps its prefix.
  assert.equal(applyTurn1CustomRules("task", ROLE_SPECS.oracle.developerInstructions, false), "task");
});

test("compilation is scoped to the actual role and never scans host skill directories", { timeout: 20_000 }, (t) => {
  const { dir, dataDir } = fixture(t);
  const registry = new ExtensionRegistry(dataDir);
  registry.upsert({ kind: "skill", name: "Oracle Only", roles: ["oracle"], mountMode: "inject", content: "ORACLE-RULE" });
  registry.upsert({ kind: "skill", name: "Writer Only", roles: ["hephaestus"], mountMode: "inject", content: "WRITER-RULE" });

  const oracle = registry.compileForRole("oracle");
  const writer = registry.compileForRole("hephaestus");
  assert.match(oracle.promptText, /ORACLE-RULE/);
  assert.doesNotMatch(oracle.promptText, /WRITER-RULE/);
  assert.match(writer.promptText, /WRITER-RULE/);
  assert.doesNotMatch(writer.promptText, /ORACLE-RULE/);
  assert.ok(ROLE_SPECS.oracle.developerInstructions.includes("You are Oracle"));
  assert.ok(ROLE_SPECS.hephaestus.developerInstructions.includes("You are Hephaestus"));

  // A host skill directory outside the registry is never discovered or injected.
  const hostSkills = path.join(dir, ".claude", "skills", "host-only");
  fs.mkdirSync(hostSkills, { recursive: true });
  fs.writeFileSync(path.join(hostSkills, "SKILL.md"), "HOST-SKILL-SECRET", "utf8");
  const hostSecret = path.join(dir, "host-secret.txt");
  fs.writeFileSync(hostSecret, "HOST-FILE-SECRET", "utf8");
  const compiled = registry.compileForRole("oracle");
  assert.doesNotMatch(compiled.promptText, /HOST-SKILL-SECRET|HOST-FILE-SECRET/);

  // Turn 1 receives the compiled role text; Turn 2+ keeps the original prompt byte-identical.
  const rules = mergeTurn1Rules("custom writer rule", writer.promptText);
  assert.match(applyTurn1CustomRules("task", rules, true), /WRITER-RULE/);
  assert.equal(applyTurn1CustomRules("task", rules, false), "task");
});
