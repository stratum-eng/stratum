import { describe, expect, it } from "vitest";
import { landedMismatches, parseStagedRaw } from "../src/git.js";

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
      oid: { "new.ts": OID, "src/app.ts": OID, "b/a.ts": OID },
    });
  });

  it("sends an edited rename as a delete and a write", () => {
    expect(parseStagedRaw(z(h("100644", "100644", "R087"), "old.ts", "new.ts"))).toEqual({
      write: ["new.ts"],
      delete: ["old.ts"],
      rename: {},
      mode: {},
      oid: { "new.ts": OID },
    });
  });

  it("writes the new path of a copy and keeps the source", () => {
    expect(parseStagedRaw(z(h("100644", "100644", "C100"), "a.ts", "copy.ts"))).toEqual({
      write: ["copy.ts"],
      delete: [],
      rename: {},
      mode: {},
      oid: { "copy.ts": OID },
    });
  });

  it("keeps the executable bit of a rename staged with a chmod", () => {
    expect(parseStagedRaw(z(h("100644", "100755", "R100"), "s.sh", "bin/s.sh"))).toEqual({
      write: [],
      delete: [],
      rename: { "s.sh": "bin/s.sh" },
      mode: { "bin/s.sh": "100755" },
      oid: { "bin/s.sh": OID },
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
    expect(parseStagedRaw("")).toEqual({ write: [], delete: [], rename: {}, mode: {}, oid: {} });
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
    const blob = git("hash-object", "run.sh").trim();
    expect(parseStagedRaw(git("diff", "--cached", "--raw", "--no-abbrev", "-z", "-M"))).toEqual({
      write: [],
      delete: ["gone.txt"],
      rename: { "s.sh": "run.sh" },
      mode: { "run.sh": "100755" },
      oid: { "run.sh": blob },
    });
  });
});

describe("landedMismatches (SI-110)", () => {
  const staged = {
    write: ["a.txt"],
    delete: ["gone.txt"],
    rename: { "old.sh": "new.sh" },
    mode: {},
    oid: { "a.txt": "aaa", "new.sh": "bbb" },
  };

  it("finds nothing when the commit holds exactly what was staged", () => {
    expect(
      landedMismatches(staged, [
        { path: "a.txt", change: "modified", oid: "aaa" },
        { path: "gone.txt", change: "deleted" },
        { path: "new.sh", change: "added", oid: "bbb" },
        { path: "old.sh", change: "deleted" },
      ]),
    ).toEqual([]);
  });

  it("accepts a write the workspace already held, reported as unchanged", () => {
    expect(
      landedMismatches(staged, [
        { path: "a.txt", change: "unchanged", oid: "aaa" },
        { path: "gone.txt", change: "deleted" },
        { path: "new.sh", change: "added", oid: "bbb" },
        { path: "old.sh", change: "deleted" },
      ]),
    ).toEqual([]);
  });

  it("names a file that landed different, one that did not land and one not removed", () => {
    expect(
      landedMismatches(staged, [
        { path: "a.txt", change: "modified", oid: "zzz" },
        { path: "old.sh", change: "deleted" },
      ]),
    ).toEqual([
      "a.txt landed with different contents",
      "new.sh did not land",
      "gone.txt was not removed",
    ]);
  });

  it("names a path that changed though nothing staged it", () => {
    expect(
      landedMismatches(staged, [
        { path: "a.txt", change: "modified", oid: "aaa" },
        { path: "gone.txt", change: "deleted" },
        { path: "new.sh", change: "added", oid: "bbb" },
        { path: "old.sh", change: "deleted" },
        { path: "stray.txt", change: "added", oid: "ddd" },
      ]),
    ).toEqual(["stray.txt changed but was not staged"]);
  });

  it("records and checks a staged file named __proto__ like any other", () => {
    const staged = parseStagedRaw(
      z(
        h("000000", "100755", "A"),
        "__proto__",
        h("100644", "100644", "R100"),
        "__proto__.md",
        "x/__proto__",
      ),
    );
    expect(Object.keys(staged.oid)).toEqual(["__proto__", "x/__proto__"]);
    expect(Object.keys(staged.mode)).toEqual(["__proto__"]);
    expect(staged.write).toEqual(["__proto__"]);
    expect(landedMismatches(staged, [])).toEqual([
      "__proto__ did not land",
      "x/__proto__ did not land",
      "__proto__.md was not removed",
    ]);
    expect(
      landedMismatches(staged, [
        { path: "__proto__", change: "added", oid: OID, mode: "100755" },
        { path: "__proto__.md", change: "deleted" },
        { path: "x/__proto__", change: "added", oid: OID, mode: "100644" },
      ]),
    ).toEqual([]);
  });

  it("reads no mode for a path named like an Object property", () => {
    const proto = {
      write: ["constructor"],
      delete: [],
      rename: {},
      mode: {},
      oid: { constructor: "eee" },
    };
    expect(
      landedMismatches(proto, [
        { path: "constructor", change: "added", oid: "eee", mode: "100644" },
      ]),
    ).toEqual([]);
  });

  it("names a chmod that landed with the wrong mode, though the blob id matches", () => {
    const chmod = {
      write: ["run.sh"],
      delete: [],
      rename: {},
      mode: { "run.sh": "100755" },
      oid: { "run.sh": "ccc" },
    };
    expect(
      landedMismatches(chmod, [
        { path: "run.sh", change: "unchanged", oid: "ccc", mode: "100644" },
      ]),
    ).toEqual(["run.sh landed with mode 100644, not 100755"]);
    expect(
      landedMismatches(chmod, [{ path: "run.sh", change: "modified", oid: "ccc", mode: "100755" }]),
    ).toEqual([]);
  });
});
