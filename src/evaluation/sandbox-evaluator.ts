import type { SandboxBinding, SandboxInstance } from "../types";
import type { AppError } from "../utils/errors";
import { ExternalServiceError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { err, ok } from "../utils/result";
import {
  DEFAULT_COMMAND,
  DEFAULT_INSTALL_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOTAL_BUDGET_MS,
  MAX_TOTAL_BUDGET_MS,
  MIN_TOTAL_BUDGET_MS,
} from "./limits";
import { type CheckoutResult, type CheckoutTarget, checkoutInSandbox } from "./sandbox-checkout";
import type { EvalPolicy, EvalResult, Evaluator, SandboxEvaluatorConfig } from "./types";

const MAX_OUTPUT_IN_REASON = 500;

/**
 * Read access to the workspace repo whose tree is being evaluated. Threaded in
 * by `buildEvaluators` so the sandbox runs against the FULL workspace tree
 * (the evaluated commit), not a reconstruction from diff hunks.
 */
export interface SandboxRepoAccess {
  /** The workspace repo remote. */
  remote: string;
  /** A read-scoped token for that remote. */
  token: string;
  /**
   * The evaluated commit sha (pinned as evaluated_sha). Required — not
   * optional — so a `SandboxRepoAccess` can only be constructed with a commit
   * pinned. The checkout in the sandbox compares what it checked out with
   * this commit, so a moved branch can never stand in for it: the sandbox
   * evaluator runs a merge gate and must judge exactly the evaluated tree.
   */
  ref: string;
}

/**
 * Checks the evaluated commit out inside the sandbox (SI-139); injectable so
 * tests drive what the checkout reports without a git server.
 */
export type SandboxCheckout = (
  instance: SandboxInstance,
  target: CheckoutTarget,
  opts: { timeout: number },
) => Promise<CheckoutResult>;

/**
 * Derives a pass ratio from a test runner's own summary line.
 *
 * Scored from the summary rather than the exit code because the exit code is
 * binary: a suite where 99 of 100 tests pass is indistinguishable from one
 * where none do. Both patterns are tried because runners disagree on whether
 * a clean run prints a "failed" count at all — vitest and jest omit it, so
 * "N passed" alone has to be accepted, with `failed` re-matched separately
 * rather than assumed zero from the first pattern.
 *
 * Returns `null`, never 0, when nothing parses: an unrecognised format means
 * the score is *unknown*, and reporting that as a zero would fail a change on
 * the runner's output format instead of on its tests.
 */
function parseTestOutput(stdout: string, stderr: string): number | null {
  const combined = `${stdout}\n${stderr}`;

  const match =
    combined.match(/(\d+)\s+passed[,\s]+(\d+)\s+failed/i) ?? combined.match(/(\d+)\s+passed/i);

  if (match) {
    const passed = Number.parseInt(match[1] ?? "0", 10);
    const failedMatch = combined.match(/(\d+)\s+failed/i);
    const failed = failedMatch ? Number.parseInt(failedMatch[1] ?? "0", 10) : 0;
    const total = passed + failed;
    if (total === 0) return null;
    return passed / total;
  }

  return null;
}

/**
 * The phases a sandbox evaluation spends time in, in execution order. Named so
 * a budget-exceeded reason says *where* the time went — an agent reading the
 * verdict can tell "your install is too slow" from "your suite is too slow"
 * without a human reading the output.
 */
export type SandboxPhase = "create" | "checkout" | "install" | "command";

/**
 * Bring a policy-supplied duration into range, falling back to `fallback` for
 * anything that is not a finite number.
 *
 * Duplicated in spirit by `policy-loader`, which clamps the same fields when a
 * policy file is read. Both exist on purpose: the loader produces the operator
 * warning, and this one is the boundary that actually holds, because
 * `evaluate` is reachable from a policy cache and from callers that never
 * loaded a file.
 */
function clampToRange(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Stable prefix for a budget-exceeded verdict. Exported because it is the
 * contract callers and tests match on: the free-text remainder may change, this
 * may not.
 */
export function budgetExceededReason(phase: SandboxPhase, totalBudgetMs: number): string {
  return `sandbox budget exceeded (${phase}): evaluation did not finish within ${totalBudgetMs}ms`;
}

/**
 * A wall-clock allowance shared across every phase of one evaluation.
 *
 * Exists because the per-phase timeouts are independent: with defaults, install
 * and the scored command alone permit their sum, and nothing bounded the total.
 * A caller or proxy gives up long before that, leaving the submitter with no
 * verdict.
 *
 * What it does and does not bound is load-bearing, because Workers freeze
 * `Date.now()` between I/O (see `src/utils/phase-timer.ts`): time spent
 * *awaiting the sandbox* advances the clock and is bounded reliably — that is
 * the overrun this exists for — while pure-CPU work inside the Worker (pack
 * decompression, base64 encoding a large tree) may read as ~0ms and is
 * constrained by workerd's CPU limit rather than by this.
 */
export interface Budget {
  /** Milliseconds left before the budget is exhausted; never negative. */
  remaining(): number;
  /** The timeout a phase may actually use: `min(requested, remaining)`. */
  allow(requestedMs: number): number;
  /** True once nothing is left. */
  expired(): boolean;
  /** The total this budget started with, for reporting. */
  readonly totalMs: number;
}

/**
 * Smallest timeout ever handed to `sandbox.run`. Never 0: the Sandbox binding
 * does not document how it reads `timeout: 0`, and "no timeout" is a plausible
 * reading — the exact opposite of what an exhausted budget means.
 */
const MIN_GRANTED_TIMEOUT_MS = 1;

/**
 * `now` is injected so tests drive elapsed time with a fake clock instead of
 * sleeping. Deliberately timer-free: an earlier design raced phases against a
 * `setTimeout`, which a fake clock cannot drive and which leaks a live timer
 * into the test event loop.
 */
export function startBudget(totalMs: number, now: () => number = Date.now): Budget {
  // `Math.max(0, NaN)` is NaN, not 0 — so a non-finite total would produce a
  // budget that never reports expired and hands `NaN` to `sandbox.run`, whose
  // handling of it is undefined. This type is exported, so the guard belongs
  // here rather than only at the call sites.
  const total = Number.isFinite(totalMs) ? totalMs : DEFAULT_TOTAL_BUDGET_MS;
  const startedAt = now();
  const remaining = () => Math.max(0, total - (now() - startedAt));
  return {
    totalMs: total,
    remaining,
    expired: () => remaining() <= 0,
    allow: (requestedMs: number) =>
      Math.max(MIN_GRANTED_TIMEOUT_MS, Math.min(requestedMs, remaining())),
  };
}

/** The lockfile names `npm ci` accepts. */
const NPM_LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"] as const;

/**
 * A lockfile means the dependency tree is already pinned, so `npm ci` installs
 * it verbatim — an evaluation score only means something if every run resolves
 * the same versions. Without one, `npm install` is the best available
 * (unpinned) approximation; without a package.json there is nothing to install,
 * because the repo is not an npm project. `--no-audit --no-fund` skip registry
 * round trips the evaluation has no use for.
 *
 * Only checks which manifest paths are *present* in the tree, as the checkout
 * reports them (`CHECKOUT_PROBE_FILES`); it never reads their contents.
 *
 * `--ignore-scripts` is the default because the tree is authored by an agent or
 * by anyone who can push to the workspace, and `preinstall`/`install`/
 * `postinstall` would otherwise execute before any human has reviewed the
 * change. It narrows the window rather than closing it — a tree-supplied
 * `.npmrc` still redirects the registry, lockfile `resolved` URLs are still
 * fetched verbatim, and the scored command runs untrusted code by design (see
 * `docs/adr/007-sandbox-evaluator-threat-model.md`). `opts` is optional so that
 * omitting it yields the *safe* behaviour.
 */
export function installCommandFor(
  files: { has(path: string): boolean },
  opts?: { allowInstallScripts?: boolean },
): string | null {
  if (!files.has("package.json")) return null;
  const base = NPM_LOCKFILES.some((lockfile) => files.has(lockfile)) ? "npm ci" : "npm install";
  const flags = opts?.allowInstallScripts === true ? "" : " --ignore-scripts";
  return `${base} --no-audit --no-fund${flags}`;
}

export class SandboxEvaluator implements Evaluator {
  /**
   * `checkout` defaults to the real in-sandbox git checkout and is a
   * parameter only so tests can say what it reports without a git server.
   *
   * `now` is injectable for the same reason: the total budget's behaviour is
   * entirely a function of elapsed time, and driving it with a fake clock is
   * the only way to test exhaustion without sleeping for minutes.
   */
  constructor(
    private sandbox: SandboxBinding,
    private repo: SandboxRepoAccess,
    private checkout: SandboxCheckout = checkoutInSandbox,
    private now: () => number = Date.now,
  ) {}

  /**
   * Runs the configured command against the full evaluated tree in a sandbox.
   *
   * The `_diff` argument is ignored on purpose. The evaluator that this
   * replaced reconstructed a pseudo-tree from the diff's `+` lines, which
   * could not run any real suite — no base tree, no untouched sources, no
   * `package.json` unless it happened to change. The pinned commit is checked
   * out inside the sandbox instead (SI-139), so the sandbox holds exactly
   * what the merge would land, and the Worker never holds the tree. The parameter stays because it is part of the `Evaluator` contract
   * shared with the diff-based evaluators.
   *
   * Three kinds of failure, deliberately distinguished:
   *
   * - The suite ran and did not pass, or a dependency install failed: score 0
   *   with `passed: false`. An evaluation that could not run must never read
   *   as one that passed, so these are verdicts, not errors.
   * - The total budget ran out: also a verdict (score 0), with a reason naming
   *   the phase. The sandbox was reachable and simply did not finish in the
   *   time allowed, which is a judgement about the change — its install or its
   *   suite is too slow for a synchronous request — not an infrastructure
   *   failure. Reached two ways: a phase that cannot be started, and a phase
   *   the budget had to shorten which then failed at that shortened timeout.
   *   A phase that hits the project's *own* configured timeout is not this —
   *   it keeps returning `err`, as it always has.
   * - The evaluated tree could not be reached or read, or the sandbox itself
   *   threw for any other reason: `err(ExternalServiceError)`. There is no
   *   verdict to give here — the caller decides whether to retry or surface the
   *   failure, and scoring 0 would fabricate a judgement about code we never
   *   saw.
   *
   * A missing SANDBOX binding or missing repo access never reaches this method
   * at all: `buildEvaluators` substitutes an `UnavailableEvaluator` at
   * construction, which is what fails those closed.
   */
  async evaluate(
    _diff: string,
    policy: EvalPolicy,
    logger: Logger,
  ): Promise<Result<EvalResult, AppError>> {
    logger.debug("Starting sandbox evaluation");

    const config = policy.evaluators.find((e): e is SandboxEvaluatorConfig => e.type === "sandbox");

    if (!config) {
      logger.info("No sandbox evaluator configured");
      return ok({ score: 1.0, passed: true, reason: "No sandbox evaluator configured" });
    }

    const command = config.command ?? DEFAULT_COMMAND;
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const installTimeoutMs = config.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    // Clamped here, not only at load time: `evaluate` is reachable from a KV
    // policy cache and from callers that never went through `policy-loader`, and
    // a `totalBudgetMs` of 0 would make every change on the project fail before
    // a sandbox was ever created.
    const totalBudgetMs = clampToRange(
      config.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS,
      MIN_TOTAL_BUDGET_MS,
      MAX_TOTAL_BUDGET_MS,
      DEFAULT_TOTAL_BUDGET_MS,
    );
    const minScore = policy.minScore ?? 0.7;

    logger.debug("Sandbox config", { command, timeoutMs, installTimeoutMs, totalBudgetMs });

    // Started before the sandbox is created, so a slow start is charged
    // against what the later phases get.
    const budget = startBudget(totalBudgetMs, this.now);

    let sb: Awaited<ReturnType<SandboxBinding["create"]>> | null = null;
    let sandboxMs = 0;
    // Tracked so a throw from a phase whose granted timeout fired can be
    // reported against the phase that actually ran out, not a guess.
    let currentPhase: SandboxPhase = "create";
    // When the current phase started, so a phase that throws still contributes
    // the time it burned to `sandbox_ms` instead of losing it.
    let phaseStartedAt: number | null = null;
    /**
     * Whether the budget — rather than the project's own configured timeout —
     * is what shortened the current phase's grant. This is what separates
     * "the total budget ran out" (a verdict) from "your configured phase
     * timeout fired" (an error, as it has always been): without it, every
     * ordinary phase timeout would be relabelled as budget exhaustion.
     */
    let grantWasBudgetCapped = false;

    /** The grant handed to the phase now running, for the timeout check below. */
    let currentGrantMs = 0;

    /** Grant a phase its timeout, recording whether the budget capped it. */
    const grantFor = (requestedMs: number): number => {
      const granted = budget.allow(requestedMs);
      grantWasBudgetCapped = granted < requestedMs;
      currentGrantMs = granted;
      return granted;
    };

    /**
     * Did the phase that just threw actually burn its whole grant?
     *
     * Distinguishes a timeout from a transient failure without matching on
     * error message text, which is binding-specific and would silently rot. A
     * Sandbox API blip 200ms into a 5s grant is infrastructure; a throw at the
     * 5s mark is the timeout firing.
     */
    const phaseConsumedItsGrant = (): boolean =>
      phaseStartedAt !== null && this.now() - phaseStartedAt >= currentGrantMs;

    /**
     * The budget ran out. Reported as a verdict rather than an error — see the
     * method doc. `costs` is omitted before the sandbox exists: there is no
     * sandbox time to report.
     */
    const budgetVerdict = (phase: SandboxPhase): Result<EvalResult, AppError> => {
      logger.info("Sandbox evaluation exceeded its total budget", { phase, totalBudgetMs });
      return ok({
        score: 0,
        passed: false,
        reason: budgetExceededReason(phase, totalBudgetMs),
        ...(sb === null ? {} : { costs: [{ kind: "sandbox_ms" as const, quantity: sandboxMs }] }),
      });
    };

    try {
      currentPhase = "create";
      sb = await this.sandbox.create();
      const instance = sb;
      logger.debug("Sandbox created");

      // Check the evaluated commit out inside the sandbox (SI-139): the same
      // tree the merge would land, so the command runs against real sources,
      // not just the added lines of the diff. Setup, like the install, so the
      // install timeout bounds it.
      currentPhase = "checkout";
      if (budget.expired()) return budgetVerdict("checkout");
      const checkoutStartedAt = this.now();
      phaseStartedAt = checkoutStartedAt;
      const checkout = await this.checkout(
        instance,
        { remote: this.repo.remote, token: this.repo.token, commit: this.repo.ref },
        { timeout: grantFor(installTimeoutMs) },
      );
      phaseStartedAt = null;
      sandboxMs += this.now() - checkoutStartedAt;
      if (checkout.exitCode !== 0) {
        // The evaluated commit could not be reached: no verdict about code
        // nobody saw, as a tree that could not be read was before.
        const output = checkout.output.slice(0, MAX_OUTPUT_IN_REASON).trim();
        logger.error(
          "Could not check out the evaluated commit in the sandbox",
          new Error(output || `exit ${checkout.exitCode}`),
        );
        return err(
          new ExternalServiceError(
            "Sandbox",
            `Could not check out the evaluated commit: ${output || `exit ${checkout.exitCode}`}`,
          ) as AppError,
        );
      }
      const files = checkout.present;

      const installCommand = installCommandFor(files, {
        allowInstallScripts: config.allowInstallScripts,
      });
      if (installCommand !== null) {
        currentPhase = "install";
        if (budget.expired()) return budgetVerdict("install");
        const installStartedAt = this.now();
        phaseStartedAt = installStartedAt;
        const install = await sb.run(installCommand, { timeout: grantFor(installTimeoutMs) });
        phaseStartedAt = null;
        sandboxMs += this.now() - installStartedAt;
        logger.debug("Sandbox install completed", {
          installCommand,
          exitCode: install.exitCode,
        });
        if (install.exitCode !== 0) {
          const output = (install.stdout + install.stderr).slice(0, MAX_OUTPUT_IN_REASON).trim();
          logger.info("Sandbox evaluation failed at dependency install", { installCommand });
          return ok({
            score: 0,
            passed: false,
            reason: `Dependency install (${installCommand}) failed: ${output}`,
            costs: [{ kind: "sandbox_ms", quantity: sandboxMs }],
          });
        }
      }

      currentPhase = "command";
      if (budget.expired()) return budgetVerdict("command");
      const runStartedAt = this.now();
      phaseStartedAt = runStartedAt;
      const result = await sb.run(command, { timeout: grantFor(timeoutMs) });
      phaseStartedAt = null;
      sandboxMs += this.now() - runStartedAt;
      logger.debug("Sandbox command completed", { exitCode: result.exitCode, sandboxMs });

      let score: number;
      if (result.exitCode === 0) {
        score = 1.0;
      } else {
        const parsed = parseTestOutput(result.stdout, result.stderr);
        score = parsed ?? 0.0;
      }

      const passed = score >= minScore;
      const reason = (result.stdout + result.stderr).slice(0, MAX_OUTPUT_IN_REASON).trim();

      logger.info("Sandbox evaluation complete", { score, passed });
      return ok({ score, passed, reason, costs: [{ kind: "sandbox_ms", quantity: sandboxMs }] });
    } catch (error) {
      // A phase whose granted timeout fired throws rather than returning, so
      // budget exhaustion can arrive here as well as at a phase gate.
      const timedOut = phaseConsumedItsGrant();
      // Charge the time the throwing phase burned before classifying, so it is
      // not lost from the cost record.
      if (phaseStartedAt !== null) sandboxMs += this.now() - phaseStartedAt;

      // Both conditions matter. `grantWasBudgetCapped` says the budget — not
      // the project's own configured timeout — is what shortened this phase;
      // without it, an ordinary configured timeout would be relabelled, quietly
      // changing what every pre-existing sandbox timeout reports.
      // `timedOut` says the phase actually spent its whole grant; without it, a
      // transient Sandbox API failure part-way through a shortened phase would
      // be reported as a definitive judgement about the change rather than the
      // retryable infrastructure error it is.
      //
      // Note `expired()` is deliberately not the test: a capped grant is
      // exactly `remaining`, so a phase that exhausts it lands within a
      // millisecond of zero, and keying on which side of that boundary the
      // clock happens to read would make the outcome nondeterministic.
      if (grantWasBudgetCapped && timedOut) return budgetVerdict(currentPhase);

      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        "Sandbox evaluation failed",
        error instanceof Error ? error : new Error(message),
      );
      return err(
        new ExternalServiceError(
          "Sandbox",
          message,
          error instanceof Error ? error : undefined,
        ) as AppError,
      );
    } finally {
      if (sb !== null) {
        // Contained deliberately: an `await` that rejects inside `finally`
        // replaces the returned Result with a rejection, which would reject the
        // `Promise.all` in `runEvaluation` and discard every other evaluator's
        // result. A sandbox we could not tear down is an operational problem to
        // log, not a reason to lose the verdict.
        try {
          await sb.destroy();
          logger.debug("Sandbox destroyed");
        } catch (destroyError) {
          logger.error(
            "Failed to destroy sandbox; instance may leak",
            destroyError instanceof Error ? destroyError : new Error(String(destroyError)),
          );
        }
      }
    }
  }
}
