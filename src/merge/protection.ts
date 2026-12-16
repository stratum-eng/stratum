import { CI_CONFIG_PATH, type CiConfig, requiredCiStepNames } from "../evaluation/ci-config";
import { diffTouchesGitHubConfig, diffTouchesProtectedConfig } from "../evaluation/policy-loader";
import type { EvalPolicy, GitHubChecksEvaluatorConfig } from "../evaluation/types";
import { countApprovals } from "../storage/change-reviews";
import { type CheckRun, latestChecksForRevision, projectHasCiRuns } from "../storage/checks";
import { listEvalRuns } from "../storage/eval-runs";
import { type PushMirrorMode, pushMirrorMode } from "../storage/push-mirrors";
import type { Change } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

export interface ProtectionVerdict {
  allowed: boolean;
  /** Human-readable reasons the merge is blocked. Empty when allowed. */
  reasons: string[];
}

/**
 * Evaluate the policy's merge-protection rules against a change.
 *
 * Required evaluators check the LATEST run per evaluator type — an earlier
 * failed run that was superseded by a passing re-run does not block.
 */
export async function checkMergeProtection(
  db: D1Database,
  logger: Logger,
  change: Change,
  policy: EvalPolicy,
): Promise<Result<ProtectionVerdict, AppError>> {
  // Fail closed on a malformed policy file rather than silently running on the
  // permissive default.
  if (policy.configError) {
    return ok({ allowed: false, reasons: [policy.configError] });
  }

  // No verdict yet (#412). Checked before anything else so a pending run can
  // never be read as "no rules apply": a policy with no merge block would
  // otherwise allow it below. Once the run has recorded its result the change
  // leaves `evaluating` and every rule after this applies exactly as before.
  if (change.status === "evaluating") {
    return ok({ allowed: false, reasons: ["Evaluation is still pending"] });
  }

  const merge = policy.merge;
  // In forge mode a change that edits `.github/` ran its own workflows on its
  // GitHub checks pull request, so it needs a human approval like one that
  // edits `.stratum/` (SI-301). Asked before the early return below, which
  // would otherwise let it through on a policy with no merge block.
  const githubConfig = await forgeGitHubConfigNeedsApproval(db, logger, change);
  // A change that edits the merge-protection config is gated even when the policy
  // has no merge block at all (SA-3), so we can't early-return on a missing merge.
  // Nor on a project whose only gate is its `.stratum/ci.yaml` (#415): every
  // step in that file is a required check whether or not a policy file exists.
  if (
    !merge &&
    !change.touchesProtectedConfig &&
    !githubConfig &&
    policy.ci === undefined &&
    policy.ciUnverified !== true
  ) {
    return ok({ allowed: true, reasons: [] });
  }

  const reasons: string[] = [];

  if (merge?.requiredEvaluators && merge.requiredEvaluators.length > 0) {
    const runsResult = await listEvalRuns(db, logger, change.id);
    if (!runsResult.success) {
      return err(
        runsResult.error instanceof AppError
          ? runsResult.error
          : new AppError(runsResult.error.message, "DATABASE_ERROR", 500),
      );
    }

    // Two passes, because a type can appear both across rounds and within one.
    // The newest round wins over older ones — a re-evaluation must be able to
    // clear an earlier failure — but *within* that round every run of a type is
    // folded with AND, the same rule `requiredEvaluatorReasons` applies to the
    // in-memory path. A policy may declare the same type more than once (two
    // webhook receivers, two diff evaluators), and last-write-wins let a
    // passing duplicate mask a failing sibling recorded moments earlier (#336).
    //
    // Rounds are identified by `roundId`, not by equal `ranAt`: two passes can
    // share a millisecond, and reading them as one round would AND a superseded
    // failure into a later pass that passed, blocking the change until someone
    // re-evaluated again. `roundId` sorts chronologically as a string (it is
    // timestamp-prefixed, see recordEvalRuns), so the newest round is a plain
    // max. Rows predating migration 048 have none; they fall back to `ranAt`,
    // which is what grouping meant before the column existed.
    const roundKey = (run: { roundId?: string; ranAt: string }): string => run.roundId ?? run.ranAt;

    const latestRoundByType = new Map<string, string>();
    for (const run of runsResult.data) {
      const current = latestRoundByType.get(run.evaluatorType);
      const key = roundKey(run);
      if (current === undefined || key > current) {
        latestRoundByType.set(run.evaluatorType, key);
      }
    }

    const latestByType = new Map<string, { passed: boolean }>();
    for (const run of runsResult.data) {
      if (roundKey(run) !== latestRoundByType.get(run.evaluatorType)) continue;
      const current = latestByType.get(run.evaluatorType);
      latestByType.set(run.evaluatorType, { passed: (current?.passed ?? true) && run.passed });
    }

    for (const required of merge.requiredEvaluators) {
      const latest = latestByType.get(required);
      if (!latest) {
        reasons.push(`Required evaluator '${required}' has not run`);
      } else if (!latest.passed) {
        reasons.push(`Required evaluator '${required}' failed`);
      }
    }
  }

  const requiredChecks = requiredCheckNames(policy);
  if (requiredChecks.length > 0 || policy.ci !== undefined || policy.ciUnverified === true) {
    // Read for the evaluated revision only (#414). A change with nothing
    // pinned has no checks to read, and every required one is then missing.
    let latest: CheckRun[] = [];
    if (change.evaluatedSha !== undefined) {
      const checksResult = await latestChecksForRevision(
        db,
        logger,
        change.id,
        change.evaluatedSha,
      );
      if (!checksResult.success) {
        return err(new AppError(checksResult.error.message, "DATABASE_ERROR", 500));
      }
      latest = checksResult.data;
    }
    // First: were the CI steps run under the step list the base declares NOW?
    // A step that was not is reported once, as stale, and left out of the
    // status rule below — "passed" under a different step list is not a pass,
    // and "failed" under one is not this gate's failure either.
    const stale = staleCiSteps(latest, policy.ci);
    if (stale.length > 0) reasons.push(ciMismatchReason(stale));
    // The same question for checks read from GitHub Actions (SI-301): a run
    // that did not come from GitHub, or from a workflow the base no longer
    // names, is not this gate's pass or failure.
    const notFromGitHub = githubChecksNotFromGitHub(latest, policy, requiredChecks);
    for (const name of notFromGitHub) reasons.push(githubCheckReason(name));
    stale.push(...notFromGitHub);
    // The base branch could not be read at all, so its step list is unknown.
    // For a project that runs first-party CI, "unknown" must not mean "no
    // steps required": a failed step would stop gating for as long as the read
    // fails, and a change opened during the outage would never be tested at
    // all. Asked of the project, not of this revision — a revision evaluated
    // while the base was unreadable has no runs to find.
    if (policy.ciUnverified === true) {
      const ran = await projectHasCiRuns(db, logger, change);
      if (!ran.success) return err(new AppError(ran.error.message, "DATABASE_ERROR", 500));
      if (ran.data) reasons.push(CI_UNVERIFIED_REASON);
    }
    // A required GitHub check with no run at all is, in layer mode, one this
    // project never runs here: the change merges on GitHub, where branch
    // protection gates on the same job. The reason says so, so it is read
    // only when such a check is missing.
    const fromGitHub = new Set(githubChecksEntryOf(policy)?.checks ?? []);
    const missingFromGitHub = requiredChecks.some(
      (name) => fromGitHub.has(name) && !latest.some((check) => check.name === name),
    );
    const mode: PushMirrorMode =
      missingFromGitHub && change.projectId !== undefined
        ? await pushMirrorMode(db, logger, change.projectId)
        : "unknown";
    reasons.push(
      ...requiredCheckReasons(
        latest,
        requiredChecks.filter((name) => !stale.includes(name)),
        new Date(),
        { names: fromGitHub, mode },
      ),
    );
  }

  // A change that edits the merge-protection config must always carry at least
  // one human approval, even if the policy sets requiredApprovals: 0 — otherwise
  // a writer could relax protection (allowForce, drop evaluators, zero approvals)
  // in a change that merges with no human ever looking (SA-3).
  const requiredApprovals = Math.max(
    merge?.requiredApprovals ?? 0,
    change.touchesProtectedConfig ? 1 : 0,
    githubConfig ? 1 : 0,
  );
  if (requiredApprovals > 0) {
    // The change author's own approval must not count toward requiredApprovals —
    // otherwise a lone writer opens a change, approves it, and self-merges.
    // createdByUserId is the acting user (or an agent's owner); NULL on legacy
    // rows, where no author is excluded.
    const approvalsResult = await countApprovals(db, logger, change.id, change.createdByUserId);
    if (!approvalsResult.success) return err(approvalsResult.error);
    if (approvalsResult.data < requiredApprovals) {
      reasons.push(
        `Requires ${requiredApprovals} approval${requiredApprovals === 1 ? "" : "s"}, has ${approvalsResult.data}`,
      );
    }
  }

  if (reasons.length > 0) {
    logger.info("Merge blocked by branch protection", { changeId: change.id, reasons });
  }
  return ok({ allowed: reasons.length === 0, reasons });
}

