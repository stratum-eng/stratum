import { createPatch } from "diff";
import git, { Errors as GitErrors } from "isomorphic-git";
import { quoteDiffName } from "../evaluation/diff-lines";
import type { ArtifactsCreateResult, ArtifactsNamespace, Author, CommitLogEntry } from "../types";
import { isGitDirPath } from "../utils/commit-paths";
import { AppError, ExternalServiceError } from "../utils/errors";
import { encodePktLine, FLUSH_PKT, parseReportStatus, ZERO_OID } from "../utils/git-protocol";
import type { Logger } from "../utils/logger";
import type { PhaseTimer } from "../utils/phase-timer";
import { err, fromPromise, ok, type Result } from "../utils/result";
import { isTraversalPath, isValidRefName } from "../utils/validation";
import { fetchArtifactsGit } from "./artifacts-op-meter";
import { artifactsRepoNameFromRemote } from "./artifacts-remote";
import { type CommitLanded, commitLanded } from "./commit-landed";
import {
  DIFF_MAX_HISTORY_DEPTH,
  DIFF_START_DEPTH,
  type KnownHistory,
  searchForkPoint,
  summarizeFork,
} from "./fork-search";
import { commitObject } from "./git-objects";
import { MemoryFS, MODE_SYMLINK } from "./memory-fs";
import { type RepoToken, readRefsPreferNative, repoTokenValue } from "./native-reads";
import { packObjects, placeLooseObject, unpackObjects } from "./object-loader";
import { disposeRpc } from "./rpc-dispose";

// Custom HTTP client for Cloudflare Workers
// isomorphic-git/http/web expects browser APIs that don't exist in Workers.
// Built via a factory so an instrumented variant can isolate the true network
// leg (the single `await fetch`) from body-buffering and pack processing.
export function createHttpClient(opts: { onNetworkMs?: (ms: number) => void } = {}) {
  return {
    async request({
      url,
      method = "GET",
      headers = {},
      body: requestBody,
      signal,
    }: {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: AsyncIterableIterator<Uint8Array>;
      /** Stops the request and its response body. isomorphic-git never passes
       * one; {@link withRequestSignal} adds it (SI-32). */
      signal?: AbortSignal;
    }) {
      signal?.throwIfAborted();
      // Buffer the full body before sending — Cloudflare Workers doesn't support
      // half-duplex streaming on outbound fetch(), so a ReadableStream body may be
      // silently dropped, causing the git server to return an empty response.
      let body: Uint8Array | undefined;
      if (requestBody) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of requestBody) {
          signal?.throwIfAborted();
          chunks.push(chunk);
        }
        const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        body = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }

      signal?.throwIfAborted();
      const fetchStart = Date.now();
      // Counted when it is a clone, fetch or push to an Artifacts remote (SI-357).
      const response = await fetchArtifactsGit(url, {
        method,
        headers,
        body,
        ...(signal ? { signal } : {}),
      });
      opts.onNetworkMs?.(Date.now() - fetchStart);

      const resHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        resHeaders[key] = value;
      });

      // Stream response body instead of materializing to avoid high memory usage
      async function* bodyGenerator(): AsyncIterableIterator<Uint8Array> {
        if (!response.body) return;
        const reader = response.body.getReader();
        try {
          while (true) {
            signal?.throwIfAborted();
            const { value, done } = await reader.read();
            if (done) break;
            yield value;
          }
        } finally {
          reader.releaseLock();
        }
      }

      return {
        url: response.url,
        method,
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: resHeaders,
        body: bodyGenerator(),
      };
    },
  };
}

export type HttpClient = ReturnType<typeof createHttpClient>;

/**
 * `client`, with `signal` on every request it makes. isomorphic-git has no way
 * to cancel an operation, but its requests all go through the client, so
 * aborting `signal` stops the fetch and the response body under it, and the
 * operation fails soon after (SI-32).
 */
export function withRequestSignal(client: HttpClient, signal: AbortSignal): HttpClient {
  return { request: (request) => client.request({ ...request, signal }) };
}

// Default (uninstrumented) client used by every non-benchmarked path.
const http = createHttpClient();

const DIR = "/";

/**
 * Races `promise` against a timer, rejecting with an error naming `what` and
 * `timeoutMs` if the timer wins (#332). isomorphic-git's clone/fetch calls
 * have no cancellation support of their own — the `signal` option in its
 * types is documented as "reserved for future use" as of the pinned 1.37.x —
 * so this is the only bound available on a stalling remote. It stops this
 * file WAITING on the call, not the call itself: the underlying request keeps
 * running in the background until it settles or the Worker's execution ends,
 * since there is no way to actually abort it. Still worth doing — without
 * this, a stalling remote holds the calling request open indefinitely, with
 * no bound at all.
 *
 * Always clears its timer, so a `promise` that settles well within `timeoutMs`
 * never leaks a pending `setTimeout` past the call.
 */
/**
 * Thrown by {@link withTimeout} when its timer wins the race. Distinguishable
 * via `instanceof` from the underlying operation's own failures, because the
 * two mean different things: `withTimeout` never actually cancels the
 * underlying call (see its own doc comment), so a `TimeoutError` means "we
 * gave up waiting — the real operation may still be running and could still
 * land," not "this definitely did not happen." That distinction matters to
 * any caller that would otherwise take a destructive action on the strength
 * of a failure (e.g. backup restore's rollback — see `pushMain`/`pushTags`).
 */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new TimeoutError(`${what} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * How long {@link withAbortableTimeout} waits, after aborting a timed-out
 * step, for that step to stop. A git step whose requests were aborted fails
 * within moments; one still unpacking what it already downloaded runs to the
 * end of that, which this allows for.
 */
export const ABORT_SETTLE_MS = 5_000;

/**
 * {@link withTimeout} for a step that can be told to stop. `run` gets a signal
 * to pass on (for git, through {@link withRequestSignal}). When time runs out
 * the signal is aborted, and the `TimeoutError` is thrown only once the step
 * has settled or {@link ABORT_SETTLE_MS} has passed. So a caller that frees a
 * resource after a timeout, like the diff-build slot, doesn't free it while
 * the step it timed out is still downloading into memory (SI-32).
 */
export async function withAbortableTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  what: string,
  settleMs: number = ABORT_SETTLE_MS,
): Promise<T> {
  const controller = new AbortController();
  const step = run(controller.signal);
  try {
    return await withTimeout(step, timeoutMs, what);
  } catch (error) {
    if (error instanceof TimeoutError) {
      controller.abort(error);
      const settled = step.then(
        () => undefined,
        () => undefined,
      );
      await withTimeout(settled, settleMs, `${what}: stopping`).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Default budget for {@link cloneRepo}'s own `git.clone` call. Sized for the
 * common case — a synchronous request path (browse, diff, merge, sandbox
 * eval) waiting on a shallow clone of a Stratum-native or GitHub remote — not
 * for `fullHistory: true` callers on a large repo, which should pass a larger
 * explicit `timeoutMs` (see the backup caller in `src/backup/repo-snapshot.ts`).
 */
const CLONE_TIMEOUT_MS = 30_000;

/** Default budget for one tag's fetch, and for the `git.getRemoteInfo` call
 * that enumerates tag names before it, inside {@link cloneRepo}'s
 * `includeTags` loop — used whenever the caller didn't pass `opts.timeoutMs`
 * (which governs the main clone AND every network call in this loop — see
 * its doc comment). Smaller than {@link CLONE_TIMEOUT_MS} deliberately: a
 * stalling remote fails the FIRST such call and aborts the whole clone, so
 * the realistic worst case is one timeout, not one per tag (up to
 * {@link MAX_TAGS}). */
const TAG_FETCH_TIMEOUT_MS = 15_000;

/** Budget for a workspace fetch or push inside the merge request path
 * (`mergeWorkspaceIntoProject`, `fastForwardMerge`, `batchMergeWorkspaces`,
 * `mergeStagedCommits`, `batchMergeStagedTrees`, `squashMerge`,
 * `revertToCommit`) — synchronous and user-facing, so kept tight. */
const MERGE_FETCH_TIMEOUT_MS = 30_000;

/** Budget for one deepening round in {@link readRepoFiles}'s pinned-commit
 * read (#246). Small deliberately: each round fetches a bounded increment
 * against the remote just cloned from moments earlier, and up to 4 rounds
 * can run in a single synchronous evaluation request (see
 * `PINNED_COMMIT_MAX_FETCH_DEPTH`'s own latency accounting). */
const DEEPEN_FETCH_TIMEOUT_MS = 15_000;

/** Budget for each of {@link syncFromGitHub}'s three fetches (the initial
 * source fetch and its two deepening callbacks). Larger than the
 * request-path budgets above: sync runs as a background/scheduled job, where
 * added latency is cheap — the same tradeoff `SYNC_MAX_FETCH_DEPTH`'s own
 * rationale already makes for that function. */
const SYNC_FETCH_TIMEOUT_MS = 60_000;

/** Budget for a `git.push` call on a synchronous, user-facing request path
 * OUTSIDE the merge family (`pushBranchToRemote` — GitHub PR promotion,
 * `initAndPush`, `commitAndPush`) — the merge/squash-merge/revert push sites
 * use the separate-but-equal {@link MERGE_FETCH_TIMEOUT_MS} instead, kept
 * distinct so each family can be retuned independently even though both
 * start at the same 30s value (#332's push/getRemoteInfo follow-up, caught
 * by review after the initial clone/fetch pass). */
const PUSH_TIMEOUT_MS = 30_000;

/** Budget for a `git.push` call inside {@link pushMain}/{@link pushTags} —
 * used exclusively by backup restore (`src/backup/repo-restore.ts`), an
 * infrequent, admin/cron-triggered operation, so kept generous like backup's
 * own 300s clone override rather than the request-path default. */
const RESTORE_TIMEOUT_MS = 300_000;

// Node.js-compatible FS interface (returned by MemoryFS.toNodeFS())
export interface NodeFS {
  promises: {
    readFile(path: string, options?: { encoding?: string }): Promise<string | Uint8Array>;
    writeFile(path: string, data: string | Uint8Array, options?: { mode?: number }): Promise<void>;
    unlink(path: string): Promise<void>;
    readdir(path: string): Promise<string[]>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    rmdir(path: string): Promise<void>;
    stat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
    lstat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
    readlink(path: string): Promise<string>;
    symlink(target: string, path: string): Promise<void>;
  };
}

const SYSTEM_AUTHOR: Author = { name: "Stratum", email: "system@usestratum.dev" };

export type MergeStrategy = "merge" | "squash";

export interface MergeWorkspaceOptions {
  author?: Author;
  strategy?: MergeStrategy;
  /** Optional Phase 0 instrumentation; populates per-phase spans when present. */
  timer?: PhaseTimer;
  /** SEC-2: if set, the fetched workspace tip must equal this (the sha that was
   * evaluated). Aborts the merge with STALE_WORKSPACE otherwise, closing the
   * window between the route's pre-merge check and this fetch. Defense-in-depth
   * alongside `workspaceSha`. */
  expectedWorkspaceSha?: string;
  /**
   * The exact workspace commit to merge (the sha the change was evaluated
   * against, #115). When set, the merge uses this commit instead of the
   * workspace's live `main` tip — closing the TOCTOU where a re-push between
   * evaluation and merge would otherwise land unevaluated content. Omit to merge
   * the live tip (legacy behavior). The sha must be reachable in the fetched
   * workspace history, else the merge fails closed.
   */
  workspaceSha?: string;
  /**
   * Default branch of the project repo AND its workspace fork (Artifacts forks
   * copy the parent's default branch under the same name). Defaults to "main";
   * pass projectDefaultBranch(project) for imported repos whose default is
   * master/trunk/….
   */
  branch?: string;
  /**
   * Lines appended to the commit message of a squash, as git trailers — one
   * blank line after the subject, then these (#420). A squash writes one new
   * commit and drops the workspace's own, so this is the only place the people
   * who wrote them can still be named. Ignored by a plain merge, which keeps
   * the commits themselves. Each entry must already be a single safe line; the
   * caller builds them with `coAuthorTrailers`.
   */
  messageTrailers?: string[];
}

/**
 * Matches an isomorphic-git error class by `instanceof` as well as by its
 * static `code`, so a duplicated module instance (dual ESM/CJS load) still
 * classifies correctly.
 */
function matchesGitError(
  error: unknown,
  errorClass: { code: string } & (new (...args: never[]) => unknown),
): boolean {
  return (
    error instanceof errorClass ||
    (error instanceof Error && (error as { code?: unknown }).code === errorClass.code)
  );
}

/**
 * isomorphic-git reports a genuine content conflict as its own
 * `MergeConflictError`, carrying the conflicting paths in `data.filepaths`.
 */
function isGitMergeConflict(
  error: unknown,
): error is InstanceType<typeof GitErrors.MergeConflictError> {
  return matchesGitError(error, GitErrors.MergeConflictError);
}

export class MergeConflictError extends AppError {
  readonly conflictingFiles: string[];
  constructor(message: string, conflictingFiles: string[] = []) {
    super(message, "MERGE_CONFLICT", 409);
    this.name = "MergeConflictError";
    this.conflictingFiles = conflictingFiles;
  }
}

/**
 * Artifacts tokens are formatted as `<secret>?expires=<timestamp>`.
 * Only the secret portion is used for HTTP Basic auth.
 */
export function extractTokenSecret(token: string): string {
  return token.split("?expires=")[0] ?? token;
}

function makeAuth(token: string) {
  const secret = extractTokenSecret(token);
  return () => ({ username: "x", password: secret });
}

export { artifactsRepoNameFromRemote } from "./artifacts-remote";

/**
 * Mint a fresh, short-lived Artifacts token for a repo just before a git operation.
 *
 * Artifacts tokens carry an embedded `?expires=` timestamp, so a token is only good for
 * about an hour after it's minted. Rather than persist one and watch it go stale (which
 * yields `403 Invalid or expired token`), every git operation mints its own token scoped
 * to what it needs (`read` for clone/fetch, `write` for push). The repo identity is
 * derived from the remote URL.
 */
export async function freshRepoToken(
  artifacts: ArtifactsNamespace,
  remote: string,
  scope: "read" | "write",
  logger: Logger,
): Promise<Result<string, AppError>> {
  const name = artifactsRepoNameFromRemote(remote);
  if (!name) {
    logger.error("Could not derive Artifacts repo name from remote", undefined, { remote });
    return err(
      new ExternalServiceError("Artifacts", `Could not derive repo name from remote: ${remote}`),
    );
  }
  const minted = await fromPromise(
    (async () => {
      // The repo handle and the token result are both RPC objects: release
      // them once the plaintext is read, or the runtime warns that they were
      // garbage-collected undisposed (the warnings in every evaluation's logs).
      const repo = await artifacts.get(name);
      try {
        const token = await repo.createToken(scope, 3600);
        const plaintext = token.plaintext;
        disposeRpc(token);
        return { plaintext };
      } finally {
        disposeRpc(repo);
      }
    })(),
  );
  if (!minted.success) {
    logger.error(
      "Failed to mint Artifacts token",
      minted.error instanceof Error ? minted.error : undefined,
      { remote, name, scope },
    );
    return err(
      new ExternalServiceError("Artifacts", "Failed to mint repository token", minted.error),
    );
  }
  return ok(minted.data.plaintext);
}

/**
 * Publishes the local default branch to a remote repository.
 *
 * `force` is opt-in because it overwrites the remote's default branch outright
 * — the project's canonical branch — so defaulting it on would discard any
 * commits pushed by someone else since this clone was taken. Backup restore is
 * the caller that does pass it, to publish a reconstructed repo over an
 * existing one; `pushTags` mirrors the same opt-in for the same reason.
 *
 * @param opts - Controls whether the existing remote branch may be overwritten, and which branch to push (default `main`, since imported repos keep their source branch name).
 * @returns No value on success, or an application error if the push fails.
 */
export async function pushMain(
  remote: string,
  token: string,
  fs: NodeFS,
  dir: string,
  logger: Logger,
  opts?: { force?: boolean; branch?: string },
): Promise<Result<void, AppError>> {
  const branch = opts?.branch ?? "main";
  const res = await fromPromise(
    withTimeout(
      git.push({
        fs,
        dir,
        http,
        url: remote,
        ref: branch,
        remoteRef: branch,
        onAuth: makeAuth(token),
        force: opts?.force ?? false,
      }),
      RESTORE_TIMEOUT_MS,
      "pushMain: git.push",
    ),
  );
  if (!res.success) {
    logger.error("Failed to push main during restore", res.error, { remote });
    // A timeout is not a confirmed rejection — withTimeout never actually
    // cancels the underlying push, so it may still land after this returns.
    // Coded distinctly (not ExternalServiceError) so callers like
    // restoreProjectRepo's rollback can tell "definitely failed, safe to
    // clean up" apart from "unknown, don't destroy anything on this signal."
    if (res.error instanceof TimeoutError) {
      return err(
        new AppError(
          `Push during restore timed out: ${res.error.message}. The push may still be in progress and could still land — do not assume it failed.`,
          "PUSH_TIMEOUT",
          504,
          { remote },
        ),
      );
    }
    return err(new ExternalServiceError("Git", "Failed to push during restore", res.error));
  }
  return ok(undefined);
}

/** What {@link pushBranchFastForward} did with a branch. */
export type BranchFastForwardPush =
  | { status: "pushed" }
  /**
   * The remote's branch is not an ancestor of the local one — by
   * isomorphic-git's own check before any pack is sent, or by the remote
   * refusing the update because the branch moved after it was read. Nothing
   * changed on the remote.
   */
  | { status: "rejected"; detail: string };

/**
 * Pushes a local branch to the same branch on an Artifacts remote, fast-forward
 * only.
 *
 * There is no `force` to pass, unlike {@link pushMain}: this exists for callers
 * that must never overwrite a project's branch, and an option that is not there
 * cannot be set by mistake. A refusal is an ordinary outcome and comes back as
 * `rejected`; `err` means the push was not judged at all.
 *
 * @param timeoutMs - How long to wait. Required, because the right budget
 *   belongs to the caller: one holding a Durable Object's input gate has 30s
 *   in total.
 * @returns `PUSH_TIMEOUT` (504) when the wait ran out — {@link withTimeout}
 *   cannot cancel the push, so it may still land
 */
export async function pushBranchFastForward(
  remote: string,
  token: string,
  fs: NodeFS,
  dir: string,
  branch: string,
  logger: Logger,
  timeoutMs: number,
): Promise<Result<BranchFastForwardPush, AppError>> {
  const pushed = await fromPromise(
    withTimeout(
      git.push({
        fs,
        dir,
        http,
        url: remote,
        ref: branch,
        remoteRef: branch,
        onAuth: makeAuth(token),
        force: false,
      }),
      timeoutMs,
      "pushBranchFastForward: git.push",
    ),
  );
  if (pushed.success) return ok({ status: "pushed" });

  const error = pushed.error as Error & { code?: string; data?: { prettyDetails?: string } };
  // Structured codes only, never the message text — see isNonFastForwardRejection.
  if (error.code === "PushRejectedError") {
    return ok({ status: "rejected", detail: error.message });
  }
  if (error.code === "GitPushError") {
    return ok({ status: "rejected", detail: (error.data?.prettyDetails ?? error.message).trim() });
  }
  logger.error("Failed to fast-forward a branch", error, { remote, branch });
  if (error instanceof TimeoutError) {
    return err(
      new AppError(
        `Push timed out: ${error.message}. The push may still be in progress and could still land — do not assume it failed.`,
        "PUSH_TIMEOUT",
        504,
        { remote },
      ),
    );
  }
  return err(new ExternalServiceError("Git", "Failed to push the branch", error));
}

/**
 * Pushes local `refs/tags/*` to an Artifacts remote.
 *
 * Runs after `pushMain` during backup restore so a restored repo carries its
 * tags; `force` mirrors the same restore-over-existing opt-in `pushMain` uses,
 * for the same reason.
 *
 * @param tagNames - The tag names to push.
 * @param opts - Controls whether existing remote tags may be replaced.
 * @returns An empty result on success, or an error describing the first failed tag push.
 */
export async function pushTags(
  remote: string,
  token: string,
  fs: NodeFS,
  dir: string,
  tagNames: string[],
  logger: Logger,
  opts?: { force?: boolean },
): Promise<Result<void, AppError>> {
  // Tags are pushed one ref at a time, so a mid-list failure leaves earlier tags
  // on the remote. Report exactly which ones landed: a forced restore over an
  // existing repo is not rolled back, and an operator (or a retry, which is
  // idempotent for already-pushed tags) needs to know how far it got.
  const pushedTags: string[] = [];
  for (const [index, name] of tagNames.entries()) {
    const ref = `refs/tags/${name}`;
    const res = await fromPromise(
      withTimeout(
        git.push({
          fs,
          dir,
          http,
          url: remote,
          ref,
          remoteRef: ref,
          onAuth: makeAuth(token),
          force: opts?.force ?? false,
        }),
        RESTORE_TIMEOUT_MS,
        `pushTags: git.push ${ref}`,
      ),
    );
    if (!res.success) {
      logger.error("Failed to push tag during restore", res.error, {
        remote,
        ref,
        failedTag: name,
        pushedTags,
        unpushedTags: tagNames.slice(index + 1),
      });
      // Same distinction pushMain makes: a timeout on tag N doesn't mean tag
      // N (or anything after it) definitely didn't land, and it says nothing
      // about the tags already confirmed pushed — a caller must not treat
      // this the same as a confirmed rejection when deciding what to do with
      // that already-landed state (see restoreProjectRepo's rollback).
      if (res.error instanceof TimeoutError) {
        return err(
          new AppError(
            `Push of tag ${name} during restore timed out: ${res.error.message}. ${pushedTags.length}/${tagNames.length} tags were confirmed pushed before this; the timed-out tag may still land — do not assume it failed.`,
            "PUSH_TIMEOUT",
            504,
            { remote, failedTag: name, pushedTags: [...pushedTags] },
          ),
        );
      }
      return err(
        new ExternalServiceError(
          "Git",
          `Failed to push tag ${name} during restore (${pushedTags.length}/${tagNames.length} tags pushed before the failure)`,
          res.error,
        ),
      );
    }
    pushedTags.push(name);
  }
  return ok(undefined);
}

/**
 * Pushes local `refs/heads/*` to an **Artifacts** remote.
 *
 * Distinct from {@link pushBranchToRemote}, which exists for GitHub and
 * authenticates as `x-access-token` with the token verbatim. Artifacts tokens
 * are `<secret>?expires=<timestamp>` and every Artifacts push strips the suffix
 * (see {@link extractTokenSecret}); handing one to the GitHub helper sends the
 * whole string as the password and the remote refuses it. Restore is the only
 * caller, and it pushes to Artifacts, so it needs this one.
 *
 * Reports partial progress exactly as {@link pushTags} does, and for the same
 * reason: refs go one at a time and a forced restore is not rolled back.
 *
 * @param branchNames - Branch names (without the `refs/heads/` prefix) to push.
 * @param opts - Whether an existing remote ref may be replaced.
 */
export async function pushBranches(
  remote: string,
  token: string,
  fs: NodeFS,
  dir: string,
  branchNames: string[],
  logger: Logger,
  opts?: { force?: boolean },
): Promise<Result<void, AppError>> {
  const pushedBranches: string[] = [];
  for (const [index, name] of branchNames.entries()) {
    const ref = `refs/heads/${name}`;
    const res = await fromPromise(
      git.push({
        fs,
        dir,
        http,
        url: remote,
        ref,
        remoteRef: ref,
        onAuth: makeAuth(token),
        force: opts?.force ?? false,
      }),
    );
    if (!res.success) {
      logger.error("Failed to push branch during restore", res.error, {
        remote,
        ref,
        failedBranch: name,
        pushedBranches,
        unpushedBranches: branchNames.slice(index + 1),
      });
      return err(
        new ExternalServiceError(
          "Git",
          `Failed to push branch ${name} during restore (${pushedBranches.length}/${branchNames.length} branches pushed before the failure)`,
          res.error,
        ),
      );
    }
    pushedBranches.push(name);
  }
  return ok(undefined);
}

/**
 * Pushes a local branch to a branch on an external remote — e.g. GitHub's
 * `stratum/<changeId>` ref before a PR is opened (#189).
 *
 * `localRef` is the branch inside `dir` to push and defaults to `main`. It must
 * match the ref the caller cloned: a `singleBranch` clone of a `develop`- or
 * `master`-default repo contains only that branch, and asking git.push for a
 * `main` that is not there fails locally, before any network call.
 *
 * Auth is HTTP basic with the token as the password; GitHub accepts any
 * username alongside a token. `force` defaults to false because `remoteRef` is
 * caller-supplied and could name a branch this app does not own — a defaulted
 * force-push there would destroy someone else's work. Pass `force: true`
 * explicitly, and only when overwriting a ref Stratum owns (re-promotion).
 *
 * @param opts - Remote URL, target branch, authentication token, the local branch to push, and optional force-push setting.
 * @returns A successful result when the push completes, or an application error when it fails.
 */
export async function pushBranchToRemote(
  fs: NodeFS,
  dir: string,
  opts: { url: string; remoteRef: string; token: string; force?: boolean; localRef?: string },
  logger: Logger,
): Promise<Result<void, AppError>> {
  const res = await fromPromise(
    withTimeout(
      git.push({
        fs,
        dir,
        http,
        url: opts.url,
        ref: opts.localRef ?? "main",
        remoteRef: opts.remoteRef,
        onAuth: () => ({ username: "x-access-token", password: opts.token }),
        force: opts.force ?? false,
      }),
      PUSH_TIMEOUT_MS,
      "pushBranchToRemote: git.push",
    ),
  );
  if (!res.success) {
    const cause = res.error instanceof Error ? res.error.message : String(res.error);
    logger.error("Failed to push branch to remote", res.error, {
      url: opts.url,
      remoteRef: opts.remoteRef,
      localRef: opts.localRef ?? "main",
    });
    return err(new ExternalServiceError("Git", `Failed to push branch: ${cause}`, res.error));
  }
  return ok(undefined);
}

/**
 * Resolves the tip commit of `ref` in an already-cloned repository.
 *
 * Distinct from {@link getCommitLog}, which clones fresh: this reads the `fs`/`dir`
 * of a clone the caller already has open, so it costs no extra network round trip.
 * Promotion (#243) uses this to confirm the workspace clone it is about to
 * force-push to GitHub is still the revision recorded as `change.evaluatedSha` —
 * the clone is a live read of the workspace, which can have advanced since
 * evaluation ran.
 *
 * `ref` is required and deliberately not defaulted to `"main"`. Callers hand
 * this a clone they made themselves, and those clones are routinely
 * `singleBranch` on a project-configured default branch — a `main` default
 * would resolve a ref that does not exist in such a clone and fail a valid
 * promotion, which is exactly the bug a silent default hid here before. The
 * caller already knows which ref it cloned; making it say so keeps the two
 * from drifting apart again.
 *
 * @param ref - The ref to resolve, which must exist in this clone — normally
 * the same ref the caller passed to {@link cloneRepo}.
 */
export async function resolveLocalTip(
  fs: NodeFS,
  dir: string,
  ref: string,
): Promise<Result<string, AppError>> {
  const tipResult = await fromPromise(git.resolveRef({ fs, dir, ref }));
  if (!tipResult.success) {
    return err(new ExternalServiceError("Git", "Failed to resolve local tip", tipResult.error));
  }
  return ok(tipResult.data);
}

/**
 * Initializes a repository with the supplied files, commits them, and pushes the commit to `main`.
 *
 * Only valid against a remote with no history: this builds the root commit, so
 * running it on a populated repository would orphan whatever is already there.
 *
 * @param remote - The remote repository URL
 * @param token - The authentication token for the remote repository
 * @param files - Files to add to the initial commit, keyed by path
 * @param message - The commit message
 * @param author - The commit author
 * @returns The SHA of the pushed commit
 */
export async function initAndPush(
  remote: string,
  token: string,
  files: Record<string, string>,
  message: string,
  logger: Logger,
  author: Author = SYSTEM_AUTHOR,
): Promise<Result<string, AppError>> {
  logger.debug("Initializing git repository", { remote, fileCount: Object.keys(files).length });

  const rawFs = new MemoryFS();
  const fs = rawFs.toNodeFS();

  const initResult = await fromPromise(git.init({ fs, dir: DIR, defaultBranch: "main" }));
  if (!initResult.success) {
    const cause =
      initResult.error instanceof Error ? initResult.error.message : String(initResult.error);
    logger.error("Failed to initialize git repository", initResult.error, { remote, cause });
    return err(
      new ExternalServiceError(
        "Git",
        `Failed to initialize repository: ${cause}`,
        initResult.error,
      ),
    );
  }

  for (const [path, content] of Object.entries(files)) {
    // Use raw fs for writeFile since we need Result handling
    const writeResult = await rawFs.promises.writeFile(`/${path}`, content);
    if (!writeResult.success) {
      logger.error("Failed to write file to memory FS", writeResult.error, { path, remote });
      return err(writeResult.error);
    }
    const addResult = await fromPromise(git.add({ fs, dir: DIR, filepath: path }));
    if (!addResult.success) {
      logger.error("Failed to stage file", addResult.error, { path, remote });
      return err(new ExternalServiceError("Git", `Failed to stage file: ${path}`, addResult.error));
    }
  }

  const commitResult = await fromPromise(git.commit({ fs, dir: DIR, message, author }));
  if (!commitResult.success) {
    logger.error("Failed to commit", commitResult.error, { remote, message });
    return err(new ExternalServiceError("Git", "Failed to commit", commitResult.error));
  }

  const pushResult = await fromPromise(
    withTimeout(
      git.push({ fs, dir: DIR, http, url: remote, ref: "main", onAuth: makeAuth(token) }),
      PUSH_TIMEOUT_MS,
      "initAndPush: git.push",
    ),
  );
  if (!pushResult.success) {
    const cause =
      pushResult.error instanceof Error ? pushResult.error.message : String(pushResult.error);
    logger.error("Failed to push to remote", pushResult.error, { remote, cause });
    return err(
      new ExternalServiceError("Git", `Failed to push to remote: ${cause}`, pushResult.error),
    );
  }

  logger.info("Successfully initialized and pushed repository", { remote, sha: commitResult.data });
  return ok(commitResult.data);
}

/**
 * Hard cap on how many tags a single `includeTags` clone will fetch. Each tag
 * costs its own fetch round trip (see below), so an unbounded remote tag count
 * would turn one clone into an unbounded number of requests. Truncation is
 * never silent: it is reported on the clone result (`tagsTruncated`,
 * `totalTagCount`) so `listRepoTags` and its callers can surface it (#241).
 *
 * Sized against the Workers subrequest budget, not picked round: one
 * isomorphic-git fetch is TWO subrequests (a GET of
 * `/info/refs?service=git-upload-pack`, then a POST to `/git-upload-pack`), so
 * the loop below costs `2 * MAX_TAGS` on top of the clone's own pair and the
 * `getRemoteInfo` handshake. At 500 that is ~1003 — on the nose of the
 * ~1000-subrequest cap this codebase budgets against elsewhere (see the note in
 * `src/storage/state.ts`), which would kill the request outright instead of
 * degrading. 200 keeps the tag walk near 400 and leaves the rest of the request
 * room to breathe; repos above it degrade visibly through `truncated`.
 */
export const MAX_TAGS = 200;

/**
 * Clones the `main` branch of a repository into an in-memory filesystem.
 *
 * The whole tree lands in worker memory, which is what makes the depth choice
 * a real tradeoff rather than a preference — see the `fullHistory` branch at
 * the `depth` option for why backup needs full history and merges do not.
 *
 * @param remote - The repository URL to clone
 * @param token - The authentication token for the repository
 * @param opts - Clone options
 * @param opts.fullHistory - Whether to clone the complete reachable history; otherwise, clone the most recent 50 commits
 * @param opts.ref - The branch to clone; defaults to `main`, but imported repos keep their source branch name (master/trunk/…)
 * @param opts.includeTags - Whether to follow the clone with a per-tag fetch of `refs/tags/*`; a `singleBranch` clone never brings tags. Capped at {@link MAX_TAGS}; see the result's `tagsTruncated`/`totalTagCount`.
 * @returns The cloned filesystem and its working directory (plus tag-fetch truncation info when `includeTags` was set), or an application error
 */
/**
 * Commits fetched for a shallow clone when the caller does not ask for more.
 *
 * Shared with {@link SYNC_FETCH_DEPTH} rather than written twice: the sync path
 * clones the project and fetches the source, and its deepening loop assumes
 * both started at the same window. Two independently-written 50s would agree
 * today and drift the first time either was tuned, with the only symptom a
 * spurious SYNC_DIVERGED.
 */
const DEFAULT_SHALLOW_DEPTH = 50;

/** The shape `getRemoteInfo` nests advertised refs into: each `/`-separated
 * path segment of the ref becomes a nested key, with the oid (or symref
 * target) only at the leaf. See {@link flattenRefTree}. */
export type RemoteRefTree = { [segment: string]: string | RemoteRefTree };

/**
 * `getRemoteInfo` builds an object TREE out of the flat ref list it gets from
 * the remote, splitting every ref on "/" and nesting a level per segment (see
 * isomorphic-git's `getRemoteInfo`) — so `refs/tags/release/1.0` lands at
 * `refs.tags.release["1.0"]`, not `refs.tags["release/1.0"]`. A plain
 * `Object.keys(refs.tags)` therefore only recovers the first path segment of
 * any hierarchical tag name (yielding a nested object where an oid was
 * expected). This walks the tree back down, rejoining segments with "/", to
 * recover the true `name -> oid` pairs regardless of nesting depth.
 */
export function flattenRefTree(
  node: RemoteRefTree | undefined,
  prefix = "",
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!node) return out;
  for (const [segment, value] of Object.entries(node)) {
    const name = prefix ? `${prefix}/${segment}` : segment;
    if (typeof value === "string") {
      out[name] = value;
    } else {
      Object.assign(out, flattenRefTree(value, name));
    }
  }
  return out;
}

