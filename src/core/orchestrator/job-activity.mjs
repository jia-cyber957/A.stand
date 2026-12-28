import { mountedEngine } from "../../engines/gateway/mount.mjs";
import fs from "node:fs";
import path from "node:path";
import { sanitizeHandoffText } from "../gatekeeper.mjs";

export const RECOVER_ACTION_TEXT_MAX = 240;

// Engines emit stable activity ids (tool call id, `thought_N`, `msg_...`) that may repeat across
// fallback attempts / retried turns. Namespacing by turn keeps rows unique so in-place merges are exact.
export function attachTurnSigToJob(job, onActivity) {
  const prefix = `t${(job.turnSeq = (job.turnSeq || 0) + 1)}_`;
  return (ev) => {
    if (!ev || typeof ev !== "object" || !ev.id) return onActivity(ev);
    return onActivity({ ...ev, id: `${prefix}${ev.id}` });
  };
}

const ACTIVITY_LIMIT = 160;
const SHELL_LABEL = /^(?:pwsh|powershell|bash|sh|zsh|shell|exec|run_command|command):\s*/i;

function parseLegacyActivity(type, summary) {
  const text = summary.trim();
  if (!text || ["start", "touch"].includes(type)) return null;
  const base = { kind: type, title: text, meta: "", status: "done", detail: "" };
  const thought = /^(?:思考|Reasoning)(?:\s*\(([\d.]+)s\))?[:：]\s*(.*)$/i.exec(text);
  if (thought || type === "thought") {
    return { ...base, kind: "thought", title: "", durationSec: thought?.[1] ? Number(thought[1]) : null, detail: thought?.[2] || text };
  }
  if (["output", "text", "message"].includes(type) || /^writing:/i.test(text)) {
    if (/^(?:message|review) \(\d+ chars\)$/.test(text)) return null;
    return { ...base, kind: "output", title: text.replace(/^writing:\s*/i, "") };
  }

  const completion = /^[✓✗]\s*/.exec(text);
  const commandExit = /^cmd \(exit=(-?\d+|null|undefined)\):\s*/i.exec(text);
  let body = text.slice((completion || commandExit)?.[0].length || 0);
  const exit = commandExit?.[1] || /\[exit\s+code:\s*(-?\d+)\]/i.exec(body)?.[1];
  const exitCode = /^-?\d+$/.test(exit || "") ? Number(exit) : null;
  const failed = completion?.[0].startsWith("✗") || type === "cmd_err" || (exitCode !== null && exitCode !== 0);
  let detail = "";
  let durationSec = null;
  if (completion || commandExit || type === "cmd_done" || type === "cmd_err") {
    const output = /\s+(?:→|—)\s+([\s\S]+)$/.exec(body);
    if (output) {
      detail = output[1].replace(/\[exit\s+code:\s*-?\d+\]/gi, "").trim();
      body = body.slice(0, output.index);
    }
    body = body.replace(/\[exit\s+code:\s*-?\d+\]/gi, "").trimEnd();
    const duration = /\s+\(([\d.]+)s\)$/.exec(body);
    if (duration) {
      durationSec = Number(duration[1]);
      body = body.slice(0, duration.index);
    }
  }
  const fields = { ...base, exitCode, durationSec, status: failed ? "error" : !completion && type === "cmd_start" ? "running" : "done" };
  const file = /^(read|view|open_file|read_file|edit|edit_file|write|write_file|create_file|files:)\s+(.+)$/i.exec(body);
  if (file) {
    const verb = file[1].toLowerCase();
    const kind = /^(read|view|open)/.test(verb) ? "read" : /^(write|create)/.test(verb) ? "write" : "edit";
    const range = /\s+#?L(\d+(?:-\d+)?)$/i.exec(file[2]);
    const target = range ? file[2].slice(0, range.index) : file[2];
    return { ...fields, kind, title: target.split(/[/\\]/).at(-1), meta: range ? `#L${range[1]}` : "" };
  }
  const search = /^(grep(?:_search)?|glob|find|search)\s+("[^"]*"|.+?)(?:\s+in\s+(.+))?$/i.exec(body);
  if (search) {
    const title = /^(grep|search)/i.test(search[1]) && !search[2].startsWith('"') ? `"${search[2]}"` : search[2];
    return { ...fields, kind: "search", title, meta: search[3] || "" };
  }
  if (completion || commandExit || SHELL_LABEL.test(body) || /^(?:running|tool):\s*/i.test(body)
      || ["cmd_start", "cmd_err", "cmd_done", "command"].includes(type)) {
    const title = body.replace(/^(?:running|tool):\s*/i, "").replace(SHELL_LABEL, "");
    return { ...fields, kind: "cmd", title, detail: detail ? `$ ${title}\n\n${detail}` : "" };
  }
  return { ...base, status: ["error", "stderr", "interrupt"].includes(type) ? "error" : "done" };
}