/**
 * Whether a change needs a human approval because it edits `.github/` in a
 * forge-mode project (SI-301). A mirror that cannot be read counts as forge
 * mode, which only asks for an approval. A change last evaluated before the
 * flag existed (migration 115) has none and is not asked: evaluating it again
 * sets it.
 */
export async function forgeGitHubConfigNeedsApproval(
  db: D1Database,
  logger: Logger,
  change: Pick<Change, "touchesGitHubConfig" | "projectId">,
): Promise<boolean> {
  if (change.touchesGitHubConfig !== true || change.projectId === undefined) return false;
  return (await pushMirrorMode(db, logger, change.projectId)) !== "layer";
}

/** The base policy's `github_checks` entry, if any. */
function githubChecksEntryOf(
  policy: Pick<EvalPolicy, "evaluators">,
): GitHubChecksEvaluatorConfig | undefined {
  return policy.evaluators.find(
    (entry): entry is GitHubChecksEvaluatorConfig => entry.type === "github_checks",
  );
}

/**
 * Required checks the base policy reads from GitHub Actions whose newest run
 * on the evaluated revision is not one (SI-301): never dispatched as a GitHub
 * check (a name that used to belong to a project runner, a project in layer
 * mode), or passed on a workflow file the base's entry no longer names.
 */
