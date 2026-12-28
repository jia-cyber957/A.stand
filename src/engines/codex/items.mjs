import { outputPreview } from "../acp-base/output.mjs";
import { proseTitle } from "../base.mjs";

const ITEM_DELTAS = {
  "item/agentMessage/delta": ["agentMessage", "text"],
  "item/reasoning/summaryTextDelta": ["reasoning", "summary"],
  "item/reasoning/textDelta": ["reasoning", "reasoning"],
  "item/commandExecution/outputDelta": ["commandExecution", "output"],
};

function conciseCommand(command) {
  const clean = command.replace(/\s+/g, " ").trim()
    .replace(/^(?:pwsh|powershell|bash|sh):\s*/i, "")
    .replace(/^(?:"[^"]*[\\/])?(?:pwsh|powershell|bash|zsh|sh)(?:\.exe)?"?(?: (?:-NoProfile|-NoLogo|-NonInteractive))* (?:-Command|-c|-lc) (["'])(.*)\1$/i, "$2");
  return clean.length > 100 ? `${clean.slice(0, 99).trimEnd()}…` : clean;
}

function fileChangeFields(changes) {
  const files = Array.isArray(changes) ? changes : [];
  let added = 0;
  let removed = 0;
  const previews = files.map(({ path, diff, kind }) => {
    if (diff) {
      const lines = diff.replace(/\r?\n$/, "").split(/\r?\n/);
      if (kind?.type === "add" && !lines.some((line) => line.startsWith("@@ "))) added += lines.length;
      else if (kind?.type === "delete" && !lines.some((line) => line.startsWith("@@ "))) removed += lines.length;
      else {
        for (const line of lines) {
          if (line.startsWith("+") && !line.startsWith("+++ ")) added++;
          if (line.startsWith("-") && !line.startsWith("--- ")) removed++;
        }
      }
    }
    return diff ? [path, diff].filter(Boolean).join("\n") : "";
  });
  return {
    title: String(files[0]?.path || "").split(/[/\\]/).at(-1) || "File changes",
    meta: files.length > 1 ? `+${files.length - 1} files` : "",
    added,
    removed,
    ...outputPreview(previews.filter(Boolean).join("\n\n")),
    summary: `files: ${files.map((c) => c.path).join(", ").slice(0, 140)}`,
  };
}

