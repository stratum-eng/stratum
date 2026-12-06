/**
 * Section A of docs/design/REVIEW_CHECKLIST.md: mechanical checks on the lines
 * a change adds to rendered UI. Pure, so tests/ui-review.test.ts can run it on
 * fixtures; scripts/ui-review-check.ts feeds it a real git diff.
 *
 * A blocking rule breaks docs/design/DESIGN.md outright. A candidate flags a
 * line a person (or the review agent) has to look at, because the same text is
 * sometimes fine.
 */

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

export interface Rule {
  id: string;
  blocking: boolean;
  what: string;
  pattern: RegExp;
  /** A line that also matches this is not a finding. */
  unless?: RegExp;
  /** Words blanked out before matching, so they never count toward the pattern. */
  ignoreWords?: RegExp;
  /** Files this rule does not apply to (the one place a thing is allowed). */
  skipFiles?: RegExp;
}

export interface Finding {
  id: string;
  blocking: boolean;
  what: string;
  file: string;
  line: number;
  text: string;
}

/** Every file that renders HTML or styles it (AGENTS.md, "Design rules"). */
export const UI_PATHSPECS = [
  "src/ui/**",
  "src/routes/*.tsx",
  "src/middleware/*.tsx",
  "website/src/**",
  ":(exclude)website/src/content/docs/**",
  ":(exclude)website/src/styles/header.css",
];

/**
 * A line that must break A1 to A4 on purpose (a computed width, a token
 * definition) says why in a comment on the same line.
 */
export const EXCEPTION_MARKER = "design-exception:";

/**
 * Splits one line into the code a rule checks and the text of its comments. Strings
 * are kept as code, so "//" or "/*" inside one hides nothing. "//" opens a comment
 * only at the start of the line or after whitespace, so "https://" in JSX text stays
 * code. A comment left open runs to the end of the line. Every guess this makes
 * keeps more text as code, which can only add a finding that a person then clears.
 */
function splitLine(text: string): { code: string; comments: string } {
  let code = "";
  let comments = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
      code += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (text.startsWith("{/*", i) || text.startsWith("/*", i)) {
      const jsx = ch === "{";
      const close = text.indexOf(jsx ? "*/}" : "*/", i + (jsx ? 3 : 2));
      const stop = close === -1 ? text.length : close + (jsx ? 3 : 2);
      comments += `${text.slice(i, stop)} `;
      i = stop;
      continue;
    }
    if (text.startsWith("//", i) && (i === 0 || /\s/.test(text.charAt(i - 1)))) {
      comments += text.slice(i);
      break;
    }
    code += ch;
    i += 1;
  }
  return { code, comments };
}

// A block comment's continuation line starts with "*". A line holding "{", "}" or ";"
// is code even so (the universal selector: "* .foo { ... }").
function isCommentContinuation(text: string): boolean {
  return /^\s*\*(?!\/)/.test(text) && !/[{};]/.test(text);
}

