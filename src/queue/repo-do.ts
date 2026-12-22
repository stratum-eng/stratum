import { DurableObject } from "cloudflare:workers";
import { type ResyncOutcome, type ResyncSource, runResync } from "../github/resync";
import { meteredEnv } from "../storage/artifacts-op-meter";
import { getChange, markChangeMerged, mergeTransitionOpts } from "../storage/changes";
import { isTargetDeleting } from "../storage/deletion";
import { blobObject, commitObject, treeObject } from "../storage/git-objects";
import {
  batchMergeStagedTrees,
  cloneRepo,
  fastForwardMerge,
  freshRepoToken,
  loadStagedTree,
  mergeWorkspaceIntoProject,
  type NodeFS,
  type StagedItemResult,
  type StagedTree,
  type StagedTreeItem,
  stagedTreeKey,
  stagedTreeShaKey,
} from "../storage/git-ops";
import { frozenMergeOutcome } from "../storage/merge-freezes";
import { type CommitOutcome, commitPhasesFromSpans, recordCommitMetrics } from "../storage/metrics";
import { decideMoveClaim, type MoveClaim, releaseMoveClaim } from "../storage/move-claim";
import { putObject } from "../storage/object-store";
import { projectForChange } from "../storage/project-for-change";
import { recordProvenance } from "../storage/provenance";
import { getWorkspace } from "../storage/state";
import type { Change, Env, ProjectEntry } from "../types";
import { isBehindProject, projectDefaultBranch } from "../types";
import { createLogger, type Logger } from "../utils/logger";
import { PhaseTimer } from "../utils/phase-timer";
import { GroupCommitCoordinator, type ItemOutcome } from "./group-commit";
import {
  type BeginLandingOutcome,
  finishMergeLanding,
  LANDING_KEY_PREFIX,
  LANDING_LEASE_TTL_MS,
  LANDING_POLL_MS,
  SETTLE_MAX_WAIT_MS,
  type SettleOutcome,
} from "./merge-landing";
import type { MergeOutcome } from "./merge-queue";

const MERGEABLE_STATUSES = new Set(["approved", "accepted", "promoted"]);
const HEAD_KEY = "head";
/** A project move's claim (SI-260), in Durable Object storage. */
const MOVE_CLAIM_KEY = "move-claim";

/**
 * Per-repo ref authority (ADR 004, Phase 1). Tracks the project's main `head` and
 * fast-forwards when a change's expected parent still equals it, skipping the
 * project clone + 3-way merge. Every other case falls back to the proven cold
 * merge. The cached head is an optimization only — correctness is anchored by
 * Artifacts' non-force ref check on push (see fastForwardMerge).
 *
 * Objects still live in Artifacts this phase; the R2 object plane + group-commit
 * (the part that crosses the throughput target) is a later pass.
 */
interface BenchAdvance {
  path: string;
  blobOid: string;
}

