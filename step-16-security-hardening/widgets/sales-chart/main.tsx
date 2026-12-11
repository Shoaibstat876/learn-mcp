// SalesChart: draws the get_sales_summary result as a bar chart (plain SVG, no chart library),
// with a table of the same numbers for screen readers, and buttons that ask get_sales_summary
// again through the host for another grouping over the same period.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, Frame, useWidget } from "../shared/app";
import { GROUPS, parseSummary, type GroupBy, type Summary } from "../shared/parse";
import "../shared/styles.css";

const ROW = 26, LABEL = 150, VALUE = 80, WIDTH = 560;

function Bars({ summary }: { summary: Summary }) {
  const max = Math.max(...summary.groups.map((g) => Number(g.revenue)), 0) || 1;
  const height = summary.groups.length * ROW + 4;
  const room = WIDTH - LABEL - VALUE;
  const label = `Revenue by ${summary.group_by}: ` + summary.groups.map((g) => `${g.key} ${g.revenue}`).join(", ");
  return (
    <svg className="chart" viewBox={`0 0 ${WIDTH} ${height}`} width="100%" role="img" aria-label={label}>
      {summary.groups.map((g, i) => {
        const w = Math.max(2, (Number(g.revenue) / max) * room);
        const y = i * ROW + 2;
        // Long names are cut to fit; the full name is in the table below and in the <title>.
        const name = g.key.length > 22 ? `${g.key.slice(0, 21)}…` : g.key;
        return (
          <g key={g.key}>
            <title>{`${g.key}: ${g.revenue} (${g.orders} orders)`}</title>
            <text x={LABEL - 6} y={y + ROW / 2 + 4} textAnchor="end">{name}</text>
            <rect className="bar" x={LABEL} y={y + 4} width={w} height={ROW - 8} rx={3} />
            <text x={LABEL + w + 6} y={y + ROW / 2 + 4}>{g.revenue}</text>
          </g>
        );
      })}
    </svg>
  );
}

function SalesChart() {
  const state = useWidget("stockroom-sales-chart", parseSummary);
  const [loading, setLoading] = useState<GroupBy | null>(null);
  const summary = state.data;

  async function regroup(groupBy: GroupBy) {
    if (!summary || groupBy === summary.group_by) return;
    setLoading(groupBy);
    const args: Record<string, unknown> = { group_by: groupBy };
    // Keep the same period the model asked for (absent means all history).
    for (const key of ["from", "to", "limit"] as const) if (state.input?.[key] !== undefined) args[key] = state.input[key];
    const next = await callTool(state.app, "get_sales_summary", args, parseSummary);
    setLoading(null);
    if (next.data) state.setData(next.data);
    state.setProblem(next.problem);
  }

  return (
    <Frame title="Sales" state={state} waiting="Waiting for the sales summary…">
      {summary && (
        <>
          <p className="summary">
            {summary.period.from} to {summary.period.to}: {summary.totals.orders} order(s), {summary.totals.units} unit(s), revenue {summary.totals.revenue}.
          </p>
          <div className="row" role="group" aria-label="Group sales by">
            {GROUPS.map((g) => (
              <button key={g} type="button" aria-pressed={summary.group_by === g} disabled={loading !== null} onClick={() => regroup(g)}>
                {loading === g ? "Loading…" : `By ${g}`}
              </button>
            ))}
          </div>
          {summary.groups.length === 0 ? <p className="muted">No sales in this period.</p> : <Bars summary={summary} />}
          {summary.truncated && <p className="muted">Showing the first {summary.groups.length} groups.</p>}
          <table className="visually-hidden">
            <caption>Revenue by {summary.group_by}</caption>
            <thead><tr><th scope="col">{summary.group_by}</th><th scope="col">Orders</th><th scope="col">Units</th><th scope="col">Revenue</th></tr></thead>
            <tbody>{summary.groups.map((g) => <tr key={g.key}><td>{g.key}</td><td>{g.orders}</td><td>{g.units}</td><td>{g.revenue}</td></tr>)}</tbody>
          </table>
        </>
      )}
    </Frame>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<StrictMode><SalesChart /></StrictMode>);
