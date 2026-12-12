import { beforeAll, describe, expect, it } from "vitest";
import { userStateFor, WRITE_LIMIT } from "../src/state/user-state";
import { callTool, defaultUser, useToken } from "./mcp";
import { connectNewUser, registerClient } from "./auth-helpers";
import { seedCompany, withWriteClient } from "./sales-helpers";

// Step 11: the draft-order tools end to end, over /mcp with a real sign-in, against real Postgres
// (the step-16-test branch). The draft lives in the user's UserState Durable Object; the order is
// written to Neon through create_order's logic.

let orgId: string;
beforeAll(async () => {
  const user = await defaultUser();
  orgId = user.orgId;
  await seedCompany(orgId);
});

type DraftView = { exists: boolean; draft_ref: string | null; customer: string | null; lines: { product: string; quantity: number }[] };
const structured = <T>(r: Awaited<ReturnType<typeof callTool>>) => r.body.result?.structuredContent as unknown as T;

// Step 16: clear_draft now needs the person's typed confirmation (test/offline/confirmations.test.ts
// covers it). Between tests the draft is reset in the user's own UserState instead: set-up, not the
// tool under test, and it takes no write-limit slot.
async function resetDraft(who: { orgId: string; userId: string }): Promise<void> {
  await userStateFor(who).clearDraft();
}

describe("a draft order built over several calls", () => {
  it("adds lines, shows them, records the order once and clears the draft only after it is saved", async () => {
    await resetDraft(await defaultUser());
    await callTool("add_to_draft", { product: "Black Tea 1kg", quantity: 2 });
    await callTool("add_to_draft", { product: "Matcha Powder 100g", quantity: 1, customer: "Harbor Mart" });
    await callTool("add_to_draft", { product: "black tea 1kg", quantity: 1 });
    const draft = structured<DraftView>(await callTool("view_draft", {}));
    expect(draft.exists).toBe(true);
    expect(draft.customer).toBe("Harbor Mart");
    expect(draft.lines).toEqual([
      { product: "Black Tea 1kg", quantity: 3 },
      { product: "Matcha Powder 100g", quantity: 1 },
    ]);

    const submitted = await callTool("submit_draft", {});
    expect(submitted.body.result?.isError).not.toBe(true);
    const result = structured<{ order_ref: string; already_recorded: boolean; order: { customer: string; lines: unknown[] } }>(submitted);
    expect(result.order_ref).toBe(draft.draft_ref);
    expect(result.already_recorded).toBe(false);
    expect(result.order.lines).toHaveLength(2);
    expect(structured<DraftView>(await callTool("view_draft", {})).exists).toBe(false);

    const count = await withWriteClient(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1 AND order_ref = $2", [orgId, draft.draft_ref])).rows[0]?.n,
    );
    expect(count).toBe(1);
  });

  it("keeps the draft, unchanged, when the order can't be recorded", async () => {
    await resetDraft(await defaultUser());
    await callTool("add_to_draft", { product: "Unicorn Milk", quantity: 1, customer: "Harbor Mart" });
    const submitted = await callTool("submit_draft", {});
    expect(submitted.body.result?.isError).toBe(true);
    expect(submitted.body.result?.content[0]?.text).toContain("No product named");
    expect(structured<DraftView>(await callTool("view_draft", {})).lines).toEqual([{ product: "Unicorn Milk", quantity: 1 }]);
    await resetDraft(await defaultUser());
  });

  it("asks for a customer before submitting", async () => {
    await resetDraft(await defaultUser());
    await callTool("add_to_draft", { product: "Black Tea 1kg", quantity: 1 });
    const submitted = await callTool("submit_draft", {});
    expect(submitted.body.result?.isError).toBe(true);
    expect(submitted.body.result?.content[0]?.text).toContain("no customer");
    await resetDraft(await defaultUser());
  });
});

