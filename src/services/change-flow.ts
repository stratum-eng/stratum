import {
  BudgetedLlmProvider,
  ReviewCostEvaluator,
  reviewBudgetConfig,
} from "../billing/review-budget";
import {
  CompositeEvaluator,
  DiffEvaluator,
  diffTouchesProtectedConfig,
  LLMEvaluator,
  SandboxEvaluator,
  SecretScanEvaluator,
  WebhookEvaluator,
  WorkersAiProvider,
} from "../evaluation";
import { ADVISORY_WOULD_FAIL, advisoryResult } from "../evaluation/advisory";
import { diffFilePaths } from "../evaluation/diff-lines";
import { DEFAULT_TOTAL_BUDGET_MS, llmReviewDeadlineMs, llmTimeoutMs } from "../evaluation/limits";
import { resolveLlmProvider } from "../evaluation/llm-byok";
import { gatewayZdrEnabled, operatorGateway } from "../evaluation/llm-provider";
// Direct, not through the barrel: suites that stub `../evaluation` whole keep
// working without naming it.
import { diffTouchesGitHubConfig } from "../evaluation/policy-loader";
import { policySourceOf } from "../evaluation/policy-source";
import type { SandboxRepoAccess } from "../evaluation/sandbox-evaluator";
import type {
  BillingContext,
  ChangeIntent,
  EvalPolicy,
  EvalResult,
  EvaluationContext,
  Evaluator,
  EvaluatorConfig,
} from "../evaluation/types";
import { buildEvaluationReport, reportEvaluationToGitHub } from "../github/sync";
import { type EventActor, emitEvent } from "../queue/events";
import { getAgent } from "../storage/agents";
import { getCommitLogPreferNative } from "../storage/artifacts-reads";
import { recordChangedPaths } from "../storage/change-overlap";
import { createChange, updateChangeStatus } from "../storage/changes";
import {
  type BillingSubject,
  type CostSample,
  recordCosts,
  resolveBillingSubject,
} from "../storage/costs";
import { recordEvalRuns } from "../storage/eval-runs";
import { artifactsRepoNameFromRemote, freshRepoToken } from "../storage/git-ops";
import { getDiffBetweenReposPreferNative } from "../storage/native-diff";
import { nativeReviewFiles } from "../storage/native-reads";
import { projectRepoName } from "../storage/project-repo";
import { readRepoSnapshot } from "../storage/repo-snapshot";
import { forkArtifactsRepo } from "../storage/rpc-dispose";
import { setWorkspace } from "../storage/state";
import {
  type Change,
  type Env,
  type ProjectEntry,
  projectDefaultBranch,
  projectDisplayName,
} from "../types";
import { AppError, diffFailureStatus } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { err, ok } from "../utils/result";
import { cacheEvaluatedDiff } from "./change-diff";
import { dispatchChecks, dispatchTextOf } from "./check-runs";
import {
  incrementalReviewPolicy,
  type PriorReview,
  planIncrementalReview,
  reusedReview,
  reviewIdentity,
  stampReviews,
  withBase,
  withCarriedChecks,
} from "./incremental-review";
import { loadProjectPolicy } from "./org-default-policy";

/**
 * The create-change + evaluate pipeline, extracted from the REST route so every
 * front door (REST `POST /changes`, gated `git push`, future queue consumers)
 * runs the identical gate. Behavior must stay in lockstep with what the route
 * historically did — the route's test suite is the contract.
 */

/** Current project HEAD: cheap KV snapshot first, single-commit clone as fallback. */
export async function resolveProjectHead(
  env: Env,
  project: ProjectEntry,
  logger: Logger,
): Promise<string | null> {
  if (project.namespace && project.slug) {
    const snapshotResult = await readRepoSnapshot(env.STATE, project, logger);
    if (snapshotResult.success) {
      const sha = snapshotResult.data?.commits[0]?.sha;
      if (sha) return sha;
    }
  }
  const readToken = await freshRepoToken(env.ARTIFACTS, project.remote, "read", logger);
  if (!readToken.success) return null;
  const logResult = await getCommitLogPreferNative(
    env.ARTIFACTS,
    project.remote,
    readToken.data,
    logger,
    1,
    projectDefaultBranch(project),
  );
  return logResult.success ? (logResult.data[0]?.sha ?? null) : null;
}

/**
 * Stands in for an evaluator whose prerequisites are missing.
 *
 * Exists so a misconfigured policy fails closed. Dropping the evaluator from
 * the list instead would let a change be scored — and merged — by whichever
 * evaluators happened to be wired up, with nothing in the result showing that
 * a required one never ran. Scoring 0 with the reason naming the missing
 * prerequisite turns silent under-evaluation into a visible failure.
 */
export class UnavailableEvaluator implements Evaluator {
  constructor(
    private evaluatorType: string,
    private reason: string,
  ) {}

  async evaluate(
    _diff: string,
    _policy: EvalPolicy,
    _logger: Logger,
  ): Promise<Result<EvalResult, AppError>> {
    return ok({
      score: 0,
      passed: false,
      reason: `${this.evaluatorType} unavailable: ${this.reason}`,
    });
  }
}

/**
 * The evaluation-time view of an already-resolved billing subject, or
 * `undefined` when none could be named.
 *
 * Takes the subject rather than the `ProjectEntry` it came from, and that is the
 * whole point of the signature. `ownerType` admits `"agent"` and an agent is not
 * a payer — it belongs to one — so naming the payer means walking
 * `agents.owner_id`, which is D1 and therefore async. This function used to
 * refuse an agent-owned project instead, which left `LLMEvaluator` with no
 * billing context and so no meter check at all: the walk existed in
 * `resolveEnforcementSubject` and nothing ever reached it. Every call site now
 * resolves once with `resolveBillingSubject` and passes the result to both this
 * and `recordCosts`, so the allowance and the ledger cannot disagree about who
 * pays, and neither pays for two D1 reads of the same fact.
 *
 * `projectId` is checked because KV entries are cast without validation
 * (`src/storage/state.ts`) and legacy rows can lack fields the type promises. A
 * context keyed on `""` would be worse than none: spend that *looks* attributed
 * aggregates under an empty key no account will ever reconcile.
 *
 * @param subject - From `resolveBillingSubject`; `null` when nobody can be named
 * @param projectId - The project whose policy is being enforced
 * @param actorUserId - The user who ran the evaluation, when the caller knows
 *   one. Carried alongside the payer rather than instead of it: PRD §4a checks a
 *   limit against the actor while the ledger keeps recording the owner. For an
 *   agent-authored change this is the agent's OWNER.
 */
