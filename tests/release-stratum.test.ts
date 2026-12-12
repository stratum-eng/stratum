import { describe, expect, it } from "vitest";
import {
  buildCommitPayload,
  changeVerdict,
  discardRelease,
  hunksOnly,
  parseNameStatus,
  stratumBase,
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

  it("sends the token only to an https Stratum URL without credentials", () => {
    expect(stratumBase(undefined)).toBe("https://app.usestratum.dev");
    expect(stratumBase("")).toBe("https://app.usestratum.dev");
    expect(stratumBase("https://stratum.example.com/")).toBe("https://stratum.example.com");
    expect(stratumBase("https://stratum.example.com/base/")).toBe(
      "https://stratum.example.com/base",
    );
    expect(() => stratumBase("http://stratum.example.com")).toThrow("https://");
    expect(() => stratumBase("https://user:pass@stratum.example.com")).toThrow("user name");
    expect(() => stratumBase("https://stratum.example.com/?x=1")).toThrow("query");
    expect(() => stratumBase("not a url")).toThrow("not a valid URL");
  });

  it("rejects the change and deletes the workspace when a cut stops", async () => {
    const calls: string[] = [];
    const api = async <T>(method: string, path: string): Promise<T> => {
      calls.push(`${method} ${path}`);
      return {} as T;
    };
    const failures = await discardRelease(api, {
      projectId: "ce7d6103-11d0-4590-87cf-d900fd68ac1e",
      workspace: "release-v0.8.1-abc",
      changeId: "chg_1",
    });
    expect(failures).toEqual([]);
    expect(calls).toEqual([
      "POST /api/changes/chg_1/reject",
      "DELETE /api/workspaces/release-v0.8.1-abc?projectId=ce7d6103-11d0-4590-87cf-d900fd68ac1e",
    ]);
  });

  it("deletes only the workspace when no change was opened, and reports failures", async () => {
    const calls: string[] = [];
    const api = async <T>(method: string, path: string): Promise<T> => {
      calls.push(`${method} ${path}`);
      throw new Error("answered 500");
    };
    const failures = await discardRelease(api, { projectId: "p", workspace: "w" });
    expect(calls).toEqual(["DELETE /api/workspaces/w?projectId=p"]);
    expect(failures).toEqual(["could not delete workspace w: answered 500"]);
  });
});
