import { PRIVACY_MARKDOWN, TERMS_MARKDOWN } from "./legal-text";

/**
 * The Terms of Service and Privacy Policy pages (SI-261). Their text lives in
 * `docs/legal/terms.md` and `docs/legal/privacy.md`, copied into
 * `./legal-text.ts` by `npm run sync:legal` (a test fails if the two differ),
 * so publishing or changing the text needs no code change.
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
  terms: { markdown: TERMS_MARKDOWN, fallbackTitle: "Terms of Service" },
  privacy: { markdown: PRIVACY_MARKDOWN, fallbackTitle: "Privacy Policy" },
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

/**
 * The version of the Terms of Service in force (SI-262): the terms file's
 * `last_updated` date, or null when it has none. It always comes from the
 * bundled file, never from a request.
 */
export function currentTermsVersion(): string | null {
  return legalDocument("terms").lastUpdated;
}

/**
 * The terms version to record on an account made by a sign-up form, which
 * shows the "By signing up you agree to the Terms" line (SI-262). Undefined
 * while the legal pages are off, or when the terms carry no date, so nothing
 * is recorded then.
 */
export function termsVersionAtSignup(
  env: { LEGAL_PAGES_ENABLED?: string } | undefined,
): string | undefined {
  if (!legalPagesEnabled(env)) return undefined;
  return currentTermsVersion() ?? undefined;
}

/**
 * Whether an account that accepted `accepted` (null: none) should be asked to
 * accept the current terms. Versions are `YYYY-MM-DD` dates, so they compare
 * as strings. False while the legal pages are off, or when the terms carry no
 * date, since there is then no version to record.
 */
export function termsAcceptanceDue(
  env: { LEGAL_PAGES_ENABLED?: string } | undefined,
  accepted: string | null | undefined,
): boolean {
  if (!legalPagesEnabled(env)) return false;
  const current = currentTermsVersion();
  if (current === null) return false;
  return accepted == null || accepted < current;
}

/** Where the terms notice's OK button posts (SI-262). */
export const TERMS_ACCEPT_PATH = "/settings/terms/accept";

/**
 * The page to go back to after the terms notice's OK: a path on this site, or
 * `/`. Anything that could leave the site (`//host`, `/\host`, a scheme) or
 * carries control characters is replaced by `/`, so the field cannot be used
 * as an open redirect.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return "/";
  return value;
}