export function githubChecksNotFromGitHub(
  latest: Array<Pick<CheckRun, "name" | "status" | "source" | "githubWorkflowPath">>,
  policy: Pick<EvalPolicy, "evaluators">,
  required: string[],
): string[] {
  const entry = githubChecksEntryOf(policy);
  if (entry === undefined) return [];
  const byName = new Map(latest.map((check) => [check.name, check]));
  return entry.checks.filter((name) => {
    if (!required.includes(name)) return false;
    const check = byName.get(name);
    if (check === undefined) return false;
    if (check.source !== "github_actions") return true;
    return (
      check.status === "passed" &&
      (check.githubWorkflowPath === undefined ||
        !entry.workflows.includes(check.githubWorkflowPath))
    );
  });
}

/**
 * Why a required GitHub Actions check with no run blocks (SI-301). In layer
 * mode that is by design, not a fault: the change merges on GitHub, whose
 * branch protection gates on the same job, so a merge in Stratum is refused
 * and the reason says where to merge instead.
 */
export function missingGitHubCheckReason(name: string, mode: PushMirrorMode): string {
  switch (mode) {
    case "layer":
      return `Required check '${name}' runs on GitHub Actions, and this project merges on GitHub (layer mode): merge the change's pull request on GitHub, where branch protection gates on the same job. Stratum fills GitHub checks itself only for a project that mirrors to GitHub (forge mode)`;
    case "forge":
      return `Required check '${name}' has not been reported for the evaluated revision. It runs on GitHub Actions: re-evaluate the change to send it there`;
    case "unknown":
      return `Required check '${name}' has not been reported for the evaluated revision. It runs on GitHub Actions, which Stratum reads only for a project that mirrors to GitHub; re-evaluate the change if this one does`;
  }
}

