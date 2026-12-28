/**
 * A.stand v2 — "实时任务" safe Markdown renderer for subagent prose.
 *
 * Escapes all HTML first via `esc()` before applying structural formatting, so no
 * upstream text can inject markup. Pure string in / string out.
 */

import { normText } from "./text-utils.js";

export function renderMarkdown(esc, rawText) {
  const source = normText(rawText).trim();
  if (!source) return "";

  // Split out fenced code blocks first so their contents stay verbatim.
  const segments = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let match;
  while ((match = fenceRe.exec(source)) !== null) {
    if (match.index > last) segments.push({ type: "text", content: source.slice(last, match.index) });
    segments.push({ type: "code", lang: match[1] || "", content: match[2].replace(/\n$/, "") });
    last = match.index + match[0].length;
  }
  if (last < source.length) segments.push({ type: "text", content: source.slice(last) });

  const inlineFormat = (line) => {
    // Protect inline code spans before bold/italic.
    const codes = [];
    let safe = esc(line).replace(/`([^`]+)`/g, (_, code) => {
      const idx = codes.length;
      codes.push(`<code>${code}</code>`);
      return `\u0000C${idx}\u0000`;
    });
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    return safe.replace(/\u0000C(\d+)\u0000/g, (_, idx) => codes[Number(idx)] || "");
  };

  const html = [];
  for (const seg of segments) {
    if (seg.type === "code") {
      html.push(`<pre class="act-code-block"><code>${esc(seg.content)}</code></pre>`);
      continue;
    }
    const lines = seg.content.split("\n");
    let inList = false;
    let para = [];

    const flushPara = () => {
      if (!para.length) return;
      html.push(`<p>${para.map(inlineFormat).join("<br />")}</p>`);
      para = [];
    };
    const closeList = () => {
      if (!inList) return;
      html.push("</ul>");
      inList = false;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        closeList();
        continue;
      }
      const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (heading) {
        flushPara();
        closeList();
        const level = Math.min(4, heading[1].length);
        html.push(`<div class="act-h act-h${level}">${inlineFormat(heading[2])}</div>`);
        continue;
      }
      const bullet = /^(?:[-*•]|\d+\.)\s+(.+)$/.exec(trimmed);
      if (bullet) {
        flushPara();
        if (!inList) {
          html.push('<ul class="act-ul">');
          inList = true;
        }
        html.push(`<li>${inlineFormat(bullet[1])}</li>`);
        continue;
      }
      closeList();
      para.push(line);
    }
    flushPara();
    closeList();
  }
  return html.join("");
}
