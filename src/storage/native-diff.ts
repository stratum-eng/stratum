/**
 * The change diff from the Artifacts binding's native reads (`log`,
 * `readCommit`, `readTree`, `readBlob`), instead of two clones.
 *
 * Every evaluation used to clone the workspace and its project (depth 16, no
 * checkout) and walk both trees. In a 128 MB isolate that ran out of memory on
 * this repository: PR #495's evaluation died "exceededMemory" on every attempt,
 * after the clones and before the diff, while the diff itself was 8.6 MB. The
 * native reads hold only what the diff needs: commit metadata, the trees on
 * paths that differ, and the blobs that differ.
 *
 * Same answer as the clone path, by construction:
 * - the fork point comes from the same search ({@link searchForkPoint}), fed
 *   the same history a clone of the same depth would hold;
 * - files are compared by blob id, as the clone path does, and only files whose
 *   ids differ are read; a directory whose tree id is equal on both sides is
 *   skipped whole, since equal ids are equal content;
 * - the text goes through the same {@link buildUnifiedDiff}.
 *
 * The read API is part of the Artifacts beta. Anything unexpected (a method
 * that throws, an object that is missing, a budget exceeded) falls back to the
 * clone path, so a native failure can cost speed but never an answer. Only
 * answers the clone path would also give (submodule content, no fork point)
 * are returned without falling back.
 */
import type { ArtifactsCommitMetadata, ArtifactsNamespace, ArtifactsRepo } from "../types";
import { AppError } from "../utils/errors";
import { createIsolateGate } from "../utils/isolate-gate";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import {
  DIFF_MAX_HISTORY_DEPTH,
  DIFF_START_DEPTH,
  type KnownHistory,
  searchForkPoint,
  summarizeFork,
} from "./fork-search";
import {
  buildUnifiedDiff,
  type ChangeCommit,
  type DeepenFetch,
  getDiffBetweenRepos,
  submoduleUnsupportedError,
} from "./git-ops";
import { readNatively } from "./native-reads";

/** What {@link getDiffBetweenRepos} answers on success. */
export type ChangeDiffResult = Extract<
  Awaited<ReturnType<typeof getDiffBetweenRepos>>,
  { success: true }
>["data"];

/**
 * Most `readTree` calls one native diff may make, both sides together. Only
 * directories on a changed path are read, so an ordinary change reads a few
 * dozen; past this the clone path takes over.
 */
export const MAX_DIFF_TREE_READS = 2000;

/** Most blobs one native diff may read, both sides together. */
export const MAX_DIFF_BLOB_READS = 4000;

/**
 * Most commits one native diff may read beyond the first-parent logs. The
 * history window is at most {@link DIFF_MAX_HISTORY_DEPTH} deep on each side,
 * so only a history dense with merges comes near this.
 */
export const MAX_DIFF_COMMIT_READS = 1000;

/** Binding calls kept in flight at once. */
const READ_CONCURRENCY = 8;

/** Thrown inside a native read to fall back to the clone path. */
class NativeDiffUnavailable extends Error {}

function limiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    while (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** Counts binding calls against a budget; past it, the native read gives up. */
export class DiffReadBudget {
  private used = 0;
  constructor(
    private readonly limit: number,
    private readonly what: string,
  ) {}
  take(): void {
    this.used++;
    if (this.used > this.limit) {
      throw new NativeDiffUnavailable(`more than ${this.limit} ${this.what} reads`);
    }
  }
}

function summaryOf(commit: ArtifactsCommitMetadata): ChangeCommit {
  return {
    oid: commit.hash,
    subject: commit.message.split("\n", 1)[0] ?? "",
    authorName: commit.author.name,
    authoredAt: new Date(commit.authoredAt * 1000).toISOString(),
  };
}

/**
 * One side's history, read as a clone of `depth` would hold it: every commit
 * within `depth` of the tip, and `truncated` when some parent lies beyond (or
 * is missing from the store, as at a shallow import's boundary). `deepen`
 * widens the window, as a deepening fetch does for a clone.
 */
export function nativeHistory(
  repo: ArtifactsRepo,
  tip: string,
  depth: number,
  /** Commits already read (the first-parent log), by hash. */
  known: Map<string, ArtifactsCommitMetadata | null>,
  budget: DiffReadBudget,
): { read: () => Promise<KnownHistory>; deepen: DeepenFetch } {
  let window = Math.max(1, depth);
  const run = limiter(READ_CONCURRENCY);
  const commitAt = async (oid: string): Promise<ArtifactsCommitMetadata | null> => {
    if (known.has(oid)) return known.get(oid) ?? null;
    budget.take();
    const commit = await run(() => repo.readCommit(oid));
    known.set(oid, commit);
    return commit;
  };

  const read = async (): Promise<KnownHistory> => {
    const distance = new Map<string, number>([[tip, 0]]);
    const parents = new Map<string, string[]>();
    const summaries = new Map<string, ChangeCommit>();
    let truncated = false;
    let frontier = [tip];
    for (let level = 0; frontier.length > 0; level++) {
      if (level >= window) {
        // Past the window: named by a child, not held, like a shallow clone's
        // boundary.
        for (const oid of frontier) distance.delete(oid);
        truncated = true;
        break;
      }
      const commits = await Promise.all(frontier.map(commitAt));
      const next: string[] = [];
      frontier.forEach((oid, index) => {
        const commit = commits[index];
        if (!commit) {
          distance.delete(oid);
          truncated = true;
          return;
        }
        parents.set(oid, commit.parents);
        summaries.set(oid, summaryOf(commit));
        for (const parent of commit.parents) {
          if (distance.has(parent)) continue;
          distance.set(parent, level + 1);
          next.push(parent);
        }
      });
      frontier = next;
    }
    return { distance, parents, summaries, truncated };
  };

  const deepen: DeepenFetch = async (increment) => {
    window += Math.max(0, increment);
    return ok(undefined);
  };
  return { read, deepen };
}

/** A file as the diff sees it: path, blob id, git mode (as a number). */
type FileEntry = [path: string, oid: string, mode: number];

/** What differs between two trees, file by file, plus what the guards need. */
export interface TreeComparison {
  /** Files on the base side whose blob is not the workspace's at that path. */
  base: FileEntry[];
  /** Files on the workspace side whose blob is not the base's at that path. */
  workspace: FileEntry[];
  /** Submodule entries on the workspace side, in the parts that differ. */
  gitlinkPaths: string[];
  /** Whether the workspace's root holds `.gitmodules`. */
  hasGitmodules: boolean;
}

type Entry = { name: string; mode: string; hash: string; type: string };

/**
 * Compare two root trees by object id, reading only the directories whose ids
 * differ. A file counts as changed when its blob id differs or it is on one side
 * only: the clone path's rule, so a mode-only change is no change here either.
 *
 * Submodules (#258): the clone path scans the whole workspace tree for gitlinks.
 * Here only directories that differ from the fork point are read; one that is
 * equal by id holds exactly what the project held at a commit that already went
 * through this gate, so it cannot hold a gitlink the gate would refuse. A
 * gitlink on the base side is not something the clone path can diff either (it
 * fails), so it falls back to the clone path and fails there the same way.
 */
export async function compareTrees(
  workspaceRepo: ArtifactsRepo,
  baseRepo: ArtifactsRepo,
  workspaceRoot: string,
  baseRoot: string,
  budget: DiffReadBudget,
  /**
   * Count a file whose blob is equal but whose mode differs (an executable bit,
   * a file that became a symlink) as changed. Off for the change diff, which
   * keeps the clone path's rule; on for a follow-up review's delta (SI-36),
   * which must not hide such a change from the reviewer.
   */
  options: { modeChanges?: boolean } = {},
): Promise<TreeComparison> {
  const run = limiter(READ_CONCURRENCY);
  const out: TreeComparison = { base: [], workspace: [], gitlinkPaths: [], hasGitmodules: false };

  const readTree = async (repo: ArtifactsRepo, hash: string): Promise<Entry[]> => {
    budget.take();
    const entries = await run(() => repo.readTree(hash));
    // A tree its parent names but the store lacks is a corrupt read, not an
    // empty directory.
    if (!entries) throw new NativeDiffUnavailable(`tree ${hash} is missing`);
    return entries;
  };

  /** Every file under a tree that only one side has. */
  const addAll = async (
    side: "base" | "workspace",
    repo: ArtifactsRepo,
    hash: string,
    prefix: string,
  ): Promise<void> => {
    const entries = await readTree(repo, hash);
    await Promise.all(
      entries.map((entry) => addEntry(side, repo, entry, `${prefix}${entry.name}`)),
    );
  };

  const addEntry = async (
    side: "base" | "workspace",
    repo: ArtifactsRepo,
    entry: Entry,
    path: string,
  ): Promise<void> => {
    if (entry.type === "tree") return addAll(side, repo, entry.hash, `${path}/`);
    if (entry.type === "gitlink") {
      if (side === "workspace") {
        out.gitlinkPaths.push(path);
        return;
      }
      throw new NativeDiffUnavailable(`gitlink on the base side at ${path}`);
    }
    out[side].push([path, entry.hash, Number.parseInt(entry.mode, 8)]);
  };

  const compare = async (workspaceHash: string, baseHash: string, prefix: string) => {
    if (workspaceHash === baseHash) return;
    const [workspaceEntries, baseEntries] = await Promise.all([
      readTree(workspaceRepo, workspaceHash),
      readTree(baseRepo, baseHash),
    ]);
    if (prefix === "") {
      out.hasGitmodules = workspaceEntries.some(
        (entry) =>
          entry.name === ".gitmodules" && entry.type !== "tree" && entry.type !== "gitlink",
      );
    }
    const baseByName = new Map(baseEntries.map((entry) => [entry.name, entry]));
    const workspaceByName = new Map(workspaceEntries.map((entry) => [entry.name, entry]));
    const work: Promise<void>[] = [];
    for (const entry of workspaceEntries) {
      const path = `${prefix}${entry.name}`;
      const other = baseByName.get(entry.name);
      if (entry.type === "tree" && other?.type === "tree") {
        work.push(compare(entry.hash, other.hash, `${path}/`));
        continue;
      }
      // Same blob, whatever its mode: not a change, as on the clone path.
      if (
        other &&
        entry.type !== "tree" &&
        other.type !== "tree" &&
        other.hash === entry.hash &&
        !(options.modeChanges === true && other.mode !== entry.mode)
      ) {
        if (entry.type === "gitlink") out.gitlinkPaths.push(path);
        continue;
      }
      work.push(addEntry("workspace", workspaceRepo, entry, path));
      if (other) work.push(addEntry("base", baseRepo, other, path));
    }
    for (const entry of baseEntries) {
      if (workspaceByName.has(entry.name)) continue;
      work.push(addEntry("base", baseRepo, entry, `${prefix}${entry.name}`));
    }
    await Promise.all(work);
  };

  if (workspaceRoot === baseRoot) {
    // Nothing differs, but the root's `.gitmodules` check still needs the root.
    const root = await readTree(workspaceRepo, workspaceRoot);
    out.hasGitmodules = root.some(
      (entry) => entry.name === ".gitmodules" && entry.type !== "tree" && entry.type !== "gitlink",
    );
    return out;
  }
  await compare(workspaceRoot, baseRoot, "");
  out.gitlinkPaths.sort();
  return out;
}

/** `files`' contents as text, decoded the way the clone path decodes them. */
export async function readTexts(
  repo: ArtifactsRepo,
  files: FileEntry[],
  budget: DiffReadBudget,
): Promise<Map<string, string>> {
  const run = limiter(READ_CONCURRENCY);
  const texts = new Map<string, string>();
  await Promise.all(
    files.map(async ([path, oid]) => {
      budget.take();
      const text = await run(async () => {
        const blob = await repo.readBlob(oid);
        if (!blob) return null;
        return new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
      });
      if (text === null) throw new NativeDiffUnavailable(`blob ${oid} at ${path} is missing`);
      texts.set(path, text);
    }),
  );
  return texts;
}

/**
 * The change diff from native reads, or an error. An error whose code is
 * `NATIVE_DIFF_UNAVAILABLE` means "use the clone path"; any other error is the
 * answer (the clone path would give the same).
 */
export async function getDiffBetweenReposNative(
  artifacts: ArtifactsNamespace,
  baseRemote: string,
  workspaceRemote: string,
  logger: Logger,
  branch = "main",
): Promise<Result<ChangeDiffResult, AppError>> {
  const unavailable = (reason: string) =>
    err(new AppError(`Native diff unavailable: ${reason}`, NATIVE_DIFF_UNAVAILABLE, 502));

  let outer: Result<Result<Result<ChangeDiffResult, AppError>, AppError>, AppError>;
  try {
    outer = await readNatively("diff", artifacts, workspaceRemote, logger, (workspaceRepo) =>
      readNatively("diff-base", artifacts, baseRemote, logger, (baseRepo) =>
        // Anything thrown here (a budget, a missing object, a method the
        // runtime lacks) comes back as an error from withNativeRepo.
        buildNative(workspaceRepo, baseRepo, branch),
      ),
    );
  } catch (error) {
    // withNativeRepo answers every failure as a Result; this is the last
    // guard, so a native failure of any kind is never an evaluation's failure.
    return unavailable(error instanceof Error ? error.message : String(error));
  }
  if (!outer.success) return unavailable(outer.error.message);
  const inner = outer.data;
  if (!inner.success) return unavailable(inner.error.message);
  return inner.data;
}

export const NATIVE_DIFF_UNAVAILABLE = "NATIVE_DIFF_UNAVAILABLE";

async function buildNative(
  workspaceRepo: ArtifactsRepo,
  baseRepo: ArtifactsRepo,
  branch: string,
): Promise<Result<ChangeDiffResult, AppError>> {
  // One first-parent log per side pins the tips (both reads after this go by
  // id, never by branch, so a push mid-diff cannot mix two revisions) and holds
  // most of the history the fork point search will want.
  const [workspaceLog, baseLog] = await Promise.all([
    workspaceRepo.log({ ref: branch, limit: DIFF_MAX_HISTORY_DEPTH }),
    baseRepo.log({ ref: branch, limit: DIFF_MAX_HISTORY_DEPTH }),
  ]);
  const workspaceTip = workspaceLog[0];
  const baseTip = baseLog[0];
  // An empty log is an empty repository or a branch that does not resolve. The
  // clone path has its own way of reporting that; let it.
  if (!workspaceTip) throw new NativeDiffUnavailable(`no commits on the workspace's ${branch}`);
  if (!baseTip) throw new NativeDiffUnavailable(`no commits on the project's ${branch}`);

  const commitBudget = new DiffReadBudget(MAX_DIFF_COMMIT_READS, "commit");
  // Commits are content-addressed, so one held by either side is the same
  // commit in both; still, each side reads only from its own repository, as a
  // clone would only hold its own.
  const workspaceKnown = new Map<string, ArtifactsCommitMetadata | null>(
    workspaceLog.map((commit) => [commit.hash, commit]),
  );
  const baseKnown = new Map<string, ArtifactsCommitMetadata | null>(
    baseLog.map((commit) => [commit.hash, commit]),
  );
  const workspaceHistory = nativeHistory(
    workspaceRepo,
    workspaceTip.hash,
    DIFF_START_DEPTH,
    workspaceKnown,
    commitBudget,
  );
  const baseHistory = nativeHistory(
    baseRepo,
    baseTip.hash,
    DIFF_START_DEPTH,
    baseKnown,
    commitBudget,
  );

  const forkPoint = await searchForkPoint({
    readHistory: { workspace: workspaceHistory.read, base: baseHistory.read },
    baseTip: baseTip.hash,
    depth: { workspace: DIFF_START_DEPTH, base: DIFF_START_DEPTH },
    maxDepth: DIFF_MAX_HISTORY_DEPTH,
    deepen: { workspace: workspaceHistory.deepen, base: baseHistory.deepen },
    branch,
  });
  if (!forkPoint.success) return err(forkPoint.error);

  const mergeBaseOid = forkPoint.data.kind === "found" ? forkPoint.data.oid : baseTip.hash;
  // A fork point is in both repositories; the project's tip, used when the
  // histories are unrelated, only in the project's. Same choice as the clone path.
  const mergeBaseRepo = mergeBaseOid === baseTip.hash ? baseRepo : workspaceRepo;
  const mergeBaseKnown = mergeBaseRepo === baseRepo ? baseKnown : workspaceKnown;
  const [workspaceKnownHistory, baseKnownHistory] = await Promise.all([
    workspaceHistory.read(),
    baseHistory.read(),
  ]);
  const { behindBy, commits } = summarizeFork(
    workspaceKnownHistory,
    baseKnownHistory,
    forkPoint.data,
    mergeBaseOid,
  );

  let mergeBaseCommit = mergeBaseKnown.get(mergeBaseOid) ?? null;
  if (mergeBaseCommit === null) {
    commitBudget.take();
    mergeBaseCommit = await mergeBaseRepo.readCommit(mergeBaseOid);
  }
  if (!mergeBaseCommit) throw new NativeDiffUnavailable(`fork point ${mergeBaseOid} is missing`);

  const compared = await compareTrees(
    workspaceRepo,
    mergeBaseRepo,
    workspaceTip.treeHash,
    mergeBaseCommit.treeHash,
    new DiffReadBudget(MAX_DIFF_TREE_READS, "tree"),
  );
  if (compared.gitlinkPaths.length > 0 || compared.hasGitmodules) {
    return err(
      submoduleUnsupportedError({
        gitlinkPaths: compared.gitlinkPaths,
        hasGitmodules: compared.hasGitmodules,
      }),
    );
  }

  // Checked before any read is queued: a budget that ran out part way through
  // would leave the reads already started running for nothing (SI-49).
  if (compared.base.length + compared.workspace.length > MAX_DIFF_BLOB_READS) {
    throw new NativeDiffUnavailable(`more than ${MAX_DIFF_BLOB_READS} blob reads`);
  }
  const blobBudget = new DiffReadBudget(MAX_DIFF_BLOB_READS, "blob");
  const [baseContent, workspaceContent] = await Promise.all([
    readTexts(mergeBaseRepo, compared.base, blobBudget),
    readTexts(workspaceRepo, compared.workspace, blobBudget),
  ]);
  const diff = buildUnifiedDiff(baseContent, workspaceContent, {
    base: new Map(compared.base.map(([path, , mode]) => [path, mode])),
    workspace: new Map(compared.workspace.map(([path, , mode]) => [path, mode])),
  });

  return ok({
    diff,
    workspaceOid: workspaceTip.hash,
    workspaceTreeOid: workspaceTip.treeHash,
    workspaceSha: workspaceTip.hash,
    baseOid: baseTip.hash,
    mergeBaseOid,
    behindBy,
    commits,
  });
}

/**
 * The change diff: natively when the Artifacts read API can serve it, otherwise
 * by cloning ({@link getDiffBetweenRepos}). Same arguments and answer as
 * `getDiffBetweenRepos`, plus the binding. The tokens are only used on the
 * clone path.
 */
export async function getDiffBetweenReposPreferNative(
  artifacts: ArtifactsNamespace | undefined,
  baseRemote: string,
  baseToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  logger: Logger,
  branch = "main",
): ReturnType<typeof getDiffBetweenRepos> {
  // One diff build at a time per isolate. The native reads are light, but the
  // clone fallback holds two repositories in memory: about 45 MiB on Stratum's
  // own repository, and two builds at once (a change page beside the same
  // change's evaluation) exhausted the 128 MiB isolate with Error 1102 on
  // Dec 5 (SI-19 postmortem). Gating the whole build, not just the fallback,
  // keeps a waiting build from starting its fallback mid-way through another.
  if (diffGate.pending > 0) {
    logger.info("Waiting for another diff build in this isolate", {
      waiting: diffGate.pending,
    });
  }
  return diffGate.run(() =>
    buildDiffPreferNative(
      artifacts,
      baseRemote,
      baseToken,
      workspaceRemote,
      workspaceToken,
      logger,
      branch,
    ),
  );
}

const diffGate = createIsolateGate();

/** Diff builds running or waiting in this isolate. For tests. */
export function pendingDiffBuilds(): number {
  return diffGate.pending;
}

async function buildDiffPreferNative(
  artifacts: ArtifactsNamespace | undefined,
  baseRemote: string,
  baseToken: string,
  workspaceRemote: string,
  workspaceToken: string,
  logger: Logger,
  branch: string,
): ReturnType<typeof getDiffBetweenRepos> {
  if (artifacts !== undefined) {
    const startedAt = Date.now();
    const native = await getDiffBetweenReposNative(
      artifacts,
      baseRemote,
      workspaceRemote,
      logger,
      branch,
    );
    if (native.success) {
      logger.info("Successfully generated diff between repos natively", {
        baseRemote,
        workspaceRemote,
        baseOid: native.data.baseOid,
        mergeBaseOid: native.data.mergeBaseOid,
        behindBy: native.data.behindBy,
        diffChars: native.data.diff.length,
        ms: Date.now() - startedAt,
      });
      return native;
    }
    if (native.error.code !== NATIVE_DIFF_UNAVAILABLE) return native;
    logger.warn("Falling back to clones for the change diff", {
      baseRemote,
      workspaceRemote,
      reason: native.error.message,
    });
  }
  return getDiffBetweenRepos(
    baseRemote,
    baseToken,
    workspaceRemote,
    workspaceToken,
    logger,
    branch,
  );
}
