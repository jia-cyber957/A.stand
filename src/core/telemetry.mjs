import fs from "node:fs";
import path from "node:path";

/**
 * Normalize upstream provider token usage without fabrication.
 * - OpenAI / Codex / DeepSeek: inputTokens ALREADY includes cachedInputTokens.
 * - Anthropic / Claude Code: input_tokens EXCLUDES cache_read and cache_creation.
 * - Generic ACP: report only what upstream actually returned; null if unreported.
 */
export function normalizeUsage(engine, raw) {
  if (!raw || typeof raw !== "object") {
    return {
      cacheReported: false,
      totalInputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      hitRate: null,
      contextWindow: null,
      contextPct: null,
    };
  }

  const contextWindow = numOrNull(raw.contextWindow ?? raw.modelContextWindow);

  if (engine === "claude-code" || engine === "anthropic") {
    const uncached = numOrNull(raw.input_tokens ?? raw.inputTokens);
    const cacheRead = numOrNull(raw.cache_read_input_tokens ?? raw.cachedInputTokens);
    const cacheWrite = numOrNull(raw.cache_creation_input_tokens ?? raw.cacheWriteInputTokens);
    const outputTokens = numOrNull(raw.output_tokens ?? raw.outputTokens);

    if (uncached === null && cacheRead === null) {
      return {
        cacheReported: false,
        totalInputTokens: null,
        cachedInputTokens: null,
        cacheWriteTokens: null,
        outputTokens,
        hitRate: null,
        contextWindow,
        contextPct: null,
      };
    }
    const totalInput = (uncached || 0) + (cacheRead || 0) + (cacheWrite || 0);
    const cacheReported = cacheRead !== null && totalInput > 0;
    const hitRate = cacheReported ? round1((cacheRead / totalInput) * 100) : null;
    const contextPct =
      contextWindow && totalInput > 0 ? round1((totalInput / contextWindow) * 100) : null;
    return {
      cacheReported,
      totalInputTokens: totalInput,
      cachedInputTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens,
      hitRate,
      contextWindow,
      contextPct,
    };
  }

  // OpenAI / Codex / DeepSeek / OpenAI-compatible ACP
  const reportedInput = numOrNull(
    raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokens
  );
  const cachedInput = numOrNull(
    raw.cachedInputTokens ??
      raw.cached_input_tokens ??
      raw.prompt_cache_hit_tokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      raw.cachedTokens
  );
  const cacheWrite = numOrNull(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const outputTokens = numOrNull(
    raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? raw.completionTokens
  );

  const totalInput = correctedInput(reportedInput, cachedInput);
  const cacheReported = totalInput !== null && totalInput > 0 && cachedInput !== null;
  const hitRate = cacheReported ? round1((cachedInput / totalInput) * 100) : null;
  const contextPct =
    contextWindow && totalInput !== null && totalInput > 0
      ? round1((totalInput / contextWindow) * 100)
      : null;

  return {
    cacheReported,
    totalInputTokens: totalInput,
    cachedInputTokens: cachedInput,
    cacheWriteTokens: cacheWrite,
    outputTokens,
    hitRate,
    contextWindow,
    contextPct,
  };
}

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function correctedInput(input, cached) {
  // A counter smaller than the cache reads cannot represent total input.
  return input !== null && cached !== null && cached > input ? input + cached : input;
}

function normalizeHistoricalCache(row) {
  if (!row.cacheReported) return row;
  const cached = numOrNull(row.cachedInputTokens);
  const input = numOrNull(row.totalInputTokens);
  const total = correctedInput(input, cached);
  if (total === null || total <= 0 || cached === null) {
    return { ...row, cacheReported: false, hitRate: null };
  }
  const window = numOrNull(row.contextWindow);
  return {
    ...row,
    totalInputTokens: total,
    hitRate: round1((cached / total) * 100),
    ...(window && total !== input && { contextPct: round1((total / window) * 100) }),
  };
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

const READ_CHUNK_BYTES = 64 * 1024;
const EMPTY_BUFFER = Buffer.alloc(0);
/** Bounded in-memory window: long-running daemons keep only recent rows for trends/heatmaps. */
export const RECENT_TELEMETRY_ROWS = 2_000;
const MAX_DAILY_BUCKETS = 370;

function localDayKey(timestamp) {
  if (typeof timestamp !== "string") return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${String(date.getFullYear()).padStart(4, "0")}-${month}-${day}`;
}

class JsonlBuffer {
  constructor(file, onRow = (row) => row, { maxRows = 0 } = {}) {
    this.file = file;
    this.onRow = onRow;
    this.maxRows = Math.max(0, Number(maxRows) || 0);
    this.reset();
  }

  reset() {
    this.rows = [];
    this.offset = 0; // Always immediately after a newline.
    this.tail = [];
    this.tailSize = 0;
    this.stat = null;
  }

  #trim() {
    // Keep exactly the configured window. A splice of a fixed 2k-element array is a tiny
    // memmove, so the hot append path stays effectively O(1) in memory and time.
    if (this.maxRows && this.rows.length > this.maxRows) {
      this.rows.splice(0, this.rows.length - this.maxRows);
    }
  }

  consume(bytes) {
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, end);
      const line = this.tailSize ? Buffer.concat([...this.tail, part]) : part;
      this.offset += this.tailSize + part.length + 1;
      this.tail = [];
      this.tailSize = 0;
      start = end + 1;
      let row;
      try { row = JSON.parse(line.toString("utf8").trim()); } catch { continue; }
      this.rows.push(this.onRow(row));
      this.#trim();
    }
    const tail = start < bytes.length ? Buffer.from(bytes.subarray(start)) : EMPTY_BUFFER;
    if (tail.length) {
      this.tail.push(tail);
      this.tailSize += tail.length;
    }
  }

  unchanged(stat) {
    return this.stat?.ino === stat.ino && this.stat.dev === stat.dev && this.stat.birthtimeMs === stat.birthtimeMs &&
      this.stat.mtimeMs === stat.mtimeMs && this.stat.ctimeMs === stat.ctimeMs && this.offset + this.tailSize === stat.size;
  }

  read(onReset = () => {}) {
    const reset = () => {
      this.reset();
      onReset();
    };
    let fd;
    try {
      const observed = fs.statSync(this.file);
      if (this.unchanged(observed)) return this.rows;
      fd = fs.openSync(this.file, "r");
      const stat = fs.fstatSync(fd);
      if (this.stat && (stat.ino !== this.stat.ino || stat.dev !== this.stat.dev ||
          stat.birthtimeMs !== this.stat.birthtimeMs || stat.size < this.offset + this.tailSize ||
          (stat.size === this.stat.size && !this.unchanged(stat)))) reset();
      this.stat = stat;
      let position = this.offset + this.tailSize;
      if (position === stat.size) return this.rows;
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, stat.size - position));
      while (position < stat.size) {
        const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - position), position);
        if (count === 0) break;
        this.consume(chunk.subarray(0, count));
        position += count;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      reset();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return this.rows;
  }
}

function emptyUsageTotals() {
  return {
    totalTurns: 0,
    reportedTurns: 0, unreportedReviewTurns: 0,
    totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, totalFreshTokens: 0,
    lastHitRate: null, latestContextPct: null,
  };
}

function addDailyTokens(bucket, row) {
  bucket.turns++;
  bucket.totalInputTokens += numOrNull(row.totalInputTokens) ?? 0;
  bucket.cachedInputTokens += numOrNull(row.cachedInputTokens) ?? 0;
  bucket.outputTokens += numOrNull(row.outputTokens) ?? 0;
}

function emptyDailyTotals() {
  return { turns: 0, totalInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
}

export class TelemetryLogger {
  #usageLog;
  #perfLog;
  #usageTotals = emptyUsageTotals();
  #dailyBuckets = new Map();
  #oldestDay = "";

  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.logPath = path.join(this.dataDir, "telemetry.jsonl");
    this.perfLogPath = path.join(this.dataDir, "job-perf.jsonl");
    this.#usageLog = new JsonlBuffer(this.logPath, (row) => {
      const normalized = normalizeHistoricalCache(row || {});
      this.#addUsage(normalized);
      return { raw: row, normalized };
    }, { maxRows: RECENT_TELEMETRY_ROWS });
    this.#perfLog = new JsonlBuffer(this.perfLogPath, (row) => row, { maxRows: RECENT_TELEMETRY_ROWS });
  }

  #readUsage() {
    return this.#usageLog.read(() => this.#resetUsageTotals());
  }

  #resetUsageTotals() {
    this.#usageTotals = emptyUsageTotals();
    this.#dailyBuckets.clear();
    this.#oldestDay = "";
  }

  #addUsage(row) {
    const totals = this.#usageTotals;
    totals.totalTurns++;
    if (typeof row.outputTokens === "number") totals.totalOutputTokens += row.outputTokens;
    const reported = row.cacheReported && typeof row.totalInputTokens === "number" && typeof row.cachedInputTokens === "number";
    const unreportedReview = !reported && String(row.jobKind || "").toLowerCase() === "review";
    if (reported) {
      totals.reportedTurns++;
      totals.totalInputTokens += row.totalInputTokens;
      totals.totalCachedTokens += row.cachedInputTokens;
      // 新增输入 = 输入总量 − 原始缓存读取；仅作为观测首卡拆解的增量汇总字段。
      totals.totalFreshTokens += Math.max(0, row.totalInputTokens - row.cachedInputTokens);
      if (typeof row.hitRate === "number") totals.lastHitRate = row.hitRate;
    } else if (unreportedReview) {
      // Codex review usage is unavailable upstream and stays outside the coverage denominator.
      totals.unreportedReviewTurns++;
    }
    if (typeof row.contextPct === "number") totals.latestContextPct = row.contextPct;
    const date = localDayKey(row.ts);
    if (!date || (this.#dailyBuckets.size === MAX_DAILY_BUCKETS && date < this.#oldestDay)) return;
    let day = this.#dailyBuckets.get(date);
    if (!day) {
      day = { date, ...emptyDailyTotals(), reportedTurns: 0, unreportedReviewTurns: 0,
        byEngine: Object.create(null), byModel: Object.create(null) };
      this.#dailyBuckets.set(date, day);
      if (this.#dailyBuckets.size > MAX_DAILY_BUCKETS) this.#dailyBuckets.delete(this.#oldestDay);
      this.#oldestDay = [...this.#dailyBuckets.keys()].sort()[0];
    }
    addDailyTokens(day, row);
    if (reported) day.reportedTurns++;
    if (unreportedReview) day.unreportedReviewTurns++;
    const engine = typeof row.engine === "string" ? row.engine : "";
    if (engine) addDailyTokens(day.byEngine[engine] ??= emptyDailyTotals(), row);
    if (typeof row.modelId === "string" && row.modelId) {
      addDailyTokens(day.byModel[row.modelId] ??= { engine, ...emptyDailyTotals() }, row);
    }
  }

  record(entry) {
    const line = {
      ts: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(this.logPath, JSON.stringify(line) + "\n", "utf8");
    return line;
  }

  recordJobPerf(entry) {
    const line = {
      ts: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(this.perfLogPath, JSON.stringify(line) + "\n", "utf8");
    return line;
  }

  readJobPerf(limit = 50) {
    const rows = this.#perfLog.read();
    return structuredClone(limit > 0 ? rows.slice(-limit) : rows);
  }

  readAll() {
    return this.#readUsage().map(({ raw }) => structuredClone(raw));
  }

  clear() {
    if (fs.existsSync(this.logPath)) {
      fs.writeFileSync(this.logPath, "", "utf8");
    }
    if (fs.existsSync(this.perfLogPath)) {
      fs.writeFileSync(this.perfLogPath, "", "utf8");
    }
    this.#usageLog.reset();
    this.#perfLog.reset();
    this.#resetUsageTotals();
  }

  getSummary(recentLimit = 30) {
    const rows = this.#readUsage();
    // O(1) rolling counter: rows beyond the bounded window were already folded into the totals.
    const totalTurns = this.#usageTotals.totalTurns;
    const { totalInputTokens, totalCachedTokens, totalOutputTokens, unreportedReviewTurns } = this.#usageTotals;
    // 全额缓存口径 = 输入（已含缓存读取）+ 输出；与设置里的 usageMode 解耦，由前端按需取用。
    const totalRawTokens = totalInputTokens + totalOutputTokens;
    const cumulativeHitRate = totalInputTokens > 0 ? round1((totalCachedTokens / totalInputTokens) * 100) : null;
    const coverageTurns = totalTurns - unreportedReviewTurns;
    const recent = structuredClone(rows.slice(-recentLimit).reverse().map(({ normalized }) => normalized));
    const chartPoints = rows.slice(-20).map(({ normalized: r }) => ({
      ts: r.ts,
      role: r.role,
      engine: r.engine,
      jobKind: r.jobKind || "",
      hitRate: r.cacheReported ? r.hitRate : null,
      cacheReported: Boolean(r.cacheReported),
    }));

    return {
      logPath: this.logPath,
      ...this.#usageTotals,
      totalTurns,
      coverageTurns,
      cumulativeHitRate,
      totalRawTokens,
      timezoneOffsetMin: new Date().getTimezoneOffset(),
      byDay: structuredClone([...this.#dailyBuckets.values()].sort((a, b) => a.date.localeCompare(b.date))),
      chartPoints,
      recent,
    };
  }
}
