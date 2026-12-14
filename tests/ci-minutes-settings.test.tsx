/**
 * First-party CI minutes on the project settings page (SI-118 part 6): what
 * the page is given, and how it shows it.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it, vi } from "vitest";
import { type CiMinutesView, ciMinutesView } from "../src/services/ci-executor";
import { ciMinutesUsedSince } from "../src/storage/checks";
import { ProjectSettingsPage } from "../src/ui/pages/project-settings";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const PROJECT = { id: "prj_ci", namespace: "@ana", slug: "api" };
const NOW = new Date("2026-12-15T12:00:00.000Z");
const CONFIGURED = {
  CI_EXECUTOR_URL: "https://ci.example.com",
  CI_EXECUTOR_SECRET: "s".repeat(32),
};

describe("ciMinutesView", () => {
  const usage = (used: number, reserved = 0) => vi.fn(async () => ok({ used, reserved }));

  it("is null where first-party CI does not run for the project", async () => {
    const read = usage(5);
    expect(await ciMinutesView({}, PROJECT, NOW, read)).toBeNull();
    expect(
      await ciMinutesView(
        { ...CONFIGURED, CI_EXECUTOR_PROJECTS: "@stratum/stratum" },
        PROJECT,
        NOW,
        read,
      ),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads from the start of the month, and gives the limit and the reset date", async () => {
    const read = usage(12.4, 30);
    const view = await ciMinutesView(
      { ...CONFIGURED, CI_EXECUTOR_MONTHLY_MINUTES: "600" },
      PROJECT,
      NOW,
      read,
    );
    expect(read).toHaveBeenCalledWith(new Date("2026-12-01T00:00:00.000Z"));
    expect(view).toEqual({
      state: "counted",
      used: 12.4,
      reserved: 30,
      limit: 600,
      reset: "2027-01-01",
    });
  });

  it("has no limit when none is set or the project is exempt", async () => {
    for (const env of [
      CONFIGURED,
      {
        ...CONFIGURED,
        CI_EXECUTOR_MONTHLY_MINUTES: "600",
        CI_EXECUTOR_MINUTES_EXEMPT_PROJECTS: "ana/api",
      },
    ]) {
      const view = await ciMinutesView(env, PROJECT, NOW, usage(3));
      expect(view).toMatchObject({ state: "counted", used: 3, limit: null });
    }
  });

  it("says the setting is invalid without reading the minutes", async () => {
    const read = usage(3);
    const view = await ciMinutesView(
      { ...CONFIGURED, CI_EXECUTOR_MONTHLY_MINUTES: "lots" },
      PROJECT,
      NOW,
      read,
    );
    expect(view).toEqual({ state: "invalid" });
    expect(read).not.toHaveBeenCalled();
  });

  it("tells a failed read apart from zero minutes", async () => {
    const view = await ciMinutesView(CONFIGURED, PROJECT, NOW, async () => err(new Error("d1")));
    expect(view).toEqual({ state: "unavailable" });
  });
});

describe("ciMinutesUsedSince without an excluded job", () => {
  it("counts every unfinished job's hold, as the settings page needs", async () => {
    const { db, raw } = makeSqliteD1();
    const insert = raw.prepare(
      `INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status,
         secret_ref, ci_config_digest, created_at, updated_at, started_at, completed_at, deadline_at)
       VALUES (?, ?, ?, 'rev', 'test', 1, ?, 'x', 'digest', ?, ?, ?, ?, ?)`,
    );
    // A finished 10-minute step this month.
    insert.run(
      "chk_done",
      "chg_a",
      PROJECT.id,
      "passed",
      "2026-12-15T10:00:00.000Z",
      "2026-12-15T10:10:00.000Z",
      "2026-12-15T10:00:00.000Z",
      "2026-12-15T10:10:00.000Z",
      "2026-12-15T11:00:00.000Z",
    );
    // A queued job created now whose deadline leaves 20 minutes of run time.
    const created = NOW.toISOString();
    const deadline = new Date(NOW.getTime() + 20 * 60_000 + 60_000).toISOString();
    insert.run("chk_queued", "chg_b", PROJECT.id, "queued", created, created, null, null, deadline);

    const result = await ciMinutesUsedSince(
      db,
      logger,
      PROJECT.id,
      new Date("2026-12-01T00:00:00.000Z"),
      NOW,
      { deadlineAllowanceMs: 60_000 },
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.used).toBeCloseTo(10, 5);
    expect(result.data.reserved).toBeCloseTo(20, 5);
  });
});

describe("project settings show this month's CI minutes (SI-118)", () => {
  const render = (ciMinutes: CiMinutesView | undefined) =>
    renderToString(
      <ProjectSettingsPage
        project={{ name: "api", namespace: "@ana", slug: "api", createdAt: "2026-11-01T00:00:00Z" }}
        isOwner={true}
        {...(ciMinutes ? { ciMinutes } : {})}
        user={{ id: "usr_1", email: "ana@example.com", username: "ana" }}
      />,
    );
  const counted = (used: number, reserved: number, limit: number | null): CiMinutesView => ({
    state: "counted",
    used,
    reserved,
    limit,
    reset: "2027-01-01",
  });

  it("leaves the row out where first-party CI does not run", () => {
    expect(render(undefined)).not.toContain("CI minutes this month");
  });

  it("shows minutes against the limit, with a meter that says the same in words", () => {
    const html = render(counted(120.4, 0, 600));
    expect(html).toContain("CI minutes this month");
    expect(html).toContain("120 minutes of 600");
    expect(html).toContain("(20%)");
    expect(html).toContain('aria-label="CI minutes this month: 120 minutes of 600, 20% used"');
    expect(html).toContain("width: 20%");
    expect(html).toContain("The limit resets on 2027-01-01 (UTC).");
    expect(html).not.toContain("Nearly used");
    expect(html).not.toContain("Queued or running jobs");
  });

  it("counts what unfinished jobs hold toward the warning", () => {
    const html = render(counted(400, 90, 600));
    expect(html).toContain("storage-meter-warning");
    expect(html).toContain('<span class="badge badge-warning">Nearly used</span>');
    expect(html).toContain("Queued or running jobs may use up to 90 minutes more.");
  });

  it("says when new jobs are refused, and never draws the bar past the limit", () => {
    const html = render(counted(650, 0, 600));
    expect(html).toContain("storage-meter-full");
    expect(html).toContain('<span class="badge badge-error">Limit reached</span>');
    expect(html).toContain("(108%)");
    expect(html).toContain("width: 100%");
    expect(html).toContain("New CI jobs are refused until the limit resets on 2027-01-01 (UTC).");
  });

  it("is full once used and held minutes reach the limit, as the dispatch check is", () => {
    const html = render(counted(570, 30, 600));
    expect(html).toContain("Limit reached");
    expect(html).toContain("(95%)");
  });

  it("shows minutes without a meter when no limit applies", () => {
    const html = render(counted(1, 0, null));
    expect(html).toContain("1 minute this month. No monthly limit applies to this project.");
    expect(html).not.toContain("CI minutes this month:");
  });

  it("says what an invalid setting and a failed read mean", () => {
    expect(render({ state: "invalid" })).toContain("First-party CI jobs are refused right now");
    const failed = render({ state: "unavailable" });
    expect(failed).toContain("could not be read just now");
    expect(failed).not.toContain("0 minutes");
  });
});
