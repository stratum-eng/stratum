/**
 * What Stratum tells a team whose project has no policy file (SI-228): with
 * neither `.stratum/policy.yaml` nor `stratum.config.json` on the default
 * branch, a change's only evaluators are the secret scan and the default size
 * limits, and nothing else said so. Checks from `.stratum/ci.yaml` still run:
 * they are checks, not evaluators, so the text names evaluators.
 */

/** Where adding a policy is explained: the quick start's policy step. */
export const POLICY_DOCS_URL = "https://docs.usestratum.dev/guides/quick-start/#3-add-a-policy";

/** The line a verdict carries when the base branch had no policy file. */
export const NO_POLICY_LINE =
  "No `.stratum/policy.yaml` on the default branch when this change was evaluated, so its only evaluators were the secret scan and the default size limits.";

/** The quick start's starter policy, offered on the project page to copy. */
export const STARTER_POLICY = `# .stratum/policy.yaml
evaluators:
  - type: diff        # size limits: 20 files and 500 lines by default
  - type: llm         # AI review of the diff
    advisory: true    # it posts findings but never blocks the change
`;

/**
 * For a project imported from GitHub (SI-277): in layer mode `main` lives on
 * GitHub and Stratum syncs it in, so "the default branch" means GitHub's.
 */
export const LAYER_MODE_POLICY_LINE =
  "In layer mode, commit it to the GitHub repository's default branch, and it syncs into Stratum.";

/** The policy files Stratum reads off the default branch, either of which counts. */
export const POLICY_FILE_PATHS = [".stratum/policy.yaml", "stratum.config.json"] as const;

/**
 * Whether the project page should tell a writer the default branch has no
 * policy file. Read from the file list the page already has, so no extra
 * repository read; false whenever that list isn't a full, successful listing
 * of the default branch, since a page never warns on a guess.
 */
export function policyFileMissing(
  files: readonly string[],
  filesUnavailable: boolean | undefined,
  onDefaultBranch: boolean,
  canWrite: boolean,
): boolean {
  // Only an explicit `false` means the listing succeeded: an unknown status
  // counts as unavailable, so the notice never rests on a partial list.
  if (!canWrite || !onDefaultBranch || filesUnavailable !== false || files.length === 0) {
    return false;
  }
  return !files.some((path) => (POLICY_FILE_PATHS as readonly string[]).includes(path));
}
