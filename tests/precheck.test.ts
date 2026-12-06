import { describe, expect, it } from "vitest";
import {
  findSecrets,
  formatReport,
  mirrorChecksNeeded,
  parseNameStatus,
  wholeFileAsAdded,
} from "../scripts/precheck";
import { scanContentForSecrets } from "../src/evaluation/secret-scanner";
import { fakeCredential } from "./helpers/fake-credential";

describe("parseNameStatus", () => {
  it("maps git's statuses to the PR check's words", () => {
    const text = [
      "M\tsrc/app.ts",
      "A\tchangelog.d/si-79.md",
      "D\tdocs/old.md",
      "T\tscripts/run.sh",
      "R087\tdocs/a.md\tdocs/b.md",
      "C100\tsrc/x.ts\tsrc/y.ts",
      "",
    ].join("\n");
    expect(parseNameStatus(text)).toEqual([
      { path: "src/app.ts", status: "modified" },
      { path: "changelog.d/si-79.md", status: "added" },
      { path: "docs/old.md", status: "removed" },
      { path: "scripts/run.sh", status: "modified" },
      { path: "docs/b.md", status: "renamed" },
      { path: "src/y.ts", status: "added" },
    ]);
  });

  it("ignores blank and malformed lines", () => {
    expect(parseNameStatus("\n  \nM\n")).toEqual([]);
  });
});

describe("mirrorChecksNeeded", () => {
  it("asks for the guide mirrors when a guide, an API page or a mirrored page changed", () => {
    expect(mirrorChecksNeeded(["docs/user-guide/issues.md"]).guides).toBe(true);
    expect(mirrorChecksNeeded(["docs/api/mcp.md"]).guides).toBe(true);
    expect(mirrorChecksNeeded(["website/src/content/docs/guide/issues.md"]).guides).toBe(true);
    expect(mirrorChecksNeeded(["docs/developer/setup.md"]).guides).toBe(false);
  });

  it("asks for the header mirror only when the nav CSS or the site header changed", () => {
    expect(mirrorChecksNeeded(["src/ui/nav-css.ts"]).header).toBe(true);
    expect(mirrorChecksNeeded(["website/src/styles/header.css"]).header).toBe(true);
    expect(mirrorChecksNeeded(["src/ui/nav.ts", "AGENTS.md"])).toEqual({
      guides: false,
      header: false,
    });
  });
});

describe("findSecrets", () => {
  it("reports a token-shaped literal with its own file and line", () => {
    const token = fakeCredential("stratum_user_", "1".repeat(32));
    const findings = findSecrets(
      [
        { file: "tests/a.test.ts", line: 4, text: "const ok = 1;" },
        { file: "tests/a.test.ts", line: 9, text: `const token = "${token}";` },
      ],
      scanContentForSecrets,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ file: "tests/a.test.ts", line: 9 });
    expect(findings[0]?.kind).toMatch(/Stratum/);
  });

  it("finds nothing in a test that builds the value with fakeCredential()", () => {
    const findings = findSecrets(
      [
        {
          file: "tests/a.test.ts",
          line: 1,
          text: 'const token = fakeCredential("stratum_user_", "1".repeat(32));',
        },
      ],
      scanContentForSecrets,
    );
    expect(findings).toEqual([]);
  });
});

describe("wholeFileAsAdded", () => {
  it("numbers every line from 1", () => {
    expect(wholeFileAsAdded("new.ts", "a\nb")).toEqual([
      { file: "new.ts", line: 1, text: "a" },
      { file: "new.ts", line: 2, text: "b" },
    ]);
  });
});

describe("formatReport", () => {
  it("says clean and what ran", () => {
    expect(formatReport([], ["docs & changelog", "secret scan"])).toBe(
      "precheck: clean (docs & changelog, secret scan)",
    );
  });

  it("lists each failure with its fix and a count", () => {
    const report = formatReport(
      [{ check: "Changelog", problem: "needed because of src/a.ts.", fix: "add a fragment." }],
      ["docs & changelog"],
    );
    expect(report).toContain("✗ Changelog: needed because of src/a.ts.\n  Fix: add a fragment.");
    expect(report).toContain("precheck: 1 to fix before you push (ran docs & changelog)");
  });
});
