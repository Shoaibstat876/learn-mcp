import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../../src/audit/log";
import { asService, ServiceNotAllowed, USER_STATE_ALARM, type ServiceAuditSink } from "../../src/audit/service";
import { userStateFor } from "../../src/state/user-state";
import type { TenantEnvelope } from "../../src/tenant";
// The source text, bundled at build time (the Workers runtime has no file system).
import userStateSource from "../../src/state/user-state.ts?raw";

// Step 16: background work with no person behind it runs under its own service identity, with the
// least scope it needs, and the audit log names it (SECURITY.md, section 8), offline.
// STAND-IN: an in-memory audit sink; Neon-pending: the alarm's audit row in the real audit_log,
// and the re-send to a removed member (the events re-check already re-reads membership).

const envelope: TenantEnvelope = { orgId: "serviceOrg1", userId: "serviceUser1", requestId: "req-service-1" };

function memorySink(): { entries: { envelope: TenantEnvelope; entry: AuditEntry }[]; sink: ServiceAuditSink } {
  const entries: { envelope: TenantEnvelope; entry: AuditEntry }[] = [];
  return { entries, sink: async (e, entry) => void entries.push({ envelope: e, entry }) };
}

describe("the alarm's service identity", () => {
  it("may run only its two operations", () => {
    expect(USER_STATE_ALARM.id).toBe("service:user-state-alarm");
    expect([...USER_STATE_ALARM.may].sort()).toEqual(["alarm/recheck_events", "alarm/reconcile_import"]);
  });

  it("an allowed operation runs and is recorded with the service as the actor, never the user", async () => {
    const { entries, sink } = memorySink();
    expect(await asService(USER_STATE_ALARM, "alarm/reconcile_import", envelope, sink, async () => 7)).toBe(7);
    expect(entries).toEqual([{ envelope, entry: { orgId: "serviceOrg1", actorId: "service:user-state-alarm", operation: "alarm/reconcile_import", outcome: "ok" } }]);
  });

  it("an operation outside its list is refused, recorded as refused:scope, and never runs", async () => {
    const { entries, sink } = memorySink();
    const work = vi.fn(async () => "ran");
    await expect(asService(USER_STATE_ALARM, "remove_member", envelope, sink, work)).rejects.toBeInstanceOf(ServiceNotAllowed);
    await expect(asService(USER_STATE_ALARM, "alarm/send_payment", envelope, sink, work)).rejects.toBeInstanceOf(ServiceNotAllowed);
    expect(work).not.toHaveBeenCalled();
    expect(entries.map((e) => [e.entry.operation, e.entry.outcome])).toEqual([
      ["remove_member", "refused:scope"],
      ["alarm/send_payment", "refused:scope"],
    ]);
  });

  it("a failure is recorded as error:exception and still reaches the caller (so the alarm retries)", async () => {
    const { entries, sink } = memorySink();
    await expect(asService(USER_STATE_ALARM, "alarm/recheck_events", envelope, sink, async () => Promise.reject(new TypeError("boom")))).rejects.toThrow("boom");
    expect(entries.map((e) => e.entry.outcome)).toEqual(["error:exception"]);
  });

  it("a failed audit write never stops the work, and logs only a code", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failing: ServiceAuditSink = async () => Promise.reject(Object.assign(new Error("postgres://user:pw@host/db"), { code: "ECONNREFUSED" }));
      expect(await asService(USER_STATE_ALARM, "alarm/reconcile_import", envelope, failing, async () => "done")).toBe("done");
      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).toContain("ECONNREFUSED");
      expect(logged).not.toContain("postgres://");
    } finally {
      spy.mockRestore();
    }
  });

  it("a bad company ID in an envelope is never written", async () => {
    const { entries, sink } = memorySink();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await asService(USER_STATE_ALARM, "alarm/reconcile_import", { ...envelope, orgId: "org:with:colons" }, sink, async () => undefined);
    } finally {
      spy.mockRestore();
    }
    expect(entries).toEqual([]);
  });
});

describe("the alarm runs its work as that identity", () => {
  it("both alarm jobs go through asService (source check)", () => {
    const source = userStateSource;
    expect(source).toMatch(/asService\(USER_STATE_ALARM, "alarm\/reconcile_import"[^]*reconcileImport\(/);
    expect(source).toMatch(/asService\(USER_STATE_ALARM, "alarm\/recheck_events"[^]*recheckEvents\(/);
    expect(source.match(/reconcileImport\(/g)).toHaveLength(1);
    expect(source.match(/recheckEvents\(/g)).toHaveLength(1);
  });

  it("offline, a due import's reconciliation fails (no database), is retried, and the alarm does not throw", async () => {
    const who = { orgId: "serviceOrg2", userId: "serviceUser2", requestId: "req-service-2" };
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await userStateFor(who).watchImport("11111111-1111-4111-8111-111111111111", who, Date.now() - 1_000);
      expect(await runDurableObjectAlarm(userStateFor(who))).toBe(true);
      expect(Object.keys(await userStateFor(who).watches())).toEqual(["11111111-1111-4111-8111-111111111111"]);
    } finally {
      spy.mockRestore();
    }
  });
});