describe("adding to a draft while it is being submitted", () => {
  it("never loses a line: what was recorded plus what is left in the draft is everything added", { timeout: 180_000 }, async () => {
    type Order = { order: { lines: { product: string; quantity: number }[] } | null; already_recorded: boolean };
    // Its own user and company (16 writes), so the file's default user stays under its write limit.
    const user = await connectNewUser(await registerClient());
    await seedCompany(user.orgId);
    useToken(user.accessToken);
    try {
      for (let round = 0; round < 3; round++) {
        await resetDraft(user);
        await callTool("add_to_draft", { product: "Black Tea 1kg", quantity: 2, customer: "Harbor Mart" });
        // The submit and two more additions race; any interleaving is allowed, losing a line is not.
        const [submitted] = await Promise.all([
          callTool("submit_draft", {}),
          callTool("add_to_draft", { product: "Matcha Powder 100g", quantity: 1 }),
          callTool("add_to_draft", { product: "Black Tea 1kg", quantity: 1 }),
        ]);
        expect(submitted.body.result?.isError).not.toBe(true);
        const recorded = structured<Order>(submitted).order?.lines ?? [];
        const left = structured<DraftView>(await callTool("view_draft", {})).lines;
        const total = (product: string) =>
          [...recorded, ...left].filter((l) => l.product.toLowerCase() === product.toLowerCase()).reduce((sum, l) => sum + l.quantity, 0);
        expect({ round, tea: total("Black Tea 1kg"), matcha: total("Matcha Powder 100g") }).toEqual({ round, tea: 3, matcha: 1 });
      }
      await resetDraft(user);
    } finally {
      useToken(undefined);
    }
  });
});

describe("submitting the same draft more than once", () => {
  it("records exactly one order when submit_draft is called several times at once, then again", async () => {
    await resetDraft(await defaultUser());
    await callTool("add_to_draft", { product: "Black Tea 1kg", quantity: 1, customer: "Harbor Mart" });
    const ref = structured<DraftView>(await callTool("view_draft", {})).draft_ref;
    const results = await Promise.all([1, 2, 3].map(() => callTool("submit_draft", {})));
    const created = results.filter((r) => r.body.result?.isError !== true && structured<{ already_recorded: boolean }>(r).already_recorded === false);
    expect(created).toHaveLength(1);
    // The others either found the order already recorded, or found the draft already cleared.
    for (const r of results.filter((x) => !created.includes(x))) {
      const text = r.body.result?.content[0]?.text ?? "";
      expect(text.includes("already recorded") || text.includes("no draft order")).toBe(true);
    }
    // A later retry has no draft left to submit.
    const again = await callTool("submit_draft", {});
    expect(again.body.result?.isError).toBe(true);
    const count = await withWriteClient(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1 AND order_ref = $2", [orgId, ref])).rows[0]?.n,
    );
    expect(count).toBe(1);
  });
});

// Each /mcp call here opens its own database connection to resolve the tenant (tests have no
// Hyperdrive pool) and app_connector allows 20 connections, so these tests never fire 20+ calls
// at once over /mcp. Truly simultaneous calls are proven against the object itself in
// test/state/user-state.test.ts. Here the user's limit is used up directly in their own object
// (fast, no database), then every write tool is called over /mcp.
const LIMIT_TEST_TIMEOUT = 180_000;

/** Fills the user's write window until a slot is refused and won't free up for at least 15 s. */
async function keepWindowFull(user: Parameters<typeof userStateFor>[0]): Promise<void> {
  for (;;) {
    const slot = await userStateFor(user).takeWriteSlot();
    if (slot.allowed) continue;
    if (slot.retryAfterSeconds > 15) return;
    // The oldest slots are about to leave: wait for them, then refill with fresh ones.
    await new Promise((resolve) => setTimeout(resolve, slot.retryAfterSeconds * 1000 + 500));
  }
}

