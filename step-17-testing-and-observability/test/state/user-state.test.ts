import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, slideWindow, userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type UserState } from "../../src/state/user-state";
import { tenantObjectName } from "../../src/tenant";

// Step 11: the UserState Durable Object, on local storage in the Workers runtime. No database.
// Every test uses its own company and user ids, so no test shares an object with another
// (tests that share a user would share one object, and its rate limit, by design).
let n = 0;
const fresh = () => {
  n += 1;
  const id = `${Date.now().toString(36)}${n}`;
  return { orgId: `org${id}`, userId: `user${id}` };
};

describe("object names come only from the verified company and user", () => {
  it("names each object org:<orgId>:user:<userId>", () => {
    expect(tenantObjectName({ orgId: "acme", userId: "u1" })).toBe("org:acme:user:u1");
  });

  it("refuses ids that could change the shape of a name", () => {
    expect(() => tenantObjectName({ orgId: "acme:user:x", userId: "u1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "acme", userId: "u1:evil" })).toThrow();
    expect(() => tenantObjectName({ orgId: "", userId: "u1" })).toThrow();
  });

  it("gives the same user id in two companies two different objects that share nothing", async () => {
    const { userId } = fresh();
    const inA = { orgId: `${fresh().orgId}A`, userId };
    const inB = { orgId: `${fresh().orgId}B`, userId };
    expect(env.USER_STATE.idFromName(tenantObjectName(inA)).toString()).not.toBe(env.USER_STATE.idFromName(tenantObjectName(inB)).toString());

    await userStateFor(inA).addToDraft("Widget", 3, "Company A's customer");
    expect(await userStateFor(inB).viewDraft()).toBeNull();
    // Company A's user using up their write limit leaves company B's user untouched.
    for (let i = 0; i < WRITE_LIMIT; i++) await userStateFor(inA).takeWriteSlot();
    expect((await userStateFor(inA).takeWriteSlot()).allowed).toBe(false);
    expect((await userStateFor(inB).takeWriteSlot()).allowed).toBe(true);
  });

  it("gives two users in one company two different objects", async () => {
    const { orgId } = fresh();
    await userStateFor({ orgId, userId: "alice" }).addToDraft("Widget", 1);
    expect(await userStateFor({ orgId, userId: "bob" }).viewDraft()).toBeNull();
  });
});

describe("the draft order", () => {
  it("is built over several calls and kept between them", async () => {
    const who = fresh();
    const first = await userStateFor(who).addToDraft("Widget", 2);
    expect(first.ok).toBe(true);
    await userStateFor(who).addToDraft("Gadget", 1, "Acme Retail");
    // The same product in any case adds to the existing line.
    await userStateFor(who).addToDraft("widget", 3);
    const draft = (await userStateFor(who).viewDraft()) as Draft;
    expect(draft.customer).toBe("Acme Retail");
    expect(draft.lines).toEqual([
      { product: "Widget", quantity: 5 },
      { product: "Gadget", quantity: 1 },
    ]);
    // The ref is fixed for the draft's life, and is a valid order_ref for create_order.
    expect(draft.draftRef).toMatch(/^DRAFT-[A-F0-9]{16}$/);
    expect(((await userStateFor(who).viewDraft()) as Draft).draftRef).toBe(draft.draftRef);
  });

  it(`holds at most ${MAX_DRAFT_LINES} lines and says what to do instead`, async () => {
    const who = fresh();
    for (let i = 0; i < MAX_DRAFT_LINES; i++) expect((await userStateFor(who).addToDraft(`Product ${i}`, 1)).ok).toBe(true);
    const over = await userStateFor(who).addToDraft("One more", 1);
    expect(over).toEqual({ ok: false, problem: expect.stringContaining("Submit it, or clear it") });
  });

  it("clears only the draft it was asked to clear", async () => {
    const who = fresh();
    await userStateFor(who).addToDraft("Widget", 1);
    expect(await userStateFor(who).clearDraft("DRAFT-NOTTHISONE00000")).toBe(false);
    expect(await userStateFor(who).viewDraft()).not.toBeNull();
    expect(await userStateFor(who).clearDraft()).toBe(true);
    expect(await userStateFor(who).viewDraft()).toBeNull();
    expect(await userStateFor(who).clearDraft()).toBe(false);
  });
});

describe("settling a submitted draft (no line is silently lost)", () => {
  it("removes exactly the recorded lines and keeps what was added during the submit, under a new ref", async () => {
    const stub = userStateFor(fresh());
    await stub.addToDraft("Black Tea 1kg", 2, "Harbor Mart");
    const submitted = (await stub.viewDraft()) as Draft;
    // While the order is being recorded, the user adds a product and raises a quantity.
    await stub.addToDraft("Matcha Powder 100g", 1);
    await stub.addToDraft("black tea 1kg", 1);
    // The order was recorded with the snapshot the submit read (catalog spelling of the name).
    const left = await stub.settleSubmitted(submitted.draftRef, [{ product: "Black Tea 1kg", quantity: 2 }]);
    expect(left).toBe(2);
    const draft = (await stub.viewDraft()) as Draft;
    expect(draft.lines).toEqual([
      { product: "Black Tea 1kg", quantity: 1 },
      { product: "Matcha Powder 100g", quantity: 1 },
    ]);
    expect(draft.customer).toBe("Harbor Mart");
    // A new ref: submitting the rest makes a new order instead of colliding with the first.
    expect(draft.draftRef).not.toBe(submitted.draftRef);
  });

  it("removes the draft when everything in it was recorded", async () => {
    const stub = userStateFor(fresh());
    await stub.addToDraft("Black Tea 1kg", 2);
    const { draftRef } = (await stub.viewDraft()) as Draft;
    expect(await stub.settleSubmitted(draftRef, [{ product: "Black Tea 1kg", quantity: 2 }])).toBe(0);
    expect(await stub.viewDraft()).toBeNull();
  });

  it("does nothing when another submit already settled the draft", async () => {
    const stub = userStateFor(fresh());
    await stub.addToDraft("Black Tea 1kg", 2);
    const { draftRef } = (await stub.viewDraft()) as Draft;
    await stub.addToDraft("Matcha Powder 100g", 1);
    await stub.settleSubmitted(draftRef, [{ product: "Black Tea 1kg", quantity: 2 }]);
    const after = (await stub.viewDraft()) as Draft;
    // A second, late settle for the old ref must not touch the new draft.
    expect(await stub.settleSubmitted(draftRef, [{ product: "Matcha Powder 100g", quantity: 1 }])).toBe(0);
    expect(await stub.viewDraft()).toEqual(after);
  });
});

describe("the per-user write limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 30 truly simultaneous write calls through`, async () => {
    const stub = userStateFor(fresh());
    const slots = await Promise.all(Array.from({ length: 30 }, () => stub.takeWriteSlot()));
    expect(slots.filter((s) => s.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = slots.filter((s) => !s.allowed);
    expect(refused).toHaveLength(10);
    for (const s of refused) {
      if (s.allowed) continue;
      expect(s.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(s.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("frees a slot when the oldest call leaves the one-minute window (sliding window)", () => {
    const start = 1_000_000;
    let log: number[] = [];
    for (let i = 0; i < WRITE_LIMIT; i++) {
      const r = slideWindow(log, start + i * 1000);
      expect(r.slot.allowed).toBe(true);
      log = r.log;
    }
    const full = slideWindow(log, start + 30_000);
    expect(full.slot).toEqual({ allowed: false, retryAfterSeconds: 30 });
    // A refused call is not counted, so waiting is always enough.
    expect(full.log).toHaveLength(WRITE_LIMIT);
    expect(slideWindow(full.log, start + WRITE_WINDOW_MS - 1).slot.allowed).toBe(false);
    expect(slideWindow(full.log, start + WRITE_WINDOW_MS).slot.allowed).toBe(true);
  });
});

describe("the clean-up alarm", () => {
  it("is set when a draft changes, and clears a draft left untouched for 24 hours", async () => {
    const stub = userStateFor(fresh());
    await stub.addToDraft("Widget", 1);
    const alarm = await runInDurableObject(stub, (_: UserState, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();

    // Pretend the draft was last touched just over a day ago, then let the alarm run.
    await runInDurableObject(stub, async (_: UserState, state) => {
      const draft = (await state.storage.get<Draft>("draft")) as Draft;
      await state.storage.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 1000 });
      await state.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
    // Nothing is left, so the object emptied its storage and set no new alarm.
    expect(await runInDurableObject(stub, (_: UserState, state) => state.storage.getAlarm())).toBeNull();
  });

  it("keeps a draft that was touched recently, and re-arms for its expiry", async () => {
    const stub = userStateFor(fresh());
    await stub.addToDraft("Widget", 1);
    await runInDurableObject(stub, (_: UserState, state) => state.storage.setAlarm(Date.now()));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).not.toBeNull();
    const next = await runInDurableObject(stub, (_: UserState, state) => state.storage.getAlarm());
    expect(next).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});
