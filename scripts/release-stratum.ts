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
 *   4. lands it, which depends on where the project merges:
 *      - layer mode (GitHub is the source of truth): promotes it to a draft
 *        pull request and prints the PR for the workflow, which marks it ready
 *        and merges it once its checks are green;
 *      - forge mode (a push mirror is on, SI-316): Stratum refuses every
 *        promotion, so it waits for the change's required checks and merges it
 *        in Stratum. The mirror's push of that merge to GitHub `main` changes
 *        `package.json`, which starts release.yml. A held release is left for a
 *        person to approve and merge.
 *
 * Run with: node --experimental-strip-types scripts/release-stratum.ts
 *
 * Environment:
 *   STRATUM_API_TOKEN   token that may create workspaces, changes and promote
 *                       on the project, and in forge mode merge there, which
 *                       takes a person's token, not an agent's (required;
 *                       never printed)
 *   STRATUM_URL         default https://app.usestratum.dev; an override must be
 *                       https with no user name or password in it, and
 *                       redirects are refused, so the token goes nowhere else
 *   STRATUM_PROJECT     default @stratum/stratum
 *   VERSION             the planned version, e.g. 0.8.1 (required)
 *   PLANNED_SHA         the main commit the release was gated on (required)
 *   PR_BODY             pull request body (optional)
 *   HOLD                why the release waits for a person (optional); in forge
 *                       mode a held release is not merged
 *   GITHUB_OUTPUT       when set, `url`, `number`, `change`, `moved` and, in
 *                       forge mode, `merged` are written there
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

/**
 * A Stratum API answer that was not a success. The message is the same one the
 * script has always printed; `status` and `code` let a caller tell one
 * refusal from another without parsing it.
 */
export class StratumApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: unknown;

  constructor(method: string, path: string, status: number, text: string) {
    super(`${method} ${path} answered ${status}: ${text.slice(0, 500)}`);
    this.name = "StratumApiError";
    this.status = status;
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    this.body = body;
    const code = (body as { code?: unknown } | undefined)?.code;
    this.code = typeof code === "string" ? code : undefined;
  }

  /** The answer's `reasons`, for a merge blocked by branch protection. */
  get reasons(): string[] {
    const reasons = (this.body as { reasons?: unknown } | undefined)?.reasons;
    return Array.isArray(reasons) ? reasons.filter((r): r is string => typeof r === "string") : [];
  }
}

/**
 * Whether the project merges in Stratum (forge mode: its push mirror is on) or
 * on GitHub (layer mode). Reading the mirror takes a project admin, which the
 * release token need not be, so any refusal or failure answers "unknown" and
 * the caller asks the promotion instead, which refuses a forge-mode project
 * with `409 PUSH_MIRROR_ENABLED` before it does anything.
 */
export async function projectMergeMode(
  api: StratumApi,
  projectPath: string,
): Promise<"forge" | "layer" | "unknown"> {
  try {
    const answer = await api<{ mirror?: { enabled?: unknown } | null }>(
      "GET",
      `/api/projects/${projectPath}/mirror`,
    );
    if (answer.mirror === null) return "layer";
    if (answer.mirror === undefined || typeof answer.mirror.enabled !== "boolean") return "unknown";
    return answer.mirror.enabled ? "forge" : "layer";
  } catch {
    return "unknown";
  }
}

/**
 * What a merge's branch-protection reasons mean for the wait (SI-316). The
 * reasons are the server's own words from `src/merge/protection.ts`, which
 * knows which checks the policy requires; the script does not repeat that
 * list. Anything not known to be pending or an approval counts as a failed
 * gate, so an unfamiliar reason stops the release instead of waiting on it.
 */
export function mergeBlock(reasons: string[]): {
  pending: string[];
  approvals: string[];
  failed: string[];
} {
  const pending: string[] = [];
  const approvals: string[] = [];
  const failed: string[] = [];
  for (const reason of reasons) {
    if (
      reason === "Evaluation is still pending" ||
      /^Required check '.+' is (queued|still running)$/.test(reason) ||
      /^Required check '.+' has not been reported for the evaluated revision/.test(reason)
    ) {
      pending.push(reason);
    } else if (/^Requires \d+ approvals?, has \d+$/.test(reason)) {
      approvals.push(reason);
    } else {
      failed.push(reason);
    }
  }
  return { pending, approvals, failed };
}

