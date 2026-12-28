"""Geometry gate: geom_probe + a real per-line text-overlap / wrap engine."""
import json

from . import config
from .state import EXEMPTED, add_exempt

def geom(page):
    return page.evaluate(config.GEOM_JS)



PRECISE_JS = r"""
(scopeSel) => {
  const root = scopeSel === 'body' ? document.body : document.querySelector(scopeSel);
  if (!root) return [{ type: 'scope-missing', detail: scopeSel }];
  const vw = window.innerWidth, vh = window.innerHeight, issues = [];
  const visible = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    }
    return true;
  };
  const sel = (el) => {
    if (!el) return '?';
    if (el.id) return '#' + el.id;
    const cls = (typeof el.className === 'string' && el.className.trim())
      ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
    return el.tagName.toLowerCase() + cls;
  };
  // Clip a painted text line to every ancestor that actually clips paint, plus the text's own
  // element when it ellipsizes. This is what separates "painted text" from a raw Range box that
  // still spans the untruncated string or a row scrolled out of an overflow container.
  const clipLine = (el, r) => {
    let l = r.left, t = r.top, rr = r.right, b = r.bottom;
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const st = getComputedStyle(n);
      const clipsX = /hidden|clip|auto|scroll/.test(st.overflowX);
      const clipsY = /hidden|clip|auto|scroll/.test(st.overflowY);
      const ellipsis = n === el && st.textOverflow === 'ellipsis';
      if (!clipsX && !clipsY && !ellipsis) continue;
      const cr = n.getBoundingClientRect();
      if (clipsX || ellipsis) { l = Math.max(l, cr.left); rr = Math.min(rr, cr.right); }
      if (clipsY || ellipsis) { t = Math.max(t, cr.top); b = Math.min(b, cr.bottom); }
    }
    return { l, t, r: rr, b };
  };
  const lines = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue || '';
    if (!text.trim()) continue;
    const parent = node.parentElement;
    if (!parent || !visible(parent)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rawRect of range.getClientRects()) {
      if (rawRect.width <= 1 || rawRect.height <= 1) continue;
      if (rawRect.bottom < 0 || rawRect.top > vh || rawRect.right < 0 || rawRect.left > vw) continue;
      const c = clipLine(parent, rawRect);
      if (c.r - c.l <= 1 || c.b - c.t <= 1) continue;
      lines.push({ el: parent, text: text.trim().slice(0, 24), l: c.l, t: c.t, r: c.r, b: c.b });
    }
  }
  // Occlusion (Pool A recheck #2 — rewritten from scratch, the rejected loose
  // version is NOT revived): a covered text line counts as hidden at a sample
  // point ONLY when an element painted above it is proven opaque AT THAT POINT:
  //   effectiveAlpha = backgroundColor alpha x product of computed opacity from
  //   the covering element up through its ancestors.
  // A backgroundImage alone (gradient/photo/unknown alpha) never proves opacity,
  // and a translucent background (alpha < 0.999) or a translucent element/ancestor
  // (opacity product < 0.999) never proves it either. A point is "covered" only
  // when EVERY sample point in the intersection is proven covered; a single
  // uncovered sample keeps the pair flagged. Same-layer pairs and pairs inside
  // an overlay stay flagged: above the lower line there is only the other
  // line's text (transparent background), never a proven-opaque cover.
  const alphaOf = (c) => {
    if (!c || c === 'transparent' || c === 'none') return 0;
    const m = c.match(/rgba\(([^)]+)\)/);
    if (m) return Number(m[1].split(',')[3]);
    if (/^rgb\(/.test(c)) return 1;
    const slash = c.match(/\/\s*([\d.]+)(%?)\s*\)?\s*$/);
    if (slash) return slash[2] === '%' ? Number(slash[1]) / 100 : Number(slash[1]);
    return 0; // unparsable formats (color(), lab(), ...) never prove opacity
  };
  const provenOpaqueCover = (el) => {
    let alpha = alphaOf(getComputedStyle(el).backgroundColor);
    if (alpha < 0.999) return false;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.visibility === 'hidden' || st.display === 'none') return false;
      alpha *= Number(st.opacity);
      if (alpha < 0.999) return false;
    }
    return true;
  };
  const occludedAt = (line, x, y) => {
    const stack = document.elementsFromPoint(x, y);
    const idx = stack.findIndex((el) => el === line.el || line.el.contains(el) || el.contains(line.el));
    if (idx < 0) return stack.length > 0;
    for (let k = 0; k < idx; k++) {
      const el = stack[k];
      if (line.el.contains(el)) continue; // the line's own subtree cannot occlude itself
      // The covering element's own painted box (its background area) must actually
      // contain the sample point: an ancestor pulled into the hit stack by an
      // overflowing descendant paints no background outside its border box.
      const r = el.getBoundingClientRect();
      if (x < r.left - 0.5 || x > r.right + 0.5 || y < r.top - 0.5 || y > r.bottom + 0.5) continue;
      if (provenOpaqueCover(el)) return true;
    }
    return false;
  };
  // Real per-line text-overlap check (never a parent card rectangle).
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ox = Math.min(a.r, b.r) - Math.max(a.l, b.l);
      const oy = Math.min(a.b, b.b) - Math.max(a.t, b.t);
      if (ox > 3 && oy > 3) {
        const ix0 = Math.max(a.l, b.l), ix1 = Math.min(a.r, b.r);
        const iy0 = Math.max(a.t, b.t), iy1 = Math.min(a.b, b.b);
        const samples = [
          [(ix0 + ix1) / 2, (iy0 + iy1) / 2],
          [ix0 + (ix1 - ix0) * 0.25, iy0 + (iy1 - iy0) * 0.25],
          [ix0 + (ix1 - ix0) * 0.75, iy0 + (iy1 - iy0) * 0.25],
          [ix0 + (ix1 - ix0) * 0.25, iy0 + (iy1 - iy0) * 0.75],
          [ix0 + (ix1 - ix0) * 0.75, iy0 + (iy1 - iy0) * 0.75],
        ];
        if (samples.every(([x, y]) => occludedAt(a, x, y))
          || samples.every(([x, y]) => occludedAt(b, x, y))) continue;
        issues.push({ type: 'text-overlap', a: `${a.text} [${sel(a.el)}]`, b: `${b.text} [${sel(b.el)}]`,
          rects: [[Math.round(a.l), Math.round(a.t)], [Math.round(b.l), Math.round(b.t)]], detail: scopeSel });
        if (issues.length >= 25) return issues;
      }
    }
  }
  // Short-label unexpected wrap: count real text line boxes, not the whole button rectangle.
  for (const el of root.querySelectorAll('button, [role="tab"], .badge, .pill')) {
    if (!visible(el)) continue;
    const text = (el.innerText || '').trim();
    if (!text || text.length > 16 || text.includes('\n')) continue;
    const tops = [];
    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let tn;
    while ((tn = tw.nextNode())) {
      if (!tn.nodeValue || !tn.nodeValue.trim()) continue;
      const p = tn.parentElement;
      if (!p || !visible(p) || p.closest('.qw, #astand-tooltip-portal, [role="tooltip"]')) continue;
      const rg = document.createRange();
      rg.selectNodeContents(tn);
      for (const rawRect of rg.getClientRects()) {
        if (rawRect.width <= 1 || rawRect.height <= 1) continue;
        const c = clipLine(p, rawRect);
        if (c.r - c.l > 1 && c.b - c.t > 1) tops.push(c.t);
      }
    }
    // A count badge sits on the same visual line but has a slightly different box top; cluster
    // within 6px so only a real second line counts as an unexpected wrap.
    tops.sort((a, b) => a - b);
    let rows = 0, lastTop = -Infinity;
    for (const top of tops) { if (top - lastTop > 6) { rows += 1; lastTop = top; } }
    if (rows > 1) issues.push({ type: 'unexpected-wrap', text, detail: sel(el) });
  }
  return issues;
}
"""