export function billingContextFor(
  subject: BillingSubject | null,
  projectId: string | undefined,
  actorUserId?: string,
): BillingContext | undefined {
  if (!subject || !projectId) return undefined;
  return {
    ownerId: subject.ownerId,
    ownerType: subject.ownerType,
    projectId,
    ...(actorUserId ? { actorUserId } : {}),
  };
}

/** One evaluator, ready to run, with the wall clock it is allowed. */
export interface BuiltEvaluator {
  type: string;
  evaluator: Evaluator;
  /**
   * How long `runEvaluation` waits for this evaluator before recording a
   * failing verdict in its place (#412). Absent means
   * `DEFAULT_EVALUATOR_DEADLINE_MS`.
   */
  deadlineMs?: number;
}

/**
 * Headroom added on top of an evaluator's own configured timeout. The outer
 * deadline is a backstop for an evaluator that does not honour its own — a
 * Durable Object RPC that never settles, a binding with no signal — so it must
 * sit far enough past the inner one that a well-behaved evaluator always
 * reports its own, more specific, reason first.
 */
export const EVALUATOR_DEADLINE_GRACE_MS = 10_000;

/** Deadline for an evaluator with no configurable timeout (secret scan, diff). */
export const DEFAULT_EVALUATOR_DEADLINE_MS = 60_000;

/** The outer deadline for one configured evaluator; see {@link BuiltEvaluator}. */
export function evaluatorDeadlineMs(cfg: EvaluatorConfig): number {
  switch (cfg.type) {
    case "webhook":
      return (cfg.timeoutMs ?? 10_000) + EVALUATOR_DEADLINE_GRACE_MS;
    case "llm":
      // A large diff is reviewed in parts (SI-34), in waves of parallel calls
      // each holding its own timeout; one call's timeout would cut it off.
      return llmReviewDeadlineMs(cfg) + EVALUATOR_DEADLINE_GRACE_MS;
    case "sandbox":
      return (cfg.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS) + EVALUATOR_DEADLINE_GRACE_MS;
    default:
      return DEFAULT_EVALUATOR_DEADLINE_MS;
  }
}

/**
 * Build the evaluator set for a policy: the always-on blocking secret scan plus
 * whatever the policy configures. Evaluators whose binding is missing become
 * UnavailableEvaluator (score 0, fail) rather than silently vanishing.
 *
 * Takes the whole `ProjectEntry` rather than a display name because the payer
 * has to be nameable from it. No evaluator built here receives the entry: the
 * billing subject reaches evaluators on the `EvaluationContext` that
 * `runEvaluation` forwards. Inside this function the entry is used for the log
 * line below, the BYOK credential lookup, and the project id the webhook
 * evaluator resolves its `secretRef` against.
 *
 * `workspaceRepo` is read access to the workspace being evaluated (remote +
 * read token + the pinned evaluated commit); the sandbox evaluator needs it to
 * check out, inside the sandbox, the full tree it runs the test command against. Without it — or
 * without the SANDBOX binding (`[[sandboxes]]` in wrangler.toml, currently an
 * ops decision) — a policy naming `sandbox` fails closed with a reason that
 * says exactly which prerequisite is missing.
 */
