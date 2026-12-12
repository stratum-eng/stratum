/**
 * Cut a prepared release as a Stratum change (SI-93).
 *
 * The "Protect Main" ruleset requires the `stratum/evaluation` status, which
 * Stratum posts only on a pull request promoted from a Stratum change. A
 * release PR opened straight on GitHub never gets it, so its merge is refused.
 * Release Autopilot therefore hands the files `release:prepare` wrote to this
 * script, which:
 *
 *   1. forks a workspace from the Stratum project;
 *   2. commits the release files to it (patches for edited files, deletions
 *      for folded `changelog.d/` fragments) and checks the commit's tree is
 *      exactly the gated commit plus those files, stopping if the answer
 *      carries no tree to check;
 *   3. opens a change and waits for its gates to accept it;
 *   4. promotes it to a draft pull request, and prints the PR for the
 *      workflow, which marks it ready and merges it once its checks are green.
 *
 * Run with: node --experimental-strip-types scripts/release-stratum.ts
 *
 * Environment:
 *   STRATUM_API_TOKEN   token that may create workspaces, changes and promote
 *                       on the project (required; never printed)
 *   STRATUM_URL         default https://app.usestratum.dev; an override must be
 *                       https with no user name or password in it, and
 *                       redirects are refused, so the token goes nowhere else
 *   STRATUM_PROJECT     default @stratum/stratum
 *   VERSION             the planned version, e.g. 0.8.1 (required)
 *   PLANNED_SHA         the main commit the release was gated on (required)
 *   PR_BODY             pull request body (optional)
 *   GITHUB_OUTPUT       when set, `url`, `number`, `change` and `moved` are
 *                       written there
 *
 * It only reads the working tree and talks to Stratum; it never pushes to git.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** Files a release may touch; anything else stops the cut. */
const RELEASE_PATH =
  /^(CHANGELOG\.md|package\.json|package-lock\.json|src\/version\.ts|changelog\.d\/.*)$/;

export interface CommitPayload {
  files: Record<string, string>;
  patch: Record<string, string>;
  delete: string[];
}

/** One `git diff --name-status` entry. */
export interface StatusEntry {
  status: "A" | "M" | "D";
  path: string;
}

/**
 * Parse `git diff --name-status -z --no-renames`: status, NUL, path, NUL. Only
 * additions, edits and deletions are expected; anything else is refused.
 */
export function parseNameStatus(output: string): StatusEntry[] {
  const fields = output.split("\0").filter((field) => field.length > 0);
  if (fields.length % 2 !== 0) throw new Error("unexpected git diff --name-status output");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const status = fields[i];
    const path = fields[i + 1] as string;
    if (status !== "A" && status !== "M" && status !== "D") {
      throw new Error(`unexpected change '${status}' to ${path}`);
    }
    entries.push({ status, path });
  }
  return entries;
}

/** Paths a release should not have touched. */
export function unexpectedPaths(entries: StatusEntry[]): string[] {
  return entries.filter((entry) => !RELEASE_PATH.test(entry.path)).map((entry) => entry.path);
}

/** A file's section of `git diff`, from its first hunk on (the API needs no headers). */
export function hunksOnly(diff: string): string {
  const start = diff.startsWith("@@") ? 0 : diff.indexOf("\n@@");
  if (start === -1) throw new Error("diff has no hunks");
  return start === 0 ? diff : diff.slice(start + 1);
}

/**
 * The commit request for the working tree's changes against HEAD: new files
 * whole, edited files as patches (the lockfile is large and only its version
 * lines move), deleted files listed.
 */
export function buildCommitPayload(
  entries: StatusEntry[],
  read: { content(path: string): string; diff(path: string): string },
): CommitPayload {
  const payload: CommitPayload = { files: {}, patch: {}, delete: [] };
  for (const entry of entries) {
    if (entry.status === "A") payload.files[entry.path] = read.content(entry.path);
    else if (entry.status === "M") payload.patch[entry.path] = hunksOnly(read.diff(entry.path));
    else payload.delete.push(entry.path);
  }
  return payload;
}

