/**
 * Named review checks (SI-61): pass/fail questions a project asks Stratum
 * Review on every change, declared under `review.checks` in the policy file.
 *
 * Each check is answered in the same model call as the review itself, in a
 * `checks` list beside the findings, so a check costs prompt text, not a call.
 * A check in `error` mode that fails fails the `llm` gate; one in `warning`
 * mode is reported and never blocks.
 *
 * Results travel as lines of the `llm` run's `issues`, in the one form
 * {@link formatCheckIssue} writes and {@link parseCheckIssue} reads, the same
 * way findings travel (`formatFinding`). That keeps them on the stored run
 * without a schema change, so the change page, the pull request comment and
 * the per-check commit statuses all read the same record, including when a
 * report is rebuilt from storage at promotion.
 */

/** How a failing check is treated. */
export type ReviewCheckMode = "warning" | "error";

/** One `review.checks` entry, validated. */
export interface ReviewCheck {
  /** Lowercase slug, unique in the policy: it names the commit status. */
  name: string;
  mode: ReviewCheckMode;
  instructions: string;
  /**
   * Repo-relative path globs saying what the check is about (SI-219). On a
   * follow-up review whose new commits touch none of them, the check's last
   * answer is carried forward instead of asked again. Absent: every follow-up
   * that changes any of the change's own files asks it again; a catch-up merge
   * that brought none of them carries every answer, as nothing it judged moved.
   */
  paths?: string[];
}

/** What one check came to on one review. */
export interface ReviewCheckResult {
  name: string;
  mode: ReviewCheckMode;
  passed: boolean;
  reason: string;
}

export const MAX_REVIEW_CHECKS = 5;
export const MAX_REVIEW_CHECK_INSTRUCTION_CHARS = 3_000;
/** Most `paths` globs one check may list, and the longest one (SI-219). */
export const MAX_REVIEW_CHECK_PATHS = 20;
export const MAX_REVIEW_CHECK_PATH_CHARS = 200;
/** A check name, which becomes `stratum/review/<name>` on GitHub. */
export const REVIEW_CHECK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The commit-status context prefix for check results. */
export const REVIEW_CHECK_STATUS_PREFIX = "stratum/review/";

const MAX_REASON_CHARS = 500;

const CHECK_ISSUE =
  /^\[check ([a-z0-9][a-z0-9-]{0,39}): (passed|failed) \((warning|error)\)\] (.*)$/;

/** One check result as a line of `EvalResult.issues`. */
export function formatCheckIssue(result: ReviewCheckResult): string {
  return `[check ${result.name}: ${result.passed ? "passed" : "failed"} (${result.mode})] ${oneLine(result.reason)}`;
}

/** Read a check result back from an `issues` line, or null when the line is not one. */
export function parseCheckIssue(issue: string): ReviewCheckResult | null {
  const match = CHECK_ISSUE.exec(issue);
  if (!match) return null;
  const [, name, outcome, mode, reason] = match;
  if (!name || !outcome || !mode || reason === undefined) return null;
  return { name, mode: mode as ReviewCheckMode, passed: outcome === "passed", reason };
}

/** Does this result fail the gate? */
export function checkBlocks(result: ReviewCheckResult): boolean {
  return !result.passed && result.mode === "error";
}

/**
 * Match the model's `checks` answers to the configured checks, by name.
 *
 * Every configured check gets a result. One the model did not answer, or
 * answered without a boolean, fails: a check nobody evaluated has not passed.
 * Answers for checks the policy does not declare are ignored.
 */
export function resolveCheckAnswers(
  checks: readonly ReviewCheck[],
  answers: unknown,
): ReviewCheckResult[] {
  const byName = new Map<string, { passed: unknown; reason: unknown }>();
  if (Array.isArray(answers)) {
    for (const answer of answers) {
      if (answer === null || typeof answer !== "object" || Array.isArray(answer)) continue;
      const a = answer as Record<string, unknown>;
      if (typeof a.name !== "string") continue;
      const key = a.name.trim().toLowerCase();
      if (!byName.has(key)) byName.set(key, { passed: a.passed, reason: a.reason });
    }
  }
  return checks.map((check) => {
    const answer = byName.get(check.name);
    if (!answer || typeof answer.passed !== "boolean") {
      return {
        name: check.name,
        mode: check.mode,
        passed: false,
        reason: "The reviewer gave no answer for this check, so it did not pass.",
      };
    }
    const reason =
      typeof answer.reason === "string" && answer.reason.trim().length > 0
        ? answer.reason
        : answer.passed
          ? "Passed."
          : "Failed, with no reason given.";
    return { name: check.name, mode: check.mode, passed: answer.passed, reason };
  });
}

/** Every configured check failed for one reason: the review produced no usable verdict. */
export function failedChecks(checks: readonly ReviewCheck[], why: string): ReviewCheckResult[] {
  return checks.map((check) => ({
    name: check.name,
    mode: check.mode,
    passed: false,
    reason: `Not evaluated: ${why}.`,
  }));
}

/**
 * Keep model-written text from passing for a check result. A legacy-shape
 * verdict returns its issues as the model wrote them, and a line in the check
 * form would otherwise be read back as a result nobody configured.
 */
export function neutralizeCheckLines(issues: readonly string[]): string[] {
  return issues.map((issue) => (issue.startsWith("[check ") ? `(model) ${issue}` : issue));
}

/** The verdict schema, with the `checks` answers a policy with checks asks for. */
export function schemaWithChecks(base: Record<string, unknown>): Record<string, unknown> {
  const properties = (base.properties as Record<string, unknown> | undefined) ?? {};
  const required = Array.isArray(base.required) ? (base.required as string[]) : [];
  return {
    ...base,
    properties: {
      ...properties,
      checks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            passed: { type: "boolean" },
            reason: { type: "string" },
          },
          required: ["name", "passed", "reason"],
        },
      },
    },
    required: [...required, "checks"],
  };
}

/** The system prompt's rule for answering checks. One string, so tests read what the model read. */
export const CHECKS_SYSTEM_RULE = [
  "The guidance may list named checks under 'Checks'. Answer every one of them in a `checks` list",
  'in the same JSON object: {"name": "<check name>", "passed": <bool>, "reason": "<one sentence>"}.',
  "A check passes only when the change meets it; when it fails, the reason names what is missing.",
  "A check's answer is separate from the findings and from the score.",
].join(" ");

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON_CHARS ? `${flat.slice(0, MAX_REASON_CHARS - 1)}…` : flat;
}
