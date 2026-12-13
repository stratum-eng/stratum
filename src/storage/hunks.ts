/**
 * Unified-diff hunks: parsing and strict application, with refusals that
 * point at the line (SI-138).
 *
 * A refusal names the file, the hunk's number and header, the line within the
 * diff the caller sent, what was expected and what was found, and the likely
 * cause where one is clear: a missing context line (the header's counts do
 * not add up), a trailing-whitespace or CRLF difference, a missing or extra
 * "\ No newline at end of file" marker, or context that matches nowhere.
 *
 * Application follows `git apply` without fuzz: a hunk applies only where all
 * of its old lines match, at the position its header gives or, if the file
 * has moved, at the nearest position after the previous hunk where they all
 * match. It never applies against lines it does not quote.
 */

/** One hunk, as sent. */
export interface Hunk {
  /** The `@@ -a,b +c,d @@ …` line, as sent. */
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** The old side's lines (context and removed), without their prefix. */
  oldLines: string[];
  /** The 1-based line in the sent text each old line came from. */
  oldLineNumbers: number[];
  /** The new side's lines (context and added), without their prefix. */
  newLines: string[];
  /** The old side ends without a newline ("\ No newline at end of file"). */
  oldNoNewline: boolean;
  /** The new side ends without a newline. */
  newNoNewline: boolean;
  /** The 1-based line of the header in the sent text. */
  line: number;
}

/** A refusal: where in the sent text, and what to do. */
export class HunkError extends Error {}

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Quote a line for a message: JSON-escaped, cut at 120 characters. */
export function quoteLine(line: string): string {
  const cut = line.length > 120 ? `${line.slice(0, 120)}…` : line;
  return JSON.stringify(cut);
}

/** "path, hunk 2 (@@ -1,3 +1,4 @@)" */
function where(path: string, index: number, hunk: Pick<Hunk, "header">): string {
  const header = hunk.header.length > 80 ? `${hunk.header.slice(0, 80)}…` : hunk.header;
  return `${path}, hunk ${index + 1} (${header})`;
}

/**
 * Parse the hunks in `lines`, starting at `start` (0-based), stopping at the
 * first line that is not part of a hunk once one is complete. `lineOffset` is
 * added to 0-based indexes to give the 1-based line numbers in messages.
 * Returns the hunks and the index of the first line after them.
 */
export function parseHunks(
  path: string,
  lines: readonly string[],
  start: number,
  lineOffset = 1,
): { hunks: Hunk[]; next: number } {
  const hunks: Hunk[] = [];
  let i = start;
  while (i < lines.length && (lines[i] as string).startsWith("@@")) {
    const headerLine = lines[i] as string;
    const match = HEADER.exec(headerLine);
    const index = hunks.length;
    if (!match) {
      throw new HunkError(
        `${path}, hunk ${index + 1}, line ${i + lineOffset} of the diff: ${quoteLine(headerLine)} is not a hunk header; it should read "@@ -<start>,<count> +<start>,<count> @@"`,
      );
    }
    const hunk: Hunk = {
      header: headerLine,
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
      oldLines: [],
      oldLineNumbers: [],
      newLines: [],
      oldNoNewline: false,
      newNoNewline: false,
      line: i + lineOffset,
    };
    i++;
    // The side the last body line belonged to, for a "\" marker after it.
    let last: "both" | "old" | "new" | null = null;
    while (i < lines.length) {
      const line = lines[i] as string;
      const oldDone = hunk.oldLines.length >= hunk.oldCount;
      const newDone = hunk.newLines.length >= hunk.newCount;
      if (line.startsWith("\\")) {
        // "\ No newline at end of file"; other tools word it differently, so
        // only the backslash and a space are required, as `git apply` does.
        if (!line.startsWith("\\ ") || line.length < 12) {
          throw new HunkError(
            `${where(path, index, hunk)}, line ${i + lineOffset} of the diff: ${quoteLine(line)} is not a "\\ No newline at end of file" marker`,
          );
        }
        if (last === null) {
          throw new HunkError(
            `${where(path, index, hunk)}, line ${i + lineOffset} of the diff: a "\\ No newline at end of file" marker must follow a line of the hunk`,
          );
        }
        if (last === "old" || last === "both") hunk.oldNoNewline = true;
        if (last === "new" || last === "both") hunk.newNoNewline = true;
        last = null;
        i++;
        continue;
      }
      if (oldDone && newDone) break;
      // An empty line is an empty context line whose leading space was lost,
      // as `git apply` reads it.
      const kind = line === "" ? " " : line[0];
      if (kind !== " " && kind !== "-" && kind !== "+") break;
      if (
        ((kind === " " || kind === "-") && hunk.oldNoNewline) ||
        ((kind === " " || kind === "+") && hunk.newNoNewline)
      ) {
        throw new HunkError(
          `${where(path, index, hunk)}, line ${i + lineOffset} of the diff: ${quoteLine(line)} follows a "\\ No newline at end of file" marker on the same side, but that marker must follow the last line of the file`,
        );
      }
      const text = line.slice(1);
      if (kind === " " || kind === "-") {
        if (oldDone) {
          throw countError(path, index, hunk, i + lineOffset, "more old lines than");
        }
        hunk.oldLines.push(text);
        hunk.oldLineNumbers.push(i + lineOffset);
      }
      if (kind === " " || kind === "+") {
        if (newDone) {
          throw countError(path, index, hunk, i + lineOffset, "more new lines than");
        }
        hunk.newLines.push(text);
      }
      last = kind === " " ? "both" : kind === "-" ? "old" : "new";
      i++;
    }
    if (hunk.oldLines.length !== hunk.oldCount || hunk.newLines.length !== hunk.newCount) {
      throw countError(path, index, hunk, i + lineOffset, "fewer lines than");
    }
    // A body line straight after a complete hunk means the header's counts
    // are too small, which is as wrong as too large.
    if (i < lines.length) {
      const after = lines[i] as string;
      // "--- " is the next file's header in a plain unified diff, not a body line.
      const body =
        after.startsWith(" ") ||
        after.startsWith("+") ||
        (after.startsWith("-") && !after.startsWith("--- "));
      if (body) throw countError(path, index, hunk, i + lineOffset, "more lines than");
    }
    hunks.push(hunk);
  }
  return { hunks, next: i };
}

