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

/** The path a `--- a/…` / `+++ b/…` header names, or undefined for /dev/null. */
export function headerPath(text: string, prefix: "--- a/" | "+++ b/"): string | undefined {
  return text.startsWith(prefix) ? text.slice(prefix.length) || undefined : undefined;
}

/**
 * The path a `diff --git a/<p> b/<p>` header names when both sides are the
 * same path, which is every header Stratum's own diff writes (it has no
 * renames). Split by length rather than at " b/", which a path may contain.
 */
export function gitHeaderPath(text: string): string | undefined {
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
