import { env } from "cloudflare:workers";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { createAuth } from "./config";
import { d1Memberships, listCompanyMembers } from "./memberships";

// Built once per Worker copy. It keeps no request data: every request reads its user,
// session and company from D1.
if (!env.BETTER_AUTH_SECRET) {
  throw new Error("BETTER_AUTH_SECRET is not set. Put it in .dev.vars locally, or use wrangler secret put.");
}

export const memberships = d1Memberships(env.DB);

/** One company's members, for the admin-only list_company_members tool. */
export const companyMembers = (orgId: string) => listCompanyMembers(env.DB, orgId);

export const auth = createAuth({
  database: env.DB,
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  memberships,
  fetchClientMetadataResource,
  rateLimit: env.AUTH_RATE_LIMIT !== "off",
});
