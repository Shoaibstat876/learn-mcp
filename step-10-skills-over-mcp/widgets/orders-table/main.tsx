// OrdersTable: shows the list_orders result as a table, and loads the next page by calling
// list_orders again through the host (same filters, the result's next_cursor).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, Frame, useWidget } from "../shared/app";
import { parsePage } from "../shared/parse";
import "../shared/styles.css";

// The filters list_orders accepts; the cursor only works with the same ones.
const FILTERS = ["from", "to", "customer", "product", "page_size"] as const;

function OrdersTable() {
  const state = useWidget("stockroom-orders-table", parsePage);
  const [loading, setLoading] = useState(false);
  const page = state.data;

  async function loadMore() {
    if (!page?.next_cursor) return;
    setLoading(true);
    const filters: Record<string, unknown> = {};
    for (const key of FILTERS) if (state.input?.[key] !== undefined) filters[key] = state.input[key];
    const next = await callTool(state.app, "list_orders", { ...filters, cursor: page.next_cursor }, parsePage);
    setLoading(false);
    if (next.data) state.setData({ ...next.data, orders: [...page.orders, ...next.data.orders] });
    state.setProblem(next.problem);
  }

  return (
    <Frame title="Orders" state={state} waiting="Waiting for the orders…">
      {page && (
        <>
          <p className="summary">
            {page.matching.orders} order(s) match, worth {page.matching.revenue}. Showing {page.orders.length}, newest first.
          </p>
          {page.orders.length === 0 ? (
            <p className="muted">No orders match these filters.</p>
          ) : (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Order</th><th scope="col">Date</th><th scope="col">Customer</th><th scope="col">City</th>
                    <th scope="col" className="num">Lines</th><th scope="col" className="num">Units</th><th scope="col" className="num">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {page.orders.map((o) => (
                    <tr key={o.order_ref}>
                      <td>{o.order_ref}</td><td>{o.order_date}</td><td>{o.customer}</td><td>{o.city}</td>
                      <td className="num">{o.lines}</td><td className="num">{o.units}</td><td className="num">{o.order_value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {page.next_cursor && (
            <div className="row">
              <button type="button" onClick={loadMore} disabled={loading}>{loading ? "Loading…" : "Load more"}</button>
            </div>
          )}
        </>
      )}
    </Frame>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<StrictMode><OrdersTable /></StrictMode>);