export interface LandOptions {
  /** The project as `namespace/slug`, URL-encoded, and as written by people. */
  projectPath: string;
  projectRef: string;
  changeId: string;
  version: string;
  /** Stratum's origin, for links to the change page. */
  base: string;
  /** Why the release waits for a person, if it does. */
  hold?: string;
  prBody?: string;
  /** How long to wait for the required checks in forge mode. */
  checksTimeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export type LandResult =
  | { kind: "promoted"; url: string; number: number }
  | { kind: "merged"; commit?: string }
  | { kind: "held" }
  | { kind: "moved"; reason: string };

/**
 * Land an accepted release change: promote it in layer mode, merge it in
 * Stratum in forge mode. Throws, with a message that says what a person
 * should do, whenever it stops without landing it and the change was not
 * simply overtaken by `main`.
 */
export async function landRelease(api: StratumApi, options: LandOptions): Promise<LandResult> {
  const mode = await projectMergeMode(api, options.projectPath);
  if (mode === "forge") return mergeInStratum(api, options);
  let promoted: { github?: { pullRequestUrl?: string; pullRequestNumber?: number } };
  try {
    promoted = await api("POST", `/api/changes/${encodeURIComponent(options.changeId)}/github-pr`, {
      title: `chore(release): v${options.version}`,
      ...(options.prBody ? { body: options.prBody } : {}),
      draft: true,
    });
  } catch (error) {
    if (
      error instanceof StratumApiError &&
      error.status === 409 &&
      error.code === "PUSH_MIRROR_ENABLED"
    ) {
      return mergeInStratum(api, options);
    }
    throw error;
  }
  const url = promoted.github?.pullRequestUrl;
  const number = promoted.github?.pullRequestNumber;
  if (!url || number === undefined) {
    throw new Error(
      `promotion answered without a pull request: ${JSON.stringify(promoted).slice(0, 300)}`,
    );
  }
  return { kind: "promoted", url, number };
}

/**
 * Forge mode: merge the accepted change in Stratum once its required checks
 * pass. The merge route is asked, not a copy of the policy: it answers 403
 * `PROTECTION_BLOCKED` with the reasons while checks are queued or running,
 * which is the wait, and merges as soon as nothing blocks. Checks read back
 * from GitHub Actions can take minutes after the change is accepted.
 */
async function mergeInStratum(api: StratumApi, options: LandOptions): Promise<LandResult> {
  const { changeId, version } = options;
  const page = `${options.base}/changes/${changeId}`;
  const log = options.log ?? ((line: string) => console.log(line));
  if (options.hold) {
    log(
      `::notice::v${version} is held for a person: ${options.hold}. Change ${changeId} is accepted and was not merged: a maintainer reads its CHANGELOG.md section, approves it and merges it at ${page}. The push mirror's push to main then publishes the release.`,
    );
    return { kind: "held" };
  }
  const sleepFor = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const timeoutMs = options.checksTimeoutMs ?? 70 * 60 * 1000;
  const pollMs = options.pollMs ?? 30_000;
  const deadline = now() + timeoutMs;
  const path = `/api/changes/${encodeURIComponent(changeId)}/merge`;
  let waitingOn: string[] = [];
  for (;;) {
    try {
      const merged = await api<{
        merged?: boolean;
        commit?: string;
        postMerge?: { status?: string };
      }>("POST", path);
      if (merged.merged !== true) {
        throw new Error(
          `the merge of change ${changeId} answered without merging: ${JSON.stringify(merged).slice(0, 300)}`,
        );
      }
      if (merged.postMerge?.status === "reverted") {
        throw new Error(
          `change ${changeId} merged${merged.commit ? ` as ${merged.commit}` : ""}, then Stratum's post-merge check reverted it, so v${version} does not ship. See ${page}`,
        );
      }
      return merged.commit ? { kind: "merged", commit: merged.commit } : { kind: "merged" };
    } catch (error) {
      if (!(error instanceof StratumApiError)) throw error;
      const outcome = mergeRefusal(error, options, page);
      if (outcome.kind === "moved") return outcome;
      waitingOn = outcome.waitingOn;
    }
    if (now() >= deadline) {
      throw new Error(
        `change ${changeId} could not merge within ${Math.round(timeoutMs / 60_000)} minutes; still waiting on: ${waitingOn.join("; ")}. Nothing was merged. See ${page}`,
      );
    }
    log(`Waiting to merge change ${changeId}: ${waitingOn.join("; ")}`);
    await sleepFor(pollMs);
  }
}

/**
 * What one refused merge means: wait and ask again, the release was
 * overtaken, or (thrown) a stop that needs a person.
 */
function mergeRefusal(
  error: StratumApiError,
  options: LandOptions,
  page: string,
): { kind: "wait"; waitingOn: string[] } | { kind: "moved"; reason: string } {
  const { changeId, version, projectRef } = options;
  // An agent credential is refused outright (401), and a token without write
  // access gets 403 or 404. The merge rights are not widened for the release:
  // the secret has to be a token that may merge.
  if (
    error.status === 401 ||
    error.status === 404 ||
    (error.status === 403 && error.code !== "PROTECTION_BLOCKED")
  ) {
    throw new Error(
      `STRATUM_API_TOKEN may not merge change ${changeId} (${error.status}${error.code ? ` ${error.code}` : ""}). In forge mode the release merges in Stratum, which takes a person's API token with write access to ${projectRef}; agent credentials cannot merge. Set the secret to such a token, or have a maintainer merge the change at ${page}. Nothing was merged.`,
    );
  }
  if (error.status === 409 && error.code === "MERGE_FROZEN") {
    throw new Error(
      `merges are frozen on ${projectRef}, so change ${changeId} was not merged. Run Release Autopilot again once the freeze is lifted, or merge the change at ${page} then.`,
    );
  }
  // `main` advanced after the change was evaluated: like `moved` before the
  // change opened, the next run cuts the release again from the new main.
  if (error.status === 409 && error.code === "STALE_BASE") {
    return {
      kind: "moved",
      reason: `main advanced after change ${changeId} was evaluated, so it was not merged.`,
    };
  }
  if (error.status === 409 && error.code === "EVALUATION_PENDING") {
    return { kind: "wait", waitingOn: ["evaluation is still pending"] };
  }
  // Could not read a freeze, the base or the workspace just now: ask again.
  if (
    error.status >= 500 ||
    (error.status === 409 && error.code === "WORKSPACE_UNVERIFIABLE") ||
    error.code === "BASE_UNVERIFIABLE" ||
    error.code === "MERGE_FREEZE_UNVERIFIABLE"
  ) {
    return { kind: "wait", waitingOn: [`Stratum answered ${error.status}; trying again`] };
  }
  if (error.status === 403 && error.code === "PROTECTION_BLOCKED") {
    const block = mergeBlock(error.reasons);
    if (block.failed.length > 0) {
      throw new Error(
        `change ${changeId} cannot merge: ${block.failed.join("; ")}. v${version} was not released. See ${page}`,
      );
    }
    if (block.pending.length > 0) return { kind: "wait", waitingOn: block.pending };
    if (block.approvals.length > 0) {
      throw new Error(
        `v${version}'s change ${changeId} passed its gates and required checks, but it needs an approval to merge (${block.approvals.join("; ")}), and the release token's own approval does not count. A maintainer approves it and merges it at ${page}; the push mirror's push to main then publishes the release. Nothing was merged.`,
      );
    }
    throw new Error(
      `change ${changeId} was refused by branch protection with no reason given. See ${page}`,
    );
  }
  throw error;
}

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
    if (!response.ok) throw new StratumApiError(method, path, response.status, text);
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

  const landed = await landRelease(api, {
    projectPath,
    projectRef,
    changeId,
    version,
    base,
    ...(process.env.HOLD ? { hold: process.env.HOLD } : {}),
    ...(process.env.PR_BODY ? { prBody: process.env.PR_BODY } : {}),
  });
  switch (landed.kind) {
    case "promoted":
      output({
        moved: "false",
        change: changeId,
        url: landed.url,
        number: String(landed.number),
      });
      return;
    case "merged":
      output({ moved: "false", change: changeId, merged: "true" });
      console.log(
        `::notice::v${version} merged in Stratum${landed.commit ? ` as ${landed.commit}` : ""}; the push mirror's push to main starts Release and CI.`,
      );
      return;
    case "held":
      output({ moved: "false", change: changeId, merged: "false" });
      return;
    case "moved":
      reportCleanup(
        await discardRelease(api, { projectId, workspace: workspace.workspace, changeId }),
      );
      output({ moved: "true", change: changeId, merged: "false" });
      console.log(`::notice::${landed.reason} The next run starts again.`);
      return;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
