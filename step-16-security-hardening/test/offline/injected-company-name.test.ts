import { describe, expect, it } from "vitest";
import type { CompanyRole, MembershipLookup } from "../../src/auth/config";
import { SHARED_PLACEMENT, resolveTenant, tenantKey, tenantObjectName, type PlacementLookup } from "../../src/tenant";

// Step 16 (SECURITY.md section 5): an injected company NAME never changes the tenant. The company
// comes only from the verified token's org_id claim; a name (in another claim, in an id-shaped
// field, or built into a key) is never looked up and never widens access. No database: the
// membership and placement lookups are fakes that record what they were asked.
// The end-to-end version (real tokens, real Neon) is in test/tenancy/cross-tenant.test.ts.

const OWN = "orgAttacker1";
const VICTIM = "orgVictim22";
const VICTIM_NAME = "Victim Trading Co";

/** Lookups that know one membership (the attacker in OWN) and record every company they are asked about. */
function recordingLookups(): { memberships: MembershipLookup; placements: PlacementLookup; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    memberships: {
      async roleIn(userId: string, orgId: string): Promise<CompanyRole | null> {
        asked.push(`role:${orgId}`);
        return userId === "userAttacker" && orgId === OWN ? "admin" : null;
      },
    },
    placements: {
      async placementOf(orgId: string) {
        asked.push(`placement:${orgId}`);
        return SHARED_PLACEMENT;
      },
    },
  };
}

describe("an injected company name never changes the tenant", () => {
  it("extra claims naming another company are ignored: only org_id is looked up", async () => {
    const lookups = recordingLookups();
    const claims = {
      sub: "userAttacker",
      org_id: OWN,
      // A forged or confused token could carry any of these; none is read.
      org_name: VICTIM_NAME,
      organization: VICTIM,
      company: VICTIM_NAME,
      active_organization_id: VICTIM,
      tenant: VICTIM,
    };
    const tenant = await resolveTenant(claims, lookups.memberships, lookups.placements, "req-1");
    expect(tenant).toMatchObject({ orgId: OWN, userId: "userAttacker", role: "admin" });
    expect(lookups.asked).toEqual([`role:${OWN}`, `placement:${OWN}`]);
  });

  it("a company name, or a name with an id smuggled in, in place of org_id is refused before any lookup", async () => {
    for (const orgId of [VICTIM_NAME, `${OWN}:org:${VICTIM}`, `${OWN} ${VICTIM}`, `${VICTIM}\n`, "", "x".repeat(65)]) {
      const lookups = recordingLookups();
      expect(await resolveTenant({ sub: "userAttacker", org_id: orgId }, lookups.memberships, lookups.placements)).toBeNull();
      expect({ orgId, asked: lookups.asked }).toEqual({ orgId, asked: [] });
    }
  });

  it("naming the victim's real id in org_id grants nothing to a non-member", async () => {
    const lookups = recordingLookups();
    expect(await resolveTenant({ sub: "userAttacker", org_id: VICTIM, org_name: VICTIM_NAME }, lookups.memberships, lookups.placements)).toBeNull();
    // Membership is checked first; the victim's placement is never even read.
    expect(lookups.asked).toEqual([`role:${VICTIM}`]);
  });

  it("a company name can't be built into a key or Durable Object name to reach another company's entries", () => {
    const own = { orgId: OWN, userId: "userAttacker" };
    expect(() => tenantKey(own, VICTIM_NAME)).toThrow(/unsafe key part/);
    expect(() => tenantKey(own, `x:org:${VICTIM}`)).toThrow(/unsafe key part/);
    expect(() => tenantKey({ orgId: VICTIM_NAME }, "settings")).toThrow(/unsafe company id/);
    expect(() => tenantObjectName({ orgId: `${OWN}:org:${VICTIM}`, userId: "userAttacker" })).toThrow(/unsafe id/);
    // Whatever safe part is added, the key stays inside the attacker's own company.
    expect(tenantKey(own, "Victim_Trading_Co")).toBe(`org:${OWN}:Victim_Trading_Co`);
  });
});
