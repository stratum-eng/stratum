import { describe, expect, it } from "vitest";
import { classifyDiffLines, diffFilePaths, diffNewFilePaths } from "../src/evaluation/diff-lines";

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
