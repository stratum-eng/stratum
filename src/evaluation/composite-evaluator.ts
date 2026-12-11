import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { err, ok } from "../utils/result";
import type { EvalPolicy, EvalResult, EvaluationContext, Evaluator } from "./types";

export class CompositeEvaluator {
  constructor(private evaluators: Evaluator[]) {}

  async evaluate(
    diff: string,
    policy: EvalPolicy,
    logger: Logger,
    context?: EvaluationContext,
  ): Promise<Result<EvalResult[], AppError>> {
    logger.debug("Starting composite evaluation", { evaluatorCount: this.evaluators.length });

    try {
      const results: EvalResult[] = [];
      for (const evaluator of this.evaluators) {
        const result = await evaluator.evaluate(diff, policy, logger, context);
        if (result.success) {
          results.push(result.data);
        } else {
          logger.error("Evaluator failed", result.error);
          return err(result.error);
        }
      }

      logger.info("Composite evaluation complete", { resultCount: results.length });
      return ok(results);
    } catch (error) {
      const appError = error instanceof Error ? error : new Error(String(error));
      logger.error("Composite evaluation failed", appError);
      return err(appError as AppError);
    }
  }

  async evaluateAndAggregate(
    diff: string,
    policy: EvalPolicy,
    logger: Logger,
    context?: EvaluationContext,
  ): Promise<Result<EvalResult, AppError>> {
    logger.debug("Starting aggregated evaluation");

    const results = await this.evaluate(diff, policy, logger, context);
    if (!results.success) {
      return results;
    }

    const aggregated = this.aggregate(results.data, policy, logger);
    return ok(aggregated);
  }

  aggregate(results: EvalResult[], policy: EvalPolicy, logger: Logger): EvalResult {
    logger.debug("Aggregating evaluation results", { resultCount: results.length });

    if (results.length === 0) {
      return { score: 0, passed: false, reason: "No evaluators ran." };
    }

    const requireAll = policy.requireAll ?? true;

    const passed = requireAll ? results.every((r) => r.passed) : results.some((r) => r.passed);

    // A review still running as a reviewer job (SI-33) has no score yet; its
    // placeholder 0 is left out rather than averaged in. It still counts
    // towards `passed`, which it passes, as the advisory review it stands in
    // for will.
    const scored = results.some((r) => r.pending !== true)
      ? results.filter((r) => r.pending !== true)
      : results;
    const score = requireAll
      ? scored.reduce((sum, r) => sum + r.score, 0) / (scored.length || 1)
      : Math.max(...scored.map((r) => r.score));

    const failingReasons = results.filter((r) => !r.passed).map((r) => r.reason);
    const reason =
      failingReasons.length === 0 ? "All evaluators passed." : failingReasons.join(" ");

    const issues = results.flatMap((r) => r.issues ?? []);

    logger.info("Aggregation complete", { score, passed, issueCount: issues.length });

    return {
      score,
      passed,
      reason,
      ...(issues.length > 0 ? { issues } : {}),
    };
  }
}
