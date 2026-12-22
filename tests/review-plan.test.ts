import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { numberDiffLines } from "../src/evaluation/diff-lines";
import { DEFAULT_LLM_DIFF_WINDOW_CHARS, MAX_LLM_REVIEW_PARTS } from "../src/evaluation/limits";
import {
  compileGlob,
  numberedLength,
  pairDocsWithCode,
  planReview,
  relevanceTier,
  sectionPieces,
  splitDiffByFile,
  UNNAMED_SECTION_LABEL,
} from "../src/evaluation/review-plan";
import { buildUnifiedDiff } from "../src/storage/git-ops";

/** A git-style diff adding `lines` lines of `width` characters to `path`, in hunks of `perHunk`. */
function fileDiff(path: string, lines: number, width = 60, perHunk = 50): string {
  const out = [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
  ];
  for (let start = 0; start < lines; start += perHunk) {
    const count = Math.min(perHunk, lines - start);
    out.push(`@@ -${start + 1},0 +${start + 1},${count} @@`);
    for (let i = 0; i < count; i++) {
      const text = `${path}:${start + i}:`;
      out.push(`+${text}${"x".repeat(Math.max(0, width - text.length))}`);
    }
  }
  return out.join("\n");
}

function deletedFileDiff(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    "deleted file mode 100644",
    "index 1111111..0000000",
    `--- a/${path}`,
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-one",
    "-two",
  ].join("\n");
}

const joinDiff = (...files: string[]) => `${files.join("\n")}\n`;

const addedLines = (text: string) =>
  text.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++ "));

describe("splitDiffByFile", () => {
  it("names each file by its new side, a deletion by its old side", () => {
    const diff = joinDiff(fileDiff("src/a.ts", 3), deletedFileDiff("src/gone.ts"));
    const sections = splitDiffByFile(diff);
    expect(sections.map((s) => s.path)).toEqual(["src/a.ts", "src/gone.ts"]);
    expect(sections[0]?.hunks).toHaveLength(1);
  });

  it("keeps content that looks like a header as content", () => {
    const diff = joinDiff(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -0,0 +1,2 @@",
        "+++ b/not-a-file.ts",
        "+--- a/also-not",
      ].join("\n"),
    );
    const sections = splitDiffByFile(diff);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.path).toBe("src/a.ts");
    expect(sections[0]?.hunks[0]).toHaveLength(3);
  });

  it("reads a diff with no headers as one unnamed section", () => {
    const sections = splitDiffByFile("just some text\nmore text");
    expect(sections).toHaveLength(1);
    expect(sections[0]?.path).toBeUndefined();
    expect(sections[0]?.chars).toBe("just some text\nmore text".length);
  });

  it("counts a section's characters as its joined text", () => {
    const one = fileDiff("src/a.ts", 7);
    const [section] = splitDiffByFile(`${one}\n`);
    expect(section?.chars).toBe(one.length);
  });
});

describe("splitDiffByFile with quoted names", () => {
  it("names a rename git wrote with quoted names by its new side", () => {
    const diff = [
      'diff --git "a/old\\tname.ts" "b/new\\nname.map"',
      "similarity index 90%",
      'rename from "old\\tname.ts"',
      'rename to "new\\nname.map"',
    ].join("\n");
    expect(splitDiffByFile(diff)[0]?.path).toBe("new\nname.map");
  });

  it("leaves a name that is not UTF-8 unnamed, so no exclusion can apply to it", () => {
    const diff = [
      'diff --git "a/\\377.map" "b/\\377.map"',
      "new file mode 100644",
      "--- /dev/null",
      '+++ "b/\\377.map"',
      "@@ -0,0 +1 @@",
      "+code",
    ].join("\n");
    expect(splitDiffByFile(diff)[0]?.path).toBeUndefined();
    const plan = planReview(diff, { windowChars: 10_000, budgetChars: 80_000, maxParts: 12 });
    expect(plan.skipped).toEqual([]);
    expect(plan.parts[0]?.text).toContain("+code");
  });
});

