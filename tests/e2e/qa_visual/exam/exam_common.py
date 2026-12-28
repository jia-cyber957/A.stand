"""Shared helpers for the pool-A #29～#36 third-layer exam (§0～§6).

Everything here drives the real console in a real browser: no `page.route()`
interception is used against the A.stand backend, so every assertion below is
evidence about the real product.
"""
import json

from ..state import check, note


def set_theme(page, mode):
    """Switch the theme through the real settings control and wait for the DOM token."""
    page.evaluate("""(mode) => {
      const btn = document.querySelector(`[data-action="set-theme"][data-theme="${mode}"]`);
      if (btn) btn.click();
    }""", mode)
    page.wait_for_timeout(400)
    return page.evaluate("() => document.documentElement.dataset.theme || ''")


def drag_order(page, container_sel, item_sel, id_attr, handle_sel=None, axis="y",
               distance=140, steps=14, escape=False):
    """One real pointer drag (mouse.down → move → up) and the resulting DOM order.

    `escape=True` presses Escape mid-drag, which must cancel the sort and leave
    the order untouched.
    """
    handle = page.locator(handle_sel or item_sel).first
    box = handle.bounding_box()
    if not box:
        return {"ok": False, "why": "handle has no box", "order": []}
    cx = box["x"] + box["width"] / 2
    cy = box["y"] + box["height"] / 2
    dx = distance if axis == "x" else 0
    dy = distance if axis == "y" else 0
    page.mouse.move(cx, cy)
    page.mouse.down()
    for i in range(1, steps + 1):
        page.mouse.move(cx + dx * i / steps, cy + dy * i / steps)
        page.wait_for_timeout(14)
    if escape:
        page.keyboard.press("Escape")
        page.wait_for_timeout(120)
    page.mouse.up()
    page.wait_for_timeout(500)
    order = dom_order(page, container_sel, item_sel, id_attr)
    return {"ok": True, "order": order}


def dom_order(page, container_sel, item_sel, id_attr):
    """The DOM order of the items inside the container, read from the real attribute.

    The items are looked up INSIDE the container (the container only scopes them); when
    the container is missing the items are looked up globally so the caller still sees a
    real order instead of an empty list.
    """
    return page.evaluate(
        """([container, item, attr]) => {
          const box = document.querySelector(container);
          const nodes = box
            ? [...box.querySelectorAll(item)]
            : [...document.querySelectorAll(item)];
          return nodes.map((el) => el.getAttribute(attr) || '').filter(Boolean);
        }""",
        [container_sel, item_sel, id_attr])


def scroll_into_view(page, selector):
    page.evaluate("(sel) => document.querySelector(sel)?.scrollIntoView({block: 'center'})", selector)
    page.wait_for_timeout(250)


def close_modal(page, timeout=5000):
    """Close whatever overlay/modal is open so the next stage is never blocked by it.

    A leftover overlay intercepts pointer events and would silently turn the following
    stages into failures, so every stage closes the modal it opened.
    """
    for _ in range(3):
        try:
            if not page.locator(".overlay").count():
                return True
        except Exception:
            return False
        try:
            page.evaluate("""() => {
              const btns = [...document.querySelectorAll('[data-action="close-modal"]')];
              const btn = btns[btns.length - 1];
              if (btn) { btn.click(); return; }
              const ov = document.querySelector('.overlay');
              if (ov) ov.click();
            }""")
        except Exception:
            pass
        page.wait_for_timeout(300)
    try:
        page.wait_for_selector(".overlay", state="detached", timeout=timeout)
        return True
    except Exception:
        return not page.locator(".overlay").count()


def in_viewport(page, selector):
    """True when the element's box intersects the visible viewport."""
    return page.evaluate("""(sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      const r = el.getBoundingClientRect();
      return {
        found: true,
        top: Math.round(r.top), bottom: Math.round(r.bottom),
        left: Math.round(r.left), right: Math.round(r.right),
        vh: window.innerHeight, vw: window.innerWidth,
        visible: r.bottom > 0 && r.top < window.innerHeight
          && r.right > 0 && r.left < window.innerWidth,
      };
    }""", selector)


# ------------------------------------------------------------------ legacy scans

# §3 + §6 "旧元素清零" probes. One DOM snapshot per page, evaluated in the browser.
LEGACY_SCAN_JS = r"""
() => {
  const visible = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    }
    return true;
  };
  const text = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const all = [...document.querySelectorAll('body *')];
  const exact = (needle) => all.filter((el) => {
    if (el.children.length) return false;
    const t = text(el);
    return t === needle && visible(el);
  }).length;
  const containsList = (re) => all.filter((el) => {
    if (el.children.length) return false;
    const t = text(el);
    return re.test(t) && visible(el);
  }).map((el) => text(el));
  // Count-like legacy probes must stay integers so that `=== 0` really means "zero hits";
  // the matching texts are kept next to them as samples for the failure report.
  const contains = (re) => containsList(re).length;
  const crumbSelectors = ['.topbar-crumb', '.crumb-sep', '.breadcrumb', '[data-crumb]',
    '.crumbs', '.page-crumb', '.content .breadcrumb', '.section-crumb'];
  const crumbNodes = crumbSelectors.flatMap((sel) => [...document.querySelectorAll(sel)]);
  const draggables = [...document.querySelectorAll('[draggable="true"]')];
  const lanIp = /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;
  const bodyText = document.body.innerText || '';
  return {
    headerCount: document.querySelectorAll('header').length,
    contentHeaderCount: document.querySelectorAll('.content header, .content-inner header').length,
    crumbCount: crumbNodes.length,
    crumbText: crumbNodes.map((el) => text(el)).filter(Boolean),
    draggableCount: draggables.length,
    draggableSample: draggables.slice(0, 5).map((el) => el.tagName + '.' + (el.className || '')),
    legacyCircleCount: exact('默'),
    legacyHashLabelCount: exact('#1') + exact('#2'),
    legacyMainAccountCount: contains(/主账号\s*#\d+/),
    legacyFingerprintCount: contains(/#[0-9a-f]{6,}/i),
    defaultAccountHeadCount: exact('默认账号'),
    bareNumberHeadCount: [...document.querySelectorAll('.picker-group-label, .picker-account-head')]
      .filter((el) => /^\d+$/.test(text(el))).length,
    usingPillCount: contains(/^使用中$/),
    usingPillSample: containsList(/^使用中$/),
    zeroModelsCount: contains(/^0\s*个模型$/),
    zeroModelsSample: containsList(/^0\s*个模型$/),
    gatewayIpCount: (bodyText.match(/127\.0\.0\.1:3426/g) || []).length,
    lanIpCount: (bodyText.match(lanIp) || []).length,
    lanIpSample: (bodyText.match(lanIp) || []).slice(0, 3),
    refreshDetectCount: contains(/^刷新检测$/),
    refreshDetectSample: containsList(/^刷新检测$/),
    testConnectionCount: contains(/^测试连通$/),
    usagePricingTextCount: contains(/用量与定价/),
    obsSubtitleCount: contains(/观测\s*用量与链路/),
  };
}
"""


