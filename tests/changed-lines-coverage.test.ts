import { describe, expect, it } from "vitest";
import {
  addedLines,
  type CoverageMap,
  checkChangedLines,
  coverageFor,
  type FileCoverage,
  formatLines,
  isMeasured,
  lineHits,
  report,
  unquotePath,
} from "../scripts/changed-lines-coverage";

/** A file's coverage from `[line, hits]` pairs: one statement starting on each line. */
function fileCoverage(path: string, statements: Array<[number, number]>): FileCoverage {
  const statementMap: FileCoverage["statementMap"] = {};
  const s: FileCoverage["s"] = {};
  statements.forEach(([line, hits], index) => {
    statementMap[String(index)] = { start: { line }, end: { line } };
    s[String(index)] = hits;
  });
  return { path, statementMap, s };
}

function coverageOf(...files: FileCoverage[]): CoverageMap {
  const map: CoverageMap = {};
  for (const file of files) map[file.path as string] = file;
  return map;
}

/** A `git diff --unified=0` section for one file gaining `count` lines at `start`. */
function diffFor(path: string, hunks: Array<[number, number]>, from = path): string {
  const lines = [`diff --git a/${from} b/${path}`, `--- a/${from}`, `+++ b/${path}`];
  for (const [start, count] of hunks) {
    lines.push(`@@ -${start},0 +${start},${count} @@`);
    for (let i = 0; i < count; i++) lines.push(`+line ${start + i}`);
  }
  return lines.join("\n");
}

describe("isMeasured", () => {
  it("measures src TypeScript the way vitest.config.ts does", () => {
    expect(isMeasured("src/routes/workspaces.ts")).toBe(true);
    expect(isMeasured("src/index.ts")).toBe(false);
    expect(isMeasured("src/types/env.d.ts")).toBe(false);
    expect(isMeasured("src/util.test.ts")).toBe(false);
    expect(isMeasured("tests/workspaces.test.ts")).toBe(false);
    expect(isMeasured("scripts/check.ts")).toBe(false);
    expect(isMeasured("src/ui/page.tsx")).toBe(false);
  });
});

describe("addedLines", () => {
  it("reads the new side of each hunk, with and without a count", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3 +3 @@",
      "-old",
      "+new",
      "@@ -10,0 +11,3 @@",
      "+x",
      "+y",
      "+z",
    ].join("\n");
    expect(addedLines(diff)).toEqual(new Map([["src/a.ts", [3, 11, 12, 13]]]));
  });

  it("drops a deleted file and a hunk that only removes lines", () => {
    const diff = [
      "diff --git a/src/gone.ts b/src/gone.ts",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,4 +0,0 @@",
      "-a",
      "diff --git a/src/shrunk.ts b/src/shrunk.ts",
      "--- a/src/shrunk.ts",
      "+++ b/src/shrunk.ts",
      "@@ -5,2 +4,0 @@",
      "-b",
      "-c",
    ].join("\n");
    expect(addedLines(diff)).toEqual(new Map());
  });

  it("counts a renamed file under its new path, with only its changed lines", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 90%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -7 +7 @@",
      "-before",
      "+after",
    ].join("\n");
    expect(addedLines(diff)).toEqual(new Map([["src/new.ts", [7]]]));
  });

  it("does not read a hunk header inside an added line as a hunk", () => {
    const diff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,0 +1,1 @@",
      "+// @@ -1,0 +50,9 @@ in a comment",
    ].join("\n");
    expect(addedLines(diff)).toEqual(new Map([["src/a.ts", [1]]]));
  });
});