describe("compileGlob", () => {
  it("matches a bare name in any directory", () => {
    const m = compileGlob("package-lock.json");
    expect(m("package-lock.json")).toBe(true);
    expect(m("website/package-lock.json")).toBe(true);
    expect(m("src/package-lock.json.ts")).toBe(false);
  });

  it("matches everything under a directory name ending in a slash", () => {
    const m = compileGlob("vendor/");
    expect(m("vendor/lib/a.js")).toBe(true);
    expect(m("pkg/vendor/a.go")).toBe(true);
    expect(m("src/vendors.ts")).toBe(false);
  });

  it("keeps * inside one directory and lets ** cross them", () => {
    expect(compileGlob("docs/*.md")("docs/a.md")).toBe(true);
    expect(compileGlob("docs/*.md")("docs/x/a.md")).toBe(false);
    expect(compileGlob("**/*.gen.ts")("src/x/y.gen.ts")).toBe(true);
    expect(compileGlob("**/*.gen.ts")("y.gen.ts")).toBe(true);
    expect(compileGlob("website/src/content/**")("website/src/content/docs/a.md")).toBe(true);
  });

  it("treats ** inside a segment as *, and a trailing ** as what is inside", () => {
    expect(compileGlob("src/a**b.ts")("src/axyb.ts")).toBe(true);
    expect(compileGlob("src/a**b.ts")("src/a/x/b.ts")).toBe(false);
    expect(compileGlob("gen/**")("gen/x/y.ts")).toBe(true);
    expect(compileGlob("gen/**")("gen")).toBe(false);
    expect(compileGlob("a/**/b.ts")("a/b.ts")).toBe(true);
    expect(compileGlob("a/**/b.ts")("a/x/y/b.ts")).toBe(true);
    expect(compileGlob("/top.ts")("top.ts")).toBe(true);
    expect(compileGlob("/top.ts")("src/top.ts")).toBe(false);
  });

  it("matches a many-star glob against a long path without combinatorial work", () => {
    // A backtracking regex takes far longer than a test run on this pair.
    const glob = `${"*a".repeat(24)}*b`;
    const path = "a".repeat(180);
    const startedAt = performance.now();
    expect(compileGlob(glob)(path)).toBe(false);
    expect(compileGlob(`**/${"*a".repeat(24)}*b/`)(`${"x/".repeat(60)}${path}/c`)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it("escapes regular-expression characters in a pattern", () => {
    expect(compileGlob("a+b.(x).ts")("a+b.(x).ts")).toBe(true);
    expect(compileGlob("a+b.(x).ts")("aab.(x).ts")).toBe(false);
  });
});

describe("relevanceTier", () => {
  it("puts policy, migrations and sensitive code first and docs last", () => {
    const paths = [
      "docs/guide.md",
      "package.json",
      "tests/a.test.ts",
      "cli/src/index.ts",
      "src/routes/changes.ts",
      "src/auth/session.ts",
      "migrations/090_x.sql",
      ".stratum/policy.yaml",
    ];
    const tiers = paths.map(relevanceTier);
    expect(tiers).toEqual([5, 4, 3, 2, 1, 0, 0, 0]);
  });

  it("treats a test of sensitive code as a test", () => {
    expect(relevanceTier("tests/auth.test.ts")).toBe(3);
  });
});

describe("sectionPieces", () => {
  it("splits a large file at hunk boundaries, repeating its header", () => {
    const [section] = splitDiffByFile(fileDiff("src/big.ts", 400, 60, 50));
    if (!section) throw new Error("no section");
    const pieces = sectionPieces(section, 5_000);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(5_000);
      expect(piece.startsWith("diff --git a/src/big.ts b/src/big.ts\n")).toBe(true);
    }
    expect(pieces.flatMap(addedLines)).toHaveLength(400);
  });

  it("splits a hunk larger than the window at line boundaries", () => {
    const [section] = splitDiffByFile(fileDiff("src/one-hunk.ts", 300, 60, 300));
    if (!section) throw new Error("no section");
    const pieces = sectionPieces(section, 3_000);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(3_000);
    expect(pieces.flatMap(addedLines)).toHaveLength(300);
  });

  it("opens every later piece of a split hunk with its real start lines", () => {
    const lines = [
      "diff --git a/src/m.ts b/src/m.ts",
      "--- a/src/m.ts",
      "+++ b/src/m.ts",
      "@@ -100,60 +120,60 @@",
    ];
    // Alternate context, removals and additions so both sides advance differently.
    for (let i = 0; i < 60; i++) {
      const kind = i % 3 === 0 ? " " : i % 3 === 1 ? "-" : "+";
      lines.push(`${kind}line ${i} ${"x".repeat(40)}`);
    }
    const [section] = splitDiffByFile(lines.join("\n"));
    if (!section) throw new Error("no section");
    const pieces = sectionPieces(section, 1_000);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(1_000);
    expect(pieces[0]).toContain("\n@@ -100,60 +120,60 @@\n");
    for (const piece of pieces.slice(1)) {
      const body = piece.split("\n").slice(3);
      const header = /^@@ -(\d+) \+(\d+) @@ \(continued\)$/.exec(body[0] ?? "");
      expect(header).not.toBeNull();
      // Recount from the original hunk: the first line of this piece is line i.
      const first = body[1] ?? "";
      const i = Number(/^.line (\d+) /.exec(first)?.[1]);
      let oldLine = 100;
      let newLine = 120;
      for (let k = 0; k < i; k++) {
        const kind = k % 3 === 0 ? " " : k % 3 === 1 ? "-" : "+";
        if (kind !== "+") oldLine++;
        if (kind !== "-") newLine++;
      }
      expect([Number(header?.[1]), Number(header?.[2])]).toEqual([oldLine, newLine]);
    }
  });

  it("gives every slice of a line longer than the window that line's start lines", () => {
    const long = `+${"y".repeat(2_500)}`;
    const lines = [
      "diff --git a/src/min.js b/src/min.js",
      "--- a/src/min.js",
      "+++ b/src/min.js",
      "@@ -10,3 +20,4 @@",
      " before",
      long,
      " after",
      "-gone",
    ];
    const [section] = splitDiffByFile(lines.join("\n"));
    if (!section) throw new Error("no section");
    const pieces = sectionPieces(section, 1_000);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(1_000);
    const slices = pieces.filter((piece) => piece.includes("yyy"));
    expect(slices.length).toBeGreaterThan(2);
    let text = "";
    slices.forEach((piece, i) => {
      const body = piece.split("\n").slice(3);
      const at = body.findIndex((line) => line.includes("yyy"));
      // The long line is the second line of the hunk: old 11, new 21.
      expect(body[at - 1]).toBe("@@ -11 +21 @@ (continued)");
      expect(body[at]?.startsWith("+")).toBe(true);
      text += i === 0 ? (body[at] ?? "") : (body[at] ?? "").slice(1);
    });
    expect(text).toBe(long);
    // The lines after it still open with their own coordinates.
    const tail = pieces.find((piece) => piece.includes(" after"));
    expect(tail).toContain("@@ -11 +22 @@ (continued)\n after\n-gone");
  });

  it("anchors a long first line of a new file too", () => {
    const long = `+${"m".repeat(2_500)}`;
    const diff = [
      "diff --git a/dist/app.min.js b/dist/app.min.js",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/dist/app.min.js",
      "@@ -0,0 +1 @@",
      long,
    ].join("\n");
    const [section] = splitDiffByFile(diff);
    if (!section) throw new Error("no section");
    const slices = sectionPieces(section, 1_000).filter((piece) => piece.includes("mmm"));
    expect(slices.length).toBeGreaterThan(2);
    for (const piece of slices) {
      const lines = piece.split("\n");
      const at = lines.findIndex((line) => line.includes("mmm"));
      expect(lines[at - 1]).toBe("@@ -0 +1 @@ (continued)");
      expect(lines[at]?.startsWith("+")).toBe(true);
    }
  });

  it("cuts a single line longer than the window", () => {
    const pieces = sectionPieces(
      { path: undefined, header: ["z".repeat(2_500)], hunks: [], chars: 2_500 },
      1_000,
    );
    expect(pieces.map((p) => p.length)).toEqual([1_000, 1_000, 500]);
  });
});

describe("planReview", () => {
  const opts = { windowChars: 10_000, budgetChars: 80_000, maxParts: 12 };

  it("sends a small diff exactly as given", () => {
    const diff = joinDiff(fileDiff("src/b.ts", 5), fileDiff("src/a.ts", 5));
    const plan = planReview(diff, opts);
    expect(plan.passthrough).toBe(true);
    expect(plan.parts).toEqual([{ text: diff, files: ["src/b.ts", "src/a.ts"], cut: [] }]);
    expect(plan.reviewed).toEqual(["src/b.ts", "src/a.ts"]);
  });

  it("leaves lockfiles and generated files out, and says so", () => {
    const diff = joinDiff(
      fileDiff("package-lock.json", 50),
      fileDiff("src/a.ts", 5),
      fileDiff("worker-configuration.d.ts", 5),
      fileDiff("vendor/lib.js", 5),
    );
    const plan = planReview(diff, opts);
    expect(plan.passthrough).toBe(false);
    expect(plan.skipped).toEqual([
      "package-lock.json",
      "worker-configuration.d.ts",
      "vendor/lib.js",
    ]);
    expect(plan.reviewed).toEqual(["src/a.ts"]);
    expect(plan.parts).toHaveLength(1);
    expect(plan.parts[0]?.text).not.toContain("package-lock.json");
  });

  it("reads a file name holding a line break as one name, so it cannot pass for a lockfile", () => {
    // A name that, written raw, would end the header early and start a
    // `diff --git` header for a lockfile, so the code below it would be skipped.
    const odd = "notes.ts\ndiff --git a/yarn.lock b/yarn.lock\nx.ts";
    const diff = buildUnifiedDiff(
      new Map(),
      new Map([
        [odd, "export const reviewMe = true;\n"],
        ["x\ny.map", "{}\n"],
      ]),
    );
    const plan = planReview(diff, { ...opts, windowChars: 1_000 });
    expect(plan.skipped).toEqual(["x\ny.map"]);
    expect(plan.reviewed).toEqual([odd]);
    expect(plan.parts.map((p) => p.text).join("\n")).toContain("reviewMe");
  });

  it("applies the policy's ignore globs, but never to .stratum/ or .github/", () => {
    const diff = joinDiff(
      fileDiff(".stratum/policy.yaml", 3),
      fileDiff(".github/workflows/ci.yml", 3),
      fileDiff("website/src/content/docs/a.md", 3),
      fileDiff("src/a.ts", 3),
    );
    const plan = planReview(diff, { ...opts, ignore: ["**", "website/src/content/"] });
    expect(plan.reviewed).toEqual([".stratum/policy.yaml", ".github/workflows/ci.yml"]);
    expect(plan.skipped).toEqual(["website/src/content/docs/a.md", "src/a.ts"]);
  });

  it("leaves out only the policy's globs when the built-in list is off (SI-84)", () => {
    const diff = joinDiff(
      fileDiff("dist/app.js", 3),
      fileDiff("vendor/lib.js", 3),
      fileDiff("yarn.lock", 3),
      fileDiff("gen/out.ts", 3),
    );
    const off = planReview(diff, { ...opts, defaultIgnore: false });
    expect(off.skipped).toEqual([]);
    expect([...off.reviewed].sort()).toEqual([
      "dist/app.js",
      "gen/out.ts",
      "vendor/lib.js",
      "yarn.lock",
    ]);

    const replaced = planReview(diff, { ...opts, defaultIgnore: false, ignore: ["gen/"] });
    expect(replaced.skipped).toEqual(["gen/out.ts"]);
    expect(replaced.reviewed).toContain("dist/app.js");
    expect(replaced.reviewed).toContain("yarn.lock");
  });

  it("orders files by relevance, not by path", () => {
    const diff = joinDiff(
      fileDiff("docs/a.md", 100),
      fileDiff("migrations/001.sql", 100),
      fileDiff("src/z.ts", 100),
      fileDiff("tests/z.test.ts", 100),
    );
    const plan = planReview(diff, { ...opts, windowChars: 7_000 });
    expect(plan.reviewed).toEqual([
      "migrations/001.sql",
      "src/z.ts",
      "tests/z.test.ts",
      "docs/a.md",
    ]);
    expect(plan.parts[0]?.files[0]).toBe("migrations/001.sql");
  });

  it("never puts more than a window in one part", () => {
    const files = Array.from({ length: 40 }, (_, i) =>
      fileDiff(`src/f${String(i).padStart(2, "0")}.ts`, 3 + ((i * 37) % 90)),
    );
    const plan = planReview(joinDiff(...files), { ...opts, budgetChars: 1_000_000, maxParts: 100 });
    for (const part of plan.parts) expect(part.text.length).toBeLessThanOrEqual(10_000);
    expect(plan.reviewed).toHaveLength(40);
    expect(plan.unreviewed).toEqual([]);
  });

  it("stops at the budget and names what it could not read, least relevant first", () => {
    const diff = joinDiff(
      fileDiff("docs/guide.md", 200),
      fileDiff("src/core.ts", 200),
      fileDiff("tests/core.test.ts", 200),
    );
    // Each file is ~12.5 KB; the budget reaches the first one and a half.
    const plan = planReview(diff, { windowChars: 5_000, budgetChars: 20_000, maxParts: 12 });
    expect(plan.reviewed).toEqual(["src/core.ts"]);
    expect(plan.partial).toEqual(["tests/core.test.ts"]);
    expect(plan.unreviewed).toEqual(["docs/guide.md"]);
    expect(plan.reviewedChars).toBeLessThanOrEqual(20_000);
  });

  it("counts the newline joining two files in a part against the budget", () => {
    const files = [fileDiff("src/a.ts", 5), fileDiff("src/b.ts", 7), fileDiff("src/c.ts", 9)];
    const sections = splitDiffByFile(joinDiff(...files));
    const [a, b, c] = sections.map((section) => section.chars) as [number, number, number];
    // The window holds a and b once numbered, as parts are sent; the budget
    // counts the diff's own characters.
    const [na, nb] = sections.map((s) =>
      numberedLength([...s.header, ...s.hunks.flat()].join("\n")),
    ) as [number, number];
    const window = na + 1 + nb;
    const exact = a + 1 + b + c;
    const short = planReview(joinDiff(...files), {
      windowChars: window,
      budgetChars: exact - 1,
      maxParts: 10,
    });
    expect(short.parts.reduce((n, part) => n + part.text.length, 0)).toBeLessThanOrEqual(exact - 1);
    expect(short.reviewed).toEqual(["src/a.ts", "src/b.ts"]);
    expect(short.unreviewed).toEqual(["src/c.ts"]);

    const enough = planReview(joinDiff(...files), {
      windowChars: window,
      budgetChars: exact,
      maxParts: 10,
    });
    expect(enough.reviewed).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(enough.reviewedChars).toBe(exact);
  });

  it("stops at the part cap", () => {
    const files = Array.from({ length: 10 }, (_, i) => fileDiff(`src/f${i}.ts`, 150));
    const plan = planReview(joinDiff(...files), {
      windowChars: 10_000,
      budgetChars: 1_000_000,
      maxParts: 3,
    });
    expect(plan.parts).toHaveLength(3);
    expect(plan.unreviewed.length + plan.partial.length).toBeGreaterThan(0);
  });

  it("lists text outside any file header under its own label", () => {
    const plan = planReview(`preamble\n${fileDiff("src/a.ts", 3)}\n`, opts);
    expect(plan.reviewed).toEqual([UNNAMED_SECTION_LABEL, "src/a.ts"]);
  });
});

/** What the evaluator sends for a part: numbered when that fits the window. */
const sentNumbered = (text: string, window: number) => numberDiffLines(text).length <= window;

describe("planReview numbers every part (line numbers fit the window)", () => {
  it("measures a piece as the evaluator sends it", () => {
    const diff = fileDiff("src/a.ts", 12);
    expect(numberedLength(diff)).toBe(numberDiffLines(diff).length);
    expect(numberedLength(diff)).toBeGreaterThan(diff.length);
  });

  it("splits a diff that fits the window only without its numbers", () => {
    const files = Array.from({ length: 12 }, (_, i) => fileDiff(`src/f${i}.ts`, 30));
    const diff = joinDiff(...files);
    const window = diff.length + 10;
    // Before: one passthrough part, sent unnumbered because the numbers
    // pushed it past the window.
    expect(numberDiffLines(diff).length).toBeGreaterThan(window);
    const plan = planReview(diff, { windowChars: window, budgetChars: 10 * window, maxParts: 12 });
    expect(plan.passthrough).toBe(false);
    expect(plan.parts.length).toBe(2);
    for (const part of plan.parts) expect(sentNumbered(part.text, window)).toBe(true);
    expect(plan.reviewed).toHaveLength(12);
  });

  it("packs parts that used to be filled past the window once numbered", () => {
    // Forty files of mixed size: packed by raw length, most parts filled to
    // within a few percent of the window and went out unnumbered.
    const files = Array.from({ length: 40 }, (_, i) =>
      fileDiff(`src/f${String(i).padStart(2, "0")}.ts`, 3 + ((i * 37) % 90)),
    );
    const plan = planReview(joinDiff(...files), {
      windowChars: 10_000,
      budgetChars: 1_000_000,
      maxParts: 100,
    });
    expect(plan.parts.length).toBeGreaterThan(5);
    for (const part of plan.parts) {
      expect(numberDiffLines(part.text).length).toBeLessThanOrEqual(10_000);
    }
    expect(plan.reviewed).toHaveLength(40);
  });

  it("splits a large file into pieces that fit numbered, hunks and long lines alike", () => {
    const lines = [
      "diff --git a/src/m.ts b/src/m.ts",
      "--- a/src/m.ts",
      "+++ b/src/m.ts",
      "@@ -9990,300 +9990,310 @@",
    ];
    for (let i = 0; i < 300; i++) {
      const kind = i % 3 === 0 ? " " : i % 3 === 1 ? "-" : "+";
      lines.push(`${kind}line ${i} ${"x".repeat(40)}`);
    }
    lines.push(`+${"y".repeat(2_500)}`);
    const [section] = splitDiffByFile(lines.join("\n"));
    if (!section) throw new Error("no section");
    const pieces = sectionPieces(section, 1_000);
    expect(pieces.length).toBeGreaterThan(10);
    for (const piece of pieces) expect(numberedLength(piece)).toBeLessThanOrEqual(1_000);
  });

  it("numbers every part of every review-eval case at the default window", () => {
    const dir = fileURLToPath(new URL("./review-eval/cases/", import.meta.url).href);
    const names = readdirSync(dir).filter((name) => name.endsWith(".json"));
    expect(names.length).toBeGreaterThan(10);
    let parts = 0;
    for (const name of names) {
      const { diff } = JSON.parse(readFileSync(join(dir, name), "utf8")) as { diff: string };
      const window = DEFAULT_LLM_DIFF_WINDOW_CHARS;
      const plan = planReview(diff, {
        windowChars: window,
        budgetChars: 8 * window,
        maxParts: MAX_LLM_REVIEW_PARTS,
      });
      for (const part of plan.parts) {
        parts++;
        expect(sentNumbered(part.text, window), `${name}: ${part.files.join(", ")}`).toBe(true);
      }
    }
    expect(parts).toBeGreaterThan(names.length);
  });

  it("sends a piece alone, unnumbered, only when it cannot fit numbered by itself", () => {
    // A path so long its header leaves under 200 characters of room: the
    // file is cut into plain slices, and the first, holding the hunk header
    // and the start of its added lines, cannot fit once numbered.
    const path = `src/${"deep/".repeat(62)}x.ts`;
    const diff = joinDiff(fileDiff(path, 40), fileDiff("src/a.ts", 3));
    const window = 1_500;
    const plan = planReview(diff, { windowChars: window, budgetChars: 100_000, maxParts: 50 });
    const unnumbered = plan.parts.filter((part) => !sentNumbered(part.text, window));
    expect(unnumbered.length).toBeGreaterThan(0);
    for (const part of plan.parts) expect(part.text.length).toBeLessThanOrEqual(window);
    // Such a piece goes alone; nothing else is pulled into an unnumbered part.
    for (const part of unnumbered) expect(part.files).toHaveLength(1);
    expect(plan.reviewed).toContain("src/a.ts");
    const small = plan.parts.find((part) => part.files.includes("src/a.ts"));
    expect(sentNumbered(small?.text ?? "", window)).toBe(true);
  });
});

/** A doc file whose added text is `prose`, padded to `lines` lines. */
function docDiff(path: string, prose: string, lines = 10): string {
  const body = [prose, ...Array.from({ length: lines - 1 }, (_, i) => `Line ${i} of the page.`)];
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,0 +1,${body.length} @@`,
    ...body.map((line) => `+${line}`),
  ].join("\n");
}

describe("pairDocsWithCode", () => {
  const sectionsOf = (...files: string[]) => splitDiffByFile(joinDiff(...files));

  it("pairs a doc with the code whose path it names, then by stem, then by shared path words", () => {
    const sections = sectionsOf(
      fileDiff("src/routes/changes.ts", 3),
      fileDiff("src/storage/eval-runs.ts", 3),
      fileDiff("src/ui/format.ts", 3),
      docDiff("changelog.d/si-9-fix.md", "Fixed a bug in src/ui/format.ts dates."),
      docDiff("docs/user-guide/runs.md", "How eval-runs are kept."),
      docDiff("docs/api/endpoints/changes.md", "The list endpoint."),
      docDiff("docs/api/openapi.yml", "nothing that names code"),
      fileDiff("tests/changes.test.ts", 3),
    );
    const pairs = pairDocsWithCode(sections);
    const path = (i: number | undefined) => (i === undefined ? undefined : sections[i]?.path);
    expect(path(pairs.get(3))).toBe("src/ui/format.ts");
    expect(path(pairs.get(4))).toBe("src/storage/eval-runs.ts");
    expect(path(pairs.get(5))).toBe("src/routes/changes.ts");
    // Names no code and shares no path word with any: unpaired.
    expect(pairs.has(6)).toBe(false);
    // Tests are never what a doc is paired with, nor paired themselves.
    expect(pairs.has(7)).toBe(false);
  });

  it("breaks a tie toward the earlier (more relevant) code", () => {
    const sections = sectionsOf(
      fileDiff("src/routes/changes.ts", 3),
      fileDiff("src/storage/changes.ts", 3),
      docDiff("docs/changes.md", "About changes."),
    );
    expect(pairDocsWithCode(sections).get(2)).toBe(0);
  });
});

describe("planReview keeps docs in the part with their code", () => {
  const opts = { windowChars: 10_000, budgetChars: 200_000, maxParts: 12 };
  const partOf = (plan: ReturnType<typeof planReview>, label: string) =>
    plan.parts.findIndex((part) => part.files.includes(label));

  it("puts a changelog entry and an API doc beside the code they describe", () => {
    const diff = joinDiff(
      docDiff("changelog.d/si-9-billing.md", "Billing totals now round in src/services/totals.ts."),
      docDiff("docs/api/endpoints/changes.md", "The changes endpoint lists changes."),
      fileDiff("src/routes/changes.ts", 120),
      fileDiff("src/services/billing-sync.ts", 120),
      fileDiff("src/services/totals.ts", 120),
      fileDiff("tests/totals.test.ts", 60),
    );
    const plan = planReview(diff, opts);
    expect(plan.parts.length).toBeGreaterThan(1);
    expect(partOf(plan, "changelog.d/si-9-billing.md")).toBe(
      partOf(plan, "src/services/totals.ts"),
    );
    expect(partOf(plan, "docs/api/endpoints/changes.md")).toBe(
      partOf(plan, "src/routes/changes.ts"),
    );
    expect(plan.unreviewed).toEqual([]);
    // `reviewed` stays in relevance order: docs last.
    expect(plan.reviewed.slice(-2)).toEqual([
      "changelog.d/si-9-billing.md",
      "docs/api/endpoints/changes.md",
    ]);
    for (const part of plan.parts) expect(sentNumbered(part.text, opts.windowChars)).toBe(true);
  });

  it("keeps docs last when the budget cannot read everything", () => {
    const diff = joinDiff(
      docDiff("docs/core.md", "How src/core.ts works.", 200),
      fileDiff("src/core.ts", 200),
      fileDiff("tests/core.test.ts", 200),
    );
    const plan = planReview(diff, { windowChars: 5_000, budgetChars: 20_000, maxParts: 12 });
    expect(plan.reviewed).toEqual(["src/core.ts"]);
    expect(plan.unreviewed).toEqual(["docs/core.md"]);
  });
});
