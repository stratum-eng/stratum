/**
 * Runs section A of docs/design/REVIEW_CHECKLIST.md on a branch's UI changes.
 *
 *   npm run ui:check                 # origin/main...HEAD
 *   npm run ui:check -- <base> [head]
 *
 * Prints one finding per check hit and exits 1 when any blocking check fires.
 * Candidates are printed for a person (or the review agent) to confirm and do
 * not fail the run. Paste the output into the change description.
 */

import { execFileSync } from "node:child_process";
import process from "node:process";
import {
  UI_PATHSPECS,
  checkAddedLines,
  checkNewPages,
  dropMovedLines,
  formatFinding,
  parseRemovedLines,
  parseUnifiedDiff,
} from "./ui-review.ts";

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function refExists(ref: string): boolean {
  try {
    git("rev-parse", "--verify", "--quiet", ref);
    return true;
  } catch {
    return false;
  }
}

const [baseArg, headArg] = process.argv.slice(2);
const base = baseArg ?? (refExists("origin/main") ? "origin/main" : "main");
const head = headArg ?? "HEAD";
const range = `${base}...${head}`;

const uiFiles = git("diff", "--name-only", "--diff-filter=AMR", range, "--", ...UI_PATHSPECS)
  .split("\n")
  .filter(Boolean);
if (uiFiles.length === 0) {
  console.log(`UI review check: no UI files changed in ${range}`);
  process.exit(0);
}

const uiDiff = git("diff", "-U0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", range, "--", ...UI_PATHSPECS);
// Lines moved within the UI files (a split, a reorder) are not new: check only what is added.
const added = dropMovedLines(parseUnifiedDiff(uiDiff), parseRemovedLines(uiDiff));
const newFiles = git("diff", "--name-only", "--diff-filter=A", range).split("\n").filter(Boolean);
let sweepSource: string | null = null;
try {
  sweepSource = execFileSync("git", ["show", `${head}:tests/helpers/ui-page-sweep.tsx`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
} catch {
  sweepSource = null;
}

const findings = [...checkAddedLines(added), ...checkNewPages(newFiles, sweepSource)];
if (findings.length === 0) {
  console.log(`UI review check: clean (${uiFiles.length} UI files, ${range})`);
  process.exit(0);
}
for (const finding of findings) console.log(formatFinding(finding));
const blocking = findings.filter((f) => f.blocking).length;
console.log(
  `\nUI review check: ${blocking} blocking, ${findings.length - blocking} to confirm (${range})`,
);
process.exit(blocking > 0 ? 1 : 0);
