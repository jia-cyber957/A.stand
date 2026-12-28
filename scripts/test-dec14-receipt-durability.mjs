import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { RelayStore } from "../src/core/store.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { registerSessionTool } from "../src/daemon/mcp-tools/session.mjs";

const fixtureDir = path.resolve("virtual-dec14-receipt-fixture");
const receiptPath = path.join(fixtureDir, "receipts.json");
const firstJob = "job_receipt_one";
const secondJob = "job_receipt_two";

function fixture(t) {
  // No filesystem, server, account or CLI side effects. Exercise the real JSON
  // writer, persisted loader, orchestrator, and registered session-tool handler.
  const files = new Map();
  const commits = [];
  let failCommit = false;
  let beforeCommit = () => [];
  const scoped = (p) => {
    assert.ok(p === fixtureDir || p.startsWith(fixtureDir + path.sep), "unexpected fixture FS path: " + p);
    return p;
  };
  const ioError = (code, message) => Object.assign(new Error(message), { code });
  t.mock.method(fs, "existsSync", (p) => files.has(scoped(p)));
  t.mock.method(fs, "mkdirSync", (p) => { scoped(p); });
  t.mock.method(fs, "readFileSync", (p) => {
    if (!files.has(scoped(p))) throw ioError("ENOENT", "missing fixture file");
    return files.get(p);
  });
  t.mock.method(fs, "readdirSync", (p) => {
    scoped(p);
    return [...files.keys()].filter((name) => path.dirname(name) === p).map((name) => path.basename(name));
  });
  t.mock.method(fs, "writeFileSync", (p, content) => files.set(scoped(p), content));
  t.mock.method(fs, "renameSync", (from, to) => {
    scoped(from);
    scoped(to);
    assert.ok(files.has(from), "atomic save must write a temporary file before rename");
    if (to === receiptPath) {
      commits.push(beforeCommit());
      if (failCommit) throw ioError("EIO", "synthetic receipt rename failure");
    }
    files.set(to, files.get(from));
    files.delete(from);
  });
  for (const jobId of [firstJob, secondJob]) {
    files.set(path.join(fixtureDir, "jobs", jobId + ".status.json"), JSON.stringify({
      jobId, status: "completed", role: "oracle", conversationId: "receipt-test",
      cwd: fixtureDir, finishedAt: Date.now() - 1_000,
    }));
    files.set(path.join(fixtureDir, "outputs", jobId + ".txt"), "synthetic completed result");
  }

  function open() {
    const store = new RelayStore(fixtureDir);
    const relay = new RelayOrchestrator(store, null);
    void relay.modelCooldowns.shutdown(); // Clear startup/interval timers before they can probe.
    let call;
    registerSessionTool({ registerTool(name, _schema, handler) {
      assert.equal(name, "agent_relay_session");
      call = handler;
    } }, { orchestrator: relay, clientContext: () => ({}), recordCall: () => {} });
    return { store, call };
  }
  return {
    open, commits,
    failRenames(value) { failCommit = value; },
    observeBeforeCommit(callback) { beforeCommit = callback; },
  };
}

async function receiptState(call) {
  const response = await call({ action: "recover", jobId: firstJob });
  assert.equal(response.structuredContent?.ok, true, JSON.stringify(response));
  const [row] = response.structuredContent.recovered;
  return { unread: row.resultUnread, accepted: row.userAccepted };
}

for (const kind of ["result_ack", "user_accept"]) {
  test(kind + ": failed write is invisible and remains retriable", { timeout: 5_000 }, async (t) => {
    const f = fixture(t);
    const { store, call } = f.open();
    const otherKind = kind === "result_ack" ? "user_accept" : "result_ack";
    const ack = () => call({ action: "ack", jobId: firstJob, kind });
    const other = await call({ action: "ack", jobId: firstJob, kind: otherKind });
    assert.equal(other.structuredContent?.ok, true);
    const original = store.getReceipt(firstJob, otherKind);
    const before = await receiptState(call);
    f.observeBeforeCommit(() => store.getReceipt(firstJob, kind));

    f.failRenames(true);
    const first = await ack();
    assert.equal(first.isError, true);
    assert.match(first.content[0].text, /synthetic receipt rename failure/);
    const sameProcess = await receiptState(call);
    const reopenedAfterFailure = await receiptState(f.open().call);
    const retryWhileBroken = await ack();
    f.failRenames(false);

    const retry = await ack();
    const reopened = f.open();
    const replay = await reopened.call({ action: "ack", jobId: firstJob, kind });
    assert.deepEqual({
      sameProcess, reopenedAfterFailure,
      retryWhileBrokenIsError: retryWhileBroken.isError === true,
      retryDuplicate: retry.structuredContent?.duplicate,
      reopenDuplicate: replay.structuredContent?.duplicate,
      publishedBeforeCommit: f.commits.slice(1),
    }, {
      sameProcess: before, reopenedAfterFailure: before,
      retryWhileBrokenIsError: true, retryDuplicate: false, reopenDuplicate: true,
      publishedBeforeCommit: [null, null, null],
    });
    assert.deepEqual(await receiptState(reopened.call), { unread: false, accepted: true });
    assert.deepEqual(reopened.store.getReceipt(firstJob, otherKind), original);
    assert.deepEqual(reopened.store.getReceipt(firstJob, kind), store.getReceipt(firstJob, kind));
    assert.equal(replay.structuredContent.receipts[0].createdAt, retry.structuredContent.receipts[0].createdAt);
    assert.equal(f.commits.length, 4, "idempotent replay must not rewrite disk");
  });
}

test("normal ACK preserves request order, deduplicates IDs and never accepts for the user", { timeout: 5_000 }, async (t) => {
  const f = fixture(t);
  const { call } = f.open();
  const unknown = await call({ action: "ack", jobIds: [firstJob, "unknown_job"] });
  assert.equal(unknown.structuredContent?.ok, false);
  assert.equal(f.commits.length, 0);
  const response = await call({ action: "ack", jobId: firstJob, jobIds: [secondJob, firstJob, secondJob] });
  assert.equal(response.structuredContent?.ok, true);
  assert.equal(response.structuredContent.kind, "result_ack");
  assert.deepEqual(response.structuredContent.jobIds, [secondJob, firstJob]);
  assert.deepEqual(response.structuredContent.receipts.map((r) => r.duplicate), [false, false]);
  assert.deepEqual(await receiptState(f.open().call), { unread: false, accepted: false });
  const replay = await call({ action: "ack", jobIds: [secondJob, firstJob] });
  assert.equal(replay.structuredContent?.duplicate, true);
  assert.equal(f.commits.length, 2);
});