function parseLegacyLog(lines) {
  const rows = [];
  for (const [idx, line] of lines.entries()) {
    const m = /^\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.*)$/.exec(line);
    const summary = (m?.[3] || line).trim();
    const ts = m?.[1] || "";
    let type = m?.[2] || "log";
    if (!m) {
      if (summary.startsWith("✓")) type = "cmd_done";
      else if (summary.startsWith("✗")) type = "cmd_err";
      else if (SHELL_LABEL.test(summary)) type = "cmd_start";
    }
    const parsed = parseLegacyActivity(type, summary);
    if (!parsed || (!m && parsed.kind === "log")) continue;
    const row = { id: `log_${idx}`, ts, type, summary, ...parsed };
    if (/^[✓✗]|^cmd \(exit=/.test(summary) || ["cmd_done", "cmd_err"].includes(type)) {
      const pending = (item) => item.status === "running" && item.kind === row.kind;
      const previous = rows.findLast((item) => pending(item) && item.title === row.title)
        || rows.findLast((item) => pending(item) && item.kind === "cmd" && (
          (item.title.endsWith("…") && row.title.startsWith(item.title.slice(0, -1)))
          || (row.title.endsWith("…") && item.title.startsWith(row.title.slice(0, -1)))
          || (summary.startsWith("cmd (exit=") && item.summary.startsWith("running:") && item.title.startsWith(row.title))
        ));
      if (previous) {
        Object.assign(previous, row, { id: previous.id, ts: previous.ts, title: previous.title });
        continue;
      }
    }
    if (row.kind === "output" && rows.at(-1)?.kind === "output") {
      Object.assign(rows.at(-1), row);
    } else {
      rows.push(row);
      if (rows.length > ACTIVITY_LIMIT) rows.shift();
    }
  }
  return rows;
}

const NON_MEANINGFUL_ACTIVITY = new Set(["start", "touch", "log", "triage", "triage_alert", "steer", "interrupt", "fallback"]);

const TOOL_ACTIVITY_KINDS = new Set(["cmd", "read", "search", "edit", "write"]);
const EDIT_ACTIVITY_KINDS = new Set(["edit", "write"]);

export function lastMeaningfulAction(activities, max = 160) {
  const rows = Array.isArray(activities) ? activities : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const a = rows[i];
    const kind = a?.kind || a?.type || "";
    if (!kind || NON_MEANINGFUL_ACTIVITY.has(kind) || NON_MEANINGFUL_ACTIVITY.has(a?.type)) continue;
    const text = sanitizeHandoffText(a?.title || a?.summary || "", max);
    if (!text) continue;
    return {
      kind: String(kind).slice(0, 24),
      text,
      status: sanitizeHandoffText(a?.status || "", 24),
      at: typeof a?.ts === "string" ? a.ts.slice(0, 32) : "",
    };
  }
  return null;
}

