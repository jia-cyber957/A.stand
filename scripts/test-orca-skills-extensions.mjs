import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ClientRegistry } from "../src/core/clients.mjs";
import { ExtensionRegistry, INJECT_TOTAL_MAX } from "../src/core/extensions.mjs";
import { managedFile } from "../src/core/extensions/managed.mjs";
import { RelayStore } from "../src/core/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SKILL_DIR = path.join(ROOT, "plugin", "skills", "agent-relay");
const SKILL_PATH = path.join(SKILL_DIR, "SKILL.md");
const REFERENCES_DIR = path.join(SKILL_DIR, "references");
const OMISSION_PATTERN = /\+(\d+) more entries omitted to stay within 6000-char Turn-1 budget/;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(fs.realpathSync(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeSkill(dir, name, { body = "Rule body for the skill.", description = "" } = {}) {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const file = path.join(skillDir, "SKILL.md");
  const frontmatter = [`---`, `name: ${name}`, description ? `description: ${description}` : null, `---`, ""]
    .filter((line) => line !== null)
    .join("\n");
  fs.writeFileSync(file, `${frontmatter}\n${body}\n`, "utf8");
  return file;
}

test("both setup prompts install the entire bundled skill with its references", () => {
  withTempDir("orca-skill-setup-", (dir) => {
    const clients = new ClientRegistry(new RelayStore(dir), dir);
    const { client } = clients.create({ label: "Skill test" });
    const bundle = clients.buildSetupBundle(client.id, { skillsFile: SKILL_PATH });
    assert.ok(bundle.promptZh.includes(`整个 ${SKILL_DIR} 目录递归复制`));
    assert.ok(bundle.promptEn.includes(`recursively copy the entire ${SKILL_DIR} directory`));
    for (const prompt of [bundle.promptZh, bundle.promptEn]) {
      assert.match(prompt, /skills\/a-stand\//);
      assert.match(prompt, /SKILL\.md[^\n]*references\/\*\.md/);
    }
  });
});

test("path_index lines point at the internal hosted copy and keep a stable ext id", () => {
  withTempDir("orca-ext-index-", (dir) => {
    const registry = new ExtensionRegistry(dir);
    const skillSource = "plugin/skills/demo/SKILL.md";
    const templateSource = "plugin/templates/review-checklist.md";

    const skillWithPath = registry.upsert({
      kind: "skill",
      name: "Demo Path Skill",
      description: "skill mounted by path",
      roles: ["oracle"],
      mountMode: "path_index",
      content: "placeholder",
      sourcePath: skillSource,
    });
    const templateWithPath = registry.upsert({
      kind: "template",
      name: "Path Template",
      description: "template mounted by path",
      roles: ["oracle"],
      mountMode: "path_index",
      content: "placeholder",
      sourcePath: templateSource,
    });
    const storedSkill = registry.upsert({
      kind: "skill",
      name: "Stored Skill",
      description: "content-only skill",
      roles: ["oracle"],
      mountMode: "path_index",
      content: "inline skill content",
    });
    const storedTemplate = registry.upsert({
      kind: "template",
      name: "Stored Template",
      description: "content-only template",
      roles: ["oracle"],
      mountMode: "path_index",
      content: "inline template content",
    });

    for (const item of [skillWithPath, templateWithPath, storedSkill, storedTemplate]) {
      assert.match(item.id, /^ext_[0-9a-f]{12}$/);
      assert.ok(item.managedPath, `item ${item.id} must be hosted internally`);
      assert.ok(fs.existsSync(item.managedPath), `managed copy missing for ${item.id}`);
    }

    const compiled = registry.compileForRole("oracle");
    const lineFor = (id) => compiled.indexLines.find((line) => line.includes(`id=${id}`));

    const skillLine = lineFor(skillWithPath.id);
    assert.ok(skillLine, "hosted skill line missing");
    assert.ok(skillLine.includes(`read ${skillWithPath.managedPath} when relevant`), skillLine);
    assert.ok(!skillLine.includes(skillSource), "external origin must not be the read target");
    assert.ok(skillLine.includes(`id=${skillWithPath.id}`), skillLine);

    const templateLine = lineFor(templateWithPath.id);
    assert.ok(templateLine, "hosted template line missing");
    assert.ok(templateLine.includes(`template · read ${templateWithPath.managedPath} when relevant`), templateLine);
    assert.ok(!templateLine.includes(templateSource), "external origin must not be the read target");
    assert.ok(templateLine.includes(`id=${templateWithPath.id}`), templateLine);

    const storedSkillLine = lineFor(storedSkill.id);
    assert.ok(storedSkillLine, "content-only skill line missing");
    assert.ok(storedSkillLine.includes(`read ${storedSkill.managedPath} when relevant`), storedSkillLine);
    assert.ok(storedSkillLine.includes(`id=${storedSkill.id}`), storedSkillLine);

    const storedTemplateLine = lineFor(storedTemplate.id);
    assert.ok(storedTemplateLine, "content-only template line missing");
    assert.ok(storedTemplateLine.includes(`template · read ${storedTemplate.managedPath} when relevant`), storedTemplateLine);
    assert.ok(storedTemplateLine.includes(`id=${storedTemplate.id}`), storedTemplateLine);

    for (const line of compiled.indexLines) {
      assert.ok(!line.includes("(read on demand)"), `non-actionable index row: ${line}`);
      assert.ok(!line.includes("(template — apply when relevant)"), `non-actionable template row: ${line}`);
      assert.match(line, /id=(?:ext_[0-9a-f]{12}|unassigned)/, `missing locator id: ${line}`);
    }
  });
});

test("compileForRole strictly enforces the 6000-char total Turn-1 budget", () => {
  withTempDir("orca-ext-budget-", (dir) => {
    const registry = new ExtensionRegistry(dir);

    for (let i = 0; i < 120; i += 1) {
      registry.upsert({
        kind: "skill",
        name: `Indexed Skill ${String(i).padStart(3, "0")}`,
        description: `Path-indexed skill number ${i} for budget coverage`,
        roles: ["oracle", "hephaestus"],
        mountMode: "path_index",
        sourcePath: `skills/pack/skill-${String(i).padStart(3, "0")}.md`,
        content: "placeholder",
      });
    }

    for (let i = 0; i < 80; i += 1) {
      registry.upsert({
        kind: "mcp",
        name: `MCP Gateway ${String(i).padStart(2, "0")} ${"m".repeat(40)}`,
        description: "budget filler MCP entry",
        roles: ["oracle"],
        transport: "http",
        url: `https://mcp.example.test/${i}`,
      });
    }

    registry.upsert({
      kind: "skill",
      name: "Injected Guardrail",
      description: "injected skill that must stay visible",
      roles: ["oracle"],
      mountMode: "inject",
      content: "Always run tests with an explicit timeout.\n".repeat(80),
    });

    const compiled = registry.compileForRole("oracle");
    assert.equal(compiled.mcpNames.length, 80, "all active MCP names should remain discoverable in metadata");
    assert.ok(compiled.indexLines.length >= 120, "path_index lines should cover every mounted skill");
    assert.ok(compiled.injectedText.length > 0, "injected skill content should survive the budget pass");
    assert.ok(compiled.injectedText.includes("Injected Guardrail"), "first injected skills should stay visible");
    assert.ok(
      compiled.promptText.length <= INJECT_TOTAL_MAX,
      `promptText ${compiled.promptText.length} exceeds INJECT_TOTAL_MAX ${INJECT_TOTAL_MAX}`
    );
    assert.ok(compiled.promptText.length <= 6_000);
    assert.ok(compiled.promptText.includes("[A.stand · On-demand Skills & Templates]"));
    assert.ok(compiled.promptText.includes("[A.stand · Subagent MCP (metadata only)]"));
    assert.match(compiled.promptText, OMISSION_PATTERN);
    const omissionSummaries =
      compiled.promptText.match(/more entries omitted to stay within 6000-char Turn-1 budget/g) || [];
    assert.equal(
      omissionSummaries.length,
      1,
      `expected one grouped omission summary line, got ${omissionSummaries.length}`
    );
    assert.ok(!compiled.promptText.includes("(read on demand)"), "budgeted prompt kept a bare index row");
  });
});

test("imported skills survive deletion of the original external file", () => {
  withTempDir("orca-ext-hosted-", (dir) => {
    const sourceRoot = path.join(dir, "external");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const file = writeSkill(sourceRoot, "survivor", { body: "Keep this rule alive.", description: "Survives deletion." });

    const registry = new ExtensionRegistry(dataDir);
    const item = registry.importSkill(file, { mountMode: "path_index" });
    assert.ok(item.managedPath.startsWith(path.join(dataDir, "extensions", "skills") + path.sep), item.managedPath);
    assert.equal(item.sourcePath, file);
    assert.equal(item.mountMode, "path_index");

    fs.rmSync(sourceRoot, { recursive: true, force: true });
    assert.ok(!fs.existsSync(file), "external origin should be gone");

    const reloaded = new ExtensionRegistry(dataDir);
    const stored = reloaded.get(item.id);
    assert.ok(stored, "entry must survive a restart");
    assert.ok(fs.existsSync(stored.managedPath), "hosted copy must still exist");
    assert.equal(fs.readFileSync(stored.managedPath, "utf8").trim(), "Keep this rule alive.");

    const line = reloaded.compileForRole("oracle").indexLines.find((row) => row.includes(`id=${item.id}`));
    assert.ok(line && line.includes(`read ${stored.managedPath} when relevant`), line);
  });
});

test("manually created skills and templates are hosted in the data directory", () => {
  withTempDir("orca-ext-manual-", (dir) => {
    const registry = new ExtensionRegistry(dir);
    const skill = registry.upsert({ kind: "skill", name: "Manual Skill", content: "manual body", mountMode: "path_index" });
    const template = registry.upsert({ kind: "template", name: "Manual Template", content: "template body", mountMode: "path_index" });

    assert.equal(path.dirname(path.dirname(skill.managedPath)), path.join(dir, "extensions", "skills"));
    assert.equal(path.basename(skill.managedPath), "SKILL.md");
    assert.equal(path.dirname(path.dirname(template.managedPath)), path.join(dir, "extensions", "templates"));
    assert.equal(path.basename(template.managedPath), "template.md");
    assert.equal(fs.readFileSync(skill.managedPath, "utf8").trim(), "manual body");

    assert.ok(registry.delete(skill.id));
    assert.ok(!fs.existsSync(skill.managedPath), "managed copy must be removed with the entry");
  });
});

test("recursive scan finds nested SKILL.md entries and flags already-imported ones", () => {
  withTempDir("orca-ext-scan-", (dir) => {
    const dataDir = path.join(dir, "data");
    const root = path.join(dir, "pack");
    fs.mkdirSync(dataDir, { recursive: true });
    const first = writeSkill(root, "alpha", { body: "a".repeat(50), description: "Alpha skill." });
    writeSkill(path.join(root, "nested"), "beta", { body: "b".repeat(2_000), description: "Beta skill." });
    fs.mkdirSync(path.join(root, "node_modules", "skipme"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "skipme", "SKILL.md"), "ignored", "utf8");

    const registry = new ExtensionRegistry(dataDir);
    const scan = registry.scanLocal(root);

    assert.equal(scan.root, path.resolve(root));
    assert.equal(scan.items.length, 2, `unexpected scan rows: ${scan.items.map((row) => row.relativePath).join(", ")}`);
    const alpha = scan.items.find((row) => row.name === "alpha");
    const beta = scan.items.find((row) => row.name === "beta");
    assert.ok(alpha && beta);
    assert.equal(alpha.relativePath, "alpha/SKILL.md");
    assert.equal(alpha.sourcePath, first);
    assert.equal(alpha.recommendedMountMode, "inject");
    assert.equal(beta.relativePath, "nested/beta/SKILL.md");
    assert.equal(beta.recommendedMountMode, "path_index");
    assert.equal(beta.charCount, fs.readFileSync(beta.sourcePath, "utf8").length);
    assert.equal(alpha.alreadyExists, false);

    registry.importSkill(first);
    const after = registry.scanLocal(root);
    assert.equal(after.items.find((row) => row.name === "alpha").alreadyExists, true);
    assert.equal(after.items.find((row) => row.name === "beta").alreadyExists, false);
  });
});

test("scan rejects missing paths and stays bounded on cyclic folders", () => {
  withTempDir("orca-ext-scan-bounds-", (dir) => {
    const registry = new ExtensionRegistry(path.join(dir, "data"));
    assert.throws(() => registry.scanLocal(path.join(dir, "nope")), /路径不存在/);

    const emptyRoot = path.join(dir, "empty");
    fs.mkdirSync(emptyRoot, { recursive: true });
    assert.throws(() => registry.scanLocal(emptyRoot), /未找到任何 SKILL\.md/);

    const root = path.join(dir, "cycle");
    writeSkill(root, "one", { body: "x" });
    const link = path.join(root, "loop");
    try {
      fs.symlinkSync(root, link, "junction");
    } catch {
      // Junction creation can be blocked by policy; the cap test below still applies.
    }

    const bounded = registry.scanLocal(root, { maxDepth: 2, maxEntries: 20 });
    assert.ok(bounded.items.length <= 20, `scan must honour the entry cap, got ${bounded.items.length}`);
    assert.ok(bounded.items.some((row) => row.name === "one"));
  });
});

test("batch import de-duplicates by source path and name and reports overwrite counts", () => {
  withTempDir("orca-ext-batch-", (dir) => {
    const dataDir = path.join(dir, "data");
    const root = path.join(dir, "pack");
    fs.mkdirSync(dataDir, { recursive: true });
    const first = writeSkill(root, "gamma", { body: "gamma v1", description: "Gamma." });
    const second = writeSkill(root, "delta", { body: "delta v1", description: "Delta." });

    const registry = new ExtensionRegistry(dataDir);
    const firstRun = registry.importSkillsBatch([first, second], { roles: ["oracle"] });
    assert.equal(firstRun.created, 2);
    assert.equal(firstRun.updated, 0);
    assert.deepEqual(firstRun.items.map((item) => item.name).sort(), ["delta", "gamma"]);
    assert.ok(firstRun.items.every((item) => item.roles.length === 1 && item.roles[0] === "oracle"));

    fs.writeFileSync(first, `---\nname: gamma\ndescription: Gamma.\n---\n\ngamma v2\n`, "utf8");
    const secondRun = registry.importSkillsBatch([first, second], { roles: ["hephaestus"], mountMode: "inject" });
    assert.equal(secondRun.created, 0);
    assert.equal(secondRun.updated, 2);
    assert.equal(secondRun.items.length, 2, "re-import must overwrite instead of duplicating");
    assert.equal(
      registry.list().filter((item) => item.kind === "skill" && item.name === "gamma").length,
      1
    );

    const gamma = registry.list().find((item) => item.name === "gamma");
    assert.equal(fs.readFileSync(gamma.managedPath, "utf8").trim(), "gamma v2");
    assert.equal(gamma.mountMode, "inject");
    assert.deepEqual(gamma.roles, ["hephaestus"]);

    assert.throws(() => registry.importSkillsBatch([]), /请至少勾选一个 Skill/);
  });
});

test("direct and batch imports reject linked paths and non-Markdown files", () => {
  withTempDir("orca-ext-import-boundary-", (dir) => {
    const registry = new ExtensionRegistry(path.join(dir, "data"));
    const direct = writeSkill(dir, "direct");
    const outside = writeSkill(dir, "outside");
    const linkedRoot = path.join(dir, "linked");
    fs.symlinkSync(path.dirname(outside), linkedRoot, "junction");
    const linkedFile = path.join(linkedRoot, "SKILL.md");
    const plainText = path.join(dir, "private.txt");
    fs.writeFileSync(plainText, "plain text");

    assert.throws(() => registry.scanLocal(linkedRoot), /symbolic links/i);
    assert.throws(() => registry.importSkill(linkedRoot), /symbolic links/i);
    assert.throws(() => registry.importSkillsBatch([direct, linkedFile]), /symbolic links/i);
    assert.throws(() => registry.scanLocal(plainText), /Markdown/i);
    assert.throws(() => registry.importSkill(plainText), /Markdown/i);
    assert.ok(!registry.list().some((item) => item.name === "direct" || item.name === "outside"));
  });
});

test("legacy IDs are repaired and managed directory links cannot redirect operations", () => {
  withTempDir("orca-ext-host-boundary-", (dir) => {
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir);
    const outside = writeSkill(dir, "outside", { body: "Keep outside intact." });
    const original = fs.readFileSync(outside, "utf8");
    const id = "../../../outside";
    const record = { id, kind: "skill", name: "Legacy", content: "Body", managedPath: outside, mountMode: "path_index" };
    fs.writeFileSync(path.join(dataDir, "extensions.json"), JSON.stringify({ version: 1, items: [record] }));

    assert.throws(() => managedFile(dataDir, "skill", id), /Invalid managed extension ID/);
    const registry = new ExtensionRegistry(dataDir);
    const [item] = registry.list();
    assert.match(item.id, /^ext_[0-9a-f]{12}$/);
    assert.equal(new ExtensionRegistry(dataDir).list()[0].id, item.id);
    assert.equal(fs.readFileSync(item.managedPath, "utf8").trim(), "Body");
    assert.equal(fs.readFileSync(outside, "utf8"), original);

    const managedDir = path.dirname(item.managedPath);
    fs.renameSync(managedDir, path.join(dir, "backup"));
    fs.symlinkSync(path.dirname(outside), managedDir, "junction");
    assert.throws(() => registry.update(item.id, { content: "Overwrite" }), /Unsafe managed extension path/);
    assert.throws(() => registry.delete(item.id), /Unsafe managed extension path/);
    assert.equal(registry.get(item.id).content, "Body");
    assert.ok(registry.compileForRole("oracle").indexLines.every((line) => !line.includes(item.managedPath)));
    assert.equal(fs.readFileSync(outside, "utf8"), original);
  });
});

test("external Markdown imports and hosted paths reject file replacement during open", { timeout: 5_000 }, (t) => {
  withTempDir("orca-ext-open-race-", (dir) => {
    const registry = new ExtensionRegistry(path.join(dir, "data"));
    const source = writeSkill(dir, "original");
    const replacement = writeSkill(dir, "replacement");
    const item = registry.upsert({ kind: "skill", name: "Hosted", content: "stable", mountMode: "path_index" });
    const open = fs.openSync;
    const intercepted = new Set();
    const mock = t.mock.method(fs, "openSync", (file, flags, ...args) => {
      if ((file === source || file === item.managedPath) && !intercepted.has(file)) {
        intercepted.add(file);
        fs.renameSync(file, `${file}.saved`);
        fs.copyFileSync(replacement, file);
        assert.equal(typeof flags, "number");
        if (fs.constants.O_NOFOLLOW) assert.ok(flags & fs.constants.O_NOFOLLOW);
      }
      return open(file, flags, ...args);
    });
    try {
      assert.throws(() => registry.importSkill(source), /file is not readable/i);
      assert.ok(registry.compileForRole("oracle").indexLines.every((line) => !line.includes(item.managedPath)));
      assert.deepEqual([...intercepted], [source, item.managedPath]);
      assert.equal(registry.get(item.id).content, "stable");
    } finally {
      mock.mock.restore();
    }
  });
});

test("managed body writes use an exclusive descriptor and reject a replaced temp file before publish", { timeout: 5_000 }, (t) => {
  withTempDir("orca-ext-write-race-", (dir) => {
    const registry = new ExtensionRegistry(dir);
    const item = registry.upsert({ kind: "skill", name: "Hosted", content: "stable" });
    const open = fs.openSync;
    const close = fs.closeSync;
    let tmp;
    let tmpFd;
    const openMock = t.mock.method(fs, "openSync", (file, flags, ...args) => {
      if (!tmp && typeof file === "string" && file.startsWith(`${item.managedPath}.`) && file.endsWith(".tmp")) {
        assert.ok(flags & fs.constants.O_EXCL);
        if (fs.constants.O_NOFOLLOW) assert.ok(flags & fs.constants.O_NOFOLLOW);
        tmp = file;
        tmpFd = open(file, flags, ...args);
        return tmpFd;
      }
      return open(file, flags, ...args);
    });
    const closeMock = t.mock.method(fs, "closeSync", (fd) => {
      close(fd);
      if (fd === tmpFd) {
        tmpFd = undefined;
        fs.renameSync(tmp, `${tmp}.saved`);
        fs.writeFileSync(tmp, "replacement", { flag: "wx" });
      }
    });
    try {
      assert.throws(() => registry.update(item.id, { content: "new body" }), /Unsafe managed extension path/);
      assert.ok(tmp);
    } finally {
      closeMock.mock.restore();
      openMock.mock.restore();
    }
    assert.equal(fs.readFileSync(`${tmp}.saved`, "utf8"), "new body\n");
    assert.equal(fs.readFileSync(tmp, "utf8"), "replacement");
    assert.equal(fs.readFileSync(item.managedPath, "utf8"), "stable\n");
    assert.equal(registry.get(item.id).content, "stable");
  });
});

test("agent-relay SKILL.md is slim, valid, and references live Layer-3 files", () => {
  const raw = fs.readFileSync(SKILL_PATH, "utf8");
  const lines = raw.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  assert.ok(lines.length <= 85, `SKILL.md has ${lines.length} lines; expected <= 85`);
  assert.ok(lines.length >= 40, `SKILL.md has only ${lines.length} lines; Layer-2 content looks incomplete`);

  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw);
  assert.ok(frontmatter, "SKILL.md is missing a valid frontmatter block");
  const meta = {};
  for (const line of frontmatter[1].split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (match) meta[match[1].toLowerCase()] = match[2].trim();
  }
  assert.equal(meta.name, "agent-relay");
  assert.ok(meta.description && meta.description.length >= 40, "description should explain what/when in one sentence");
  assert.match(meta.description, /[.!?]$/);
  assert.match(raw, /On-Demand Reference Directory/);
  assert.match(raw, /按需查阅目录/);

  const links = [...raw.matchAll(/\[[^\]]+\]\((references\/[^)]+\.md)\)/g)].map((match) => match[1]);
  assert.equal(new Set(links).size, 3, `expected exactly 3 reference links, got ${[...new Set(links)].join(", ")}`);
  for (const relative of new Set(links)) {
    const absolute = path.resolve(SKILL_DIR, relative);
    assert.ok(absolute.startsWith(`${SKILL_DIR}${path.sep}`), `reference link escapes the skill dir: ${relative}`);
    assert.ok(fs.existsSync(absolute), `broken reference link: ${relative}`);
    assert.ok(fs.statSync(absolute).isFile(), `reference link is not a file: ${relative}`);
    assert.ok(fs.readFileSync(absolute, "utf8").trim().length > 0, `empty reference file: ${relative}`);
  }

  const referenceFiles = fs.readdirSync(REFERENCES_DIR).filter((name) => name.endsWith(".md")).sort();
  assert.deepEqual(referenceFiles, ["async-and-recovery.md", "parallel-worktrees.md", "setup-and-models.md"]);

  for (const name of referenceFiles) {
    const referenceText = fs.readFileSync(path.join(REFERENCES_DIR, name), "utf8");
    for (const match of referenceText.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^(?:https?:|#|mailto:)/i.test(target)) continue;
      const absolute = path.resolve(REFERENCES_DIR, target.split("#")[0]);
      assert.ok(
        fs.existsSync(absolute) && fs.statSync(absolute).isFile(),
        `broken link in ${name}: ${target}`
      );
    }
  }

  for (const file of [SKILL_PATH, ...referenceFiles.map((name) => path.join(REFERENCES_DIR, name))]) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/[A-Za-z]:\\Users\\/i.test(text), `local machine path leaked into ${path.basename(file)}`);
  }
});