export async function buildEvaluators(
  env: Env,
  policy: EvalPolicy,
  project: ProjectEntry,
  logger: Logger,
  workspaceRepo?: SandboxRepoAccess,
  /**
   * Cloudflare Workers `ExecutionContext.waitUntil`, when the caller has one.
   *
   * Used by the metered evaluator for one thing: warming an ORG's entitlements
   * off the response path (PRD §4a). Auth middleware warms the caller, but it
   * knows the caller and not the project, so nothing before this point can warm
   * the org a project belongs to. Absent means no warm — the check then resolves
   * to the actor, which is the safe direction and the documented first-contact
   * behaviour, never a blocking fetch on the merge path.
   */
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<BuiltEvaluator[]> {
  // Async only because of this: a policy that selects a BYOK provider needs the
  // project's credential resolved before the evaluator exists. It is a no-op —
  // no D1 read, no key derivation — for every policy that names no provider,
  // which is every policy that has not opted in.
  const llmProvider = await resolveLlmProvider(env, project, policy, logger);

  // Guarded, because a legacy entry can carry no namespace — see
  // `projectDisplayName`, and this file's own `resolveProjectHead`.
  const projectName = projectDisplayName(project);
  const evaluators: BuiltEvaluator[] = [
    { type: "secret_scan", evaluator: new SecretScanEvaluator() },
  ];

  evaluators.push(
    ...policy.evaluators.flatMap((cfg): BuiltEvaluator[] => {
      const built = buildOne(cfg);
      return built.map((entry) => ({ ...entry, deadlineMs: evaluatorDeadlineMs(cfg) }));
    }),
  );

  return evaluators;

  function buildOne(cfg: EvaluatorConfig): BuiltEvaluator[] {
    switch (cfg.type) {
      case "diff":
        return [{ type: "diff", evaluator: new DiffEvaluator() }];
      case "webhook":
        return [
          {
            type: "webhook",
            evaluator: new WebhookEvaluator(cfg, { env, projectId: project.id }),
          },
        ];
      case "checks":
        // Deliberately no evaluator (#414). A `checks` entry has no verdict to
        // give at evaluation time — its results arrive later, per check — and
        // a stand-in that reported "dispatched" as a pass would satisfy
        // `requireAll: false` by itself. The dispatch happens once the verdict
        // for the revision is recorded (`dispatchChecks`), and the entry gates
        // a merge only through `merge.requiredChecks`.
        return [];
      case "github_checks":
        // The same, for checks filled from GitHub Actions (SI-301): the push
        // to the mirror happens in `dispatchChecks`, after the verdict.
        return [];
      case "llm": {
        // Every failure to resolve a project-supplied credential lands here,
        // and NONE of them falls back to `env.AI`. Falling back would move
        // the spend to the operator's bill — the hole BYOK closes — and would
        // turn a misconfigured gate into one that quietly passes on someone
        // else's budget. Fail closed with the reason instead.
        if (llmProvider.status === "unavailable") {
          return [{ type: "llm", evaluator: new UnavailableEvaluator("llm", llmProvider.reason) }];
        }
        const enforcement = { env, ...(waitUntil !== undefined ? { waitUntil } : {}) };
        if (llmProvider.status === "byok") {
          return [
            {
              type: "llm",
              evaluator: new LLMEvaluator(llmProvider.provider, "byok", enforcement),
            },
          ];
        }
        if (env.AI) {
          // Held to the operator's dollar budgets (SI-38): a review past the
          // platform month or the project's day fails, visibly, instead of
          // spending. BYOK above is never wrapped — that spend is the
          // project's own bill.
          const budgeted = new BudgetedLlmProvider(
            // The binding gets the policy's deadline as well as the
            // evaluator, so neither gives up before the other.
            new WorkersAiProvider(env.AI, {
              timeoutMs: llmTimeoutMs(cfg),
              // Through the operator's AI Gateway when one is named, so
              // Cloudflare's own logs, prices and spend policies see
              // exactly the calls the budgets count (SI-60).
              ...operatorGateway(
                env.REVIEW_AI_GATEWAY_ID,
                { stratum_project: project.id },
                env.STRATUM_ENVIRONMENT,
              ),
              // One affinity id per project keeps its reviews on one
              // model instance, where the shared prefix (system prompt
              // and policy context) can come from the prompt cache:
              // faster, and billed at the cached rate on models that
              // have one (SI-38). Changes nothing the model sees.
              sessionAffinity: `stratum-review-${project.id}`,
              // Off unless the operator set AI_GATEWAY_ZDR to "on" (SI-210).
              zeroDataRetention: gatewayZdrEnabled(env.AI_GATEWAY_ZDR),
            }),
            {
              env,
              logger,
              config: reviewBudgetConfig(env, logger),
              subject: {
                projectId: project.id,
                namespace: project.namespace ?? "",
                projectName,
              },
              ...(waitUntil !== undefined ? { waitUntil } : {}),
            },
          );
          return [
            {
              type: "llm",
              // Priced per review, so the change page shows what each one cost
              // (SI-38).
              evaluator: new ReviewCostEvaluator(
                new LLMEvaluator(budgeted, "platform", enforcement),
                budgeted,
              ),
            },
          ];
        }
        return [
          {
            type: "llm",
            evaluator: new UnavailableEvaluator("llm", "AI binding is not configured"),
          },
        ];
      }
      case "sandbox":
        if (!env.SANDBOX) {
          // Fail closed with an actionable reason: the [[sandboxes]] binding
          // is commented out in wrangler.toml until the beta is enabled, and
          // any policy naming `sandbox` blocks merges until it is (or the
          // evaluator is removed from the policy).
          return [
            {
              type: "sandbox",
              evaluator: new UnavailableEvaluator(
                "sandbox",
                "SANDBOX binding is not configured — enable [[sandboxes]] in wrangler.toml or remove the sandbox evaluator from the policy",
              ),
            },
          ];
        }
        if (!workspaceRepo) {
          return [
            {
              type: "sandbox",
              evaluator: new UnavailableEvaluator(
                "sandbox",
                "workspace repository access was not provided to the evaluation pipeline",
              ),
            },
          ];
        }
        return [{ type: "sandbox", evaluator: new SandboxEvaluator(env.SANDBOX, workspaceRepo) }];
      default:
        logger.warn(
          `Unknown evaluator type "${(cfg as { type: string }).type}" in policy for project ${projectName}`,
          { evaluatorType: (cfg as { type: string }).type, projectName },
        );
        return [];
    }
  }
}

const DEADLINE_EXPIRED = Symbol("evaluator-deadline-expired");

async function raceDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof DEADLINE_EXPIRED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<typeof DEADLINE_EXPIRED>((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_EXPIRED), timeoutMs);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface EvaluationRun {
  evaluatorType: string;
  result: EvalResult;
}

/** Reason prefixes an advisory review's verdict carries, for counting a soak. */
export { ADVISORY_WOULD_FAIL, ADVISORY_WOULD_PASS, advisoryResult } from "../evaluation/advisory";

/**
 * Run every evaluator over a diff and aggregate the verdict, applying the
 * blocking secret-scan override (a failed secret scan fails the aggregate and
 * caps its score regardless of policy weighting). Shared by change creation
 * and the re-evaluate route so the two verdicts can't drift.
 */
export async function runEvaluation(
  evaluators: BuiltEvaluator[],
  diff: string,
  policy: EvalPolicy,
  logger: Logger,
  /** See {@link runEvaluators}. */
  context?: EvaluationContext,
): Promise<{ evalRuns: EvaluationRun[]; evalResult: EvalResult }> {
  const evalRuns = await runEvaluators(evaluators, diff, policy, logger, context);
  return combineVerdict(evalRuns, policy, logger);
}

/**
 * Run every evaluator over a diff, each under its own deadline, and return one
 * run per evaluator. Never rejects: an evaluator that errors, throws or runs
 * past its deadline is a failing run, never a missing one. The verdict is
 * {@link combineVerdict}'s.
 */
export async function runEvaluators(
  evaluators: BuiltEvaluator[],
  diff: string,
  policy: EvalPolicy,
  logger: Logger,
  /** What the diff is a diff of, and who pays for evaluating it. Forwarded to
   * every evaluator so one that reproduces the change out-of-process can pin
   * the base it applies to (#274). Callers pass the base resolved from the
   * clone the diff came from, never a fresh read of the project head, and the
   * billing subject from `billingContextFor`.
   *
   * One object is shared by every evaluator in the `Promise.all` below, so it
   * must stay immutable data. Hanging a mutable balance or counter off it would
   * be a race across concurrently running evaluators, not a shared budget. */
  context?: EvaluationContext,
): Promise<EvaluationRun[]> {
  return Promise.all(
    evaluators.map(async ({ type, evaluator, deadlineMs }) => {
      // `evaluate` returns a Result by contract, and this catch is what keeps
      // that contract from being a promise the caller cannot rely on. One
      // evaluator that REJECTS — a Durable Object RPC that could not be
      // reached, a runtime fault — would otherwise reject this `Promise.all`
      // and take change creation down with it, discarding every other
      // evaluator's verdict on the way. A gate that could not run is a gate
      // that did not pass; it is reported as a failing verdict, exactly as a
      // returned error already is, and never as a missing one.
      try {
        // Each evaluator gets its own deadline (#412), so one that never
        // settles costs its own verdict and nothing else: it fails closed in
        // place, and every other evaluator's verdict still lands.
        const limitMs = deadlineMs ?? DEFAULT_EVALUATOR_DEADLINE_MS;
        const result = await raceDeadline(
          evaluator.evaluate(diff, policy, logger, context),
          limitMs,
        );
        if (result === DEADLINE_EXPIRED) {
          logger.warn(`Evaluator "${type}" did not finish within its deadline`, {
            evaluatorType: type,
            deadlineMs: limitMs,
          });
          return {
            evaluatorType: type,
            result: {
              score: 0,
              passed: false,
              reason: `${type} evaluator did not finish within ${limitMs}ms`,
              ...(type === "llm" ? { incomplete: { unreviewed: [] } } : {}),
            },
          };
        }
        return {
          evaluatorType: type,
          result: result.success
            ? result.data
            : {
                score: 0,
                passed: false,
                reason: result.error.message,
                // An AI review that errored reviewed nothing (SI-114).
                ...(type === "llm" ? { incomplete: { unreviewed: [] } } : {}),
              },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(
          `Evaluator "${type}" threw instead of returning a result`,
          error instanceof Error ? error : new Error(message),
          { evaluatorType: type },
        );
        return {
          evaluatorType: type,
          result: {
            score: 0,
            passed: false,
            reason: `${type} evaluator failed: ${message}`,
            ...(type === "llm" ? { incomplete: { unreviewed: [] } } : {}),
          },
        };
      }
    }),
  );
}

/**
 * The change's verdict from its evaluators' runs: the policy's inline-review
 * setting and advisory rewrite applied to the `llm` run (in place, so the runs
 * returned are the ones to store), the composite score, the secret-scan
 * override, and an advisory review's "would have failed" kept in the reason.
 * It does no I/O, so a verdict can be combined from runs that did
 * not all come from one {@link runEvaluators} call (SI-33).
 */
export function combineVerdict(
  evalRuns: EvaluationRun[],
  policy: EvalPolicy,
  logger: Logger,
): { evalRuns: EvaluationRun[]; evalResult: EvalResult } {
  // The policy's inline review setting (SI-62) rides on the `llm` run, so it is
  // stored with the verdict and a report rebuilt from storage honours it.
  const inlineReview =
    policy.review?.inlineComments === false
      ? false
      : policy.review?.inlineMinorFindings === true
        ? ("all" as const)
        : undefined;
  if (inlineReview !== undefined) {
    for (const run of evalRuns) {
      if (run.evaluatorType === "llm") run.result = { ...run.result, inlineReview };
    }
  }

  // An advisory review (SI-33) never fails the change, whatever it found or
  // however it failed; its findings and cost still land, and its reason says
  // what a blocking review would have decided.
  const llmEntry = policy.evaluators.find((entry) => entry.type === "llm");
  if (llmEntry?.type === "llm" && llmEntry.advisory === true) {
    for (const run of evalRuns) {
      // Once only: a verdict recombined from stored runs (SI-33) carries runs
      // that are already advisory.
      if (run.evaluatorType === "llm" && run.result.advisory === undefined) {
        run.result = advisoryResult(run.result);
      }
    }
  }

  const composite = new CompositeEvaluator([]);
  const aggregateResult = composite.aggregate(
    evalRuns.map(({ result }) => result),
    policy,
    logger,
  );
  const blockingFailure = evalRuns.find(
    ({ evaluatorType, result }) => evaluatorType === "secret_scan" && !result.passed,
  );
  const evalResult =
    blockingFailure === undefined
      ? aggregateResult
      : {
          score: Math.min(aggregateResult.score, blockingFailure.result.score),
          passed: false,
          reason:
            aggregateResult.reason === blockingFailure.result.reason
              ? blockingFailure.result.reason
              : `${blockingFailure.result.reason} ${aggregateResult.reason}`,
          issues: aggregateResult.issues,
        };
  // The aggregate reason lists only failing runs, and an advisory review never
  // fails. Keep what it would have decided in the change's reason, which the
  // push response and the change page show, so it is not hidden behind "All
  // evaluators passed." when it would have held the change.
  const advisoryFailure = evalRuns.find(
    ({ evaluatorType, result }) =>
      evaluatorType === "llm" && result.reason.startsWith(ADVISORY_WOULD_FAIL),
  );
  if (advisoryFailure && !evalResult.reason.includes(advisoryFailure.result.reason)) {
    return {
      evalRuns,
      evalResult: {
        ...evalResult,
        reason: `${evalResult.reason} ${advisoryFailure.result.reason}`,
      },
    };
  }
  return { evalRuns, evalResult };
}

/**
 * The gate that held a failing verdict back, as its evaluator type, for the
 * `change.evaluated` event (SI-393). A failed secret scan wins, as it does in
 * {@link combineVerdict}; otherwise the first gate, in policy order, whose own
 * verdict failed. Undefined when the verdict passed, or when no gate's
 * verdict failed (the verdict then failed for another reason).
 */
export function blockingGateOf(
  evalRuns: readonly EvaluationRun[],
  evalResult: Pick<EvalResult, "passed">,
): string | undefined {
  if (evalResult.passed) return undefined;
  const failed = evalRuns.filter(({ result }) => !result.passed && result.pending !== true);
  const secretScan = failed.find(({ evaluatorType }) => evaluatorType === "secret_scan");
  return (secretScan ?? failed[0])?.evaluatorType;
}

/**
 * What a `change.evaluated` event carries beyond the verdict (SI-393): the
 * change's title, when it has one, and the gate that blocked it.
 */
export function evaluatedEventExtras(
  change: Pick<Change, "title">,
  evalRuns: readonly EvaluationRun[],
  evalResult: Pick<EvalResult, "passed">,
): { title?: string; blockingGate?: string } {
  const blockingGate = blockingGateOf(evalRuns, evalResult);
  return {
    ...(change.title ? { title: change.title } : {}),
    ...(blockingGate !== undefined ? { blockingGate } : {}),
  };
}

/** Everything one evaluation pass of a workspace produced. */
export interface WorkspaceEvaluation {
  diff: string;
  /** Workspace tip the diff was built from; the merge gate pins to it. */
  evaluatedSha: string;
  evaluatedTreeOid: string;
  workspaceHeadSha: string;
  /** The project's tip when the diff was made, from the same clone (#274). */
  baseOid: string;
  /** Where the workspace forked from the project: the commit the diff is
   * against. Equal to `baseOid` when the workspace is up to date. */
  mergeBaseOid: string;
  /** Commits the project gained since the workspace forked. */
  behindBy: number;
  evalRuns: EvaluationRun[];
  evalResult: EvalResult;
  /** Resolved once and shared by the meters and the ledger. */
  billingSubject: BillingSubject | null;
  /**
   * The policy this pass ran under, read from the project's base branch. Handed
   * back so the check dispatch that follows (#414) uses the same one, rather
   * than a second read that could see a different file — or the change's own.
   */
  policy: EvalPolicy;
  /**
   * Set when the AI review was left out of this pass to run as a reviewer job
   * (SI-33). `"advisory"`: `evalRuns` carries a pending `llm` placeholder in
   * its place and `evalResult` is the verdict. `"blocking"`: `evalRuns` holds
   * only the other evaluators' runs, and the verdict waits for the review.
   */
  reviewDeferred: false | "advisory" | "blocking";
  /** Blocking only: where the review's run goes among `evalRuns`, as an inline pass orders it. */
  reviewIndex: number;
}

/**
 * The `llm` run that stands in for an AI review still to run as a reviewer job
 * (SI-33). It passes, as an advisory review always does, so the verdict it is
 * combined into already says what the final one will; its 0 is left out of the
 * composite score (`CompositeEvaluator.aggregate`).
 */
export function pendingReviewPlaceholder(): EvalResult {
  return { score: 0, passed: true, reason: "AI review in progress.", pending: true };
}

/** The policy's `llm` entry when it is advisory, the only kind that can be deferred for now. */
export function advisoryLlmEntry(
  policy: EvalPolicy,
): Extract<EvaluatorConfig, { type: "llm" }> | undefined {
  const entry = policy.evaluators.find((cfg) => cfg.type === "llm");
  return entry?.type === "llm" && entry.advisory === true ? entry : undefined;
}

/**
 * Diff codes that no retry can change. Everything else a diff can fail with is
 * a clone or network failure, which redelivery can fix.
 */
export const PERMANENT_DIFF_CODES: ReadonlySet<string> = new Set([
  "SUBMODULES_UNSUPPORTED",
  "FORK_POINT_NOT_FOUND",
]);

/** Read tokens for a project and one of its workspaces. */
async function readTokens(
  env: Env,
  project: ProjectEntry,
  workspaceRemote: string,
  logger: Logger,
): Promise<Result<{ project: string; workspace: string }, AppError>> {
  const [projectReadToken, workspaceReadToken] = await Promise.all([
    freshRepoToken(env.ARTIFACTS, project.remote, "read", logger),
    freshRepoToken(env.ARTIFACTS, workspaceRemote, "read", logger),
  ]);
  if (!projectReadToken.success) {
    return err(new AppError(projectReadToken.error.message, projectReadToken.error.code, 500));
  }
  if (!workspaceReadToken.success) {
    return err(new AppError(workspaceReadToken.error.message, workspaceReadToken.error.code, 500));
  }
  return ok({ project: projectReadToken.data, workspace: workspaceReadToken.data });
}

/** The workspace's diff against its project, from the current tips, with the commits it is between. */
async function readWorkspaceDiff(
  env: Env,
  project: ProjectEntry,
  workspaceRemote: string,
  tokens: { project: string; workspace: string },
  logger: Logger,
) {
  const diffResult = await getDiffBetweenReposPreferNative(
    env.ARTIFACTS,
    project.remote,
    tokens.project,
    workspaceRemote,
    tokens.workspace,
    logger,
    projectDefaultBranch(project),
  );
  if (!diffResult.success) {
    logger.error("Failed to get diff between repos", diffResult.error);
    return err(
      new AppError(
        diffResult.error.message,
        diffResult.error.code,
        diffFailureStatus(diffResult.error),
      ),
    );
  }
  return ok(diffResult.data);
}

/**
 * The diff a reviewer job reviews (SI-33): the same read `evaluateWorkspace`
 * makes, from the current tips. The job compares the commits it names with the
 * ones its run evaluated.
 */
export async function workspaceDiff(
  env: Env,
  logger: Logger,
  args: { project: ProjectEntry; workspaceRemote: string },
) {
  const tokens = await readTokens(env, args.project, args.workspaceRemote, logger);
  if (!tokens.success) return tokens;
  return readWorkspaceDiff(env, args.project, args.workspaceRemote, tokens.data, logger);
}

/**
 * A change's title and description as the `llm` reviewer is given them, or
 * undefined when it has neither. Empty strings count as absent, so a change
 * with no description adds no empty fence to the prompt.
 */
export function changeIntent(change: ChangeIntent | undefined): ChangeIntent | undefined {
  const title = change?.title?.trim() ? change.title : undefined;
  const description = change?.description?.trim() ? change.description : undefined;
  if (title === undefined && description === undefined) return undefined;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/**
 * Diff a workspace against its project and run the policy's evaluators over
 * it: tokens, policy, diff, evaluators, verdict. Writes nothing.
 *
 * The one sequence every evaluation front door runs — inline change creation,
 * the inline re-evaluate route, and the evaluation queue consumer (#412) — so
 * a queued verdict and an inline one are the same computation, not two copies
 * of it that can drift.
 *
 * Errors keep the failing layer's code: a token mint is a 500, a diff failure
 * a 400 carrying the diff's own code (`SUBMODULES_UNSUPPORTED` is how a caller
 * tells a permanent refusal from a transient one).
 */
export async function evaluateWorkspace(
  env: Env,
  logger: Logger,
  args: {
    project: ProjectEntry;
    workspaceRemote: string;
    /** The user an allowance follows (PRD §4a), when one is known. */
    actorUserId?: string;
    waitUntil?: (promise: Promise<unknown>) => void;
    /** The change's title and description, shown to the `llm` reviewer (SI-30). */
    change?: ChangeIntent;
    /**
     * The change's last finished AI review, when it has one (SI-36). A tip
     * that only adds commits on top of it is reviewed as the diff since then.
     */
    priorReview?: PriorReview;
    /**
     * Asked once, after the diff is built and before any evaluator runs: false
     * when a newer run has replaced this one (SI-122). The pass then stops with
     * `EVALUATION_SUPERSEDED` instead of paying for an AI review whose verdict
     * would be discarded. Absent for inline runs, which nothing can replace.
     */
    stillCurrent?: () => Promise<boolean>;
    /**
     * Leave the AI review out of this pass, to run as a reviewer job (SI-33),
     * when its provider resolves: an advisory one with `"advisory"`, and a
     * blocking one too with `"all"`. One whose provider is unavailable still
     * runs here.
     */
    deferReview?: "advisory" | "all";
    /**
     * Review again even when the last review read this same commit under the
     * same policy and model (SI-218). Without it, that review is reused.
     */
    rereview?: boolean;
  },
): Promise<Result<WorkspaceEvaluation, AppError>> {
  const { project, workspaceRemote, actorUserId, waitUntil, stillCurrent } = args;
  const intent = changeIntent(args.change);
  const tokens = await readTokens(env, project, workspaceRemote, logger);
  if (!tokens.success) return tokens;

  const policy = await loadProjectPolicy(env, project, tokens.data.project, logger);

  const diffResult = await readWorkspaceDiff(env, project, workspaceRemote, tokens.data, logger);
  if (!diffResult.success) return diffResult;
  // The change page shows this same diff: storing it here makes the first view
  // of this revision a cache hit instead of two clones (Stratum issue #19).
  // Awaited, not deferred: one KV put is small beside an evaluation, and the
  // entry then exists before anyone is sent to the page. It never fails this.
  await cacheEvaluatedDiff(env.STATE, logger, project, diffResult.data);
  // workspaceOid === workspaceSha (same evaluated tip): #133 pins evaluatedSha +
  // tree oid for content-addressing, #115 pins workspaceHeadSha for the merge.
  const {
    diff,
    workspaceOid: evaluatedSha,
    workspaceTreeOid: evaluatedTreeOid,
    workspaceSha: workspaceHeadSha,
    baseOid,
    mergeBaseOid,
    behindBy,
  } = diffResult.data;

  // Agents push several times in a few minutes, and the run for an earlier
  // push may have waited in the queue or built its diff while a newer one was
  // requested. Its verdict would be discarded, so stop before the evaluators,
  // the AI review above all, spend anything on it.
  if (stillCurrent !== undefined && !(await stillCurrent())) {
    return err(
      new AppError("A newer evaluation run replaced this one", "EVALUATION_SUPERSEDED", 409),
    );
  }

  const built = await buildEvaluators(
    env,
    policy,
    project,
    logger,
    {
      remote: workspaceRemote,
      token: tokens.data.workspace,
      ref: evaluatedSha,
    },
    waitUntil,
  );
  // Deferred only when it would really run: a review that cannot run fails
  // here, inline, as it always has.
  const reviewIndex = built.findIndex(({ type }) => type === "llm");
  // A re-run at the commit the last finished review read, against the same
  // base, under the same policy and model and with the same title and
  // description (a CI flake, a retry), records
  // that review again instead of paying for a new one that could only differ
  // by chance (SI-218). A moved base changes the diff, so it reviews again.
  // Hashed only when the last review could match, so a pass with nothing to
  // reuse starts its evaluators without waiting on it.
  const couldReuse =
    reviewIndex >= 0 &&
    args.rereview !== true &&
    args.priorReview?.toSha === evaluatedSha &&
    args.priorReview.recorded?.policyHash !== undefined &&
    args.priorReview.recorded.intentHash !== undefined &&
    args.priorReview.recorded.baseSha === mergeBaseOid;
  let identity = couldReuse
    ? await withBase(reviewIdentity(policy), mergeBaseOid, intent)
    : undefined;
  const reused = couldReuse
    ? reusedReview(args.priorReview, { tipSha: evaluatedSha, identity })
    : null;
  if (reused !== null) {
    logger.info("Reusing the last AI review: same commit, base, policy, model and intent", {
      evaluatedSha,
    });
  }
  const reviewRuns =
    reused === null &&
    args.deferReview !== undefined &&
    built.some(
      ({ type, evaluator }) => type === "llm" && !(evaluator instanceof UnavailableEvaluator),
    );
  const reviewDeferred: WorkspaceEvaluation["reviewDeferred"] = !reviewRuns
    ? false
    : advisoryLlmEntry(policy) !== undefined
      ? "advisory"
      : args.deferReview === "all"
        ? "blocking"
        : false;
  const evaluators =
    reviewDeferred || reused !== null ? built.filter(({ type }) => type !== "llm") : built;
  // A deferred review is read in full by its job, so no prior review is
  // planned; a reused one is not planned at all.
  const priorReview = reviewDeferred || reused !== null ? undefined : args.priorReview;
  // Once per pass, and before the evaluation rather than after it: the same
  // subject gates the meters and is recorded in the ledger, so resolving it
  // twice would pay for two agent walks and could name two different payers.
  const billingSubject = await resolveBillingSubject(env.DB, logger, project);
  // Only worth the reads when an AI review will run to use it. Named review
  // checks (SI-61) no longer force a full review (SI-219): one the new commits
  // do not touch keeps its last answer, and the rest are asked again from them.
  const incremental =
    priorReview !== undefined && evaluators.some(({ type }) => type === "llm")
      ? await planIncrementalReview({
          artifacts: env.ARTIFACTS,
          workspaceRemote,
          logger,
          prior: priorReview,
          tipSha: evaluatedSha,
          forkPointSha: mergeBaseOid,
          fullDiff: diff,
          ...(policy.review?.checks !== undefined ? { checks: policy.review.checks } : {}),
        })
      : null;
  // The commit the diff was built against, from the diff's own clones: a base
  // resolved separately could name a tree these hunks do not apply to (#274).
  const ranRaw = await runEvaluators(
    evaluators,
    diff,
    incrementalReviewPolicy(policy, incremental),
    logger,
    {
      baseSha: mergeBaseOid,
      billing: billingContextFor(billingSubject, project.id, actorUserId),
      ...(intent ? { change: intent } : {}),
      ...(incremental !== null ? { incrementalReview: incremental.input } : {}),
      // The code around the change, read at the evaluated commit (SI-34). Only
      // the `llm` evaluator reads it, and only on demand.
      ...(evaluators.some(({ type }) => type === "llm")
        ? { files: nativeReviewFiles(env.ARTIFACTS, workspaceRemote, evaluatedSha, logger) }
        : {}),
    },
  );
  // The checks a follow-up carried forward go back on its review (SI-219).
  const ran = ranRaw.map((run) =>
    run.evaluatorType === "llm"
      ? { ...run, result: withCarriedChecks(run.result, incremental, policy) }
      : run,
  );
  if (reviewDeferred === "advisory") {
    ran.push({ evaluatorType: "llm", result: pendingReviewPlaceholder() });
  }
  // Back where the review would have run, so the gates keep their order.
  if (reused !== null) {
    ran.splice(Math.min(reviewIndex, ran.length), 0, { evaluatorType: "llm", result: reused });
  }
  const evaluated = combineVerdict(ran, policy, logger);
  identity ??= await withBase(reviewIdentity(policy), mergeBaseOid, intent);
  const stamped = stampReviews(evaluated.evalRuns, {
    tipSha: evaluatedSha,
    prior: priorReview,
    incremental,
    identity,
    reused: reused !== null,
  });
  const evalRuns = stamped.runs;
  // The change's own verdict says it too, since that is the reason the change
  // page and the API lead with.
  const evalResult =
    stamped.note === ""
      ? evaluated.evalResult
      : { ...evaluated.evalResult, reason: `${evaluated.evalResult.reason} ${stamped.note}` };

  return ok({
    diff,
    evaluatedSha,
    evaluatedTreeOid,
    workspaceHeadSha,
    baseOid,
    mergeBaseOid,
    behindBy,
    evalRuns,
    evalResult,
    billingSubject,
    policy,
    reviewDeferred,
    reviewIndex,
  });
}

type RecordedEvalRuns = Extract<
  Awaited<ReturnType<typeof recordEvalRuns>>,
  { success: true }
>["data"];

export interface ChangeCreationActor {
  userId?: string;
  agentId?: string;
  /** When the actor is an agent, its owning user. Recorded as the change's
   * human author so the owner's approval cannot satisfy requiredApprovals. */
  agentOwnerId?: string;
}

/**
 * What change creation produced: a change evaluated inline, or one created in
 * `evaluating` and waiting on a run the caller must dispatch (#412).
 */
export type ChangeCreationOutcome =
  | { mode: "evaluated"; change: Change; evalResult: EvalResult; evalRuns: RecordedEvalRuns }
  | { mode: "queued"; change: Change; runId: string };

/**
 * Create a change from a workspace and either run the full evaluation suite
 * inline — recording eval runs, costs, status, and events — or, with
 * `queueRun`, create it in `evaluating` under a fresh run id and return
 * without evaluating anything. The queued caller owns dispatching that run
 * (`dispatchEvaluationRun`); nothing here sends a message, so a queued change
 * is never left waiting on a run that was not created.
 *
 * Callers must have already authorized the actor for project write and
 * verified the workspace belongs to the project and the project is not being
 * deleted.
 *
 * Errors preserve the underlying failure's statusCode (5xx for infrastructure
 * — D1 writes, token minting — 4xx otherwise) so HTTP front doors can map them
 * faithfully; once the change row exists, its id rides in the error context.
 */
export async function createChangeWithEvaluation(
  env: Env,
  logger: Logger,
  args: {
    project: ProjectEntry;
    projectName: string;
    workspaceName: string;
    workspaceRemote: string;
    /** What the change is, in its opener's words. Already validated. */
    title?: string;
    description?: string;
    actor: ChangeCreationActor;
    /** Cloudflare Workers `ExecutionContext.waitUntil`, when the caller has one. */
    waitUntil?: (promise: Promise<unknown>) => void;
    /**
     * Origin of the request creating the change. Only used to tell a check
     * runner where to report when the operator has not set `APP_URL` (#414).
     */
    requestOrigin?: string;
    /**
     * Create the change waiting on this evaluation run instead of evaluating
     * inline (#412). The run id is the caller's so it can dispatch the same
     * run it asked for.
     */
    queueRun?: { runId: string };
  },
): Promise<Result<ChangeCreationOutcome, AppError>> {
  const { project, projectName, workspaceName, workspaceRemote, actor, waitUntil, queueRun } = args;
  const { requestOrigin } = args;
  const { userId, agentId } = actor;
  // The human author: the acting user, or (for agent-authored changes) the
  // agent's owner. Excluded from the required-approval count at merge time.
  const createdByUserId = userId ?? actor.agentOwnerId;

  const baseSha = await resolveProjectHead(env, project, logger);

  // Snapshot the authoring agent's model + prompt hash at creation, so
  // provenance records the model that did the work rather than the agent's
  // current (possibly later-changed) registration.
  let agentModel: string | undefined;
  let agentPromptHash: string | undefined;
  if (agentId !== undefined) {
    const agentResult = await getAgent(env.DB, agentId, logger);
    if (agentResult.success) {
      agentModel = agentResult.data.model;
      agentPromptHash = agentResult.data.promptHash;
    } else {
      // Best effort: provenance metadata must not block change creation. Log so a
      // persistent lookup failure is visible rather than silently dropping the
      // model/prompt snapshot.
      logger.warn("Could not load agent for provenance snapshot; continuing without it", {
        agentId,
        error: agentResult.error.message,
      });
    }
  }

  const changeResult = await createChange(env.DB, logger, {
    project: projectName,
    projectId: project.id,
    workspace: workspaceName,
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(baseSha !== null ? { baseSha } : {}),
    ...(agentModel !== undefined ? { agentModel } : {}),
    ...(agentPromptHash !== undefined ? { agentPromptHash } : {}),
    ...(createdByUserId !== undefined ? { createdByUserId } : {}),
    ...(queueRun
      ? {
          evaluation: {
            runId: queueRun.runId,
            ...(createdByUserId !== undefined ? { requestedBy: createdByUserId } : {}),
          },
        }
      : {}),
  });
  if (!changeResult.success) {
    logger.error("Failed to create change", changeResult.error);
    // Preserve the storage layer's statusCode: a D1 failure is a 500, not the
    // caller's fault — flattening it to 400 misleads clients into retrying
    // with "fixed" input.
    return err(
      new AppError(
        changeResult.error.message,
        changeResult.error.code,
        changeResult.error.statusCode,
      ),
    );
  }
  const change = changeResult.data;

  const actorEvent: EventActor = agentId
    ? { type: "agent", id: agentId }
    : { type: "user", ...(userId !== undefined ? { id: userId } : {}) };

  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    {
      type: "change.created",
      project: projectName,
      changeId: change.id,
      workspace: workspaceName,
      ...(change.title ? { title: change.title } : {}),
    },
    actorEvent,
    logger,
    project.id,
  );

  if (queueRun) {
    logger.info("Change created; evaluation queued", {
      changeId: change.id,
      project: projectName,
      workspace: workspaceName,
      runId: queueRun.runId,
    });
    return ok({ mode: "queued", change, runId: queueRun.runId });
  }

  const evaluation = await evaluateWorkspace(env, logger, {
    project,
    workspaceRemote,
    // The actor is the human behind the change — the agent's owner for an
    // agent-authored one — which is who an allowance follows under PRD §4a.
    ...(createdByUserId !== undefined ? { actorUserId: createdByUserId } : {}),
    ...(waitUntil !== undefined ? { waitUntil } : {}),
    change: { title: args.title, description: args.description },
  });
  if (!evaluation.success) {
    return err(
      new AppError(evaluation.error.message, evaluation.error.code, evaluation.error.statusCode, {
        changeId: change.id,
      }),
    );
  }
  const {
    diff,
    evaluatedSha,
    evaluatedTreeOid,
    workspaceHeadSha,
    baseOid,
    mergeBaseOid,
    evalRuns,
    evalResult,
    billingSubject: createSubject,
    policy,
  } = evaluation.data;

  const newStatus: Change["status"] = evalResult.passed ? "accepted" : "needs_changes";

  const recordResult = await recordEvalRuns(env.DB, logger, change.id, evalRuns);
  if (!recordResult.success) {
    logger.error("Failed to record eval runs", recordResult.error);
    return err(
      new AppError(recordResult.error.message, "DATABASE_ERROR", 500, { changeId: change.id }),
    );
  }

  // Best-effort cost tracking: the diff clones both repos, evaluators self-report.
  const createCostSamples: CostSample[] = [
    { kind: "git_ops", quantity: 2 },
    ...evalRuns.flatMap(({ result }) => result.costs ?? []),
  ];
  await recordCosts(
    env.DB,
    logger,
    {
      project: projectName,
      projectId: project.id,
      changeId: change.id,
      workspace: workspaceName,
      ...(createSubject ?? {}),
      notify: {
        env,
        ...(createdByUserId !== undefined ? { actorUserId: createdByUserId } : {}),
        ...(waitUntil !== undefined ? { waitUntil } : {}),
      },
    },
    createCostSamples,
  );

  const updateResult = await updateChangeStatus(env.DB, logger, change.id, newStatus, {
    evalScore: evalResult.score,
    evalPassed: evalResult.passed,
    evalReason: evalResult.reason,
    evaluatedSha,
    evaluatedTreeOid,
    // Both ends from the diff's own clones. The base recorded at creation was
    // read before the diff was made and can be a commit behind it; left in
    // place, an up-to-date workspace would compare unequal to its own fork
    // point and be treated as behind the project.
    baseSha: baseOid,
    forkPointSha: mergeBaseOid,
    ...(workspaceHeadSha ? { workspaceHeadSha } : {}),
    // Flag a change that edits the merge-protection config so the merge gate can
    // require a human approval and forbid force-merging it (SA-3).
    touchesProtectedConfig: diffTouchesProtectedConfig(diff),
    // In forge mode a change that edits `.github/` needs an approval (SI-301).
    touchesGitHubConfig: diffTouchesGitHubConfig(diff),
    // No policy file on the base: say so wherever the verdict shows (SI-228).
    policyAbsent: policy.absent === true,
    policySource: policySourceOf(policy),
  });
  if (!updateResult.success) {
    logger.error("Failed to update change status", updateResult.error);
    return err(
      new AppError(
        updateResult.error.message,
        updateResult.error.code,
        updateResult.error.statusCode,
        {
          changeId: change.id,
        },
      ),
    );
  }

  // The files this revision touches, for the open changes that edit the same
  // files (SI-59). Only once the verdict is recorded, so a failed write never
  // leaves paths for a revision the change is not on. The queued path records
  // them in evaluation-run.ts.
  await recordChangedPaths(env.DB, logger, {
    changeId: change.id,
    projectId: project.id,
    paths: diffFilePaths(diff),
  });

  // After the revision is pinned, so a runner that reports immediately finds
  // the change already on the revision its checks were dispatched for (#414).
  await dispatchChecks(env, logger, {
    changeId: change.id,
    ...dispatchTextOf(change),
    project,
    policy,
    diff,
    baseSha: mergeBaseOid,
    headSha: evaluatedSha,
    headTreeSha: evaluatedTreeOid,
    ...(requestOrigin !== undefined ? { requestOrigin } : {}),
  });

  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    {
      type: "change.evaluated",
      project: projectName,
      changeId: change.id,
      score: evalResult.score,
      passed: evalResult.passed,
      ...evaluatedEventExtras(change, evalRuns, evalResult),
    },
    { type: "system" },
    logger,
    project.id,
  );

  // The flag as this run stored it, not the previous run's (SI-228).
  const { policyAbsent: _priorPolicyAbsent, policySource: _priorSource, ...unflagged } = change;
  const updatedChange: Change = {
    ...unflagged,
    ...(policy.absent === true ? { policyAbsent: true } : {}),
    policySource: policySourceOf(policy),
    status: newStatus,
    evalScore: evalResult.score,
    evalPassed: evalResult.passed,
    evalReason: evalResult.reason,
    evaluatedSha,
    evaluatedTreeOid,
    // As stored just above, so the response is the change as it now stands.
    baseSha: baseOid,
    forkPointSha: mergeBaseOid,
    ...(workspaceHeadSha ? { workspaceHeadSha } : {}),
  };

  // Layer mode: report the verdict to the change's linked GitHub PR (comment +
  // commit status). Best-effort by contract — a GitHub failure never fails the
  // evaluation — and a no-op unless the project has a GitHub source and the
  // change has a linked PR (freshly created changes normally don't yet).
  // Scheduled off the request path when the caller has a waitUntil to give us.
  const reportEvaluation = reportEvaluationToGitHub(
    env,
    updatedChange,
    project,
    buildEvaluationReport(evalResult, evalRuns, policy.absent === true),
    logger,
  );
  if (waitUntil) {
    waitUntil(reportEvaluation);
  } else {
    await reportEvaluation;
  }

  logger.info("Change created and evaluated", {
    changeId: change.id,
    project: projectName,
    workspace: workspaceName,
    status: newStatus,
    evalScore: evalResult.score,
  });

  return ok({
    mode: "evaluated",
    change: updatedChange,
    evalResult,
    evalRuns: recordResult.data,
  });
}

/**
 * Fork a server-managed workspace from a project (used by the gated git push,
 * which needs a workspace to land the incoming pack on). Mirrors the REST
 * workspace-creation route's fork + KV registration + event; callers must have
 * already authorized write and checked the project isn't being deleted.
 */
export async function createWorkspaceFork(
  env: Env,
  logger: Logger,
  args: {
    project: ProjectEntry;
    workspaceName: string;
    actor: ChangeCreationActor & { agentOwnerId?: string };
  },
): Promise<Result<{ name: string; remote: string }, AppError>> {
  const { project, workspaceName, actor } = args;
  if (!project.namespace || !project.slug) {
    return err(new AppError("Project has no namespace/slug", "INVALID_PROJECT", 400));
  }

  const artifactsRepoName = projectRepoName(project);
  let remote: string;
  try {
    ({ remote } = await forkArtifactsRepo(env.ARTIFACTS, artifactsRepoName, workspaceName));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Failed to fork workspace for push", error instanceof Error ? error : undefined, {
      workspaceName,
    });
    return err(new AppError(message, "ARTIFACTS_ERROR", 502));
  }

  const setResult = await setWorkspace(
    env.STATE,
    project.id,
    {
      name: workspaceName,
      remote,
      parent: project.id,
      createdAt: new Date().toISOString(),
      branchName: workspaceName,
      createdByUserId: actor.userId ?? actor.agentOwnerId,
      ...(actor.agentId !== undefined ? { createdByAgentId: actor.agentId } : {}),
    },
    logger,
  );
  if (!setResult.success) {
    // The fork exists but was never registered — deleting it here stops each
    // failed push from leaking an Artifacts repo. Log the coordinates either
    // way so a failed delete leaves a findable orphan, not a silent one.
    logger.error("Failed to register pushed workspace; removing orphaned fork", setResult.error, {
      remote,
      workspaceName,
      projectId: project.id,
    });
    const orphanRepoName = artifactsRepoNameFromRemote(remote);
    if (orphanRepoName) {
      await env.ARTIFACTS.delete(orphanRepoName).catch((error: unknown) => {
        logger.warn("Could not delete orphaned workspace fork", {
          repoName: orphanRepoName,
          remote,
          workspaceName,
          projectId: project.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return err(
      new AppError(setResult.error.message, setResult.error.code, setResult.error.statusCode),
    );
  }

  const actorEvent: EventActor = actor.agentId
    ? { type: "agent", id: actor.agentId }
    : { type: "user", ...(actor.userId !== undefined ? { id: actor.userId } : {}) };
  await emitEvent(
    env.DB,
    env.EVENTS_QUEUE,
    // Canonical `namespace/slug` (guaranteed by the guard above), matching the
    // change.* events this flow emits — not the mutable display name.
    {
      type: "workspace.created",
      project: `${project.namespace}/${project.slug}`,
      workspace: workspaceName,
    },
    actorEvent,
    logger,
    project.id,
  );

  return ok({ name: workspaceName, remote });
}
