// Splitting a policy document into passages (step 08): one passage per rule, each with the line
// number it has in the document, so every answer can cite exactly where it came from.
//
// A document is plain text, one rule per line, for example:
//   line 1  # Harbor Wholesale discount policy     <- a heading: the title, not a passage
//   line 2                                         <- blank: skipped
//   line 3  1. A sales rep may give up to 15% ...  <- passage, cited as line 3

/** Limits that keep a document, and the work to embed it, small. */
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_PASSAGES = 60;
export const MAX_PASSAGE_CHARS = 1_000;
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface Passage {
  readonly line: number;
  readonly content: string;
}

export interface SplitDocument {
  /** The first heading ("# ..."), if the document has one. */
  readonly heading: string | null;
  readonly passages: Passage[];
}

/** A problem with the document itself, reported to the caller as a clear, fixable error. */
export class DocumentError extends Error {}

export function splitDocument(text: string): SplitDocument {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new DocumentError(`The document has ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`);
  }
  let heading: string | null = null;
  const passages: Passage[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const content = raw.trim();
    if (content === "") return;
    if (content.startsWith("#")) {
      heading ??= content.replace(/^#+\s*/, "").trim() || null;
      return;
    }
    if (content.length > MAX_PASSAGE_CHARS) {
      throw new DocumentError(`Line ${index + 1} has ${content.length} characters; one rule may have at most ${MAX_PASSAGE_CHARS}. Split it into shorter rules.`);
    }
    passages.push({ line: index + 1, content });
  });
  if (passages.length === 0) throw new DocumentError("The document has no rules: write one rule per line.");
  if (passages.length > MAX_PASSAGES) {
    throw new DocumentError(`The document has ${passages.length} rules; the limit is ${MAX_PASSAGES}. Split it into smaller documents.`);
  }
  return { heading, passages };
}
