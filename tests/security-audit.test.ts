import { describe, expect, it } from "vitest";
import ALLOWLIST from "../.github/audit-allowlist.json";
import {
  type Advisory,
  type AllowEntry,
  MAX_ALLOW_DAYS,
  advisoriesFromReport,
  evaluateAudit,
  mergeAdvisories,
  validateEntry,
} from "../scripts/security-audit";

const TODAY = "2026-12-11";

function advisory(over: Partial<Advisory> = {}): Advisory {
  return {
    id: "GHSA-cfgh-jmpq-rvwx",
    name: "left-pad",
    severity: "high",
    title: "Something bad",
    url: "https://github.com/advisories/GHSA-cfgh-jmpq-rvwx",
    range: "<1.0.1",
    dirs: ["."],
    ...over,
  };
}

const entry = (over: Record<string, unknown> = {}) => ({
  id: "GHSA-cfgh-jmpq-rvwx",
  package: "left-pad",
  reason: "Only reachable from a build script that never sees outside input.",
  expires: "2027-01-31",
  ...over,
});

describe("advisoriesFromReport", () => {
  it("reads advisory objects and skips packages listed only through a dependency", () => {
    const report = {
      vulnerabilities: {
        vitest: { name: "vitest", severity: "critical", via: ["tinypool"] },
        tinypool: {
          name: "tinypool",
          severity: "critical",
          via: [
            {
              name: "tinypool",
              title: "Prototype pollution",
              url: "https://github.com/advisories/GHSA-5gmw-xhrv-c9v3",
              severity: "critical",
              range: "<=2.1.0",
            },
          ],
        },
      },
    };
    const found = advisoriesFromReport(report, "cli");
    expect(found).toEqual([
      {
        id: "GHSA-5gmw-xhrv-c9v3",
        name: "tinypool",
        severity: "critical",
        title: "Prototype pollution",
        url: "https://github.com/advisories/GHSA-5gmw-xhrv-c9v3",
        range: "<=2.1.0",
        dirs: ["cli"],
      },
    ]);
  });

  it("returns nothing for a clean or malformed report", () => {
    expect(advisoriesFromReport({ vulnerabilities: {} }, ".")).toEqual([]);
    expect(advisoriesFromReport(null, ".")).toEqual([]);
    expect(advisoriesFromReport({ vulnerabilities: { x: { via: "nope" } } }, ".")).toEqual([]);
  });
});

describe("mergeAdvisories", () => {
  it("lists one advisory found in several packages once, worst first", () => {
    const merged = mergeAdvisories([
      [advisory({ dirs: ["."] })],
      [advisory({ dirs: ["cli"] }), advisory({ id: "GHSA-2345-6789-cfgh", severity: "critical" })],
    ]);
    expect(merged.map((a) => [a.id, a.dirs])).toEqual([
      ["GHSA-2345-6789-cfgh", ["."]],
      ["GHSA-cfgh-jmpq-rvwx", [".", "cli"]],
    ]);
  });
});

describe("evaluateAudit", () => {
  it("fails on a high or critical advisory with no allowlist entry", () => {
    const result = evaluateAudit([advisory()], [], TODAY);
    expect(result.ok).toBe(false);
    expect(result.failing).toHaveLength(1);
  });

  it("reports moderate and low advisories without failing", () => {
    const result = evaluateAudit(
      [advisory({ severity: "moderate" }), advisory({ severity: "low" })],
      [],
      TODAY,
    );
    expect(result.ok).toBe(true);
    expect(result.reported).toHaveLength(2);
  });

  it("passes when a live entry covers the advisory", () => {
    const result = evaluateAudit([advisory()], [entry()], TODAY);
    expect(result.ok).toBe(true);
    expect(result.allowed).toHaveLength(1);
    expect(result.unused).toEqual([]);
  });

  it("still allows on the expiry day itself, and fails the day after", () => {
    expect(evaluateAudit([advisory()], [entry({ expires: TODAY })], TODAY).ok).toBe(true);
    const after = evaluateAudit([advisory()], [entry({ expires: "2026-12-10" })], TODAY);
    expect(after.ok).toBe(false);
    expect(after.expired).toHaveLength(1);
    expect(after.failing).toHaveLength(1);
  });

  it("fails on an expired entry even when the advisory is gone", () => {
    const result = evaluateAudit([], [entry({ expires: "2026-12-01" })], TODAY);
    expect(result.ok).toBe(false);
  });

  it("does not let an entry for one package or directory cover another", () => {
    expect(evaluateAudit([advisory({ name: "right-pad" })], [entry()], TODAY).ok).toBe(false);
    const elsewhere = advisory({ dirs: [".", "website"] });
    expect(evaluateAudit([elsewhere], [entry({ dirs: ["."] })], TODAY).ok).toBe(false);
    expect(evaluateAudit([elsewhere], [entry({ dirs: [".", "website"] })], TODAY).ok).toBe(true);
  });

  it("fails on a malformed entry instead of silently allowing", () => {
    const result = evaluateAudit([advisory()], [entry({ reason: "fine" })], TODAY);
    expect(result.ok).toBe(false);
    expect(result.invalid[0]?.problem).toMatch(/reason/);
  });

  it("reports entries that no longer match anything", () => {
    const result = evaluateAudit([], [entry()], TODAY);
    expect(result.ok).toBe(true);
    expect(result.unused).toHaveLength(1);
  });
});

describe("validateEntry", () => {
  it("rejects ids that are not GHSA ids, missing packages and bad dates", () => {
    expect(validateEntry(entry({ id: "CVE-2026-1" }), TODAY)).toMatch(/GHSA/);
    expect(validateEntry(entry({ package: "" }), TODAY)).toMatch(/package/);
    expect(validateEntry(entry({ expires: "soon" }), TODAY)).toMatch(/YYYY-MM-DD/);
    expect(validateEntry(entry({ dirs: "website" }), TODAY)).toMatch(/dirs/);
  });

  it("rejects an id with anything around the GHSA id, and impossible dates", () => {
    expect(validateEntry(entry({ id: "typo-GHSA-cfgh-jmpq-rvwx" }), TODAY)).toMatch(/GHSA/);
    expect(validateEntry(entry({ id: "GHSA-cfgh-jmpq-rvwx-extra" }), TODAY)).toMatch(/GHSA/);
    expect(validateEntry(entry({ expires: "2027-02-30" }), TODAY)).toMatch(/real YYYY-MM-DD/);
    expect(validateEntry(entry({ expires: "2027-02-28" }), TODAY)).toBeNull();
  });

  it(`caps how far out an entry may run at ${MAX_ALLOW_DAYS} days`, () => {
    expect(validateEntry(entry({ expires: "2027-06-30" }), TODAY)).toMatch(/days away/);
    expect(validateEntry(entry({ expires: "2027-02-28" }), TODAY)).toBeNull();
  });
});

describe(".github/audit-allowlist.json", () => {
  it("has only well-formed entries, each accepted in named directories", () => {
    // Checks shape only, so a renewed entry never fails here because of the
    // day this test was written. How far out and whether it has expired is the
    // Dependency audit check's job, against today's date.
    // Typed, so the loop still compiles when the list is empty (its JSON type
    // is then `never[]`).
    const advisories: AllowEntry[] = ALLOWLIST.advisories;
    for (const raw of advisories) {
      expect(validateEntry(raw, raw.expires), JSON.stringify(raw)).toBeNull();
      expect(raw.dirs?.length, raw.id).toBeGreaterThan(0);
    }
  });
});
