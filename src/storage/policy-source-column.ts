/**
 * A change's policy source (SI-388) as the `changes.policy_absent` column
 * holds it. Its own module, with no imports but a type, so both writers
 * (`changes.ts` and `change-evaluation.ts`, which import each other) can use
 * it without depending on their load order.
 */
import type { PolicySource } from "../evaluation/policy-source";

/**
 * The `policy_absent` column, which has said since SI-228 whether a change's
 * last evaluation found no policy file (1) or one (0). SI-388 adds 2 for "the
 * base had no policy file and the organization's default policy ran", so the
 * source needs no column of its own. Older code read only `=== 1`, so a 2 reads
 * there as "a policy ran", which it did.
 */
const POLICY_SOURCE_COLUMN: Readonly<Record<PolicySource, number>> = {
  repository: 0,
  none: 1,
  org_default: 2,
};

/** The value to store for an evaluation's policy, or undefined to leave it. */
export function policyAbsentColumn(opts: {
  policyAbsent?: boolean | undefined;
  policySource?: PolicySource | undefined;
}): number | undefined {
  if (opts.policySource !== undefined) return POLICY_SOURCE_COLUMN[opts.policySource];
  if (opts.policyAbsent !== undefined) return opts.policyAbsent ? 1 : 0;
  return undefined;
}

/** The source a stored `policy_absent` value says, or undefined for NULL or anything else. */
export function policySourceFromColumn(value: number | null | undefined): PolicySource | undefined {
  if (value === 0) return "repository";
  if (value === 1) return "none";
  if (value === 2) return "org_default";
  return undefined;
}