/** Why a required GitHub check whose run is not a GitHub one blocks. */
function githubCheckReason(name: string): string {
  return `Required check '${name}' has no result from an allowed GitHub Actions workflow for the evaluated revision; re-evaluate the change`;
}

/**
 * Same reason strings `checkMergeProtection` produces for `requiredEvaluators`,
 * but sourced from an in-memory list of evaluation runs instead of a change's
 * persisted `eval_runs` history. Exported separately so it's independently
 * testable — see `checkResolutionMergeProtection` for why a manual conflict
 * resolution needs this instead of the DB-backed check.
 */
export function requiredEvaluatorReasons(
  evalRuns: Array<{ evaluatorType: string; result: { passed: boolean } }>,
  requiredEvaluators: string[] | undefined,
): string[] {
  if (!requiredEvaluators || requiredEvaluators.length === 0) return [];

  const passedByType = new Map<string, boolean>();
  for (const { evaluatorType, result } of evalRuns) {
    // A policy may list the same evaluator type more than once (e.g. two diff
    // evaluators with different forbiddenPatterns). Fold duplicates with AND:
    // a required type passes only when every run of it passed, so a passing
    // duplicate can never mask a failure.
    passedByType.set(evaluatorType, (passedByType.get(evaluatorType) ?? true) && result.passed);
  }

  const reasons: string[] = [];
  for (const required of requiredEvaluators) {
    const passed = passedByType.get(required);
    if (passed === undefined) {
      reasons.push(`Required evaluator '${required}' has not run`);
    } else if (!passed) {
      reasons.push(`Required evaluator '${required}' failed`);
    }
  }
  return reasons;
}

/**
 * Every check name a merge must see `passed`: the policy's
 * `merge.requiredChecks`, plus every step of the base branch's
 * `.stratum/ci.yaml` that is not marked optional (#415). A CI step is required
 * by being listed; a project does not have to repeat it in the policy file.
 */
export function requiredCheckNames(policy: Pick<EvalPolicy, "merge" | "ci">): string[] {
  const names = new Set(policy.merge?.requiredChecks ?? []);
  for (const name of policy.ci ? requiredCiStepNames(policy.ci) : []) names.add(name);
  return [...names];
}

/**
 * The CI steps whose newest run on the evaluated revision was NOT dispatched
 * from the base branch's current `.stratum/ci.yaml` (#415) — optional steps
 * included.
 *
 * Each first-party run records the digest of the config it was dispatched
 * under, and the digest covers the whole file: every step's name, command,
 * timeout and optional flag, the job's limit, its size and its extra hosts. So
 * a step counts as current only if its run carries today's digest, which fails
 * closed on every way the two can drift apart — a step added to the base after
 * the dispatch (no run), a step whose command changed (old digest), a step
 * that became required, a name that used to belong to a project runner (no
 * digest at all), a job that was never dispatched. Re-evaluating the change
 * dispatches again from the current file and clears it.
 */
export function staleCiSteps(
  latest: Array<Pick<CheckRun, "name" | "ciConfigDigest">>,
  ci: CiConfig | undefined,
): string[] {
  if (ci === undefined) return [];
  const byName = new Map(latest.map((check) => [check.name, check]));
  return ci.steps
    .filter((step) => byName.get(step.name)?.ciConfigDigest !== ci.digest)
    .map((step) => step.name);
}

