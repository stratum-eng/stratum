import { describe, expect, it, vi } from "vitest";
import {
  applyExternalChangesRequested,
  listReviews,
  submitChangesRequested,
} from "../src/storage/change-reviews";
import {
  createChange,
  getChange,
  recordGithubPrLink,
  recordReevaluation,
  updateChangeStatus,
} from "../src/storage/changes";
import { type Change, isBehindProject } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { startedAfter } from "../src/utils/run-order";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// Inline re-evaluation records its runs, any approval dismissal and its verdict
// as one guarded batch (Stratum issue #5).

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const verdict = {
  evalRuns: [
    { evaluatorType: "secret_scan", result: { score: 1, passed: true, reason: "ok" } },
    { evaluatorType: "llm", result: { score: 0.9, passed: true, reason: "fine" } },
  ],
  status: "accepted" as const,
  opts: { evalScore: 0.95, evalPassed: true, evalReason: "ok", evaluatedSha: "sha-new" },
};

async function settledChange(db: D1Database): Promise<Change> {
  const created = await createChange(db, logger, {
    project: "p",
    projectId: "prj_1",
    workspace: "ws",
    createdByUserId: "usr_author",
  });
  if (!created.success) throw created.error;
  const settled = await updateChangeStatus(db, logger, created.data.id, "needs_changes", {
    evalScore: 0.2,
    evalPassed: false,
    evaluatedSha: "sha-old",
  });
  if (!settled.success) throw settled.error;
  return created.data;
}

function approve(raw: ReturnType<typeof makeSqliteD1>["raw"], changeId: string): void {
  raw
    .prepare(
      "INSERT INTO change_reviews (id, change_id, reviewer_id, verdict, created_at) VALUES ('rev_1', ?, 'usr_rev', 'approve', '2026-01-01T00:00:00.000Z')",
    )
    .run(changeId);
}

