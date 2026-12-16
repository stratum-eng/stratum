/**
 * Time limits for the sandbox evaluator, shared by the evaluator itself and by
 * the policy loader that clamps user-supplied values.
 *
 * They live in their own module because the two consumers sit on opposite sides
 * of a dependency edge: `policy-loader` importing them from `sandbox-evaluator`
 * would make a config loader depend on an evaluator implementation.
 */

/** Timeout for the scored command when a policy does not set one. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Timeout for dependency install (and for the in-sandbox binary decode step)
 * when a policy does not set one.
 *
 * Lowered from 120s so the two per-phase defaults sum to exactly
 * `DEFAULT_TOTAL_BUDGET_MS`. At 120s an unconfigured project could have its
 * scored command truncated by the budget through no choice of its own, which
 * would make truncation the norm rather than the exception.
 */
export const DEFAULT_INSTALL_TIMEOUT_MS = 90_000;

/**
 * Total wall-clock a single sandbox evaluation may spend before it fails
 * closed, covering sandbox start, the checkout, install, and the scored
 * command.
 *
 * Chosen to sit under a 180s-class proxy deadline with headroom. It is a
 * judgement, not a measurement: this repo configures no request timeout
 * (`wrangler.toml` has no `[limits]` block) and the real ceiling is workerd's
 * own request duration limit.
 */
export const DEFAULT_TOTAL_BUDGET_MS = 150_000;

/** The scored command when a policy does not set one. */
export const DEFAULT_COMMAND = "npm test";

/** Floor for any per-phase timeout a policy may request. */
export const MIN_PHASE_TIMEOUT_MS = 1_000;

/**
 * Ceiling for any per-phase timeout a policy may request.
 *
 * Deliberately below `MAX_TOTAL_BUDGET_MS` so no single phase can claim an
 * entire evaluation's budget by configuration alone.
 */
export const MAX_PHASE_TIMEOUT_MS = 120_000;

/** Floor for a policy-supplied total budget. */
export const MIN_TOTAL_BUDGET_MS = 5_000;

/** Ceiling for a policy-supplied total budget. */
export const MAX_TOTAL_BUDGET_MS = 150_000;

/** Longest `command` string a policy may supply, to bound what gets executed and logged. */
export const MAX_COMMAND_LENGTH = 500;

/**
 * How long the `llm` evaluator waits for a verdict when a policy does not set
 * `timeoutMs`. Matches the providers' own transport timeout, so an unconfigured
 * project behaves exactly as it did before the evaluator had a deadline of its
 * own — the difference is that expiry is now a failing verdict the evaluator
 * names, not a transport error from whichever layer happened to give up first.
 */
export const DEFAULT_LLM_TIMEOUT_MS = 30_000;

/**
 * How long the `llm` evaluator waits when a policy sets neither `timeoutMs`
 * nor `model` (SI-256). The default model is a reasoning model and needs
 * longer than the 30 seconds a fast Workers AI model answers in; a policy that
 * names its model keeps {@link DEFAULT_LLM_TIMEOUT_MS} unless it sets its own.
 */
export const DEFAULT_MODEL_LLM_TIMEOUT_MS = 90_000;

/**
 * Bounds for a policy-supplied `llm.timeoutMs`. The same window the other
 * per-evaluator timeouts are clamped to: a policy file is repository content,
 * and an unbounded number there is an unbounded hold on a queue consumer.
 */
export const MIN_LLM_TIMEOUT_MS = MIN_PHASE_TIMEOUT_MS;
export const MAX_LLM_TIMEOUT_MS = MAX_PHASE_TIMEOUT_MS;

/**
 * The deadline an `llm` config asks for, clamped again at the point of use.
 * `sanitizeLlmConfig` already clamps a policy-supplied value, but a config can
 * reach an evaluator by other routes (a test, a future caller), and a
 * non-finite or huge number there would be an unbounded hold on the evaluation
 * consumer.
 */
export function llmTimeoutMs(
  config: { timeoutMs?: number; jobBudgetMs?: number; model?: string } | undefined,
): number {
  const raw = config?.timeoutMs;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const inline = Math.min(MAX_LLM_TIMEOUT_MS, Math.max(MIN_LLM_TIMEOUT_MS, Math.floor(raw)));
    // A policy at the inline ceiling is asking for the longest call it can
    // have; a reviewer job with its own budget (SI-33) can give it longer.
    // A shorter policy timeout is a deliberate limit and stays as written.
    const job = llmJobBudgetMs(config);
    if (job !== undefined && raw >= MAX_LLM_TIMEOUT_MS) return Math.max(inline, job);
    return inline;
  }
  // A reviewer job with its own budget (SI-33) and no policy timeout: one call
  // may use the whole review, each part still bounded by what is left of it.
  return (
    llmJobBudgetMs(config) ??
    (config?.model === undefined ? DEFAULT_MODEL_LLM_TIMEOUT_MS : DEFAULT_LLM_TIMEOUT_MS)
  );
}

