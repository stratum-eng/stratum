import privacyMarkdown from "../../docs/legal/privacy.md";
import termsMarkdown from "../../docs/legal/terms.md";

/**
 * The Terms of Service and Privacy Policy pages (SI-261). Their text lives in
 * `docs/legal/terms.md` and `docs/legal/privacy.md`, bundled into the Worker as
 * text by the `[[rules]]` entry in wrangler.toml, so publishing or changing the
 * text is a content change with no code change.
 *
 * The pages, and every link to them, are off until `LEGAL_PAGES_ENABLED` is
 * exactly `"true"`: while it is unset the routes answer 404 and nothing links
 * to them, so a placeholder never reaches a reader.
 */

export type LegalPageKey = "terms" | "privacy";

export interface LegalDocument {
  /** The page's heading, from the front matter's `title`. */
  title: string;
  /** `YYYY-MM-DD`, from the front matter's `last_updated`, or null when it has none. */
  lastUpdated: string | null;
  /** The Markdown after the front matter. */
  body: string;
}

export const LEGAL_PATHS: Record<LegalPageKey, string> = {
  terms: "/terms",
  privacy: "/privacy",
};

const SOURCES: Record<LegalPageKey, { markdown: string; fallbackTitle: string }> = {
  terms: { markdown: termsMarkdown, fallbackTitle: "Terms of Service" },
  privacy: { markdown: privacyMarkdown, fallbackTitle: "Privacy Policy" },
};

/** Whether the legal pages and their links are switched on. */
export function legalPagesEnabled(env: { LEGAL_PAGES_ENABLED?: string } | undefined): boolean {
  return env?.LEGAL_PAGES_ENABLED === "true";
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Split a document's front matter from its body. Only flat `key: value` lines
 * are read; quotes around a value are dropped. A file with no front matter is
 * all body.
 */
export function parseLegalDocument(markdown: string, fallbackTitle: string): LegalDocument {
  const match = FRONT_MATTER.exec(markdown);
  const fields: Record<string, string> = {};
  if (match) {
    for (const line of (match[1] as string).split(/\r?\n/)) {
      const field = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      if (!field) continue;
      fields[field[1] as string] = (field[2] as string).trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  const lastUpdated = fields.last_updated ?? "";
  return {
    title: fields.title || fallbackTitle,
    lastUpdated: DATE.test(lastUpdated) ? lastUpdated : null,
    body: match ? markdown.slice(match[0].length) : markdown,
  };
}

export function legalDocument(key: LegalPageKey): LegalDocument {
  const source = SOURCES[key];
  return parseLegalDocument(source.markdown, source.fallbackTitle);
}
