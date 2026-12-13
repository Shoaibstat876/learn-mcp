// TaskStatus (step 14): shows a sales report's progress, then the finished report.
//
// It is linked to generate_sales_report. The host passes it the tool's result: with MCP Tasks that
// is the task's final result (the saved report); without Tasks it is the fallback's run ID. Either
// way, while the report is not finished the widget asks get_report_status again through the host
// every few seconds (the standard callServerTool, with the chat's own signed-in user and company),
// so the same screen works in every MCP Apps client. It never fetches anything itself.
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, Frame, useWidget } from "../shared/app";
import { parseReportProgress, type ReportProgress, type ReportRowView } from "../shared/parse";
import "../shared/styles.css";

const POLL_MS = 5_000;
/** Stop asking after about 10 minutes; the chat can always ask get_report_status again. */
const MAX_POLLS = 120;

const LABELS: Record<ReportProgress["status"], string> = {
  started: "Started",
  confirmation_needed: "Needs your confirmation",
  starting: "Starting",
  awaiting_confirmation: "Waiting for your confirmation",
  running: "Building",
  awaiting_approval: "Ready: waiting for an admin to approve",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

function Bars({ rows, label }: { rows: ReportRowView[]; label: string }) {
  const max = Math.max(...rows.map((r) => Number(r.revenue)), 0) || 1;
  return (
    <table aria-label={label}>
      <thead>
        <tr><th scope="col">{label}</th><th scope="col" className="num">Orders</th><th scope="col" className="num">Revenue</th><th scope="col" aria-hidden="true" /></tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.name}>
            <td>{r.name}</td>
            <td className="num">{r.orders}</td>
            <td className="num">{r.revenue}</td>
            <td aria-hidden="true" style={{ width: "40%" }}>
              <div className="meter"><span style={{ width: `${Math.max(1, (Number(r.revenue) / max) * 100)}%` }} /></div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TaskStatus() {
  const state = useWidget("stockroom-task-status", parseReportProgress);
  const report = state.data;
  const [polls, setPolls] = useState(0);
  const busy = useRef(false);

  const runId = report?.run_id ?? null;
  const waiting = report !== null && !report.finished && runId !== null && report.status !== "confirmation_needed";

  useEffect(() => {
    if (!waiting || !state.connected || polls >= MAX_POLLS) return;
    const timer = setTimeout(async () => {
      if (busy.current) return;
      busy.current = true;
      const next = await callTool(state.app, "get_report_status", { run_id: runId }, parseReportProgress);
      busy.current = false;
      if (next.data) state.setData(next.data);
      state.setProblem(next.problem);
      setPolls((n) => n + 1);
    }, POLL_MS);
    return () => clearTimeout(timer);
    // state.setData and state.setProblem are React state setters, stable between renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, state.connected, polls, runId, state.app]);

  return (
    <Frame title="Sales report" state={state} waiting="Waiting for the report to startâ€¦">
      {report && (
        <>
          <p className="summary" aria-live="polite">
            <strong>{LABELS[report.status]}</strong>
            {report.stage && !report.finished ? ` â€” ${report.stage}` : ""}
            {runId ? ` Â· ${runId}` : ""} Â· {report.months} month(s) ending {report.year}-12
          </p>
          {waiting && <div className="meter busy" role="progressbar" aria-label="Report in progress"><span /></div>}
          {report.status === "confirmation_needed" && (
            <p className="muted">This report covers more than a year. Confirm the size in the chat to start it.</p>
          )}
          {report.reason && <p className={report.summary ? "muted" : "problem"}>{report.reason}</p>}
          {report.summary && (
            <>
              <p className="success">
                {report.summary.orders} order(s), {report.summary.units} unit(s), revenue {report.summary.revenue}.
              </p>
              <div className="scroll"><Bars rows={report.summary.by_month} label="Month" /></div>
              {report.summary.top_products.length > 0 && <div className="scroll"><Bars rows={report.summary.top_products.slice(0, 5)} label="Top products" /></div>}
              {report.summary.top_customers.length > 0 && <div className="scroll"><Bars rows={report.summary.top_customers.slice(0, 5)} label="Top customers" /></div>}
            </>
          )}
          {report.next_step && <p className="muted">Next: {report.next_step}</p>}
          {waiting && polls >= MAX_POLLS && <p className="muted">Still running. Ask in the chat for the report's status to check again.</p>}
        </>
      )}
    </Frame>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<StrictMode><TaskStatus /></StrictMode>);
