/**
 * A.stand v2 — "实时任务" stream block classifier.
 *
 * Turns the raw activity list of a job into the small set of renderable blocks the
 * chat-stream pane understands (grouped steps, thoughts, prose, steer, inspector,
 * fallback, notice, error). Pure function: no DOM, no host bridge.
 */

import { normText, formatErrorSnippet } from "./text-utils.js";

export function classifyStep(a) {
  const kind = String(a?.kind || a?.type || "").toLowerCase();
  if (["cmd", "cmd_start", "cmd_done", "command", "shell"].includes(kind)) return "cmd";
  if (["edit", "write", "file", "patch"].includes(kind)) return "edit";
  if (["read", "search", "grep", "list", "glob", "tool"].includes(kind)) return "read";
  if (["thought", "reasoning"].includes(kind)) return "thought";
  if (["output", "message", "assistant"].includes(kind)) return "prose";
  if (kind === "steer") return "steer";
  if (kind === "triage" || kind === "triage_alert") return "inspector";
  if (kind === "fallback") return "fallback";
  if (kind === "interrupt") return "notice";
  if (kind === "error") return "error";
  if (["start", "touch", "log"].includes(kind)) return "ignore";
  return "read";
}

/**
 * Who sent a mid-run steer.
 *
 * Only a steer typed into this console (`steerSource === "ui"`, or a legacy activity with
 * no MCP attribution at all) is "you". A steer injected over MCP by an upstream AI must
 * never be attributed to the user: it is labelled with the upstream client name
 * (`Antigravity · 运行中纠偏`) and falls back to a generic "上游 AI".
 */
export function steerAttribution(raw) {
  const source = String(raw?.steerSource || "").trim().toLowerCase();
  const client = String(raw?.steerClientName || "").trim();
  const fromMcp = source === "mcp" || (source !== "ui" && Boolean(client));
  if (!fromMcp) return { fromMcp: false, name: "你", nameEn: "You" };
  return { fromMcp: true, name: client || "上游 AI", nameEn: client || "Upstream AI" };
}

export function buildStreamBlocks(activities) {
  const blocks = [];
  let currentGroup = null;
  let seq = 0;

  const flushGroup = () => {
    if (currentGroup && currentGroup.items.length) {
      blocks.push(currentGroup);
    }
    currentGroup = null;
  };

  for (const raw of activities || []) {
    const cls = classifyStep(raw);
    if (cls === "ignore") continue;

    if (cls === "cmd" || cls === "edit" || cls === "read") {
      if (!currentGroup) {
        currentGroup = {
          type: "steps",
          key: `grp_${seq++}`,
          items: [],
          counts: { cmd: 0, edit: 0, read: 0 },
          running: false,
        };
      }
      currentGroup.items.push({ cls, raw, key: `step_${raw.id || seq++}` });
      currentGroup.counts[cls] += 1;
      if (raw.status === "running") currentGroup.running = true;
      continue;
    }

    flushGroup();
    if (cls === "thought") {
      const text = normText(raw.detail || raw.summary || raw.title || "").trim();
      if (text) {
        const prev = blocks[blocks.length - 1];
        // Collapse duplicate streaming -> finalized thought pairs emitted by ACP engines.
        if (prev && prev.type === "thought") {
          const a = prev.text.replace(/^思考(?:\s*\([^)]*\))?\s*[:：]\s*/, "").trim();
          const b = text.replace(/^思考(?:\s*\([^)]*\))?\s*[:：]\s*/, "").trim();
          if (a === b || b.startsWith(a) || a.startsWith(b)) {
            if (b.length >= a.length) prev.text = text;
            continue;
          }
        }
        blocks.push({ type: "thought", key: `th_${raw.id || seq++}`, text, title: raw.title || raw.summary || "" });
      }
    } else if (cls === "prose") {
      const text = normText(raw.detail || raw.title || raw.summary || "").trim();
      if (text) blocks.push({ type: "prose", key: `pr_${raw.id || seq++}`, text });
    } else if (cls === "steer") {
      const text = normText(raw.detail || raw.summary || raw.title || "").trim();
      if (text) blocks.push({ type: "steer", key: `st_${raw.id || seq++}`, text, attribution: steerAttribution(raw) });
    } else if (cls === "inspector") {
      const kind = String(raw.kind || raw.type || "triage").toLowerCase();
      const summary = normText(raw.summary || raw.title || "").trim();
      const detail = normText(raw.detail || "").trim();
      if (summary || detail) {
        blocks.push({
          type: "inspector",
          key: `ins_${raw.id || seq++}`,
          alert: kind === "triage_alert",
          summary: summary || detail,
          detail: detail && detail !== summary ? detail : "",
        });
      }
    } else if (cls === "fallback") {
      const text = normText(raw.summary || raw.title || raw.detail || "").trim();
      const detail = normText(raw.detail || "").trim();
      if (text) blocks.push({ type: "fallback", key: `fb_${raw.id || seq++}`, text, detail: detail && detail !== text ? detail : "" });
    } else if (cls === "notice") {
      const text = String(raw.summary || raw.title || raw.detail || "").trim();
      if (text) blocks.push({ type: "notice", key: `nt_${raw.id || seq++}`, text, kind: raw.type || raw.kind || "notice" });
    } else if (cls === "error") {
      const text = formatErrorSnippet(raw.summary || raw.detail || raw.title || "");
      if (text) blocks.push({ type: "error", key: `er_${raw.id || seq++}`, text });
    }
  }

  flushGroup();
  return blocks;
}