export class RepoDO extends DurableObject<Env> {
  /** Its Artifacts operations are counted by kind (SI-357). */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, meteredEnv(env));
  }

  private coord?: GroupCommitCoordinator<BenchAdvance, void>;
  // Phase 2 bench state: the working tree (path -> blob oid), the current commit,
  // and counters. Real git objects; conflicts resolved server-side, never rejected.
  private readonly benchTree = new Map<string, string>();
  private benchHead?: string;
  private benchBatches = 0;
  private benchLanded = 0;
  private benchConflicts = 0;

  /**
   * Per-repo group-commit coordinator (ADR 004 Phase 2). The durable write folds a
   * batch of ref advances into ONE combined tree + ONE commit + ONE head write —
   * the single serialized cost. Blob writes happen in the (parallel) object plane
   * before submit.
   */
  private coordinator(): GroupCommitCoordinator<BenchAdvance, void> {
    if (!this.coord) {
      this.coord = new GroupCommitCoordinator<BenchAdvance, void>({
        maxBatchSize: 64,
        durableWrite: (batch) => this.landBatch(batch),
      });
    }
    return this.coord;
  }

  /**
   * Fold a batch into one real git commit, resolving same-path conflicts (last
   * wins). Returns one outcome per item; the whole batch lands together here, so
   * every item shares the batch's success (a thrown error rejects all).
   */
  private async landBatch(batch: BenchAdvance[]): Promise<ItemOutcome<void>[]> {
    const bucket = this.env.REPO_OBJECTS;
    if (!bucket) throw new Error("REPO_OBJECTS not bound");
    const log = createLogger({ component: "RepoDO.bench" });

    const seen = new Set<string>();
    for (const adv of batch) {
      // A write to a path already in the tree (or earlier in this same batch) is a
      // concurrent conflict resolved server-side — last-writer-wins, not rejected.
      if (this.benchTree.has(adv.path) || seen.has(adv.path)) this.benchConflicts += 1;
      seen.add(adv.path);
      this.benchTree.set(adv.path, adv.blobOid);
    }

    const entries = Array.from(this.benchTree, ([name, oid]) => ({ mode: "100644", name, oid }));
    const tree = await treeObject(entries);
    const treePut = await putObject(bucket, tree.oid, tree.bytes, log);
    if (!treePut.success) throw new Error(treePut.error.message);

    const commit = await commitObject({
      tree: tree.oid,
      parents: this.benchHead ? [this.benchHead] : [],
      message: `batch ${this.benchBatches + 1} (${batch.length} commits)`,
      timestamp: Math.floor(Date.now() / 1000),
    });
    const commitPut = await putObject(bucket, commit.oid, commit.bytes, log);
    if (!commitPut.success) throw new Error(commitPut.error.message);

    this.benchHead = commit.oid;
    await this.ctx.storage.put("bench_head", commit.oid);
    this.benchBatches += 1;
    this.benchLanded += batch.length;
    return batch.map(() => ({ ok: true, value: undefined }));
  }

  /**
   * Ref-plane entry point (ADR 004 Phase 2): the blob was already written to the
   * R2 object plane by the Worker (parallel, no coordination). The DO only folds
   * the ref advance into the group-commit batch — keeping the single-threaded DO
   * off the object-write path is what lets object writes parallelize.
   */
  async benchAdvance(path: string, blobOid: string): Promise<{ ok: true }> {
    await this.coordinator().submit({ path, blobOid });
    return { ok: true };
  }

  /**
   * Convenience for tests: write the blob then advance. The live path does the
   * blob write in the Worker (see the /bench route) so it does NOT serialize
   * through the DO.
   */
  async benchCommit(path: string, sizeBytes: number): Promise<{ blob: string }> {
    if (!this.env.REPO_OBJECTS) throw new Error("REPO_OBJECTS not bound");
    const log = createLogger({ component: "RepoDO.bench" });
    const content = crypto.getRandomValues(new Uint8Array(Math.max(1, sizeBytes)));
    const blob = await blobObject(content);
    const put = await putObject(this.env.REPO_OBJECTS, blob.oid, blob.bytes, log);
    if (!put.success) throw new Error(put.error.message);
    await this.benchAdvance(path, blob.oid);
    return { blob: blob.oid };
  }

  /** Bench counters for the harness to read after a run. */
  benchStats(): {
    head: string | undefined;
    batches: number;
    landed: number;
    conflictsResolved: number;
    treeSize: number;
  } {
    return {
      head: this.benchHead,
      batches: this.benchBatches,
      landed: this.benchLanded,
      conflictsResolved: this.benchConflicts,
      treeSize: this.benchTree.size,
    };
  }

  // --- Production R2 merge path (ADR 004 Tasks 5/6) ---
  private r2Coord?: GroupCommitCoordinator<StagedTreeItem, StagedItemResult>;
  private projectRemote?: string;
  // The project's default branch ("main" for native repos, the source branch
  // name for imports). Set alongside projectRemote before each batch submit.
  private projectBranch = "main";
  // Warm project clone reused across batches: removes the per-batch clone so the
  // durable write is just merge+push, which lets concurrent merges coalesce into
  // large batches. Discarded on any push failure (stale head) -> re-clone next batch.
  private warm?: { fs: NodeFS; dir: string };

  /** Group-commit over R2-staged trees: batches concurrent merges, one push/batch. */
  private r2Coordinator(): GroupCommitCoordinator<StagedTreeItem, StagedItemResult> {
    if (!this.r2Coord) {
      this.r2Coord = new GroupCommitCoordinator<StagedTreeItem, StagedItemResult>({
        maxBatchSize: 64,
        // Accumulate staggered merge requests into real batches (the lever for
        // cross-request coalescing under a swarm).
        batchWindowMs: 25,
        durableWrite: async (batch) => {
          const log = createLogger({ component: "RepoDO.r2.batch" });
          if (!this.projectRemote) throw new Error("project remote unknown");
          // Fresh write token per batch (Artifacts tokens are ~1h; never persisted).
          const token = await freshRepoToken(this.env.ARTIFACTS, this.projectRemote, "write", log);
          if (!token.success) throw new Error(token.error.message);
          if (!this.warm) {
            const cloned = await cloneRepo(this.projectRemote, token.data, log, {
              ref: this.projectBranch,
            });
            if (!cloned.success) throw new Error(cloned.error.message);
            this.warm = { fs: cloned.data.fs, dir: cloned.data.dir };
          }
          const res = await batchMergeStagedTrees(
            this.warm.fs,
            this.warm.dir,
            this.projectRemote,
            token.data,
            batch,
            log,
            this.projectBranch,
          );
          if (!res.success) {
            // Push rejected / stale warm head -> drop the warm clone so the next
            // batch re-clones against the true remote head (correctness anchor:
            // Artifacts' non-force push). The batch is rejected; changes re-merge.
            this.warm = undefined;
            throw new Error(res.error.message);
          }
          return res.data.map((r) => ({ ok: true as const, value: r }));
        },
      });
    }
    return this.r2Coord;
  }

  /**
   * Merge a change via the R2 fetch-free path: load the workspace's staged tip
   * tree from R2, group-commit-merge it onto the project head, push once. Returns
   * `{ fallback: true }` when the R2 path can't apply (no staged tree / no base /
   * not bound) so the caller takes the proven cold path.
   */
  async mergeViaR2(changeId: string, logger?: Logger): Promise<MergeOutcome | { fallback: true }> {
    const log = logger ?? createLogger({ changeId, component: "RepoDO.r2" });
    const bucket = this.env.REPO_OBJECTS;
    if (!bucket) return { fallback: true };

    const changeResult = await getChange(this.env.DB, log, changeId);
    if (!changeResult.success) return { success: false, error: changeResult.error.message };
    const change = changeResult.data;
    if (!MERGEABLE_STATUSES.has(change.status)) {
      return { success: false, error: "Change not found or not ready to merge" };
    }
    if (!change.baseSha) return { fallback: true }; // need a base for the synthetic merge
    // The synthetic merge lands the workspace's whole tree as a child of
    // `baseSha`. For a workspace that is behind, that is more than was
    // evaluated: it would also undo what the project gained after the fork. The
    // git path merges three ways from the real fork point.
    if (isBehindProject(change)) return { fallback: true };

    const projectResult = await projectForChange(this.env.STATE, change, log);
    if (!projectResult.success) return { success: false, error: projectResult.error.message };
    const project = projectResult.data;

    // No-op if the owner is being erased (see MergeQueue.merge for rationale).
    if (await isTargetDeleting(this.env, project, log)) {
      log.info("Skipping R2 merge for deleting owner", { changeId, projectId: project.id });
      return { success: false, error: "Project owner is being deleted" };
    }

    const latestKey = stagedTreeKey(project.id, change.workspace);
    // #124: the merge must consume the tree of the EVALUATED commit, not the
    // latest staged tip (which every re-push overwrites). The pinned sha is the
    // commit the change was evaluated against (#115/#123 cold-path pinning).
    const pinnedSha = change.workspaceHeadSha ?? change.evaluatedSha;
    const shaKey =
      pinnedSha !== undefined
        ? stagedTreeShaKey(project.id, change.workspace, pinnedSha)
        : undefined;

    // parseStagedTree throws on a truncated header or a malformed tree oid, and
    // the sha-keyed object is written best-effort by the commit route, so a
    // partial write is reachable. Nothing up the stack catches it — the caller
    // in `routes/changes.ts` awaits mergeViaR2 bare — so an unguarded parse
    // turns one corrupt object into a 500 on an otherwise mergeable change.
    // The batch route already skips such items; do the equivalent here by
    // treating a corrupt object as "not staged" and falling back to the git
    // path, which merges the pinned sha and does not depend on R2 at all.
    const readStaged = async (key: string): Promise<StagedTree | null> => {
      try {
        return await loadStagedTree(bucket, key);
      } catch (error) {
        log.error("Corrupt staged tree; falling back to the git path", undefined, {
          key,
          changeId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    };

    let staged: StagedTree | null = null;
    if (shaKey !== undefined) staged = await readStaged(shaKey);
    if (!staged) {
      const latest = await readStaged(latestKey);
      if (!latest) return { fallback: true }; // not staged → cold path
      if (pinnedSha !== undefined) {
        // No sha-keyed tree (staged before sha-keying shipped, or evicted). The
        // latest tree is only usable when it provably IS the evaluated content;
        // otherwise fall back to the git-based path, which merges the pinned
        // sha (fastForwardMerge / mergeWorkspaceIntoProject both pin, #123/#124).
        if (change.evaluatedTreeOid === undefined || latest.treeOid !== change.evaluatedTreeOid) {
          return { fallback: true };
        }
      }
      staged = latest;
    }

    // SEC-2 + #124: content-address the tree we are about to land against what
    // was evaluated. Closes the residual TOCTOU between the route's pre-merge
    // tip check and this staged-tree read, and guards a corrupt sha-keyed
    // object. Legacy changes (pre-migration 026) have no evaluatedTreeOid and skip it.
    if (change.evaluatedTreeOid !== undefined && staged.treeOid !== change.evaluatedTreeOid) {
      return {
        success: false,
        error:
          "Workspace changed since evaluation: staged tree does not match the evaluated revision",
      };
    }

    // At this merge's turn, not only when the route queued it (SI-293), and
    // under a landing lease (SI-300): a freeze written from here until the
    // change is recorded as merged waits for this merge rather than missing it.
    const lease = await this.beginLanding(project.id);
    if (!("token" in lease)) return lease;
    // GC'd once the tree has landed (Task 6): both the latest-tip key and the
    // merged commit's sha-keyed copy (#124). A newer, unmerged commit keeps its
    // own sha-keyed copy, so deleting the latest key only ever costs a later
    // merge its fast path, never its correctness.
    const gc = { bucket, keys: shaKey !== undefined ? [latestKey, shaKey] : [latestKey] };
    const merge = { pushed: false, recorded: false };
    try {
      return await this.landViaR2(change, change.baseSha, project, staged, gc, log, merge);
    } finally {
      // A push whose status write failed keeps its lease (finishMergeLanding).
      await finishMergeLanding({ end: () => this.endLanding(lease.token) }, log, merge, {
        changeId: change.id,
      });
    }
  }

  /**
   * The push and the bookkeeping of {@link mergeViaR2}, under its landing
   * lease. Sets `merge.pushed` once the commit has landed and `merge.recorded`
   * once the change is recorded as merged, which decide whether the lease ends.
   */
  private async landViaR2(
    change: Change,
    baseSha: string,
    project: ProjectEntry,
    staged: StagedTree,
    gc: { bucket: R2Bucket; keys: string[] },
    log: Logger,
    merge: { pushed: boolean; recorded: boolean },
  ): Promise<MergeOutcome> {
    const changeId = change.id;
    this.projectRemote = project.remote;
    this.projectBranch = projectDefaultBranch(project);
    let result: StagedItemResult;
    try {
      result = await this.r2Coordinator().submit({
        changeId,
        baseSha,
        staged,
        // Re-validated inside the batch merge, right where the synthetic commit
        // is built (#124 defense in depth; O(1) string compare).
        ...(change.evaluatedTreeOid !== undefined
          ? { expectedTreeOid: change.evaluatedTreeOid }
          : {}),
      });
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!result.merged || !result.commit) {
      return {
        success: false,
        error: result.reason ?? "Merge conflict: change could not be auto-merged",
      };
    }
    merge.pushed = true;

    // Keep the cached head fresh so a later change that falls back to advance()
    // predicts the fast-forward correctly instead of racing on a stale head.
    await this.setHead(result.commit);

    const updateResult = await markChangeMerged(
      this.env.DB,
      log,
      changeId,
      mergeTransitionOpts(change, new Date().toISOString()),
    );
    if (!updateResult.success) return { success: false, error: updateResult.error.message };
    merge.recorded = true;
    const { transitioned } = updateResult.data;
    // A concurrent invocation already merged this change (interleaved before our
    // CAS). The winner recorded provenance and GC'd the staged tree; skip both so
    // a single logical merge yields exactly one set of side effects.
    if (!transitioned) {
      log.info("Change already merged by a concurrent invocation; skipping provenance", {
        changeId,
      });
      return { success: true, commit: result.commit, transitioned: false };
    }

    // The commit is already durable; provenance is bookkeeping — log a failure for
    // observability but don't fail the (successful) merge.
    const provenanceResult = await recordProvenance(this.env.DB, log, {
      commitSha: result.commit,
      project: change.project,
      projectId: change.projectId ?? project.id,
      workspace: change.workspace,
      changeId,
      ...(change.agentId !== undefined ? { agentId: change.agentId } : {}),
      ...(change.evalScore !== undefined ? { evalScore: change.evalScore } : {}),
      ...(change.agentModel !== undefined ? { model: change.agentModel } : {}),
      ...(change.agentPromptHash !== undefined ? { promptHash: change.agentPromptHash } : {}),
    });
    if (!provenanceResult.success) {
      log.error("Failed to record provenance after R2 merge", provenanceResult.error);
    }

    // GC the staged tree now that it has landed (see mergeViaR2).
    await Promise.all(
      gc.keys.map((k) =>
        gc.bucket.delete(k).catch((error) => {
          log.warn("Failed to delete staged tree", {
            key: k,
            error: error instanceof Error ? error.message : String(error),
          });
        }),
      ),
    );
    return { success: true, commit: result.commit, transitioned };
  }

  // --- Hot object index (ADR 004): staged tip trees in the DO's local SQLite ---
  // Reading them at merge time is a microsecond-scale local read instead of a
  // ~30ms-per-change R2 GET — the resolve phase was the batch path's dominant cost.
  private stagedTableReady = false;
  private ensureStagedTable(): void {
    if (this.stagedTableReady) return;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS staged_trees (workspace TEXT PRIMARY KEY, value BLOB NOT NULL, updated_at INTEGER NOT NULL)",
    );
    this.stagedTableReady = true;
  }

  /** Stage (upsert) a workspace's packed tip tree into the DO's local SQLite. */
  async stageTree(workspace: string, value: ArrayBuffer): Promise<void> {
    this.ensureStagedTable();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO staged_trees (workspace, value, updated_at) VALUES (?, ?, ?)",
      workspace,
      value,
      Date.now(),
    );
  }

  private readStagedTree(workspace: string): Uint8Array | null {
    this.ensureStagedTable();
    const rows = this.ctx.storage.sql
      .exec<{ value: ArrayBuffer }>("SELECT value FROM staged_trees WHERE workspace = ?", workspace)
      .toArray();
    const row = rows[0];
    return row ? new Uint8Array(row.value) : null;
  }

  /**
   * Read many staged trees from the LOCAL SQLite hot index in one RPC — replaces the
   * batch path's N per-change R2 GETs (~30ms each) with a single fast call. The
   * caller does the actual clone+merge+push in the Worker (the merge runs measurably
   * faster there than inside the DO).
   */
  async getStagedTrees(workspaces: string[]): Promise<{ workspace: string; value: Uint8Array }[]> {
    const out: { workspace: string; value: Uint8Array }[] = [];
    for (const ws of workspaces) {
      const value = this.readStagedTree(ws);
      if (value) out.push({ workspace: ws, value });
    }
    return out;
  }

  /**
   * Claim this project for a move into the org `target` (SI-260). The read and
   * the write run in one call, and a Durable Object takes one call at a time,
   * so two moves can't both see the claim free. Refused while another org's
   * move holds a live claim.
   */
  async claimMove(target: string, token: string): Promise<{ claimed: boolean }> {
    const existing = await this.ctx.storage.get<MoveClaim>(MOVE_CLAIM_KEY);
    const decision = decideMoveClaim(existing, { target, token }, Date.now());
    if ("refusedFor" in decision) return { claimed: false };
    await this.ctx.storage.put(MOVE_CLAIM_KEY, decision.claim);
    return { claimed: true };
  }

  /** Release the hold of the move named by `token`, leaving other moves' holds (SI-260). */
  async releaseMove(token: string): Promise<void> {
    const existing = await this.ctx.storage.get<MoveClaim>(MOVE_CLAIM_KEY);
    if (existing === undefined) return;
    const next = releaseMoveClaim(existing, token, Date.now());
    if (next === undefined) await this.ctx.storage.delete(MOVE_CLAIM_KEY);
    else await this.ctx.storage.put(MOVE_CLAIM_KEY, next);
  }

  /** GC staged trees from the hot index after their changes have landed. */
  async gcStagedTrees(workspaces: string[]): Promise<void> {
    if (workspaces.length === 0) return;
    this.ensureStagedTable();
    for (const ws of workspaces) {
      this.ctx.storage.sql.exec("DELETE FROM staged_trees WHERE workspace = ?", ws);
    }
  }

  /**
   * Deletion-cascade RPC: DO storage is only reachable from inside the class,
   * so the project cascade calls this to wipe the ref cache, bench state, and
   * the staged-tree hot index. In-memory state is reset too — a warm instance
   * surviving the purge must not serve stale refs if the name is ever reused.
   */
  async purge(): Promise<void> {
    // Serialize the wipe with any in-flight mergeViaR2/advanceLocked: without the
    // barrier a concurrent merge could re-populate storage or act on state we are
    // mid-reset, leaving a "deleted" repo warm with stale refs.
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAll();
      this.benchTree.clear();
      this.benchHead = undefined;
      this.benchBatches = 0;
      this.benchLanded = 0;
      this.benchConflicts = 0;
      this.warm = undefined;
      this.projectRemote = undefined;
      this.projectBranch = "main";
      this.stagedTableReady = false;
    });
  }

  // --- Landing leases and the merge barrier (SI-300): src/queue/merge-landing.ts ---

  /**
   * Take a landing lease for a merge about to push, then read the freeze. The
   * lease is stored first: that order is what lets {@link settleMerges} wait
   * for every merge that saw merges open. A frozen project (or a freeze that
   * cannot be read) drops the lease and answers why the merge must stop.
   *
   * Called by the merge paths that push outside this object's lock (the route's
   * squash and cold merges, the batch merge, `MergeQueue`) and by
   * {@link mergeViaR2}. Not reachable from outside the Worker.
   */
  async beginLanding(projectId: string): Promise<BeginLandingOutcome> {
    const log = createLogger({ component: "RepoDO.landing", projectId });
    const token = crypto.randomUUID();
    const key = `${LANDING_KEY_PREFIX}${token}`;
    await this.ctx.storage.put(key, Date.now());
    const frozen = await frozenMergeOutcome(this.env.DB, log, projectId);
    if (frozen) {
      await this.ctx.storage.delete(key);
      return frozen;
    }
    return { token };
  }

  /** Drop a landing lease once its merge has landed and been recorded, or failed. */
  async endLanding(token: string): Promise<void> {
    await this.ctx.storage.delete(`${LANDING_KEY_PREFIX}${token}`);
  }

  /**
   * The merge barrier the freeze route calls once a freeze is written: resolves
   * when every merge that was landing on this project when it was called has
   * finished. It changes no state (beyond dropping leases past their TTL).
   *
   * An `advance` in flight holds `blockConcurrencyWhile`, so this call is not
   * even delivered until it ends; the empty `blockConcurrencyWhile` says so in
   * code. Leases are waited on by polling storage, which other calls (each
   * merge's `endLanding`) can reach while this one sleeps. Only the leases that
   * existed at the start count: a lease taken later reads the freeze and stops.
   *
   * @param maxWaitMs - Longest wait, capped at {@link SETTLE_MAX_WAIT_MS}
   */
  async settleMerges(maxWaitMs: number = SETTLE_MAX_WAIT_MS): Promise<SettleOutcome> {
    await this.ctx.blockConcurrencyWhile(async () => {});
    const budget = Math.min(Math.max(0, maxWaitMs), SETTLE_MAX_WAIT_MS);
    const deadline = Date.now() + budget;
    let waitingFor = await this.liveLandings();
    while (true) {
      if (waitingFor.size === 0) return { settled: true, pending: 0 };
      if (Date.now() >= deadline) return { settled: false, pending: waitingFor.size };
      await new Promise((resolve) => setTimeout(resolve, LANDING_POLL_MS));
      const live = await this.liveLandings();
      waitingFor = new Set([...waitingFor].filter((key) => live.has(key)));
    }
  }

  /** The keys of leases still held, dropping any past their TTL. */
  private async liveLandings(): Promise<Set<string>> {
    const entries = await this.ctx.storage.list<number>({ prefix: LANDING_KEY_PREFIX });
    const now = Date.now();
    const live = new Set<string>();
    const expired: string[] = [];
    for (const [key, startedAt] of entries) {
      if (typeof startedAt === "number" && now - startedAt <= LANDING_LEASE_TTL_MS) live.add(key);
      else expired.push(key);
    }
    if (expired.length > 0) {
      createLogger({ component: "RepoDO.landing" }).warn("Dropping abandoned landing leases", {
        count: expired.length,
      });
      await this.ctx.storage.delete(expired);
    }
    return live;
  }

  /**
   * Break-glass resync (#418): fast-forward the project's default branch to
   * its GitHub copy, serialized with this repo's merges.
   *
   * Reading and comparing the two histories runs unlocked — it can take a
   * while and writes nothing. Only the push that moves the branch runs behind
   * `blockConcurrencyWhile`, the same barrier `advance` takes, so no merge can
   * interleave with it. A merge that landed while the histories were being
   * read is caught by the push itself: it is not forced, so Artifacts refuses
   * it and the resync reports that the project moved.
   *
   * The route has already decided the caller may do this and that `source` is
   * the project's own mirror or linked repository; this method is not
   * reachable from outside the Worker.
   */
  async resync(input: {
    project: ProjectEntry;
    source: ResyncSource;
    expectedSha?: string;
  }): Promise<ResyncOutcome> {
    const log = createLogger({ component: "RepoDO.resync", projectId: input.project.id });
    return runResync(
      this.env,
      input.project,
      input.source,
      {
        ...(input.expectedSha !== undefined ? { expectedSha: input.expectedSha } : {}),
        landing: (newSha, push) =>
          this.ctx.blockConcurrencyWhile(async () => {
            const pushed = await push();
            // Dropped whatever the push reported: on success the warm clone is
            // now behind the branch, and after a timeout nobody knows where the
            // branch is. Either way the next batch must re-clone, not push from
            // a stale tip and fail every change in it.
            this.warm = undefined;
            if (pushed.success && pushed.data.status === "pushed") await this.setHead(newSha);
            return pushed;
          }),
      },
      log,
    );
  }

  private async getHead(): Promise<string | undefined> {
    return this.ctx.storage.get<string>(HEAD_KEY);
  }

  private async setHead(oid: string): Promise<void> {
    await this.ctx.storage.put(HEAD_KEY, oid);
  }

  /**
   * Serialize advances per repo: the head read-modify-write must not interleave
   * across concurrent calls, or the cached head can record a value that isn't the
   * latest ref. (Group-commit will replace this coarse serialization later.)
   */
  async advance(changeId: string, logger?: Logger): Promise<MergeOutcome> {
    return this.ctx.blockConcurrencyWhile(() => this.advanceLocked(changeId, logger));
  }

  private async advanceLocked(changeId: string, logger?: Logger): Promise<MergeOutcome> {
    const log = logger ?? createLogger({ changeId, component: "RepoDO" });
    const timer = new PhaseTimer();
    const startedAt = Date.now();

    const changeResult = await getChange(this.env.DB, log, changeId);
    if (!changeResult.success) {
      return { success: false, error: changeResult.error.message };
    }
    const change = changeResult.data;
    if (!MERGEABLE_STATUSES.has(change.status)) {
      return { success: false, error: "Change not found or not ready to merge" };
    }

    try {
      const projectResult = await projectForChange(this.env.STATE, change, log);
      if (!projectResult.success) {
        return { success: false, error: projectResult.error.message };
      }
      const project = projectResult.data;

      // No-op if the owner is being erased (see MergeQueue.merge for rationale).
      if (await isTargetDeleting(this.env, project, log)) {
        log.info("Skipping advance for deleting owner", { changeId, projectId: project.id });
        return { success: false, error: "Project owner is being deleted" };
      }

      // At this merge's turn, not only when the route queued it (SI-293).
      const frozen = await frozenMergeOutcome(this.env.DB, log, project.id);
      if (frozen) return frozen;

      const workspaceResult = await getWorkspace(this.env.STATE, project.id, change.workspace, log);
      if (!workspaceResult.success) {
        return { success: false, error: workspaceResult.error.message };
      }
      const workspace = workspaceResult.data;

      const [projectToken, workspaceToken] = await timer.measure("tokenMintMs", () =>
        Promise.all([
          freshRepoToken(this.env.ARTIFACTS, project.remote, "write", log),
          freshRepoToken(this.env.ARTIFACTS, workspace.remote, "read", log),
        ]),
      );
      if (!projectToken.success) return { success: false, error: projectToken.error.message };
      if (!workspaceToken.success) return { success: false, error: workspaceToken.error.message };

      const expectedParent = change.baseSha;
      const head = await this.getHead();

      let commit: string | undefined;
      let outcome: CommitOutcome = "cold_fallback";

      // #124: the commit this merge must land — the sha the change was evaluated
      // against (#115/#123). Both fields pin the same revision; legacy changes
      // (pre-migration 024/026) have neither and merge the live tip.
      const pinnedSha = change.workspaceHeadSha ?? change.evaluatedSha;

      // Fast-forward fast path: only when we believe the project head is still the
      // change's base. A wrong cache cannot corrupt anything — the non-force push
      // inside fastForwardMerge rejects, and we cold-merge below.
      if (expectedParent && head && expectedParent === head) {
        const ff = await fastForwardMerge(
          project.remote,
          projectToken.data,
          workspace.remote,
          workspaceToken.data,
          expectedParent,
          log,
          timer,
          pinnedSha,
          projectDefaultBranch(project),
        );
        if (!ff.success && ff.error.code === "PINNED_SHA_UNREACHABLE") {
          // The evaluated commit is gone from the workspace (force-push rewound
          // it). No verifiable merge target exists — fail closed with the clear
          // error instead of cold-merging, which would re-clone only to fail the
          // same pinned-sha check.
          return { success: false, error: ff.error.message, code: ff.error.code };
        }
        if (ff.success && ff.data.fastForwarded && ff.data.commit) {
          commit = ff.data.commit;
          outcome = "fast_forward";
        }
      }

      // Cold fallback for every non-fast-forward case (race, missing base, push
      // rejection, or any FF error).
      if (!commit) {
        const coldResult = await mergeWorkspaceIntoProject(
          project.remote,
          projectToken.data,
          workspace.remote,
          workspaceToken.data,
          log,
          {
            strategy: "merge",
            timer,
            branch: projectDefaultBranch(project),
            // Merge the exact evaluated commit (#115/#124) AND assert the pinned
            // revision matches what was evaluated (SEC-2) — the same pinning the
            // cold route/MergeQueue paths apply. Legacy changes skip both.
            // pinnedSha, not workspaceHeadSha: a change carrying only
            // evaluatedSha would otherwise get a pinned fast-forward but an
            // unpinned cold merge. expectedWorkspaceSha keeps that fail-closed
            // rather than unsafe, but the cold path could not land the
            // evaluated commit the fast path lands. Same value, both paths.
            ...(pinnedSha !== undefined ? { workspaceSha: pinnedSha } : {}),
            ...(change.evaluatedSha !== undefined
              ? { expectedWorkspaceSha: change.evaluatedSha }
              : {}),
          },
        );
        if (!coldResult.success) {
          return { success: false, error: coldResult.error.message, code: coldResult.error.code };
        }
        commit = coldResult.data;
        outcome = "cold_fallback";
      }

      if (!commit) {
        return { success: false, error: "Merge did not produce a commit" };
      }
      const mergedCommit = commit;

      // Persist the new head before the bookkeeping writes. A crash after this
      // but before the status update leaves the change re-mergeable; a retry sees
      // head !== base, cold-merges, and isomorphic-git treats an already-applied
      // tree as up-to-date (content-addressed, no double apply).
      await timer.measure("refAdvanceMs", () => this.setHead(mergedCommit));

      const updateResult = await timer.measure("d1UpdateMs", () =>
        markChangeMerged(
          this.env.DB,
          log,
          changeId,
          mergeTransitionOpts(change, new Date().toISOString()),
        ),
      );
      if (!updateResult.success) {
        return { success: false, error: updateResult.error.message };
      }
      const { transitioned } = updateResult.data;
      // Concurrent invocation already merged this change; skip the redundant
      // provenance/metrics writes (the winner recorded them) — see mergeViaR2.
      if (!transitioned) {
        log.info("Change already merged by a concurrent invocation; skipping provenance/metrics", {
          changeId,
        });
        return { success: true, commit: mergedCommit, transitioned: false };
      }

      const provenanceResult = await timer.measure("provenanceMs", () =>
        recordProvenance(this.env.DB, log, {
          commitSha: mergedCommit,
          project: change.project,
          projectId: change.projectId ?? project.id,
          workspace: change.workspace,
          changeId,
          ...(change.agentId !== undefined ? { agentId: change.agentId } : {}),
          ...(change.evalScore !== undefined ? { evalScore: change.evalScore } : {}),
          ...(change.agentModel !== undefined ? { model: change.agentModel } : {}),
          ...(change.agentPromptHash !== undefined ? { promptHash: change.agentPromptHash } : {}),
        }),
      );
      if (!provenanceResult.success) {
        log.error("Failed to record provenance after merge", provenanceResult.error);
      }

      const metricsResult = await recordCommitMetrics(
        this.env.DB,
        {
          project: change.project,
          projectId: change.projectId ?? project.id,
          changeId,
          outcome,
          phases: commitPhasesFromSpans(timer.toObject()),
          totalMs: Date.now() - startedAt,
        },
        log,
      );
      if (!metricsResult.success) {
        log.warn("Failed to record commit metrics", { changeId });
      }

      return { success: true, commit: mergedCommit, transitioned };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }
}