/**
 * Fetches ONE remote tag into `fs`, creating the local `refs/tags/<name>` ref.
 * Used by {@link cloneRepo}'s `includeTags` path, and exported so the live
 * smoke tier (`tests/smoke/git-clone.test.ts`) exercises exactly these fetch
 * options against a real smart-HTTP endpoint (#285).
 *
 * `tags: true` is load-bearing here, not redundant with `remoteRef`: with
 * isomorphic-git 1.37.x a `singleBranch` fetch of `refs/tags/<name>` without
 * it downloads the objects but never writes the local tag ref, so
 * `collectRepoTags` silently sees no tag. Unit tests stub `git.fetch` and
 * can't catch that; only the smoke test can.
 */
export function fetchRemoteTag(
  fs: Parameters<typeof git.fetch>[0]["fs"],
  remote: string,
  token: string,
  name: string,
  opts: { fullHistory?: boolean; timeoutMs?: number; httpClient?: HttpClient } = {},
): Promise<Awaited<ReturnType<typeof git.fetch>>> {
  return withAbortableTimeout(
    (signal) =>
      git.fetch({
        fs,
        http: withRequestSignal(opts.httpClient ?? http, signal),
        dir: DIR,
        url: remote,
        singleBranch: true,
        remoteRef: `refs/tags/${name}`,
        tags: true,
        ...(opts.fullHistory ? {} : { depth: 50 }),
        onAuth: makeAuth(token),
      }),
    opts.timeoutMs ?? TAG_FETCH_TIMEOUT_MS,
    `cloneRepo: git.fetch tag ${name}`,
  );
}

export async function cloneRepo(
  remote: string,
  token: string,
  logger: Logger,
  opts: {
    fullHistory?: boolean;
    ref?: string;
    includeTags?: boolean;
    depth?: number;
    /** Fetch the objects and refs but do not write the files out. For a caller
     * that reads only through git objects (trees, blobs, refs): the checked-out
     * copy roughly doubles what a clone holds in memory, and nothing else in
     * such a caller would look at it. Anything that reads a path from the
     * returned `fs` needs the checkout and must leave this unset. */
    noCheckout?: boolean;
    /** Overrides {@link CLONE_TIMEOUT_MS} for the main clone AND
     * {@link TAG_FETCH_TIMEOUT_MS} for each tag fetch when `includeTags` is
     * set — pass a larger value for a `fullHistory: true` clone of a repo
     * expected to be large (#332). Applies per-operation, not as an
     * aggregate budget across the whole call: a caller with `includeTags`
     * set is saying "any single network operation this clone makes may take
     * this long", the same statement the main clone already makes one of. */
    timeoutMs?: number;
  } = {},
  httpClient: HttpClient = http,
): Promise<
  Result<{ fs: NodeFS; dir: string; tagsTruncated?: boolean; totalTagCount?: number }, AppError>
> {
  logger.debug("Cloning repository", { remote, fullHistory: opts.fullHistory ?? false });

  const fs = new MemoryFS().toNodeFS();
  const cloneResult = await fromPromise(
    withAbortableTimeout(
      (signal) =>
        git.clone({
          fs,
          http: withRequestSignal(httpClient, signal),
          dir: DIR,
          url: remote,
          // The repo's default branch: "main" for Stratum-native repos, but imported
          // repos keep their source branch name (master/trunk/…) — see
          // projectDefaultBranch in ../types.
          ref: opts.ref ?? "main",
          singleBranch: true,
          // Merges only need recent history (fast shallow clone). Backup needs the FULL
          // reachable history so the resulting pack is reachability-closed and restores
          // to the true tip — a 50-commit shallow clone silently drops older ancestors,
          // producing a snapshot that can't be restored past commit 50.
          //
          // `depth` is overridable because a caller that deepens afterwards has to
          // start both sides at the SAME window. `syncFromGitHub` fetches the source
          // at its own `depth`; if this clone stayed pinned at 50 while that was
          // larger, the project side would sit shallower than the retry loop's
          // starting window believes, and a merge base the source already has could
          // be reported as SYNC_DIVERGED without the project ever being deepened.
          ...(opts.fullHistory ? {} : { depth: opts.depth ?? DEFAULT_SHALLOW_DEPTH }),
          ...(opts.noCheckout ? { noCheckout: true } : {}),
          onAuth: makeAuth(token),
        }),
      opts.timeoutMs ?? CLONE_TIMEOUT_MS,
      "cloneRepo: git.clone",
    ),
  );

  if (!cloneResult.success) {
    logger.error("Failed to clone repository", cloneResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to clone repository", cloneResult.error));
  }

  // isomorphic-git's singleBranch clone requests ONLY the branch tip — tag refs
  // are neither advertised locally nor are their objects fetched. Callers that
  // need tags (tags listing, backup) opt in to a follow-up tags-only fetch:
  // `getRemoteInfo` enumerates `refs/tags/*` cheaply (a ref/oid handshake, no
  // object data), then each tag is fetched INDIVIDUALLY with `singleBranch:
  // true` — isomorphic-git's singleBranch fetch requests only the one resolved
  // oid (`wants = [oid]`), so this pulls each tag's own object graph and
  // nothing else. A combined `singleBranch: false, tags: true` fetch (the old
  // approach) instead requests every branch tip the remote advertises, which
  // for a project with large branches unrelated to any tag pulls substantially
  // more than the feature needs (#241). depth/unresolvable degradation is
  // unchanged: each per-tag fetch keeps the same shallow window, and a tag
  // whose target lies outside it still degrades via `collectRepoTags` rather
  // than failing the clone.
  let tagsTruncated = false;
  let totalTagCount = 0;
  if (opts.includeTags) {
    const remoteInfoResult = await fromPromise(
      withAbortableTimeout(
        (signal) =>
          git.getRemoteInfo({
            http: withRequestSignal(httpClient, signal),
            url: remote,
            onAuth: makeAuth(token),
          }),
        opts.timeoutMs ?? TAG_FETCH_TIMEOUT_MS,
        "cloneRepo: git.getRemoteInfo",
      ),
    );
    if (!remoteInfoResult.success) {
      logger.error("Failed to enumerate remote tags", remoteInfoResult.error, { remote });
      return err(
        new ExternalServiceError("Git", "Failed to enumerate remote tags", remoteInfoResult.error),
      );
    }

    // getRemoteInfo nests advertised refs into an object tree keyed by path
    // segment (`refs.tags.<name>`, or several levels deep for a hierarchical
    // tag name like `release/1.0` — see `flattenRefTree`); it also advertises
    // each annotated tag's peeled commit under a `<name>^{}` key alongside the
    // tag object itself — that suffix marks a peeled target, not a real tag
    // name, so it's filtered out (we peel annotated tags ourselves in
    // `collectRepoTags`).
    const remoteTagsTree = (remoteInfoResult.data.refs as { tags?: RemoteRefTree } | undefined)
      ?.tags;
    const tagNames = Object.keys(flattenRefTree(remoteTagsTree)).filter(
      (name) => !name.endsWith("^{}"),
    );

    totalTagCount = tagNames.length;
    tagsTruncated = totalTagCount > MAX_TAGS;
    // Sort ascending for stable, readable fetch order; when truncating, keep
    // the highest-sorting names (tail of the ascending sort) rather than the
    // lowest, since a release listing wants v9.x over v1.x when only one can
    // fit. This is lexicographic, not chronological, ordering — "v10" sorts
    // below "v9" — so it's a best-effort signal from names alone, not a
    // guarantee of "newest".
    const sortedTagNames = tagNames.sort();
    const tagNamesToFetch = tagsTruncated ? sortedTagNames.slice(-MAX_TAGS) : sortedTagNames;
    if (tagsTruncated) {
      logger.warn("Remote tag count exceeds MAX_TAGS; truncating tags fetch", {
        remote,
        totalTagCount,
        fetchedTagCount: tagNamesToFetch.length,
        maxTags: MAX_TAGS,
      });
    }

    for (const name of tagNamesToFetch) {
      const tagFetch = await fromPromise(
        fetchRemoteTag(fs, remote, token, name, {
          fullHistory: opts.fullHistory,
          // A caller's timeoutMs override (e.g. backup's 300s) is a
          // statement about how long ANY single network operation in this
          // clone may take, not just the main one — a full-history clone
          // with `includeTags: true` also drops each tag fetch's own depth
          // limit, so leaving this on the smaller default would have let a
          // large/old-tagged repo's backup keep failing via a 15s-capped tag
          // fetch despite the override existing precisely to give this
          // clone more room (#332).
          timeoutMs: opts.timeoutMs,
          httpClient,
        }),
      );
      if (!tagFetch.success) {
        logger.error("Failed to fetch tag", tagFetch.error, { remote, tag: name });
        return err(new ExternalServiceError("Git", `Failed to fetch tag: ${name}`, tagFetch.error));
      }
    }
  }

  logger.info("Successfully cloned repository", { remote });
  return ok({
    fs: fs as unknown as NodeFS,
    dir: DIR,
    ...(opts.includeTags ? { tagsTruncated, totalTagCount } : {}),
  });
}

export async function commitAndPush(
  fs: NodeFS,
  dir: string,
  remote: string,
  token: string,
  changes: Record<string, string>,
  message: string,
  logger: Logger,
  author: Author = SYSTEM_AUTHOR,
  branch = "main",
): Promise<Result<string, AppError>> {
  logger.debug("Committing and pushing changes", {
    remote,
    changeCount: Object.keys(changes).length,
  });

  // S7 (#130): the change map can come straight from a request body, and each
  // key is joined onto the clone dir below. Mirror resolveConflict's guards at
  // this choke point so EVERY caller gets them: no `../`/absolute traversal
  // out of the repo tree, and a per-file size cap (the MemoryFS lives in a
  // ~128MB isolate).
  for (const [path, content] of Object.entries(changes)) {
    if (isTraversalPath(path)) {
      return err(
        new AppError(
          `Invalid file path: ${path} — path traversal is not allowed`,
          "INVALID_INPUT",
          422,
        ),
      );
    }
    // A write under .git would land in the clone's own repository data (its
    // index, refs or config) rather than in the tree the commit records.
    if (isGitDirPath(path)) {
      return err(
        new AppError(
          `Invalid file path: ${path} — files inside .git cannot be written`,
          "INVALID_INPUT",
          422,
        ),
      );
    }
    if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
      return err(new AppError(`File ${path} exceeds maximum size of 10 MB`, "INVALID_INPUT", 422));
    }
  }

  const base = dir.endsWith("/") ? dir : `${dir}/`;
  for (const [path, content] of Object.entries(changes)) {
    try {
      await fs.promises.writeFile(`${base}${path}`, content);
    } catch (error) {
      const appError = error instanceof Error ? error : new Error(String(error));
      logger.error("Failed to write file to memory FS", appError, { path, remote });
      return err(new AppError(`Failed to write file: ${path}`, "FS_ERROR", 500));
    }

    const addResult = await fromPromise(git.add({ fs, dir, filepath: path }));
    if (!addResult.success) {
      logger.error("Failed to stage file", addResult.error, { path, remote });
      return err(new ExternalServiceError("Git", `Failed to stage file: ${path}`, addResult.error));
    }
  }

  const commitResult = await fromPromise(git.commit({ fs, dir, message, author }));
  if (!commitResult.success) {
    logger.error("Failed to commit", commitResult.error, { remote, message });
    return err(new ExternalServiceError("Git", "Failed to commit", commitResult.error));
  }

  const pushResult = await fromPromise(
    withTimeout(
      git.push({ fs, dir, http, url: remote, ref: branch, onAuth: makeAuth(token) }),
      PUSH_TIMEOUT_MS,
      "commitAndPush: git.push",
    ),
  );
  if (!pushResult.success) {
    logger.error("Failed to push to remote", pushResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to push to remote", pushResult.error));
  }

  logger.info("Successfully committed and pushed changes", { remote, sha: commitResult.data });
  return ok(commitResult.data);
}

/**
 * Resolve the tip commit of a ref that was just fetched: prefer `FETCH_HEAD`
 * (set by the fetch that just ran), falling back to the fetched remote's
 * tracking ref for backends that don't populate `FETCH_HEAD`.
 */
async function resolveFetchedTip(
  fs: NodeFS,
  dir: string,
  remoteTrackingRef: string,
  logger: Logger,
  errorMessage: string,
  logContext: Record<string, unknown>,
): Promise<Result<string, AppError>> {
  const fetchHeadResult = await fromPromise(git.resolveRef({ fs, dir, ref: "FETCH_HEAD" }));
  if (fetchHeadResult.success) return ok(fetchHeadResult.data);

  const remoteRefResult = await fromPromise(git.resolveRef({ fs, dir, ref: remoteTrackingRef }));
  if (!remoteRefResult.success) {
    logger.error(errorMessage, remoteRefResult.error, logContext);
    return err(new ExternalServiceError("Git", errorMessage, remoteRefResult.error));
  }
  return ok(remoteRefResult.data);
}

/**
 * Whether `commit` has the tip of `branch` among its ancestors (or is it).
 * Anything that stops the walk short of an answer counts as no.
 */
async function containsProjectTip(
  fs: NodeFS,
  dir: string,
  branch: string,
  commit: string,
): Promise<boolean> {
  const tip = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
  if (!tip.success) return false;
  if (tip.data === commit) return true;
  const descends = await fromPromise(
    git.isDescendent({ fs, dir, oid: commit, ancestor: tip.data, depth: -1 }),
  );
  return descends.success && descends.data;
}

/**
 * Merges a workspace into its parent project repo.
 *
 * Performs a true three-way merge via isomorphic-git's multi-remote fetch. A
 * squash merge happens only when the caller asks for one
 * (`options.strategy === "squash"`).
 *
 * It does **not** fall back to a squash on conflict, and has not for some time.
 * The old fallback swallowed real conflicts: it copied the workspace's files
 * over the project's, which silently discarded any project commit made after
 * the workspace forked. A conflict now returns `MergeConflictError`, which the
 * route turns into `409 MERGE_CONFLICT` carrying a `conflictId` for out-of-band
 * resolution. It carries the conflicting paths *when they are known*: the
 * `isGitMergeConflict` branch below reads them from `error.data.filepaths`, but
 * the `MergeNotSupportedError` branch has no file list and constructs the error
 * with an empty array. Treat the paths as advisory, not guaranteed.
 *
 * This comment is called out because its earlier wording outlived the change
 * and propagated: the README, the getting-started guide and the roadmap all
 * described the squash fallback as current behaviour long after it was gone.
 */
export async function mergeWorkspaceIntoProject(
  projectRemote: string,
  projectToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  logger: Logger,
  options: MergeWorkspaceOptions = {},
): Promise<Result<string, AppError>> {
  logger.debug("Merging workspace into project", {
    projectRemote,
    workspaceRemote,
    strategy: options.strategy,
  });

  const author = options.author ?? SYSTEM_AUTHOR;
  const branch = options.branch ?? "main";
  const timer = options.timer;
  const measure = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
    timer ? timer.measure(name, fn) : fn();

  const cloneResult = await measure("projectCloneMs", () =>
    cloneRepo(projectRemote, projectToken, logger, { ref: branch }),
  );
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const addRemoteResult = await fromPromise(
    git.addRemote({ fs, dir, remote: "workspace", url: workspaceRemote }),
  );
  if (!addRemoteResult.success) {
    logger.error("Failed to add workspace remote", addRemoteResult.error, {
      projectRemote,
      workspaceRemote,
    });
    return err(
      new ExternalServiceError("Git", "Failed to add workspace remote", addRemoteResult.error),
    );
  }

  const fetchResult = await measure("workspaceFetchMs", () =>
    fromPromise(
      withTimeout(
        git.fetch({
          fs,
          http,
          dir,
          remote: "workspace",
          ref: branch,
          singleBranch: true,
          onAuth: makeAuth(workspaceToken),
        }),
        MERGE_FETCH_TIMEOUT_MS,
        "mergeWorkspaceIntoProject: git.fetch workspace",
      ),
    ),
  );
  if (!fetchResult.success) {
    logger.error("Failed to fetch workspace", fetchResult.error, { workspaceRemote });
    return err(new ExternalServiceError("Git", "Failed to fetch workspace", fetchResult.error));
  }

  let workspaceSha: string;
  if (options.workspaceSha) {
    // Pin to the evaluated commit. It must be reachable in the just-fetched
    // history; if a re-push rewound past it, readCommit throws and we fail
    // closed rather than merge a different (unevaluated) tip.
    const pinnedResult = await fromPromise(git.readCommit({ fs, dir, oid: options.workspaceSha }));
    if (!pinnedResult.success) {
      logger.error("Pinned workspace sha not reachable in workspace", pinnedResult.error, {
        workspaceRemote,
        workspaceSha: options.workspaceSha,
      });
      return err(
        new ExternalServiceError(
          "Git",
          "Evaluated workspace commit is no longer present in the workspace",
          pinnedResult.error,
        ),
      );
    }
    workspaceSha = options.workspaceSha;
  } else {
    const tipResult = await resolveFetchedTip(
      fs,
      dir,
      `refs/remotes/workspace/${branch}`,
      logger,
      "Failed to resolve workspace ref",
      { workspaceRemote },
    );
    if (!tipResult.success) return err(tipResult.error);
    workspaceSha = tipResult.data;
  }

  // SEC-2: content is content-addressed on the staged paths; the cold path merges
  // the freshly-fetched tip, so verify it is exactly the sha that was evaluated
  // before merging. Closes the TOCTOU between the route's pre-merge tip check and
  // this fetch.
  if (options.expectedWorkspaceSha !== undefined && workspaceSha !== options.expectedWorkspaceSha) {
    logger.warn("Workspace tip changed since evaluation; aborting cold merge", {
      workspaceRemote,
      expected: options.expectedWorkspaceSha,
      actual: workspaceSha,
    });
    return err(
      new AppError(
        "Workspace changed since evaluation: tip does not match the evaluated revision",
        "STALE_WORKSPACE",
        409,
      ),
    );
  }

  if (options.strategy === "squash") {
    // A squash replaces the project's files with the workspace's. That is the
    // change that was evaluated only if the workspace already holds everything
    // the project has; otherwise it would also undo the project's newer
    // commits, which no gate saw.
    if (!(await containsProjectTip(fs, dir, branch, workspaceSha))) {
      logger.warn("Refusing squash merge of a workspace that is behind the project", {
        projectRemote,
        workspaceSha,
      });
      return err(
        new AppError(
          `This workspace does not contain the latest commits on ${branch}, and a squash merge would undo them. Bring the workspace up to date and evaluate again, or merge without squash.`,
          "WORKSPACE_BEHIND",
          409,
        ),
      );
    }
    return squashMerge(
      fs,
      dir,
      workspaceSha,
      projectRemote,
      projectToken,
      author,
      logger,
      branch,
      options.messageTrailers,
    );
  }

  const mergeResult = await measure("mergeMs", () =>
    fromPromise(
      git.merge({
        fs,
        dir,
        ours: branch,
        theirs: workspaceSha,
        author,
        message: "Merge workspace into project",
        // isomorphic-git defaults to true, which throws the file-list-less
        // MergeNotSupportedError for any conflict its diff3 algorithm can't
        // auto-resolve. false lets it write conflict markers instead and throw
        // MergeConflictError with the real filepaths — safe here since `dir` is
        // a fresh, throwaway MemoryFS clone discarded after this call returns.
        abortOnConflict: false,
      }),
    ),
  );

  if (!mergeResult.success) {
    const message =
      mergeResult.error instanceof Error ? mergeResult.error.message : String(mergeResult.error);
    logger.error("Merge failed", mergeResult.error, { projectRemote, workspaceRemote, message });
    if (isGitMergeConflict(mergeResult.error)) {
      const filepaths = Array.isArray(mergeResult.error.data?.filepaths)
        ? mergeResult.error.data.filepaths
        : [];
      return err(
        new MergeConflictError(
          `Merge failed; workspace may be stale or conflicting: ${message}`,
          filepaths,
        ),
      );
    }
    // isomorphic-git throws MergeNotSupportedError for conflict shapes it can't
    // auto-resolve (e.g. add/add) and for histories with no single merge base —
    // still content conflicts the caller must resolve, just with no file list.
    if (matchesGitError(mergeResult.error, GitErrors.MergeNotSupportedError)) {
      return err(
        new MergeConflictError(`Merge failed; workspace may be stale or conflicting: ${message}`),
      );
    }
    // Anything else (network, auth, corrupt objects) is an operational failure —
    // surface it as such rather than telling the client to resolve conflicts.
    return err(
      new ExternalServiceError(
        "Git",
        `Merge failed: ${message}`,
        mergeResult.error instanceof Error ? mergeResult.error : undefined,
      ),
    );
  }

  const pushResult = await measure("pushMs", () =>
    fromPromise(
      withTimeout(
        git.push({
          fs,
          dir,
          http,
          url: projectRemote,
          ref: branch,
          onAuth: makeAuth(projectToken),
        }),
        MERGE_FETCH_TIMEOUT_MS,
        "mergeWorkspaceIntoProject: git.push",
      ),
    ),
  );
  if (!pushResult.success) {
    logger.error("Failed to push merge result", pushResult.error, { projectRemote });
    return err(new ExternalServiceError("Git", "Failed to push merge result", pushResult.error));
  }

  if (!mergeResult.data.oid) {
    logger.error("Merge produced no commit OID", undefined, { projectRemote, workspaceRemote });
    return err(new ExternalServiceError("Git", "Merge produced no commit OID"));
  }

  logger.info("Successfully merged workspace into project", {
    projectRemote,
    workspaceRemote,
    sha: mergeResult.data.oid,
  });
  return ok(mergeResult.data.oid);
}

export interface FastForwardResult {
  /** false => a fast-forward was not possible; caller should cold-merge. */
  fastForwarded: boolean;
  commit?: string;
}

/** Local ref used to push a pinned (non-tip) workspace commit to the project. */
const PINNED_MERGE_REF = "refs/heads/stratum-pinned-merge";

/**
 * Attempt a fast-forward of the project's main to the pinned workspace commit
 * (the evaluated sha, #124) — or the workspace tip for legacy unpinned changes —
 * skipping the project clone and the in-memory 3-way merge that
 * {@link mergeWorkspaceIntoProject} performs. Correctness does not depend on a
 * cached head: the non-force push is accepted by Artifacts only when the project
 * ref is still `expectedParent` (a true fast-forward). Any race or non-descendant
 * target returns `fastForwarded: false` so the caller falls back to the proven
 * cold merge.
 *
 * Note: this still fetches the workspace fork (its objects live in a separate
 * Artifacts repo); what it removes is the project clone (`depth:50`) + `git.merge`.
 */
export async function fastForwardMerge(
  projectRemote: string,
  projectToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  expectedParent: string,
  logger: Logger,
  timer?: PhaseTimer,
  /** #124: the evaluated workspace commit (`change.workspace_head_sha`). When
   * set, the fast-forward TARGETS this sha: if the live tip moved past it
   * (re-push between evaluation and merge), the PINNED sha is pushed — not the
   * unevaluated tip. If the pinned sha is no longer present in the fetched
   * workspace history (force-push rewound it), the merge fails closed with
   * `PINNED_SHA_UNREACHABLE`. Omit for legacy live-tip behavior (changes that
   * predate migration 024). */
  pinnedWorkspaceSha?: string,
  /** Default branch shared by the project repo and its workspace fork. */
  branch = "main",
): Promise<Result<FastForwardResult, AppError>> {
  const measure = <T>(name: string, fn: () => Promise<T>): Promise<T> =>
    timer ? timer.measure(name, fn) : fn();

  const cloneResult = await measure("workspaceFetchMs", () =>
    cloneRepo(workspaceRemote, workspaceToken, logger, { ref: branch }),
  );
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const tipResult = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
  if (!tipResult.success) {
    return err(new ExternalServiceError("Git", "Failed to resolve workspace tip", tipResult.error));
  }
  const workspaceTip = tipResult.data;

  // The commit this merge will land. Defaults to the live tip (legacy changes
  // with no pinned sha); a pinned change always lands its EVALUATED commit.
  let target = workspaceTip;
  if (pinnedWorkspaceSha !== undefined && pinnedWorkspaceSha !== workspaceTip) {
    // Re-push between evaluation and merge. The merge gate is only sound if the
    // commit that lands is the one that was evaluated (#123/#124), so merge the
    // pinned sha — after proving it still exists in the fetched history.
    const pinnedResult = await fromPromise(git.readCommit({ fs, dir, oid: pinnedWorkspaceSha }));
    if (!pinnedResult.success) {
      logger.error("Pinned workspace sha not reachable in workspace; failing closed", undefined, {
        workspaceRemote,
        pinnedWorkspaceSha,
        workspaceTip,
      });
      return err(
        new AppError(
          "Evaluated workspace commit is no longer present in the workspace history; re-evaluate the change before merging",
          "PINNED_SHA_UNREACHABLE",
          409,
        ),
      );
    }
    logger.warn("Workspace tip moved since evaluation; fast-forwarding to the pinned sha", {
      workspaceRemote,
      pinned: pinnedWorkspaceSha,
      tip: workspaceTip,
    });
    target = pinnedWorkspaceSha;
  }

  // A fast-forward is only possible if the merge target descends from the
  // project's current head. If not (or history is too shallow to tell), cold-merge.
  const descResult = await fromPromise(
    git.isDescendent({ fs, dir, oid: target, ancestor: expectedParent, depth: -1 }),
  );
  if (!descResult.success) {
    // Most commonly: expectedParent is older than the shallow workspace clone, so
    // ancestry can't be proven. Log it — a repo that always lands here silently
    // never fast-forwards and would otherwise look like the FF path "works".
    logger.warn("Could not determine workspace descent; falling back to cold merge", {
      workspaceRemote,
      target,
      expectedParent,
    });
    return ok({ fastForwarded: false });
  }
  if (descResult.data !== true) {
    return ok({ fastForwarded: false });
  }

  // Push the target. The common case (target === tip) pushes the clone's `main`
  // exactly as before; a pinned non-tip target is pushed via a local ref written
  // at the pinned commit — O(1) extra work, no additional network round trips.
  let pushRef = branch;
  if (target !== workspaceTip) {
    const writeRefResult = await fromPromise(
      git.writeRef({ fs, dir, ref: PINNED_MERGE_REF, value: target, force: true }),
    );
    if (!writeRefResult.success) {
      return err(
        new ExternalServiceError("Git", "Failed to write pinned merge ref", writeRefResult.error),
      );
    }
    pushRef = PINNED_MERGE_REF;
  }

  const pushResult = await measure("pushMs", () =>
    fromPromise(
      withTimeout(
        git.push({
          fs,
          dir,
          http,
          url: projectRemote,
          ref: pushRef,
          remoteRef: branch,
          onAuth: makeAuth(projectToken),
        }),
        MERGE_FETCH_TIMEOUT_MS,
        "fastForwardMerge: git.push",
      ),
    ),
  );
  if (!pushResult.success) {
    logger.warn("Fast-forward push rejected; caller will cold-merge", { projectRemote });
    return ok({ fastForwarded: false });
  }

  logger.info("Fast-forwarded project to evaluated workspace commit", {
    projectRemote,
    sha: target,
  });
  return ok({ fastForwarded: true, commit: target });
}

export interface BatchWorkspace {
  changeId: string;
  remote: string;
  token: string;
}

export interface BatchMergeTimings {
  cloneMs: number;
  fetchMs: number;
  mergeMs: number;
  pushMs: number;
  totalMs: number;
}

export interface BatchMergeResult {
  commit: string;
  landed: string[];
  conflicted: string[];
  timings: BatchMergeTimings;
}

/**
 * Real-flow throughput spike (ADR 004 Task 1 gate): clone the project ONCE, fetch
 * N workspace tips CONCURRENTLY (overlapping I/O — the read-side question), then
 * sequentially 3-way merge each onto main, then ONE push. Measures whether the
 * read side parallelizes and what the batched real-flow commits/sec actually is.
 *
 * Distinct-file (non-conflicting) workspaces merge cleanly; a conflicting one is
 * recorded and skipped (checkpoint/restore of the dirty FS is Task 3 — not needed
 * for the non-conflicting throughput measurement).
 */
export async function batchMergeWorkspaces(
  projectRemote: string,
  projectToken: string,
  workspaces: BatchWorkspace[],
  logger: Logger,
): Promise<Result<BatchMergeResult, AppError>> {
  const startedAt = Date.now();
  const cloneStart = Date.now();
  const cloneResult = await cloneRepo(projectRemote, projectToken, logger);
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;
  const cloneMs = Date.now() - cloneStart;

  // Register each workspace as its own remote, then fetch them all concurrently.
  for (let i = 0; i < workspaces.length; i++) {
    const addResult = await fromPromise(
      git.addRemote({ fs, dir, remote: `ws${i}`, url: workspaces[i]?.remote ?? "" }),
    );
    if (!addResult.success) {
      return err(
        new ExternalServiceError("Git", "Failed to add workspace remote", addResult.error),
      );
    }
  }

  const fetchStart = Date.now();
  const fetched = await Promise.all(
    workspaces.map((ws, i) =>
      fromPromise(
        withTimeout(
          git.fetch({
            fs,
            http,
            dir,
            remote: `ws${i}`,
            ref: "main",
            singleBranch: true,
            onAuth: makeAuth(ws.token),
          }),
          MERGE_FETCH_TIMEOUT_MS,
          `batchMergeWorkspaces: git.fetch ws${i}`,
        ),
      ),
    ),
  );
  const fetchMs = Date.now() - fetchStart;
  for (const f of fetched) {
    if (!f.success) {
      return err(new ExternalServiceError("Git", "Concurrent workspace fetch failed", f.error));
    }
  }

  const landed: string[] = [];
  const conflicted: string[] = [];
  const mergeStart = Date.now();
  for (let i = 0; i < workspaces.length; i++) {
    const ws = workspaces[i];
    if (!ws) continue;
    const tipResult = await fromPromise(
      git.resolveRef({ fs, dir, ref: `refs/remotes/ws${i}/main` }),
    );
    if (!tipResult.success) {
      conflicted.push(ws.changeId);
      continue;
    }
    const mergeResult = await fromPromise(
      git.merge({
        fs,
        dir,
        ours: "main",
        theirs: tipResult.data,
        author: SYSTEM_AUTHOR,
        message: `Merge change ${ws.changeId}`,
      }),
    );
    if (mergeResult.success) {
      landed.push(ws.changeId);
    } else {
      conflicted.push(ws.changeId);
    }
  }
  const mergeMs = Date.now() - mergeStart;

  const headResult = await fromPromise(git.resolveRef({ fs, dir, ref: "main" }));
  if (!headResult.success) {
    return err(
      new ExternalServiceError("Git", "Failed to resolve head after merges", headResult.error),
    );
  }

  const pushStart = Date.now();
  const pushResult = await fromPromise(
    withTimeout(
      git.push({ fs, dir, http, url: projectRemote, ref: "main", onAuth: makeAuth(projectToken) }),
      MERGE_FETCH_TIMEOUT_MS,
      "batchMergeWorkspaces: git.push",
    ),
  );
  const pushMs = Date.now() - pushStart;
  if (!pushResult.success) {
    return err(new ExternalServiceError("Git", "Batch push failed", pushResult.error));
  }

  return ok({
    commit: headResult.data,
    landed,
    conflicted,
    timings: { cloneMs, fetchMs, mergeMs, pushMs, totalMs: Date.now() - startedAt },
  });
}

/**
 * One object's loose-object ("wrapped") bytes, `<type> <len>\0<content>`: the
 * bytes its oid is the SHA-1 of, and what placeLooseObject expects.
 *
 * isomorphic-git answers an object read from a packfile in the `content`
 * format even when `wrapped` is asked for (its docs say so), and every clone
 * stores what it fetched as a packfile. Taking `object` as it comes therefore
 * yields the bare content for any cloned object, which hashes to a different
 * oid and cannot be placed back (SI-389). This wraps the content when that
 * happens.
 */
export async function readWrappedObject(fs: NodeFS, dir: string, oid: string): Promise<Uint8Array> {
  const read = await git.readObject({ fs, dir, oid, format: "wrapped" });
  const bytes = read.object as Uint8Array;
  if (read.format === "wrapped") return bytes;
  if (read.format !== "content") {
    throw new Error(`Object ${oid} came back as ${read.format}, not wrapped or content`);
  }
  const header = new TextEncoder().encode(`${read.type} ${bytes.byteLength}\0`);
  const out = new Uint8Array(header.byteLength + bytes.byteLength);
  out.set(header, 0);
  out.set(bytes, header.byteLength);
  return out;
}

/**
 * Collect every object reachable from a tree (the tree, its subtrees, and the
 * blobs) as loose-object ("wrapped") bytes — the inverse of placeLooseObject, used
 * to stage a workspace's tip tree to R2 so the merge needs no fork fetch. Returns
 * `[{oid, bytes}]` where bytes are `<type> <len>\0<content>` (oid = git SHA-1).
 */
export async function extractTreeObjects(
  fs: NodeFS,
  dir: string,
  treeOid: string,
): Promise<{ oid: string; bytes: Uint8Array }[]> {
  const out: { oid: string; bytes: Uint8Array }[] = [];
  const seen = new Set<string>();

  const wrapped = (oid: string): Promise<Uint8Array> => readWrappedObject(fs, dir, oid);

  const visit = async (oid: string): Promise<void> => {
    if (seen.has(oid)) return;
    seen.add(oid);
    out.push({ oid, bytes: await wrapped(oid) });
    const tree = await git.readTree({ fs, dir, oid });
    for (const entry of tree.tree) {
      if (entry.type === "tree") {
        await visit(entry.oid);
      } else if (entry.type === "blob" && !seen.has(entry.oid)) {
        seen.add(entry.oid);
        out.push({ oid: entry.oid, bytes: await wrapped(entry.oid) });
      }
    }
  };

  await visit(treeOid);
  return out;
}

export interface StagedMergeResult {
  commit: string;
  landed: string[];
  conflicted: string[];
  timings: { cloneMs: number; loadMs: number; mergeMs: number; pushMs: number; totalMs: number };
}

/**
 * Real-flow R2 path (ADR 004 Task 1c): clone the project ONCE, let `loadStaged`
 * place the batch's staged objects into the warm FS (the caller reads them from
 * R2 — the read side that avoids the connection-capped fork fetch), then
 * sequentially 3-way merge each staged commit onto main, then ONE push. Measures
 * whether the R2-fed real flow clears the throughput target.
 */
export async function mergeStagedCommits(
  projectRemote: string,
  projectToken: string,
  commitOids: string[],
  loadStaged: (fs: NodeFS, gitdir: string) => Promise<void>,
  logger: Logger,
): Promise<Result<StagedMergeResult, AppError>> {
  const startedAt = Date.now();
  const cloneStart = Date.now();
  const cloneResult = await cloneRepo(projectRemote, projectToken, logger);
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;
  const cloneMs = Date.now() - cloneStart;

  const loadStart = Date.now();
  const loaded = await fromPromise(loadStaged(fs, `${dir === "/" ? "" : dir}/.git`));
  if (!loaded.success) {
    return err(new ExternalServiceError("Git", "Failed to load staged objects", loaded.error));
  }
  const loadMs = Date.now() - loadStart;

  const landed: string[] = [];
  const conflicted: string[] = [];
  const mergeStart = Date.now();
  for (const oid of commitOids) {
    const merged = await fromPromise(
      git.merge({
        fs,
        dir,
        ours: "main",
        theirs: oid,
        author: SYSTEM_AUTHOR,
        message: `merge ${oid.slice(0, 7)}`,
      }),
    );
    if (!merged.success) {
      conflicted.push(oid);
      continue;
    }
    const checkout = await fromPromise(git.checkout({ fs, dir, ref: "main" }));
    if (!checkout.success) {
      return err(
        new ExternalServiceError("Git", "Failed to checkout main after merge", checkout.error),
      );
    }
    landed.push(oid);
  }
  const mergeMs = Date.now() - mergeStart;

  const headResult = await fromPromise(git.resolveRef({ fs, dir, ref: "main" }));
  if (!headResult.success) {
    return err(new ExternalServiceError("Git", "Failed to resolve head", headResult.error));
  }
  const pushStart = Date.now();
  const pushResult = await fromPromise(
    withTimeout(
      git.push({ fs, dir, http, url: projectRemote, ref: "main", onAuth: makeAuth(projectToken) }),
      MERGE_FETCH_TIMEOUT_MS,
      "mergeStagedCommits: git.push",
    ),
  );
  const pushMs = Date.now() - pushStart;
  if (!pushResult.success) {
    return err(new ExternalServiceError("Git", "Staged batch push failed", pushResult.error));
  }

  return ok({
    commit: headResult.data,
    landed,
    conflicted,
    timings: { cloneMs, loadMs, mergeMs, pushMs, totalMs: Date.now() - startedAt },
  });
}

const TREE_OID_HEX_LEN = 40;

/**
 * Stage a workspace's tip TREE to R2 (ADR 004 Task 3): one value =
 * `[40-byte tipTreeOid][packed tree objects]`. Recomputed on every commit. The
 * caller stores it under both the latest-tip key (overwritten per commit) and a
 * sha-keyed copy (`stagedTreeShaKey`, #124) so the merge can consume the
 * tree of the EVALUATED commit even if the workspace was re-pushed since.
 */
export async function stageWorkspaceTree(
  bucket: R2Bucket,
  key: string,
  fs: NodeFS,
  dir: string,
  commitSha: string,
  logger: Logger,
): Promise<Result<{ treeOid: string; objectCount: number; value: Uint8Array }, AppError>> {
  const commit = await fromPromise(git.readCommit({ fs, dir, oid: commitSha }));
  if (!commit.success) {
    return err(new ExternalServiceError("Git", "Failed to read commit for staging", commit.error));
  }
  const treeOid = commit.data.commit.tree;
  const extracted = await fromPromise(extractTreeObjects(fs, dir, treeOid));
  if (!extracted.success) {
    return err(new ExternalServiceError("Git", "Failed to extract tree objects", extracted.error));
  }
  const objects = extracted.data;
  const pack = packObjects(objects);
  const header = new TextEncoder().encode(treeOid);
  const value = new Uint8Array(header.length + pack.length);
  value.set(header);
  value.set(pack, header.length);
  const put = await fromPromise(bucket.put(key, value));
  if (!put.success) {
    logger.error(
      "Failed to stage workspace tree",
      put.error instanceof Error ? put.error : undefined,
    );
    return err(new AppError("Failed to stage workspace tree", "STORAGE_ERROR", 500));
  }
  return ok({ treeOid, objectCount: objects.length, value });
}

export interface StagedTree {
  treeOid: string;
  objects: { oid: string; bytes: Uint8Array }[];
}

/** Parse the `[40-byte tipTreeOid][packed objects]` staged-tree value. */
export function parseStagedTree(value: Uint8Array): StagedTree {
  // Fail fast at the parser boundary on a truncated/corrupt payload (40-byte oid
  // header + at least the 4-byte pack count) rather than deeper in object unpacking.
  if (value.byteLength < TREE_OID_HEX_LEN + 4) {
    throw new Error("Invalid staged tree: truncated header");
  }
  const treeOid = new TextDecoder().decode(value.subarray(0, TREE_OID_HEX_LEN));
  if (!/^[0-9a-f]{40}$/i.test(treeOid)) {
    throw new Error("Invalid staged tree: malformed tree oid");
  }
  const objects = unpackObjects(value.subarray(TREE_OID_HEX_LEN));
  return { treeOid, objects };
}

/** R2 key of the latest-tip staged tree for a workspace (overwritten per commit). */
export function stagedTreeKey(projectId: string, workspace: string): string {
  return `repos/${projectId}/ws/${workspace}`;
}

/**
 * R2 prefix every sha-keyed staged-tree copy lives under, and the only thing
 * under it. A bucket lifecycle rule on this prefix expires the copies (#262;
 * docs/runbooks/staged-tree-retention.md). R2 rules match a leading prefix, so
 * the copies must not sit under `repos/`, beside objects that must never expire.
 */
export const STAGED_TREE_SHA_PREFIX = "staged-sha/";

/** #124: sha-keyed staged-tree copy — immutable per workspace commit, so the
 * merge can read the EVALUATED commit's tree after a re-push overwrote the
 * latest-tip key. Disposable: a missing copy sends the merge down the git path,
 * which merges the same pinned sha, so expiring one costs speed, not
 * correctness. Merges delete their own copy; the lifecycle rule reclaims the
 * rest (rejected changes, intermediate commits, abandoned workspaces). */
export function stagedTreeShaKey(projectId: string, workspace: string, sha: string): string {
  return `${STAGED_TREE_SHA_PREFIX}${projectId}/${workspace}/${sha}`;
}

/**
 * Delete the staged trees a project, or one of its workspaces, left in the
 * `REPO_OBJECTS` bucket (SI-186): the latest-tip tree, the sha-keyed copies, and
 * copies under the old `repos/<projectId>/ws/<workspace>/sha/` keys. Merges
 * delete their own; this covers a deleted project or workspace, whose trees
 * would otherwise stay (the lifecycle rule only reaches `staged-sha/`, and only
 * where an operator added it). Every prefix ends in `/`, so `proj_1` never
 * matches `proj_10` and workspace `a` never matches `a-b`.
 *
 * Throws when R2 fails; callers decide whether that is a residual.
 *
 * @returns How many objects were deleted
 */
export async function deleteStagedTrees(
  bucket: R2Bucket,
  projectId: string,
  workspace?: string,
): Promise<number> {
  const prefixes =
    workspace === undefined
      ? [`repos/${projectId}/`, `${STAGED_TREE_SHA_PREFIX}${projectId}/`]
      : [
          `${stagedTreeKey(projectId, workspace)}/`,
          `${STAGED_TREE_SHA_PREFIX}${projectId}/${workspace}/`,
        ];
  // Each pass lists every key before deleting any, so a cursor never has to
  // survive the deletes of its own page. A tree staged by a commit still in
  // flight can land after a pass has listed, so the passes repeat until one
  // finds nothing (at most three; a tree still arriving after that is left
  // to the bucket's lifecycle rule).
  if (workspace !== undefined) await bucket.delete(stagedTreeKey(projectId, workspace));
  let deleted = 0;
  for (let pass = 0; pass < 3; pass++) {
    const keys: string[] = [];
    for (const prefix of prefixes) {
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) });
        for (const object of page.objects) keys.push(object.key);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);
    }
    if (keys.length === 0) break;
    for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
    deleted += keys.length;
  }
  return deleted;
}

