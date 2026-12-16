import type { PolicyCheckResult } from "./client.js";

/** Where `stratum policy check` looks when no file is named. */
export const DEFAULT_POLICY_FILE = ".stratum/policy.yaml";

/**
 * What `stratum policy check` prints and its exit code (SI-229): one
 * `file:line:column message` line per problem and exit 1 when the policy is
 * invalid, or a one-line summary and exit 0.
 */
export function formatPolicyCheck(
  result: PolicyCheckResult,
  file: string,
): { lines: string[]; exitCode: number } {
  if (result.valid) {
    const runs = result.evaluators.length > 0 ? result.evaluators.join(", ") : "no evaluators";
    return { lines: [`${file}: valid (runs ${runs})`], exitCode: 0 };
  }
  const lines = result.errors.map(
    (error) => `${file}:${error.line}:${error.column} ${error.message}`,
  );
  if (lines.length === 0) lines.push(`${file}: invalid`);
  return { lines, exitCode: 1 };
}
