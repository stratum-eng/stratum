import { describe, expect, it } from "vitest";
import { barSetTotals, LAUNCH_BAR, launchBarLines, launchBarVerdict } from "./launch-bar";
import thresholdsFile from "./launch-bar.json";

const thresholds = { maxMedianDollarsPerReview: 0.06 };

describe("launch bar (SI-217, SI-413)", () => {
  it("holds only the cost bar in launch-bar.json", () => {
    expect(thresholdsFile).toEqual(thresholds);
    expect(LAUNCH_BAR).toEqual(thresholds);
    expect(Object.keys(thresholdsFile)).toEqual(["maxMedianDollarsPerReview"]);
  });

  it("passes at a median under $0.06, printing recall for information", () => {
    const verdict = launchBarVerdict(
      { barFound: 10, barExpected: 12, barMissing: 0, medianDollars: 0.041 },
      thresholds,
    );
    expect(verdict.cost.outcome).toBe("pass");
    expect(verdict.met).toBe(true);
    expect(launchBarLines(verdict)).toEqual([
      "recall (info)    0.83 (10.0 of 12 placed), for information, not a launch bar",
      "launch bar       median $0.041 of $0.060 allowed: PASS",
    ]);
  });

  it("passes with low recall and a median under $0.06: recall is not a launch bar", () => {
    // GPT-6 Luna at production settings, Dec 22: 4.3 of 25 placed.
    const verdict = launchBarVerdict(
      { barFound: 4.3, barExpected: 25, barMissing: 0, medianDollars: 0.0044 },
      thresholds,
    );
    expect(verdict.recall).toEqual({ value: 4.3 / 25, found: 4.3, expected: 25, missing: 0 });
    expect(verdict.recall).not.toHaveProperty("outcome");
    expect(verdict.cost.outcome).toBe("pass");
    expect(verdict.met).toBe(true);
    const lines = launchBarLines(verdict);
    expect(lines[0]).toBe(
      "recall (info)    0.17 (4.3 of 25 placed), for information, not a launch bar",
    );
    expect(lines.join("\n")).not.toMatch(/FAIL|needed/);
  });

  it("fails on cost at a median of $0.06 or more, whatever recall is", () => {
    for (const medianDollars of [0.06, 0.071]) {
      for (const barFound of [2, 12]) {
        const verdict = launchBarVerdict(
          { barFound, barExpected: 12, barMissing: 0, medianDollars },
          thresholds,
        );
        expect(verdict.cost.outcome).toBe("fail");
        expect(verdict.met).toBe(false);
      }
    }
    expect(
      launchBarLines(
        launchBarVerdict(
          { barFound: 11, barExpected: 12, barMissing: 0, medianDollars: 0.071 },
          thresholds,
        ),
      )[1],
    ).toBe("launch bar       median $0.071 of $0.060 allowed: FAIL");
  });

  it("says no price, and doesn't pass, when the model has no price", () => {
    const verdict = launchBarVerdict(
      { barFound: 12, barExpected: 12, barMissing: 0, medianDollars: undefined },
      thresholds,
    );
    expect(verdict.cost.outcome).toBe("unknown");
    expect(verdict.met).toBe(false);
    const line = launchBarLines(verdict)[1] ?? "";
    expect(line).toContain("no price");
    expect(line).not.toContain("PASS");
  });

  it("passes with no bar cases in the run, saying so on the recall line", () => {
    const verdict = launchBarVerdict(
      { barFound: 0, barExpected: 0, barMissing: 0, medianDollars: 0.01 },
      thresholds,
    );
    expect(verdict.recall.value).toBeUndefined();
    expect(verdict.met).toBe(true);
    expect(launchBarLines(verdict)[0]).toBe(
      "recall (info)    no bar cases (#495-#502) in this run, for information, not a launch bar",
    );
  });

  it("names bar cases a run left out beside its recall", () => {
    // One bar case run alone, all its findings placed: 100% of a subset.
    const verdict = launchBarVerdict(
      { barFound: 3, barExpected: 3, barMissing: 5, medianDollars: 0.01 },
      thresholds,
    );
    expect(verdict.met).toBe(true);
    expect(launchBarLines(verdict)[0]).toBe(
      "recall (info)    1.00 (3.0 of 3 placed; the run left out 5 of the bar cases (#495-#502)), for information, not a launch bar",
    );
  });

  it("averages the bar set over rounds and counts only #495 to #502", () => {
    const cases = [
      { name: "pr-495-a", source: { pr: 495 } },
      { name: "pr-502-b", source: { pr: 502 } },
      { name: "pr-328-c", source: { pr: 328 } },
      { name: "clean" },
    ];
    const score = (name: string, expected: number, found: number) => ({
      name,
      expected,
      found,
      foundAnywhere: found,
    });
    const totals = barSetTotals(
      cases,
      [
        score("pr-495-a", 4, 3),
        score("pr-502-b", 2, 2),
        score("pr-328-c", 5, 5),
        score("pr-495-a", 4, 4),
        score("pr-502-b", 2, 1),
        score("pr-328-c", 5, 0),
      ],
      2,
    );
    expect([...totals.barCases].sort()).toEqual(["pr-495-a", "pr-502-b"]);
    expect(totals.barExpected).toBe(6);
    expect(totals.barFound).toBe(5);
    expect(totals.barMissing).toBe(0);
    // The suite has a bar case this run left out.
    const partial = barSetTotals(cases, [], 1, [
      ...cases,
      { name: "pr-497-d", source: { pr: 497 } },
    ]);
    expect(partial.barMissing).toBe(1);
  });
});
