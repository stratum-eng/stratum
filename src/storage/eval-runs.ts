import {
  type ReviewOutcomeKind,
  type StoredReviewOutcome,
  outcomeToStore,
} from "../evaluation/advisory";
import type { EvalResult, InlineReviewSetting, ReviewCoverage } from "../evaluation/types";
import { newId } from "../utils/ids";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";

export interface EvalRun {
  id: string;
  changeId: string;
  evaluatorType: string;
  score: number;
  passed: boolean;
  reason: string;
  issues?: string[];
  ranAt: string;
  /**
   * Which evaluation pass wrote this row. Shared by every row from one
   * `runEvaluation`, and sortable as a string (see {@link recordEvalRuns}).
   *
   * Absent on rows written before migration 048, where the merge gate falls
   * back to grouping by `ranAt`.
   */
  roundId?: string;
  /** Model tokens this run spent, when it called one (SI-38). */
  llmTokens?: number;
  /** True when `llmTokens` is the character-count estimate, not reported counts. */
  llmTokensEstimated?: boolean;
  /** Dollars the operator paid for this run, in millionths. Platform AI review only. */
  usdMicros?: number;
  /** The model platform-paid AI review called for this run (SI-38). */
  llmModel?: string;
  /** What the AI review on this row read (SI-36); `llm` rows only. */
  review?: ReviewCoverage;
  /**
   * False when the policy this run was evaluated under turned inline review
   * comments off (`review.inlineComments: false`, SI-62). Absent means on.
   */
  inlineReview?: InlineReviewSetting;
  /** What an AI review came to (SI-114); `llm` rows written since migration 095. */
  outcome?: StoredReviewOutcome;
}

/** The `outcome` column's value for a run: JSON for an `llm` run, null for any other. */
export function serializeOutcome(
  evaluatorType: string,
  result: Pick<EvalResult, "passed" | "incomplete" | "advisory" | "pending">,
): string | null {
  const outcome = outcomeToStore(evaluatorType, result);
  return outcome === null ? null : JSON.stringify(outcome);
}

/** Copy the stored outcome onto a run, as `rowToEvalRun` reads it back. */
export function withEvalRunOutcome(
  run: EvalRun,
  evaluatorType: string,
  result: Pick<EvalResult, "passed" | "incomplete" | "advisory" | "pending">,
): EvalRun {
  const outcome = outcomeToStore(evaluatorType, result);
  if (outcome !== null) run.outcome = outcome;
  return run;
}

const OUTCOME_KINDS: readonly ReviewOutcomeKind[] = [
  "passed",
  "failed",
  "would_pass",
  "would_block",
  "incomplete",
  "pending",
];

/**
 * The `outcome` column read back, or undefined when absent or malformed, in
 * which case readers fall back to the reason text as they do for older rows.
 */
export function parseOutcome(value: string | null | undefined): StoredReviewOutcome | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { kind, advisory, unreviewed } = parsed as Record<string, unknown>;
    if (!OUTCOME_KINDS.includes(kind as ReviewOutcomeKind)) return undefined;
    if (typeof advisory !== "boolean") return undefined;
    const outcome: StoredReviewOutcome = { kind: kind as ReviewOutcomeKind, advisory };
    if (unreviewed === undefined) return outcome;
    if (!Array.isArray(unreviewed) || !unreviewed.every((f) => typeof f === "string")) {
      return undefined;
    }
    outcome.unreviewed = unreviewed as string[];
    return outcome;
  } catch {
    return undefined;
  }
}

/**
 * The `inline_review` column of an `eval_runs` row: 0 when the policy turned
 * inline review comments off, NULL otherwise (the default, on). Stored with the
 * run so a report rebuilt from storage, on promotion, honours the policy the
 * verdict was reached under without loading it again.
 */
export function evalRunInlineReviewColumn(result: EvalResult): 0 | 2 | null {
  if (result.inlineReview === false) return 0;
  return result.inlineReview === "all" ? 2 : null;
}

/**
 * The cost columns of an `eval_runs` row, from an evaluator's result, in the
 * order every INSERT binds them: `llm_tokens`, `llm_tokens_estimated`,
 * `usd_micros`, `llm_model`. NULL where nothing is known, so an evaluator that
 * calls no model reads as "no model", not as a free one.
 */
export function evalRunCostColumns(
  result: EvalResult,
): [number | null, number | null, number | null, string | null] {
  const llm = (result.costs ?? []).filter(
    (cost) => cost.kind === "llm_tokens" && Number.isFinite(cost.quantity) && cost.quantity >= 0,
  );
  const tokens =
    llm.length > 0 ? Math.round(llm.reduce((sum, cost) => sum + cost.quantity, 0)) : null;
  const estimated = tokens === null ? null : llm.some((cost) => cost.estimated === true) ? 1 : 0;
  const usd =
    result.usdMicros !== undefined && Number.isFinite(result.usdMicros) && result.usdMicros >= 0
      ? Math.round(result.usdMicros)
      : null;
  const model = result.llmModel?.trim() ? result.llmModel.trim() : null;
  return [tokens, estimated, usd, model];
}

