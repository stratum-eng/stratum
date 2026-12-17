/**
 * The rules behind the changed-lines coverage check (SI-311): of the `src/`
 * lines a pull request adds or changes, how many did the test run execute?
 *
 * The global floors in vitest.config.ts can pass while a change adds code no
 * test runs. This counts only the lines the change touched, the way Istanbul
 * counts line coverage: a line is executable when a statement starts on it,
 * and covered when one of those statements ran. Comments, blank lines, type
 * declarations and imports that compile away start no statement, so they count
 * neither way.
 *
 * Pure (no I/O) so tests/changed-lines-coverage.test.ts can exercise it
 * directly. The runner is scripts/changed-lines-coverage-check.ts.
 */

/** One file's entry in Istanbul's coverage-final.json, as far as this reads it. */
export interface FileCoverage {
  path?: string;
  statementMap: Record<string, { start: { line: number }; end: { line: number } }>;
  s: Record<string, number>;
}

/** coverage-final.json: file path (absolute, as the test run saw it) to its coverage. */
export type CoverageMap = Record<string, FileCoverage>;

/** Default share of changed executable lines that must be covered, in percent. */
export const DEFAULT_THRESHOLD = 80;

/** Only these files are measured: what vitest.config.ts measures. */
const MEASURED = /^src\/.*\.ts$/;
const NOT_MEASURED: readonly RegExp[] = [/^src\/index\.ts$/, /\.d\.ts$/, /\.test\.tsx?$/];

export function isMeasured(path: string): boolean {
  return MEASURED.test(path) && !NOT_MEASURED.some((pattern) => pattern.test(path));
}

/**
 * A path as git writes it in a diff header. Git wraps a path holding unusual
 * characters in double quotes with C-style escapes (`"b/src/a\"b.ts"`, octal
 * bytes for non-ASCII), and leaves any other path bare.
 */
export function unquotePath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92,
  };
  for (let i = 0; i < body.length; i++) {
    const char = body[i] as string;
    if (char !== "\\") {
      bytes.push(...new TextEncoder().encode(char));
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else if (next in simple) {
      bytes.push(simple[next] as number);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * The lines each file gained or changed, from `git diff --unified=0`: keyed by
 * the path on the new side. A deleted file has no new side and is left out; a
 * renamed file counts under its new path, with only its changed lines.
 */
export function addedLines(diff: string): Map<string, number[]> {
  const files = new Map<string, number[]>();
  let current: number[] | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = unquotePath(line.slice(4).trim());
      if (target === "/dev/null") {
        current = null;
        continue;
      }
      const path = target.startsWith("b/") ? target.slice(2) : target;
      current = files.get(path) ?? [];
      files.set(path, current);
      continue;
    }
    if (current === null || !line.startsWith("@@")) continue;
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let offset = 0; offset < count; offset++) current.push(start + offset);
  }
  for (const [path, lines] of files) {
    if (lines.length === 0) files.delete(path);
  }
  return files;
}

/**
 * Hit count per executable line, as Istanbul computes line coverage: each
 * statement counts on the line it starts on, and a line keeps its highest count.
 */
export function lineHits(file: FileCoverage): Map<number, number> {
  const hits = new Map<number, number>();
  for (const [id, location] of Object.entries(file.statementMap)) {
    const line = location.start.line;
    const count = file.s[id] ?? 0;
    hits.set(line, Math.max(hits.get(line) ?? 0, count));
  }
  return hits;
}

/**
 * The coverage entry for a repository-relative path, whatever root the run
 * used. When more than one entry ends with the path (`/r/src/a.ts` and
 * `/r/src/vendor/src/a.ts` both end with `src/a.ts`), the shortest is the one
 * at the repository root, so it wins whatever order the report lists them in.
 */
export function coverageFor(coverage: CoverageMap, path: string): FileCoverage | undefined {
  const suffix = `/${path}`;
  let best: { length: number; file: FileCoverage } | undefined;
  for (const [key, file] of Object.entries(coverage)) {
    const normalized = key.replace(/\\/g, "/");
    if (normalized !== path && !normalized.endsWith(suffix)) continue;
    if (best === undefined || normalized.length < best.length)
      best = { length: normalized.length, file };
  }
  return best?.file;
}

export interface ChangedLinesResult {
  /** Changed executable lines the run executed. */
  covered: number;
  /** Changed executable lines in all. */
  total: number;
  /** Covered share in percent, or null with no changed executable line. */
  percent: number | null;
  passed: boolean;
  /** The changed executable lines no test ran, by file, in order. */
  uncovered: Map<string, number[]>;
  /** Measured files the change touched that the run has no coverage for at all. */
  missingFiles: string[];
}

/**
 * Compare a change's added lines with a test run's coverage. A measured file
 * the run never loaded counts every changed line as uncovered: no test even
 * imported it. That file's lines can't be told executable or not, so all of
 * them count, and the file is named in `missingFiles`.
 */
export function checkChangedLines(
  diff: string,
  coverage: CoverageMap,
  threshold = DEFAULT_THRESHOLD,
): ChangedLinesResult {
  let covered = 0;
  let total = 0;
  const uncovered = new Map<string, number[]>();
  const missingFiles: string[] = [];
  const files = [...addedLines(diff)].filter(([path]) => isMeasured(path));
  files.sort(([a], [b]) => a.localeCompare(b));
  for (const [path, lines] of files) {
    const file = coverageFor(coverage, path);
    if (file === undefined) {
      missingFiles.push(path);
      total += lines.length;
      uncovered.set(path, [...lines]);
      continue;
    }
    const hits = lineHits(file);
    const missed: number[] = [];
    for (const line of lines) {
      const count = hits.get(line);
      if (count === undefined) continue;
      total++;
      if (count > 0) covered++;
      else missed.push(line);
    }
    if (missed.length > 0) uncovered.set(path, missed);
  }
  const percent = total === 0 ? null : (covered / total) * 100;
  return {
    covered,
    total,
    percent,
    passed: percent === null || percent >= threshold,
    uncovered,
    missingFiles,
  };
}

/** `12, 14-16`: a file's lines, with consecutive lines folded into ranges. */
export function formatLines(lines: readonly number[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const start = lines[i] as number;
    let end = start;
    while (i + 1 < lines.length && lines[i + 1] === end + 1) {
      i++;
      end = lines[i] as number;
    }
    out.push(end === start ? `${start}` : `${start}-${end}`);
    i++;
  }
  return out.join(", ");
}

/** The check's report, in Markdown, for the job log and its step summary. */
export function report(result: ChangedLinesResult, threshold = DEFAULT_THRESHOLD): string {
  const lines = ["## Changed-lines coverage", ""];
  if (result.percent === null) {
    lines.push("No changed executable lines under `src/`. Nothing to measure.");
    return lines.join("\n");
  }
  const share = `${result.percent.toFixed(1)}%`;
  lines.push(
    result.passed
      ? `${share} of changed lines covered (${result.covered} of ${result.total}); at least ${threshold}% required.`
      : `**${share} of changed lines covered (${result.covered} of ${result.total}); at least ${threshold}% required.** Add tests that run the lines below.`,
  );
  if (result.missingFiles.length > 0) {
    lines.push(
      "",
      `No test loaded ${result.missingFiles.map((path) => `\`${path}\``).join(", ")}, so every changed line there counts as uncovered.`,
    );
  }
  if (result.uncovered.size > 0) {
    lines.push("", "Uncovered changed lines:", "");
    for (const [path, missed] of result.uncovered) {
      lines.push(`- \`${path}\`: lines ${formatLines(missed)}`);
    }
  }
  return lines.join("\n");
}
