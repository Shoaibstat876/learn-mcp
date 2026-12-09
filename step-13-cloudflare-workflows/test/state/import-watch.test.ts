import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RECONCILE_AFTER_MS, RECONCILE_RETRY_MS } from "../../src/imports/reconcile";
import { MAX_WATCHED_IMPORTS, userStateFor, type UserState } from "../../src/state/user-state";

// Step 12: the UserState object keeps the user's imports until they are reconciled, so none can
// stay unfinished. Offline (no database): here reconciliation always meets an unreachable
// database, which is exactly the case that must keep retrying. Reconciling against a real
// database is tested in test/imports/import-flow.test.ts.

let n = 0;
const fresh = () => {
  n += 1;
  const id = `${Date.now().toString(36)}w${n}`;
  return { orgId: `org${id}`, userId: `user${id}`, requestId: `req${id}` };
};
const importId = (i: number) => `IMP-${i.toString(16).toUpperCase().padStart(16, "0")}`;

describe("registering imports for reconciliation", () => {
  it("keeps each import with its envelope, due two hours later, and arms the alarm", async () => {
    const who = fresh();
    const before = Date.now();
    expect(await userStateFor(who).watchImport(importId(1), who)).toBe(true);
    const watches = await userStateFor(who).watches();
    expect(watches[importId(1)]?.envelope).toEqual(who);
    expect(watches[importId(1)]?.dueAt).toBeGreaterThanOrEqual(before + RECONCILE_AFTER_MS);
    const alarm = await runInDurableObject(userStateFor(who), (_o: UserState, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it(`refuses a new import once ${MAX_WATCHED_IMPORTS} are waiting, so one user can't grow the object without limit`, async () => {
    const who = fresh();
    for (let i = 1; i <= MAX_WATCHED_IMPORTS; i++) expect(await userStateFor(who).watchImport(importId(i), who)).toBe(true);
    expect(await userStateFor(who).watchImport(importId(999), who)).toBe(false);
    expect(Object.keys(await userStateFor(who).watches())).toHaveLength(MAX_WATCHED_IMPORTS);
  });
});

describe("the alarm reconciles due imports, and never gives up while the database is down", () => {
  it("an import that is due but can't be reached is kept, due again 15 minutes later, with the alarm re-armed", async () => {
    const who = fresh();
    await userStateFor(who).watchImport(importId(7), who, Date.now() - 1_000);
    const started = Date.now();
    expect(await runDurableObjectAlarm(userStateFor(who))).toBe(true);
    const watch = (await userStateFor(who).watches())[importId(7)];
    expect(watch).toBeDefined();
    expect(watch?.dueAt).toBeGreaterThanOrEqual(started + RECONCILE_RETRY_MS);
    const alarm = await runInDurableObject(userStateFor(who), (_o: UserState, state) => state.storage.getAlarm());
    expect(alarm).toBe(watch?.dueAt);
  }, 30_000);

  it("an import that is not due yet is left alone, and the object is not emptied while it waits", async () => {
    const who = fresh();
    await userStateFor(who).watchImport(importId(8), who);
    const dueAt = (await userStateFor(who).watches())[importId(8)]?.dueAt;
    // Fire the alarm early (as if it had been set for something else): nothing changes.
    await runInDurableObject(userStateFor(who), (_o: UserState, state) => state.storage.setAlarm(Date.now()));
    expect(await runDurableObjectAlarm(userStateFor(who))).toBe(true);
    expect((await userStateFor(who).watches())[importId(8)]?.dueAt).toBe(dueAt);
  });
});
