/**
 * A.stand v2 — "实时任务" scroll persistence.
 *
 * The rail restores its position from a group-head anchor instead of raw pixels, so
 * a bubble re-order / newly inserted running card above the viewport cannot make the
 * list jump. The chat stream keeps its "stick to bottom while running" logic.
 */

export function createScrollKeeper(view) {
  function findGroupHead(rail, key) {
    for (const el of rail.querySelectorAll("[data-act-group]")) {
      if (el.dataset.actGroup === key) return el;
    }
    return null;
  }

  /**
   * Sticky headers are visually clamped to `top: 0`, so their rects lie about the
   * real flow position. Measuring with `position: static` gives the true delta.
   */
  function withStaticHeads(rail, fn) {
    rail.classList.add("act-measuring");
    try {
      return fn();
    } finally {
      rail.classList.remove("act-measuring");
    }
  }

  function headDelta(rail, el) {
    return el.getBoundingClientRect().top - rail.getBoundingClientRect().top;
  }

  /** Snapshot the group head the user is reading with its real relative viewport delta. */
  function captureRailAnchor(rail) {
    const heads = [...rail.querySelectorAll("[data-act-group]")];
    if (!heads.length) return null;
    return withStaticHeads(rail, () => {
      for (const el of heads) {
        const delta = headDelta(rail, el);
        if (delta >= -1) return { key: el.dataset.actGroup || "", delta };
      }
      const last = heads[heads.length - 1];
      return { key: last.dataset.actGroup || "", delta: headDelta(rail, last) };
    });
  }

  /** Restore the exact pre-render delta — never a hardcoded offset that causes a jump. */
  function scrollRailToHead(rail, el, desiredDelta) {
    withStaticHeads(rail, () => {
      const current = headDelta(rail, el);
      if (Math.abs(current - desiredDelta) < 0.5) return;
      rail.scrollTop = Math.max(0, rail.scrollTop + (current - desiredDelta));
    });
  }

  function restoreRailScroll(rail) {
    const anchor = view.railAnchor;
    view.railAnchor = null;
    if (anchor?.key) {
      const el = findGroupHead(rail, anchor.key);
      if (el) {
        scrollRailToHead(rail, el, anchor.delta);
        return;
      }
    }
    rail.scrollTop = view.railScrollTop;
  }

  function syncJumpButton(stream) {
    const btn = document.querySelector('[data-act-jump="1"]');
    if (!btn || !stream) return;
    const dist = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
    const scrollable = stream.scrollHeight > stream.clientHeight + 72;
    btn.classList.toggle("visible", scrollable && dist > 64);
  }

  function captureScroll() {
    const rail = document.querySelector('[data-act-rail="1"]');
    if (rail) {
      view.railScrollTop = rail.scrollTop;
      view.railAnchor = captureRailAnchor(rail);
    }
    const stream = document.querySelector('[data-act-stream="1"]');
    if (stream) {
      view.streamScrollTop = stream.scrollTop;
      const dist = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
      view.autoFollow = dist <= 56;
    }
  }

  function restoreScroll() {
    const rail = document.querySelector('[data-act-rail="1"]');
    if (rail) restoreRailScroll(rail);

    const stream = document.querySelector('[data-act-stream="1"]');
    if (!stream) return;

    if (view.forceScrollBottom || view.autoFollow) {
      stream.scrollTop = stream.scrollHeight;
      view.streamScrollTop = stream.scrollTop;
      view.forceScrollBottom = false;
    } else {
      stream.scrollTop = view.streamScrollTop;
    }
    syncJumpButton(stream);

    if (!stream.dataset.scrollBound) {
      stream.dataset.scrollBound = "1";
      stream.addEventListener(
        "scroll",
        () => {
          view.streamScrollTop = stream.scrollTop;
          const dist = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
          view.autoFollow = dist <= 56;
          syncJumpButton(stream);
        },
        { passive: true }
      );
    }
  }

  return { captureScroll, restoreScroll, syncJumpButton, captureRailAnchor };
}
