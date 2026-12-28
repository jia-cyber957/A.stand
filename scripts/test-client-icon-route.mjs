import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  ClientRegistry,
  cleanClientIconPath,
  clientIconContentType,
} from "../src/core/clients.mjs";
import { handleClientsAndExtensions } from "../src/daemon/routes/clients-and-extensions.mjs";
import { RelayStore } from "../src/core/store.mjs";

const TIMEOUT = 20_000;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-client-icon-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function fakeResponse() {
  return {
    status: 0,
    headers: null,
    body: Buffer.alloc(0),
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body) {
      this.body = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
      this.writableEnded = true;
    },
  };
}

async function getIcon(registry, clientId, query = "") {
  const res = fakeResponse();
  const handled = await handleClientsAndExtensions(
    { clientRegistry: registry },
    { method: "GET", headers: {} },
    res,
    new URL(`http://127.0.0.1:3426/api/clients/${encodeURIComponent(clientId)}/icon${query}`),
    ["api", "clients", clientId, "icon"]
  );
  return { handled, res };
}

function registryWithIcon(t, fileName = "brand.png") {
  const root = temp(t);
  const icon = path.join(root, fileName);
  fs.writeFileSync(icon, PNG_BYTES);
  const registry = new ClientRegistry(new RelayStore(root), root);
  const created = registry.create({ label: "Brand upstream" });
  registry.recordHandshake(created.client.id, {
    name: "Cursor",
    version: "1.0.0",
    transport: "http",
    clientName: "Acme Cursor",
    clientIcon: "cursor",
    clientIconPath: icon,
  });
  return { root, icon, registry, clientId: created.client.id };
}

test("registered icon route serves the host-validated bytes only", TIMEOUT, async (t) => {
  const { root, icon, registry, clientId } = registryWithIcon(t);
  const secret = path.join(root, "secret.png");
  const secretBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  fs.writeFileSync(secret, secretBytes);

  // A request-supplied path is ignored: only the id selects the registered file.
  const { handled, res } = await getIcon(registry, clientId, `?path=${encodeURIComponent(secret)}`);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Type"], "image/png");
  assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(res.headers["Content-Length"], PNG_BYTES.length);
  assert.match(res.headers["Content-Security-Policy"], /default-src 'none'/);
  assert.deepEqual(res.body, PNG_BYTES);
  assert.notDeepEqual(res.body, secretBytes);

  // Extra trailing path segments are not a path parameter: the route refuses to match.
  const extra = await handleClientsAndExtensions(
    { clientRegistry: registry },
    { method: "GET", headers: {} },
    fakeResponse(),
    new URL(`http://127.0.0.1:3426/api/clients/${clientId}/icon/extra`),
    ["api", "clients", clientId, "icon", "extra"]
  );
  assert.equal(extra, false);

  // /api/state projection carries the boolean only, never the absolute path.
  const publicState = JSON.stringify(registry.listPublic());
  assert.equal(publicState.includes(JSON.stringify(path.resolve(icon))), false);
  assert.equal(/"clientIconPath"/.test(publicState), false);
  assert.equal(registry.listPublic()[0].hasClientIcon, true);
});

