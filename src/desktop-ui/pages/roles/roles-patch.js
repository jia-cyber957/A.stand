// Only reconcile the four stable, owned surfaces of the roles page. The
// partition renderer still owns navigation, authentication, and IME deferral.
// Remember HTML on the live root, not globally: a new shell cannot inherit it.
const snapshots = new WeakMap();
const regions = {
  strategy: ".strategy-card", routing: ".routing-strip",
  oracle: ".role-card.oracle", hephaestus: ".role-card.hephaestus",
};

function reconcile(node, fresh) {
  if (node.isEqualNode(fresh)) return;
  if (node.nodeName !== fresh.nodeName || node.namespaceURI !== fresh.namespaceURI ||
      node.dataset?.action !== fresh.dataset?.action ||
      node.dataset?.queueRow !== fresh.dataset?.queueRow ||
      node.dataset?.focusKey !== fresh.dataset?.focusKey) {
    node.replaceWith(fresh);
    return;
  }
  if (node.nodeType !== 1) {
    node.nodeValue = fresh.nodeValue;
    return;
  }
  // Leave live focus, selection, native disclosure and scroll alone. The
  // picker remeasures its own runtime inline styles after the write.
  for (const {name} of [...node.attributes]) {
    if (node.localName === "details" && name === "open") continue;
    if (!fresh.hasAttribute(name)) node.removeAttribute(name);
  }
  for (const {name, value} of fresh.attributes) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  if (node.localName === "input" && node.value !== fresh.value) node.value = fresh.value;
  if (node.localName === "textarea" && node.value !== fresh.value) node.value = fresh.value;
  const previous = [...node.childNodes];
  const next = [...fresh.childNodes];
  for (let i = 0; i < Math.max(previous.length, next.length); i++) {
    if (!previous[i]) node.append(next[i]);
    else if (!next[i]) previous[i].remove();
    else reconcile(previous[i], next[i]);
  }
}

export function patchRolePage(host, html, parts) {
  const root = host.firstElementChild;
  const prev = snapshots.get(root);
  if (!prev) {
    host.innerHTML = html;
  } else {
    for (const [key, selector] of Object.entries(regions)) {
      if (prev[key] === parts[key]) continue;
      const current = root.querySelector(selector);
      const template = host.ownerDocument.createElement("template");
      template.innerHTML = parts[key];
      const fresh = template.content.firstElementChild;
      if (!current || !fresh?.matches(selector)) {
        host.innerHTML = html;
        break;
      }
      reconcile(current, fresh);
    }
  }
  if (host.firstElementChild) snapshots.set(host.firstElementChild, parts);
}