describe("the per-user write limit over /mcp", () => {
  it("is enforced by all ten write tools, before they do anything, while read tools still answer", { timeout: LIMIT_TEST_TIMEOUT }, async () => {
    const user = await connectNewUser(await registerClient());
    useToken(user.accessToken);
    try {
      const slots = await Promise.all(Array.from({ length: WRITE_LIMIT }, () => userStateFor(user).takeWriteSlot()));
      expect(slots.every((slot) => slot.allowed)).toBe(true);
      const writes: [string, Record<string, unknown>][] = [
        ["create_order", { order_ref: "RL-1", customer: "Harbor Mart", items: [{ product: "Black Tea 1kg", quantity: 1 }] }],
        ["update_company_settings", { currency: "USD" }],
        ["invite_member", { email: "rate-limit@example.test" }],
        ["remove_member", { email: "rate-limit@example.test" }],
        ["add_policy_document", { document_id: "rate-limit", title: "Rate limit", text: "One rule." }],
        ["update_company_playbook", { monthly_sales_target: null, product_terms: [], signoff_steps: [] }],
        ["add_to_draft", { product: "Black Tea 1kg", quantity: 1 }],
        ["clear_draft", {}],
        ["submit_draft", {}],
        // Step 12: refused before the CSV is even read, so no import is recorded.
        ["bulk_import_orders", { csv: "order_ref,order_date,customer,product,quantity\nRL-2,2026-11-01,Harbor Mart,Black Tea 1kg,1" }],
        // Step 13: refused before any report row is written or any Workflow is started.
        ["start_sales_report", { year: 2026 }],
        ["approve_report", { run_id: "RPT-0000000000000001" }],
        // Step 14: refused before any report row, task or Workflow exists.
        ["generate_sales_report", { year: 2026 }],
      ];
      for (const [name, args] of writes) {
        // The slots taken above all leave the window 60 s after they were taken, and on a slow link
        // a dozen refused calls (each still resolves the tenant and writes its audit row) take
        // longer than that. So before each call, fill the window again in the user's own object
        // until it refuses with at least 15 s before a slot frees: the limit then stays full for
        // the whole call (a few seconds), however long the earlier ones took. The limit and window
        // themselves are unchanged.
        await keepWindowFull(user);
        const result = (await callTool(name, args)).body.result;
        expect({ name, isError: result?.isError, text: result?.content[0]?.text?.slice(0, 20) }).toEqual({ name, isError: true, text: "Rate limit reached: " });
      }
      // Nothing was written by the refused calls.
      expect(structured<DraftView>(await callTool("view_draft", {})).exists).toBe(false);
      for (const name of ["view_draft", "list_orders", "describe_schema", "get_company_settings"]) {
        expect({ name, isError: (await callTool(name, {})).body.result?.isError ?? false }).toEqual({ name, isError: false });
      }
    } finally {
      useToken(undefined);
    }
  });

  it("counts tool calls in the same per-user limit, and refuses the calls past it with a clear, recoverable error", { timeout: LIMIT_TEST_TIMEOUT }, async () => {
    // Its own user, so this test's calls don't use up the other tests' limit.
    const user = await connectNewUser(await registerClient());
    useToken(user.accessToken);
    try {
      for (let i = 0; i < WRITE_LIMIT - 5; i++) expect((await userStateFor(user).takeWriteSlot()).allowed).toBe(true);
      // Five more calls fit; the five after them don't.
      const results = [];
      for (let i = 0; i < 10; i++) results.push(await callTool("clear_draft", {}));
      expect(results.map((r) => r.body.result?.isError === true)).toEqual([false, false, false, false, false, true, true, true, true, true]);
      const refused = results.filter((r) => r.body.result?.isError === true);
      const text = refused[0]?.body.result?.content[0]?.text ?? "";
      expect(text).toContain("Rate limit reached");
      expect(text).toMatch(/Try again in \d+ seconds?/);
      expect(text).toContain("retrying sooner will fail");
      // Read-only tools don't count against the limit.
      expect((await callTool("view_draft", {})).body.result?.isError).not.toBe(true);
    } finally {
      useToken(undefined);
    }
  });
});