const CI_UNVERIFIED_REASON = `This project runs first-party CI, but ${CI_CONFIG_PATH} could not be read from the base branch to confirm which steps are required; try again`;

/** The block reason for CI steps whose runs predate the base's current `ci.yaml`. */
function ciMismatchReason(stale: string[]): string {
  const names = stale.map((name) => `'${name}'`).join(", ");
  return `CI step${stale.length === 1 ? "" : "s"} ${names} ${stale.length === 1 ? "has" : "have"} not run for the evaluated revision under the base branch's current ${CI_CONFIG_PATH}; re-evaluate the change`;
}

/**
 * Why each required check blocks, given the latest run of every check on the
 * evaluated revision (#414). Empty when all of them have passed.
 *
 * Fails closed on everything that is not `passed`: a check that was never
 * dispatched for this revision, one still `queued` or `running`, one that
 * `failed`, and one that `errored`. Only a terminal `passed` on the newest
 * attempt opens the gate, so a runner that never reports — or a deadline sweep
 * that has not run yet — can never be read as a pass. A pending run past its
 * deadline is reported as overdue even before the sweep has flipped it.
 *
 * @param latest - Newest attempt per check name for the evaluated revision
 */
export function requiredCheckReasons(
  latest: Array<Pick<CheckRun, "name" | "status" | "deadlineAt">>,
  requiredChecks: string[] | undefined,
  now: Date,
  /**
   * Names read from GitHub Actions (SI-301), whose missing run says where it
   * runs, and the project's mode, which decides what that reason says.
   */
  github: { names: ReadonlySet<string>; mode: PushMirrorMode } = {
    names: new Set(),
    mode: "unknown",
  },
): string[] {
  if (!requiredChecks || requiredChecks.length === 0) return [];

  const byName = new Map(latest.map((check) => [check.name, check]));
  const nowIso = now.toISOString();
  const reasons: string[] = [];
  for (const required of requiredChecks) {
    const check = byName.get(required);
    if (!check) {
      reasons.push(
        github.names.has(required)
          ? missingGitHubCheckReason(required, github.mode)
          : `Required check '${required}' has not been reported for the evaluated revision`,
      );
      continue;
    }
    switch (check.status) {
      case "passed":
        break;
      case "queued":
      case "running":
        reasons.push(
          check.deadlineAt <= nowIso
            ? `Required check '${required}' did not report before its deadline`
            : `Required check '${required}' is ${check.status === "queued" ? "queued" : "still running"}`,
        );
        break;
      case "failed":
        reasons.push(`Required check '${required}' failed`);
        break;
      default:
        // `errored`, and any status a future migration adds: not a pass.
        reasons.push(`Required check '${required}' errored`);
    }
  }
  return reasons;
}

/**
 * Merge-protection check for a manual conflict resolution (issue #260,
 * SA-5 follow-up).
 *
 * A manual resolution has no Change row of its own — its content exists only
 * as the caller-supplied {file, content} pairs, evaluated once, inline, right
 * before resolveConflict pushes. That shapes two deliberate differences from
 * `checkMergeProtection`:
 *
 * - `requiredEvaluators` is checked against the `evalRuns` this exact
 *   resolution diff just produced (passed in), not a DB history keyed by some
 *   change id — there is no earlier row for THIS content, and the whole point
 *   of this gate is judging it, not whatever an earlier, different diff
 *   scored.
 * - `requiredApprovals` is checked against the approvals already recorded on
 *   `originatingChange`, the Change whose merge attempt produced this
 *   conflict. Resolving a conflict is part of landing that already-reviewed
 *   change, not a new change of its own — there is no UI to grant a fresh
 *   approval against the exact resolved bytes — so it reuses that change's
 *   review trail (still excluding the change author's own approval, same as
 *   `checkMergeProtection`). When no originating change is known (only
 *   possible for a conflict recorded before this check existed), any
 *   required approval fails closed rather than being silently skipped.
 *
 * `touchesProtectedConfig` is computed fresh from the resolution's own diff
 * rather than copied from the originating change: the resolution can add,
 * remove, or leave alone a `.stratum/policy.yaml` edit independently of what
 * the original change's diff did (SA-3).
 */