/** Load a workspace's staged tip tree from R2 (see stageWorkspaceTree). */
export async function loadStagedTree(bucket: R2Bucket, key: string): Promise<StagedTree | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  return parseStagedTree(new Uint8Array(await obj.arrayBuffer()));
}

export interface StagedTreeItem {
  changeId: string;
  baseSha: string;
  staged: StagedTree;
  /** #124: tree oid the change was evaluated against. When set, the synthetic
   * commit is only built and merged if the staged tree matches — validating at
   * the merge layer that what lands is exactly the evaluated content. */
  expectedTreeOid?: string;
}

export interface StagedItemResult {
  changeId: string;
  merged: boolean;
  commit?: string;
  /** Why the item did not merge (validation failure vs plain conflict). */
  reason?: string;
}

/** Reason reported when a staged tree fails the evaluated-tree validation. */
export const STALE_STAGED_TREE_REASON =
  "Workspace changed since evaluation: staged tree does not match the evaluated revision";

/**
 * Group-commit batch over R2-staged workspace trees (ADR 004 Task 5): operates on
 * a caller-provided WARM fs/dir (clone reused across batches), placing each item's
 * staged objects, synthesizing a commit
 * `{tree: tipTree, parent: baseSha}`, and 3-way `git.merge` it onto the head —
 * checkpoint/restore the FS around each so a conflict can't dirty the next — then
 * ONE push. Per-item result (merged | conflicted); a clone/push failure throws
 * (the coordinator rejects the whole batch).
 */
export async function batchMergeStagedTrees(
  fs: NodeFS,
  dir: string,
  projectRemote: string,
  projectToken: string,
  items: StagedTreeItem[],
  _logger: Logger,
  branch = "main",
): Promise<Result<StagedItemResult[], AppError>> {
  const gitdir = `${dir === "/" ? "" : dir}/.git`;

  // #124 validation (O(1) per item — a string compare): a staged tree that does
  // not match the tree the change was evaluated against must not be synthesized
  // into a commit, let alone merged. Sha-keyed staging makes this a corruption
  // guard rather than a common path.
  const eligible = items.map(
    (item) => item.expectedTreeOid === undefined || item.staged.treeOid === item.expectedTreeOid,
  );

  // Phase 1 (off the merge critical path): place every item's objects, then build
  // the synthetic commits. The synth SHA-1 (`commitObject`) is async crypto with real
  // per-call overhead — running them sequentially inside the merge loop was the
  // dominant cost; `Promise.all` lets the crypto overlap. (Placement stays sequential:
  // concurrent writes race on MemoryFS object-dir creation.)
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !eligible[i]) continue;
    for (const o of item.staged.objects) await placeLooseObject(fs, gitdir, o.oid, o.bytes);
  }
  const synths = await Promise.all(
    items.map((item, i) =>
      eligible[i]
        ? commitObject({
            tree: item.staged.treeOid,
            parents: [item.baseSha],
            message: `change ${item.changeId}`,
            timestamp: Math.floor(Date.now() / 1000),
          })
        : Promise.resolve(null),
    ),
  );
  for (const synth of synths) {
    if (synth) await placeLooseObject(fs, gitdir, synth.oid, synth.bytes);
  }

  // Phase 2: serial merge loop (the ref advance must be serialized). Checkpoint/
  // restore around each so a conflict can't dirty the next.
  const results: StagedItemResult[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    if (!eligible[i]) {
      results.push({ changeId: item.changeId, merged: false, reason: STALE_STAGED_TREE_REASON });
      continue;
    }
    const synthOid = synths[i]?.oid;
    if (!synthOid) continue;
    const checkpoint = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
    if (!checkpoint.success) {
      results.push({ changeId: item.changeId, merged: false });
      continue;
    }
    const attempt = await fromPromise(
      (async () => {
        const merged = await git.merge({
          fs,
          dir,
          ours: branch,
          theirs: synthOid,
          author: SYSTEM_AUTHOR,
          message: `Merge change ${item.changeId}`,
        });
        await git.checkout({ fs, dir, ref: branch });
        // git.merge omits `oid` when already up to date (the change's tree is already
        // in the default branch) — that's a successful no-op merge, not a conflict.
        // Fall back to the current head so it's reported merged.
        return merged.oid ?? (await git.resolveRef({ fs, dir, ref: branch }));
      })(),
    );
    if (attempt.success && attempt.data) {
      results.push({ changeId: item.changeId, merged: true, commit: attempt.data });
    } else {
      // Conflict/error: restore main to the checkpoint so the next merge is clean.
      // If restoration itself fails the FS is corrupt — abort the whole batch
      // rather than merge subsequent items against a dirty state.
      const restoreRef = await fromPromise(
        git.writeRef({ fs, dir, ref: branch, value: checkpoint.data, force: true }),
      );
      if (!restoreRef.success) {
        return err(
          new ExternalServiceError("Git", "Failed to restore ref after conflict", restoreRef.error),
        );
      }
      const restoreCheckout = await fromPromise(git.checkout({ fs, dir, ref: branch }));
      if (!restoreCheckout.success) {
        return err(
          new ExternalServiceError(
            "Git",
            "Failed to checkout after conflict restore",
            restoreCheckout.error,
          ),
        );
      }
      results.push({ changeId: item.changeId, merged: false });
    }
  }

  if (results.some((r) => r.merged)) {
    const pushResult = await fromPromise(
      withTimeout(
        git.push({
          fs,
          dir,
          http,
          url: projectRemote,
          ref: branch,
          onAuth: makeAuth(projectToken),
        }),
        MERGE_FETCH_TIMEOUT_MS,
        "batchMergeStagedTrees: git.push",
      ),
    );
    if (!pushResult.success) {
      return err(new ExternalServiceError("Git", "Batch push failed", pushResult.error));
    }
  }
  return ok(results);
}

/**
 * Removes a real directory subtree, leaf-first.
 *
 * The `lstat` gate is load-bearing, not a fast path. `MemoryFS.readdir` happens
 * to report ENOTDIR for a symlink, but node's own `readdir` FOLLOWS a directory
 * symlink — and `squashMerge` takes the `NodeFS` interface, not `MemoryFS`.
 * Recursing on `readdir` alone would therefore walk into a link's target and
 * delete files that were never part of this merge. Checking the entry first and
 * descending only into real directories leaves any symlink for the caller to
 * unlink, whichever implementation is behind the interface.
 */
async function removeSubtree(fs: NodeFS, full: string): Promise<void> {
  let stat: { isDirectory(): boolean };
  try {
    stat = await fs.promises.lstat(full);
  } catch {
    return; // absent
  }
  if (!stat.isDirectory()) return; // file or symlink: the caller's unlink handles it

  let entries: string[];
  try {
    entries = await fs.promises.readdir(full);
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = `${full}/${entry}`;
    await removeSubtree(fs, child);
    await fs.promises.unlink(child).catch(() => {});
  }
  await fs.promises.rmdir(full).catch(() => {});
}

/**
 * Clears anything whose *path shape* conflicts with what is about to be written.
 *
 * Two transitions corrupt the worktree if the old shape is left in place, and
 * neither is caught by unlinking the target path alone:
 *
 * - A symlink at an ANCESTOR silently redirects the write. With `lib` a symlink
 *   to `real/`, writing `lib/file.ts` lands at `real/file.ts` — verified
 *   against MemoryFS, which resolves the link during the write. The merge then
 *   reports success having written to the wrong path.
 * - Replacing a directory with a symlink leaves the directory's children behind.
 *   MemoryFS's `unlink` succeeds on a directory without removing descendants, so
 *   `lib/a.ts` stays readable *through* the new `lib` symlink.
 *
 * Ancestors are probed with `lstat` and removed unless they are directories.
 * The `NodeFS` shape has no `isSymbolicLink()`, but it does not need one here:
 * a plain file blocks a descendant write exactly as a symlink redirects it, so
 * "not a directory" is the whole test. `readlink` would be the narrower probe
 * and misses the file case entirely -- it throws EINVAL there.
 */
async function clearConflictingPathShape(
  fs: NodeFS,
  projectDir: string,
  path: string,
): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const ancestor = `${projectDir}/${parts.slice(0, i).join("/")}`;
    let stat: { isDirectory(): boolean };
    try {
      stat = await fs.promises.lstat(ancestor);
    } catch {
      continue; // absent: the write creates it
    }
    // Anything that is not a directory blocks a descendant write. `lstat`
    // catches files and symlinks alike and does not follow links; probing with
    // `readlink` would miss a plain file, which fails the write with ENOTDIR
    // just as surely as a symlink redirects it.
    if (stat.isDirectory()) continue;
    await fs.promises.unlink(ancestor).catch(() => {});
  }
  await removeSubtree(fs, `${projectDir}/${path}`);
}

/** Exported for tests (the workdir copy must preserve file modes and symlinks). */
export async function squashMerge(
  projectFs: NodeFS,
  projectDir: string,
  workspaceSha: string,
  projectRemote: string,
  projectToken: string,
  author: Author,
  logger: Logger,
  branch = "main",
  /** See {@link MergeWorkspaceOptions.messageTrailers}. */
  messageTrailers: string[] = [],
): Promise<Result<string, AppError>> {
  logger.debug("Performing squash merge", { projectRemote, workspaceSha });

  const workspaceFilesResult = await listFilesAtCommit(projectFs, workspaceSha, logger);
  if (!workspaceFilesResult.success) return err(workspaceFilesResult.error);

  const projectFilesResult = await listFilesAtCommit(projectFs, branch, logger);
  if (!projectFilesResult.success) return err(projectFilesResult.error);

  const workspaceFiles = workspaceFilesResult.data;
  const projectFiles = projectFilesResult.data;
  const workspaceMap = new Map(workspaceFiles.map(([path, oid]) => [path, oid]));
  const projectMap = new Map(projectFiles.map(([path, oid, mode]) => [path, { oid, mode }]));

  // Compare oid AND mode so a mode-only change (chmod +x, file<->symlink) is
  // carried over — the blob oid alone is identical in that case.
  const changed = workspaceFiles.filter(([path, hash, mode]) => {
    const projectEntry = projectMap.get(path);
    return projectEntry?.oid !== hash || projectEntry?.mode !== mode;
  });
  const deleted = projectFiles.filter(([path]) => !workspaceMap.has(path));
  // Every directory the workspace tree needs. A project path that is now one of
  // these is not really deleted -- its *shape* changed. `lib` as a symlink in
  // the project and `lib/file.ts` in the workspace makes `lib` look deleted,
  // but writing the file recreates `lib` as a real directory, and unlinking it
  // afterwards would either fail with EISDIR or destroy what was just written.
  const workspaceDirs = new Set<string>();
  for (const [path] of workspaceFiles) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) workspaceDirs.add(parts.slice(0, i).join("/"));
  }

  for (const [path, , mode] of changed) {
    const blobResult = await fromPromise(
      git.readBlob({ fs: projectFs, dir: DIR, oid: workspaceSha, filepath: path }),
    );
    if (!blobResult.success) {
      logger.error("Failed to read file at commit", blobResult.error, { workspaceSha, path });
      return err(
        new ExternalServiceError(
          "Git",
          `Failed to read file: ${path} at commit: ${workspaceSha}`,
          blobResult.error,
        ),
      );
    }
    const blob = blobResult.data.blob;

    const fullPath = `${projectDir}/${path}`;
    try {
      // Drop whatever is at the path first so file<->symlink transitions and
      // stale exec bits can't leak through the overwrite. The shape clear has
      // to come first: unlinking `fullPath` cannot fix a symlink ancestor that
      // would redirect the write, nor a directory whose children outlive it.
      await clearConflictingPathShape(projectFs, projectDir, path);
      await projectFs.promises.unlink(fullPath).catch(() => {});
      if (mode === MODE_SYMLINK) {
        await projectFs.promises.symlink(new TextDecoder().decode(blob), fullPath);
      } else {
        await projectFs.promises.writeFile(fullPath, blob, { mode });
      }
    } catch (error) {
      const appError = error instanceof Error ? error : new Error(String(error));
      logger.error("Failed to write file during squash merge", appError, { path, projectRemote });
      return err(new AppError(`Failed to write file: ${path}`, "FS_ERROR", 500));
    }

    const addResult = await fromPromise(
      git.add({ fs: projectFs, dir: projectDir, filepath: path }),
    );
    if (!addResult.success) {
      logger.error("Failed to stage file during squash merge", addResult.error, {
        path,
        projectRemote,
      });
      return err(new ExternalServiceError("Git", `Failed to stage file: ${path}`, addResult.error));
    }
  }

  for (const [path] of deleted) {
    // The worktree removal is conditional; the index removal below never is.
    // Whatever happened on disk, the entry has to leave the index or the squash
    // tree keeps a path the workspace does not have.
    //
    // Skip the unlink when the path -- or any ancestor of it -- is something
    // the workspace now owns, because the entry no longer means what the
    // project tree said it meant.
    //
    // Defensive rather than a fix for a reproducible bug: `MemoryFS.unlink`
    // resolves paths literally and does not follow a symlink ancestor, so with
    // `lib` replaced by a link, removing `lib/old.ts` returns ENOENT and leaves
    // the link target alone (verified). `squashMerge` takes the `NodeFS`
    // interface though, and node's own `fs` *does* traverse -- there the same
    // unlink would delete a same-named file inside the target that was never
    // part of this merge. The guard costs nothing and removes that dependency
    // on which implementation is behind the interface.
    const supersededByWorkspace =
      workspaceDirs.has(path) ||
      path
        .split("/")
        .slice(0, -1)
        .some((_, i, all) => workspaceMap.has(all.slice(0, i + 1).join("/")));
    if (!supersededByWorkspace) {
      try {
        await projectFs.promises.unlink(`${projectDir}/${path}`);
      } catch (error) {
        // Already gone is the desired end state, not a failure:
        // `clearConflictingPathShape` above may have removed this path while
        // making room for a changed one.
        if (!(error instanceof AppError && error.code === "ENOENT")) {
          const appError = error instanceof Error ? error : new Error(String(error));
          logger.error("Failed to unlink file during squash merge", appError, {
            path,
            projectRemote,
          });
          return err(new AppError(`Failed to unlink file: ${path}`, "FS_ERROR", 500));
        }
      }
    }

    const removeResult = await fromPromise(
      git.remove({ fs: projectFs, dir: projectDir, filepath: path }),
    );
    if (!removeResult.success) {
      logger.error("Failed to remove file during squash merge", removeResult.error, {
        path,
        projectRemote,
      });
      return err(
        new ExternalServiceError("Git", `Failed to remove file: ${path}`, removeResult.error),
      );
    }
  }

  const changeCount = changed.length + deleted.length;
  if (changeCount === 0) {
    const resolveResult = await fromPromise(
      git.resolveRef({ fs: projectFs, dir: projectDir, ref: branch }),
    );
    if (!resolveResult.success) {
      logger.error("Failed to resolve default-branch ref", resolveResult.error, { projectRemote });
      return err(
        new ExternalServiceError(
          "Git",
          "Failed to resolve default-branch ref",
          resolveResult.error,
        ),
      );
    }
    return ok(resolveResult.data);
  }

  const commitResult = await fromPromise(
    git.commit({
      fs: projectFs,
      dir: projectDir,
      message: [
        `Squash merge workspace (${changeCount} file${changeCount === 1 ? "" : "s"} changed)`,
        ...(messageTrailers.length > 0 ? ["", ...messageTrailers] : []),
      ].join("\n"),
      author,
    }),
  );
  if (!commitResult.success) {
    logger.error("Failed to commit squash merge", commitResult.error, { projectRemote });
    return err(
      new ExternalServiceError("Git", "Failed to commit squash merge", commitResult.error),
    );
  }

  const pushResult = await fromPromise(
    withTimeout(
      git.push({
        fs: projectFs,
        dir: projectDir,
        http,
        url: projectRemote,
        ref: branch,
        onAuth: makeAuth(projectToken),
      }),
      MERGE_FETCH_TIMEOUT_MS,
      "squashMerge: git.push",
    ),
  );
  if (!pushResult.success) {
    logger.error("Failed to push squash merge", pushResult.error, { projectRemote });
    return err(new ExternalServiceError("Git", "Failed to push squash merge", pushResult.error));
  }

  logger.info("Successfully completed squash merge", { projectRemote, sha: commitResult.data });
  return ok(commitResult.data);
}