/** What a change's status means for the wait. */
export function changeVerdict(status: string): "wait" | "accepted" | "refused" {
  if (status === "evaluating" || status === "open" || status === "pending") return "wait";
  if (status === "accepted" || status === "approved") return "accepted";
  return "refused";
}

function git(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: env ?? process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function output(values: Record<string, string>): void {
  const file = process.env.GITHUB_OUTPUT;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  if (file) appendFileSync(file, `${lines.join("\n")}\n`);
  for (const line of lines) console.log(line);
}

const DEFAULT_STRATUM_URL = "https://app.usestratum.dev";

/**
 * The Stratum origin the token is sent to. An override must be an https URL
 * with no user name or password, so a misconfigured value cannot send the
 * token in the clear or carry credentials of its own.
 */
export function stratumBase(raw: string | undefined): string {
  const value = raw?.trim() || DEFAULT_STRATUM_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("STRATUM_URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("STRATUM_URL must be an https:// URL");
  if (url.username || url.password)
    throw new Error("STRATUM_URL must not contain a user name or password");
  if (url.search || url.hash) throw new Error("STRATUM_URL must not have a query or fragment");
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

export type StratumApi = <T>(method: string, path: string, body?: unknown) => Promise<T>;

/**
 * Best-effort cleanup when a cut stops before promotion: reject the change it
 * opened (if any), then delete its workspace, so a retried release leaves
 * nothing behind. A failure here is reported, never thrown: the run's own
 * outcome is what matters.
 */
export async function discardRelease(
  api: StratumApi,
  target: { projectId: string; workspace: string; changeId?: string },
): Promise<string[]> {
  const failures: string[] = [];
  if (target.changeId) {
    try {
      await api("POST", `/api/changes/${encodeURIComponent(target.changeId)}/reject`);
    } catch (error) {
      failures.push(
        `could not reject change ${target.changeId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  try {
    await api(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(target.workspace)}?projectId=${encodeURIComponent(target.projectId)}`,
    );
  } catch (error) {
    failures.push(
      `could not delete workspace ${target.workspace}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return failures;
}

function reportCleanup(failures: string[]): void {
  for (const failure of failures) console.log(`::warning::Cleanup: ${failure}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const token = required("STRATUM_API_TOKEN");
  const base = stratumBase(process.env.STRATUM_URL);
  const projectRef = process.env.STRATUM_PROJECT || "@stratum/stratum";
  const version = required("VERSION");
  const plannedSha = required("PLANNED_SHA");
  const [namespace, slug] = projectRef.split("/");
  if (!namespace || !slug)
    throw new Error(`STRATUM_PROJECT must be namespace/slug, not ${projectRef}`);
  const projectPath = `${encodeURIComponent(namespace)}/${encodeURIComponent(slug)}`;

  const api: StratumApi = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    // Redirects are not followed: the token goes to `base` and nowhere else.
    const response = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`${method} ${path} answered with a redirect, which is refused`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };

  // The release files, as git sees them against the gated commit.
  if (git(["rev-parse", "HEAD"]).trim() !== plannedSha) {
    throw new Error("HEAD is not the planned commit; run this from a checkout of it");
  }
  const entries = parseNameStatus(
    git(["diff", "--name-status", "-z", "--no-renames", "HEAD"]) +
      git(["ls-files", "--others", "--exclude-standard", "-z"])
        .split("\0")
        .filter(Boolean)
        .map((path) => `A\0${path}\0`)
        .join(""),
  );
  if (entries.length === 0) throw new Error("release:prepare changed nothing");
  const unexpected = unexpectedPaths(entries);
  if (unexpected.length > 0)
    throw new Error(`the release touched unexpected files: ${unexpected.join(", ")}`);
  const payload = buildCommitPayload(entries, {
    content: (path) => readFileSync(path, "utf8"),
    diff: (path) => git(["diff", "--no-color", "--no-ext-diff", "-U3", "HEAD", "--", path]),
  });

  // The tree the commit must produce: HEAD plus the working tree, built in a
  // throwaway index so the checkout's own index is left alone.
  const indexFile = `${process.env.RUNNER_TEMP || "/tmp"}/release-stratum-index-${process.pid}`;
  const indexEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
  git(["read-tree", "HEAD"], indexEnv);
  git(["add", "-A", "--", "."], indexEnv);
  const expectedTree = git(["write-tree"], indexEnv).trim();

  const project = await api<{ id?: string }>("GET", `/api/projects/${projectPath}`);
  const projectId = project.id;
  if (!projectId) throw new Error("the project answer carried no id");

  const workspaceName = `release-v${version.replace(/[^0-9A-Za-z.-]/g, "-")}-${Date.now().toString(36)}`;
  const workspace = await api<{ workspace: string }>(
    "POST",
    `/api/workspaces/${projectPath}/workspaces`,
    { name: workspaceName },
  );

  const commit = await api<{ commit: string; landed?: { tree: string } }>(
    "POST",
    `/api/workspaces/${encodeURIComponent(workspace.workspace)}/commit`,
    {
      projectId,
      message: `chore(release): v${version}`,
      files: payload.files,
      ...(Object.keys(payload.patch).length > 0 ? { patch: payload.patch } : {}),
      ...(payload.delete.length > 0 ? { delete: payload.delete } : {}),
    },
  );
  // The workspace forks from Stratum's copy of main. If that copy is not the
  // gated commit, the tree differs and the release would ship something
  // nothing gated, so it stops here and the next run starts again. Without
  // the read-back there is no proof of the tree, so it stops then too.
  if (!commit.landed) {
    throw new Error(
      "the commit answer had no landed tree, so the release tree cannot be checked; nothing was opened",
    );
  }
  if (commit.landed.tree !== expectedTree) {
    reportCleanup(await discardRelease(api, { projectId, workspace: workspace.workspace }));
    output({ moved: "true" });
    console.log(
      `::notice::The workspace's tree (${commit.landed.tree}) is not the gated release tree (${expectedTree}); Stratum's main may not be at ${plannedSha} yet. Nothing was opened.`,
    );
    return;
  }

  const created = await api<{ change: { id: string; forkPointSha?: string; status: string } }>(
    "POST",
    `/api/projects/${projectPath}/changes`,
    {
      workspace: workspace.workspace,
      title: `chore(release): v${version}`,
      description: process.env.PR_BODY || `Release v${version}, cut by Release Autopilot.`,
    },
  );
  const changeId = created.change.id;
  // The tree check above already proved the content; the fork point, where
  // reported, must agree too. (`baseSha` is the project's main now, which can
  // have moved on, so it is not the thing to compare.)
  if (created.change.forkPointSha && created.change.forkPointSha !== plannedSha) {
    reportCleanup(
      await discardRelease(api, { projectId, workspace: workspace.workspace, changeId }),
    );
    output({ moved: "true", change: changeId });
    console.log(
      `::notice::Change ${changeId} forked from ${created.change.forkPointSha}, not ${plannedSha}. Nothing was opened.`,
    );
    return;
  }

  // Gates: evaluations take minutes, and a stuck one should fail the run,
  // which opens the "Releases are blocked" issue.
  let status = created.change.status;
  const deadline = Date.now() + 30 * 60 * 1000;
  while (changeVerdict(status) === "wait") {
    if (Date.now() > deadline)
      throw new Error(`change ${changeId} was still ${status} after 30 minutes`);
    await sleep(15_000);
    const current = await api<{ change: { status: string } }>(
      "GET",
      `/api/changes/${encodeURIComponent(changeId)}`,
    );
    status = current.change.status;
  }
  if (changeVerdict(status) !== "accepted") {
    throw new Error(
      `change ${changeId} was not accepted (status ${status}); see ${base}/changes/${changeId}`,
    );
  }

  const promoted = await api<{ github?: { pullRequestUrl?: string; pullRequestNumber?: number } }>(
    "POST",
    `/api/changes/${encodeURIComponent(changeId)}/github-pr`,
    {
      title: `chore(release): v${version}`,
      ...(process.env.PR_BODY ? { body: process.env.PR_BODY } : {}),
      draft: true,
    },
  );
  const url = promoted.github?.pullRequestUrl;
  const number = promoted.github?.pullRequestNumber;
  if (!url || number === undefined) {
    throw new Error(
      `promotion answered without a pull request: ${JSON.stringify(promoted).slice(0, 300)}`,
    );
  }
  output({ moved: "false", change: changeId, url, number: String(number) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
