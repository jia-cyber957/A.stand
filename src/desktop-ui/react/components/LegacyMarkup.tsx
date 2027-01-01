import { useLayoutEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { captureFocus, captureInnerScrolls, composingContains, isComposing, restoreFocus, restoreInnerScrolls } from "../../core/dom-state.js";
import { preservePluginFields } from "../../pages/plugins/plugins-view.js";
import { getActivityView } from "../../core/view-bridges.js";
import { ui } from "../../core/ui-state.js";

interface Props {
  html: string;
  className?: string;
  style?: CSSProperties;
  isPage?: boolean;
  pluginFields?: boolean;
  flush?: boolean;
}

/**
 * Mounts a headless-rendered HTML fragment without wrapping it in layout boxes.
 * `innerHTML` only runs when the HTML string itself changes, and focus / scroll
 * positions are restored just like the legacy partition renderer did.
 */
export function LegacyMarkup({ html, className = "display-contents", style, isPage = false, pluginFields = false, flush = false }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const lastHtmlRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || lastHtmlRef.current === html) return;
    if (isComposing() && composingContains(host)) return;

    const focus = captureFocus();
    const innerScrolls = captureInnerScrolls(host);
    const prevScroll = host.scrollTop;
    const reset = isPage && Boolean(ui.resetScroll);
    if (isPage) {
      ui.resetScroll = false;
      if (isPage && ui.page === "activity" && lastHtmlRef.current !== null) getActivityView().captureScroll?.();
    }

    if (pluginFields) preservePluginFields(host, () => { host.innerHTML = html; });
    else host.innerHTML = html;
    lastHtmlRef.current = html;

    restoreInnerScrolls(host, innerScrolls);
    restoreFocus(host, focus);
    if (isPage) {
      host.scrollTop = reset ? 0 : prevScroll;
      if (ui.page === "activity") getActivityView().restoreScroll?.();
    }
  }, [html, isPage, pluginFields]);

  if (isPage) {
    return <div ref={hostRef} className={`content ${flush ? "content-flush" : ""}`} data-scroll-root="1" />;
  }
  return <div ref={hostRef} className={className} style={style} />;
}