function countError(
  path: string,
  index: number,
  hunk: Hunk,
  lineNumber: number,
  what: string,
): HunkError {
  return new HunkError(
    `${where(path, index, hunk)}, line ${lineNumber} of the diff: the hunk has ${what} its header counts (the header says ${hunk.oldCount} old and ${hunk.newCount} new lines; the hunk has ${hunk.oldLines.length} old and ${hunk.newLines.length} new so far). Likely cause: a missing or extra line, most often a dropped context line (an empty line in the file is a context line holding one space). Send the diff exactly as git printed it`,
  );
}

/** A text file as lines, and whether its last line ends with a newline. */
interface TextLines {
  lines: string[];
  eofNewline: boolean;
}

function toLines(text: string): TextLines {
  if (text === "") return { lines: [], eofNewline: true };
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
    return { lines, eofNewline: true };
  }
  return { lines, eofNewline: false };
}

function fromLines({ lines, eofNewline }: TextLines): string {
  if (lines.length === 0) return "";
  return lines.join("\n") + (eofNewline ? "\n" : "");
}

/**
 * Line comparisons one application may spend searching for where hunks
 * apply. A file of many identical lines and a hunk of many identical lines
 * would otherwise cost lines × hunk lines per hunk; this keeps a hostile diff
 * from spending the isolate's CPU.
 */
export const MAX_LINE_COMPARISONS = 20_000_000;

/**
 * The line comparisons left for one request. Callers share one across every
 * file they apply, so the cap is per request, not per file.
 */
export class HunkBudget {
  spent = 0;
  spend(path: string): void {
    this.spent++;
    if (this.spent > MAX_LINE_COMPARISONS) {
      throw new HunkError(
        `${path}: finding where the hunks apply took too long (over ${MAX_LINE_COMPARISONS} line comparisons); send hunks with distinctive context, or split the change`,
      );
    }
  }
}

function matchesAt(
  file: readonly string[],
  at: number,
  want: readonly string[],
  budget: HunkBudget,
  path: string,
): boolean {
  if (at < 0 || at + want.length > file.length) return false;
  for (let k = 0; k < want.length; k++) {
    budget.spend(path);
    if (file[at + k] !== want[k]) return false;
  }
  return true;
}

/** Why a hunk's old lines differ from the file at `at`, in words. */
function diagnose(
  path: string,
  index: number,
  hunk: Hunk,
  file: TextLines,
  at: number,
  anywhere: (want: readonly string[]) => boolean,
): string {
  const place = where(path, index, hunk);
  for (let k = 0; k < hunk.oldLines.length; k++) {
    const expected = hunk.oldLines[k] as string;
    const found = file.lines[at + k];
    if (found === expected) continue;
    const lineNumber = hunk.oldLineNumbers[k];
    if (found === undefined) {
      return `${place} does not apply. Line ${lineNumber} of the diff expects ${quoteLine(expected)} at line ${at + k + 1} of the file, but the file ends at line ${file.lines.length}. Likely cause: the file is shorter than when the diff was made; re-read it and diff again`;
    }
    let cause: string;
    if (expected.replace(/\r$/, "") === found.replace(/\r$/, "")) {
      cause = "a CRLF line-ending difference (one side ends the line with \\r)";
    } else if (expected.replace(/\s+$/, "") === found.replace(/\s+$/, "")) {
      cause = "a trailing-whitespace difference";
    } else if (!anywhere(hunk.oldLines)) {
      cause =
        "the hunk's context matches nowhere in the file: the file has changed since the diff was made, or a line of the hunk was altered. Re-read the file and diff again";
    } else {
      cause =
        "the hunk's lines are elsewhere in the file, but not after the previous hunk; the hunks may be out of order";
    }
    return `${place} does not apply. Line ${lineNumber} of the diff expects ${quoteLine(expected)} at line ${at + k + 1} of the file, but the file has ${quoteLine(found)}. Likely cause: ${cause}`;
  }
  return `${place}: the hunk does not apply. Re-read the file and diff again`;
}