// One tracker per turn, shared by asks and inline reviews.
export function trackCodexItems(onActivity, actions) {
  const items = new Map();

  function publish(state, status) {
    const { item, id } = state;
    const event = {
      id, status, title: "", meta: "", added: 0, removed: 0, detail: "", exitCode: null,
      durationSec: Number((Math.max(0, (state.completedAt || Date.now()) - state.startedAt) / 1000).toFixed(1)),
    };
    if (item.type === "reasoning") {
      const reasoning = state.parts.summary.filter(Boolean).join("\n\n") || state.parts.reasoning.filter(Boolean).join("\n\n");
      if (!reasoning && status !== "running" && !state.lastPush) return;
      const counts = state.parts.summary.some(Boolean) ? state.counts.summary : state.counts.reasoning;
      const total = counts.filter(Boolean).reduce((sum, chars, i) => sum + chars + (i ? 2 : 0), 0);
      Object.assign(event, { type: "thought", kind: "thought", ...outputPreview(reasoning, total),
        summary: reasoning ? `Reasoning: ${proseTitle(reasoning)}` : "Reasoning" });
    } else if (item.type === "agentMessage") {
      const title = proseTitle(state.text);
      if (!title) return;
      Object.assign(event, { type: "output", kind: "output", title, summary: title, ...outputPreview(state.text) });
    } else if (item.type === "commandExecution") {
      const command = String(item.command || "");
      if (!command) return;
      const stdout = String(state.output || item.output || "");
      const stderr = String(item.stderr || "");
      const output = String(item.aggregatedOutput || [stdout, stderr && !stdout.includes(stderr) ? stderr : ""].filter(Boolean).join("\n"));
      const exitCode = Number.isInteger(item.exitCode) ? item.exitCode : null;
      const type = status === "running" ? "cmd_start" : "cmd_done";
      let summary = status === "running" ? `running: ${command.slice(0, 120)}` : `cmd (exit=${exitCode}): ${command.slice(0, 110)}`;
      if (status === "error" && output.trim()) {
        const compact = output.replace(/\s+/g, " ").trim();
        summary += ` — ${compact.length > 260 ? "..." + compact.slice(-260) : compact}`;
      }
      Object.assign(event, { type, kind: "cmd", title: conciseCommand(command), exitCode, summary,
        ...outputPreview("$ " + command + "\n\n" + output, state.item.aggregatedOutput ? output.length : Math.max(output.length, state.outputChars)) });
    } else {
      Object.assign(event, { type: "file", kind: "edit", ...fileChangeFields(item.changes) });
    }
    if ((!state.lastPush || status !== "running") && (event.kind === "cmd" || event.kind === "edit")) {
      actions?.push(event.summary);
    }
    state.lastPush = Date.now();
    onActivity?.(event);
  }

  return {
    handle(method, params) {
      const delta = ITEM_DELTAS[method];
      const completed = method === "item/completed";
      if (!delta && !completed && method !== "item/started") return null;
      const notified = params?.item;
      const type = notified?.type === "exitedReviewMode" ? "agentMessage" : notified?.type || delta?.[0];
      if (!["reasoning", "agentMessage", "commandExecution", "fileChange"].includes(type)) return null;
      const id = notified?.id || params?.itemId || type;
      let state = items.get(id);
      if (!state) {
        state = { id, item: { type }, startedAt: params?.startedAtMs || notified?.startedAtMs || Date.now(), lastPush: 0,
          parts: { summary: [], reasoning: [] }, counts: { summary: [], reasoning: [] }, text: "", output: "", outputChars: 0 };
        items.set(id, state);
      }
      if (notified) Object.assign(state.item, notified, { type });
      if (delta) {
        const channel = delta[1];
        const value = String(params?.delta || "");
        if (channel === "summary" || channel === "reasoning") {
          const index = channel === "summary" ? params?.summaryIndex ?? 0 : params?.contentIndex ?? 0;
          state.counts[channel][index] = (state.counts[channel][index] || 0) + value.length;
          state.parts[channel][index] = outputPreview((state.parts[channel][index] || "") + value).detail;
        } else if (channel === "output") {
          state.outputChars += value.length;
          state.output = outputPreview(state.output + value).detail;
        } else {
          state.text += value;
        }
      } else if (type === "reasoning") {
        for (const [channel, parts] of [["summary", notified?.summary], ["reasoning", notified?.content]]) {
          if (!parts?.length) continue;
          state.parts[channel] = [].concat(parts).map((part) => outputPreview(part).detail);
          state.counts[channel] = [].concat(parts).map((part) => part.length);
        }
      } else if (type === "agentMessage") {
        state.text = notified?.text || notified?.review || state.text;
      }

      if (completed) {
        state.completedAt = params?.completedAtMs || notified?.completedAtMs || Date.now();
        const { exitCode, status } = state.item;
        const failed = status === "failed" || status === "declined" || (Number.isInteger(exitCode) && exitCode !== 0);
        publish(state, failed ? "error" : "done");
        items.delete(id);
        return type === "agentMessage" ? state.text : null;
      }
      if ((!delta || Date.now() - state.lastPush >= 1200) && (type !== "agentMessage" || state.text.trim())) {
        publish(state, "running");
      } else {
        onActivity?.({ type: "touch" });
      }
      return null;
    },

    finish() {
      for (const state of items.values()) {
        publish(state, ["reasoning", "agentMessage"].includes(state.item.type) ? "done" : "interrupted");
      }
      items.clear();
    },
  };
}