const MAX_REPO_FILES = 500;
/** Per-file ceiling for a commit. Exported so the workspace route enforces the
 * SAME number this choke point does, instead of a copy that can drift. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

export interface ResolveConflictOpts {
  projectRemote: string;
  projectToken: string;
  workspaceRemote: string;
  workspaceToken: string;
  strategy: "accept-project" | "accept-workspace" | "manual";
  manualResolutions?: { file: string; content: string }[];
  conflictingFiles?: string[];
  /** Default branch shared by the project repo and its workspace fork ("main" if omitted). */
  branch?: string;
  /**
   * The project commit the caller's decision was made against — for `manual`,
   * the base `buildManualResolutionDiff` resolved and the evaluator suite ran
   * on. When set, the clone this function takes must still be at that commit or
   * the resolution is refused with STALE_PROJECT (409).
   *
   * Without it the two clones are independent (#337): the route evaluates the
   * resolution against the tip it saw, and this function commits onto whatever
   * tip its own, later clone sees. A push landing in between moved the base, and
   * because the second clone's HEAD *is* the new tip, the resolution committed
   * cleanly on top of content no evaluator had seen — while the audit record
   * named the evaluated base as the parent. Nothing errored.
   *
   * This is the same pinning the merge path applies with
   * {@link MergeWorkspaceOptions.expectedWorkspaceSha}, from the other side: there
   * the workspace must not have moved, here the project must not have.
   */
  expectedBaseSha?: string;
}

/**
 * Assert an already-cloned project repo is still at `expectedBaseSha` (#337).
 *
 * A no-op when the caller passed no expectation, so an unpinned call keeps its
 * previous behavior rather than starting to fail. A tip that cannot be resolved
 * is an error, never a pass: "we could not tell" must not read as "it matches".
 */
async function assertExpectedBase(
  fs: NodeFS,
  dir: string,
  branch: string,
  expectedBaseSha: string | undefined,
  logger: Logger,
  context: { projectRemote: string },
): Promise<Result<void, AppError>> {
  if (expectedBaseSha === undefined) return ok(undefined);

  // Both refs, because they answer different halves of "the evaluated base is
  // what this resolution builds on": `HEAD` is the parent `git.commit` will
  // record, and `branch` is the ref `git.push` will advance. A `cloneRepo` with
  // `ref: branch` leaves them equal, so under current behavior this is one
  // assertion made twice — but it is the invariant the pin actually needs, and
  // stating it here means a future change to how the clone checks out cannot
  // quietly narrow the guarantee to the ref that happens to still match.
  for (const ref of ["HEAD", branch]) {
    const tipResult = await fromPromise(git.resolveRef({ fs, dir, ref }));
    if (!tipResult.success) {
      logger.error("Failed to resolve project tip for base pin", tipResult.error, {
        ...context,
        ref,
      });
      return err(
        new AppError(
          "Failed to resolve the project's current revision to verify the evaluated base",
          "GIT_ERROR",
          500,
        ),
      );
    }

    if (tipResult.data !== expectedBaseSha) {
      logger.warn("Project moved since the resolution was evaluated; refusing to commit", {
        ...context,
        ref,
        expected: expectedBaseSha,
        actual: tipResult.data,
      });
      return err(
        new AppError(
          "Project changed since this resolution was evaluated: re-resolve against the current revision",
          "STALE_PROJECT",
          409,
        ),
      );
    }
  }

  return ok(undefined);
}

/**
 * Resolve a merge conflict by applying a strategy and producing a new commit.
 * Returns { commitSha } on success, or a structured error — never throws.
 *
 * `manual` content is gated before it gets here (the route runs the evaluator
 * suite and merge protection on it), so that strategy accepts
 * {@link ResolveConflictOpts.expectedBaseSha} and fails closed when the project
 * has moved past the evaluated base. The `accept-*` strategies re-stage content
 * that is already committed on one side and are not evaluated, so they take no
 * pin.
 */
export async function resolveConflict(
  opts: ResolveConflictOpts,
  logger: Logger,
): Promise<Result<{ commitSha: string }, AppError>> {
  const { projectRemote, projectToken, workspaceRemote, workspaceToken, strategy } = opts;
  const branch = opts.branch ?? "main";

  logger.info("Resolving conflict", { strategy, projectRemote });

  if (strategy === "manual") {
    const resolutions = opts.manualResolutions ?? [];
    if (resolutions.length === 0) {
      return err(
        new AppError("manual strategy requires at least one resolution", "INVALID_INPUT", 400),
      );
    }

    // Validate paths: no traversal out of the clone (segment-based, so a
    // trailing `..` counts too) and nothing inside its .git directory.
    for (const { file } of resolutions) {
      if (isTraversalPath(file) || isGitDirPath(file)) {
        return err(
          new AppError(
            `Invalid file path: ${file} — path traversal is not allowed`,
            "INVALID_INPUT",
            422,
          ),
        );
      }
    }

    // Validate content sizes
    for (const { file, content } of resolutions) {
      if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
        return err(
          new AppError(`File ${file} exceeds maximum size of 10 MB`, "INVALID_INPUT", 422),
        );
      }
    }

    const cloneResult = await cloneRepo(projectRemote, projectToken, logger, {
      ref: branch,
    });
    if (!cloneResult.success) return err(cloneResult.error);
    const { fs, dir } = cloneResult.data;

    // #337: refuse to commit onto a base the caller did not evaluate. Checked
    // before anything else this clone is used for, so a moved project costs one
    // clone rather than a full file-count read.
    //
    // This is the whole window: the commit below is parented on this clone's
    // tip, so once it matches, a push that lands afterwards is rejected by the
    // non-fast-forward push rather than silently reparented.
    const pinResult = await assertExpectedBase(fs, dir, branch, opts.expectedBaseSha, logger, {
      projectRemote,
    });
    if (!pinResult.success) return err(pinResult.error);

    // Guard: total file count
    const filesResult = await listFilesAtCommit(fs, branch, logger);
    if (!filesResult.success) return err(filesResult.error);
    if (filesResult.data.length > MAX_REPO_FILES) {
      return err(
        new AppError(
          `Repository has ${filesResult.data.length} files (max ${MAX_REPO_FILES})`,
          "INVALID_INPUT",
          422,
        ),
      );
    }

    const fileMap: Record<string, string> = {};
    for (const { file, content } of resolutions) {
      fileMap[file] = content;
    }

    const commitResult = await commitAndPush(
      fs,
      dir,
      projectRemote,
      projectToken,
      fileMap,
      "Resolved merge conflict manually",
      logger,
      SYSTEM_AUTHOR,
      branch,
    );
    // The pin above proved the clone was at the evaluated base; this push is
    // where a project that moved in between surfaces, since the commit's parent
    // is that base and the remote will refuse a non-fast-forward. Reported as
    // the same STALE_PROJECT the pin itself raises (#337).
    if (!commitResult.success) {
      return mapPushError(commitResult.error, opts.expectedBaseSha !== undefined);
    }
    return ok({ commitSha: commitResult.data });
  }

  if (strategy === "accept-project") {
    const cloneResult = await cloneRepo(projectRemote, projectToken, logger, {
      ref: branch,
    });
    if (!cloneResult.success) return err(cloneResult.error);
    const { fs, dir } = cloneResult.data;

    // Guard: total file count
    const filesResult = await listFilesAtCommit(fs, branch, logger);
    if (!filesResult.success) return err(filesResult.error);
    if (filesResult.data.length > MAX_REPO_FILES) {
      return err(
        new AppError(
          `Repository has ${filesResult.data.length} files (max ${MAX_REPO_FILES})`,
          "INVALID_INPUT",
          422,
        ),
      );
    }

    // Re-stage conflicting files at their current (project) versions to produce a resolution commit
    const conflicting = opts.conflictingFiles ?? [];
    const fileMap: Record<string, string> = {};
    for (const filePath of conflicting) {
      try {
        const content = await fs.promises.readFile(
          dir === "/" ? `/${filePath}` : `${dir}/${filePath}`,
          { encoding: "utf8" },
        );
        fileMap[filePath] =
          typeof content === "string" ? content : new TextDecoder().decode(content);
      } catch {
        // File may not exist on project side; skip
      }
    }

    if (Object.keys(fileMap).length === 0) {
      // No conflicting files to re-stage — resolve HEAD as the "commit"
      const refResult = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
      if (!refResult.success) return err(new AppError("Failed to resolve HEAD", "GIT_ERROR", 500));
      return ok({ commitSha: refResult.data });
    }

    const commitResult = await commitAndPush(
      fs,
      dir,
      projectRemote,
      projectToken,
      fileMap,
      "Resolved merge conflict: accepted project changes",
      logger,
      SYSTEM_AUTHOR,
      branch,
    );
    if (!commitResult.success) return mapPushError(commitResult.error);
    return ok({ commitSha: commitResult.data });
  }

  if (strategy === "accept-workspace") {
    const projectClone = await cloneRepo(projectRemote, projectToken, logger, {
      ref: branch,
    });
    if (!projectClone.success) return err(projectClone.error);
    const { fs: projectFs, dir: projectDir } = projectClone.data;

    // Guard: total file count in project
    const filesResult = await listFilesAtCommit(projectFs, branch, logger);
    if (!filesResult.success) return err(filesResult.error);
    if (filesResult.data.length > MAX_REPO_FILES) {
      return err(
        new AppError(
          `Repository has ${filesResult.data.length} files (max ${MAX_REPO_FILES})`,
          "INVALID_INPUT",
          422,
        ),
      );
    }

    const workspaceClone = await cloneRepo(workspaceRemote, workspaceToken, logger, {
      ref: branch,
    });
    if (!workspaceClone.success) return err(workspaceClone.error);
    const { fs: wsFs, dir: wsDir } = workspaceClone.data;

    const conflicting = opts.conflictingFiles ?? [];
    const filesToApply = conflicting.length > 0 ? conflicting : filesResult.data.map(([p]) => p);

    const fileMap: Record<string, string> = {};
    for (const filePath of filesToApply) {
      try {
        const content = await wsFs.promises.readFile(
          wsDir === "/" ? `/${filePath}` : `${wsDir}/${filePath}`,
          { encoding: "utf8" },
        );
        fileMap[filePath] =
          typeof content === "string" ? content : new TextDecoder().decode(content);
      } catch {
        // File doesn't exist in workspace; skip
      }
    }

    if (Object.keys(fileMap).length === 0) {
      const refResult = await fromPromise(
        git.resolveRef({ fs: projectFs, dir: projectDir, ref: branch }),
      );
      if (!refResult.success) return err(new AppError("Failed to resolve HEAD", "GIT_ERROR", 500));
      return ok({ commitSha: refResult.data });
    }

    const commitResult = await commitAndPush(
      projectFs,
      projectDir,
      projectRemote,
      projectToken,
      fileMap,
      "Resolved merge conflict: accepted workspace changes",
      logger,
      SYSTEM_AUTHOR,
      branch,
    );
    if (!commitResult.success) return mapPushError(commitResult.error);
    return ok({ commitSha: commitResult.data });
  }

  return err(new AppError(`Unknown strategy: ${strategy}`, "INVALID_INPUT", 400));
}

/**
 * Whether a failed push was rejected because the remote ref had moved on —
 * isomorphic-git's `PushRejectedError` with reason `not-fast-forward`, which
 * `commitAndPush` wraps as an ExternalServiceError.
 *
 * Structured data only, never the message text. `git.push` raises that class for
 * every real non-fast-forward, and `resolveConflict` runs in the same isolate as
 * its caller, so the cause reaches here with its `code` and `data` intact —
 * matching on wording would add no coverage and could misread an unrelated push
 * failure whose text happens to mention fast-forwards, telling the caller to
 * re-resolve over something a re-resolution cannot fix. Missing a rejection
 * degrades to the 502 this would have returned anyway, which is the safe
 * direction; a false STALE_PROJECT is not.
 *
 * `tag-exists`, the error's other reason, is deliberately not matched: it says
 * nothing about the base.
 */
function isNonFastForwardRejection(error: AppError): boolean {
  const cause = error instanceof ExternalServiceError ? error.cause : undefined;
  if (cause === undefined || (cause as { code?: unknown }).code !== "PushRejectedError") {
    return false;
  }
  return (cause as { data?: { reason?: unknown } }).data?.reason === "not-fast-forward";
}

/**
 * Whether a failed push was refused because the remote would not accept the
 * credential — isomorphic-git's `HttpError` with status 401 or 403, which
 * `commitAndPush` wraps as an ExternalServiceError with the original as its
 * `cause` (SI-371).
 *
 * Structured data only, for the same reason as {@link isNonFastForwardRejection}:
 * `commitAndPush`'s own messages are fixed text that never carries the HTTP
 * status, so matching on wording missed every real credential failure, and it
 * fired on unrelated failures whose text named "401" or "forbidden" (a staging
 * failure for a file called `forbidden.txt`, say). `git.push` raises `HttpError`
 * for any non-200 answer from the remote, including a 401 that survives the
 * single `onAuth` retry, so the status code is the reliable signal.
 */
function isAuthRejection(error: AppError): boolean {
  const cause = error instanceof ExternalServiceError ? error.cause : undefined;
  if (cause === undefined || (cause as { code?: unknown }).code !== "HttpError") {
    return false;
  }
  const status = (cause as { data?: { statusCode?: unknown } }).data?.statusCode;
  return status === 401 || status === 403;
}

/**
 * @param pinned - Whether the caller pinned an expected base (#337). A push
 * rejected as non-fast-forward then means the project moved between the pin
 * check and the push — the same condition, and the same remedy, as a pin that
 * failed outright, so it reports STALE_PROJECT (409) rather than a 502 that
 * reads as "the remote is broken, try again". Without a pin there is no claim
 * about what the base should have been, so the 502 stands.
 */
function mapPushError(error: AppError, pinned = false): Result<never, AppError> {
  // A fixed message: the cause's own text can carry the remote's response
  // body, which is not ours to echo back to the caller.
  if (isAuthRejection(error)) {
    return err(
      new AppError(
        "The project repository refused the push: its access token is expired or lacks write permission",
        "AUTH_ERROR",
        401,
      ),
    );
  }
  if (pinned && isNonFastForwardRejection(error)) {
    return err(
      new AppError(
        "Project changed since this resolution was evaluated: re-resolve against the current revision",
        "STALE_PROJECT",
        409,
      ),
    );
  }
  return err(error);
}

export interface SubmoduleContentReport {
  /** Paths of gitlink (mode 160000 / walk type "commit") tree entries found. */
  gitlinkPaths: string[];
  /** Whether a `.gitmodules` file exists at the repo root. */
  hasGitmodules: boolean;
}

/**
 * Scans commit `ref`'s full tree for submodule-related content Stratum does
 * not support (#258): gitlink entries (the tree-level marker for a submodule
 * pointer) and a `.gitmodules` file (the config git uses to declare them).
 *
 * This walks the TREE OBJECT, not a checked-out working copy. That matters:
 * isomorphic-git's checkout silently ignores a gitlink entry -- it writes
 * nothing to the working tree and raises nothing (see the `mkdir-index`/
 * `commit-tree` cases in its checkout implementation, and MemoryFS's
 * `MODE_GITLINK` override, which only fires for an index write that never
 * happens on checkout). A consumer that walked the checked-out filesystem
 * instead would see an ordinary-looking tree with the submodule quietly
 * missing -- exactly the silent corruption #258 forbids. Reading the tree
 * object directly is the only way to reliably detect a gitlink.
 *
 * Called at every point repo content enters Stratum -- GitHub import, and
 * change creation for both a gated push and the REST API (both go through
 * {@link getDiffBetweenRepos}) -- so an unsupported repo is rejected up front
 * with a clear, structured error instead of partially importing or reaching a
 * server-side merge.
 */
export async function scanForSubmoduleContent(
  fs: NodeFS,
  ref: string,
  logger: Logger,
): Promise<Result<SubmoduleContentReport, AppError>> {
  const gitlinkPaths: string[] = [];
  let hasGitmodules = false;
  const walkResult = await fromPromise(
    git.walk({
      fs,
      dir: DIR,
      trees: [git.TREE({ ref })],
      map: async (filepath, [entry]) => {
        if (!entry) return;
        const type = await entry.type();
        if (type === "commit") {
          gitlinkPaths.push(filepath);
        } else if (type === "blob" && filepath === ".gitmodules") {
          hasGitmodules = true;
        }
      },
    }),
  );
  if (!walkResult.success) {
    logger.error("Failed to scan tree for submodule content", walkResult.error, { ref });
    return err(
      new ExternalServiceError("Git", `Failed to scan tree at commit: ${ref}`, walkResult.error),
    );
  }
  return ok({ gitlinkPaths, hasGitmodules });
}

/** Builds the standard fail-closed error for submodule content found by
 * {@link scanForSubmoduleContent} (#258). */
export function submoduleUnsupportedError(report: SubmoduleContentReport): AppError {
  const found: string[] = [];
  if (report.gitlinkPaths.length > 0) {
    const shown = report.gitlinkPaths.slice(0, 5);
    const rest = report.gitlinkPaths.length - shown.length;
    found.push(
      `gitlink entr${report.gitlinkPaths.length === 1 ? "y" : "ies"} at ${shown.join(", ")}${
        rest > 0 ? `, and ${rest} more` : ""
      }`,
    );
  }
  if (report.hasGitmodules) found.push(".gitmodules");
  return new AppError(
    `Repository uses git submodules (found ${found.join(" and ")}), which Stratum does not support yet. Remove submodules and retry.`,
    "SUBMODULES_UNSUPPORTED",
    422,
    { gitlinkPaths: report.gitlinkPaths, hasGitmodules: report.hasGitmodules },
  );
}

async function listFilesAtCommit(
  fs: NodeFS,
  ref: string,
  logger: Logger,
): Promise<Result<[path: string, oid: string, mode: number][], AppError>> {
  const files: [string, string, number][] = [];
  const walkResult = await fromPromise(
    git.walk({
      fs,
      dir: DIR,
      trees: [git.TREE({ ref })],
      map: async (filepath, [entry]) => {
        if (!entry) return;
        const type = await entry.type();
        if (type === "blob") {
          const oid = await entry.oid();
          const mode = await entry.mode();
          files.push([filepath, oid, mode]);
        } else if (type === "commit") {
          // Gitlink (submodule reference) — MemoryFS has no checked-out submodule
          // behind it (see MemoryStats.mode), so silently omitting it here would
          // let squashMerge's diff miss an added/changed/removed submodule
          // pointer. Fail closed instead of losing it.
          throw new Error(`Gitlink (submodule) entry at "${filepath}" is not supported`);
        }
      },
    }),
  );

  if (!walkResult.success) {
    logger.error("Failed to walk files at commit", walkResult.error, { ref });
    return err(
      new ExternalServiceError("Git", `Failed to list files at commit: ${ref}`, walkResult.error),
    );
  }

  return ok(files);
}

async function readFileAtCommit(
  fs: NodeFS,
  ref: string,
  path: string,
  logger: Logger,
): Promise<Result<string, AppError>> {
  const readResult = await fromPromise(git.readBlob({ fs, dir: DIR, oid: ref, filepath: path }));
  if (!readResult.success) {
    logger.error("Failed to read file at commit", readResult.error, { ref, path });
    return err(
      new ExternalServiceError(
        "Git",
        `Failed to read file: ${path} at commit: ${ref}`,
        readResult.error,
      ),
    );
  }

  return ok(new TextDecoder().decode(readResult.data.blob));
}

/**
 * Is `path` known not to be a file in the tree of commit `oid`?
 *
 * Walks the trees one path segment at a time, so that the only thing read as
 * "absent" is a tree that was read and does not list the next segment (or
 * lists something that is not what the path needs there). isomorphic-git's
 * `NotFoundError` cannot be used for this: it is also what a missing ref or a
 * missing object raises, and those leave the question open.
 *
 * @returns true when the path is absent; false when it could not be
 *   established (a tree or the commit could not be read, or the file is there)
 */
async function fileIsAbsentAtCommit(
  fs: NodeFS,
  dir: string,
  oid: string,
  path: string,
): Promise<boolean> {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return true;
  let treeOid = oid;
  for (const [index, segment] of segments.entries()) {
    const tree = await fromPromise(git.readTree({ fs, dir, oid: treeOid }));
    if (!tree.success) return false;
    const entry = tree.data.tree.find((candidate) => candidate.path === segment);
    if (entry === undefined) return true;
    const last = index === segments.length - 1;
    // A directory where the file should be, or a file where a directory
    // should be: either way there is no file at this path.
    if (last) return entry.type !== "blob";
    if (entry.type !== "tree") return true;
    treeOid = entry.oid;
  }
  return false;
}

/**
 * Read one file's text at the tip of `branch`.
 *
 * A file that is not in the tree is an `FS_ERROR`. Any other failure after
 * the clone is a `GIT_ERROR`, so that callers can tell "absent" from "could
 * not be read".
 */
export async function readFileFromRepo(
  remote: string,
  token: string,
  path: string,
  logger: Logger,
  branch = "main",
): Promise<Result<string, AppError>> {
  logger.debug("Reading file from repo", { remote, path });

  // The tip only, and no checked-out files: one blob is read, straight from the
  // object store. Writing out every file to read one of them made this clone
  // about three times the size in memory (50 MB against 17 MB at peak on an
  // 830-file repository), and it runs in Workers with a fixed memory limit.
  const cloneResult = await cloneRepo(remote, token, logger, {
    ref: branch,
    depth: 1,
    noCheckout: true,
  });
  if (!cloneResult.success) return err(cloneResult.error);

  const { fs, dir } = cloneResult.data;

  const tip = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
  const blob = tip.success
    ? await fromPromise(git.readBlob({ fs, dir, oid: tip.data, filepath: path }))
    : tip;
  if (!blob.success) {
    logger.error(
      "Failed to read file from repo",
      blob.error instanceof Error ? blob.error : undefined,
      {
        remote,
        path,
      },
    );
    // The file is absent only if the trees say so. A ref that did not
    // resolve, or an object that could not be read, leaves that unknown, and
    // a caller that reads config off the base branch must not take "unknown"
    // for "not there": it would drop the gates that file declares.
    const absent = tip.success && (await fileIsAbsentAtCommit(fs, dir, tip.data, path));
    if (!absent) {
      return err(new AppError(`Could not read ${path} from the repository`, "GIT_ERROR", 500));
    }
    return err(new AppError(`Failed to read file: ${path}`, "FS_ERROR", 500));
  }
  // Debug, not info: a line per file view would put every path read into the logs (SI-183).
  logger.debug("Successfully read file from repo", { remote, path });
  return ok(new TextDecoder().decode(blob.data.blob));
}

export async function listFilesInRepo(
  remote: string,
  token: string,
  logger: Logger,
  branch = "main",
): Promise<Result<string[], AppError>> {
  logger.debug("Listing files in repo", { remote });

  const cloneResult = await cloneRepo(remote, token, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);

  const { fs, dir } = cloneResult.data;
  return walkDir(fs, dir, "", logger);
}

/**
 * Read the full working tree (paths → raw bytes) in a single clone. Used by
 * the post-merge smoke check and the sandbox evaluator to populate a sandbox.
 * When `ref` (a commit sha) is given, the tree of that commit is read instead
 * of the clone's HEAD, so callers can pin the exact evaluated commit.
 *
 * The pinned path clones shallow like the unpinned path, then grows the fetch
 * window only as far as needed to reach `ref` — bounded by
 * {@link PINNED_COMMIT_MAX_FETCH_DEPTH} — rather than cloning full history
 * (#246: a repo with a large or deliberately inflated history could otherwise
 * exhaust the Worker isolate before a single commit tree was even read). A
 * ref still not reachable within the bound is an error, never a silent
 * fall-through to evaluating something else.
 *
 * Bytes are returned as-is (no UTF-8 decoding): a repo tree can contain
 * binary files (images, fonts, `.wasm`, compiled fixtures), and `TextDecoder`
 * is lossy for anything that isn't valid UTF-8. Callers decode to text only
 * where text is genuinely needed.
 */
