/**
 * CI_EXECUTOR_PROJECTS (SI-47): which projects may run jobs on the instance's
 * CI executor while ADR 012's per-project limits do not exist.
 */
import { describe, expect, it } from "vitest";
import {
  ciChecksPaused,
  ciExecutorProjectRefusal,
  ciMinutesLimit,
  ciMinutesMonth,
  ciMinutesRefusal,
} from "../src/services/ci-executor";

const PROJECT = {
  id: "ce7d6103-11d0-4590-87cf-d900fd68ac1e",
  namespace: "@stratum",
  slug: "stratum",
};

describe("ciExecutorProjectRefusal", () => {
  it("allows every project when the setting is unset or blank", () => {
    expect(ciExecutorProjectRefusal({}, PROJECT)).toBeNull();
    expect(ciExecutorProjectRefusal({ CI_EXECUTOR_PROJECTS: "" }, PROJECT)).toBeNull();
    expect(ciExecutorProjectRefusal({ CI_EXECUTOR_PROJECTS: " , \n" }, PROJECT)).toBeNull();
  });

  it("allows a listed project by namespace/slug, with or without the @, in any case", () => {
    for (const value of [
      "@stratum/stratum",
      "stratum/stratum",
      "@Stratum/STRATUM",
      "a/b, @stratum/stratum",
    ]) {
      expect(ciExecutorProjectRefusal({ CI_EXECUTOR_PROJECTS: value }, PROJECT)).toBeNull();
    }
  });

  it("allows a listed project by id", () => {
    expect(
      ciExecutorProjectRefusal({ CI_EXECUTOR_PROJECTS: `other/one ${PROJECT.id}` }, PROJECT),
    ).toBeNull();
  });

  it("refuses a project the list does not name, without naming the list", () => {
    const reason = ciExecutorProjectRefusal(
      { CI_EXECUTOR_PROJECTS: "@stratum/stratum" },
      { id: "prj_other", namespace: "@someone", slug: "stratum" },
    );
    expect(reason).toContain("first-party CI is not enabled for this project");
    expect(reason).toContain("CI_EXECUTOR_PROJECTS");
    expect(reason).not.toContain("@stratum/stratum");
  });

  it("does not match on the slug or namespace alone", () => {
    const env = { CI_EXECUTOR_PROJECTS: "stratum" };
    expect(ciExecutorProjectRefusal(env, PROJECT)).not.toBeNull();
    expect(
      ciExecutorProjectRefusal({ CI_EXECUTOR_PROJECTS: "@stratum/other" }, PROJECT),
    ).not.toBeNull();
  });
});

describe("ciChecksPaused", () => {
  it("pauses no project when the setting is unset or blank", () => {
    expect(ciChecksPaused({}, PROJECT)).toBe(false);
    expect(ciChecksPaused({ CI_CHECKS_PAUSED_PROJECTS: " , \n" }, PROJECT)).toBe(false);
  });

  it("pauses a listed project by namespace/slug or id, in any case", () => {
    for (const value of ["@stratum/stratum", "Stratum/Stratum", `a/b ${PROJECT.id}`]) {
      expect(ciChecksPaused({ CI_CHECKS_PAUSED_PROJECTS: value }, PROJECT)).toBe(true);
    }
  });

  it("leaves other projects alone, and does not match on the slug alone", () => {
    expect(
      ciChecksPaused(
        { CI_CHECKS_PAUSED_PROJECTS: "@stratum/stratum" },
        { id: "prj_other", namespace: "@someone", slug: "stratum" },
      ),
    ).toBe(false);
    expect(ciChecksPaused({ CI_CHECKS_PAUSED_PROJECTS: "stratum" }, PROJECT)).toBe(false);
  });
});

describe("monthly CI minutes (SI-118)", () => {
  const NOW = new Date("2026-12-14T20:00:00.000Z");

  it("has no limit when the setting is unset or blank, or the project is exempt", () => {
    expect(ciMinutesLimit({}, PROJECT)).toBeNull();
    expect(ciMinutesLimit({ CI_EXECUTOR_MONTHLY_MINUTES: " " }, PROJECT)).toBeNull();
    expect(
      ciMinutesLimit(
        {
          CI_EXECUTOR_MONTHLY_MINUTES: "60",
          CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS: "a/b, Stratum/Stratum",
        },
        PROJECT,
      ),
    ).toBeNull();
  });

  it("reads a whole number, and fails closed on anything else", () => {
    expect(ciMinutesLimit({ CI_EXECUTOR_MONTHLY_MINUTES: "600" }, PROJECT)).toEqual({ limit: 600 });
    for (const value of ["0", "-5", "1.5", "unlimited", "1e3"]) {
      expect(ciMinutesLimit({ CI_EXECUTOR_MONTHLY_MINUTES: value }, PROJECT), value).toEqual({
        invalid: true,
      });
    }
    expect(ciMinutesRefusal({ invalid: true }, 0, NOW)).toContain("CI_EXECUTOR_MONTHLY_MINUTES");
  });

  it("refuses at the limit, naming the use, the limit and the reset date", () => {
    expect(ciMinutesRefusal({ limit: 60 }, 59.9, NOW)).toBeNull();
    expect(ciMinutesRefusal({ limit: 60 }, 60.4, NOW)).toBe(
      "this project has used 60 of its 60 first-party CI minutes this month; the limit resets on 2027-01-01 (UTC)",
    );
    expect(ciMinutesRefusal(null, 10_000, NOW)).toBeNull();
  });

  it("counts calendar months in UTC", () => {
    expect(ciMinutesMonth(new Date("2026-12-31T23:59:59.000Z"))).toEqual({
      start: new Date("2026-12-01T00:00:00.000Z"),
      reset: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(ciMinutesMonth(new Date("2027-02-10T00:00:00.000Z")).reset.toISOString()).toBe(
      "2027-03-01T00:00:00.000Z",
    );
  });
});