describe("unquotePath", () => {
  it("leaves a bare path alone", () => {
    expect(unquotePath("b/src/a b.ts")).toBe("b/src/a b.ts");
  });

  it("reads git's quoted form: escapes and octal UTF-8 bytes", () => {
    expect(unquotePath('"b/src/a\\"b.ts"')).toBe('b/src/a"b.ts');
    expect(unquotePath('"b/src/tab\\there.ts"')).toBe("b/src/tab\there.ts");
    expect(unquotePath('"b/src/caf\\303\\251.ts"')).toBe("b/src/café.ts");
  });

  it("counts a quoted path's lines under the plain path", () => {
    const diff = [
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");
    expect(addedLines(diff)).toEqual(new Map([["src/café.ts", [1]]]));
  });
});

describe("lineHits", () => {
  it("keeps the highest count of the statements starting on a line", () => {
    const file = fileCoverage("/r/src/a.ts", [
      [4, 0],
      [4, 2],
      [9, 0],
    ]);
    expect(lineHits(file)).toEqual(
      new Map([
        [4, 2],
        [9, 0],
      ]),
    );
  });

  it("counts a statement with no hit entry as not run", () => {
    const file: FileCoverage = {
      statementMap: { "0": { start: { line: 2 }, end: { line: 3 } } },
      s: {},
    };
    expect(lineHits(file)).toEqual(new Map([[2, 0]]));
  });
});

describe("coverageFor", () => {
  it("finds a file under any root, with either slash", () => {
    const unix = fileCoverage("/home/runner/work/stratum/src/a.ts", [[1, 1]]);
    const windows = fileCoverage("C:\\repo\\src\\b.ts", [[1, 1]]);
    const coverage = coverageOf(unix, windows);
    expect(coverageFor(coverage, "src/a.ts")).toBe(unix);
    expect(coverageFor(coverage, "src/b.ts")).toBe(windows);
    expect(coverageFor(coverage, "src/c.ts")).toBeUndefined();
  });

  it("picks the entry at the repository root when a nested path also matches", () => {
    const nested = fileCoverage("/r/src/vendor/src/a.ts", [[1, 0]]);
    const root = fileCoverage("/r/src/a.ts", [[1, 1]]);
    expect(coverageFor(coverageOf(nested, root), "src/a.ts")).toBe(root);
    expect(coverageFor(coverageOf(root, nested), "src/a.ts")).toBe(root);
  });

  it("does not match a file whose name only ends the same way", () => {
    const coverage = coverageOf(fileCoverage("/r/src/xa.ts", [[1, 1]]));
    expect(coverageFor(coverage, "a.ts")).toBeUndefined();
  });
});

describe("checkChangedLines", () => {
  it("passes when every changed executable line ran", () => {
    const coverage = coverageOf(
      fileCoverage("/r/src/a.ts", [
        [10, 1],
        [11, 3],
        [12, 1],
      ]),
    );
    const result = checkChangedLines(diffFor("src/a.ts", [[10, 3]]), coverage);
    expect(result).toMatchObject({
      covered: 3,
      total: 3,
      percent: 100,
      passed: true,
      missingFiles: [],
    });
    expect(result.uncovered.size).toBe(0);
  });

  it("fails under the threshold and lists the lines no test ran", () => {
    const coverage = coverageOf(
      fileCoverage("/r/src/a.ts", [
        [10, 1],
        [11, 0],
        [12, 0],
        [14, 0],
        [15, 2],
      ]),
    );
    const result = checkChangedLines(diffFor("src/a.ts", [[10, 6]]), coverage);
    expect(result).toMatchObject({ covered: 2, total: 5, percent: 40, passed: false });
    expect(result.uncovered).toEqual(new Map([["src/a.ts", [11, 12, 14]]]));
  });

  it("passes exactly at the threshold", () => {
    const statements: Array<[number, number]> = [1, 2, 3, 4, 5].map((line) => [
      line,
      line === 5 ? 0 : 1,
    ]);
    const coverage = coverageOf(fileCoverage("/r/src/a.ts", statements));
    const result = checkChangedLines(diffFor("src/a.ts", [[1, 5]]), coverage, 80);
    expect(result.percent).toBe(80);
    expect(result.passed).toBe(true);
    expect(checkChangedLines(diffFor("src/a.ts", [[1, 5]]), coverage, 81).passed).toBe(false);
  });

  it("does not count comment, blank or type-only lines", () => {
    // Line 20 starts a statement; 21-23 (a comment and an interface) start none.
    const coverage = coverageOf(fileCoverage("/r/src/a.ts", [[20, 1]]));
    const result = checkChangedLines(diffFor("src/a.ts", [[20, 4]]), coverage);
    expect(result).toMatchObject({ covered: 1, total: 1, percent: 100, passed: true });
  });

  it("passes with nothing to measure when a change adds no executable line", () => {
    const coverage = coverageOf(fileCoverage("/r/src/a.ts", [[1, 0]]));
    const result = checkChangedLines(diffFor("src/a.ts", [[40, 2]]), coverage);
    expect(result).toMatchObject({ covered: 0, total: 0, percent: null, passed: true });
  });

  it("passes when the change touches nothing it measures", () => {
    const diff = [diffFor("src/index.ts", [[1, 3]]), diffFor("src/types/env.d.ts", [[1, 3]])].join(
      "\n",
    );
    const result = checkChangedLines(diff, {});
    expect(result).toMatchObject({ total: 0, percent: null, passed: true, missingFiles: [] });
  });

  it("counts every changed line of a file no test loaded as uncovered", () => {
    const coverage = coverageOf(fileCoverage("/r/src/a.ts", [[1, 1]]));
    const diff = [diffFor("src/a.ts", [[1, 1]]), diffFor("src/never-loaded.ts", [[5, 3]])].join(
      "\n",
    );
    const result = checkChangedLines(diff, coverage);
    expect(result).toMatchObject({ covered: 1, total: 4, percent: 25, passed: false });
    expect(result.missingFiles).toEqual(["src/never-loaded.ts"]);
    expect(result.uncovered).toEqual(new Map([["src/never-loaded.ts", [5, 6, 7]]]));
  });

  it("measures a renamed file's changed lines under its new path", () => {
    const coverage = coverageOf(
      fileCoverage("/r/src/new.ts", [
        [7, 0],
        [8, 1],
      ]),
    );
    const result = checkChangedLines(diffFor("src/new.ts", [[7, 1]], "src/old.ts"), coverage);
    expect(result).toMatchObject({ covered: 0, total: 1, passed: false });
    expect(result.uncovered).toEqual(new Map([["src/new.ts", [7]]]));
  });

  it("lists files in path order", () => {
    const coverage = coverageOf(
      fileCoverage("/r/src/b.ts", [[1, 0]]),
      fileCoverage("/r/src/a.ts", [[1, 0]]),
    );
    const diff = [diffFor("src/b.ts", [[1, 1]]), diffFor("src/a.ts", [[1, 1]])].join("\n");
    expect([...checkChangedLines(diff, coverage).uncovered.keys()]).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });
});

describe("formatLines", () => {
  it("folds consecutive lines into ranges", () => {
    expect(formatLines([3, 5, 6, 7, 9, 10])).toBe("3, 5-7, 9-10");
    expect(formatLines([12])).toBe("12");
    expect(formatLines([])).toBe("");
  });
});

describe("report", () => {
  it("says there was nothing to measure", () => {
    const result = checkChangedLines("", {});
    expect(report(result)).toBe(
      "## Changed-lines coverage\n\nNo changed executable lines under `src/`. Nothing to measure.",
    );
  });

  it("gives the share and the bar when it passes", () => {
    const coverage = coverageOf(fileCoverage("/r/src/a.ts", [[1, 1]]));
    const text = report(checkChangedLines(diffFor("src/a.ts", [[1, 1]]), coverage));
    expect(text).toContain("100.0% of changed lines covered (1 of 1); at least 80% required.");
    expect(text).not.toContain("Uncovered");
  });

  it("names the uncovered lines and unloaded files when it fails", () => {
    const coverage = coverageOf(
      fileCoverage("/r/src/a.ts", [
        [1, 1],
        [2, 0],
        [3, 0],
      ]),
    );
    const diff = [diffFor("src/a.ts", [[1, 3]]), diffFor("src/b.ts", [[4, 1]])].join("\n");
    const text = report(checkChangedLines(diff, coverage), 80);
    expect(text).toContain("**25.0% of changed lines covered (1 of 4); at least 80% required.**");
    expect(text).toContain(
      "No test loaded `src/b.ts`, so every changed line there counts as uncovered.",
    );
    expect(text).toContain("- `src/a.ts`: lines 2-3");
    expect(text).toContain("- `src/b.ts`: lines 4");
  });
});