export async function readRepoFiles(
  remote: string,
  token: string,
  logger: Logger,
  ref?: string,
  branch = "main",
): Promise<Result<Map<string, Uint8Array>, AppError>> {
  logger.debug("Reading repo files", { remote, ref });

  const cloneResult = await cloneRepo(remote, token, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  if (ref !== undefined) {
    const deepen: DeepenFetch = async (increment) => {
      const result = await fromPromise(
        withTimeout(
          git.fetch({
            fs,
            http,
            dir,
            remote: "origin",
            ref: branch,
            singleBranch: true,
            depth: increment,
            relative: true,
            onAuth: makeAuth(token),
          }),
          DEEPEN_FETCH_TIMEOUT_MS,
          "readRepoFiles: git.fetch deepen",
        ),
      );
      if (!result.success) {
        logger.error(
          "Failed to deepen repository history while searching for a pinned commit",
          result.error,
          { remote, ref },
        );
        return err(
          new ExternalServiceError("Git", "Failed to deepen repository history", result.error),
        );
      }
      return ok(undefined);
    };

    return readTreeAtCommitWithDeepening(
      fs,
      dir,
      ref,
      branch,
      DEFAULT_SHALLOW_DEPTH,
      PINNED_COMMIT_MAX_FETCH_DEPTH,
      deepen,
      logger,
    );
  }

  const filesResult = await walkDir(fs, dir, "", logger);
  if (!filesResult.success) return err(filesResult.error);

  const contents = new Map<string, Uint8Array>();
  for (const path of filesResult.data) {
    try {
      // No `encoding` option: MemoryFS's readFile returns the raw bytes
      // unmodified when no encoding is requested.
      const raw = await fs.promises.readFile(`/${path}`);
      contents.set(path, typeof raw === "string" ? new TextEncoder().encode(raw) : raw);
    } catch (error) {
      logger.warn("Skipping unreadable file in repo tree", {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return ok(contents);
}

/**
 * Aggregate cap on the bytes {@link readTreeAtCommit} will materialize
 * across one commit's entire tree (#333). `MAX_FILE_BYTES` (10 MB) already
 * bounds any single blob, but that alone doesn't bound the TREE: a commit
 * with many merely-large files (or a churny history among callers that read
 * more than one commit) can still sum to far more than the sandbox
 * evaluator's downstream base64 write boundary (`materializeTree`) can
 * safely hold in the Worker's ~128 MB isolate alongside everything else the
 * request needs. #246 bounded HISTORY depth for this same read path; this
 * bounds tree SIZE — an independent dimension of the same memory-exhaustion
 * concern, since even a single commit at depth 1 can carry an oversized tree.
 *
 * Sized the same as `MAX_GIT_BODY_BYTES` (`src/routes/git-http.ts`) — this
 * codebase's existing precedent for how much raw git content is reasonable
 * to buffer in memory for one operation.
 *
 * Checked DURING the read, as each blob lands, not after the whole tree is
 * already in memory — a check applied only once everything is already
 * materialized would be too late to bound anything, the same reasoning #246
 * already applied to the clone step itself.
 */
const MAX_TREE_READ_BYTES = 50 * 1024 * 1024;

/** Every file (path → raw bytes) in the tree of one commit. Exported for tests. */
export async function readTreeAtCommit(
  fs: NodeFS,
  dir: string,
  commitSha: string,
  logger: Logger,
  /** Overrides {@link MAX_TREE_READ_BYTES} — a parameter (rather than a bare
   * reference to the constant) purely so tests can drive the boundary with a
   * small tree instead of allocating tens of MB of fixture data. */
  maxTotalBytes: number = MAX_TREE_READ_BYTES,
): Promise<Result<Map<string, Uint8Array>, AppError>> {
  const listResult = await fromPromise(git.listFiles({ fs, dir, ref: commitSha }));
  if (!listResult.success) {
    logger.error("Failed to list files at commit", listResult.error, { commitSha });
    return err(
      new ExternalServiceError(
        "Git",
        `Failed to read tree at commit ${commitSha}`,
        listResult.error,
      ),
    );
  }

  const contents = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const path of listResult.data) {
    const blobResult = await fromPromise(git.readBlob({ fs, dir, oid: commitSha, filepath: path }));
    if (!blobResult.success) {
      // A pinned commit's tree is expected to be complete; an unreadable blob
      // means object corruption, not a benign gap. Fail closed rather than
      // handing a caller (e.g. the sandbox evaluator) a silently partial tree.
      logger.error("Unreadable file in commit tree", blobResult.error, { path, commitSha });
      return err(
        new ExternalServiceError(
          "Git",
          `Failed to read tree at commit ${commitSha}: unreadable object at ${path}`,
          blobResult.error,
        ),
      );
    }

    totalBytes += blobResult.data.blob.length;
    if (totalBytes > maxTotalBytes) {
      logger.error("Commit tree exceeds the max materializable size", undefined, {
        commitSha,
        path,
        totalBytes,
        maxTotalBytes,
      });
      return err(
        new ExternalServiceError(
          "Git",
          `Commit ${commitSha}'s tree exceeds the ${maxTotalBytes}-byte materialization cap ` +
            `(stopped at ${path})`,
        ),
      );
    }
    contents.set(path, blobResult.data.blob);
  }
  return ok(contents);
}

/** The first parent of a commit — for a merge commit, the pre-merge HEAD. */
export async function getCommitParent(
  remote: string,
  token: string,
  commitSha: string,
  logger: Logger,
  branch = "main",
): Promise<Result<string, AppError>> {
  const cloneResult = await cloneRepo(remote, token, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const readResult = await fromPromise(git.readCommit({ fs, dir, oid: commitSha }));
  if (!readResult.success) {
    logger.error("Failed to read commit", readResult.error, { commitSha });
    return err(new ExternalServiceError("Git", "Failed to read commit", readResult.error));
  }
  const parent = readResult.data.commit.parent[0];
  if (!parent) {
    return err(new AppError(`Commit ${commitSha} has no parent`, "GIT_ERROR", 500));
  }
  return ok(parent);
}

/**
 * Revert the repository to the tree of `targetSha` by writing a new commit
 * on top of the current HEAD (history is preserved; nothing is force-pushed).
 * Returns the revert commit sha.
 */
export async function revertToCommit(
  remote: string,
  token: string,
  targetSha: string,
  message: string,
  logger: Logger,
  branch = "main",
): Promise<Result<string, AppError>> {
  logger.info("Reverting repo to commit tree", { remote, targetSha });

  const cloneResult = await cloneRepo(remote, token, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const headResult = await fromPromise(git.resolveRef({ fs, dir, ref: "HEAD" }));
  if (!headResult.success) {
    return err(new ExternalServiceError("Git", "Failed to resolve HEAD", headResult.error));
  }

  const targetResult = await fromPromise(git.readCommit({ fs, dir, oid: targetSha }));
  if (!targetResult.success) {
    logger.error("Failed to read revert target", targetResult.error, { targetSha });
    return err(new ExternalServiceError("Git", "Failed to read revert target", targetResult.error));
  }

  const now = Math.floor(Date.now() / 1000);
  const signature = {
    name: SYSTEM_AUTHOR.name,
    email: SYSTEM_AUTHOR.email,
    timestamp: now,
    timezoneOffset: 0,
  };
  const writeResult = await fromPromise(
    git.writeCommit({
      fs,
      dir,
      commit: {
        message,
        tree: targetResult.data.commit.tree,
        parent: [headResult.data],
        author: signature,
        committer: signature,
      },
    }),
  );
  if (!writeResult.success) {
    logger.error("Failed to write revert commit", writeResult.error, { targetSha });
    return err(new ExternalServiceError("Git", "Failed to write revert commit", writeResult.error));
  }
  const revertSha = writeResult.data;

  const refResult = await fromPromise(
    git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: revertSha, force: true }),
  );
  if (!refResult.success) {
    return err(new ExternalServiceError("Git", "Failed to update ref", refResult.error));
  }

  const pushResult = await fromPromise(
    withTimeout(
      git.push({ fs, dir, http, url: remote, ref: branch, onAuth: makeAuth(token) }),
      MERGE_FETCH_TIMEOUT_MS,
      "revertToCommit: git.push",
    ),
  );
  if (!pushResult.success) {
    logger.error("Failed to push revert commit", pushResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to push revert commit", pushResult.error));
  }

  logger.info("Revert commit pushed", { remote, revertSha, targetSha });
  return ok(revertSha);
}

/** Exported for tests (mirrors real symlink-as-leaf traversal, no local copy). */
export async function walkDir(
  fs: NodeFS,
  base: string,
  prefix: string,
  logger: Logger,
): Promise<Result<string[], AppError>> {
  const dirPath = base === "/" ? "/" : base;

  try {
    const entries = await fs.promises.readdir(dirPath);
    const files: string[] = [];

    for (const entry of entries) {
      if (entry === ".git") continue;
      const fullPath = base === "/" ? `/${entry}` : `${base}/${entry}`;

      try {
        // lstat: a symlink is a leaf entry (its own tree object), never recursed
        // into — and a dangling link must not fail the whole walk via ENOENT.
        const stat = await fs.promises.lstat(fullPath);
        if (stat.isDirectory()) {
          const subFilesResult = await walkDir(fs, fullPath, `${prefix}${entry}/`, logger);
          if (!subFilesResult.success) return err(subFilesResult.error);
          files.push(...subFilesResult.data);
        } else {
          files.push(`${prefix}${entry}`);
        }
      } catch (error) {
        logger.error("Failed to stat file", error instanceof Error ? error : undefined, {
          fullPath,
        });
        return err(new AppError(`Failed to stat file: ${fullPath}`, "FS_ERROR", 500));
      }
    }

    return ok(files);
  } catch (error) {
    logger.error("Failed to read directory", error instanceof Error ? error : undefined, {
      dirPath,
    });
    return err(new AppError(`Failed to read directory: ${dirPath}`, "FS_ERROR", 500));
  }
}

export async function getCommitLog(
  remote: string,
  token: string,
  logger: Logger,
  depth = 20,
  branch = "main",
): Promise<Result<CommitLogEntry[], AppError>> {
  logger.debug("Getting commit log", { remote, depth });

  const cloneResult = await cloneRepo(remote, token, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);

  const { fs, dir } = cloneResult.data;
  const logResult = await fromPromise(git.log({ fs, dir, depth }));
  if (!logResult.success) {
    logger.error("Failed to get commit log", logResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to get commit log", logResult.error));
  }

  const commits = logResult.data.map((c) => ({
    sha: c.oid,
    message: c.commit.message.trim(),
    author: `${c.commit.author.name} <${c.commit.author.email}>`,
    timestamp: c.commit.author.timestamp,
  }));

  logger.info("Successfully retrieved commit log", { remote, commitCount: commits.length });
  return ok(commits);
}

/** Everything the repo overview page renders, read from one clone. */
export type RepoView = {
  /** The commit the clone actually checked out — what this view describes. */
  headSha: string;
  /** `null` when the tree walk failed, as opposed to an empty repository. */
  files: string[] | null;
  commits: CommitLogEntry[];
  readme: string | null;
  /**
   * Whether every part of the view was read. False when the walk, the log, or
   * an existing README failed to read — the page still renders what it got, but
   * such a view must not be cached against its commit, or a transient failure
   * would stick for as long as that commit is the tip. A repo that simply has
   * no README is complete.
   */
  complete: boolean;
};

/**
 * Reads the repo overview (file list, recent commits, README) from a single clone.
 *
 * Exists because composing {@link listFilesInRepo}, {@link getCommitLog} and
 * {@link readFileFromRepo} clones the repository once per call. Each clone
 * unpacks the packfile in JavaScript, and three of them for one page view cost
 * ~24s of CPU on a modest repo in production — close to the Workers CPU limit.
 *
 * Only a failed clone is an error. A failed walk, log, or README read degrades
 * that one part of the view, so the page shows what it could read.
 *
 * @param commitDepth - How many commits of history to return.
 */
export async function loadRepoView(
  remote: string,
  token: string,
  logger: Logger,
  branch = "main",
  commitDepth = 20,
): Promise<Result<RepoView, AppError>> {
  const cloneResult = await cloneRepo(remote, token, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const headResult = await fromPromise(git.resolveRef({ fs, dir, ref: "HEAD" }));
  if (!headResult.success) {
    logger.error("Failed to resolve HEAD of cloned repo", headResult.error, { remote, branch });
    return err(new ExternalServiceError("Git", "Failed to resolve HEAD", headResult.error));
  }

  const walkResult = await walkDir(fs, dir, "", logger);
  const files = walkResult.success ? walkResult.data : null;
  let complete = files !== null;

  let commits: CommitLogEntry[] = [];
  const logResult = await fromPromise(git.log({ fs, dir, depth: commitDepth }));
  if (logResult.success) {
    commits = logResult.data.map((c) => ({
      sha: c.oid,
      message: c.commit.message.trim(),
      author: `${c.commit.author.name} <${c.commit.author.email}>`,
      timestamp: c.commit.author.timestamp,
    }));
  } else {
    complete = false;
    logger.warn("Failed to get commit log for repo view", { remote, branch });
  }

  let readme: string | null = null;
  const readmePath = files?.find((f) => f.toLowerCase() === "readme.md");
  if (readmePath) {
    const readResult = await fromPromise(
      fs.promises.readFile(`/${readmePath}`, { encoding: "utf8" }),
    );
    if (readResult.success) {
      const content = readResult.data;
      readme = typeof content === "string" ? content : new TextDecoder().decode(content);
    } else {
      complete = false;
      logger.warn("Failed to read README for repo view", { remote, path: readmePath });
    }
  }

  logger.info("Loaded repo view", {
    remote,
    branch,
    fileCount: files?.length ?? 0,
    commitCount: commits.length,
  });
  return ok({ headSha: headResult.data, files, commits, readme, complete });
}

export async function importFromGitHub(
  artifacts: ArtifactsNamespace,
  name: string,
  githubUrl: string,
  logger: Logger,
  branch = "main",
  depth = 10,
  timeoutMs = 120000, // 2 minute default timeout
): Promise<Result<ArtifactsCreateResult, AppError>> {
  logger.debug("Importing from GitHub", { name, githubUrl, branch, depth, timeoutMs });

  // Create timeout handle outside try so finally can access it
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    // Create a timeout promise
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`Import operation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    // depth <= 0 means "full history": omit depth from the import request so the
    // Artifacts backend clones without a shallow cutoff.
    const doImport = () =>
      artifacts.import({
        source: { url: githubUrl, branch, ...(depth > 0 ? { depth } : {}) },
        target: { name },
      });

    type ImportResult = Awaited<ReturnType<typeof doImport>>;

    // Artifacts is eventually consistent — on "already exists" delete and retry with
    // exponential backoff; extracted into a local function so the return type is always known.
    const doImportWithRetry = async (): Promise<ImportResult> => {
      try {
        return await Promise.race([doImport(), timeoutPromise]);
      } catch (firstError) {
        const msg = firstError instanceof Error ? firstError.message : String(firstError);
        if (!msg.includes("already exists")) throw firstError;

        logger.warn("Artifacts repo already exists, deleting and retrying", { name });
        const deleted = await artifacts.delete(name);
        logger.info("Artifacts delete result before retry", { name, deleted });

        const retryDelays = [3000, 5000, 8000];
        let lastError: unknown = firstError;
        for (let i = 0; i < retryDelays.length; i++) {
          await new Promise((r) => setTimeout(r, retryDelays[i]));
          try {
            return await Promise.race([doImport(), timeoutPromise]);
          } catch (retryError) {
            lastError = retryError;
            const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
            if (!retryMsg.includes("already exists")) throw retryError;
            logger.warn("Artifacts delete not yet consistent, retrying", { name, attempt: i + 1 });
          }
        }
        throw lastError;
      }
    };

    const result = await doImportWithRetry();

    logger.info("Successfully imported from GitHub", {
      name,
      githubUrl,
      branch,
      remote: result.remote,
    });
    return ok(result);
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new ExternalServiceError(
            "Artifacts",
            error instanceof Error ? error.message : "Import failed",
            error instanceof Error ? error : undefined,
          );
    logger.error("Failed to import from GitHub", appError, { name, githubUrl, branch });
    return err(appError);
  } finally {
    // Always clear the timeout to prevent memory leaks
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

/** Depth for the source fetch during an incremental sync — matches the shallow
 * depth {@link cloneRepo} uses for the local clone it fetches into. */
const SYNC_FETCH_DEPTH = DEFAULT_SHALLOW_DEPTH;

/**
 * Cap on the total fetch window {@link syncFromGitHub} will grow to while
 * retrying a merge that failed only because a shallow clone hid the common
 * ancestor. Each retry round doubles the current window (SYNC_FETCH_DEPTH ->
 * 100 -> 200 -> 400 -> capped here) via `git.fetch`'s `relative: true` option,
 * which extends the shallow boundary from wherever it currently sits rather
 * than re-fetching from the tip. 500 is a deliberate bound: large enough to
 * reach a merge base past a few weeks of active commits on either side, small
 * enough that a genuinely diverged repo can't drive unbounded clone work on
 * every scheduled sync.
 */
const SYNC_MAX_FETCH_DEPTH = 500;

/**
 * Whether commits `ours` and `theirs` in `dir` have no single common ancestor
 * `git.merge` can use as a merge base. isomorphic-git throws the same
 * `MergeNotSupportedError` both for this AND for conflict shapes its diff3
 * algorithm can't auto-resolve — the two are indistinguishable from the error
 * alone, so this recomputes the merge base directly to tell them apart. The
 * caller uses the result to decide whether deepening the shallow history could
 * plausibly fix the failure, versus a hard content conflict that more history
 * can't resolve.
 */
async function isMissingMergeBase(
  fs: NodeFS,
  dir: string,
  ours: string,
  theirs: string,
): Promise<boolean> {
  const oursOid = await fromPromise(git.resolveRef({ fs, dir, ref: ours }));
  if (!oursOid.success) return false;
  const bases = await fromPromise(git.findMergeBase({ fs, dir, oids: [oursOid.data, theirs] }));
  // A read failure here isn't proof either way; treat conservatively as "not a
  // missing-base case" rather than risk looping on an unrelated error.
  if (!bases.success) return false;
  return bases.data.length !== 1;
}

/**
 * Whether ANY commit reachable from `ref` sits on a shallow-fetch boundary
 * (recorded in `.git/shallow`) rather than being a true root — i.e. whether
 * fetching more depth for `ref` could reveal additional ancestors. A ref whose
 * full reachable history is already present locally cannot be deepened any
 * further, so retrying its fetch would just repeat the same result.
 *
 * Deliberately not "is the OLDEST reachable commit a boundary": `.git/shallow`
 * can hold several boundary oids, and a merge commit can reach a truncated
 * line and a fully-present older line at once. Judging by the oldest commit
 * alone would then see the complete root, call the ref non-shallow, and stop
 * {@link applySourceUpdateWithDeepening} while history was still fetchable.
 */
async function isRefShallow(fs: NodeFS, dir: string, ref: string): Promise<boolean> {
  const gitdir = `${dir === "/" ? "" : dir}/.git`;
  const shallowFile = await fromPromise(
    fs.promises.readFile(`${gitdir}/shallow`, { encoding: "utf8" }),
  );
  if (!shallowFile.success) return false;
  const boundary = new Set(
    String(shallowFile.data)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  if (boundary.size === 0) return false;
  // No `depth`: the documented way to ask for an unbounded walk. Passing a
  // sentinel like -1 only works by accident — isomorphic-git stops on
  // `commits.length === depth`, a strict equality a growing count never
  // satisfies for a negative number. If that check ever became `>=`, the walk
  // would end on its first iteration and every ref would look non-shallow.
  const log = await fromPromise(git.log({ fs, dir, ref }));
  if (!log.success) return false;
  // Every reachable commit, not just the oldest one. `.git/shallow` legitimately
  // holds several boundary oids, and a merge commit can reach both a shallow
  // boundary AND an older complete root; the globally oldest commit is then the
  // root, which would hide a ref that genuinely still has history to fetch.
  return log.data.some((commit) => boundary.has(commit.oid));
}

export interface SourceSyncResult {
  /** "up-to-date": main already contains the source tip (no-op, nothing pushed);
   * "fast-forwarded": main advanced to the source tip; "merged": source commits
   * and Stratum-native commits were joined by a merge commit. */
  status: "up-to-date" | "fast-forwarded" | "merged";
  /** The resulting tip of `main`. */
  commit: string;
}

/**
 * Apply an already-fetched source tip onto the local `main` branch.
 *
 * Fast-forwards when main is an ancestor of the source tip, no-ops when the
 * source tip is already reachable from main (Stratum-native commits ahead), and
 * otherwise attempts a true three-way merge so native history is PRESERVED
 * alongside new source commits. If neither is possible — a force-pushed source,
 * conflicting edits, or shallow/grafted history hiding the common ancestor —
 * this fails with `SYNC_DIVERGED` and leaves `main` untouched. It never falls
 * back to any destructive re-import (#190).
 *
 * `SYNC_DIVERGED` is reserved for actual divergence. An operational merge
 * failure (corrupt objects, IO) surfaces as `ExternalServiceError` instead, so
 * the caller is not told to reconcile history that is in fact fine.
 */
export async function applySourceUpdate(
  fs: NodeFS,
  dir: string,
  sourceTip: string,
  logger: Logger,
  author: Author = SYSTEM_AUTHOR,
  branch = "main",
): Promise<Result<SourceSyncResult, AppError>> {
  const mergeResult = await fromPromise(
    git.merge({
      fs,
      dir,
      ours: branch,
      theirs: sourceTip,
      author,
      message: `Sync source commit ${sourceTip.slice(0, 7)} into ${branch}`,
    }),
  );
  if (!mergeResult.success) {
    const cause = mergeResult.error.message;
    logger.error("Source update could not be applied", mergeResult.error, { sourceTip, cause });
    // Only a real content divergence earns SYNC_DIVERGED: isomorphic-git throws
    // MergeConflictError for conflicting edits and MergeNotSupportedError for
    // conflict shapes it can't auto-resolve or histories with no common
    // ancestor. Anything else — corrupt objects, IO, OOM — is operational, and
    // reporting it as "your history diverged" sends the caller to debug the
    // wrong thing. Same split `mergeWorkspaceIntoProject` already applies.
    //
    // `MergeNotSupportedError` alone doesn't say WHICH of those it is, so
    // `missingMergeBase` is derived independently (via `isMissingMergeBase`)
    // and carried on the error's context — `syncFromGitHub` uses it to decide
    // whether deepening the shallow window is worth retrying, versus a hard
    // conflict that more history can't fix.
    if (isGitMergeConflict(mergeResult.error)) {
      return err(
        new AppError(
          `Sync aborted: source history has diverged from the project repository and cannot be applied automatically (${cause}). The existing repository and its workspaces were left untouched.`,
          "SYNC_DIVERGED",
          409,
          { missingMergeBase: false },
        ),
      );
    }
    if (matchesGitError(mergeResult.error, GitErrors.MergeNotSupportedError)) {
      const missingMergeBase = await isMissingMergeBase(fs, dir, branch, sourceTip);
      return err(
        new AppError(
          `Sync aborted: source history has diverged from the project repository and cannot be applied automatically (${cause}). The existing repository and its workspaces were left untouched.`,
          "SYNC_DIVERGED",
          409,
          { missingMergeBase },
        ),
      );
    }
    return err(
      new ExternalServiceError(
        "Git",
        `Failed to apply source update: ${cause}`,
        mergeResult.error instanceof Error ? mergeResult.error : undefined,
      ),
    );
  }

  // git.merge omits `oid` in some no-op cases; fall back to the current head.
  let commit = mergeResult.data.oid;
  if (!commit) {
    const headResult = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
    if (!headResult.success) {
      return err(
        new ExternalServiceError("Git", `Failed to resolve ${branch} after sync`, headResult.error),
      );
    }
    commit = headResult.data;
  }

  const status: SourceSyncResult["status"] = mergeResult.data.alreadyMerged
    ? "up-to-date"
    : mergeResult.data.fastForward
      ? "fast-forwarded"
      : "merged";
  return ok({ status, commit });
}

/** A deepen callback fetches `depth` MORE commits (relative to the current
 * shallow boundary) for one side of a sync. Returns void on success so the
 * caller re-reads history off the shared `fs`/`dir` rather than a return
 * value. */
export type DeepenFetch = (depth: number) => Promise<Result<void, AppError>>;

/**
 * Apply `sourceTip` onto `main` in `fs`/`dir`, retrying with a progressively
 * deepened fetch window when `applySourceUpdate` reports a missing-merge-base
 * failure (never for a genuine conflict — more history can't fix that, see
 * {@link isMissingMergeBase}). Each retry round doubles the window from
 * `startDepth`, deepening whichever side(s) {@link isRefShallow} confirms are
 * still shallow via `deepenProject`/`deepenSource`, up to `maxDepth`.
 * `SYNC_DIVERGED` is returned once a real conflict surfaces, once the cap is
 * reached, or once neither side has any more local history to reveal.
 *
 * Kept independent of the network specifics (the caller supplies the fetch
 * callbacks) so the retry/doubling/cap logic is testable against a real,
 * already-populated in-memory repo — see {@link syncFromGitHub} for the
 * production wiring (`git.fetch` with `relative: true`).
 */
export async function applySourceUpdateWithDeepening(
  fs: NodeFS,
  dir: string,
  sourceTip: string,
  sourceRef: string,
  startDepth: number,
  maxDepth: number,
  deepen: { project: DeepenFetch; source: DeepenFetch },
  logger: Logger,
  branch = "main",
): Promise<Result<SourceSyncResult, AppError>> {
  let applyResult = await applySourceUpdate(fs, dir, sourceTip, logger, SYSTEM_AUTHOR, branch);
  // Floored at 1 because the window only ever advances by doubling: a
  // `startDepth` of 0 would make `nextWindow` equal `window`, so `increment`
  // would be 0, every round would deepen by nothing, the refs would stay
  // shallow (so the both-sides-complete `break` never fires), and
  // `window < maxDepth` would hold forever. A negative one diverges instead of
  // converging. Both are unreachable from `syncFromGitHub`'s SYNC_FETCH_DEPTH
  // default, but this function is exported and takes the depth from its caller,
  // so termination should not rest on the caller passing something sane.
  let window = Math.max(1, startDepth);

  while (
    !applyResult.success &&
    applyResult.error.code === "SYNC_DIVERGED" &&
    applyResult.error.context?.missingMergeBase === true &&
    window < maxDepth
  ) {
    const nextWindow = Math.min(window * 2, maxDepth);
    const increment = nextWindow - window;

    const [projectShallow, sourceShallow] = await Promise.all([
      isRefShallow(fs, dir, branch),
      isRefShallow(fs, dir, sourceRef),
    ]);
    if (!projectShallow && !sourceShallow) {
      // Neither side has more history to give — the merge base genuinely
      // isn't there, no matter how much further we'd retry.
      break;
    }

    logger.warn("Merge base not found within the shallow window — deepening and retrying", {
      sourceRef,
      window,
      nextWindow,
      projectShallow,
      sourceShallow,
    });

    if (projectShallow) {
      const deepened = await deepen.project(increment);
      if (!deepened.success) return err(deepened.error);
    }
    if (sourceShallow) {
      const deepened = await deepen.source(increment);
      if (!deepened.success) return err(deepened.error);
    }

    window = nextWindow;
    applyResult = await applySourceUpdate(fs, dir, sourceTip, logger, SYSTEM_AUTHOR, branch);
  }

  return applyResult;
}

/**
 * Cap on the fetch window {@link readTreeAtCommitWithDeepening} will grow to
 * while searching for a pinned commit that a shallow clone's initial window
 * missed (#246). Set independently of {@link SYNC_MAX_FETCH_DEPTH} even
 * though the value happens to match: that constant's rationale is a
 * background/scheduled sync, where extra latency is cheap. This one bounds a
 * pinned-commit tree read that runs synchronously inside a merge-gating
 * evaluation request — worst case here is 4 doubling rounds (50 -> 100 -> 200
 * -> 400 -> 500), i.e. 4 extra `git.fetch` calls against the remote just
 * cloned from moments earlier, which is small next to the sandbox
 * evaluator's own 60-180s install/test budget that follows this step. The
 * realistic production case (the pinned sha is the branch tip fetched
 * milliseconds earlier in the same request) needs zero deepening rounds.
 */
const PINNED_COMMIT_MAX_FETCH_DEPTH = 500;

/**
 * Reads the tree at `commitSha`, growing the shallow fetch window
 * (doubling, like {@link applySourceUpdateWithDeepening}) only as far as
 * needed to make the commit resolvable — never an unbounded full-history
 * clone (#246).
 *
 * Gates the retry loop strictly on whether `commitSha` RESOLVES
 * (`git.listFiles`, the same first step `readTreeAtCommit` takes) — never on
 * `readTreeAtCommit`'s overall result. This keeps "do we have enough
 * history" independent of "is the tree readable": a corrupted or dangling
 * blob inside an already-resolved commit fails immediately via the delegated
 * `readTreeAtCommit` call below, rather than being misread as "needs more
 * history" and churning through deepen rounds that could never fix it.
 *
 * Network specifics are injected via `deepen` (same shape as
 * {@link applySourceUpdateWithDeepening}'s `DeepenFetch`), so the retry/cap
 * logic is testable against a real in-memory repo without a network mock —
 * see {@link readRepoFiles} for the production wiring.
 */
export async function readTreeAtCommitWithDeepening(
  fs: NodeFS,
  dir: string,
  commitSha: string,
  branch: string,
  startDepth: number,
  maxDepth: number,
  deepen: DeepenFetch,
  logger: Logger,
): Promise<Result<Map<string, Uint8Array>, AppError>> {
  let resolved = await fromPromise(git.listFiles({ fs, dir, ref: commitSha }));
  // Same floor as applySourceUpdateWithDeepening, and for the same reason: a
  // `startDepth` of 0 would make the first `increment` 0, so the window would
  // never advance and a genuinely-shallow ref would loop until `maxDepth`
  // without ever fetching anything.
  let window = Math.max(1, startDepth);

  while (!resolved.success) {
    const stillShallow = await isRefShallow(fs, dir, branch);
    if (!stillShallow) {
      // Full local history for `branch` is already present and the commit
      // still didn't resolve — it's not reachable from this branch at all.
      // More fetching can't change that; let readTreeAtCommit produce its
      // normal, specific error below.
      break;
    }
    if (window >= maxDepth) {
      logger.error("Pinned commit not found within the max fetch-depth bound", resolved.error, {
        commitSha,
        maxDepth,
      });
      return err(
        new ExternalServiceError(
          "Git",
          `Pinned commit ${commitSha} was not found within the ${maxDepth}-commit history bound`,
          resolved.error,
        ),
      );
    }

    const nextWindow = Math.min(window * 2, maxDepth);
    const increment = nextWindow - window;
    logger.warn("Pinned commit not found within the shallow window — deepening and retrying", {
      commitSha,
      window,
      nextWindow,
    });

    const deepened = await deepen(increment);
    if (!deepened.success) return err(deepened.error);

    window = nextWindow;
    resolved = await fromPromise(git.listFiles({ fs, dir, ref: commitSha }));
  }

  return readTreeAtCommit(fs, dir, commitSha, logger);
}

/**
 * Incremental sync of an EXISTING Artifacts project repo from its source git
 * URL — the non-destructive replacement for re-running the GitHub import (#190).
 *
 * Clones the project's Artifacts repo (shallow), fetches `branch` from the
 * public source URL into it, fast-forwards or merges it onto `main` via
 * {@link applySourceUpdate}, and pushes the result back. The repo is NEVER
 * deleted or recreated: workspace forks keep their ancestry and the project's
 * remote stays stable. Diverged history fails with `SYNC_DIVERGED`; auth or
 * network failures propagate as external-service errors.
 *
 * A shallow clone can hide the common ancestor, making isomorphic-git report a
 * merge it cannot compute — which, from `MergeNotSupportedError` alone, is
 * indistinguishable from real divergence. `applySourceUpdate` disambiguates the
 * two independently (`git.findMergeBase`, see `isMissingMergeBase`); when it's
 * a missing merge base — not a genuine conflict — the fetch window is deepened
 * via `git.fetch`'s `relative: true`, extending whichever side(s) are actually
 * shallow (`isRefShallow`) from their current boundary rather than re-fetching
 * from the tip, and the merge is retried. Each round doubles the window up to
 * {@link SYNC_MAX_FETCH_DEPTH}; `SYNC_DIVERGED` is only returned once a real
 * conflict surfaces or the cap is reached with no merge base in sight. That
 * bound is deliberate: without it, a genuinely diverged repo could drive
 * unbounded fetch work on every scheduled sync.
 */
export async function syncFromGitHub(
  artifacts: ArtifactsNamespace,
  remote: string,
  sourceUrl: string,
  logger: Logger,
  branch = "main",
  depth = SYNC_FETCH_DEPTH,
  maxDepth = SYNC_MAX_FETCH_DEPTH,
  /**
   * For a private GitHub source only (SI-226): a GitHub App installation token
   * narrowed to the source repository with read-only contents. The caller
   * builds `sourceUrl` for it (`openPrivateSource`), so it goes only to that
   * repository. Never logged. Absent, the source is read anonymously.
   */
  sourceToken?: string,
): Promise<Result<SourceSyncResult, AppError>> {
  const sourceAuth =
    sourceToken !== undefined
      ? { onAuth: () => ({ username: "x-access-token", password: sourceToken }) }
      : {};
  // Normalised once, here, rather than at each use. `depth` reaches three
  // places: this clone, the source fetch, and the deepening loop's starting
  // window. The first two are forwarded by isomorphic-git into the upload-pack
  // `deepen <n>` line, and a server is entitled to reject `deepen 0` or a
  // negative — a protocol error from the remote, raised before the retry
  // helper's own floor could ever apply. Flooring at the entry point keeps all
  // three consistent and keeps a caller from turning a sync into a
  // wire-level failure.
  const startDepth = Math.max(1, depth);
  logger.debug("Incrementally syncing from source", {
    remote,
    sourceUrl,
    branch,
    depth: startDepth,
  });

  // One write-scoped token covers the clone, every deepening fetch of the
  // Artifacts side, and the push-back.
  const tokenResult = await freshRepoToken(artifacts, remote, "write", logger);
  if (!tokenResult.success) return err(tokenResult.error);
  const token = tokenResult.data;

  // Same depth as the source fetch below: the retry loop's starting window
  // assumes both sides begin equally shallow.
  const cloneResult = await cloneRepo(remote, token, logger, {
    ref: branch,
    fullHistory: false,
    depth: startDepth,
  });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const addRemoteResult = await fromPromise(
    git.addRemote({ fs, dir, remote: "source", url: sourceUrl }),
  );
  if (!addRemoteResult.success) {
    logger.error("Failed to add source remote", addRemoteResult.error, { sourceUrl });
    return err(
      new ExternalServiceError("Git", "Failed to add source remote", addRemoteResult.error),
    );
  }

  const fetchResult = await fromPromise(
    withTimeout(
      git.fetch({
        fs,
        http,
        dir,
        remote: "source",
        ref: branch,
        singleBranch: true,
        depth: startDepth,
        ...sourceAuth,
      }),
      SYNC_FETCH_TIMEOUT_MS,
      "syncFromGitHub: git.fetch source",
    ),
  );
  if (!fetchResult.success) {
    const cause = fetchResult.error.message;
    logger.error("Failed to fetch source branch", fetchResult.error, { sourceUrl, branch });
    return err(
      new ExternalServiceError(
        "Git",
        `Failed to fetch ${branch} from source: ${cause}`,
        fetchResult.error,
      ),
    );
  }

  const tipResult = await resolveFetchedTip(
    fs,
    dir,
    `refs/remotes/source/${branch}`,
    logger,
    "Failed to resolve fetched source ref",
    { sourceUrl, branch },
  );
  if (!tipResult.success) return err(tipResult.error);
  const sourceTip = tipResult.data;

  /**
   * Deepens the PROJECT side (the Artifacts clone at `origin`) by `increment`
   * commits. Exists as a closure so {@link applySourceUpdateWithDeepening} can
   * own the retry/doubling policy without knowing anything about this repo's
   * remotes, auth, or transport. Re-fetches the already-added remote with
   * `relative: true`, which extends the shallow boundary from wherever it
   * currently sits instead of re-fetching from the tip; only invoked when
   * {@link isRefShallow} confirms this side actually has more history to reveal.
   */
  const deepenProject: DeepenFetch = async (increment) => {
    const result = await fromPromise(
      withTimeout(
        git.fetch({
          fs,
          http,
          dir,
          remote: "origin",
          // Follows the project's real default branch, not a hardcoded "main":
          // the clone and push around it already do, and asking origin to deepen
          // a ref the repo does not have would fail on any imported project whose
          // default is master/trunk.
          ref: branch,
          singleBranch: true,
          depth: increment,
          relative: true,
          onAuth: makeAuth(token),
        }),
        SYNC_FETCH_TIMEOUT_MS,
        "syncFromGitHub: git.fetch deepenProject",
      ),
    );
    if (!result.success) {
      logger.error("Failed to deepen Artifacts clone history", result.error, { remote, increment });
      return err(
        new ExternalServiceError("Git", "Failed to deepen Artifacts clone history", result.error),
      );
    }
    return ok(undefined);
  };
  /**
   * Deepens the SOURCE side (the upstream public repo at `source`) by
   * `increment` commits. Separate from {@link deepenProject} because the two
   * remotes differ in the ways that matter here: the source is anonymous (no
   * `onAuth`) unless it is a private repository read with its own narrowed
   * token (SI-226), and its failures must name the source URL, not the Artifacts
   * remote, so an operator reading the log can tell which fetch gave out.
   */
  const deepenSource: DeepenFetch = async (increment) => {
    const result = await fromPromise(
      withTimeout(
        git.fetch({
          fs,
          http,
          dir,
          remote: "source",
          ref: branch,
          singleBranch: true,
          depth: increment,
          relative: true,
          ...sourceAuth,
        }),
        SYNC_FETCH_TIMEOUT_MS,
        "syncFromGitHub: git.fetch deepenSource",
      ),
    );
    if (!result.success) {
      logger.error("Failed to deepen source history", result.error, {
        sourceUrl,
        branch,
        increment,
      });
      return err(
        new ExternalServiceError(
          "Git",
          `Failed to deepen ${branch} history from source`,
          result.error,
        ),
      );
    }
    return ok(undefined);
  };

  const applyResult = await applySourceUpdateWithDeepening(
    fs,
    dir,
    sourceTip,
    `refs/remotes/source/${branch}`,
    startDepth,
    maxDepth,
    { project: deepenProject, source: deepenSource },
    logger,
    branch,
  );

  if (!applyResult.success) {
    if (applyResult.error.code === "SYNC_DIVERGED") {
      logger.error("Sync diverged: no merge base within the fetch window", applyResult.error, {
        remote,
        sourceUrl,
        maxDepth,
      });
    }
    return err(applyResult.error);
  }
  const applied = applyResult.data;

  if (applied.status === "up-to-date") {
    logger.info("Project already up to date with source", {
      remote,
      sourceUrl,
      commit: applied.commit,
    });
    return ok(applied);
  }

  // Non-force push: a concurrent native merge racing this sync is rejected by
  // the remote instead of being overwritten; the sync can simply be retried.
  const pushResult = await fromPromise(
    withTimeout(
      git.push({
        fs,
        dir,
        http,
        url: remote,
        ref: branch,
        remoteRef: branch,
        onAuth: makeAuth(token),
      }),
      SYNC_FETCH_TIMEOUT_MS,
      "syncFromGitHub: git.push",
    ),
  );
  if (!pushResult.success) {
    logger.error("Failed to push synced history", pushResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to push synced history", pushResult.error));
  }

  logger.info("Incremental sync complete", {
    remote,
    sourceUrl,
    status: applied.status,
    commit: applied.commit,
  });
  return ok(applied);
}

/**
 * What bringing a workspace up to date with its project did (SI-132).
 *
 * - `up-to-date`: the workspace already held the project's tip; nothing changed.
 * - `fast-forwarded`: the workspace had no commits of its own past the fork, so
 *   its head moved to the project's tip.
 * - `merged`: a merge commit joined the project's tip to the workspace's work.
 * - `conflict`: the two could not be merged automatically. Nothing was written.
 *   `conflicts` lists the clashing paths when git could name them; it is empty
 *   for a clash shape git cannot describe file by file (an add/add, say).
 */
export type LocalWorkspaceMerge =
  | { kind: "up-to-date" | "fast-forwarded" | "merged"; commit: string }
  | { kind: "conflict"; conflicts: string[] };

/**
 * Merge an already-fetched project tip into the workspace's `branch`, in a
 * local clone. Never pushes.
 *
 * A merge commit, never a rebase, so the workspace's history only grows and no
 * force-push is ever needed (AGENTS.md step 7). `abortOnConflict: false` makes
 * isomorphic-git name the clashing files instead of throwing the list-less
 * `MergeNotSupportedError`; the markers it writes stay in the throwaway clone.
 *
 * A shallow clone can hide the merge base. That case (and only that case, as
 * {@link applySourceUpdateWithDeepening} does for a sync) deepens whichever side
 * is still shallow, doubling the window up to `maxDepth`, and tries again.
 *
 * Kept free of the network so the merge, conflict and deepening rules are
 * tested against real in-memory repos.
 */
export async function mergeProjectTipIntoWorkspace(
  fs: NodeFS,
  dir: string,
  args: {
    branch: string;
    projectTip: string;
    /** The local ref the project's tip was fetched to, for the shallowness check. */
    projectRef: string;
    message: string;
    author?: Author;
    startDepth: number;
    maxDepth: number;
    deepen: { workspace: DeepenFetch; project: DeepenFetch };
  },
  logger: Logger,
): Promise<Result<LocalWorkspaceMerge, AppError>> {
  const { branch, projectTip, projectRef } = args;
  const author = args.author ?? SYSTEM_AUTHOR;
  let window = Math.max(1, args.startDepth);
  while (true) {
    const mergeResult = await fromPromise(
      git.merge({
        fs,
        dir,
        ours: branch,
        theirs: projectTip,
        author,
        committer: author,
        message: args.message,
        abortOnConflict: false,
      }),
    );
    if (mergeResult.success) {
      // A merge that neither found the tip already merged nor fast-forwarded
      // must have written a commit. Without one, whatever happened is not a
      // finished merge: report a clash rather than push an unchanged head as
      // if it were.
      if (!mergeResult.data.oid && !mergeResult.data.alreadyMerged) {
        logger.warn("Workspace update merge returned no commit", { projectTip });
        return ok({ kind: "conflict", conflicts: [] });
      }
      let commit = mergeResult.data.oid;
      if (!commit) {
        const head = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
        if (!head.success) {
          return err(
            new ExternalServiceError("Git", `Failed to resolve ${branch} after merge`, head.error),
          );
        }
        commit = head.data;
      }
      const kind = mergeResult.data.alreadyMerged
        ? "up-to-date"
        : mergeResult.data.fastForward
          ? "fast-forwarded"
          : "merged";
      return ok({ kind, commit });
    }

    const error = mergeResult.error;
    if (isGitMergeConflict(error)) {
      const filepaths = Array.isArray(error.data?.filepaths)
        ? (error.data.filepaths as unknown[]).filter((p): p is string => typeof p === "string")
        : [];
      return ok({ kind: "conflict", conflicts: [...new Set(filepaths)].sort() });
    }
    if (!matchesGitError(error, GitErrors.MergeNotSupportedError)) {
      logger.error("Workspace update merge failed", error, { projectTip });
      return err(
        new ExternalServiceError(
          "Git",
          `Merge failed: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof Error ? error : undefined,
        ),
      );
    }
    // A clash git cannot describe file by file, or a merge base the shallow
    // window hides. Only the second is worth more history.
    if (!(await isMissingMergeBase(fs, dir, branch, projectTip)) || window >= args.maxDepth) {
      return ok({ kind: "conflict", conflicts: [] });
    }
    const [workspaceShallow, projectShallow] = await Promise.all([
      isRefShallow(fs, dir, branch),
      isRefShallow(fs, dir, projectRef),
    ]);
    if (!workspaceShallow && !projectShallow) {
      // Both histories are whole and still share no single base: unrelated
      // histories, which no amount of fetching will join.
      return ok({ kind: "conflict", conflicts: [] });
    }
    const nextWindow = Math.min(window * 2, args.maxDepth);
    const increment = nextWindow - window;
    logger.warn("Workspace update: merge base outside the shallow window, deepening", {
      window,
      nextWindow,
      workspaceShallow,
      projectShallow,
    });
    if (workspaceShallow) {
      const deepened = await args.deepen.workspace(increment);
      if (!deepened.success) return err(deepened.error);
    }
    if (projectShallow) {
      const deepened = await args.deepen.project(increment);
      if (!deepened.success) return err(deepened.error);
    }
    window = nextWindow;
  }
}

/** The answer to a workspace update (SI-132). */
export type WorkspaceUpdate =
  | {
      status: "up-to-date";
      /** The workspace's head, unchanged. */
      head: string;
      /** The project's default-branch tip the update compared against. */
      projectTip: string;
    }
  | {
      status: "fast-forwarded" | "merged";
      previousHead: string;
      head: string;
      projectTip: string;
      /** What the update brought into the workspace, read back from it; absent if the read-back failed. */
      landed?: CommitLanded;
    }
  | {
      status: "conflict";
      head: string;
      projectTip: string;
      conflicts: string[];
    };

/**
 * Bring a workspace up to date with its project's default branch (SI-132):
 * merge the project's tip, read here from the project's own repository, into
 * the workspace and push the result. On a conflict nothing is pushed.
 *
 * The project side is only ever `branch` at its current tip: no ref or commit
 * id comes from the caller, so an update can bring in nothing the project's
 * default branch does not already hold.
 *
 * The push is not forced. A push that lands on the workspace while this runs
 * makes it refuse as `WORKSPACE_MOVED`, and the update can simply be asked for
 * again.
 */
export async function updateWorkspaceFromProject(
  args: {
    workspaceRemote: string;
    workspaceToken: string;
    projectRemote: string;
    projectToken: string;
    branch: string;
    message: string;
    depth?: number;
    maxDepth?: number;
  },
  logger: Logger,
): Promise<Result<WorkspaceUpdate, AppError>> {
  const { workspaceRemote, workspaceToken, projectRemote, projectToken, branch } = args;
  const startDepth = Math.max(1, args.depth ?? DEFAULT_SHALLOW_DEPTH);
  const maxDepth = args.maxDepth ?? SYNC_MAX_FETCH_DEPTH;

  const cloneResult = await cloneRepo(workspaceRemote, workspaceToken, logger, {
    ref: branch,
    depth: startDepth,
  });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const headResult = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
  if (!headResult.success) {
    return err(
      new ExternalServiceError("Git", "Failed to resolve the workspace's head", headResult.error),
    );
  }
  const previousHead = headResult.data;

  const addRemoteResult = await fromPromise(
    git.addRemote({ fs, dir, remote: "project", url: projectRemote }),
  );
  if (!addRemoteResult.success) {
    return err(
      new ExternalServiceError("Git", "Failed to add the project remote", addRemoteResult.error),
    );
  }
  const fetchProject = (depth: number, relative: boolean) =>
    fromPromise(
      withTimeout(
        git.fetch({
          fs,
          http,
          dir,
          remote: "project",
          ref: branch,
          singleBranch: true,
          depth,
          ...(relative ? { relative: true } : {}),
          onAuth: makeAuth(projectToken),
        }),
        MERGE_FETCH_TIMEOUT_MS,
        "updateWorkspaceFromProject: git.fetch project",
      ),
    );
  const fetched = await fetchProject(startDepth, false);
  if (!fetched.success) {
    logger.error("Failed to fetch the project's default branch", fetched.error, { branch });
    return err(
      new ExternalServiceError("Git", `Failed to fetch ${branch} from the project`, fetched.error),
    );
  }
  const projectRef = `refs/remotes/project/${branch}`;
  // The remote-tracking ref, not FETCH_HEAD: the deepening fetches below
  // rewrite FETCH_HEAD, and the tip must be the one fetched first.
  const tipResult = await fromPromise(git.resolveRef({ fs, dir, ref: projectRef }));
  if (!tipResult.success) {
    return err(
      new ExternalServiceError("Git", `Failed to resolve the project's ${branch}`, tipResult.error),
    );
  }
  const projectTip = tipResult.data;

  const deepenProject: DeepenFetch = async (increment) => {
    const result = await fetchProject(increment, true);
    if (!result.success) {
      return err(
        new ExternalServiceError(
          "Git",
          "Failed to fetch more of the project's history",
          result.error,
        ),
      );
    }
    return ok(undefined);
  };

  const merged = await mergeProjectTipIntoWorkspace(
    fs,
    dir,
    {
      branch,
      projectTip,
      projectRef,
      message: args.message,
      startDepth,
      maxDepth,
      deepen: {
        workspace: deepenClone(fs, workspaceToken, branch, logger),
        project: deepenProject,
      },
    },
    logger,
  );
  if (!merged.success) return err(merged.error);
  const outcome = merged.data;
  if (outcome.kind === "conflict") {
    return ok({ status: "conflict", head: previousHead, projectTip, conflicts: outcome.conflicts });
  }
  if (outcome.kind === "up-to-date") {
    return ok({ status: "up-to-date", head: previousHead, projectTip });
  }

  const pushResult = await fromPromise(
    withTimeout(
      git.push({
        fs,
        dir,
        http,
        url: workspaceRemote,
        // Fully qualified, so a tag of the same name on the workspace can
        // never be taken for the branch.
        ref: `refs/heads/${branch}`,
        remoteRef: `refs/heads/${branch}`,
        onAuth: makeAuth(workspaceToken),
      }),
      MERGE_FETCH_TIMEOUT_MS,
      "updateWorkspaceFromProject: git.push",
    ),
  );
  if (!pushResult.success) {
    const cause = pushResult.error as { code?: unknown; data?: { reason?: unknown } };
    if (cause?.code === "PushRejectedError" && cause.data?.reason === "not-fast-forward") {
      return err(
        new AppError(
          "The workspace moved while it was being updated, so nothing was changed. Update it again.",
          "WORKSPACE_MOVED",
          409,
        ),
      );
    }
    logger.error("Failed to push the updated workspace", pushResult.error, { branch });
    return err(
      new ExternalServiceError("Git", "Failed to push the updated workspace", pushResult.error),
    );
  }

  const landed = await commitLanded(fs, dir, outcome.commit, logger, [], previousHead);
  logger.info("Workspace brought up to date with the project", {
    status: outcome.kind,
    previousHead,
    head: outcome.commit,
    projectTip,
  });
  return ok({
    status: outcome.kind,
    previousHead,
    head: outcome.commit,
    projectTip,
    ...(landed.success ? { landed: landed.data } : {}),
  });
}

/** The three modes git records for a file. Anything else is stored as a plain one. */
type GitFileMode = "100644" | "100755" | "120000";

function gitFileMode(mode: number | undefined): GitFileMode {
  if (mode === 0o120000) return "120000";
  if (mode === 0o100755) return "100755";
  return "100644";
}

/**
 * The hunks of one file's change, with git-style `---`/`+++` lines, or `""`
 * when the two sides hold the same bytes (an empty new file, a mode-only
 * change). `undefined` is the side that does not exist.
 *
 * `createPatch` computes a real line-level diff with proper @@ hunks, and
 * marks a side that does not end in a newline — which is what makes the result
 * something `git apply` rebuilds byte for byte rather than something that only
 * reads like a diff.
 */
function fileHunks(
  path: string,
  oldContent: string | undefined,
  newContent: string | undefined,
): string {
  // createPatch returns: "Index: <path>\n===...\n--- <path>\n+++ <path>\n@@ ... @@\n..."
  // We strip the Index/=== preamble and replace the --- / +++ markers with git-style ones.
  // The name given to createPatch only fills header lines rewritten below, so
  // pass a fixed one: a real name holding a line break would split those
  // lines and shift every position this relies on.
  const patch = createPatch("file", oldContent ?? "", newContent ?? "", "", "");
  const lines = patch.split("\n");
  if (!lines.some((line) => line.startsWith("@@ "))) return "";
  // Drop the first two lines ("Index: …" and "===…"). The next two are the
  // --- / +++ header pair; rewrite those *by position*, never by prefix. A
  // deleted line whose text starts with "-- " (a SQL or Lua comment) arrives as
  // "--- …" and an added line starting with "++ " as "+++ …", so a prefix test
  // rewrites file content into a bogus header.
  return lines
    .slice(2)
    .map((line, index) => {
      if (index === 0 && line.startsWith("--- ")) {
        return oldContent === undefined ? "--- /dev/null" : `--- ${quoteDiffName(`a/${path}`)}`;
      }
      if (index === 1 && line.startsWith("+++ ")) {
        return newContent === undefined ? "+++ /dev/null" : `+++ ${quoteDiffName(`b/${path}`)}`;
      }
      return line;
    })
    .join("\n");
}

/** One side of a file's change: its text and the mode git records for it. */
interface DiffSide {
  content: string;
  mode: GitFileMode;
}

/**
 * One file's entry in the unified diff, or `null` when nothing about it
 * changed.
 *
 * Written to be APPLIED, not only read: the CI executor (#415) rebuilds the
 * evaluated revision by applying this to the base commit and refuses to run
 * unless the resulting tree is the one that was evaluated. So the things a
 * reader would not miss are all here — a missing final newline, an empty file,
 * an executable bit, a symlink, a change of mode alone.
 */
function fileDiff(
  path: string,
  before: DiffSide | undefined,
  after: DiffSide | undefined,
): string | null {
  // Quoted as git quotes it, so a name holding a line break cannot end the
  // header early and add lines after it (see quoteDiffName).
  const header = `diff --git ${quoteDiffName(`a/${path}`)} ${quoteDiffName(`b/${path}`)}\n`;
  if (before === undefined && after === undefined) return null;
  if (before === undefined) {
    return `${header}new file mode ${after?.mode}\n${fileHunks(path, undefined, after?.content)}`;
  }
  if (after === undefined) {
    return `${header}deleted file mode ${before.mode}\n${fileHunks(path, before.content, undefined)}`;
  }
  // A file that became a symlink (or stopped being one) is not a mode change
  // to git: it is one path removed and another kind of thing created.
  if ((before.mode === "120000") !== (after.mode === "120000")) {
    return `${fileDiff(path, before, undefined) ?? ""}${fileDiff(path, undefined, after) ?? ""}`;
  }
  const modeChange =
    before.mode === after.mode ? "" : `old mode ${before.mode}\nnew mode ${after.mode}\n`;
  if (before.content === after.content) return modeChange === "" ? null : `${header}${modeChange}`;
  return `${header}${modeChange}${fileHunks(path, before.content, after.content)}`;
}

/** One commit a change adds, as much as a reader needs to recognise it. */
export interface ChangeCommit {
  oid: string;
  /** First line of the commit message. */
  subject: string;
  authorName: string;
  /** Author time, ISO 8601. */
  authoredAt: string;
}

async function readKnownHistory(fs: NodeFS, tip: string): Promise<KnownHistory> {
  const distance = new Map<string, number>([[tip, 0]]);
  const parents = new Map<string, string[]>();
  const summaries = new Map<string, ChangeCommit>();
  let truncated = false;
  let frontier = [tip];
  for (let depth = 0; frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const oid of frontier) {
      const commit = await fromPromise(git.readCommit({ fs, dir: DIR, oid }));
      if (!commit.success) {
        // The far side of a shallow boundary: named by a child, not fetched.
        distance.delete(oid);
        truncated = true;
        continue;
      }
      parents.set(oid, commit.data.commit.parent);
      summaries.set(oid, {
        oid,
        subject: commit.data.commit.message.split("\n", 1)[0] ?? "",
        authorName: commit.data.commit.author.name,
        authoredAt: new Date(commit.data.commit.author.timestamp * 1000).toISOString(),
      });
      for (const parent of commit.data.commit.parent) {
        if (distance.has(parent)) continue;
        distance.set(parent, depth + 1);
        next.push(parent);
      }
    }
    frontier = next;
  }
  return { distance, parents, summaries, truncated };
}

/** Moved to `fork-search.ts`, shared with the native diff; still exported from here. */
export { newestFirst } from "./fork-search";

/** Where a workspace's history meets its project's. */
export type ForkPoint =
  | { kind: "found"; oid: string }
  /** Both histories were read to their roots and share no commit. */
  | { kind: "unrelated" };

/**
 * Find the commit a workspace forked from, fetching more history on whichever
 * side still has some until the two meet or {@link maxDepth} is reached.
 *
 * Network-free: the caller supplies the fetches, so the search can be tested
 * against real in-memory repositories (as {@link applySourceUpdateWithDeepening}
 * is).
 */
export async function findForkPoint(args: {
  workspaceFs: NodeFS;
  baseFs: NodeFS;
  workspaceTip: string;
  baseTip: string;
  /** Depth each side was cloned at. */
  depth: { workspace: number; base: number };
  maxDepth: number;
  deepen: { workspace: DeepenFetch; base: DeepenFetch };
  branch: string;
}): Promise<Result<ForkPoint, AppError>> {
  const { workspaceFs, baseFs, workspaceTip, baseTip, ...search } = args;
  return searchForkPoint({
    ...search,
    baseTip,
    readHistory: {
      workspace: () => readKnownHistory(workspaceFs, workspaceTip),
      base: () => readKnownHistory(baseFs, baseTip),
    },
  });
}

/** Fetch more history for the branch a clone made by {@link cloneRepo} tracks. */
export function deepenClone(
  fs: NodeFS,
  token: string,
  branch: string,
  logger: Logger,
): DeepenFetch {
  return async (increment) => {
    const result = await fromPromise(
      withAbortableTimeout(
        (signal) =>
          git.fetch({
            fs,
            http: withRequestSignal(http, signal),
            dir: DIR,
            remote: "origin",
            ref: branch,
            singleBranch: true,
            depth: increment,
            relative: true,
            onAuth: makeAuth(token),
          }),
        DEEPEN_FETCH_TIMEOUT_MS,
        "deepenClone: git.fetch",
      ),
    );
    if (!result.success) {
      logger.error("Failed to fetch more history into a clone", result.error, { branch });
      return err(new ExternalServiceError("Git", "Failed to fetch more history", result.error));
    }
    return ok(undefined);
  };
}

/**
 * Produce the change-gate's view of a workspace fork: the unified diff of what
 * the workspace changed, plus the exact workspace revision that diff was
 * computed from.
 *
 * The diff is against the commit the workspace forked from, not the project's
 * tip. Against the tip, every commit the project gained after the fork reads
 * as the workspace undoing it: a 33-line change in a workspace a day behind
 * came out as a 176,000-character diff, and the gates judged that.
 *
 * Both sides are cloned at the SAME `branch` -- an imported project keeps its
 * source branch name (master/trunk/...), and its fork inherits it -- so a caller
 * that passes the project's real default branch gets a diff of like against
 * like. Every ref this function reads (the submodule scan, the tip resolution,
 * the file listing) must use that same `branch`, or the work silently happens
 * against a ref that does not exist on a non-`main` project.
 *
 * The returned tip and tree oids come from this one clone so a caller can pin
 * evaluation to precisely the revision that was diffed, instead of re-resolving
 * later and racing a concurrent push.
 */
export async function getDiffBetweenRepos(
  baseRemote: string,
  baseToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  logger: Logger,
  /** Default branch shared by the base repo and its workspace fork ("main" if omitted). */
  branch = "main",
): Promise<
  Result<
    {
      diff: string;
      workspaceOid: string;
      workspaceTreeOid: string;
      workspaceSha: string;
      /** The project's tip when the diff was made, resolved from the same
       * clone the fork point was searched in. It is what `merge.requireFreshBase`
       * compares the project head against. */
      baseOid: string;
      /** The commit the diff was computed against: where the workspace forked
       * from the project. Equal to `baseOid` when the workspace is up to date.
       * Callers forward this to evaluators so a receiver can reproduce the
       * exact tree the diff applies to (#274). */
      mergeBaseOid: string;
      /** Commits the project has gained since the workspace forked, as far as
       * the fetched history shows; 0 when the workspace is up to date, and 0
       * when the histories are unrelated and there is no fork to count from. */
      behindBy: number;
      /** The commits the workspace adds, newest first. Empty when the two
       * histories share nothing, since there is then no telling which they are. */
      commits: ChangeCommit[];
    },
    AppError
  >
> {
  return withDiffBuildSlot(
    logger,
    () =>
      buildDiffBetweenRepos(baseRemote, baseToken, workspaceRemote, workspaceToken, logger, branch),
    () =>
      err(
        new AppError(
          "Another diff build in this worker has not finished; try again shortly",
          "DIFF_BUILD_BUSY",
          503,
        ),
      ),
  );
}

/**
 * The diff build running in this isolate, if any. A build holds two clones in
 * memory, about 45 MB live for a large change, and an isolate has 128 MB: two
 * at once (a change page view and that change's evaluation, say) got the
 * isolate killed outright ("Worker exceeded resource limits"), which no code
 * can catch. So a build never starts while another may still be running.
 *
 * `beat` is when the holder's heartbeat last moved, and `beats` how many times
 * it has: a timer in the holder's own request context moves both every
 * {@link DIFF_BUILD_HEARTBEAT_MS}.
 */
let diffBuildHolder: { token: object; beat: number; beats: number } | null = null;

/** Wakes every build waiting for the slot; each checks again whether it is free. */
const diffBuildWaiters = new Set<() => void>();

/**
 * How long a build waits for the slot before giving up. It then fails, with
 * `DIFF_BUILD_BUSY` (503), rather than start alongside the holder.
 */
export const DIFF_BUILD_WAIT_LIMIT_MS = 90_000;

/**
 * How often a holder's heartbeat moves on while its build runs, and how often
 * a waiting build looks at it.
 */
export const DIFF_BUILD_HEARTBEAT_MS = 5_000;

/**
 * How long a holder's heartbeat must have been quiet before the slot is taken
 * over. A request cancelled mid-build has its pending continuations and timers
 * dropped together: its build can no longer run, its `finally` never releases
 * the slot, and its heartbeat stops.
 */
export const DIFF_BUILD_SILENT_AFTER_MS = 30_000;

/**
 * How many of a waiter's own looks in a row must find the holder's heartbeat
 * unmoved before it takes over, as well as {@link DIFF_BUILD_SILENT_AFTER_MS}
 * of quiet. Time alone is not enough (SI-32): a long synchronous stretch
 * blocks every timer in the isolate, and when it ends workerd can run the
 * waiter's overdue timer before the holder's overdue heartbeat, so a live
 * holder looks as quiet as the stretch was long. Checked against workerd
 * 1.20261208: one 5 s stretch with a 3 s quiet limit got a live build taken
 * over by time alone. Counting looks, the stretch costs the waiter one look,
 * because the holder's heartbeat runs before the waiter's next; a holder whose
 * timers were dropped never moves again. With a look every
 * {@link DIFF_BUILD_HEARTBEAT_MS}, six looks take as long as the quiet limit.
 */
export const DIFF_BUILD_QUIET_LOOKS = 6;

/** The slot's token, or null when the wait ran out with the slot still held. */
async function acquireDiffBuildSlot(logger: Logger): Promise<object | null> {
  const queuedAt = Date.now();
  // The holder's heartbeat as this waiter last saw it, and how many of its
  // looks in a row have found it unmoved.
  let seen: { token: object; beats: number } | null = null;
  let quietLooks = 0;
  while (true) {
    const now = Date.now();
    const holder = diffBuildHolder;
    if (holder !== null) {
      if (seen !== null && seen.token === holder.token && seen.beats === holder.beats) {
        quietLooks++;
      } else {
        seen = { token: holder.token, beats: holder.beats };
        quietLooks = 0;
      }
    }
    if (
      holder === null ||
      (quietLooks >= DIFF_BUILD_QUIET_LOOKS && now - holder.beat >= DIFF_BUILD_SILENT_AFTER_MS)
    ) {
      if (holder !== null) {
        logger.warn("Diff build took over a slot whose holder stopped", {
          silentMs: now - holder.beat,
          quietLooks,
        });
      } else if (now > queuedAt) {
        logger.debug("Diff build waited for another in this isolate", {
          waitedMs: now - queuedAt,
        });
      }
      const token = {};
      diffBuildHolder = { token, beat: now, beats: 0 };
      return token;
    }
    const giveUpAt = queuedAt + DIFF_BUILD_WAIT_LIMIT_MS;
    if (now >= giveUpAt) {
      logger.warn("Diff build gave up waiting for another in this isolate", {
        waitedMs: now - queuedAt,
      });
      return null;
    }
    // Woken by a release, or by this waiter's own timer for its next look:
    // never by anything only another (possibly cancelled) request could run.
    const wakeAt = Math.min(giveUpAt, now + DIFF_BUILD_HEARTBEAT_MS);
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        diffBuildWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, wakeAt - now);
      diffBuildWaiters.add(wake);
    });
  }
}

