/**
 * #23 — zone-scoped DOM patching.
 *
 * The console used to rebuild the whole `#root` tree on every micro-change, which threw
 * away input focus, modal drafts, hover state and scroll offsets even when the visible
 * output was identical. Instead the shell is split into independent zones and each zone
 * is only touched when its own HTML signature changed:
 *
 *   sidebar  navigation + footer (quota strip, master switch)
 *   topbar   the one 38px single row: drag region + update badge / mask / language / theme
 *            + window controls (the breadcrumb row is gone since #33)
 *   page     the active page body (the scroll container element itself is preserved)
 *   modal    the overlay stack
 *   toast    transient status line
 *
 * Event delegation stays on `document`, so a patched zone keeps working without rebinding.
 *
 * #44 — defence in depth for IME composition: even if a render is forced
 * while the user is composing, the zone (or shell) holding the composing
 * element is left untouched and its signature is NOT consumed, so the next
 * render after compositionend patches it exactly once. Other zones still
 * update — composition never freezes the rest of the console.
 */
import { composingContains } from "./dom-state.js";

const ZONES = ["sidebar", "topbar", "page", "modal", "toast"];

/**
 * Update a keyed page from vetted markup without tearing down its grids or cards.
 * Keys are unique within the page. Named containers contain only keyed children;
 * leaves can still delegate their rendering to the existing HTML renderers.
 */
export function patchKeyedPage(host, html, rootKey) {
  const attr = "data-pv-node";
  const marker = `[${attr}]`;
  const template = host.ownerDocument.createElement("template");
  template.innerHTML = html;
  const nextRoot = template.content.firstElementChild;
  const currentRoot = host.firstElementChild;
  if (nextRoot?.getAttribute(attr) !== rootKey || currentRoot?.getAttribute(attr) !== rootKey) {
    host.innerHTML = html;
    return;
  }
  const existing = new Map([...currentRoot.querySelectorAll(marker)].map((node) => [node.getAttribute(attr), node]));
  function sync(current, next) {
    for (const attr of [...current.attributes]) {
      if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
    }
    for (const attr of next.attributes) {
      if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
    }
    const children = [...next.children];
    if (!children.length || children.some((node) => !node.hasAttribute(attr))) {
      if (current.innerHTML !== next.innerHTML) current.innerHTML = next.innerHTML;
      return;
    }
    let cursor = current.firstElementChild;
    const keep = new Set();
    for (const nextChild of children) {
      const key = nextChild.getAttribute(attr);
      const old = existing.get(key);
      const node = old?.localName === nextChild.localName ? old : nextChild.cloneNode();
      if (node !== cursor) current.insertBefore(node, cursor);
      sync(node, nextChild);
      keep.add(node);
      cursor = node.nextElementSibling;
    }
    for (const child of [...current.children]) if (!keep.has(child)) child.remove();
  }
  sync(currentRoot, nextRoot);
}

export function createPartitionRenderer() {
  const signatures = new Map();

  function reset() {
    signatures.clear();
  }

  function ensureShell(root, shellHtml, shellSignature) {
    if (root.dataset.shellSignature === shellSignature) return false;
    if (composingContains(root)) return false;
    root.innerHTML = shellHtml;
    root.dataset.shellSignature = shellSignature;
    reset();
    return true;
  }

  /**
   * @param {HTMLElement} root   `#root`
   * @param {object} next        `{ shell, shellSignature, zones: { sidebar, topbar, page, modal, toast } }`
   * @param {Function} [apply]   `(zone, host, html)` writer; defaults to `host.innerHTML = html`
   * @returns {string[]} the zones that were actually patched (empty = nothing changed)
   */
  function patch(root, next, apply) {
    ensureShell(root, next.shell, next.shellSignature);
    const write = apply || ((zone, host, html) => { host.innerHTML = html; });
    const patched = [];
    for (const zone of ZONES) {
      const html = next.zones[zone] ?? "";
      if (signatures.get(zone) === html) continue;
      const host = root.querySelector(`[data-zone="${zone}"]`);
      if (!host) continue;
      // #44 — never destroy a composing input; leave the signature stale so
      // the first post-composition render retries this zone.
      if (composingContains(host)) continue;
      signatures.set(zone, html);
      write(zone, host, html);
      patched.push(zone);
    }
    return patched;
  }

  return { patch, reset };
}