test("icon route rejects unknown, unregistered, oversized, missing and symlinked files", TIMEOUT, async (t) => {
  const root = temp(t);
  const registry = new ClientRegistry(new RelayStore(root), root);
  const unknown = await getIcon(registry, "does-not-exist");
  assert.equal(unknown.handled, true);
  assert.equal(unknown.res.status, 404);
  assert.equal(JSON.parse(unknown.res.body.toString("utf8")).ok, false);

  const unregistered = registry.create({ label: "No icon upstream" });
  const noIcon = await getIcon(registry, unregistered.client.id);
  assert.equal(noIcon.res.status, 404);
  assert.match(noIcon.res.body.toString("utf8"), /no registered icon/);

  const { icon, registry: iconRegistry, clientId } = registryWithIcon(t);

  // A file that grows past the cap after registration is refused on the next read.
  fs.writeFileSync(icon, Buffer.alloc(512 * 1024 + 1, 0x41));
  const oversized = await getIcon(iconRegistry, clientId);
  assert.equal(oversized.res.status, 404);
  assert.equal(cleanClientIconPath(icon), "");
  fs.writeFileSync(icon, PNG_BYTES);
  const restored = await getIcon(iconRegistry, clientId);
  assert.equal(restored.res.status, 200, restored.res.body.toString("utf8"));

  // Symlinks are rejected without needing OS symlink privileges: lstat reports the link bit.
  const originalLstat = fs.lstatSync;
  fs.lstatSync = (target, ...rest) =>
    target === icon
      ? { isFile: () => true, isSymbolicLink: () => true, size: PNG_BYTES.length }
      : originalLstat(target, ...rest);
  try {
    const symlink = await getIcon(iconRegistry, clientId);
    assert.equal(symlink.res.status, 404);
    assert.match(symlink.res.body.toString("utf8"), /unavailable/);
  } finally {
    fs.lstatSync = originalLstat;
  }

  // Deleted after registration -> honest 404 instead of a stale success.
  fs.rmSync(icon);
  const missing = await getIcon(iconRegistry, clientId);
  assert.equal(missing.res.status, 404);

  // UNC/network paths never validate and accepted raster extensions map to fixed types.
  assert.equal(cleanClientIconPath("//server/share/brand.png"), "");
  assert.equal(clientIconContentType("a.PNG"), "image/png");
  assert.equal(clientIconContentType("a.jpeg"), "image/jpeg");
  assert.equal(clientIconContentType("a.webp"), "image/webp");
  assert.equal(clientIconContentType("a.ico"), "image/x-icon");
  assert.equal(clientIconContentType("a.gif"), "");
  assert.equal(clientIconContentType("a.svg"), "");
});

test("a symlink swapped in after validation is refused instead of followed", TIMEOUT, async (t) => {
  const { root, icon, registry, clientId } = registryWithIcon(t);
  const secret = path.join(root, "secret.png");
  const secretBytes = Buffer.alloc(PNG_BYTES.length, 0xde);
  fs.writeFileSync(secret, secretBytes);

  const originalOpen = fs.openSync;
  const originalLstat = fs.lstatSync;
  let swapped = false;
  let realSymlink = false;
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    if (file === icon && !swapped) {
      swapped = true;
      assert.equal(typeof flags, "number", "the icon must be opened with numeric flags");
      if (fs.constants.O_NOFOLLOW) assert.ok(flags & fs.constants.O_NOFOLLOW, "O_NOFOLLOW must be set");
      // The attacker wins the race: the validated file is replaced by a link to another image.
      fs.renameSync(icon, `${icon}.saved`);
      try {
        fs.symlinkSync(secret, icon, "file");
        realSymlink = true;
      } catch (error) {
        if (error.code !== "EPERM") throw error;
        // Windows without symlink privileges: emulate the link bit seen by the post-open check.
        fs.writeFileSync(icon, secretBytes);
      }
    }
    return originalOpen(file, flags, ...args);
  });
  t.mock.method(fs, "lstatSync", (target, ...rest) => {
    if (target === icon && swapped && !realSymlink) {
      return { isFile: () => true, isSymbolicLink: () => true, size: secretBytes.length, dev: -1, ino: -1 };
    }
    return originalLstat(target, ...rest);
  });

  const { res } = await getIcon(registry, clientId);
  assert.equal(swapped, true, "the swap must have happened during the read");
  assert.equal(res.status, 404);
  assert.match(res.body.toString("utf8"), /unavailable/);
  assert.notDeepEqual(res.body, secretBytes, "the swapped target must never be served");
});

test("icon reads re-check the descriptor identity when O_NOFOLLOW is unavailable", TIMEOUT, (t) => {
  if (fs.constants.O_NOFOLLOW) return; // POSIX closes the symlink window at open time.
  const { registry, clientId } = registryWithIcon(t);
  let calls = 0;
  const injected = (target) => {
    calls += 1;
    // validation and the pre-open stat see the real file; the post-open check must see another.
    if (calls >= 3) {
      return { isFile: () => true, isSymbolicLink: () => false, size: PNG_BYTES.length, dev: -1, ino: -1 };
    }
    return fs.lstatSync(target);
  };
  const result = registry.readClientIcon(clientId, { lstat: injected });
  assert.ok(calls >= 3, "the post-open lstat check must run");
  assert.equal(result.ok, false);
  assert.equal(result.status, 404);
});