export const RULES: readonly Rule[] = [
  {
    id: "A1",
    blocking: true,
    what: "raw color: use a color token",
    // A hex color in a color-bearing CSS property or SVG paint attribute. A bare "#495"
    // in prose is an issue number, and "#add" in an href or url(#fade) is an anchor.
    pattern:
      /\b(color|background(-[a-z]+)*|border(-[a-z]+)*|outline(-color)?|fill|stroke|stop-color|(box|text)-shadow|caret-color|accent-color|column-rule(-color)?|text-decoration(-color)?)\s*:[^;}]*?(^|[\s:,]|(?<!url)\()#[0-9a-f]{3,8}(?![\w-])|\b(fill|stroke|stop-color|color)=["']#[0-9a-f]{3,8}["']|\b(rgba?|hsla?)\(/i,
    unless: /^\s*--[a-z0-9-]+\s*:/,
  },
  {
    id: "A2",
    blocking: true,
    what: "font size off the scale: use var(--text-*)",
    pattern: /font-size\s*:\s*[0-9.]+(px|rem|em)\b/,
  },
  {
    id: "A3",
    blocking: true,
    what: "spacing off the scale: use var(--space-*)",
    pattern:
      /\b(margin|padding|gap|row-gap|column-gap)[a-z-]*\s*:[^;}]*?(?<![\w.]|\w-)(0?\.\d*[1-9]\d*|[1-9][\d.]*)(px|rem|em)\b/,
  },
  {
    id: "A4",
    blocking: true,
    what: "inline style: use a class from the stylesheet (src/ui/css/)",
    pattern: /\bstyle\s*=\s*(\{|["'])/,
  },
  {
    id: "A5",
    blocking: true,
    what: "uppercase or letter-spaced label: sentence case only",
    pattern: /text-transform\s*:\s*uppercase|letter-spacing\s*:/,
  },
  {
    id: "A6",
    blocking: true,
    what: "focus outline removed",
    pattern: /outline\s*:\s*(none|0)(?![.\d])/,
  },
  {
    id: "A7",
    blocking: false,
    what: "new <select>: a choice that navigates is a <details> menu of links",
    pattern: /^\s*<select[\s>]/,
  },
  {
    id: "A8",
    blocking: false,
    what: "raw enum or id rendered: use a label from src/ui/format.ts or change-status.ts",
    // Only as text content: an id in a key, href or value attribute is fine.
    pattern:
      />\s*\{[\w.?]*\.(status|type|state|kind|role|evaluator|evaluatorType|evaluator_type|id)\}|\{[\w.?]*\.(status|type|state|kind|role|evaluator|evaluatorType|evaluator_type|id)\}\s*</,
  },
  {
    id: "A9",
    blocking: true,
    what: "locale date formatting: use the formatters in src/ui/format.ts",
    pattern: /toLocale(Date|Time)?String\(/,
  },
  {
    id: "A10",
    blocking: false,
    what: "hand-built date: use <Timestamp>, <AbsoluteTime> or <ClockTime>",
    pattern: /<time[\s>]|\bago[`"]|toISOString\(\)\.(slice|substring|split)\(/,
    skipFiles: /^src\/ui\/(format\.ts|components\/timestamp\.tsx)$/,
  },
  {
    id: "A11",
    blocking: false,
    what: "internal id shown: name the object; ids are secondary meta only",
    pattern: /\b(chg|iss|usr|wks|prj)_(\$\{|[0-9a-f]{6})/,
  },
  {
    id: "A12",
    blocking: true,
    what: "<style> element in JSX: Hono escapes its text; use the stylesheet (src/ui/css/)",
    pattern: /<style[\s>]/,
  },
  {
    id: "A13",
    blocking: false,
    what: "table without table-stack: one with more than two columns must stack on phones",
    pattern: /<table[\s>]/,
    unless: /table-stack/,
  },
  {
    id: "A14",
    blocking: false,
    what: "Title Case or an exclamation mark in UI copy: sentence case, no exclamation marks",
    pattern: />\s*([A-Z][a-z]+\s+){1,4}[A-Z][a-z]+\s*<|>[^<>{}]*[a-z]!\s*</,
    // A product name is capitalized in sentence case too; it is blanked, not a waiver.
    ignoreWords: /\b(Stratum|GitHub|GitLab|Cloudflare|Workers|Markdown|PostHog|JetBrains)\b/g,
  },
  {
    id: "A15",
    blocking: true,
    what: "button variant outside the system: primary, secondary, danger or btn-link",
    // In markup: the old .btn-info and .btn-success rules still exist for old pages.
    pattern: /\bclass(Name)?=[^>]*\bbtn-(info|success|ghost)(?![\w-])/,
  },
  {
    id: "A16",
    blocking: true,
    what: "filler copy (DESIGN.md anti-slop list)",
    pattern: /\b(Oops|Simply|Seamless(ly)?|Supercharge|Effortless(ly)?|Next-gen|Unlock)\b/,
  },
];

/** Rules A1 to A4 accept the exception marker; the rest never do. */
const EXCEPTABLE = new Set(["A1", "A2", "A3", "A4"]);

export function checkAddedLines(lines: readonly AddedLine[]): Finding[] {
  const findings: Finding[] = [];
  for (const rule of RULES) {
    for (const added of lines) {
      if (isCommentContinuation(added.text)) continue;
      const { code, comments } = splitLine(added.text);
      if (code.trim() === "") continue;
      if (rule.skipFiles?.test(added.file)) continue;
      if (EXCEPTABLE.has(rule.id) && comments.includes(EXCEPTION_MARKER)) continue;
      const checked = rule.ignoreWords ? code.replace(rule.ignoreWords, "x") : code;
      if (!rule.pattern.test(checked)) continue;
      if (rule.unless?.test(checked)) continue;
      findings.push({
        id: rule.id,
        blocking: rule.blocking,
        what: rule.what,
        file: added.file,
        line: added.line,
        text: added.text.trim().slice(0, 160),
      });
    }
  }
  return findings;
}

/**
 * A17: a page file the change adds must be rendered by the accessibility
 * sweep (tests/a11y-sweep.test.tsx reads tests/helpers/ui-page-sweep.tsx).
 * Each new page has to be imported there: editing the sweep for one page
 * doesn't cover another. `sweepSource` is the sweep file at the head of the
 * change, or null when it can't be read.
 */
export function checkNewPages(
  addedFiles: readonly string[],
  sweepSource: string | null,
): Finding[] {
  return addedFiles
    .filter((file) => /^src\/ui\/pages\/[^/]+\.tsx$/.test(file))
    .filter((file) => {
      // Covered only by an import of the page's module, not by its path in a comment.
      const module = file.replace(/\.tsx$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const imported = new RegExp(`^\\s*import\\b[^;]*?from\\s+["'](\\.\\./)+${module}["']`, "m");
      return !imported.test(sweepSource ?? "");
    })
    .map((file) => ({
      id: "A17",
      blocking: true,
      what: "new page not imported by tests/helpers/ui-page-sweep.tsx",
      file,
      line: 1,
      text: "",
    }));
}

/** Added lines from `git diff -U0`, numbered as in the new file. */
export function parseUnifiedDiff(diff: string): AddedLine[] {
  const lines: AddedLine[] = [];
  let file: string | null = null;
  let next = 0;
  // "+++ " is a file header only between "diff --git" and the file's first hunk:
  // inside a hunk it is an added line that starts with "++ ".
  let inHeader = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHeader = true;
      file = null;
      continue;
    }
    if (inHeader) {
      if (raw.startsWith("+++ ")) file = raw.startsWith("+++ b/") ? raw.slice(6) : null;
      if (!raw.startsWith("@@")) continue;
      inHeader = false;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+") && file !== null) {
      lines.push({ file, line: next, text: raw.slice(1) });
      next++;
    }
  }
  return lines;
}

/** The text of every line `git diff -U0` removes, across all files. */
export function parseRemovedLines(diff: string): string[] {
  const lines: string[] = [];
  let inHeader = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHeader = true;
      continue;
    }
    if (inHeader) {
      if (!raw.startsWith("@@")) continue;
      inHeader = false;
    }
    if (raw.startsWith("-")) lines.push(raw.slice(1));
  }
  return lines;
}

/**
 * Leave out added lines that the same diff removes elsewhere, word for word:
 * those moved, as when a stylesheet is split into modules (SI-58), and the
 * checks are about what a change adds, not about old lines in a new place. Each
 * removed line excuses one added copy, so a line that is moved and also
 * duplicated still has its extra copy checked.
 */
export function dropMovedLines(added: AddedLine[], removed: readonly string[]): AddedLine[] {
  const pool = new Map<string, number>();
  for (const text of removed) pool.set(text, (pool.get(text) ?? 0) + 1);
  return added.filter((line) => {
    const left = pool.get(line.text) ?? 0;
    if (left === 0) return true;
    pool.set(line.text, left - 1);
    return false;
  });
}

export function formatFinding(finding: Finding): string {
  const tag = finding.blocking ? "blocking" : "candidate";
  const where = `${finding.file}:${finding.line}`;
  return finding.text === ""
    ? `[${finding.id}] (${tag}) ${where}  ${finding.what}`
    : `[${finding.id}] (${tag}) ${where}  ${finding.what}\n      ${finding.text}`;
}
