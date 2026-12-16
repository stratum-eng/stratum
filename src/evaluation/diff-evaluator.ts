import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import { ok } from "../utils/result";
import { classifyDiffLines, diffNewFilePaths } from "./diff-lines";
import type { EvalPolicy, EvalResult, Evaluator } from "./types";

/** Size limits a `diff` entry gets when it sets none; the settings page names them (SI-277). */
export const DEFAULT_MAX_LINES = 500;
export const DEFAULT_MAX_FILES = 20;
const DEFAULT_FORBIDDEN_PATTERNS = ["*.lock", "node_modules/", ".env"];

function matchesGlob(pattern: string, path: string): boolean {
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(path) || new RegExp(escaped).test(path);
  }
  return path.includes(pattern);
}

/**
 * The diff's size and the files it adds or modifies, read from its real file
 * headers (Stratum issue #9, by the GitHub #296 position rule). A prefix test
 * read file content beginning "++ b/" as a header naming a file, and left out
 * of the changed-line count any added line beginning "++" or removed line
 * beginning "--".
 */
function diffStats(diff: string): {
  addedPaths: string[];
  changedLines: number;
  fileCount: number;
} {
  let changedLines = 0;
  let fileCount = 0;
  for (const line of classifyDiffLines(diff)) {
    if (line.kind === "added" || line.kind === "removed") changedLines++;
    else if (line.kind === "file") fileCount++;
  }
  return { addedPaths: diffNewFilePaths(diff), changedLines, fileCount };
}

export class DiffEvaluator implements Evaluator {
  async evaluate(
    diff: string,
    policy: EvalPolicy,
    logger: Logger,
  ): Promise<Result<EvalResult, AppError>> {
    logger.debug("Starting diff evaluation");

    const config = policy.evaluators.find((e) => e.type === "diff");
    if (!config || config.type !== "diff") {
      logger.info("No diff config found, passing by default");
      return ok({ score: 1.0, passed: true, reason: "No diff config found, passing by default." });
    }

    const maxLines = config.maxLines ?? DEFAULT_MAX_LINES;
    const maxFiles = config.maxFiles ?? DEFAULT_MAX_FILES;
    const forbiddenPatterns = config.forbiddenPatterns ?? DEFAULT_FORBIDDEN_PATTERNS;
    const requiredPatterns = config.requiredPatterns ?? [];
    const minScore = policy.minScore ?? 0.7;

    const violations: string[] = [];
    const { addedPaths, changedLines, fileCount } = diffStats(diff);

    logger.debug("Diff stats", { changedLines, fileCount, addedPaths: addedPaths.length });

    if (changedLines > maxLines) {
      violations.push(`Changed lines (${changedLines}) exceeds maxLines (${maxLines})`);
    }

    if (fileCount > maxFiles) {
      violations.push(`File count (${fileCount}) exceeds maxFiles (${maxFiles})`);
    }

    for (const pattern of forbiddenPatterns) {
      for (const path of addedPaths) {
        if (matchesGlob(pattern, path)) {
          violations.push(`File "${path}" matches forbidden pattern "${pattern}"`);
          break;
        }
      }
    }

    for (const pattern of requiredPatterns) {
      const matches = addedPaths.some((path) => matchesGlob(pattern, path));
      if (!matches) {
        violations.push(`No added file matches required pattern "${pattern}"`);
      }
    }

    const score = Math.max(0.0, 1.0 - violations.length * 0.25);
    const passed = score >= minScore;
    const reason =
      violations.length === 0 ? "Diff passed all checks." : `Diff failed: ${violations.join("; ")}`;

    if (violations.length > 0) {
      logger.info("Diff evaluation found violations", { violationCount: violations.length, score });
      return ok({ score, passed, reason, issues: violations });
    }

    logger.info("Diff evaluation complete", { score, passed });
    return ok({ score, passed, reason });
  }
}