/**
 * The longest time budget a reviewer job may have (SI-33): a Queues consumer
 * invocation's wall-clock limit, 15 minutes. `ASYNC_REVIEW_TIMEOUT_MS` is
 * clamped to it.
 */
export const MAX_ASYNC_REVIEW_TIMEOUT_MS = 900_000;

/**
 * A reviewer job's review budget, as `llmReviewer` sets it on the `llm` entry
 * it runs (`jobBudgetMs`), clamped again here; undefined for every other
 * review, whose timing the policy sets.
 */
export function llmJobBudgetMs(config: { jobBudgetMs?: number } | undefined): number | undefined {
  const raw = config?.jobBudgetMs;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.min(MAX_ASYNC_REVIEW_TIMEOUT_MS, Math.max(1, Math.floor(raw)));
}

/**
 * How long a check run (#414) may stay `queued` or `running` when its `checks`
 * entry sets no `deadlineMs`. Sized for a real CI suite rather than for an
 * evaluator: the whole point of check runs is work that outlives a request.
 */
export const DEFAULT_CHECK_DEADLINE_MS = 30 * 60_000;

/** Bounds for a policy-supplied `checks.deadlineMs`. */
export const MIN_CHECK_DEADLINE_MS = 60_000;
export const MAX_CHECK_DEADLINE_MS = 6 * 60 * 60_000;

/** Timeout for the dispatch request when a `checks` entry sets no `timeoutMs`. */
export const DEFAULT_CHECK_DISPATCH_TIMEOUT_MS = 10_000;

/**
 * Most check names one policy file may declare across all its `checks`
 * entries. Each is a D1 row per evaluated revision and a line on the change
 * page; the bound keeps one dispatch inside a single D1 batch.
 */
export const MAX_CHECK_NAMES = 32;

/**
 * A check name: what a runner reports under and what `merge.requiredChecks`
 * lists. Path-like so `ci/test` and `build.linux` read naturally, and narrow
 * enough to render and bind without escaping.
 */
export const CHECK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;

/** What a rejected check name is told. */
export const CHECK_NAME_RULE =
  "must be 1-64 characters of letters, digits, '.', '_', '-' or '/', starting with a letter or digit";

/**
 * A `github_checks` name (SI-301): a GitHub Actions job name as GitHub shows it,
 * such as `Unit Tests` or `Packages (Node 20)`. Wider than
 * {@link CHECK_NAME_PATTERN} because job names are written for people; still a
 * single line of printable characters, so it renders and binds as plain text.
 */
export const GITHUB_CHECK_NAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9 ._/()&:+,#-]{0,98}[A-Za-z0-9._/()&:+,#-])?$/;

/** What a rejected `github_checks` name is told. */
export const GITHUB_CHECK_NAME_RULE =
  "must be 1-100 characters of letters, digits, spaces and . _ / ( ) & : + , # -, starting with a letter or digit and not ending in a space";

/**
 * The deadline a `checks` entry asks for, clamped again at the point of use
 * for the reason `llmTimeoutMs` gives.
 */
export function checkDeadlineMs(config: { deadlineMs?: number } | undefined): number {
  const raw = config?.deadlineMs;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CHECK_DEADLINE_MS;
  return Math.min(MAX_CHECK_DEADLINE_MS, Math.max(MIN_CHECK_DEADLINE_MS, Math.floor(raw)));
}

/** Diff characters one `llm` call carries when a policy sets no `maxDiffChars`. */
export const DEFAULT_LLM_DIFF_WINDOW_CHARS = 24_000;
/**
 * Bounds for a policy-supplied `llm.maxDiffChars`. The ceiling stops a hostile
 * policy blowing the model's context or the Worker's memory; the floor stops a
 * tiny or fractional value feeding the model an effectively empty part.
 */
export const MAX_LLM_DIFF_WINDOW_CHARS = 100_000;
export const MIN_LLM_DIFF_WINDOW_CHARS = 1_000;

/**
 * Hard cap on model calls in one review (SI-34). A diff larger than the window
 * is reviewed in parts rather than truncated; this and the character budget
 * below are what bound the cost of doing so.
 */
export const MAX_LLM_REVIEW_PARTS = 12;
/** Parts' worth of diff a review may read when a policy sets no `maxReviewChars`. */
export const DEFAULT_LLM_REVIEW_PARTS = 8;
/** Ceiling for a policy-supplied `llm.maxReviewChars`, whatever the window. */
export const MAX_LLM_REVIEW_CHARS = 1_000_000;
/**
 * Parts reviewed at once. Below the six simultaneous outbound connections a
 * Worker invocation may hold, so a review never queues behind itself.
 */