function evalRunCount(raw: ReturnType<typeof makeSqliteD1>["raw"], changeId: string): number {
  const row = raw
    .prepare("SELECT COUNT(*) AS n FROM eval_runs WHERE change_id = ?")
    .get(changeId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

describe("recordReevaluation", () => {
  it("records the runs, the dismissal and the verdict together", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    approve(raw, change.id);

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
    });

    expect(result.success && result.data.applied).toBe(true);
    expect(result.success && result.data.runs).toHaveLength(2);
    expect(result.success && result.data.dismissedReviewerIds).toEqual(["usr_rev"]);
    expect(evalRunCount(raw, change.id)).toBe(2);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "accepted",
      evalPassed: true,
      evaluatedSha: "sha-new",
    });
  });

  it.each(["promoted", "merged", "rejected", "reverted"] as const)(
    "writes nothing to a change %s while it was being evaluated",
    async (finalStatus) => {
      const { db, raw } = makeSqliteD1();
      const change = await settledChange(db);
      approve(raw, change.id);
      const finalized = await updateChangeStatus(db, logger, change.id, finalStatus);
      expect(finalized.success).toBe(true);

      const result = await recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: true,
      });

      expect(result.success && result.data).toEqual({
        applied: false,
        runs: [],
        dismissedReviewerIds: [],
      });
      // No orphan round for the merge gate or the change page to pick up.
      expect(evalRunCount(raw, change.id)).toBe(0);
      // The approval stands, and so does the final decision and its verdict.
      const reviews = await listReviews(db, logger, change.id);
      expect(reviews.success && reviews.data.map((r) => r.verdict)).toEqual(["approve"]);
      const read = await getChange(db, logger, change.id);
      expect(read.success && read.data).toMatchObject({
        status: finalStatus,
        evaluatedSha: "sha-old",
      });
    },
  );

  it("replaces `promoted` when the change was promoted before it was evaluated (issue #2)", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    const promoted = await updateChangeStatus(db, logger, change.id, "promoted", {
      githubHeadSha: "sha-old",
    });
    expect(promoted.success).toBe(true);

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
      fromPromoted: true,
      promotion: { count: 1, headSha: "sha-old" },
    });

    expect(result.success && result.data.applied).toBe(true);
    expect(evalRunCount(raw, change.id)).toBe(2);
    const read = await getChange(db, logger, change.id);
    // The pull request link survives: promoting again re-pushes to it.
    expect(read.success && read.data).toMatchObject({
      status: "accepted",
      evaluatedSha: "sha-new",
      githubHeadSha: "sha-old",
    });
  });

  it("does not replace a promotion that published another revision while it ran", async () => {
    // Two runs began on the change promoted at sha-old; a newer revision was
    // promoted before the slower one finished. Its verdict must not demote the
    // change, nor pin evaluatedSha back to what it judged.
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-old" });
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-newer" });

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
      fromPromoted: true,
      promotion: { count: 1, headSha: "sha-old" },
    });

    expect(result.success && result.data.applied).toBe(false);
    expect(evalRunCount(raw, change.id)).toBe(0);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "promoted",
      githubHeadSha: "sha-newer",
    });
  });

  it("replaces the same promotion it began under", async () => {
    const { db } = makeSqliteD1();
    const change = await settledChange(db);
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-old" });

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
      fromPromoted: true,
      promotion: { count: 1, headSha: "sha-old" },
    });

    expect(result.success && result.data.applied).toBe(true);
  });

  it("does not replace a re-promotion of the same revision that landed while it ran", async () => {
    // The published head is unchanged, so only the promotion count shows that
    // someone promoted the change again after this evaluation began.
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-old" });
    const before = await getChange(db, logger, change.id);
    expect(before.success && before.data.promotionCount).toBe(1);
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-old" });

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
      fromPromoted: true,
      promotion: { count: 1, headSha: "sha-old" },
    });

    expect(result.success && result.data.applied).toBe(false);
    expect(evalRunCount(raw, change.id)).toBe(0);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({ status: "promoted", promotionCount: 2 });
  });

  it("refuses a run begun under an older promotion even after the change left `promoted`", async () => {
    // Promoted, this run begins; promoted again, and a newer evaluation then
    // moved it to accepted. The status test alone would let this run through.
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-old" });
    await updateChangeStatus(db, logger, change.id, "promoted", { githubHeadSha: "sha-newer" });
    await updateChangeStatus(db, logger, change.id, "accepted", { evaluatedSha: "sha-newest" });

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
      fromPromoted: true,
      promotion: { count: 1, headSha: "sha-old" },
    });

    expect(result.success && result.data.applied).toBe(false);
    expect(evalRunCount(raw, change.id)).toBe(0);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.evaluatedSha).toBe("sha-newest");
  });

  it("lets the verdict of the run that started later stand, on the same revision too", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    const later = { id: "erun_later", startedAt: "2026-12-05T10:00:02.000Z" };
    const earlier = { id: "erun_earlier", startedAt: "2026-12-05T10:00:01.000Z" };

    const first = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      status: "needs_changes",
      dismissApprovals: false,
      run: later,
    });
    const second = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run: earlier,
    });

    expect(first.success && first.data.applied).toBe(true);
    expect(second.success && second.data.applied).toBe(false);
    expect(evalRunCount(raw, change.id)).toBe(2);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "needs_changes",
      evalRunId: "erun_later",
      evalRequestedAt: later.startedAt,
    });
  });

  it("records a run that started after the last recorded one", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run: { id: "erun_1", startedAt: "2026-12-05T10:00:01.000Z" },
    });

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run: { id: "erun_2", startedAt: "2026-12-05T10:00:02.000Z" },
    });

    expect(result.success && result.data.applied).toBe(true);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.evalRunId).toBe("erun_2");
    // Each round ends in the id of the run that recorded it.
    const rounds = raw
      .prepare("SELECT DISTINCT round_id FROM eval_runs WHERE change_id = ? ORDER BY round_id")
      .all(change.id) as Array<{ round_id: string }>;
    expect(rounds.map((r) => r.round_id.split("#")[1])).toEqual(["erun_1", "erun_2"]);
  });

  it("orders two runs started in the same millisecond by run id, whichever records first", async () => {
    const startedAt = "2026-12-05T10:00:01.000Z";
    const low = { id: "erun_a", startedAt };
    const high = { id: "erun_b", startedAt };
    for (const [firstRun, secondRun] of [
      [low, high],
      [high, low],
    ] as const) {
      const { db } = makeSqliteD1();
      const change = await settledChange(db);
      await recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: false,
        run: firstRun,
      });
      const second = await recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: false,
        run: secondRun,
      });

      // The same run's verdict stands in both orders, and the route's
      // `startedAfter` agrees with the guard about which one that is.
      expect(second.success && second.data.applied).toBe(secondRun === high);
      const read = await getChange(db, logger, change.id);
      expect(read.success && read.data.evalRunId).toBe("erun_b");
      expect(startedAfter(high, low)).toBe(true);
      expect(startedAfter(low, high)).toBe(false);
    }
  });

  it.each(["merged", "rejected", "reverted"] as const)(
    "still writes nothing to a promoted change that was %s while it was evaluated",
    async (finalStatus) => {
      const { db, raw } = makeSqliteD1();
      const change = await settledChange(db);
      await updateChangeStatus(db, logger, change.id, finalStatus);

      const result = await recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: true,
        fromPromoted: true,
      });

      expect(result.success && result.data.applied).toBe(false);
      expect(evalRunCount(raw, change.id)).toBe(0);
    },
  );

  it("replaces `evaluating`, with its rows and its verdict agreeing", async () => {
    // A change queued on an instance whose evaluation queue was since unbound:
    // re-evaluating inline is how it gets a verdict.
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    raw.prepare("UPDATE changes SET status = 'evaluating' WHERE id = ?").run(change.id);
    approve(raw, change.id);

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: true,
    });

    expect(result.success && result.data.applied).toBe(true);
    expect(evalRunCount(raw, change.id)).toBe(2);
    expect(result.success && result.data.dismissedReviewerIds).toEqual(["usr_rev"]);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("accepted");
  });

  it("writes nothing to a change that no longer exists", async () => {
    const { db, raw } = makeSqliteD1();

    const result = await recordReevaluation(db, logger, {
      changeId: "chg_gone",
      ...verdict,
      dismissApprovals: true,
    });

    expect(result.success && result.data.applied).toBe(false);
    expect(evalRunCount(raw, "chg_gone")).toBe(0);
  });

  it("keeps approvals when not asked to dismiss them and the pins are unchanged", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    approve(raw, change.id);

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      opts: { ...verdict.opts, evaluatedSha: "sha-old" },
      dismissApprovals: false,
    });

    expect(result.success && result.data.dismissedReviewerIds).toEqual([]);
    const reviews = await listReviews(db, logger, change.id);
    expect(reviews.success && reviews.data).toHaveLength(1);
  });

  it("dismisses approvals given for pins an overlapping evaluation set after this one read the row", async () => {
    // This run read the change at sha-old/base-old and judged that same pair,
    // so it was not asked to dismiss. Meanwhile another run re-pinned the
    // base, and a reviewer approved that diff.
    const { db, raw } = makeSqliteD1();
    const change = await settledChange(db);
    raw.prepare("UPDATE changes SET base_sha = 'base-new' WHERE id = ?").run(change.id);
    approve(raw, change.id);

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      opts: { ...verdict.opts, evaluatedSha: "sha-old", baseSha: "base-old" },
      dismissApprovals: false,
    });

    expect(result.success && result.data.dismissedReviewerIds).toEqual(["usr_rev"]);
    const reviews = await listReviews(db, logger, change.id);
    expect(reviews.success && reviews.data).toHaveLength(0);
  });

  it("keeps approvals on a row with no recorded pins", async () => {
    const { db, raw } = makeSqliteD1();
    const created = await createChange(db, logger, { project: "p", workspace: "ws" });
    if (!created.success) throw created.error;
    raw
      .prepare("UPDATE changes SET evaluated_sha = NULL, base_sha = NULL WHERE id = ?")
      .run(created.data.id);
    approve(raw, created.data.id);

    const result = await recordReevaluation(db, logger, {
      changeId: created.data.id,
      ...verdict,
      opts: { ...verdict.opts, baseSha: "base-new" },
      dismissApprovals: false,
    });

    expect(result.success && result.data.applied).toBe(true);
    expect(result.success && result.data.dismissedReviewerIds).toEqual([]);
  });

  // SI-56: a promoted pull request that conflicts with main is fixed in place.
  // The workspace is brought up to date with the project (merged or rebased),
  // re-evaluated, and promoted again to the same pull request.
  it("keeps the pull request when a promoted change is re-evaluated on a newer base (SI-56)", async () => {
    const { db } = makeSqliteD1();
    const change = await settledChange(db);
    await updateChangeStatus(db, logger, change.id, "promoted", {
      githubHeadSha: "sha-old",
      baseSha: "main-old",
      forkPointSha: "main-old",
    });
    await recordGithubPrLink(db, logger, change.id, {
      githubOwner: "acme",
      githubRepo: "widgets",
      githubBranch: `stratum/${change.id}`,
      githubPrNumber: 7,
      githubPrUrl: "https://github.com/acme/widgets/pull/7",
      githubPrState: "open",
    });

    // The workspace now holds main-new: its fork point is the project's tip.
    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      opts: {
        ...verdict.opts,
        evaluatedSha: "sha-up-to-date",
        baseSha: "main-new",
        forkPointSha: "main-new",
      },
      dismissApprovals: true,
      fromPromoted: true,
      promotion: { count: 1, headSha: "sha-old" },
    });

    expect(result.success && result.data.applied).toBe(true);
    const read = await getChange(db, logger, change.id);
    if (!read.success) throw read.error;
    expect(read.data).toMatchObject({
      status: "accepted",
      evaluatedSha: "sha-up-to-date",
      baseSha: "main-new",
      forkPointSha: "main-new",
      // What promoting again reuses: the same branch and pull request.
      githubBranch: `stratum/${change.id}`,
      githubPrNumber: 7,
      githubPrState: "open",
      // Still the revision on GitHub until the next promotion pushes this one.
      githubHeadSha: "sha-old",
    });
    // Not behind: promotion and the merge paths take it as it stands.
    expect(isBehindProject(read.data)).toBe(false);
  });
});