/** Copy the known cost fields onto a run, as `rowToEvalRun` reads them back. */
export function withEvalRunCost(run: EvalRun, result: EvalResult): EvalRun {
  const [tokens, estimated, usd, model] = evalRunCostColumns(result);
  if (tokens !== null) {
    run.llmTokens = tokens;
    run.llmTokensEstimated = estimated === 1;
  }
  if (usd !== null) run.usdMicros = usd;
  if (model !== null) run.llmModel = model;
  return run;
}

interface EvalRunRow {
  id: string;
  change_id: string;
  evaluator_type: string;
  score: number;
  passed: number;
  reason: string;
  issues: string | null;
  ran_at: string;
  round_id: string | null;
  /** Absent on a database that has not run migration 089. */
  llm_tokens?: number | null;
  llm_tokens_estimated?: number | null;
  usd_micros?: number | null;
  /** Absent on a database that has not run migration 094. */
  llm_model?: string | null;
  /** Absent on a database that has not run migration 093. */
  inline_review?: number | null;
  review?: string | null;
  /** Absent on a database that has not run migration 095. */
  outcome?: string | null;
}

/** The `review` column's value for a result: JSON, or null when it has none. */
export function serializeReview(result: Pick<EvalResult, "review">): string | null {
  return result.review !== undefined ? JSON.stringify(result.review) : null;
}

/**
 * The `review` column read back, or undefined when absent or malformed. A
 * malformed value is treated as no review, which only costs a full review.
 */
export function parseReview(value: string | null | undefined): ReviewCoverage | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const {
      scope,
      toSha,
      fromSha,
      findings,
      blocking,
      policyHash,
      model,
      baseSha,
      intentHash,
      dropped,
      unverified,
      verified,
    } = parsed as Record<string, unknown>;
    if (scope !== "full" && scope !== "incremental") return undefined;
    const strings = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((f) => typeof f === "string");
    if (!strings(findings)) return undefined;
    const review: ReviewCoverage = { scope, findings };
    if (strings(blocking)) review.blocking = blocking;
    if (typeof toSha === "string") review.toSha = toSha;
    if (typeof fromSha === "string") review.fromSha = fromSha;
    if (typeof policyHash === "string") review.policyHash = policyHash;
    if (typeof model === "string") review.model = model;
    if (typeof baseSha === "string") review.baseSha = baseSha;
    if (typeof intentHash === "string") review.intentHash = intentHash;
    if (Array.isArray(dropped)) {
      const kept = dropped.filter(
        (entry): entry is { finding: string; reason: string } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as Record<string, unknown>).finding === "string" &&
          typeof (entry as Record<string, unknown>).reason === "string",
      );
      if (kept.length > 0) {
        review.dropped = kept.map(({ finding, reason }) => ({ finding, reason }));
      }
    }
    if (typeof unverified === "object" && unverified !== null) {
      const { count, why } = unverified as Record<string, unknown>;
      if (
        typeof count === "number" &&
        Number.isInteger(count) &&
        count > 0 &&
        typeof why === "string"
      ) {
        review.unverified = { count, why };
      }
    }
    if (verified === true) review.verified = true;
    return review;
  } catch {
    return undefined;
  }
}

function rowToEvalRun(row: EvalRunRow): EvalRun {
  const run: EvalRun = {
    id: row.id,
    changeId: row.change_id,
    evaluatorType: row.evaluator_type,
    score: row.score,
    passed: row.passed === 1,
    reason: row.reason,
    ranAt: row.ran_at,
  };
  if (typeof row.round_id === "string") run.roundId = row.round_id;
  if (typeof row.llm_tokens === "number") {
    run.llmTokens = row.llm_tokens;
    run.llmTokensEstimated = row.llm_tokens_estimated === 1;
  }
  if (typeof row.usd_micros === "number") run.usdMicros = row.usd_micros;
  if (typeof row.llm_model === "string" && row.llm_model) run.llmModel = row.llm_model;
  const review = parseReview(row.review);
  if (review !== undefined) run.review = review;
  if (row.inline_review === 0) run.inlineReview = false;
  else if (row.inline_review === 2) run.inlineReview = "all";
  const outcome = parseOutcome(row.outcome);
  if (outcome !== undefined) run.outcome = outcome;
  if (row.issues !== null) {
    try {
      const parsed = JSON.parse(row.issues);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        run.issues = parsed as string[];
      }
    } catch {
      // ignore malformed issues
    }
  }
  return run;
}

