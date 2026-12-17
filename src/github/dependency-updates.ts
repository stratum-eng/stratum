/**
 * Which pull requests on the mirror are dependency updates that Stratum may
 * import without a maintainer (SI-120).
 *
 * Dependabot and Renovate open many small pull requests, and each one would
 * otherwise wait for a person to choose **Import pull request**. A project can
 * opt in to having Stratum do that one step for them. Only the import is
 * automated: the change is then evaluated, checked, reviewed and merged under
 * the same rules as every other change.
 *
 * Everything here is fixed in code. A setting a project admin could widen is a
 * setting a compromised project admin could widen. A pull request qualifies
 * only when every one of these holds:
 *
 * 1. Its author is exactly `dependabot[bot]` or `renovate[bot]`, and GitHub
 *    says the author's type is `Bot`. GitHub reserves logins ending in `[bot]`
 *    for GitHub Apps; a person cannot register one.
 * 2. Its head branch is on the mirror repository itself, never a fork, and is
 *    named the way that bot names its branches (`dependabot/…`, `renovate/…`).
 *    Only a writer of the mirror can push such a branch.
 * 3. Read from GitHub's API when the import is decided, not from the webhook:
 *    it is open against the default branch at the head that was checked, and
 *    every commit in it was authored by that bot, committed by that bot or by
 *    GitHub itself, and carries a signature GitHub verified. A commit a person
 *    pushed onto the bot's branch therefore disqualifies it.
 * 4. Every file it changes is a dependency manifest or lockfile, by its exact
 *    name, outside `.github/` and `.stratum/`, and none is renamed. A GitHub
 *    Actions update, which edits `.github/workflows/`, stays manual.
 *
 * Anything GitHub does not answer, or answers in a shape this code does not
 * expect, disqualifies the pull request: it stays `external` for a person.
 */

import type { GitHubClient } from "./client";

/** The bots whose pull requests may be imported, and the prefix of their branches. */
export const DEPENDENCY_BOTS = {
  "dependabot[bot]": "dependabot/",
  "renovate[bot]": "renovate/",
} as const;

export type DependencyBot = keyof typeof DEPENDENCY_BOTS;

/**
 * The committer GitHub records on a commit it created and signed for an App
 * through its API. A bot's commit is committed either by the bot itself or by
 * this account.
 */
const GITHUB_WEB_COMMITTER = "web-flow";

/**
 * Dependency manifests and lockfiles, by exact file name. Kept short and exact
 * on purpose: a name that is not here is a file a person must look at.
 */
export const DEPENDENCY_FILE_NAMES: ReadonlySet<string> = new Set([
  // npm, Yarn, pnpm, Bun
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  // Rust
  "Cargo.toml",
  "Cargo.lock",
  // Go
  "go.mod",
  "go.sum",
  // Python
  "requirements.txt",
  "Pipfile",
  "Pipfile.lock",
  "poetry.lock",
  "pyproject.toml",
  "uv.lock",
  // Ruby
  "Gemfile",
  "Gemfile.lock",
  // PHP
  "composer.json",
  "composer.lock",
]);

/** Directories whose files are never imported automatically, whatever their name. */
const PROTECTED_DIRECTORIES = [".github/", ".stratum/"];

/**
 * GitHub's list endpoints return at most this many items a page. A page this
 * full may have another after it, and reading on is refused rather than done:
 * a dependency update that large is one for a person.
 */
export const DEPENDENCY_UPDATE_PAGE_SIZE = 100;

/** Whether a pull request qualifies, and if not, a short reason that names no PR text. */
export type DependencyUpdateCheck =
  | { qualifies: true; bot: DependencyBot }
  | { qualifies: false; reason: string };

const no = (reason: string): DependencyUpdateCheck => ({ qualifies: false, reason });

/** Whether `login` is one of the bots, exactly (case matters: GitHub's logins are stored as written). */
export function isDependencyBot(login: unknown): login is DependencyBot {
  return typeof login === "string" && Object.hasOwn(DEPENDENCY_BOTS, login);
}

interface PullRequestShape {
  user?: { login?: unknown; type?: unknown } | null;
  head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null } | null;
  base?: { ref?: unknown; repo?: { full_name?: unknown } | null } | null;
  state?: unknown;
  commits?: unknown;
  changed_files?: unknown;
}

/**
 * Checks 1 and 2 on a pull request object: who opened it and where its branch
 * lives. Used on the webhook's payload, to decide whether to look further,
 * and again on GitHub's own answer, which is what the import relies on.
 */
export function checkAuthorAndBranch(
  pr: unknown,
  mirror: { owner: string; repo: string },
): DependencyUpdateCheck {
  const pull = pr as PullRequestShape | null;
  if (pull === null || typeof pull !== "object") return no("not a pull request");
  const login = pull.user?.login;
  if (!isDependencyBot(login)) return no("not opened by a dependency bot");
  if (pull.user?.type !== "Bot") return no("author is not a bot account");
  const headRepo = pull.head?.repo?.full_name;
  if (
    typeof headRepo !== "string" ||
    headRepo.toLowerCase() !== `${mirror.owner}/${mirror.repo}`.toLowerCase()
  ) {
    return no("head branch is not on the mirror repository");
  }
  const ref = pull.head?.ref;
  if (typeof ref !== "string" || ref.length > 255 || !ref.startsWith(DEPENDENCY_BOTS[login])) {
    return no("head branch is not named like the bot's branches");
  }
  return { qualifies: true, bot: login };
}