export const LLM_REVIEW_CONCURRENCY = 4;

/** The per-call diff window an `llm` config asks for, clamped. */
export function llmDiffWindowChars(config: { maxDiffChars?: number } | undefined): number {
  const raw = config?.maxDiffChars;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_LLM_DIFF_WINDOW_CHARS;
  return Math.min(Math.max(Math.floor(raw), MIN_LLM_DIFF_WINDOW_CHARS), MAX_LLM_DIFF_WINDOW_CHARS);
}

/**
 * The total characters of diff an `llm` review may read across all its parts:
 * the cost ceiling. Never below one window (a review always reads at least as
 * much as one call did before SI-34), and never more than the part cap can
 * carry or {@link MAX_LLM_REVIEW_CHARS}.
 */
export function llmReviewBudgetChars(
  config: { maxDiffChars?: number; maxReviewChars?: number } | undefined,
): number {
  const window = llmDiffWindowChars(config);
  const ceiling = Math.min(MAX_LLM_REVIEW_CHARS, window * MAX_LLM_REVIEW_PARTS);
  const raw = config?.maxReviewChars;
  const wanted =
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.floor(raw)
      : window * DEFAULT_LLM_REVIEW_PARTS;
  return Math.min(ceiling, Math.max(window, wanted));
}

/**
 * Rounds of read requests an exploring reviewer may make before its verdict
 * (SI-89), each another call. Here so the review's deadline can count them.
 */
export const LLM_EXPLORE_ROUNDS = 3;
/**
 * The longest an exploring review may take however many parts it has: ten
 * minutes, so a review that reads can never hold an evaluation for long.
 */
export const MAX_EXPLORING_REVIEW_MS = 600_000;

/**
 * The longest an `llm` review can take: every wave of parallel calls running
 * to its own timeout. The evaluator's outer deadline is sized from this, so a
 * review in parts is never cut off by a deadline sized for one call. A review
 * that explores (SI-89) makes up to {@link LLM_EXPLORE_ROUNDS} more calls per
 * part, one after another, so each wave gets that many more timeouts, within
 * {@link MAX_EXPLORING_REVIEW_MS}. A reviewer job given a budget of its own
 * (`ASYNC_REVIEW_TIMEOUT_MS`) gets that instead.
 */
export function llmReviewDeadlineMs(
  config:
    | {
        timeoutMs?: number;
        maxDiffChars?: number;
        maxReviewChars?: number;
        explore?: boolean;
        jobBudgetMs?: number;
        model?: string;
      }
    | undefined,
): number {
  // A reviewer job with its own budget (SI-33) gets exactly that.
  const job = llmJobBudgetMs(config);
  if (job !== undefined) return job;
  const waves = Math.ceil(MAX_LLM_REVIEW_PARTS / LLM_REVIEW_CONCURRENCY);
  const plain = waves * llmTimeoutMs(config);
  if (config?.explore !== true) return plain;
  return Math.max(plain, Math.min(MAX_EXPLORING_REVIEW_MS, plain * (LLM_EXPLORE_ROUNDS + 1)));
}

/**
 * Output tokens one `llm` review call asks for (SI-30), and the share of each
 * call the usage reservation sets aside for the answer. One number for every
 * provider, and for the reservation, so what is asked for and what is reserved
 * cannot drift apart.
 *
 * Workers AI defaults a text model to 256 output tokens when the request names
 * none, which cut off any verdict that listed more than a finding or two and
 * failed it closed: the gate rewarded short "looks fine" answers. A structured
 * finding (file, line, severity, category, title, body, confidence) runs to
 * 80-150 tokens, so this leaves room for about twenty.
 */
export const LLM_MAX_OUTPUT_TOKENS = 3_000;
/** Floor and ceiling for a policy-supplied `llm.maxOutputTokens` (SI-33). */
export const MIN_LLM_OUTPUT_TOKENS = 500;
export const MAX_LLM_OUTPUT_TOKENS = 32_000;

/**
 * The output budget an `llm` config asks for, clamped. A reasoning model
 * spends its reasoning from the same budget, so one that thinks needs more
 * than the default to have anything left for the verdict.
 */
export function llmMaxOutputTokens(config: { maxOutputTokens?: number } | undefined): number {
  const raw = config?.maxOutputTokens;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return LLM_MAX_OUTPUT_TOKENS;
  return Math.min(MAX_LLM_OUTPUT_TOKENS, Math.max(MIN_LLM_OUTPUT_TOKENS, Math.floor(raw)));
}