function releaseDiffBuildSlot(token: object): void {
  // A holder that was taken over no longer owns the slot: leave it to the new one.
  if (diffBuildHolder?.token !== token) return;
  diffBuildHolder = null;
  for (const wake of [...diffBuildWaiters]) wake();
}

/**
 * Run `build` once no other diff build is running in this isolate. Answers
 * `busy()` instead, without building, when the slot stays held for
 * {@link DIFF_BUILD_WAIT_LIMIT_MS}.
 */
export async function withDiffBuildSlot<T>(
  logger: Logger,
  build: () => Promise<T>,
  busy: () => T,
): Promise<T> {
  const token = await acquireDiffBuildSlot(logger);
  if (token === null) return busy();
  const heartbeat = setInterval(() => {
    if (diffBuildHolder?.token === token) {
      diffBuildHolder.beat = Date.now();
      diffBuildHolder.beats++;
    }
  }, DIFF_BUILD_HEARTBEAT_MS);
  try {
    return await build();
  } finally {
    clearInterval(heartbeat);
    releaseDiffBuildSlot(token);
  }
}

async function buildDiffBetweenRepos(
  baseRemote: string,
  baseToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  logger: Logger,
  branch: string,
): ReturnType<typeof getDiffBetweenRepos> {
  logger.debug("Getting diff between repos", { baseRemote, workspaceRemote });

  // This runs in a Worker with a fixed memory limit and holds two clones, so
  // each is as small as the diff allows: a short history (see DIFF_START_DEPTH)
  // and no checked-out files (it reads trees and blobs, never a path on disk). They
  // are made one after the other because a clone's peak is about three times
  // what it keeps. Measured on an 830-file repository: 17 MB at peak and 6 MB
  // kept for a tip-only clone, against 50 MB and 35 MB for the default shallow
  // clone.
  const diffClone = { ref: branch, depth: DIFF_START_DEPTH, noCheckout: true };
  const workspaceCloneResult = await cloneRepo(workspaceRemote, workspaceToken, logger, diffClone);
  if (!workspaceCloneResult.success) return err(workspaceCloneResult.error);
  const baseCloneResult = await cloneRepo(baseRemote, baseToken, logger, diffClone);
  if (!baseCloneResult.success) return err(baseCloneResult.error);

  const { fs: workspaceFs, dir: workspaceDir } = workspaceCloneResult.data;
  const { fs: baseFs } = baseCloneResult.data;

  // Fail closed on submodule content (#258) before doing any further work: the
  // base project is already vetted (import and every prior push go through this
  // same gate), so only the incoming workspace tree needs the check. Scanning
  // here -- ahead of the full file listing/content read below -- rejects with a
  // clear, structured error instead of leaving a change record stuck on an
  // opaque diff failure.
  const submoduleScan = await scanForSubmoduleContent(workspaceFs, branch, logger);
  if (!submoduleScan.success) return err(submoduleScan.error);
  if (submoduleScan.data.gitlinkPaths.length > 0 || submoduleScan.data.hasGitmodules) {
    logger.warn("Rejecting change: workspace contains unsupported submodule content", {
      workspaceRemote,
      gitlinkPaths: submoduleScan.data.gitlinkPaths,
      hasGitmodules: submoduleScan.data.hasGitmodules,
    });
    return err(submoduleUnsupportedError(submoduleScan.data));
  }

  // Resolve the workspace tip + its tree from the SAME clone the diff is computed
  // against, so callers can pin evaluation to this exact revision (#115 selects
  // this commit for the merge; SEC-2 asserts it hasn't moved). Resolving them
  // separately would open a TOCTOU window between the diff and the pin. The tree
  // oid is what lets a merge backend content-address the code it is about to land
  // against what was evaluated, closing the residual race between the pre-merge
  // tip check and the staged-tree read.
  const workspaceOidResult = await fromPromise(
    git.resolveRef({ fs: workspaceFs, dir: workspaceDir, ref: branch }),
  );
  if (!workspaceOidResult.success) {
    return err(new AppError("Failed to resolve workspace tip for diff", "GIT_ERROR", 500));
  }
  const workspaceOid = workspaceOidResult.data;
  // Same revision, exposed under both names for the two gate mechanisms.
  const workspaceSha = workspaceOid;
  const workspaceCommitResult = await fromPromise(
    git.readCommit({ fs: workspaceFs, dir: workspaceDir, oid: workspaceOid }),
  );
  if (!workspaceCommitResult.success) {
    return err(new AppError("Failed to read workspace tip commit for diff", "GIT_ERROR", 500));
  }
  const workspaceTreeOid = workspaceCommitResult.data.commit.tree;

  // Resolve the base tip too: readFileAtCommit feeds git.readBlob, whose `oid`
  // parameter does NOT resolve ref names (a ref string fails with NotFoundError,
  // silently dropping the file from the diff) — so both sides read at their
  // resolved tip commit, pinned to the same clone the file listing came from.
  const baseOidResult = await fromPromise(git.resolveRef({ fs: baseFs, dir: DIR, ref: branch }));
  if (!baseOidResult.success) {
    return err(new AppError("Failed to resolve base tip for diff", "GIT_ERROR", 500));
  }
  const baseOid = baseOidResult.data;

  const forkPoint = await findForkPoint({
    workspaceFs,
    baseFs,
    workspaceTip: workspaceOid,
    baseTip: baseOid,
    depth: { workspace: DIFF_START_DEPTH, base: DIFF_START_DEPTH },
    maxDepth: DIFF_MAX_HISTORY_DEPTH,
    deepen: {
      workspace: deepenClone(workspaceFs, workspaceToken, branch, logger),
      base: deepenClone(baseFs, baseToken, branch, logger),
    },
    branch,
  });
  if (!forkPoint.success) {
    logger.warn("No fork point for change diff", { baseRemote, workspaceRemote, baseOid });
    return err(forkPoint.error);
  }
  // Histories with nothing in common have no fork point to diff from, and the
  // two trees as they stand are the only comparison there is.
  const mergeBaseOid = forkPoint.data.kind === "found" ? forkPoint.data.oid : baseOid;
  // A fork point is in both clones; the project's tip, used when the histories
  // are unrelated, is only in the project's.
  const mergeBaseFs = mergeBaseOid === baseOid ? baseFs : workspaceFs;
  const [workspaceHistory, baseHistory] = await Promise.all([
    readKnownHistory(workspaceFs, workspaceOid),
    readKnownHistory(baseFs, baseOid),
  ]);
  const { behindBy, commits } = summarizeFork(
    workspaceHistory,
    baseHistory,
    forkPoint.data,
    mergeBaseOid,
  );

  const [workspaceFilesResult, baseFilesResult] = await Promise.all([
    listFilesAtCommit(workspaceFs, workspaceOid, logger),
    listFilesAtCommit(mergeBaseFs, mergeBaseOid, logger),
  ]);

  if (!workspaceFilesResult.success) return err(workspaceFilesResult.error);
  if (!baseFilesResult.success) return err(baseFilesResult.error);

  // Read only the blobs that differ. Equal oids are equal content, which the
  // diff skips anyway, and reading every file on both sides took most of the
  // time this function spends: about 7 of 10 seconds on an 830-file repository.
  const baseOids = new Map(baseFilesResult.data.map(([path, oid]) => [path, oid]));
  const workspaceOids = new Map(workspaceFilesResult.data.map(([path, oid]) => [path, oid]));
  const baseChanged = [...baseOids].filter(([path, oid]) => workspaceOids.get(path) !== oid);
  const workspaceChanged = [...workspaceOids].filter(([path, oid]) => baseOids.get(path) !== oid);

  const baseContent = new Map<string, string>();
  const workspaceContent = new Map<string, string>();

  await Promise.all([
    ...baseChanged.map(async ([path]) => {
      const contentResult = await readFileAtCommit(mergeBaseFs, mergeBaseOid, path, logger);
      if (contentResult.success) {
        baseContent.set(path, contentResult.data);
      }
    }),
    ...workspaceChanged.map(async ([path]) => {
      const contentResult = await readFileAtCommit(workspaceFs, workspaceOid, path, logger);
      if (contentResult.success) {
        workspaceContent.set(path, contentResult.data);
      }
    }),
  ]);

  const diff = buildUnifiedDiff(baseContent, workspaceContent, {
    base: new Map(baseFilesResult.data.map(([path, , mode]) => [path, mode])),
    workspace: new Map(workspaceFilesResult.data.map(([path, , mode]) => [path, mode])),
  });
  logger.info("Successfully generated diff between repos", {
    baseRemote,
    workspaceRemote,
    baseOid,
    mergeBaseOid,
    behindBy,
  });
  return ok({
    diff,
    workspaceOid,
    workspaceTreeOid,
    workspaceSha,
    baseOid,
    mergeBaseOid,
    behindBy,
    commits,
  });
}