/** The last path segment. */
function basename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/**
 * Whether one entry of GitHub's changed-files list is a file this feature may
 * import: a manifest or lockfile by exact name, outside the protected
 * directories, not renamed, with a path that cannot escape the tree.
 */
export function isDependencyFile(entry: unknown): boolean {
  const file = entry as {
    filename?: unknown;
    status?: unknown;
    previous_filename?: unknown;
  } | null;
  if (file === null || typeof file !== "object") return false;
  const path = file.filename;
  if (typeof path !== "string" || path === "" || path.length > 4096) return false;
  if (path.startsWith("/") || path.includes("..") || path.includes("\\")) return false;
  const lower = path.toLowerCase();
  if (PROTECTED_DIRECTORIES.some((dir) => lower.startsWith(dir))) return false;
  if (file.status === "renamed") return false;
  if (file.previous_filename !== undefined && file.previous_filename !== path) return false;
  return DEPENDENCY_FILE_NAMES.has(basename(path));
}

/** A count from GitHub, if it is a usable one. */
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Checks 1 to 4 against GitHub's API: the pull request itself, every commit in
 * it and every file it changes. Three reads, each with the token the import
 * itself uses.
 *
 * @param expected.headSha - The head the webhook recorded. GitHub must report
 *   the same one: anything newer is checked when its own event arrives.
 * @param expected.baseRef - The project's default branch.
 */
export async function verifyDependencyUpdate(
  client: GitHubClient,
  mirror: { owner: string; repo: string },
  prNumber: number,
  expected: { headSha: string; baseRef: string },
): Promise<DependencyUpdateCheck> {
  const fetched = await client.getPullRequest(mirror.owner, mirror.repo, prNumber);
  if (!fetched.success)
    return no(`GitHub could not be asked about the pull request (${fetched.status})`);
  const pull = fetched.data as PullRequestShape | null;
  const identity = checkAuthorAndBranch(pull, mirror);
  if (!identity.qualifies) return identity;
  const { bot } = identity;
  if (pull?.state !== "open") return no("pull request is not open");
  const baseRepo = pull.base?.repo?.full_name;
  if (
    pull.base?.ref !== expected.baseRef ||
    typeof baseRepo !== "string" ||
    baseRepo.toLowerCase() !== `${mirror.owner}/${mirror.repo}`.toLowerCase()
  ) {
    return no("pull request does not target the default branch");
  }
  if (pull.head?.sha !== expected.headSha) return no("head moved since the event");
  const reportedCommits = count(pull.commits);
  const reportedFiles = count(pull.changed_files);
  if (reportedCommits !== undefined && reportedCommits >= DEPENDENCY_UPDATE_PAGE_SIZE) {
    return no("too many commits to check");
  }
  if (reportedFiles !== undefined && reportedFiles >= DEPENDENCY_UPDATE_PAGE_SIZE) {
    return no("too many files to check");
  }

  const commits = await client.listPullRequestCommitsPage(
    mirror.owner,
    mirror.repo,
    prNumber,
    1,
    DEPENDENCY_UPDATE_PAGE_SIZE,
  );
  if (!commits.success) return no(`GitHub could not list the commits (${commits.status})`);
  if (commits.items.length === 0) return no("no commits listed");
  if (commits.items.length >= DEPENDENCY_UPDATE_PAGE_SIZE) return no("too many commits to check");
  if (reportedCommits !== undefined && commits.items.length !== reportedCommits) {
    return no("commit list does not match the pull request");
  }
  let sawHead = false;
  for (const item of commits.items) {
    const commit = item as {
      sha?: unknown;
      author?: { login?: unknown } | null;
      committer?: { login?: unknown } | null;
      commit?: { verification?: { verified?: unknown } | null } | null;
    } | null;
    if (commit === null || typeof commit !== "object") return no("unreadable commit");
    if (commit.author?.login !== bot) return no("a commit was not authored by the bot");
    const committer = commit.committer?.login;
    if (committer !== bot && committer !== GITHUB_WEB_COMMITTER) {
      return no("a commit was not committed by the bot or GitHub");
    }
    if (commit.commit?.verification?.verified !== true) return no("a commit is not verified");
    if (commit.sha === expected.headSha) sawHead = true;
  }
  if (!sawHead) return no("commit list does not include the head");

  const files = await client.listPullRequestFilesPage(
    mirror.owner,
    mirror.repo,
    prNumber,
    1,
    DEPENDENCY_UPDATE_PAGE_SIZE,
  );
  if (!files.success) return no(`GitHub could not list the files (${files.status})`);
  if (files.items.length === 0) return no("no files listed");
  if (files.items.length >= DEPENDENCY_UPDATE_PAGE_SIZE) return no("too many files to check");
  if (reportedFiles !== undefined && files.items.length !== reportedFiles) {
    return no("file list does not match the pull request");
  }
  if (!files.items.every(isDependencyFile)) {
    return no("a changed file is not a dependency manifest or lockfile");
  }
  return { qualifies: true, bot };
}
