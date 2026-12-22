/**
 * Report an inline evaluation to the change's pull request, and leave the pull
 * request on the verdict that stands.
 *
 * Overlapping evaluations of one change each report, and GitHub keeps the last
 * write with no compare-and-set. A run that checked the row was still its own
 * can therefore land its post after a later run's report has finished. So
 * after posting, the reporter reads the row again, and while it names another
 * run, posts that run's verdict, rebuilt from the round that run recorded.
 * Whichever report finishes last thus carries the newest verdict.
 */
import { getChange } from "../storage/changes";
import { listEvalRuns } from "../storage/eval-runs";
import type { Change, Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import type { GitHubAuthEnv } from "./app-auth";
import { type EvaluationReport, latestEvaluationReport, reportEvaluationToGitHub } from "./sync";

/**
 * How long to wait before each further attempt to read the change back. A read
 * that fails right after a post is the one case where a stale verdict could
 * otherwise be left on the pull request, so it is retried before giving up.
 * Mutable for tests.
 */
export const reportRetry = { readDelaysMs: [100, 500, 2000] };

async function readChange(
  env: Pick<Env, "DB">,
  logger: Logger,
  changeId: string,
): Promise<Change | null> {
  for (let attempt = 0; ; attempt++) {
    const read = await getChange(env.DB, logger, changeId);
    if (read.success) return read.data;
    const delay = reportRetry.readDelaysMs[attempt];
    if (delay === undefined) return null;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

export async function reportStandingVerdict(
  env: Pick<Env, "DB"> & GitHubAuthEnv,
  logger: Logger,
  args: {
    changeId: string;
    project: ProjectEntry;
    /** This run's id, as recorded with its verdict. */
    runId: string;
    /** This run's report, built from its own results. */
    report: EvaluationReport;
  },
): Promise<void> {
  const { changeId, project, runId } = args;
  let posted: string | undefined;
  // No cap on posts: a cap would end on a post that is never read back, which
  // is exactly the stale write this loop exists to correct. It ends because
  // each further post needs another verdict recorded while the previous one
  // was in flight, and every evaluation records at most once.
  while (true) {
    const row = await readChange(env, logger, changeId);
    if (row === null) {
      // Nothing more can be checked. Before any post this run has posted
      // nothing; after one, the post was this run's or the then-standing
      // verdict. The next evaluation or promotion reports again.
      logger.warn("GitHub report stopped: the change could not be read", {
        changeId,
        runId,
        posted,
      });
      return;
    }
    // Absent only where storage predates run ids; this run just wrote it.
    const standing = row.evalRunId ?? runId;
    if (standing === posted) return;
    if (posted === undefined && standing !== runId) {
      // Superseded before posting anything: the run that superseded it
      // reports, and this one must not post over it.
      logger.info("Skipping GitHub report for a superseded evaluation", {
        changeId,
        runId,
        committedRunId: standing,
      });
      return;
    }
    let report: EvaluationReport | null = args.report;
    if (standing !== runId) {
      const stored = await listEvalRuns(env.DB, logger, changeId);
      report = stored.success
        ? latestEvaluationReport(row, stored.data, { runId: standing })
        : null;
      if (report === null) {
        logger.warn("GitHub report stopped: the standing verdict's results could not be read", {
          changeId,
          runId,
          committedRunId: standing,
        });
        return;
      }
    }
    await reportEvaluationToGitHub(env, row, project, report, logger);
    posted = standing;
  }
}
