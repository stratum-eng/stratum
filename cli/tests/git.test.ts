import { describe, expect, it } from "vitest";
import { parseStagedRaw } from "../src/git.js";

/** `git diff --cached --raw -z` output from a list of fields. */
const z = (...fields: string[]) => `${fields.join("\0")}\0`;
const OID = "0123456";

/** One raw header: source and destination modes, then the status. */
const h = (src: string, dst: string, status: string) => `:${src} ${dst} ${OID} ${OID} ${status}`;

describe("parseStagedRaw (SI-110)", () => {
  it("sorts writes, deletions and pure renames", () => {
    expect(
      parseStagedRaw(
        z(
          h("000000", "100644", "A"),
          "new.ts",
          h("100644", "100644", "M"),
          "src/app.ts",
          h("100644", "000000", "D"),
          "tests/node-sqlite.d.ts",
          h("100644", "100644", "R100"),
          "a.ts",
          "b/a.ts",
        ),
      ),
    ).toEqual({
      write: ["new.ts", "src/app.ts"],
      delete: ["tests/node-sqlite.d.ts"],
      rename: { "a.ts": "b/a.ts" },
      mode: {},
    });
  });

  it("sends an edited rename as a delete and a write", () => {
    expect(parseStagedRaw(z(h("100644", "100644", "R087"), "old.ts", "new.ts"))).toEqual({
      write: ["new.ts"],
      delete: ["old.ts"],
      rename: {},
      mode: {},
    });
  });

  it("writes the new path of a copy and keeps the source", () => {
    expect(parseStagedRaw(z(h("100644", "100644", "C100"), "a.ts", "copy.ts"))).toEqual({
      write: ["copy.ts"],
      delete: [],
      rename: {},
      mode: {},
    });
  });

  it("keeps the executable bit of a rename staged with a chmod", () => {
    expect(parseStagedRaw(z(h("100644", "100755", "R100"), "s.sh", "bin/s.sh"))).toEqual({
      write: [],
      delete: [],
      rename: { "s.sh": "bin/s.sh" },
      mode: { "bin/s.sh": "100755" },
    });
  });

  it("sends the mode of a new executable, a chmod alone and a chmod -x", () => {
    const staged = parseStagedRaw(
      z(
        h("000000", "100755", "A"),
        "run.sh",
        h("100644", "100755", "M"),
        "tool.sh",
        h("100755", "100644", "M"),
        "old.sh",
      ),
    );
    expect(staged.write).toEqual(["run.sh", "tool.sh", "old.sh"]);
    expect(staged.mode).toEqual({ "run.sh": "100755", "tool.sh": "100755", "old.sh": "100644" });
  });

  it("sends no mode for a symlink", () => {
    expect(parseStagedRaw(z(h("000000", "120000", "A"), "link")).mode).toEqual({});
  });

  it("keeps paths with spaces and tabs intact", () => {
    expect(parseStagedRaw(z(h("100644", "000000", "D"), "my file\t1.txt")).delete).toEqual([
      "my file\t1.txt",
    ]);
  });

  it("returns nothing for nothing staged", () => {
    expect(parseStagedRaw("")).toEqual({ write: [], delete: [], rename: {}, mode: {} });
  });

  it("refuses an unmerged path", () => {
    expect(() => parseStagedRaw(z(h("000000", "000000", "U"), "conflict.ts"))).toThrow(
      "merge conflict",
    );
  });

  it("matches what git itself prints", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "stratum-raw-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: dir,
        encoding: "utf-8",
      });
    git("init", "-q");
    writeFileSync(join(dir, "s.sh"), "echo hi\n");
    writeFileSync(join(dir, "gone.txt"), "x\n");
    git("add", ".");
    git("commit", "-qm", "seed");
    git("mv", "s.sh", "run.sh");
    chmodSync(join(dir, "run.sh"), 0o755);
    git("add", "run.sh");
    git("rm", "-q", "gone.txt");
    expect(parseStagedRaw(git("diff", "--cached", "--raw", "-z", "-M"))).toEqual({
      write: [],
      delete: ["gone.txt"],
      rename: { "s.sh": "run.sh" },
      mode: { "run.sh": "100755" },
    });
  });
});
