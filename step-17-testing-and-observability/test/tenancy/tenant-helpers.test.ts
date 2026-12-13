import { describe, expect, it } from "vitest";
import { parseEnvelope, tenantKey, tenantObjectName, toEnvelope, type Tenant } from "../../src/tenant";

// Unit tests for the tenant-scoped helpers every later step uses (KV keys, Durable Object names,
// and the envelope on queue messages, Workflow runs, tasks and events). No database needed.

const a: Tenant = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "req-1" };
const b: Tenant = { orgId: "orgB", userId: "userA", role: "member", tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE", requestId: "req-2" };

describe("tenantKey", () => {
  it("starts every key with the company, so two companies never share an entry", () => {
    expect(tenantKey(a, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(b, "settings")).toBe("org:orgB:settings");
    expect(tenantKey(a, "cache", "report-2026")).toBe("org:orgA:cache:report-2026");
  });

  it("refuses a part that could pose as another company's key (a ':' or empty part)", () => {
    expect(() => tenantKey(a, "x:org:orgB")).toThrow(/unsafe key part/);
    expect(() => tenantKey(a, "")).toThrow(/unsafe key part/);
    expect(() => tenantKey(a)).toThrow(/at least one/);
    expect(() => tenantKey({ orgId: "orgA:x" }, "settings")).toThrow(/unsafe company id/);
  });
});

describe("tenantObjectName", () => {
  it("names per-user state by company and user, and company state by company alone", () => {
    expect(tenantObjectName(a)).toBe("org:orgA:user:userA");
    expect(tenantObjectName(b)).toBe("org:orgB:user:userA");
    expect(tenantObjectName(a, "company")).toBe("org:orgA");
  });

  it("refuses unsafe ids", () => {
    expect(() => tenantObjectName({ orgId: "a:b", userId: "u" })).toThrow();
    expect(() => tenantObjectName({ orgId: "a", userId: "" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request, and nothing else", () => {
    expect(toEnvelope(a)).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });

  it("parses a well-formed envelope and refuses a malformed one", () => {
    expect(parseEnvelope({ orgId: "orgA", userId: "userA", requestId: "r" })).toEqual({ orgId: "orgA", userId: "userA", requestId: "r" });
    expect(() => parseEnvelope({ orgId: "org:A", userId: "userA", requestId: "r" })).toThrow();
    expect(() => parseEnvelope({ userId: "userA", requestId: "r" })).toThrow();
  });
});