export async function checkResolutionMergeProtection(
  db: D1Database,
  logger: Logger,
  args: {
    diff: string;
    evalRuns: Array<{ evaluatorType: string; result: { passed: boolean } }>;
    originatingChange?: { id: string; createdByUserId?: string };
    /** The project the resolution writes to. Needed to ask whether it has ever
     * run first-party CI, when the base branch could not be read (#415). */
    projectId?: string;
  },
  policy: EvalPolicy,
): Promise<Result<ProtectionVerdict, AppError>> {
  if (policy.configError) {
    return ok({ allowed: false, reasons: [policy.configError] });
  }

  const merge = policy.merge;
  const touchesProtectedConfig = diffTouchesProtectedConfig(args.diff);
  // Unknown project: counted as forge mode, which only asks for an approval.
  const githubConfig =
    diffTouchesGitHubConfig(args.diff) &&
    (args.projectId === undefined ||
      (await pushMirrorMode(db, logger, args.projectId)) !== "layer");
  if (
    !merge &&
    !touchesProtectedConfig &&
    !githubConfig &&
    policy.ci === undefined &&
    policy.ciUnverified !== true
  ) {
    return ok({ allowed: true, reasons: [] });
  }

  const reasons: string[] = requiredEvaluatorReasons(args.evalRuns, merge?.requiredEvaluators);

  // The base branch could not be read, so whether this project has required
  // CI steps is unknown. Same rule as `checkMergeProtection`: for a project
  // that has ever run first-party CI, unknown must not mean none. Without it
  // a manual resolution could be pushed, during a read outage, with content
  // no step was ever run against.
  if (policy.ciUnverified === true) {
    const ran = await projectHasCiRuns(db, logger, {
      id: args.originatingChange?.id ?? "",
      ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
    });
    if (!ran.success) return err(new AppError(ran.error.message, "DATABASE_ERROR", 500));
    if (ran.data) reasons.push(CI_UNVERIFIED_REASON);
  }

  // Required checks cannot be met here, and that is the answer rather than a
  // gap (#414). A check run is bound to an evaluated revision of a change; a
  // manual resolution is content with no revision, evaluated once inline and
  // pushed. Skipping the rule would make conflict resolution the way to land
  // code no runner ever saw, so it fails closed: put the resolution in the
  // workspace and re-evaluate the change instead. Required CI steps (#415)
  // are required checks like any other, and fail closed the same way.
  for (const required of requiredCheckNames(policy)) {
    reasons.push(
      `Required check '${required}' cannot run against a manual conflict resolution; commit the resolution to the workspace and re-evaluate the change`,
    );
  }

  const requiredApprovals = Math.max(
    merge?.requiredApprovals ?? 0,
    touchesProtectedConfig ? 1 : 0,
    githubConfig ? 1 : 0,
  );
  if (requiredApprovals > 0) {
    if (!args.originatingChange) {
      reasons.push(
        `Requires ${requiredApprovals} approval${requiredApprovals === 1 ? "" : "s"}, but this resolution has no linked change to verify approvals against`,
      );
    } else {
      const approvalsResult = await countApprovals(
        db,
        logger,
        args.originatingChange.id,
        args.originatingChange.createdByUserId,
      );
      if (!approvalsResult.success) return err(approvalsResult.error);
      if (approvalsResult.data < requiredApprovals) {
        reasons.push(
          `Requires ${requiredApprovals} approval${requiredApprovals === 1 ? "" : "s"}, has ${approvalsResult.data}`,
        );
      }
    }
  }

  if (reasons.length > 0) {
    logger.info("Manual conflict resolution blocked by branch protection", { reasons });
  }
  return ok({ allowed: reasons.length === 0, reasons });
}
