import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchBarVerdict } from "./launch-bar";
import {
  barRecallByRound,
  LAUNCH_BAR_COLUMNS,
  type LaunchBarRun,
  launchBarRow,
  launchBarRunsHeader,
  recordLaunchBarRow,
} from "./launch-bar-record";

// The launch-bar history (SI-232): one row per recorded run.

function run(overrides: Partial<LaunchBarRun> = {}): LaunchBarRun {
  return {
    ranAt: new Date("2026-12-16T03:00:00Z"),
    commit: "0a648a0346b3",
    reviewer: "openai openai/gpt-5.6-luna (reasoning low)",
    budget: "reviewer job, 600 s per review (wrangler.toml)",
    repeats: 1,
    recallByRound: [0.75],
    medianDollars: 0.0123,
    meanDollars: 0.0141,
    verdict: launchBarVerdict({
      barFound: 9,
      barExpected: 12,
      barMissing: 0,
      medianDollars: 0.0123,
    }),
    ...overrides,
  };
}

/** A row's cells, without the leading and trailing pipes. */
function cells(row: string): string[] {
  return row
    .slice(1, -1)
    .split("|")
    .map((c) => c.trim());
}

describe("the launch-bar row", () => {
  it("names the recall column as information, not a bar", () => {
    expect(LAUNCH_BAR_COLUMNS).toContain("Recall (info)");
    expect(LAUNCH_BAR_COLUMNS).not.toContain("Recall bar");
  });

  it("has every column, in the header's order", () => {
    const row = cells(launchBarRow(run()));
    expect(row).toHaveLength(LAUNCH_BAR_COLUMNS.length);
    expect(row).toEqual([
      "2026-12-16",
      "0a648a0346b3",
      "openai openai/gpt-5.6-luna (reasoning low)",
      "reviewer job, 600 s per review (wrangler.toml)",
      "1",
      "0.75 (9.0 of 12)",
      "$0.0123",
      "$0.0141",
      "info",
      "pass",
    ]);
  });

  it("shows the range across rounds when the run repeats", () => {
    const row = cells(
      launchBarRow(
        run({
          repeats: 3,
          recallByRound: [0.67, 0.92, 0.83],
          verdict: launchBarVerdict({
            barFound: 9.6,
            barExpected: 12,
            barMissing: 0,
            medianDollars: 0.0123,
          }),
        }),
      ),
    );
    expect(row[4]).toBe("3");
    expect(row[5]).toBe("0.80 (9.6 of 12; rounds 0.67 to 0.92)");
    expect(row[8]).toBe("info");
  });

  it('says "no price" for a model with no price, and the cost bar is unknown', () => {
    const row = cells(
      launchBarRow(
        run({
          medianDollars: undefined,
          meanDollars: undefined,
          verdict: launchBarVerdict({
            barFound: 10,
            barExpected: 12,
            barMissing: 0,
            medianDollars: undefined,
          }),
        }),
      ),
    );
    expect(row[6]).toBe("no price");
    expect(row[7]).toBe("no price");
    expect(row[8]).toBe("info");
    expect(row[9]).toBe("unknown");
  });

  it("says when the run had no bar cases or left some out", () => {
    const none = cells(
      launchBarRow(
        run({
          recallByRound: [],
          verdict: launchBarVerdict({
            barFound: 0,
            barExpected: 0,
            barMissing: 0,
            medianDollars: 0.01,
          }),
        }),
      ),
    );
    expect(none[5]).toBe("no bar cases");
    expect(none[8]).toBe("info");
    expect(none[9]).toBe("pass");
    const partial = cells(
      launchBarRow(
        run({
          verdict: launchBarVerdict({
            barFound: 3,
            barExpected: 4,
            barMissing: 5,
            medianDollars: 0.01,
          }),
        }),
      ),
    );
    expect(partial[5]).toBe("0.75 (3.0 of 4, 5 bar cases left out)");
    expect(partial[8]).toBe("info");
  });

  it("keeps a reviewer name with a pipe or a line break inside its one cell", () => {
    const row = launchBarRow(run({ reviewer: "agent codex|x\nline", commit: undefined }));
    expect(row.split("\n")).toHaveLength(1);
    expect(cells(row)).toHaveLength(LAUNCH_BAR_COLUMNS.length);
    expect(cells(row)[1]).toBe("unknown");
  });
});

describe("bar recall by round", () => {
  it("is found over expected on the bar cases, per round", () => {
    const bar = new Set(["pr495", "pr496"]);
    const scores = [
      { name: "pr495", round: 0, expected: 2, found: 1 },
      { name: "pr496", round: 0, expected: 2, found: 2 },
      { name: "other", round: 0, expected: 5, found: 0 },
      { name: "pr495", round: 1, expected: 2, found: 2 },
      { name: "pr496", round: 1, expected: 2, found: 2 },
    ];
    expect(barRecallByRound(bar, scores)).toEqual([0.75, 1]);
    expect(barRecallByRound(new Set(), scores)).toEqual([]);
  });
});

describe("recording", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "launch-bar-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the file with the bars and the header, then the row", () => {
    const path = join(dir, "launch-bar-runs.md");
    const row = launchBarRow(run());
    recordLaunchBarRow(path, row);
    const text = readFileSync(path, "utf8");
    expect(text.startsWith(launchBarRunsHeader())).toBe(true);
    expect(text).toContain("tests/review-eval/launch-bar.json");
    expect(text).toContain("is cost only: a median under\n$0.06 per review");
    expect(text).toContain("Recall is not a launch bar (product decision, Dec 22, 2026)");
    expect(text).not.toMatch(/at least \d+%/);
    expect(text).toContain(`| ${LAUNCH_BAR_COLUMNS.join(" | ")} |`);
    expect(text.endsWith(`${row}\n`)).toBe(true);
  });

  it("appends to an existing file without rewriting earlier rows", () => {
    const path = join(dir, "launch-bar-runs.md");
    // Earlier content written by hand, without a trailing newline.
    const earlier = `${launchBarRunsHeader()}| 2026-12-10 | abc | hand-written row | x | 1 | 0.5 | $0.01 | $0.01 | fail | pass |`;
    writeFileSync(path, earlier);
    const first = launchBarRow(run());
    const second = launchBarRow(run({ commit: "fedcba987654" }));
    recordLaunchBarRow(path, first);
    recordLaunchBarRow(path, second);
    const text = readFileSync(path, "utf8");
    expect(text).toBe(`${earlier}\n${first}\n${second}\n`);
  });

  it("matches the history file in the repository", () => {
    const committed = readFileSync(
      decodeURIComponent(
        new URL("../../docs/developer/launch-bar-runs.md", import.meta.url).pathname,
      ),
      "utf8",
    );
    expect(committed.startsWith(launchBarRunsHeader())).toBe(true);
  });
});
