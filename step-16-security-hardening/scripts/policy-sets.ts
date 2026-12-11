// The sample policy documents in policies/<set>/<document_id>.md, split exactly as the Worker
// splits a document an admin adds (src/search/passages.ts). Shared by `npm run embed`, the
// retrieval eval and the tests.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DOCUMENT_ID, splitDocument, type Passage } from "../src/search/passages.ts";

export const POLICIES_DIR = join(import.meta.dirname, "..", "policies");
const SET_NAME = /^[a-z0-9-]{1,32}$/;

export interface PolicyDocument {
  readonly documentId: string;
  readonly title: string;
  readonly passages: readonly Passage[];
}

export function policySets(): string[] {
  return readdirSync(POLICIES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SET_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function loadPolicySet(set: string): PolicyDocument[] {
  if (!SET_NAME.test(set)) throw new Error(`Bad policy set name "${set}".`);
  const dir = join(POLICIES_DIR, set);
  const files = readdirSync(dir).filter((file) => file.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`policies/${set} has no .md documents.`);
  return files.map((file) => {
    const documentId = file.slice(0, -".md".length);
    if (!DOCUMENT_ID.test(documentId)) throw new Error(`Bad document file name "${file}": use a lowercase slug.`);
    const { heading, passages } = splitDocument(readFileSync(join(dir, file), "utf8"));
    return { documentId, title: heading ?? documentId, passages };
  });
}
