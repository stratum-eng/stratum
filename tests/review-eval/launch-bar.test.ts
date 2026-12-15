import { describe, expect, it } from "vitest";
import { LAUNCH_BAR, barSetTotals, launchBarLines, launchBarVerdict } from "./launch-bar";
import thresholdsFile from "./launch-bar.json";

const thresholds = { minBarRecallPlaced: 0.83, maxMedianDollarsPerReview: 0.06 };

describe("launch bar (SI-217)", () => {
  it("holds the two launch bars in launch-bar.json", () => {
    expect(thresholdsFile).toEqual(thresholds);
    expect(LAUNCH_BAR).toEqual(thresholds);
  });

  it("passes at 10 of 12 placed and a median under $0.06", () => {
    const verdict = launchBarVerdict(
      { barFound: 10, barExpected: 12, medianDollars: 0.041 },
      thresholds,
    );
    expect(verdict.recall.outcome).toBe("pass");
    expect(verdict.cost.outcome).toBe("pass");
    expect(verdict.met).toBe(true);
    expect(launchBarLines(verdict)).toEqual([
      "launch bar       recall 0.83 of 0.83 needed (10.0 of 12 placed): PASS",
      "launch bar       median $0.041 of $0.060 allowed: PASS",
    ]);
  });

  it("fails on recall at 9 of 12 placed", () => {
    const verdict = launchBarVerdict(
      { barFound: 9, barExpected: 12, medianDollars: 0.011 },
      thresholds,
    );
    expect(verdict.recall.outcome).toBe("fail");
    expect(verdict.cost.outcome).toBe("pass");
    expect(verdict.met).toBe(false);
    expect(launchBarLines(verdict)[0]).toBe(
      "launch bar       recall 0.75 of 0.83 needed (9.0 of 12 placed): FAIL",
    );
  });

  it("fails on cost at a median of $0.06 or more", () => {
    for (const medianDollars of [0.06, 0.071]) {
      const verdict = launchBarVerdict(
        { barFound: 11, barExpected: 12, medianDollars },
        thresholds,
      );
      expect(verdict.recall.outcome).toBe("pass");
      expect(verdict.cost.outcome).toBe("fail");
      expect(verdict.met).toBe(false);
    }
    expect(
      launchBarLines(
        launchBarVerdict({ barFound: 11, barExpected: 12, medianDollars: 0.071 }, thresholds),
      )[1],
    ).toBe("launch bar       median $0.071 of $0.060 allowed: FAIL");
  });

  it("says no price, and doesn't pass, when the model has no price", () => {
    const verdict = launchBarVerdict(
      { barFound: 12, barExpected: 12, medianDollars: undefined },
      thresholds,
    );
    expect(verdict.cost.outcome).toBe("unknown");
    expect(verdict.met).toBe(false);
    const line = launchBarLines(verdict)[1] ?? "";
    expect(line).toContain("no price");
    expect(line).not.toContain("PASS");
  });

  it("doesn't pass recall when the run has no bar cases", () => {
    const verdict = launchBarVerdict(
      { barFound: 0, barExpected: 0, medianDollars: 0.01 },
      thresholds,
    );
    expect(verdict.recall.outcome).toBe("unknown");
    expect(verdict.met).toBe(false);
    expect(launchBarLines(verdict)[0]).toContain("no bar cases");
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
  });
});