/**
 * The unified diff between two sets of files, as text keyed by path.
 *
 * `modes` carries each side's git file modes; a path it does not name is a
 * plain file (`100644`), which is what every caller without a tree to read
 * modes from means.
 *
 * What this cannot carry is a file that is not text: both sides arrive already
 * decoded as UTF-8, so a binary file's bytes are gone before they get here.
 * Such a change still appears in the diff, but applying it does not reproduce
 * the file — which is why a consumer that rebuilds a tree from this checks the
 * result against the tree id it was given.
 */
/**
 * Whether one top-level entry of the tree (a file, a directory, a symlink)
 * differs between a workspace's tip and its project's.
 *
 * Compared as git objects: a directory's oid covers everything beneath it, so
 * equal oids and modes mean nothing under `name` differs, in any file, of any
 * type, however it is named. Nothing is recovered from diff text and no blob
 * has to be readable, which is what a check that guards something needs; the
 * unified diff skips files it cannot read as text.
 *
 * Against the project's tip, not the workspace's fork point: a workspace that
 * is behind can differ here through no change of its own, and reports that it
 * differs. For a guard that is the safe direction.
 */
export async function rootEntryDiffers(
  baseRemote: string,
  baseToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  logger: Logger,
  name: string,
  branch = "main",
  /** A clone of the workspace's `branch` the caller already holds, read instead
   * of cloning it again (Promote has one; SI-95). */
  reuse?: { fs: NodeFS },
): Promise<
  Result<
    { differs: boolean; workspaceOid: string; workspaceEntryOid: string | null; baseOid: string },
    AppError
  >
> {
  const tipOnly = { ref: branch, depth: 1, noCheckout: true };
  const workspaceClone =
    reuse !== undefined
      ? ok(reuse)
      : await cloneRepo(workspaceRemote, workspaceToken, logger, tipOnly);
  if (!workspaceClone.success) return err(workspaceClone.error);
  const baseClone = await cloneRepo(baseRemote, baseToken, logger, tipOnly);
  if (!baseClone.success) return err(baseClone.error);

  const entryAt = async (fs: NodeFS) => {
    const tip = await git.resolveRef({ fs, dir: DIR, ref: branch });
    const { tree } = await git.readTree({ fs, dir: DIR, oid: tip });
    const entry = tree.find((candidate) => candidate.path === name);
    return { tip, entry: entry ? `${entry.mode} ${entry.oid}` : null, oid: entry?.oid ?? null };
  };
  const read = await fromPromise(
    Promise.all([entryAt(workspaceClone.data.fs), entryAt(baseClone.data.fs)]),
  );
  if (!read.success) {
    logger.error("Failed to read a root tree entry", read.error, { name, branch });
    return err(new AppError(`Failed to read ${name} from the repository`, "GIT_ERROR", 500));
  }
  const [workspace, base] = read.data;
  return ok({
    differs: workspace.entry !== base.entry,
    workspaceOid: workspace.tip,
    workspaceEntryOid: workspace.oid,
    baseOid: base.tip,
  });
}

export function buildUnifiedDiff(
  baseFiles: Map<string, string>,
  workspaceFiles: Map<string, string>,
  modes?: { base: ReadonlyMap<string, number>; workspace: ReadonlyMap<string, number> },
): string {
  const diffParts: string[] = [];
  const paths = new Set([...baseFiles.keys(), ...workspaceFiles.keys()]);

  for (const path of [...paths].sort()) {
    const oldContent = baseFiles.get(path);
    const newContent = workspaceFiles.get(path);
    const part = fileDiff(
      path,
      oldContent === undefined
        ? undefined
        : { content: oldContent, mode: gitFileMode(modes?.base.get(path)) },
      newContent === undefined
        ? undefined
        : { content: newContent, mode: gitFileMode(modes?.workspace.get(path)) },
    );
    if (part !== null) diffParts.push(part);
  }

  return diffParts.join("\n");
}

/**
 * Build a unified diff of what a manual conflict resolution would change
 * relative to the project's current default-branch tip, without pushing
 * anything. This lets the resolution's content be run through the same
 * evaluator pipeline a normal Change goes through (buildEvaluators +
 * runEvaluation in ../services/change-flow) BEFORE resolveConflict commits it.
 *
 * Only reads the resolution's own file paths from project HEAD, not the whole
 * tree — every other path is untouched by a manual resolution and would
 * appear nowhere in the diff, so there is nothing worth spending a full-repo
 * read on. A resolution path absent from HEAD reads as a new-file addition.
 *
 * Returns the resolved base commit sha alongside the diff so callers can
 * record what revision the evaluation ran against (provenance) — the same
 * role `evaluatedSha` plays for a Change.
 */
export async function buildManualResolutionDiff(
  projectRemote: string,
  projectToken: string,
  resolutions: Array<{ file: string; content: string }>,
  branch: string,
  logger: Logger,
): Promise<Result<{ diff: string; baseSha: string }, AppError>> {
  const cloneResult = await cloneRepo(projectRemote, projectToken, logger, { ref: branch });
  if (!cloneResult.success) return err(cloneResult.error);
  const { fs, dir } = cloneResult.data;

  const baseOidResult = await fromPromise(git.resolveRef({ fs, dir, ref: branch }));
  if (!baseOidResult.success) {
    return err(
      new AppError("Failed to resolve project HEAD for resolution diff", "GIT_ERROR", 500),
    );
  }
  const baseOid = baseOidResult.data;

  const baseContent = new Map<string, string>();
  const resolvedContent = new Map<string, string>();
  for (const { file, content } of resolutions) {
    const readResult = await readFileAtCommit(fs, baseOid, file, logger);
    // A read failure (most commonly: the file doesn't exist on HEAD yet) is
    // treated as "no base content" so buildUnifiedDiff renders it as an
    // addition, matching getDiffBetweenRepos' handling of the same case.
    if (readResult.success) baseContent.set(file, readResult.data);
    resolvedContent.set(file, content);
  }

  return ok({ diff: buildUnifiedDiff(baseContent, resolvedContent), baseSha: baseOid });
}

/** A tag as listed from a cloned repo (see `collectRepoTags`). */
export interface RepoTagEntry {
  /** Tag name without the refs/tags/ prefix. */
  name: string;
  /** What refs/tags/<name> points at: the tag object for annotated tags, the
   * target itself for lightweight ones. */
  oid: string;
  /** The peeled target (normally a commit sha), or null when it could not be
   * determined (the tag object itself is missing locally). */
  targetSha: string | null;
  annotated: boolean;
  /** Annotated-tag message (first tag object in a peel chain). */
  message?: string;
  /** Annotated-tag tagger as "Name <email>". */
  tagger?: string;
  /** Annotated-tag tagger timestamp (epoch seconds). */
  timestamp?: number;
  /** True when the tag's target object is not present locally — e.g. it points
   * outside the shallow fetch window. The tag is still listed (degraded), never
   * an error. */
  unresolvable: boolean;
}

/**
 * List every refs/tags/* in an already-cloned repo, dereferencing annotated tags
 * to their target commit. Per-tag object reads are individually guarded: a tag
 * whose object (or target) is missing locally — a shallow clone can drop a
 * target outside the depth window — is returned with `unresolvable: true`
 * rather than failing the whole listing.
 */
