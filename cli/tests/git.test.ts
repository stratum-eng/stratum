import { describe, expect, it } from "vitest";
import { parseStagedNameStatus } from "../src/git.js";

/** `git diff --cached --name-status -z` output from a list of fields. */
const z = (...fields: string[]) => `${fields.join("\0")}\0`;

describe("parseStagedNameStatus (SI-110)", () => {
  it("sorts writes, deletions and pure renames", () => {
    expect(
      parseStagedNameStatus(
        z(
          "A",
          "new.ts",
          "M",
          "src/app.ts",
          "D",
          "tests/node-sqlite.d.ts",
          "R100",
          "a.ts",
          "b/a.ts",
        ),
      ),
    ).toEqual({
      write: ["new.ts", "src/app.ts"],
      delete: ["tests/node-sqlite.d.ts"],
      rename: { "a.ts": "b/a.ts" },
    });
  });

  it("sends an edited rename as a delete and a write", () => {
    expect(parseStagedNameStatus(z("R087", "old.ts", "new.ts"))).toEqual({
      write: ["new.ts"],
      delete: ["old.ts"],
      rename: {},
    });
  });

  it("writes the new path of a copy and keeps the source", () => {
    expect(parseStagedNameStatus(z("C100", "a.ts", "copy.ts"))).toEqual({
      write: ["copy.ts"],
      delete: [],
      rename: {},
    });
  });

  it("keeps paths with spaces and tabs intact", () => {
    expect(parseStagedNameStatus(z("D", "my file\t1.txt")).delete).toEqual(["my file\t1.txt"]);
  });

  it("returns nothing for nothing staged", () => {
    expect(parseStagedNameStatus("")).toEqual({ write: [], delete: [], rename: {} });
  });

  it("refuses an unmerged path", () => {
    expect(() => parseStagedNameStatus(z("U", "conflict.ts"))).toThrow("merge conflict");
  });
});
