/**
 * Which policy a project's gates come from (SI-388), and the words every page
 * and tool uses for it. A repository's own policy file always wins entirely;
 * an organization's default policy applies only to a project in that org
 * whose base branch has no policy file; otherwise there is no policy and only
 * the defaults run (SI-228). The two policies are never merged.
 */

export const POLICY_SOURCES = ["repository", "org_default", "none"] as const;

export type PolicySource = (typeof POLICY_SOURCES)[number];

/** The source as a person reads it, the same on every surface. */
export const POLICY_SOURCE_LABELS: Readonly<Record<PolicySource, string>> = {
  repository: "This repository's policy file",
  org_default: "Your organization's default policy",
  none: "No policy",
};

/**
 * The source of a loaded policy. One `loadPolicy` marked keeps its mark; an
 * older one (cached, or stored with a review job) is read from `absent`.
 */
export function policySourceOf(policy: {
  source?: PolicySource | undefined;
  absent?: true | undefined;
}): PolicySource {
  if (policy.source !== undefined) return policy.source;
  return policy.absent === true ? "none" : "repository";
}

/** Whether a stored value is a source this code knows. */
export function isPolicySource(value: unknown): value is PolicySource {
  return typeof value === "string" && (POLICY_SOURCES as readonly string[]).includes(value);
}