def legacy_scan(page):
    return page.evaluate(LEGACY_SCAN_JS)


# ------------------------------------------------------------------ provider zones

# The provider page renders the signed-in zone as TWO card grids split by the centred
# quota divider: the grid above the divider holds the CLIs that have a live quota,
# the grid below holds the signed-in CLIs without one. The side is derived from the
# divider's real document position - never guessed from the card count.
SIGNED_ZONE_JS = r"""
() => {
  const cardInfo = (c) => ({
    name: c.querySelector('.pv-card-name')?.textContent.trim() || '',
    engine: c.querySelector('[data-pv-engine]')?.dataset.pvEngine || '',
    accounts: c.querySelectorAll('[data-pv-drag]').length,
    positions: [...c.querySelectorAll('.pv-acc-pos')].map((p) => p.textContent.trim()),
    // Every account badge: the slot label is the full `备n` caption when present and the
    // single-character circle glyph (主 / 备) otherwise.
    badges: [...c.querySelectorAll('.pv-account')].map((b) => ({
      pos: b.querySelector('.pv-acc-pos')?.textContent.trim() || '',
      circle: b.querySelector('.qw-circle')?.textContent.trim() || '',
      title: b.getAttribute('title') || '',
    })),
    dot: c.querySelector('.pv-dot')?.className || '',
    text: (c.innerText || '').replace(/\s+/g, ' ').trim(),
  });
  const compactInfo = (c) => ({
    name: c.querySelector('.pv-compact-name')?.textContent.trim() || '',
    engine: c.querySelector('[data-engine]')?.dataset.engine || '',
    loginPills: c.querySelectorAll('.pv-login-pill').length,
    accountBadges: c.querySelectorAll('.pv-account').length,
    countNodes: c.querySelectorAll('.pv-card-count').length,
    text: (c.innerText || '').replace(/\s+/g, ' ').trim(),
  });
  const zones = {};
  for (const z of document.querySelectorAll('.pv-zone')) {
    const title = z.querySelector('.section-title')?.textContent.trim() || '';
    const divider = z.querySelector('.pv-quota-divider');
    const grids = [...z.querySelectorAll('.pv-card-grid')].map((g) => ({
      cls: g.className,
      cols: getComputedStyle(g).gridTemplateColumns.split(/\s+/).filter(Boolean).length,
      side: divider
        ? ((divider.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING) ? 'below' : 'above')
        : 'only',
      cards: [...g.querySelectorAll('.pv-card')].map(cardInfo),
      compact: [...g.querySelectorAll('.pv-compact-card')].map(compactInfo),
    }));
    zones[title] = {
      title, divider: z.querySelectorAll('.pv-quota-divider').length,
      dot: z.querySelectorAll('.pv-quota-dot').length, grids,
    };
  }
  const accountRows = [...document.querySelectorAll('[data-pv-account-row]')].map((r) => ({
    engine: r.dataset.pvEngine || '',
    badges: r.querySelectorAll('[data-pv-drag]').length,
  }));
  return { zones, accountRows };
}
"""


def signed_zones(page):
    """Snapshot the provider zones with the divider-aware side of every card grid."""
    return page.evaluate(SIGNED_ZONE_JS)


def signed_sides(signed_zone):
    """Split the signed-in zone into the grids above / below the centred quota divider."""
    grids = (signed_zone or {}).get("grids") or []
    return {
        "above": [g for g in grids if g.get("side") == "above"],
        "below": [g for g in grids if g.get("side") == "below"],
        "only": [g for g in grids if g.get("side") == "only"],
        "all": grids,
    }


def assert_zero_legacy(page, cid_prefix, title_prefix, scan=None, keys=None):
    """Assert the §3 / §6 zero-count legacy artefacts on the current page."""
    data = scan if scan is not None else legacy_scan(page)
    keys = keys or ["crumbCount", "legacyCircleCount", "legacyHashLabelCount", "draggableCount",
                    "gatewayIpCount", "lanIpCount", "zeroModelsCount"]
    offenders = {k: data.get(k) for k in keys if data.get(k)}
    check(cid_prefix, f"{title_prefix}：旧元素 count === 0", not offenders,
          json.dumps({"offenders": offenders,
                      "headerCount": data.get("headerCount"),
                      "contentHeaderCount": data.get("contentHeaderCount")},
                     ensure_ascii=False)[:900])
    return data