export async function collectRepoTags(
  fs: NodeFS,
  dir: string,
  logger?: Logger,
): Promise<RepoTagEntry[]> {
  const names = await git.listTags({ fs, dir });
  const entries: RepoTagEntry[] = [];
  for (const name of [...names].sort()) {
    let oid: string;
    try {
      oid = await git.resolveRef({ fs, dir, ref: `refs/tags/${name}` });
    } catch (error) {
      // Ref file unreadable — nothing meaningful to show for this tag. Logged so
      // a corrupt ref store is distinguishable from a repo that simply has none.
      logger?.warn("Skipping tag with unresolvable ref", {
        tag: name,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const entry: RepoTagEntry = {
      name,
      oid,
      targetSha: null,
      annotated: false,
      unresolvable: false,
    };
    // Peel annotated tags (a chain, in the degenerate tag-of-tag case) down to
    // the target object. `current` lives outside the try so a missing TARGET
    // still yields the intended sha from the tag object we did read.
    let current = oid;
    try {
      // Peel until a non-tag target or a repeated oid (cycle) is hit — a
      // visited-oid set rather than a fixed hop cap so a valid, unusually long
      // tag-of-tag chain still resolves instead of being marked unresolvable.
      const visited = new Set<string>();
      let hop = 0;
      while (entry.targetSha === null) {
        if (visited.has(current)) break;
        visited.add(current);
        const obj = await git.readObject({ fs, dir, oid: current });
        if (obj.type === "tag") {
          const tag = obj.object as {
            object: string;
            message?: string;
            tagger?: { name: string; email: string; timestamp: number };
          };
          entry.annotated = true;
          if (hop === 0) {
            if (typeof tag.message === "string") entry.message = tag.message.trim();
            if (tag.tagger) {
              entry.tagger = `${tag.tagger.name} <${tag.tagger.email}>`;
              entry.timestamp = tag.tagger.timestamp;
            }
          }
          current = tag.object;
          hop++;
        } else {
          entry.targetSha = current;
        }
      }
      // A peel chain that never terminated (cycle) is unresolvable too.
      if (entry.targetSha === null) entry.unresolvable = true;
    } catch (error) {
      // The object at `current` is missing locally. If we peeled at least one
      // tag object, `current` names the intended target — record it, degraded.
      // Expected for a target outside the shallow window; logged at debug so a
      // corrupt object store is still traceable.
      logger?.debug("Tag target not present locally; listing it as unresolvable", {
        tag: name,
        oid: current,
        error: error instanceof Error ? error.message : String(error),
      });
      entry.targetSha = current === oid ? null : current;
      entry.unresolvable = true;
    }
    entries.push(entry);
  }
  return entries;
}

/** Result of {@link listRepoTags}. */
export interface ListRepoTagsResult {
  /** The tags actually listed — capped at {@link MAX_TAGS} when the remote
   * advertises more (see `truncated`). */
  tags: RepoTagEntry[];
  /** True when the remote advertised more than {@link MAX_TAGS} tags and the
   * fetch was capped — reported explicitly, never silent, so callers/UI can
   * show it rather than presenting a quietly-partial list as complete. */
  truncated: boolean;
  /** Total tags the remote advertised, independent of how many were fetched.
   * Equal to `tags.length` unless `truncated` is true. */
  totalTagCount: number;
}

/** What a tag listing shows for one tag, beyond its name and the oid its ref holds. */
export interface TagDetails {
  annotated: boolean;
  /** The object the tag resolves to, after peeling any tag objects. */
  targetSha: string;
  /** Annotated tags only. */
  message?: string;
  tagger?: string;
  timestamp?: number;
}

/**
 * Tag details keyed by the oid the tag's REF holds: the tag object for an
 * annotated tag, the target for a lightweight one.
 *
 * Everything in {@link TagDetails} follows from that one object, and an oid is
 * a hash of its object, so an entry is correct for as long as it is kept:
 * moving or re-creating a tag gives it a new oid and so a new key.
 */
export type TagDetailCache = {
  /** The details stored for `oid`, or null on a miss or any failure. */
  get(oid: string): Promise<TagDetails | null>;
  /** Best-effort store; never throws. */
  put(oid: string, details: TagDetails): Promise<void>;
};

/** Longest a listing waits for its tag details to be stored before answering. */
export const TAG_DETAIL_STORE_TIMEOUT_MS = 2_000;

/** Longest a listing waits on one batch of tag-detail cache reads before cloning instead. */
export const TAG_DETAIL_READ_TIMEOUT_MS = 2_000;

/** Tag-detail cache reads kept in flight at once while building a listing. */
const TAG_DETAIL_READ_BATCH = 20;

/** Longest a listing waits for tags to be resolved natively before cloning instead. */
export const TAG_NATIVE_RESOLVE_TIMEOUT_MS = 10_000;

/**
 * Resolves tag ref oids to their details without a clone (SI-42: the Artifacts
 * binding's native reads). An oid missing from the map could not be resolved
 * that way; null means the resolver could not run at all.
 */
export type TagDetailResolver = (oids: string[]) => Promise<Map<string, TagDetails> | null>;

/**
 * Builds a tag listing from advertised refs, cached details and, for tags the
 * cache does not hold, `resolve`. Returns null when any tag is still left
 * without details, so the caller clones.
 *
 * The advertisement is trusted for names and ref oids only. Whether a tag is
 * annotated, and what it peels to, come from the cache or the resolver — that
 * is, from something that read the object — and not from the remote's
 * `<name>^{}` entries: a remote that left those out would otherwise turn every
 * annotated tag into a lightweight one pointing at its tag object, with
 * nothing to show for it.
 *
 * Refs read through `listRefs` are the exception (SI-348): Artifacts reads each
 * tag object to list it, so a tag there without a peeled hash is lightweight
 * and needs no details, and an annotated tag's commit is its peeled hash.
 */
async function tagsFromAdvertisement(
  names: string[],
  advertised: AdvertisedRefs,
  cache: TagDetailCache | undefined,
  resolve: TagDetailResolver | undefined,
  logger: Logger,
  remote: string,
): Promise<{ tags: RepoTagEntry[]; resolvedNatively: number } | null> {
  if (names.length === 0) return { tags: [], resolvedNatively: 0 };
  const found = new Map<string, TagDetails>();
  // From `listRefs` (SI-348), a tag with no peeled hash is lightweight: its ref
  // is the target and there is nothing else to read. Only annotated tags need
  // the cache or the resolver, for their message and tagger.
  const pending: string[] = [];
  for (const name of names) {
    const oid = advertised.tags[name] as string;
    if (advertised.native && advertised.peeledTags[name] === undefined) {
      found.set(oid, { annotated: false, targetSha: oid });
    } else {
      pending.push(name);
    }
  }
  if (pending.length > 0 && !cache && !resolve) return null;
  const missing: string[] = [];
  // In batches. Without a resolver, stop at the first miss: one uncached tag
  // sends the whole listing to the clone, so reads past it are paid for and
  // thrown away. With one, read on and resolve every miss together.
  for (let start = 0; cache && start < pending.length; start += TAG_DETAIL_READ_BATCH) {
    const batchNames = pending.slice(start, start + TAG_DETAIL_READ_BATCH);
    // Bounded like the store below: a cache that stalls must not hold the
    // listing. A batch that does not answer in time counts as misses.
    const read = await fromPromise(
      withTimeout(
        Promise.all(batchNames.map((name) => cache.get(advertised.tags[name] as string))),
        TAG_DETAIL_READ_TIMEOUT_MS,
        "listRepoTags: reading tag details",
      ),
    );
    const batch = read.success ? read.data : batchNames.map(() => null);
    for (const [index, details] of batch.entries()) {
      const oid = advertised.tags[batchNames[index] as string] as string;
      if (details !== null) found.set(oid, details);
      else if (!resolve) return null;
      else missing.push(oid);
    }
  }
  if (!cache) missing.push(...pending.map((name) => advertised.tags[name] as string));

  let resolvedNatively = 0;
  const unique = [...new Set(missing)];
  if (unique.length > 0 && resolve) {
    const resolved = await fromPromise(
      withTimeout(resolve(unique), TAG_NATIVE_RESOLVE_TIMEOUT_MS, "listRepoTags: native resolve"),
    );
    if (!resolved.success || resolved.data === null) return null;
    const answered: [string, TagDetails][] = [];
    for (const oid of unique) {
      const details = resolved.data.get(oid);
      if (details === undefined) {
        logger.info("A tag could not be read natively; listing tags by cloning", { remote, oid });
        return null;
      }
      found.set(oid, details);
      answered.push([oid, details]);
    }
    resolvedNatively = answered.length;
    if (cache) await storeTagDetails(cache, answered, logger, remote);
  }

  const tags: RepoTagEntry[] = [];
  for (const name of names) {
    const oid = advertised.tags[name] as string;
    const details = found.get(oid);
    if (details === undefined) return null;
    // `listRefs` peels each annotated tag itself, so its commit is taken from
    // there; the tag object (cached or resolved) still gives the message.
    const peeled = advertised.native ? advertised.peeledTags[name] : undefined;
    tags.push({
      name,
      oid,
      ...details,
      ...(peeled !== undefined && details.annotated ? { targetSha: peeled } : {}),
      unresolvable: false,
    });
  }
  return { tags, resolvedNatively };
}

/**
 * Stores tag details in `cache`, bounded: the listing is already in hand, and a
 * store that hangs must not hold the response. Whatever is not stored in time is
 * read again by the next listing.
 */
async function storeTagDetails(
  cache: TagDetailCache,
  entries: [oid: string, details: TagDetails][],
  logger: Logger,
  remote: string,
): Promise<void> {
  const stored = await fromPromise(
    withTimeout(
      Promise.all(entries.map(([oid, details]) => cache.put(oid, details))),
      TAG_DETAIL_STORE_TIMEOUT_MS,
      "listRepoTags: storing tag details",
    ),
  );
  if (!stored.success) {
    logger.warn("Tag details were not all stored", {
      remote,
      error: stored.error instanceof Error ? stored.error.message : String(stored.error),
    });
  }
}

/**
 * Lists the tags in a repository.
 *
 * Tag names and ref oids come from the ref advertisement — one handshake, no
 * object data — and the rest of each entry from `opts.detailCache`, or, for a
 * tag not listed before, from `opts.resolveDetails` (native reads, SI-42),
 * whose answers are then cached. A repository with no tags, or whose tags have
 * all been listed or resolved, is not cloned. Cloning to list tags cost seconds
 * on every request, including for a repository with no tags at all.
 *
 * A tag neither source can describe needs its object read by the clone below:
 * shallow, followed by a tags-only fetch (per-tag `singleBranch` fetches, never
 * a whole-branches pull). A tag whose target lies outside the shallow window is
 * then reported with `unresolvable: true` rather than raising; see
 * `collectRepoTags`. What the clone resolves is stored in the cache, so the
 * next listing does not repeat it.
 *
 * Either way the listing is capped at {@link MAX_TAGS}, keeping the
 * highest-sorting names; a remote with more comes back with `truncated: true`
 * rather than silently dropping the excess.
 *
 * With `opts.artifacts`, an Artifacts repository's tags are read with
 * `listRefs` (SI-348) and the token is minted only for the clone.
 *
 * @param remote - The repository's remote URL
 * @param token - The authentication token for the remote, or its minter
 * @returns The repository's tag entries, plus truncation info
 */
export async function listRepoTags(
  remote: string,
  token: RepoToken,
  logger: Logger,
  httpClient: HttpClient = http,
  opts: {
    detailCache?: TagDetailCache;
    resolveDetails?: TagDetailResolver;
    artifacts?: ArtifactsNamespace;
  } = {},
): Promise<Result<ListRepoTagsResult, AppError>> {
  logger.debug("Listing repo tags", { remote });

  const advertised = await readRefs(remote, token, logger, {
    artifacts: opts.artifacts,
    httpClient,
  });
  if (!advertised.success) return err(advertised.error);

  // Same order and same truncation rule as the `includeTags` clone, so the two
  // paths list the same tags.
  const allNames = Object.keys(advertised.data.tags).sort();
  const advertisedTotal = allNames.length;
  const names = advertisedTotal > MAX_TAGS ? allNames.slice(-MAX_TAGS) : allNames;
  const fromAdvertisement = await tagsFromAdvertisement(
    names,
    advertised.data,
    opts.detailCache,
    opts.resolveDetails,
    logger,
    remote,
  );
  if (fromAdvertisement !== null) {
    const capped = advertisedTotal > MAX_TAGS;
    if (capped) {
      logger.warn("Tag listing truncated at MAX_TAGS", {
        remote,
        totalTagCount: advertisedTotal,
        returnedTagCount: fromAdvertisement.tags.length,
      });
    }
    logger.info("Successfully listed repo tags", {
      remote,
      tagCount: fromAdvertisement.tags.length,
      truncated: capped,
      source: fromAdvertisement.resolvedNatively > 0 ? "native" : "advertisement",
      resolvedNatively: fromAdvertisement.resolvedNatively,
    });
    return ok({ tags: fromAdvertisement.tags, truncated: capped, totalTagCount: advertisedTotal });
  }

  const cloneToken = await repoTokenValue(token);
  if (!cloneToken.success) return err(cloneToken.error);
  const cloneResult = await cloneRepo(
    remote,
    cloneToken.data,
    logger,
    { includeTags: true },
    httpClient,
  );
  if (!cloneResult.success) return err(cloneResult.error);

  const collected = await fromPromise(
    collectRepoTags(cloneResult.data.fs, cloneResult.data.dir, logger),
  );
  if (!collected.success) {
    logger.error("Failed to collect repo tags", collected.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to list tags", collected.error));
  }

  if (opts.detailCache) {
    // A tag that did not resolve is not stored at all, so a later listing gets
    // another chance at it.
    const resolved = collected.data.flatMap((tag): [string, TagDetails][] =>
      tag.unresolvable || tag.targetSha === null
        ? []
        : [
            [
              tag.oid,
              {
                annotated: tag.annotated,
                targetSha: tag.targetSha,
                ...(tag.message !== undefined ? { message: tag.message } : {}),
                ...(tag.tagger !== undefined ? { tagger: tag.tagger } : {}),
                ...(tag.timestamp !== undefined ? { timestamp: tag.timestamp } : {}),
              },
            ],
          ],
    );
    await storeTagDetails(opts.detailCache, resolved, logger, remote);
  }

  const truncated = cloneResult.data.tagsTruncated ?? false;
  const totalTagCount = cloneResult.data.totalTagCount ?? collected.data.length;
  if (truncated) {
    logger.warn("Tag listing truncated at MAX_TAGS", {
      remote,
      totalTagCount,
      returnedTagCount: collected.data.length,
    });
  }

  logger.info("Successfully listed repo tags", {
    remote,
    tagCount: collected.data.length,
    truncated,
    source: "clone",
  });
  return ok({ tags: collected.data, truncated, totalTagCount });
}

/**
 * Hard cap on how many branches a listing returns.
 *
 * Unlike {@link MAX_TAGS} this is not a subrequest budget: branch listing reads
 * the ref advertisement and nothing else (see {@link listRepoBranches}), so a
 * repo with ten thousand branches costs the same two subrequests as one with
 * three. The cap bounds the RESPONSE — the JSON body, the `<select>` the UI
 * renders from it, and the manifest a backup records — rather than the request
 * count. Truncation is reported, never silent.
 */
export const MAX_BRANCHES = 200;

/** One entry in a branch listing: the branch name and the commit it points at.
 *
 * There is deliberately no `unresolvable` flag, unlike {@link RepoTagEntry}. A
 * tag can be unresolvable because it peels to a target outside a shallow
 * clone's window; a branch tip read from the ref advertisement IS the oid the
 * remote holds, so the state cannot arise. */
export interface RepoBranchEntry {
  name: string;
  oid: string;
}

/** Result of {@link listRepoBranches}. */
export interface ListRepoBranchesResult {
  /** The branches listed, ascending by name, capped at {@link MAX_BRANCHES}. */
  branches: RepoBranchEntry[];
  /** True when the remote advertised more than {@link MAX_BRANCHES} branches
   * and the listing was capped — reported so callers show it rather than
   * presenting a quietly-partial list as complete. */
  truncated: boolean;
  /** Total branches the remote advertised, independent of how many are listed. */
  totalBranchCount: number;
}

/**
 * Branch and tag names a remote currently holds, from one git ref handshake or
 * one `listRefs` listing (SI-348).
 */
export interface AdvertisedRefs {
  branches: Record<string, string>;
  /** Tag name -> the oid `refs/tags/<name>` points at. For an annotated tag
   * that is the TAG OBJECT, not the commit — see {@link AdvertisedRefs.peeledTags}. */
  tags: Record<string, string>;
  /** Tag name -> the commit an annotated tag peels to, from the remote's own
   * `<name>^{}` advertisement. Absent for a lightweight tag, whose `tags` entry
   * is already the commit. */
  peeledTags: Record<string, string>;
  /**
   * Set when the refs were read through the Artifacts binding's `listRefs`,
   * which reads every tag object: `peeledTags` then holds an entry for every
   * annotated tag, so a tag without one is lightweight. A handshake makes no
   * such promise (a remote may leave its `^{}` lines out).
   */
  native?: true;
}

/**
 * Reads a remote's advertised `refs/heads/*` and `refs/tags/*` in a single
 * handshake — two subrequests, no object data, nothing written to memory.
 *
 * This is the whole read path for branches. Listing them by CLONING, the way
 * tags are listed, does not work: isomorphic-git translates fetched head refs
 * through the remote's refspec into `refs/remotes/origin/*`, so a clone's
 * `refs/heads/` holds exactly one branch — the one it checked out — no matter
 * how many were fetched. The advertisement already carries every branch name
 * and its tip oid, which is all a listing needs.
 */
export async function readAdvertisedRefs(
  remote: string,
  token: string,
  logger: Logger,
  httpClient: HttpClient = http,
): Promise<Result<AdvertisedRefs, AppError>> {
  const infoResult = await fromPromise(
    withTimeout(
      git.getRemoteInfo({ http: httpClient, url: remote, onAuth: makeAuth(token) }),
      TAG_FETCH_TIMEOUT_MS,
      "readAdvertisedRefs: git.getRemoteInfo",
    ),
  );
  if (!infoResult.success) {
    logger.error("Failed to read remote ref advertisement", infoResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to read remote refs", infoResult.error));
  }

  const refs = infoResult.data.refs as { heads?: RemoteRefTree; tags?: RemoteRefTree } | undefined;
  // `<name>^{}` is the remote advertising an annotated tag's PEELED commit
  // alongside the tag object itself. It is not a ref name, so it never enters
  // `tags` — but it is exactly what a branch must point at when someone
  // branches from an annotated tag, so it is kept separately rather than
  // discarded.
  const tags: Record<string, string> = {};
  const peeledTags: Record<string, string> = {};
  for (const [name, oid] of Object.entries(flattenRefTree(refs?.tags))) {
    if (name.endsWith("^{}")) {
      peeledTags[name.slice(0, -3)] = oid;
    } else {
      tags[name] = oid;
    }
  }
  return ok({ branches: flattenRefTree(refs?.heads), tags, peeledTags });
}

/**
 * {@link readAdvertisedRefs}, or the binding's `listRefs` when `artifacts` is
 * given for an Artifacts remote (SI-348); see `readRefsPreferNative`.
 */
async function readRefs(
  remote: string,
  token: RepoToken,
  logger: Logger,
  opts: { artifacts?: ArtifactsNamespace | undefined; httpClient: HttpClient },
): Promise<Result<AdvertisedRefs, AppError>> {
  return readRefsPreferNative(remote, token, logger, opts.artifacts, (value) =>
    readAdvertisedRefs(remote, value, logger, opts.httpClient),
  );
}

/**
 * Whether `name` may be used as a branch name on a project repo.
 *
 * Git's own ref rules ({@link isValidRefName}) plus one Stratum restriction:
 * `HEAD` is refused. Git would accept `refs/heads/HEAD`, but it collides with
 * the symbolic ref every client resolves to find the default branch, and a
 * repository carrying it misbehaves in ways that are not this product's to
 * explain. Tags keep accepting it — a backup holding one must stay restorable.
 */
export function isValidBranchName(name: unknown): name is string {
  return isValidRefName(name) && name !== "HEAD";
}

/**
 * Lists a repository's branches, newest advertisement, no clone.
 *
 * @param defaultBranch - The project's resolved default branch. Used only to
 * decide what survives truncation: it is always retained, because a listing
 * that dropped the one branch every other operation resolves would be worse
 * than useless. The rest are taken in ascending name order — unlike tags there
 * is no version ordering to exploit, so any stable rule is arbitrary and this
 * one is at least predictable.
 */
export async function listRepoBranches(
  remote: string,
  token: RepoToken,
  logger: Logger,
  defaultBranch: string,
  httpClient: HttpClient = http,
  opts: { artifacts?: ArtifactsNamespace } = {},
): Promise<Result<ListRepoBranchesResult, AppError>> {
  logger.debug("Listing repo branches", { remote });

  const advertised = await readRefs(remote, token, logger, {
    artifacts: opts.artifacts,
    httpClient,
  });
  if (!advertised.success) return err(advertised.error);

  const entries = Object.entries(advertised.data.branches)
    .map(([name, oid]) => ({ name, oid }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const totalBranchCount = entries.length;
  const truncated = totalBranchCount > MAX_BRANCHES;
  let branches = entries;
  if (truncated) {
    const isDefault = (entry: RepoBranchEntry): boolean => entry.name === defaultBranch;
    const defaultEntry = entries.find(isDefault);
    const rest = entries.filter((entry) => !isDefault(entry));
    branches = defaultEntry
      ? [defaultEntry, ...rest.slice(0, MAX_BRANCHES - 1)].sort((a, b) =>
          a.name.localeCompare(b.name),
        )
      : rest.slice(0, MAX_BRANCHES);
    logger.warn("Remote branch count exceeds MAX_BRANCHES; truncating listing", {
      remote,
      totalBranchCount,
      returnedBranchCount: branches.length,
      maxBranches: MAX_BRANCHES,
    });
  }

  logger.info("Successfully listed repo branches", {
    remote,
    branchCount: branches.length,
    truncated,
  });
  return ok({ branches, truncated, totalBranchCount });
}

/** How a requested `?ref=` failed to resolve to exactly one branch. */
export type RefResolutionFailure =
  | { kind: "invalid"; name: string }
  | { kind: "not-found"; name: string }
  | { kind: "ambiguous"; name: string };

/**
 * Resolves a caller-supplied ref to a branch that exists on the remote.
 *
 * Ambiguity is REJECTED, not resolved. `cloneRepo` hands `ref` to `git.clone`,
 * which walks isomorphic-git's `refpaths` — and that list checks
 * `refs/tags/<ref>` BEFORE `refs/heads/<ref>`. A repo holding both
 * `refs/tags/v1` and `refs/heads/v1` would pass a branch-name check and then
 * clone the TAG, serving one tree under a URL that names the other. The same
 * advertisement already carries both namespaces, so the collision is detectable
 * for free and is reported rather than silently picked.
 */
export async function resolveBranchRef(
  remote: string,
  token: RepoToken,
  logger: Logger,
  name: string,
  httpClient: HttpClient = http,
  opts: { artifacts?: ArtifactsNamespace } = {},
): Promise<Result<RepoBranchEntry, RefResolutionFailure | AppError>> {
  if (!isValidBranchName(name)) return err({ kind: "invalid", name } as const);

  const advertised = await readRefs(remote, token, logger, {
    artifacts: opts.artifacts,
    httpClient,
  });
  if (!advertised.success) return err(advertised.error);

  const oid = advertised.data.branches[name];
  if (oid === undefined) return err({ kind: "not-found", name } as const);
  if (advertised.data.tags[name] !== undefined) {
    logger.warn("Refusing an ambiguous ref that names both a branch and a tag", { remote, name });
    return err({ kind: "ambiguous", name } as const);
  }
  return ok({ name, oid });
}

/**
 * An empty in-memory repository holding a single local ref, `refs/heads/<name>`
 * at `oid`, for a push that changes a ref and sends no objects (SI-45).
 *
 * isomorphic-git's `push` only reads the local object store to work out which
 * objects to send. When the target oid is already one of the remote's
 * advertised ref tips, that answer is "none", so the request is the receive-pack
 * ref command and an empty pack; and a delete never sends objects at all. All
 * `push` needs locally in both cases is a ref it can resolve, which this
 * supplies without cloning anything. The oid is not checked here: callers pass
 * only oids the remote itself just advertised.
 */
async function refOnlyRepo(
  name: string,
  oid: string,
): Promise<Result<{ fs: NodeFS; dir: string }, Error>> {
  const fs = new MemoryFS().toNodeFS();
  const ready = await fromPromise(
    (async () => {
      await git.init({ fs, dir: DIR });
      await git.writeRef({ fs, dir: DIR, ref: `refs/heads/${name}`, value: oid, force: true });
    })(),
  );
  if (!ready.success) return err(ready.error);
  return ok({ fs, dir: DIR });
}

/** Why {@link createBranchRef} or {@link deleteBranchRef} refused. */
export type BranchWriteFailure =
  | { kind: "invalid-name"; name: string }
  | { kind: "exists"; name: string }
  | { kind: "conflicts-with"; name: string; existing: string }
  | { kind: "not-found"; name: string }
  | { kind: "default-branch"; name: string }
  | { kind: "no-default-branch"; name: string }
  | { kind: "bad-start-point"; startPoint: string };

/**
 * Creates `refs/heads/<name>` on a project remote, pointing at an object the
 * repository ALREADY holds.
 *
 * That restriction is the security property, not a convenience: a branch push
 * here goes straight to the Artifacts remote with a minted write token and
 * never passes through `src/routes/git-http.ts`, so the change gate cannot
 * vet it. Because the ref can only ever be aimed at an existing object, there
 * is nothing for it to smuggle in — no unevaluated content enters, and the
 * gate's guarantee is untouched. Enforcement is this function; there is no
 * second line of defence behind it.
 *
 * It is also what keeps backup whole. Every reachable start point — the default
 * tip, another branch's tip (inductively), a tag's tip, or a commit in the
 * default branch's history — is already inside the object set `walkRepoObjects`
 * packs, so a created branch never needs objects the snapshot does not have.
 *
 * The existence pre-check is load-bearing and cannot be replaced by the push:
 * a non-forced `git.push` does NOT reject an existing branch when the new oid
 * is a descendant of its tip — it fast-forwards it, and reports success. The
 * push is only the backstop for a branch created between the check and the
 * write.
 *
 * @param opts.startPoint - A branch name or a full 40-hex commit sha. Omitted
 * means the default branch's tip. A TAG NAME is refused — see
 * `resolveStartPoint` for why (a tag can point at a blob, its peel is not
 * advertised by receive-pack, and it may sit outside both the default branch's
 * history and a backup's capped tag fetch). A short sha is refused too: it
 * would have to be resolved against history this function has not fetched, and
 * guessing is exactly what the invariant above forbids.
 */
export async function createBranchRef(
  remote: string,
  token: RepoToken,
  logger: Logger,
  opts: {
    name: string;
    startPoint?: string;
    defaultBranch: string;
    /**
     * Reads the refs with the binding's `listRefs` (SI-348), so a minter
     * passed as `token` is minted once, for the clone or push alone.
     */
    artifacts?: ArtifactsNamespace;
    /**
     * Answers whether a raw sha is on the default branch's history without a
     * clone (SI-211): the route passes the Artifacts native read. Only
     * `found` skips the clone; `missing` refuses at once; anything else
     * leaves the clone's check in charge.
     */
    startPointInHistory?: StartPointInHistory;
  },
  httpClient: HttpClient = http,
): Promise<Result<RepoBranchEntry, BranchWriteFailure | AppError>> {
  const { name, startPoint, defaultBranch, startPointInHistory, artifacts } = opts;
  if (!isValidBranchName(name)) return err({ kind: "invalid-name", name } as const);

  const advertised = await readRefs(remote, token, logger, { artifacts, httpClient });
  if (!advertised.success) return err(advertised.error);
  if (advertised.data.branches[name] !== undefined) {
    return err({ kind: "exists", name } as const);
  }
  // Refs are files in a directory tree, so `feature` and `feature/x` cannot
  // both exist — one would have to be a file and a directory at once. The
  // remote refuses the second, and isomorphic-git surfaces that as a
  // `GitPushError` the caller would see as an opaque 502. The advertisement
  // already in hand answers it for free, and with the name that collides.
  const collision = Object.keys(advertised.data.branches).find(
    (existing) => existing.startsWith(`${name}/`) || name.startsWith(`${existing}/`),
  );
  if (collision !== undefined) {
    return err({ kind: "conflicts-with", name, existing: collision } as const);
  }

  const resolved = await resolveStartPoint(
    remote,
    token,
    logger,
    {
      name,
      startPoint,
      defaultBranch,
      advertised: advertised.data,
      ...(startPointInHistory !== undefined ? { startPointInHistory } : {}),
    },
    httpClient,
  );
  if (!resolved.success) return err(resolved.error);
  const ref = `refs/heads/${name}`;

  if (resolved.data.kind === "no-objects") {
    // A historical commit the remote holds but does not advertise (SI-211).
    // isomorphic-git's push would walk the local object graph from it and find
    // nothing, so the ref command goes out by hand with an empty pack.
    const { oid } = resolved.data;
    const pushToken = await repoTokenValue(token);
    if (!pushToken.success) return err(pushToken.error);
    const pushed = await pushRefWithoutObjects(remote, pushToken.data, ref, oid, httpClient);
    if (pushed.success) {
      logger.info("Created branch", { remote, name, oid, from: "history" });
      return ok({ name, oid });
    }
    if (pushed.error.kind === "rejected") {
      // The ref command claims the branch does not exist yet, so a refusal is
      // most often a branch someone made after the pre-check. The remote can
      // also refuse for its own reasons, which a different name won't fix, so
      // the answer is "exists" only when the branch is there now.
      const now = await readRefs(remote, token, logger, { artifacts, httpClient });
      if (now.success && now.data.branches[name] !== undefined) {
        logger.warn("Remote refused the branch ref update; the branch exists now", {
          remote,
          name,
          reason: pushed.error.reason,
        });
        return err({ kind: "exists", name } as const);
      }
      logger.error("Remote refused the branch ref update", undefined, {
        remote,
        name,
        oid,
        reason: pushed.error.reason,
      });
      return err(
        new ExternalServiceError("Git", `The remote refused the branch: ${pushed.error.reason}`),
      );
    }
    logger.error("Failed to push new branch", pushed.error.error, { remote, name, oid });
    return err(new ExternalServiceError("Git", "Failed to create branch", pushed.error.error));
  }
  const { oid, fs, dir } = resolved.data;

  const written = await fromPromise(git.writeRef({ fs, dir, ref, value: oid, force: true }));
  if (!written.success) {
    logger.error("Failed to write local branch ref", written.error, { remote, name });
    return err(new ExternalServiceError("Git", "Failed to write branch ref", written.error));
  }

  const pushToken = await repoTokenValue(token);
  if (!pushToken.success) return err(pushToken.error);

  // Set when the push's own advertisement shows the branch already exists.
  let createdMeanwhile = false;
  const pushed = await fromPromise(
    git.push({
      fs,
      dir,
      http: httpClient,
      url: remote,
      ref,
      remoteRef: ref,
      // Never forced. The branch did not exist a moment ago; if it does now,
      // another writer won the race and must not be overwritten.
      force: false,
      // Narrows that race further. A non-forced push still fast-forwards an
      // existing branch, and from a repository holding no objects it cannot
      // even check whether it would, so stop before sending anything if the
      // branch appeared since the pre-check. A branch that appears after this
      // point is refused by the remote itself: the ref command claims the
      // branch does not exist yet.
      onPrePush: ({ remoteRef: target }) => {
        createdMeanwhile = !/^0{40}$/.test(target.oid);
        return !createdMeanwhile;
      },
      onAuth: makeAuth(pushToken.data),
    }),
  );
  if (!pushed.success) {
    if (createdMeanwhile) {
      logger.warn("Branch appeared before the push; not overwriting it", { remote, name });
      return err({ kind: "exists", name } as const);
    }
    // A rejection means the remote refused the ref update — the branch was
    // created between the pre-check above and this push, and a non-forced push
    // will not clobber it. Anything else (network, auth, a broken remote) is
    // NOT a conflict, and reporting it as one would tell a caller to pick a
    // different name for a problem a different name cannot fix.
    // Two different rejections mean the same thing to a caller. isomorphic-git
    // throws `PushRejectedError` from its own pre-flight check, and
    // `GitPushError` when the REMOTE answers `ng <ref>` — matching only the
    // first reports a refused ref update as a 502.
    if (
      matchesGitError(pushed.error, GitErrors.PushRejectedError) ||
      matchesGitError(pushed.error, GitErrors.GitPushError)
    ) {
      logger.warn("Remote refused the branch ref update", { remote, name });
      return err({ kind: "exists", name } as const);
    }
    logger.error("Failed to push new branch", pushed.error, { remote, name, oid });
    return err(new ExternalServiceError("Git", "Failed to create branch", pushed.error));
  }

  logger.info("Created branch", { remote, name, oid });
  return ok({ name, oid });
}

/**
 * Resolves a create request's start point to an oid already in the repository,
 * and hands back the local repository the push must be made from.
 *
 * The repository comes back with the oid rather than being made separately, and
 * what it holds is not incidental. `git.push` sends a ref update alone when the target
 * oid is one the remote already advertises; when it is not — a historical
 * commit — it walks the local object graph from that oid down to something the
 * remote knows, and that walk fails if the commit sits outside the clone's
 * window. Verifying a sha against full history and then pushing from a
 * SHALLOW clone would therefore pass every check and fail at the push, on
 * exactly the old commits this option exists to branch from.
 *
 * So: a start point named in the advertisement is already a remote-known tip
 * and needs no objects, so it is pushed from an empty repository holding only
 * the new ref (`refOnlyRepo`, SI-45). A raw sha is first looked for on the
 * default branch's first-parent history with a native read (SI-211); when it
 * is there, the remote holds it with all its history, so the ref command goes
 * out by hand with an empty pack and nothing is cloned. Otherwise it needs full
 * history, and is verified in the same clone it will be pushed from.
 *
 * KNOWN NARROWNESS, deliberate: `cloneRepo` is `singleBranch`, so `fullHistory`
 * means the complete history OF THE DEFAULT BRANCH. A raw sha reachable only
 * from some other branch is therefore reported `bad-start-point` even though
 * the repository holds it. That direction is the safe one — the check fails
 * closed, never admitting an object the repo lacks — and no path here can
 * currently produce such a commit: every branch this API creates points at the
 * default tip, another branch's tip, or a sha already in default history, so
 * branch tips stay reachable from the default branch by induction, and both
 * import and restore write a single branch's history. Widening the fetch to
 * every advertised branch would multiply the clone (the whole tree lands in
 * worker memory) against a ~1000-subrequest budget, to validate one sha. If a
 * path ever does introduce divergent branch history — a force-push gate, or a
 * default-branch switch — this becomes reachable and wants revisiting.
 */
async function resolveStartPoint(
  remote: string,
  token: RepoToken,
  logger: Logger,
  ctx: {
    name: string;
    startPoint?: string;
    defaultBranch: string;
    advertised: AdvertisedRefs;
    startPointInHistory?: StartPointInHistory;
  },
  httpClient: HttpClient,
): Promise<
  Result<
    { kind: "local"; oid: string; fs: NodeFS; dir: string } | { kind: "no-objects"; oid: string },
    BranchWriteFailure | AppError
  >
> {
  const { name, startPoint, defaultBranch, advertised } = ctx;

  // Nothing can be branched from a repository whose own default branch the
  // remote does not advertise — an empty repo, or a project whose recorded
  // `sourceDefaultBranch` has drifted from reality. Answered here, before any
  // clone, so the caller gets a named refusal instead of the 502 a clone of a
  // ref that isn't there would produce.
  const defaultTip = advertised.branches[defaultBranch];
  if (defaultTip === undefined) {
    return err({ kind: "no-default-branch", name: defaultBranch } as const);
  }

  // A branch tip, and only a branch tip. Tags are deliberately NOT accepted as
  // start points:
  //
  //  - A tag can point at a blob or a tree (git.git's own `junio-gpg-pub`
  //    does), and `refs/heads/x` at a blob is a branch no client can check out.
  //  - An annotated tag's peeled commit is advertised by upload-pack but NOT by
  //    receive-pack, so `git.push` cannot tell the remote already has it and
  //    walks the local object graph instead — which fails whenever that commit
  //    lies outside the shallow window.
  //  - The tag itself may sit outside the default branch's history, and may not
  //    even be in a backup: the tag fetch is capped at MAX_TAGS. A branch
  //    created there would vanish on restore.
  //
  // A full sha covers the real use (branch from an old commit) with none of
  // this, because it is verified against history that is actually present.
  const advertisedOid = startPoint === undefined ? defaultTip : advertised.branches[startPoint];

  if (advertisedOid !== undefined) {
    // Cheap path: the oid is a ref tip receive-pack advertises, so the push
    // sends a ref update and no objects, and needs no clone at all.
    const repo = await refOnlyRepo(name, advertisedOid);
    if (!repo.success) {
      logger.error("Failed to prepare a ref-only push", repo.error, { remote, name });
      return err(new ExternalServiceError("Git", "Failed to prepare branch ref", repo.error));
    }
    return ok({ kind: "local" as const, oid: advertisedOid, ...repo.data });
  }

  if (startPoint === undefined || !/^[0-9a-f]{40}$/.test(startPoint)) {
    return err({ kind: "bad-start-point", startPoint: startPoint ?? defaultBranch } as const);
  }

  // A raw sha found on the default branch's first-parent history by a native
  // read needs no clone: the remote holds it and every object under it, and
  // backup packs it (SI-211). Anything short of that is settled by the clone.
  if (ctx.startPointInHistory !== undefined) {
    const native = await ctx.startPointInHistory(startPoint);
    if (native === "found") return ok({ kind: "no-objects" as const, oid: startPoint });
    if (native === "missing") {
      logger.warn("Rejecting a start point the repository does not hold", { remote, startPoint });
      return err({ kind: "bad-start-point", startPoint } as const);
    }
    logger.info("Start point not settled natively; cloning to check it", {
      remote,
      startPoint,
      native,
    });
  }

  const cloneToken = await repoTokenValue(token);
  if (!cloneToken.success) return err(cloneToken.error);
  const clone = await cloneRepo(
    remote,
    cloneToken.data,
    logger,
    { ref: defaultBranch, fullHistory: true },
    httpClient,
  );
  if (!clone.success) return err(clone.error);
  const object = await fromPromise(
    git.readObject({ fs: clone.data.fs, dir: clone.data.dir, oid: startPoint }),
  );
  if (!object.success || object.data.type !== "commit") {
    logger.warn("Rejecting a start point that is not a commit in this repository", {
      remote,
      startPoint,
    });
    return err({ kind: "bad-start-point", startPoint } as const);
  }
  return ok({ kind: "local" as const, oid: startPoint, fs: clone.data.fs, dir: clone.data.dir });
}

/** What a native read says about a raw start point; see `createBranchRef`. */
export type StartPointInHistory = (
  sha: string,
) => Promise<"found" | "not-found" | "missing" | "unknown">;

/** An empty version 2 packfile: the header, no objects, and its SHA-1. */
async function emptyPack(): Promise<Uint8Array> {
  const header = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", header));
  const pack = new Uint8Array(header.byteLength + digest.byteLength);
  pack.set(header, 0);
  pack.set(digest, header.byteLength);
  return pack;
}

/**
 * Most bytes read from a receive-pack answer to a ref-only push. Its
 * report-status is a few lines; anything this big is not one, and reading on
 * would only hold the Worker's memory.
 */
const MAX_REPORT_STATUS_BYTES = 64 * 1024;

async function readResponseBody(
  body: AsyncIterableIterator<Uint8Array> | undefined,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (body) {
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > MAX_REPORT_STATUS_BYTES) {
        throw new Error(`receive-pack answer is over ${MAX_REPORT_STATUS_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Create `ref` at `oid` with a receive-pack request carrying the ref command
 * and an empty pack (SI-211). Only for an oid the remote already holds with
 * all its history: the remote's connectivity check refuses anything else.
 * The old value is zeros, so a ref that exists by now is refused, never
 * moved.
 */
async function pushRefWithoutObjects(
  remote: string,
  token: string,
  ref: string,
  oid: string,
  httpClient: HttpClient,
): Promise<
  Result<void, { kind: "rejected"; reason: string } | { kind: "error"; error: AppError }>
> {
  const command = encodePktLine(`${ZERO_OID} ${oid} ${ref}\0report-status\n`);
  const pack = await emptyPack();
  const body = new Uint8Array(command.byteLength + FLUSH_PKT.byteLength + pack.byteLength);
  body.set(command, 0);
  body.set(FLUSH_PKT, command.byteLength);
  body.set(pack, command.byteLength + FLUSH_PKT.byteLength);
  const { password } = makeAuth(token)();
  const posted = await fromPromise(
    withTimeout(
      (async () => {
        const response = await httpClient.request({
          url: `${remote.replace(/\/+$/, "")}/git-receive-pack`,
          method: "POST",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
            accept: "application/x-git-receive-pack-result",
            authorization: `Basic ${btoa(`x:${password}`)}`,
            "user-agent": "git/isomorphic-git stratum",
          },
          body: (async function* () {
            yield body;
          })(),
        });
        return { status: response.statusCode, body: await readResponseBody(response.body) };
      })(),
      TAG_FETCH_TIMEOUT_MS,
      "createBranchRef: receive-pack",
    ),
  );
  const failed = (message: string, cause?: unknown) =>
    err({
      kind: "error" as const,
      error: new ExternalServiceError("Git", message, cause instanceof Error ? cause : undefined),
    });
  if (!posted.success) return failed("Failed to push the branch ref", posted.error);
  if (posted.data.status < 200 || posted.data.status >= 300) {
    return failed(`The remote answered the push with HTTP ${posted.data.status}`);
  }
  const report = parseReportStatus(posted.data.body);
  if (!report.success) return err({ kind: "error" as const, error: report.error });
  // The pack itself was refused: that is the remote and the request, never a
  // branch that exists, so it is an error the caller reports as such.
  if (report.data.unpack !== "ok")
    return failed(`The remote refused the pack: ${report.data.unpack}`);
  const result = report.data.results.find((r) => r.ref === ref);
  if (result === undefined || !result.ok) {
    return err({ kind: "rejected" as const, reason: result?.reason ?? "no status for the ref" });
  }
  return ok(undefined);
}

/**
 * Deletes `refs/heads/<name>` from a project remote.
 *
 * Nothing is cloned (SI-45). A delete sends no objects, but `git.push` calls
 * `GitRefManager.expand` on the LOCAL ref before it looks at `delete`, and
 * throws `NotFoundError` when that ref is absent. So the push is made from an
 * empty repository holding just that ref, at the oid the remote advertised.
 * The oid is not sent (a delete pushes zeros); it only has to make the local
 * ref resolvable. Needing nothing from the default branch also keeps a project
 * whose recorded default branch has drifted from the remote able to clean up
 * its branches.
 */
export async function deleteBranchRef(
  remote: string,
  token: RepoToken,
  logger: Logger,
  /** `artifacts` reads the refs with `listRefs` (SI-348); the token is then minted for the push alone. */
  opts: { name: string; defaultBranch: string; artifacts?: ArtifactsNamespace },
  httpClient: HttpClient = http,
): Promise<Result<void, BranchWriteFailure | AppError>> {
  const { name, defaultBranch, artifacts } = opts;
  if (!isValidBranchName(name)) return err({ kind: "invalid-name", name } as const);
  // Refused before the advertisement so the answer does not depend on a network
  // call: every internal op resolves this ref, and deleting it would break
  // browse, merge, sync and backup at once.
  if (name === defaultBranch) return err({ kind: "default-branch", name } as const);

  const advertised = await readRefs(remote, token, logger, { artifacts, httpClient });
  if (!advertised.success) return err(advertised.error);
  const oid = advertised.data.branches[name];
  if (oid === undefined) return err({ kind: "not-found", name } as const);
  const pushToken = await repoTokenValue(token);
  if (!pushToken.success) return err(pushToken.error);

  const repo = await refOnlyRepo(name, oid);
  if (!repo.success) {
    logger.error("Failed to write local branch ref before delete", repo.error, { remote, name });
    return err(new ExternalServiceError("Git", "Failed to prepare branch delete", repo.error));
  }
  const { fs, dir } = repo.data;
  const ref = `refs/heads/${name}`;

  const pushed = await fromPromise(
    git.push({
      fs,
      dir,
      http: httpClient,
      url: remote,
      ref,
      remoteRef: ref,
      delete: true,
      onAuth: makeAuth(pushToken.data),
    }),
  );
  if (!pushed.success) {
    logger.error("Failed to delete branch", pushed.error, { remote, name });
    return err(new ExternalServiceError("Git", "Failed to delete branch", pushed.error));
  }

  logger.info("Deleted branch", { remote, name, oid });
  return ok(undefined);
}

/**
 * Push the workspace branch as it stands in the clone, fast-forward only, as
 * {@link commitAndPush} does after its commit. For commits that arrived some
 * other way, such as a git bundle (SI-138).
 */
export async function pushWorkspaceBranch(
  fs: NodeFS,
  dir: string,
  remote: string,
  token: string,
  branch: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  const pushResult = await fromPromise(
    withTimeout(
      git.push({ fs, dir, http, url: remote, ref: branch, onAuth: makeAuth(token) }),
      PUSH_TIMEOUT_MS,
      "pushWorkspaceBranch: git.push",
    ),
  );
  if (!pushResult.success) {
    logger.error("Failed to push to remote", pushResult.error, { remote });
    return err(new ExternalServiceError("Git", "Failed to push to remote", pushResult.error));
  }
  return ok(undefined);
}
