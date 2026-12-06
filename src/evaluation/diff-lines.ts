/**
 * Reading a unified diff line by line, telling file headers from file content
 * by POSITION, never by prefix or substring.
 *
 * GitHub #296 found the secret scanner treating any line that started with
 * "+++" as a header: a diff prefixes every added line with "+", so file
 * content beginning with "++" arrives as "+++…" and looks exactly like one.
 * Stratum issue #9 found the same class of bug in the protected-config check,
 * which matched `diff --git a/<path> b/<path>` anywhere in the diff, so a test
 * fixture or a doc containing that text counted as an edit to the file it
 * named. This module is the one rule all three readers share.
 *
 * The rule, from git's structure:
 * - Every content line inside a hunk carries a "+", "-", " " or "\" marker, so
 *   a line that BEGINS with "diff --git " can only be a file header. Text that
 *   merely contains one (an added line holding the string) begins with "+".
 * - "--- " before a file's first hunk can only be the old-file header, and
 *   "+++ " immediately after it the new-file header. The same text anywhere
 *   else is a removed or added line.
 *
 * Anchored on the adjacent header pair rather than on "@@" deliberately: a
 * caller that hands over a diff with no "@@" (or a bare list of "+" lines)
 * still has those lines read as content, not skipped.
 */

export type DiffLineKind =
  /** `diff --git a/… b/…`: starts a file's section. */
  | "file"
  /** `--- a/…` or `--- /dev/null`, before the file's first hunk. */
  | "old-header"
  /** `+++ b/…` or `+++ /dev/null`, right after the old-file header. */
  | "new-header"
  /** `@@ … @@`: starts a hunk. */
  | "hunk"
  | "added"
  | "removed"
  | "context"
  /** Extended headers (`new file mode`, `index …`) and anything unmarked. */
  | "other";

export interface DiffLine {
  kind: DiffLineKind;
  /** The line as it appears in the diff. */
  text: string;
  /** 1-based line number within the diff. */
  lineNumber: number;
}

/** Classify every line of a unified diff. */
export function classifyDiffLines(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let inHunkBody = false;
  let prevWasOldFileHeader = false;

  diff.split("\n").forEach((text, idx) => {
    const lineNumber = idx + 1;
    const push = (kind: DiffLineKind) => out.push({ kind, text, lineNumber });

    if (text.startsWith("diff --git ")) {
      inHunkBody = false;
      prevWasOldFileHeader = false;
      push("file");
      return;
    }
    if (text.startsWith("@@")) {
      inHunkBody = true;
      prevWasOldFileHeader = false;
      push("hunk");
      return;
    }
    // Before any hunk, "--- " can only be the old-file header: content lines
    // carry a "+"/"-"/" " marker and cannot appear here. Inside a hunk it is
    // a removed line whose text starts with "-- ".
    if (!inHunkBody && text.startsWith("--- ")) {
      prevWasOldFileHeader = true;
      push("old-header");
      return;
    }
    const isNewFileHeader = !inHunkBody && prevWasOldFileHeader && text.startsWith("+++ ");
    prevWasOldFileHeader = false;
    if (isNewFileHeader) {
      push("new-header");
      return;
    }
    if (text.startsWith("+")) push("added");
    else if (text.startsWith("-")) push("removed");
    else if (text.startsWith(" ")) push("context");
    else push("other");
  });
  return out;
}

const HUNK_NEW_START = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * The diff with each added and unchanged line led by its line number in the
 * new file and a tab, and each removed line by a tab alone, so a reviewer
 * model can cite a finding's line by reading it rather than by counting from
 * the hunk header (SI-33: candidates found problems but put them on the wrong
 * line). Headers and every other line are left as they are; a line inside a
 * hunk whose header has no readable start is left unnumbered rather than
 * guessed.
 */
export function numberDiffLines(diff: string): string {
  let next: number | null = null;
  return classifyDiffLines(diff)
    .map(({ kind, text }) => {
      if (kind === "hunk") {
        const match = HUNK_NEW_START.exec(text);
        next = match ? Number(match[1]) : null;
        return text;
      }
      if (kind === "file") next = null;
      if ((kind === "added" || kind === "context") && next !== null) {
        const numbered = `${next}\t${text}`;
        next += 1;
        return numbered;
      }
      if (kind === "removed" && next !== null) return `\t${text}`;
      return text;
    })
    .join("\n");
}

/**
 * C escapes git writes inside a quoted path, by the character they stand for.
 * Any other control character is written as a three-digit octal escape.
 */
const C_ESCAPES: Record<string, string> = {
  "\x07": "a",
  "\b": "b",
  "\t": "t",
  "\n": "n",
  "\v": "v",
  "\f": "f",
  "\r": "r",
  '"': '"',
  "\\": "\\",
};

/** Whether git would have to quote `name` in a diff header. */
function needsQuoting(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x22 || code === 0x5c) return true;
  }
  return false;
}

/**
 * A path as a diff header must write it: unchanged, or C-quoted the way git
 * quotes it when it holds a control character, a double quote or a
 * backslash.
 *
 * Without the quotes a line break in a file's name ends the header line, and
 * whatever follows reads as the next line of the diff: a name can then look like
 * contain a `diff --git` header for another file, and the content after it is read as
 * that file's. `git apply` reads the quoted form, so the diff still applies.
 * Non-ASCII is left as it is (git's `core.quotePath=false`), which git also
 * applies.
 *
 * @param name - The header's name with its side prefix, e.g. `a/src/x.ts`.
 */