export function createJobActivityMethods(ops) {
  return {
    // Keep only the structured fields the timeline understands (mirrors the .log line format).
    activityFields(entry) {
      return {
        type: entry.type || "log",
        summary: String(entry.summary ?? ""),
        kind: entry.kind || "",
        title: entry.title || "",
        meta: entry.meta || "",
        added: Number.isFinite(Number(entry.added)) ? Number(entry.added) : 0,
        removed: Number.isFinite(Number(entry.removed)) ? Number(entry.removed) : 0,
        exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : null,
        durationSec: entry.durationSec == null || entry.durationSec === "" ? null : Number(entry.durationSec),
        status: entry.status || "",
        detail: String(entry.detail || ""),
        // Steer attribution: who asked for the correction ("mcp" + upstream client name, or "ui").
        ...(entry.type === "steer" && {
          steerSource: entry.steerSource === "mcp" || entry.steerSource === "ui" ? entry.steerSource : "",
          steerClientName: String(entry.steerClientName || "").slice(0, 80),
        }),
      };
    },

    appendJobLog(job, entry) {
      if (entry.type === "touch") return;
      if (!Array.isArray(job.activities)) job.activities = [];
      const id = entry.id ? String(entry.id) : `activity_${(job.activitySeq = (job.activitySeq || 0) + 1)}`;
      const fields = ops(this).activityFields(entry);
      if (!fields.kind) {
        Object.assign(fields, parseLegacyActivity(fields.type, fields.summary));
      }

      const existing = job.activities.find((a) => a.id === id);
      if (existing) {
        const logUpdate = existing.status !== fields.status && existing.summary !== fields.summary;
        Object.assign(existing, fields);
        if (logUpdate) ops(this).writeLogLine(job, fields);
        job.lastSummary = fields.summary.slice(0, 240);
        return;
      }

      const row = { id, ts: new Date().toISOString(), ...fields };
      job.activities.push(row);
      if (job.activities.length > ACTIVITY_LIMIT) job.activities.splice(0, job.activities.length - ACTIVITY_LIMIT);
      ops(this).writeLogLine(job, row, row.ts);
      job.lastSummary = fields.summary.slice(0, 240);
    },

    writeLogLine(job, entry, ts) {
      const stamp = String(ts || "").includes("T") ? String(ts).slice(11, 19) : new Date().toISOString().slice(11, 19);
      const line = `[${stamp}] [${entry.type}] ${entry.summary}\n`;
      try {
        fs.appendFileSync(job.logPath, line, "utf8");
      } catch {}
    },

    // Streamed activity from engines: refresh liveness, log it, then publish a (throttled) status snapshot.
    recordActivity(job, ev) {
      if (job.status !== "running") return;
      const now = Date.now();
      job.lastActivityAt = now;
      if (ev?.type && ev.type !== "touch") {
        ops(this).noteRealProgress(job);
        const kind = ev.kind || ev.type;
        if (!job.firstActivityAt && !NON_MEANINGFUL_ACTIVITY.has(kind)) job.firstActivityAt = now;
        if (!job.firstToolAt && TOOL_ACTIVITY_KINDS.has(kind)) job.firstToolAt = now;
        if (!job.firstEditAt && EDIT_ACTIVITY_KINDS.has(kind)) job.firstEditAt = now;
      }
      ops(this).appendJobLog(job, ev);
      ops(this).writeStatusSnapshot(job);
    },

    onSessionReady(job, sid, expectedSessionId) {
      if (expectedSessionId !== undefined && sid !== expectedSessionId) return false;
      if (job.status !== "running") return;
      job.sessionId = sid || "";
      ops(this).writeStatusSnapshot(job, { force: true });
      if (sid && job.interruptRequested) {
        const model = this.store.getModelById(job.modelId);
        void (mountedEngine(job) || ops(this).getEngine(job.engine))?.interruptTurn?.(sid, model)?.catch(() => {});
      }
    },

    // Structured timeline row for the UI (every field is optional; legacy rows fall back gracefully).
    timelineRow(a) {
      return {
        id: a.id || "",
        ts: a.ts || "",
        type: a.type || "log",
        summary: a.summary || "",
        kind: a.kind || "",
        title: a.title || "",
        meta: a.meta || "",
        added: a.added || 0,
        removed: a.removed || 0,
        durationSec: a.durationSec ?? null,
        exitCode: a.exitCode ?? null,
        status: a.status || "",
        ...(a.type === "steer" && {
          steerSource: a.steerSource || "",
          steerClientName: a.steerClientName || "",
        }),
      };
    },

    readLegacyLog(jobId) {
      try {
        const logPath = path.join(this.store.dataDir, "jobs", `${jobId}.log`);
        const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
        const started = /\b(?:Job|Review)\s+\S+\s+started\s+\((oracle|hephaestus):([^,)]+)/.exec(lines[0]);
        return { role: started?.[1] || "", slot: started?.[2]?.trim() || "default", activities: parseLegacyLog(lines) };
      } catch {
        return null;
      }
    },
  };
}
