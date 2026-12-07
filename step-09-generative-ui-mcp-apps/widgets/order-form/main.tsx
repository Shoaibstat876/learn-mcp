// OrderForm: an order-entry form filled from open_order_form (the company's customers and
// catalog), which records the order by calling create_order through the host.
//
// The form only collects choices. The server decides everything that matters: it re-checks the
// user and company on the call, finds the customer and products inside that company only, prices
// every line from the catalog, refuses a reused order_ref, and saves the order and its lines
// together or not at all. The estimate shown here is a convenience, never sent.
import { StrictMode, useMemo, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { callTool, Frame, useWidget } from "../shared/app";
import { MAX_LINES, ORDER_REF, parseCreated, parseFormData, type Created } from "../shared/parse";
import "../shared/styles.css";

interface Line { product: string; quantity: string }

function cents(text: string): number {
  const [whole = "0", fraction = ""] = text.split(".");
  return Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
}
const money = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;

function OrderForm() {
  const state = useWidget("stockroom-order-form", parseFormData);
  const form = state.data;
  const [orderRef, setOrderRef] = useState("");
  const [customer, setCustomer] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: "1" }]);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [error, setError] = useState<string | null>(null);

  const price = useMemo(() => new Map(form?.products.map((p) => [p.name, p.list_price]) ?? []), [form]);
  const estimate = lines.reduce((sum, l) => {
    const p = price.get(l.product);
    const q = Number(l.quantity);
    return p && Number.isInteger(q) && q > 0 ? sum + cents(p) * q : sum;
  }, 0);

  // The same rules the server enforces, checked here only to give quick, friendly feedback.
  function check(): string | null {
    if (!ORDER_REF.test(orderRef)) return "Order reference: 1-40 letters, digits or hyphens, starting with a letter or digit.";
    if (!customer) return "Choose a customer.";
    if (form && orderDate && orderDate > form.today) return "The order date cannot be in the future.";
    const chosen = lines.filter((l) => l.product);
    if (chosen.length === 0) return "Add at least one product.";
    if (new Set(chosen.map((l) => l.product)).size !== chosen.length) return "Each product may appear only once; add the quantities together instead.";
    if (chosen.some((l) => !/^\d{1,5}$/.test(l.quantity) || Number(l.quantity) < 1 || Number(l.quantity) > 10_000)) return "Quantities must be whole numbers from 1 to 10000.";
    return null;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || created) return; // one submission per form
    const problem = check();
    setError(problem);
    if (problem) return;
    setSaving(true);
    const args: Record<string, unknown> = {
      order_ref: orderRef,
      customer,
      items: lines.filter((l) => l.product).map((l) => ({ product: l.product, quantity: Number(l.quantity) })),
    };
    if (orderDate) args.order_date = orderDate;
    const result = await callTool(state.app, "create_order", args, parseCreated);
    setSaving(false);
    if (result.data) {
      setCreated(result.data);
      // Tell the model what happened, so the conversation can continue from it. Optional for
      // hosts: a host that does not support it simply rejects, and the screen is unaffected.
      state.app
        ?.updateModelContext({ content: [{ type: "text", text: `The user recorded order ${result.data.order_ref} for ${result.data.customer} (${result.data.order_value}) with the order form.` }] })
        .catch(() => {});
    } else {
      setError(result.problem);
    }
  }

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  return (
    <Frame title="New order" state={state} waiting="Loading your customers and catalog…">
      {form && created && (
        <div role="status">
          <p className="success">
            Recorded order {created.order_ref} for {created.customer} on {created.order_date}, worth {created.order_value}.
          </p>
          <table>
            <thead><tr><th scope="col">Product</th><th scope="col" className="num">Qty</th><th scope="col" className="num">Price</th><th scope="col" className="num">Total</th></tr></thead>
            <tbody>{created.lines.map((l) => <tr key={l.product}><td>{l.product}</td><td className="num">{l.quantity}</td><td className="num">{l.unit_price}</td><td className="num">{l.line_total}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      {form && !created && (
        <form onSubmit={submit} noValidate>
          <div className="row">
            <label>Order reference
              <input value={orderRef} onChange={(e) => setOrderRef(e.target.value.trim())} maxLength={40} placeholder="SO-2001" required />
            </label>
            <label>Customer
              <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
                <option value="">Choose…</option>
                {form.customers.map((c) => <option key={c.email} value={c.email}>{c.name} ({c.city})</option>)}
              </select>
            </label>
            <label>Date (blank = today)
              <input type="date" value={orderDate} max={form.today} min="2000-01-01" onChange={(e) => setOrderDate(e.target.value)} />
            </label>
          </div>
          <div className="lines">
            {lines.map((l, i) => (
              <div className="line" key={i}>
                <label>Product {i + 1}
                  <select value={l.product} onChange={(e) => setLine(i, { product: e.target.value })}>
                    <option value="">Choose…</option>
                    {form.products.map((p) => <option key={p.name} value={p.name}>{p.name} — {p.list_price}</option>)}
                  </select>
                </label>
                <label>Quantity
                  <input inputMode="numeric" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                </label>
                <button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Remove</button>
              </div>
            ))}
          </div>
          <div className="row">
            <button type="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines((ls) => [...ls, { product: "", quantity: "1" }])}>Add a line</button>
            <span className="muted">Estimate at catalog prices: {money(estimate)}</span>
          </div>
          {form.truncated && <p className="muted">Showing the first {form.customers.length} customers and {form.products.length} products. Ask in the chat for others.</p>}
          {error && <p className="problem" role="alert">{error}</p>}
          <div className="row">
            <button className="primary" type="submit" disabled={saving}>{saving ? "Recording…" : "Record order"}</button>
          </div>
        </form>
      )}
    </Frame>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<StrictMode><OrderForm /></StrictMode>);
