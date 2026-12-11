import type { McpServer } from "@modelcontextprotocol/server";
import { takeReadSlotOrThrow } from "../state/rate-limit";
import { SkillsExtension, skillEntry, type Skill, type SkillReadResult, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { forTenant } from "../db/tenant-db";
import type { Tenant } from "../tenant";
import { loadPlaybook, PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./playbook";
import { SHARED_SKILL_FILES } from "./shared-files.generated";
import { safeCode } from "../security/safe-log";

// Skills over MCP (step 10), through the SDK's extension (@modelcontextprotocol/server/ext/skills).
// The SDK answers skills/list and skills/get, serves skill files through resources/read, checks
// every entry (name, description, digests, sizes) and declares the capability. We decide two
// things it cannot:
//   - WHICH skills a caller sees. createServer() builds a fresh server per request and attaches a
//     source bound to that request's tenant, resolved from the verified token. No skill method
//     takes a company: every caller sees the shared skill plus their own company's playbook.
//   - The CACHE SCOPE. The playbook differs per company, so every skills result and every skill
//     file is returned with cacheScope "private" (and ttlMs 0: re-check on every use). A shared
//     cache can then never hand one company's playbook to another.
//
// The extension has no version field: a skill's identity is its URIs and file digests. The
// playbook's SKILL.md is rendered from the company's data, so any change gives new bytes, a new
// SHA-256 digest, and a client that asks the user to approve the changed skill again.

/** Every skill URI starts here: skill://stockroom/<skill>/<file>. */
export const SKILL_BASE_URI = "skill://stockroom/";
export const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

export const skillUri = (skill: string, file = "SKILL.md") => `${SKILL_BASE_URI}${skill}/${file}`;

// The shared skills are the same for everyone, so their entries are built once per Worker copy.
let sharedEntries: Promise<Skill[]> | undefined;
function sharedSkills(): Promise<Skill[]> {
  sharedEntries ??= Promise.all(
    Object.entries(SHARED_SKILL_FILES).map(([name, files]) => skillEntry(name, { ...files }, { baseUri: SKILL_BASE_URI })),
  );
  return sharedEntries;
}

/** The company playbook's files for this tenant, read from Neon under row-level security. */
async function playbookFiles(tenant: Tenant): Promise<{ "SKILL.md": string }> {
  try {
    const playbook = await forTenant(tenant, "read", (db) => loadPlaybook(db, tenant.orgId));
    return { "SKILL.md": renderPlaybookSkill(playbook) };
  } catch (error) {
    // Recoverable, and says nothing about the host, the SQL or the stored text.
    console.error("playbook load failed", { code: safeCode(error) });
    throw new Error("The company playbook could not be loaded just now. Try again in a moment.");
  }
}

/** What a skill file is: Markdown for .md files. */
function asRead(path: string, text: string): SkillReadResult {
  return { text, mimeType: path.endsWith(".md") ? "text/markdown" : "text/plain" };
}

/** The skills one caller may see. `tenant` is the verified caller; nothing here reads input for it. */
export function skillSourceFor(tenant: Tenant): SkillSource {
  // One request = one caller, so the playbook is read at most once per request.
  let playbook: Promise<{ "SKILL.md": string }> | undefined;
  const ownPlaybook = () => (playbook ??= playbookFiles(tenant));
  const playbookEntry = async () => skillEntry(PLAYBOOK_SKILL_NAME, await ownPlaybook(), { baseUri: SKILL_BASE_URI });

  return {
    // Step 16: skills/list, skills/get and skill files each take one read slot (READ_LIMIT).
    async list() {
      await takeReadSlotOrThrow(tenant);
      return { skills: [...(await sharedSkills()), await playbookEntry()] };
    },
    async get(uri) {
      await takeReadSlotOrThrow(tenant);
      if (uri === skillUri(PLAYBOOK_SKILL_NAME)) return playbookEntry();
      return (await sharedSkills()).find((skill) => skill.uri === uri);
    },
    async read(uri) {
      await takeReadSlotOrThrow(tenant);
      if (!uri.startsWith(SKILL_BASE_URI)) return undefined;
      const [skill, ...rest] = uri.slice(SKILL_BASE_URI.length).split("/");
      const path = rest.join("/");
      if (skill === PLAYBOOK_SKILL_NAME) {
        return path === "SKILL.md" ? asRead(path, (await ownPlaybook())["SKILL.md"]) : undefined;
      }
      // Own keys only: a URI naming "constructor" or "__proto__" must not reach Object.prototype.
      const files = skill !== undefined && Object.hasOwn(SHARED_SKILL_FILES, skill) ? SHARED_SKILL_FILES[skill] : undefined;
      const text = files !== undefined && Object.hasOwn(files, path) ? files[path] : undefined;
      return text === undefined ? undefined : asRead(path, text);
    },
  };
}

/** Serves the shared skills and this tenant's playbook on a server built for this request. */
export function registerSkills(server: McpServer, tenant: Tenant): void {
  new SkillsExtension({ source: skillSourceFor(tenant), baseUri: SKILL_BASE_URI, cacheHint: SKILLS_CACHE, strict: true }).attach(server);
}