// A request for changes that lands while an inline run is in progress survives
// its passing verdict, as on the queued path (SI-6).
describe("recordReevaluation and a request for changes made during the run", () => {
  /** A run that starts now, strictly after anything the test did before. */
  async function startRun(id: string) {
    await tick();
    const run = { id, startedAt: new Date().toISOString() };
    await tick();
    return run;
  }

  /** Lets the clock move on, so two steps never share a millisecond. */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

  async function requestChanges(db: D1Database, changeId: string, reviewerId = "usr_rev") {
    const requested = await submitChangesRequested(db, logger, { changeId, reviewerId });
    if (!requested.success) throw requested.error;
    expect(requested.data.status).toBe("needs_changes");
  }

  async function acceptedChange(db: D1Database): Promise<Change> {
    const change = await settledChange(db);
    const accepted = await updateChangeStatus(db, logger, change.id, "accepted");
    if (!accepted.success) throw accepted.error;
    return change;
  }

  it("records a passing run's results but leaves the change `needs_changes`", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await acceptedChange(db);
    const run = await startRun("erun_1");
    await requestChanges(db, change.id);

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run,
    });

    expect(result.success && result.data.applied).toBe(true);
    expect(evalRunCount(raw, change.id)).toBe(2);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "needs_changes",
      evalPassed: true,
      evaluatedSha: "sha-new",
      evalRunId: "erun_1",
    });
  });

  it("keeps a GitHub changes-requested review that landed during the run", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    const run = await startRun("erun_1");
    const applied = await applyExternalChangesRequested(db, logger, change.id);
    expect(applied.success && applied.data).toBe("needs_changes");

    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run,
    });

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("needs_changes");
  });

  it("keeps the request when an overlapping run started after it", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    const first = await startRun("erun_1");
    await requestChanges(db, change.id);
    // A second run starts before the first one records.
    await startRun("erun_2");

    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run: first,
    });

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("needs_changes");
  });

  it("lets a run started after the request clear it to `accepted`", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    await requestChanges(db, change.id);
    // The fixes are in; the run starts strictly after the request.
    const run = await startRun("erun_1");

    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run,
    });

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("accepted");
  });

  it("lands a passing run with no request during it on `accepted`", async () => {
    const { db } = makeSqliteD1();
    const change = await settledChange(db);
    const run = await startRun("erun_1");

    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run,
    });

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("accepted");
  });

  it("lands a failing run on `needs_changes` whether or not a request came in", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    const run = await startRun("erun_1");
    await requestChanges(db, change.id);

    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      status: "needs_changes",
      opts: { ...verdict.opts, evalPassed: false, evalScore: 0.1 },
      dismissApprovals: false,
      run,
    });

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({ status: "needs_changes", evalPassed: false });
  });

  it("keeps a GitHub request for a later run when an earlier one records first", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    const first = await startRun("erun_1");
    const second = await startRun("erun_2");
    // Lands after both started, so it holds back both passes.
    const applied = await applyExternalChangesRequested(db, logger, change.id);
    expect(applied.success && applied.data).toBe("needs_changes");

    for (const run of [first, second]) {
      await recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: false,
        run,
      });
    }

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "needs_changes",
      evalRunId: "erun_2",
    });
  });

  it("still discards the verdict on a change merged meanwhile", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await acceptedChange(db);
    const run = await startRun("erun_1");
    await requestChanges(db, change.id);
    await updateChangeStatus(db, logger, change.id, "merged");

    const result = await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run,
    });

    expect(result.success && result.data.applied).toBe(false);
    expect(evalRunCount(raw, change.id)).toBe(0);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("merged");
  });

  it("keeps a GitHub request made between two runs' starts for the earlier run (SI-112)", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    const earlier = await startRun("erun_1");
    const applied = await applyExternalChangesRequested(db, logger, change.id);
    expect(applied.success && applied.data).toBe("needs_changes");
    // Started after the request, then failed without a verdict.
    await startRun("erun_2");

    await recordReevaluation(db, logger, {
      changeId: change.id,
      ...verdict,
      dismissApprovals: false,
      run: earlier,
    });

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "needs_changes",
      evalRunId: "erun_1",
    });
  });

  it("lets the later of two runs clear a request made before it started (SI-112)", async () => {
    const { db } = makeSqliteD1();
    const change = await acceptedChange(db);
    const earlier = await startRun("erun_1");
    await applyExternalChangesRequested(db, logger, change.id);
    const later = await startRun("erun_2");

    for (const run of [earlier, later]) {
      await recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: false,
        run,
      });
    }

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({ status: "accepted", evalRunId: "erun_2" });
  });

  it("stamps a request with its time, for a Stratum review and a GitHub one alike", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await acceptedChange(db);
    const stampOf = () => {
      const row = raw
        .prepare("SELECT changes_requested_at AS at FROM changes WHERE id = ?")
        .get(change.id) as { at: string | null };
      return row.at;
    };
    expect(stampOf()).toBeNull();

    await requestChanges(db, change.id);
    const first = stampOf();
    const reviews = await listReviews(db, logger, change.id);
    expect(reviews.success && reviews.data[0]?.createdAt).toBe(first);

    await tick();
    await updateChangeStatus(db, logger, change.id, "accepted");
    await applyExternalChangesRequested(db, logger, change.id);
    expect(String(stampOf()) > String(first)).toBe(true);
  });

  it("holds back the runs in progress for a request flagged with no time, and no later run", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await acceptedChange(db);
    const first = await startRun("erun_1");
    const second = await startRun("erun_2");
    // Flagged by code older than the time column, during an upgrade, while
    // both runs are in progress.
    raw
      .prepare(
        "UPDATE changes SET changes_requested_during_eval = 1, changes_requested_at = NULL, status = 'needs_changes' WHERE id = ?",
      )
      .run(change.id);
    const stampOf = () =>
      (
        raw
          .prepare("SELECT changes_requested_at AS at FROM changes WHERE id = ?")
          .get(change.id) as { at: string | null }
      ).at;
    const record = (run: { id: string; startedAt: string }) =>
      recordReevaluation(db, logger, {
        changeId: change.id,
        ...verdict,
        dismissApprovals: false,
        run,
      });

    await record(first);
    let read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("needs_changes");
    // Stamped with the verdict's time, after both runs started.
    expect(String(stampOf()) > second.startedAt).toBe(true);

    // The other run in progress may have seen the request arrive too.
    await record(second);
    read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("needs_changes");

    const third = await startRun("erun_3");
    await record(third);
    read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("accepted");
  });

  it("keeps the later request time when two requests commit out of order", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await acceptedChange(db);
    // A request stamped later committed first.
    const later = "2999-01-01T00:00:00.000Z";
    raw.prepare("UPDATE changes SET changes_requested_at = ? WHERE id = ?").run(later, change.id);

    await applyExternalChangesRequested(db, logger, change.id);
    await updateChangeStatus(db, logger, change.id, "accepted");
    await requestChanges(db, change.id);

    const row = raw
      .prepare("SELECT changes_requested_at AS at FROM changes WHERE id = ?")
      .get(change.id) as { at: string };
    expect(row.at).toBe(later);
  });
});
