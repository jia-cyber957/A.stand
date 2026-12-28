import assert from "node:assert/strict";
import test from "node:test";

/**
 * P2-9 — pointer-sort has no automated coverage.
 *
 * The module is browser-facing, so this suite supplies a tiny deterministic DOM stub (elements,
 * container children, one 40px row per item) and drives the real bindPointerSort listeners:
 *   • pointerdown → move past the threshold → pointerup reorders and persists once,
 *   • a move below the threshold is a click, not a drag,
 *   • Escape / pointercancel restore the previous order and never persist.
 */

const TIMEOUT = 5_000;
const ITEM_HEIGHT = 40;
const ITEM_WIDTH = 120;

class ClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const name of names) if (name) this.set.add(name); }
  remove(...names) { for (const name of names) this.set.delete(name); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name); else this.set.delete(name);
    return next;
  }
}

function matchesSelector(node, selector) {
  if (!selector || !node || node.nodeType !== 1) return false;
  return String(selector).split(",").some((raw) => {
    const part = raw.trim();
    if (!part) return false;
    if (part === "*") return true;
    if (part.startsWith(".")) return node.classList.contains(part.slice(1));
    if (part.startsWith("[")) {
      const attr = part.slice(1, -1).split("=")[0].trim();
      return node.getAttribute(attr) !== null;
    }
    return node.tagName === part.toUpperCase();
  });
}

class StubElement {
  constructor(tag = "div") {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.classList = new ClassList();
    this._attrs = new Map();
    this.style = {};
    this.dataset = {};
    this._rect = { left: 0, top: 0, width: ITEM_WIDTH, height: ITEM_HEIGHT };
  }

  get className() { return [...this.classList.set].join(" "); }
  set className(value) { this.classList.set = new Set(String(value).split(/\s+/).filter(Boolean)); }

  getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; }
  setAttribute(name, value) { this._attrs.set(name, String(value)); }
  removeAttribute(name) { this._attrs.delete(name); }

  getBoundingClientRect() { return { ...this._rect }; }
  getClientRects() { return [this._rect]; }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const index = this.parentElement.children.indexOf(this);
    return index >= 0 ? this.parentElement.children[index + 1] || null : null;
  }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const index = this.parentElement.children.indexOf(this);
    return index > 0 ? this.parentElement.children[index - 1] : null;
  }

  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.nodeType === 1 && node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, reference) {
    if (child.parentElement) child.parentElement.removeChild(child);
    const index = reference ? this.children.indexOf(reference) : this.children.length;
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    child.parentElement = this;
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentElement = null;
    return child;
  }
  remove() { if (this.parentElement) this.parentElement.removeChild(this); }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }
  querySelectorAll(selector) {
    return this.children.filter((child) => child.matches(selector));
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  addEventListener() {}
}

const documentHandlers = new Map();

function installDom() {
  const html = new StubElement("html");
  const documentStub = {
    documentElement: html,
    createElement: (tag) => new StubElement(tag),
    addEventListener(type, handler) {
      if (!documentHandlers.has(type)) documentHandlers.set(type, []);
      documentHandlers.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      const list = documentHandlers.get(type) || [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
  };
  globalThis.document = documentStub;
  globalThis.getComputedStyle = () => ({ borderRadius: "8px" });
  return { document: documentStub, html };
}

function fire(type, payload = {}) {
  const event = {
    type,
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    isPrimary: true,
    clientX: 0,
    clientY: 0,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...payload,
  };
  for (const handler of [...(documentHandlers.get(type) || [])]) handler(event);
  return event;
}

function makeItems(count = 3) {
  const container = new StubElement("div");
  const items = [];
  for (let index = 0; index < count; index += 1) {
    const item = new StubElement("div");
    item.className = "item";
    item.dataset.id = `i${index}`;
    item._rect = { left: 0, top: index * ITEM_HEIGHT, width: ITEM_WIDTH, height: ITEM_HEIGHT };
    container.appendChild(item);
    items.push(item);
  }
  return { container, items };
}

async function fixture(t) {
  const { bindPointerSort } = await import("../src/desktop-ui/core/pointer-sort.js");
  const { container, items } = makeItems();
  const drops = [];
  const unbind = bindPointerSort({
    itemSelector: ".item",
    threshold: 5,
    idOf: (node) => node.dataset.id,
    onDrop: (order) => drops.push([...order]),
  });
  t.after(() => {
    unbind();
    documentHandlers.clear();
  });
  const ids = () => container.querySelectorAll(".item").map((item) => item.dataset.id);
  return { container, items, drops, ids };
}

test("pointerdown → move past the threshold → pointerup reorders exactly once", { timeout: TIMEOUT }, async (t) => {
  const { document: doc, html } = installDom();
  const { container, items, drops, ids } = await fixture(t);
  assert.deepEqual(ids(), ["i0", "i1", "i2"]);

  fire("pointerdown", { target: items[0], clientY: 10 });
  fire("pointermove", { clientY: 110 });
  assert.equal(container.querySelectorAll(".pointer-sort-placeholder").length, 1, "a placeholder reserves the slot");
  // #42a — the floating drag item is mounted on document.body (stub host: documentElement)
  // for the whole drag, then returned to the container on drop.
  assert.equal(items[0].parentElement, doc.body || html, "drag item floats on the document host while dragging");
  fire("pointerup", { clientY: 110 });

  assert.deepEqual(drops, [["i1", "i2", "i0"]]);
  assert.deepEqual(ids(), ["i1", "i2", "i0"]);
  assert.equal(items[0].parentElement, container, "dropped item returns to its container");
  assert.equal(container.querySelectorAll(".pointer-sort-placeholder").length, 0);
  assert.equal(items[0].classList.contains("pointer-sort-dragging"), false);
});

test("movement below the threshold is a click and never reorders", { timeout: TIMEOUT }, async (t) => {
  installDom();
  const { items, drops, ids } = await fixture(t);

  fire("pointerdown", { target: items[0], clientY: 10 });
  fire("pointermove", { clientY: 13 });
  fire("pointerup", { clientY: 13 });

  assert.deepEqual(drops, []);
  assert.deepEqual(ids(), ["i0", "i1", "i2"]);
});

test("Escape during a drag restores the previous order and persists nothing", { timeout: TIMEOUT }, async (t) => {
  installDom();
  const { container, items, drops, ids } = await fixture(t);

  fire("pointerdown", { target: items[0], clientY: 10 });
  fire("pointermove", { clientY: 110 });
  fire("keydown", { key: "Escape" });

  assert.deepEqual(drops, []);
  assert.deepEqual(ids(), ["i0", "i1", "i2"]);
  assert.equal(container.querySelectorAll(".pointer-sort-placeholder").length, 0);
  assert.equal(items[0].classList.contains("pointer-sort-dragging"), false);
});

test("pointercancel during a drag restores the previous order and persists nothing", { timeout: TIMEOUT }, async (t) => {
  installDom();
  const { container, items, drops, ids } = await fixture(t);

  fire("pointerdown", { target: items[0], clientY: 10 });
  fire("pointermove", { clientY: 110 });
  fire("pointercancel", { clientY: 110 });

  assert.deepEqual(drops, []);
  assert.deepEqual(ids(), ["i0", "i1", "i2"]);
  assert.equal(container.querySelectorAll(".pointer-sort-placeholder").length, 0);
  assert.equal(items[0].classList.contains("pointer-sort-dragging"), false);
});
