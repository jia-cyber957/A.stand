import { useState } from "react";
import { state as legacyState, ui } from "../../../core/ui-state.js";
import { isEn, t } from "../../../core/translations.js";
import * as fmtMod from "../../../core/formatting.js";
import { heatmapCells, telemetryRange, weekWindow } from "../../../pages/observability/obs-metrics.js";
import { useStoreSnapshot } from "../../store";

const fmt: any = fmtMod;
const L = (zh: string, en: string) => (isEn() ? en : zh);

function dayKey(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function money(value: number): string {
  const n = fmt.num(value) || 0;
  if (!n) return "¥0.00";
  return `¥${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
}

export function Heatmap({ config }: { config: any }) {
  useStoreSnapshot();
  const [mode, setMode] = useState<"tokens" | "cost">(ui.obsHeatMode === "cost" ? "cost" : "tokens");
  const tel = legacyState?.telemetry || {};
  // Exactly 50 Monday-aligned columns ending with the current week.
  const heatWindow = weekWindow(Date.now(), 50);
  const heatRows = telemetryRange(tel, heatWindow, "all").rows;
  const cells = heatmapCells(heatRows, heatWindow, mode, config);
  const cols = `repeat(${Math.max(1, cells.weeks || 50)}, minmax(0, 1fr))`;

  const choose = (next: "tokens" | "cost") => {
    setMode(next);
    ui.obsHeatMode = next;
  };

  return (
    <section className="card obs-heat" data-obs-block="heatmap" data-heat-mode={mode}>
      <div className="card-head">
        <span className="card-title">{L("用量热力图", "Usage heatmap")}</span>
        <span className="tag plain nums">{cells.weeks} {L("周", "weeks")}</span>
        <span className="spacer" />
        <div className="seg" role="tablist">
          <button type="button" className={`seg-btn${mode === "tokens" ? " active" : ""}`} data-mode="tokens" onClick={() => choose("tokens")}>Token</button>
          <button type="button" className={`seg-btn${mode === "cost" ? " active" : ""}`} data-mode="cost" onClick={() => choose("cost")}>{L("费用", "Cost")}</button>
        </div>
      </div>
      <div className="obs-heat-body">
        <div className="obs-heat-weekdays" aria-hidden="true">
          <span style={{ gridRow: 1 }}>{L("一", "M")}</span>
          <span style={{ gridRow: 3 }}>{L("三", "W")}</span>
          <span style={{ gridRow: 5 }}>{L("五", "F")}</span>
          <span style={{ gridRow: 7 }}>{L("日", "S")}</span>
        </div>
        <div className="obs-heat-main">
          <div className="obs-heat-months" style={{ gridTemplateColumns: cols }} data-week-count={cells.weeks}>
            {cells.months.map((month: any) => (
              <span className="obs-heat-month" key={month.key} style={{ gridColumn: month.column + 1 }}>{month.label}</span>
            ))}
          </div>
          <div className="obs-heat-grid" style={{ gridTemplateColumns: cols }} data-week-count={cells.weeks}>
            {cells.cells.map((cell: any) => (
              cell.blank
                ? <span key={cell.day} className="obs-heat-cell blank" data-week={cell.column} data-weekday={cell.weekday} aria-hidden="true" />
                : <span key={cell.day} className={`obs-heat-cell l${cell.level}`} data-day={dayKey(cell.day)} data-level={cell.level} data-week={cell.column} data-weekday={cell.weekday} title={`${new Date(cell.day).toLocaleDateString()} · ${mode === "cost" ? money(cell.value) : fmt.fmtCompact(cell.value)}`} />
            ))}
          </div>
        </div>
      </div>
      <div className="obs-heat-legend">
        <span className="field-hint">{cells.truncated ? L("已收紧至最近 12 个月", "Tightened to the last 12 months") : L("按天聚合 · 月份轴对齐", "Aggregated by day · aligned month axis")}</span>
        <span className="spacer" />
        <span className="obs-heat-cell l0" /><span className="obs-heat-cell l1" /><span className="obs-heat-cell l2" /><span className="obs-heat-cell l3" /><span className="obs-heat-cell l4" />
      </div>
    </section>
  );
}