def precise_geom(page, scope="body"):
    return page.evaluate(PRECISE_JS, scope)


QW_CIRCLE_JS = r"""
(scopeSel) => {
  const root = scopeSel === 'body' ? document.body : document.querySelector(scopeSel);
  if (!root) return null;
  const transparent = (c) => !c || c === 'transparent' || c === 'none'
    || /^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/.test(c);
  return [...root.querySelectorAll('.qw-circle')].map((el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const track = el.querySelector('.qw-track');
    const stroke = track ? getComputedStyle(track).stroke : '';
    const borderW = parseFloat(cs.borderTopWidth) || 0;
    return {
      plain: el.classList.contains('plain'),
      mode: el.closest('.qw')?.dataset.qwMode || '',
      w: Math.round(r.width), h: Math.round(r.height),
      borderW, borderColor: cs.borderTopColor, bg: cs.backgroundColor,
      hasBorder: borderW > 0 && !transparent(cs.borderTopColor),
      hasBg: !transparent(cs.backgroundColor),
      trackStroke: transparent(stroke) ? '' : stroke,
    };
  });
}
"""

# #33 — real measurement of the single-line 38px topbar and its three window controls.
# The window buttons are 44x37 icon-only boxes stretched to the topbar height, so
# geom_probe's box-height heuristic ("height > 2.1 line-heights") flags them as
# `unexpected-wrap`. This collector proves with real per-line text boxes that each glyph
# is a SINGLE line fully inside its button — that is the evidence for the exemption.
TOPBAR_JS = r"""
() => {
  const bar = document.querySelector('header.topbar');
  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  };
  const buttons = [...document.querySelectorAll('.topbar-window .win-btn')].map((el) => {
    const r = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((x) => x.width > 0.5 && x.height > 0.5);
    const tops = rects.map((x) => x.top).sort((a, b) => a - b);
    const lines = [];
    for (const top of tops) {
      if (!lines.length || top - lines[lines.length - 1] > 3) lines.push(top);
    }
    const cs = getComputedStyle(el);
    return {
      action: el.dataset.action || '',
      text: (el.innerText || '').trim(),
      rect: rectOf(el),
      rects: rects.length,
      lines: lines.length,
      disabled: !!el.disabled,
      opacity: cs.opacity,
      fits: rects.every((x) => x.left >= r.left - 0.5 && x.right <= r.right + 0.5
        && x.top >= r.top - 0.5 && x.bottom <= r.bottom + 0.5),
    };
  });
  const crumbs = [...document.querySelectorAll(
    '.topbar-crumb, .crumb-sep, .breadcrumb, [data-crumb], .crumbs, .page-crumb')];
  return {
    headerCount: document.querySelectorAll('header').length,
    contentHeaderCount: document.querySelectorAll('.content header, .content-inner header').length,
    topbarHeight: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
    topbarRect: rectOf(bar),
    topbarInMain: !!(bar && bar.parentElement && bar.parentElement.classList.contains('main')),
    crumbCount: crumbs.length,
    crumbText: crumbs.map((c) => (c.innerText || '').trim()).filter(Boolean),
    dragRegion: !!document.querySelector('.topbar-drag[data-tauri-drag-region]'),
    buttons,
  };
}
"""


