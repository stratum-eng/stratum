/**
 * What a promotion says when no GitHub credential may act on the project's
 * repository (SI-271).
 *
 * `resolveGitHubToken`'s own messages are written for logs and operators
 * ("No GitHub credential may act on o/r for this project's owner"): they say
 * what was refused, not what to do. The person or agent promoting needs the
 * next step, so the three refusals a setup fixes are answered with plain copy
 * and the address of the page that fixes them. Everything else keeps the
 * message it had.
 *
 * The copy names only the repository and the project's owner, which the caller
 * can already see on the change page, and is built from those two values and
 * fixed words: never from the error's message, so nothing the error carries
 * for logs (an installation id, a token detail, another account's name)
 * reaches the caller.
 */

/**
 * Where the GitHub App is installed and linked. A fixed internal path: the
 * change page only ever links here, whatever an error body says.
 */
export const GITHUB_APP_SETUP_PATH = "/github/app/setup";

/** The refusals a GitHub App setup fixes. Their codes are part of the API. */
const SETUP_CODES = new Set([
  "GITHUB_NOT_AUTHORIZED",
  "GITHUB_APP_NOT_AUTHORIZED",
  "GITHUB_APP_PERMISSION_DENIED",
]);

/** What the error carries: a code, and for a missing permission what was asked for. */
export interface SetupRefusalSource {
  code: string;
  context?: Record<string, unknown>;
}

export interface SetupRefusal {
  error: string;
  code: string;
  setupUrl: typeof GITHUB_APP_SETUP_PATH;
}

/** GitHub's names for the permissions Stratum asks for, as GitHub's settings page shows them. */
const PERMISSION_LABELS: Record<string, string> = {
  actions: "Actions",
  administration: "Administration",
  checks: "Checks",
  contents: "Contents",
  issues: "Issues",
  metadata: "Metadata",
  pull_requests: "Pull requests",
  statuses: "Commit statuses",
  workflows: "Workflows",
};

const LEVEL_LABELS: Record<string, string> = {
  read: "read-only",
  write: "read and write",
};

/**
 * The permissions the error says were asked for, in words: "the Contents (read
 * and write) permission". Only names made of lower-case letters and
 * underscores, at a level GitHub defines, are named, so nothing but a
 * permission's name can reach the message. Nothing named, nothing returned.
 */
function permissionWords(context: Record<string, unknown> | undefined): string | undefined {
  const raw = context?.permissions;
  if (typeof raw !== "object" || raw === null) return undefined;
  const named: string[] = [];
  for (const [name, level] of Object.entries(raw)) {
    if (!/^[a-z][a-z_]{0,39}$/.test(name)) continue;
    if (typeof level !== "string" || !(level in LEVEL_LABELS)) continue;
    const label =
      PERMISSION_LABELS[name] ??
      `${name.charAt(0).toUpperCase()}${name.slice(1).replaceAll("_", " ")}`;
    named.push(`${label} (${LEVEL_LABELS[level]})`);
  }
  if (named.length === 0) return undefined;
  const list =
    named.length === 1
      ? named[0]
      : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
  return `the ${list} ${named.length === 1 ? "permission" : "permissions"}`;
}

/** A Stratum owner as people see it: `@acme`. */
function ownerHandle(namespace: string): string {
  return namespace.startsWith("@") ? namespace : `@${namespace}`;
}

/**
 * The plain refusal for a promotion that a GitHub App setup would fix, or
 * `null` for any other error, which keeps its own message.
 *
 * @param repo - The project's GitHub repository, as its source URL names it
 * @param ownerNamespace - The project's owner (`@acme` or `acme`)
 */
export function githubSetupRefusal(
  error: SetupRefusalSource,
  repo: { owner: string; repo: string },
  ownerNamespace: string,
): SetupRefusal | null {
  if (!SETUP_CODES.has(error.code)) return null;
  const repoName = `${repo.owner}/${repo.repo}`;
  const owner = ownerHandle(ownerNamespace);
  const lead = `Stratum can't open a pull request on ${repoName} yet.`;
  let message: string;
  if (error.code === "GITHUB_APP_PERMISSION_DENIED") {
    // GitHub says only that the token asked for these and at least one was not
    // granted, so name what was asked for rather than calling all of it missing.
    const asked = permissionWords(error.context);
    const gap = asked
      ? `needs ${asked} on that repository, and at least one isn't granted`
      : "is missing a permission it needs on that repository";
    message = `${lead} The Stratum GitHub App ${gap}. Grant it in the App's settings, accept the new permissions on the installation, and check that the installation is linked to ${owner}.`;
  } else {
    message = `${lead} Install the Stratum GitHub App on that repository and link it to ${owner}.`;
  }
  return { error: message, code: error.code, setupUrl: GITHUB_APP_SETUP_PATH };
}