export async function recordEvalRuns(
  db: D1Database,
  logger: Logger,
  changeId: string,
  results: Array<{ evaluatorType: string; result: EvalResult }>,
): Promise<Result<EvalRun[], Error>> {
  logger.info("Recording eval runs", { changeId, count: results.length });

  try {
    const stmt = db.prepare(
      "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, issues, ran_at, round_id, llm_tokens, llm_tokens_estimated, usd_micros, llm_model, review, inline_review, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );

    const runs: EvalRun[] = [];
    const statements: D1PreparedStatement[] = [];

    // One timestamp for the whole batch, not one per row: every run here came
    // from a single `runEvaluation` pass, and rows from one pass must agree on
    // when it happened. Stamping rows individually let a batch straddle a
    // millisecond boundary (#336).
    const ranAt = new Date().toISOString();

    // What actually identifies the round, because equal timestamps do not: two
    // passes can land in the same millisecond (an initial evaluation and a
    // re-evaluation, or two concurrent POST /changes/:id/evaluate calls — that
    // route takes no lock), and the merge gate folding them into one round can
    // block a change on a verdict a later round already superseded.
    //
    // Timestamp-prefixed so it sorts chronologically as a plain string — the
    // prefix is a fixed-width ISO 8601 UTC instant — which lets the gate pick
    // the newest round without a second ordering column.
    //
    // The ordering between two rounds that share a millisecond is stable but
    // arbitrary: the prefixes tie and the random suffix decides. That is a
    // deliberate stopping point rather than an oversight. The gate then applies
    // ONE round's verdict whole instead of mixing two, which is the property
    // that matters; picking the truly later of two sub-millisecond passes would
    // need a shared sequence no isolate can provide, and a pass takes orders of
    // magnitude longer than a millisecond to produce, so the tie needs two
    // concurrent re-evaluations to arise at all.
    const roundId = `${ranAt}#${newId("evr")}`;

    for (const { evaluatorType, result } of results) {
      const id = newId("evl");
      const run: EvalRun = {
        id,
        changeId,
        evaluatorType,
        score: result.score,
        passed: result.passed,
        reason: result.reason,
        ranAt,
        roundId,
      };
      if (result.issues !== undefined) run.issues = result.issues;
      withEvalRunCost(run, result);
      if (result.review !== undefined) run.review = result.review;
      if (result.inlineReview !== undefined) run.inlineReview = result.inlineReview;
      withEvalRunOutcome(run, evaluatorType, result);
      runs.push(run);

      statements.push(
        stmt.bind(
          id,
          changeId,
          evaluatorType,
          result.score,
          result.passed ? 1 : 0,
          result.reason,
          result.issues !== undefined ? JSON.stringify(result.issues) : null,
          ranAt,
          roundId,
          ...evalRunCostColumns(result),
          serializeReview(result),
          evalRunInlineReviewColumn(result),
          serializeOutcome(evaluatorType, result),
        ),
      );
    }

    await db.batch(statements);
    logger.info("Eval runs recorded successfully", { changeId, count: runs.length });
    return ok(runs);
  } catch (error) {
    logger.error("Failed to record eval runs", error instanceof Error ? error : undefined, {
      changeId,
      count: results.length,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Whether the change's latest evaluation still has an AI review running
 * (SI-282): any run in the newest round whose outcome is `pending`. With
 * background review (`ASYNC_REVIEW`) a change reads `accepted` before its
 * review's findings exist, so an agent waits for this to be false before it
 * acts on findings or promotes. Rounds are told apart by `roundId`, newest by
 * a plain max as the merge gate does (rows from before migration 048 fall
 * back to `ranAt`). False when there are no runs, or no `llm` gate.
 */
export function reviewPending(runs: readonly EvalRun[]): boolean {
  const roundKey = (run: EvalRun): string => run.roundId ?? run.ranAt;
  let latest: string | undefined;
  for (const run of runs) {
    const key = roundKey(run);
    if (latest === undefined || key > latest) latest = key;
  }
  return runs.some((run) => roundKey(run) === latest && run.outcome?.kind === "pending");
}

export async function listEvalRuns(
  db: D1Database,
  logger: Logger,
  changeId: string,
): Promise<Result<EvalRun[], Error>> {
  logger.debug("Listing eval runs", { changeId });

  try {
    const result = await db
      .prepare("SELECT * FROM eval_runs WHERE change_id = ? ORDER BY ran_at ASC")
      .bind(changeId)
      .all<EvalRunRow>();

    logger.debug("Eval runs listed", { changeId, count: result.results.length });
    return ok(result.results.map(rowToEvalRun));
  } catch (error) {
    logger.error("Failed to list eval runs", error instanceof Error ? error : undefined, {
      changeId,
    });
    return err(error instanceof Error ? error : new Error(String(error)));
  }
}