/**
 * Apply `hunks` to `text`, the file as the workspace has it. Throws a
 * HunkError naming the hunk and line on any mismatch; never applies partly.
 */
export function applyHunks(
  path: string,
  text: string,
  hunks: readonly Hunk[],
  budget: HunkBudget = new HunkBudget(),
): string {
  const file = toLines(text);
  const out: string[] = [];
  let cursor = 0;
  let eofNewline = file.eofNewline;
  for (const [index, hunk] of hunks.entries()) {
    // Where the header says the old lines start (0-based). A hunk with no old
    // lines inserts after line oldStart.
    const stated = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    // What the end-of-file newline rules say about placing the hunk at
    // `place`: null when they hold, else why not. They are part of the
    // match, so a place whose context matches but whose end-of-file rules
    // fail does not stop the search from finding a later place that holds.
    const eofProblem = (place: number): string | null => {
      const reachesEnd = place + hunk.oldLines.length === file.lines.length;
      if (hunk.oldNoNewline && !reachesEnd) {
        return `${where(path, index, hunk)}, line ${hunk.oldLineNumbers[hunk.oldLines.length - 1]} of the diff: the hunk marks its last old line "\\ No newline at end of file", but that line is not the last line of the file in the workspace. Re-read the file and diff again`;
      }
      if (hunk.newNoNewline && !reachesEnd) {
        return `${where(path, index, hunk)}: the hunk marks its last new line "\\ No newline at end of file", but the hunk does not reach the end of the file, so that line cannot be the file's last. Re-read the file and diff again`;
      }
      if (reachesEnd && hunk.oldLines.length > 0) {
        if (hunk.oldNoNewline && file.eofNewline) {
          return `${where(path, index, hunk)}, line ${hunk.oldLineNumbers[hunk.oldLines.length - 1]} of the diff: the hunk says the file has no newline at its end ("\\ No newline at end of file"), but the file in the workspace ends with one. Likely cause: an extra marker, or the file changed`;
        }
        if (!hunk.oldNoNewline && !file.eofNewline) {
          return `${where(path, index, hunk)}, line ${hunk.oldLineNumbers[hunk.oldLines.length - 1]} of the diff: the file in the workspace has no newline after its last line, but the hunk lacks the "\\ No newline at end of file" marker after it. Likely cause: the marker was dropped; send the diff exactly as git printed it`;
        }
      }
      return null;
    };
    let at = -1;
    // The first place whose context matched but whose end-of-file rules
    // failed, to explain the refusal if no place holds.
    let eofRefused: string | null = null;
    const fits = (place: number): boolean => {
      if (!matchesAt(file.lines, place, hunk.oldLines, budget, path)) return false;
      const problem = eofProblem(place);
      if (problem === null) return true;
      eofRefused ??= problem;
      return false;
    };
    const maxStart = file.lines.length - hunk.oldLines.length;
    // Held inside the file, so a header naming line 10^9 costs nothing extra.
    const preferred = Math.min(Math.max(stated, cursor), Math.max(maxStart, cursor));
    for (let offset = 0; ; offset++) {
      budget.spend(path);
      const down = preferred + offset;
      const up = preferred - offset;
      if (down > maxStart && up < cursor) break;
      if (down >= cursor && down <= maxStart && fits(down)) {
        at = down;
        break;
      }
      if (offset > 0 && up >= cursor && up <= maxStart && fits(up)) {
        at = up;
        break;
      }
    }
    if (at < 0) {
      if (eofRefused !== null) throw new HunkError(eofRefused);
      const clamp = Math.min(preferred, Math.max(file.lines.length - 1, 0));
      throw new HunkError(
        diagnose(path, index, hunk, file, clamp, (want) => {
          for (let p = 0; p + want.length <= file.lines.length; p++) {
            if (matchesAt(file.lines, p, want, budget, path)) return true;
          }
          return false;
        }),
      );
    }
    const end = at + hunk.oldLines.length;
    const reachesEnd = end === file.lines.length;
    for (let k = cursor; k < at; k++) out.push(file.lines[k] as string);
    for (const line of hunk.newLines) out.push(line);
    cursor = end;
    if (reachesEnd) eofNewline = !hunk.newNoNewline;
  }
  for (let k = cursor; k < file.lines.length; k++) out.push(file.lines[k] as string);
  return fromLines({ lines: out, eofNewline });
}
