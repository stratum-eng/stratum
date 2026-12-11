import { describe, expect, it } from "vitest";
import {
  buildCommitPayload,
  changeVerdict,
  hunksOnly,
  parseNameStatus,
  unexpectedPaths,
} from "../scripts/release-stratum";

describe("release as a Stratum change (SI-93)", () => {
  it("parses name-status output into additions, edits and deletions", () => {
    expect(
      parseNameStatus("M\0CHANGELOG.md\0D\0changelog.d/si-1.md\0A\0changelog.d/new.md\0"),
    ).toEqual([
      { status: "M", path: "CHANGELOG.md" },
      { status: "D", path: "changelog.d/si-1.md" },
      { status: "A", path: "changelog.d/new.md" },
    ]);
  });

  it("refuses a rename, copy or type change rather than guessing", () => {
    expect(() => parseNameStatus("R100\0a\0")).toThrow("unexpected change 'R100'");
    expect(() => parseNameStatus("M\0")).toThrow("unexpected");
  });

  it("names any path a release should not touch", () => {
    expect(
      unexpectedPaths([
        { status: "M", path: "package.json" },
        { status: "M", path: "package-lock.json" },
        { status: "M", path: "src/version.ts" },
        { status: "D", path: "changelog.d/x.md" },
        { status: "M", path: "src/index.ts" },
        { status: "M", path: ".github/workflows/ci.yml" },
      ]),
    ).toEqual(["src/index.ts", ".github/workflows/ci.yml"]);
  });

  it("keeps a diff from its first hunk on", () => {
    const diff = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";
    expect(hunksOnly(diff)).toBe("@@ -1 +1 @@\n-a\n+b\n");
    expect(hunksOnly("@@ -1 +1 @@\n-a\n+b\n")).toBe("@@ -1 +1 @@\n-a\n+b\n");
    expect(() => hunksOnly("diff --git a/x b/x\nBinary files differ\n")).toThrow("no hunks");
  });

  it("sends new files whole, edits as patches and deletions as a list", () => {
    const payload = buildCommitPayload(
      [
        { status: "A", path: "changelog.d/new.md" },
        { status: "M", path: "package-lock.json" },
        { status: "D", path: "changelog.d/old.md" },
      ],
      {
        content: (path) => `content of ${path}`,
        diff: (path) =>
          `--- a/${path}\n+++ b/${path}\n@@ -3 +3 @@\n-  "version": "1.0.0",\n+  "version": "1.0.1",\n`,
      },
    );
    expect(payload).toEqual({
      files: { "changelog.d/new.md": "content of changelog.d/new.md" },
      patch: {
        "package-lock.json": '@@ -3 +3 @@\n-  "version": "1.0.0",\n+  "version": "1.0.1",\n',
      },
      delete: ["changelog.d/old.md"],
    });
  });

  it("waits while a change evaluates and stops on any verdict but accepted", () => {
    expect(changeVerdict("evaluating")).toBe("wait");
    expect(changeVerdict("accepted")).toBe("accepted");
    expect(changeVerdict("approved")).toBe("accepted");
    expect(changeVerdict("needs_changes")).toBe("refused");
    expect(changeVerdict("rejected")).toBe("refused");
  });
});