def topbar_evidence(page):
    """Collect the #33 topbar facts (never raises: a broken collector is a FAIL, not a crash)."""
    try:
        return page.evaluate(TOPBAR_JS)
    except Exception as exc:  # noqa: BLE001
        return {"error": str(exc)[:300]}


def exempt_window_glyphs(raw, evidence):
    """Split geom_probe's `unexpected-wrap` hits into real issues and proven false positives.

    geom_probe flags any button whose BOX is taller than 2.1 line-heights, which is exactly
    what a 44x37 icon-only window control stretched over a 38px topbar looks like. The glyph
    itself is a single character on a single line, so the flag is a false positive. It is only
    exempted when a real per-line measurement proves exactly one text line that fits inside
    the button; every other `unexpected-wrap` stays a real issue.
    """
    buttons = {}
    for btn in (evidence or {}).get("buttons") or []:
        rect = btn.get("rect")
        if rect:
            buttons[tuple(rect)] = btn
    kept, exempted = [], []
    for issue in raw or []:
        if issue.get("type") != "unexpected-wrap":
            kept.append(issue)
            continue
        text = str(issue.get("text") or "").strip()
        rect = issue.get("rect")
        btn = buttons.get(tuple(rect)) if rect else None
        if (btn and len(text) == 1 and text in config.WINDOW_GLYPHS
                and btn.get("lines") == 1 and btn.get("fits") and btn.get("rects", 0) >= 1):
            exempted.append({**issue, "reason": "38px 顶栏单字符窗口按钮：逐行实测仅 1 行字形（geom_probe 盒高启发式误报）",
                             "rangeEvidence": {"rect": btn.get("rect"), "textRects": btn.get("rects"),
                                               "lines": btn.get("lines"), "fitsInsideButton": btn.get("fits")}})
            continue
        kept.append(issue)
    return kept, exempted


def circle_problems(rows):
    """Pixel-level container check: every .qw-circle must have a real size and a visible container.

    plain (none / value_only) must own a border or a background — counting `.qw` nodes never
    caught the regression where the circle collapsed into a bare initial on the card; a ring
    circle is contained by its SVG track stroke (or a border/background).
    """
    bad = []
    for row in rows or []:
        if row["w"] <= 0 or row["h"] <= 0:
            bad.append({**row, "why": "zero-size"})
        elif row["plain"] and not (row["hasBorder"] or row["hasBg"]):
            bad.append({**row, "why": "plain circle has no visible border/background"})
        elif not row["plain"] and not (row["hasBorder"] or row["hasBg"] or row["trackStroke"]):
            bad.append({**row, "why": "ring circle has no visible container"})
    return bad


def geometry_issues(page, scope="body"):
    """Hard overflow/clipping from geom_probe + real per-line text overlap/wrap.

    `unexpected-wrap` is gated as a real issue too. The only exemption is the single-character
    window control of the 38px topbar, and only when a real per-line measurement proves the
    glyph sits on exactly one line inside its button (see `exempt_window_glyphs`).
    """
    raw = geom(page) or []
    evidence = topbar_evidence(page)
    kept, exempted = exempt_window_glyphs(raw, evidence)
    for item in exempted:
        key = json.dumps([item.get("type"), item.get("text"), item.get("rect")], ensure_ascii=False)
        if not any(isinstance(x, dict) and x.get("key") == key for x in EXEMPTED):
            EXEMPTED.append({"key": key, **item})
    hard = [x for x in kept if x.get("type") in config.HARD_GEOM]
    wrapped = [x for x in kept if x.get("type") == "unexpected-wrap"]
    precise = precise_geom(page, scope) or []
    return hard + wrapped + precise, kept, precise
