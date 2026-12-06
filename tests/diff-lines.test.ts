import { describe, expect, it } from "vitest";
import {
  classifyDiffLines,
  diffFilePaths,
  diffNewFilePaths,
  gitHeaderPath,
  headerPath,
  numberDiffLines,
  quoteDiffName,
  readQuotedName,
} from "../src/evaluation/diff-lines";

// The position rule GitHub #296 gave the secret scanner, shared by the
// protected-config check and the diff evaluator (Stratum issue #9).

const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " context",
  "--- a removed line",
  "+++ b/an added line",
  "+diff --git a/.stratum/policy.yaml b/.stratum/policy.yaml",
  "diff --git a/new.ts b/new.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/new.ts",
  "@@ -0,0 +1 @@",
  "+x",
].join("\n");

describe("classifyDiffLines", () => {
  it("tells headers from content by position", () => {
    expect(classifyDiffLines(diff).map((line) => line.kind)).toEqual([
      "file",
      "other",
      "old-header",
      "new-header",
      "hunk",
      "context",
      "removed",
      "added",
      "added",
      "file",
      "other",
      "old-header",
      "new-header",
      "hunk",
      "added",
    ]);
  });

  it("reads + lines in a diff with no hunk header as content", () => {
    expect(classifyDiffLines("+a\n+b").map((line) => line.kind)).toEqual(["added", "added"]);
  });
});

describe("diffFilePaths", () => {
  it("names only the files the real headers name", () => {
    expect(diffFilePaths(diff).sort()).toEqual(["new.ts", "src/a.ts"]);
  });

  it("keeps a path that contains ' b/'", () => {
    expect(diffFilePaths("diff --git a/x b/y b/x b/y\n")).toEqual(["x b/y"]);
  });
});

describe("diffNewFilePaths", () => {
  it("lists each file's new side once, not content shaped like a header", () => {
    expect(diffNewFilePaths(diff)).toEqual(["src/a.ts", "new.ts"]);
  });
});

describe("quoted names", () => {
  it("quotes only what git quotes, and reads back every name it writes", () => {
    expect(quoteDiffName("a/src/release notes.md")).toBe("a/src/release notes.md");
    expect(quoteDiffName("a/docs/日本語.md")).toBe("a/docs/日本語.md");
    expect(quoteDiffName("a/x\ny.map")).toBe('"a/x\\ny.map"');
    expect(quoteDiffName('a/say "hi"\\\t\x01\x7f')).toBe('"a/say \\"hi\\"\\\\\\t\\001\\177"');
    for (const name of ["a/x\ny", 'a/q"', "a/b\\s", "a/t\tz\r", "a/\x01\x7f", "a/日本\n語"]) {
      const quoted = quoteDiffName(name);
      expect(quoted).not.toContain("\n");
      expect(readQuotedName(quoted, 0)).toEqual({ name, end: quoted.length });
    }
  });

  it("decodes octal bytes as UTF-8, the way git writes non-ASCII with quotePath on", () => {
    expect(readQuotedName('"a/\\346\\227\\245.md"', 0)?.name).toBe("a/日.md");
  });

  it("refuses malformed or unterminated quoting", () => {
    expect(readQuotedName('"a/x', 0)).toBeUndefined();
    expect(readQuotedName('"a/\\q"', 0)).toBeUndefined();
    expect(readQuotedName('"a/\\8"', 0)).toBeUndefined();
    // Bytes that are not UTF-8 are refused rather than replaced, so two such
    // names cannot read as the same one.
    expect(readQuotedName('"a/\\377.map"', 0)).toBeUndefined();
    expect(readQuotedName('"a/\\376.map"', 0)).toBeUndefined();
  });

  it("reads quoted header names", () => {
    expect(gitHeaderPath('diff --git "a/x\\ny.map" "b/x\\ny.map"')).toBe("x\ny.map");
    expect(gitHeaderPath('diff --git "a/x\\ny.map" "b/other"')).toBeUndefined();
    expect(headerPath('--- "a/x\\ny.map"', "--- a/")).toBe("x\ny.map");
    expect(headerPath('+++ "b/x\\ny.map"', "+++ b/")).toBe("x\ny.map");
    expect(headerPath('+++ "a/x\\ny.map"', "+++ b/")).toBeUndefined();
    expect(headerPath("+++ b/plain.ts", "+++ b/")).toBe("plain.ts");
  });
});

describe("numberDiffLines", () => {
  it("leads added and unchanged lines with their new-file line, removed lines with a tab", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +20,3 @@ function f() {",
      " keep",
      "-old",
      "+new",
      " tail",
      "\\ No newline at end of file",
      "@@ -40 +50,2 @@",
      "+a",
      "++++ looks like a header",
    ].join("\n");
    expect(numberDiffLines(diff).split("\n")).toEqual([
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +20,3 @@ function f() {",
      "20\t keep",
      "\t-old",
      "21\t+new",
      "22\t tail",
      "\\ No newline at end of file",
      "@@ -40 +50,2 @@",
      "50\t+a",
      "51\t++++ looks like a header",
    ]);
  });

  it("starts again at each file and numbers nothing it cannot place", () => {
    const diff = [
      "diff --git a/x b/x",
      "--- a/x",
      "+++ b/x",
      "@@ -1 +1 @@",
      "+one",
      "diff --git a/y b/y",
      "+not in a hunk",
      "@@ broken header @@",
      "+unplaced",
    ].join("\n");
    const out = numberDiffLines(diff).split("\n");
    expect(out[4]).toBe("1\t+one");
    expect(out[6]).toBe("+not in a hunk");
    expect(out[8]).toBe("+unplaced");
  });
});