export function quoteDiffName(name: string): string {
  if (!needsQuoting(name)) return name;
  let out = '"';
  for (const ch of name) {
    const named = C_ESCAPES[ch];
    if (named !== undefined) out += `\\${named}`;
    else if (ch.charCodeAt(0) < 0x20 || ch === "\x7f") {
      out += `\\${ch.charCodeAt(0).toString(8).padStart(3, "0")}`;
    } else out += ch;
  }
  return `${out}"`;
}

const C_UNESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
};

/**
 * Read a C-quoted name starting at `start` (which must be its opening
 * quote). Octal escapes are bytes, decoded as UTF-8 with the rest, which is
 * how git writes a non-ASCII name when `core.quotePath` is on.
 *
 * @returns The name and the index just past its closing quote, or undefined
 *   when the quoting is malformed, never closes, or the bytes are not UTF-8.
 */
export function readQuotedName(
  text: string,
  start: number,
): { name: string; end: number } | undefined {
  if (text[start] !== '"') return undefined;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      // Fatal decoding: replacing invalid bytes with U+FFFD would let two
      // different names read as one. A name that is not UTF-8 reads as no name,
      // which every caller treats as unknown (the planner never skips it).
      // ignoreBOM keeps a leading byte-order mark as part of the name.
      try {
        const name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          new Uint8Array(bytes),
        );
        return { name, end: i + 1 };
      } catch {
        return undefined;
      }
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) return undefined;
      const simple = C_UNESCAPES[next];
      if (simple !== undefined) {
        bytes.push(simple);
        i += 2;
        continue;
      }
      const octal = text.slice(i + 1, i + 4);
      if (!/^[0-3][0-7]{2}$/.test(octal)) return undefined;
      bytes.push(Number.parseInt(octal, 8));
      i += 4;
      continue;
    }
    const codePoint = text.codePointAt(i) as number;
    const char = String.fromCodePoint(codePoint);
    bytes.push(...encoder.encode(char));
    i += char.length;
  }
  return undefined;
}

/**
 * One name of a header (`a/…` or `b/…`, quoted or not) that runs to the end of
 * `text` from `start`, with its side prefix removed.
 */
function sideName(text: string, start: number, side: "a/" | "b/"): string | undefined {
  if (text[start] === '"') {
    const quoted = readQuotedName(text, start);
    if (quoted === undefined || quoted.end !== text.length) return undefined;
    return quoted.name.startsWith(side) ? quoted.name.slice(side.length) || undefined : undefined;
  }
  return text.startsWith(side, start) ? text.slice(start + side.length) || undefined : undefined;
}

/**
 * The path a `--- a/…` / `+++ b/…` header names, or undefined for /dev/null.
 * Reads git's quoted form (`--- "a/x\ny"`) too.
 */
export function headerPath(text: string, prefix: "--- a/" | "+++ b/"): string | undefined {
  const marker = prefix.slice(0, 4);
  if (!text.startsWith(marker)) return undefined;
  return sideName(text, marker.length, prefix.slice(4) as "a/" | "b/");
}

/**
 * The path a `diff --git a/<p> b/<p>` header names when both sides are the
 * same path, which is every header Stratum's own diff writes (it has no
 * renames). Split by length rather than at " b/", which a path may contain.
 */
export function gitHeaderPath(text: string): string | undefined {
  if (text.startsWith('diff --git "')) {
    // Quoted: the a-side name ends at its closing quote, so no length split.
    const first = readQuotedName(text, "diff --git ".length);
    if (first === undefined || !first.name.startsWith("a/") || text[first.end] !== " ") {
      return undefined;
    }
    const a = first.name.slice("a/".length);
    const b = sideName(text, first.end + 1, "b/");
    return a !== "" && a === b ? a : undefined;
  }
  if (!text.startsWith("diff --git a/")) return undefined;
  const rest = text.slice("diff --git a/".length);
  const half = (rest.length - " b/".length) / 2;
  if (!Number.isInteger(half) || half <= 0) return undefined;
  const a = rest.slice(0, half);
  return rest.slice(half) === ` b/${a}` ? a : undefined;
}

/**
 * Every path the diff's real file headers name, on either side: the
 * `diff --git` header and the `---`/`+++` pair. A deleted file is named by its
 * old side and a created one by its new side, so both count as touched.
 */
export function diffFilePaths(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of classifyDiffLines(diff)) {
    const path =
      line.kind === "file"
        ? gitHeaderPath(line.text)
        : line.kind === "old-header"
          ? headerPath(line.text, "--- a/")
          : line.kind === "new-header"
            ? headerPath(line.text, "+++ b/")
            : undefined;
    if (path !== undefined) paths.add(path);
  }
  return [...paths];
}

/** The new-side path of each file the diff adds to or modifies. */
export function diffNewFilePaths(diff: string): string[] {
  const paths: string[] = [];
  for (const line of classifyDiffLines(diff)) {
    if (line.kind !== "new-header") continue;
    const path = headerPath(line.text, "+++ b/");
    if (path !== undefined) paths.push(path);
  }
  return paths;
}
