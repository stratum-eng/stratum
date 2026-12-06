/**
 * The rules behind `npm run precheck` (Stratum issue #79): the pull-request checks
 * agents most often fail after pushing, run on the working tree before the push.
 *
 * - Docs & Changelog: the same rules as the PR check (`scripts/pr-docs.ts`).
 * - Docs-site mirrors: a change under `docs/user-guide/` or `docs/api/` needs the
 *   regenerated pages, and a change to the app header needs the regenerated site
 *   header. The runner runs the site's own `--check` scripts when these say so.
 * - Secret scan: Stratum's always-on scanner over every added line, so a token-shaped
 *   literal shows up here instead of failing the change's evaluation.
 *
 * Pure (no I/O) so tests/precheck.test.ts can drive it. The runner is
 * scripts/precheck-run.ts.
 */
import type { AddedLine } from "./ui-review.ts";

export interface ChangedFile {
  path: string;
  status: string;
}

/** `git diff --name-status` statuses, in the words `scripts/pr-docs.ts` expects. */
const STATUS_WORDS: Record<string, string> = {
  A: "added",
  C: "added",
  D: "removed",
  M: "modified",
  R: "renamed",
  T: "modified",
};

/**
 * Parse `git diff --name-status -M` output. A rename lists the new path, as the
 * GitHub files API does, since that is the file the change adds.
 */
export function parseNameStatus(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const [code = "", ...paths] = line.split("\t");
    const path = paths[paths.length - 1];
    if (!path) continue;
    files.push({ path, status: STATUS_WORDS[code.charAt(0)] ?? "modified" });
  }
  return files;
}

export interface MirrorChecks {
  /** `website/`'s `check:guides`: the guide and reference pages mirrored from docs/. */
  guides: boolean;
  /** `website/`'s `check:header`: the site header generated from the app's nav CSS. */
  header: boolean;
}

const GUIDE_SOURCES = [/^docs\/user-guide\//, /^docs\/api\//, /^website\/src\/content\/docs\//];
const HEADER_SOURCES = [/^src\/ui\/nav-css\.ts$/, /^website\/src\/styles\/header\.css$/];

export function mirrorChecksNeeded(paths: readonly string[]): MirrorChecks {
  return {
    guides: paths.some((path) => GUIDE_SOURCES.some((pattern) => pattern.test(path))),
    header: paths.some((path) => HEADER_SOURCES.some((pattern) => pattern.test(path))),
  };
}

export interface SecretFinding {
  file: string;
  line: number;
  kind: string;
}

/**
 * Run a line scanner over added lines, keeping each finding's own file and line.
 * `scan` is `scanContentForSecrets` from the evaluator in production; it is passed
 * in so this module stays free of the Worker's imports.
 */
export function findSecrets(
  lines: readonly AddedLine[],
  scan: (files: Array<{ file: string; content: string }>) => string[],
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const added of lines) {
    for (const issue of scan([{ file: added.file, content: added.text }])) {
      findings.push({ file: added.file, line: added.line, kind: issue.split(":")[0] ?? issue });
    }
  }
  return findings;
}

/** Every line of a new, untracked file, as added lines. */
export function wholeFileAsAdded(file: string, content: string): AddedLine[] {
  return content.split("\n").map((text, index) => ({ file, line: index + 1, text }));
}

export interface PrecheckFailure {
  check: string;
  /** What is wrong, in one sentence. */
  problem: string;
  /** What to do about it, in one sentence. */
  fix: string;
}

export function formatReport(failures: readonly PrecheckFailure[], ran: readonly string[]): string {
  if (failures.length === 0) return `precheck: clean (${ran.join(", ")})`;
  const lines = failures.map((f) => `✗ ${f.check}: ${f.problem}\n  Fix: ${f.fix}`);
  return `${lines.join("\n")}\n\nprecheck: ${failures.length} to fix before you push (ran ${ran.join(", ")})`;
}
