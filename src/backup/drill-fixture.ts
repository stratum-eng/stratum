/**
 * The restore drill's own fixture repository (SI-383).
 *
 * The weekly drill on staging (SI-381) proves a backup by restoring it, but it
 * had nothing to restore until someone signed in to staging and pinned a
 * project. So the drill keeps a small repository of its own in staging's
 * Artifacts, with a fixed, known history: three commits on `main`, a second
 * branch, a lightweight tag and an annotated tag. Every author, committer,
 * tagger and timestamp is fixed, so the history and its shas are the same on
 * every build, and the drill can tell when the repository no longer holds it.
 *
 * The fixture is not a project. It has no KV entry, no D1 row and no route: the
 * app's project lists, search, metrics, sweeps and deletions never see it. The
 * drill backs it up into the day's run with the same snapshot code the backup
 * uses for a project (`snapshotRepo`), under a synthetic project record that
 * lives only in that run's repo manifest, then restores it as it does a pinned
 * project. Nothing here takes a name from input: the repository name is the
 * constant below, and this module creates or deletes no other repository.
 *
 * Only `restore-drill.ts` calls this, and only on staging.
 */
import git from "isomorphic-git";
import { putBlob } from "../storage/backup-store";
import { type NodeFS, pushBranches, pushMain, pushTags } from "../storage/git-ops";
import { MemoryFS } from "../storage/memory-fs";
import { lazyRepoToken, readRepoRefs } from "../storage/repo-refs";
import { disposeRpc } from "../storage/rpc-dispose";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { fromPromise, type Result } from "../utils/result";
import { type SnapshotResult, snapshotRepo } from "./repo-snapshot";

/**
 * Whether an Artifacts `get` failure says the repo doesn't exist. The binding
 * throws an `ArtifactsError` whose `code` is `NOT_FOUND` for that, so an error
 * that carries a code is judged by the code alone: a permission, upstream or
 * internal error never counts, whatever its message says. Only an error with
 * no code at all falls back to the message (as `artifactsRepoExists` reads it).
 */
export function isMissingRepoError(error: unknown): boolean {
  // An error that carries a code of any type is judged by it alone: a numeric
  // code with "404" in its message is some other service's error, not a
  // missing fixture.
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code: unknown }).code === "NOT_FOUND";
  }
  const message = error instanceof Error ? error.message : String(error);
  return /not[ _-]?found|404|does not exist|no such/i.test(message);
}

/**
 * The fixture's Artifacts repository. A constant: never built from input.
 *
 * Workspace repos are named after the workspace alone, and a workspace name is
 * any `[\w-]` slug, so a plain name here could be one a person picked for a
 * workspace, and a drill that found its refs "moved" would delete that person's
 * work. The dot keeps it out of reach: no workspace or project repo name can
 * contain one.
 */
export const RESTORE_DRILL_FIXTURE_REPO = "stratum.restore-drill-fixture";
/**
 * The id its backup is kept under (`<runTs>/repos/<id>.pack`). Project ids are
 * UUIDs, so this can never name a real project.
 */
export const RESTORE_DRILL_FIXTURE_ID = "restore-drill-fixture";

const DIR = "/";
const DEFAULT_BRANCH = "main";
/** The second branch, at the second commit of `main`. */
export const FIXTURE_SIDE_BRANCH = "drill-side";
/** A lightweight tag on the first commit. */
export const FIXTURE_LIGHT_TAG = "drill-light";
/** An annotated tag on the tip of `main`. */
export const FIXTURE_ANNOTATED_TAG = "drill-annotated";

/** 2026-01-01T00:00:00Z: every timestamp in the history counts up from here. */
const EPOCH = 1_767_225_600;
const AUTHOR = { name: "Stratum restore drill", email: "restore-drill@stratum.invalid" };

/** The refs the fixture holds: branch or tag name to oid (an annotated tag's tag object). */
export interface FixtureRefs {
  branches: Record<string, string>;
  tags: Record<string, string>;
}

/** The commits, each a whole tree of files, in order on `main`. */
const COMMITS: Array<{ message: string; files: Record<string, string> }> = [
  {
    message: "Start the restore drill fixture",
    files: { "README.md": "# Restore drill fixture\n\nKept by the weekly restore drill.\n" },
  },
  {
    message: "Add a nested file",
    files: {
      "README.md": "# Restore drill fixture\n\nKept by the weekly restore drill.\n",
      "docs/notes.txt": "A file in a folder, so the history has a nested tree.\n",
    },
  },
  {
    message: "Change the readme",
    files: {
      "README.md": "# Restore drill fixture\n\nKept by the weekly restore drill on staging.\n",
      "docs/notes.txt": "A file in a folder, so the history has a nested tree.\n",
    },
  },
];

async function writeFiles(fs: NodeFS, files: Record<string, string>): Promise<string> {
  // Group by top-level folder; one level of nesting is all the fixture needs.
  const top: Array<{ mode: string; path: string; oid: string; type: "blob" | "tree" }> = [];
  const folders = new Map<string, Record<string, string>>();
  for (const [path, content] of Object.entries(files)) {
    const slash = path.indexOf("/");
    if (slash === -1) {
      const oid = await git.writeBlob({ fs, dir: DIR, blob: new TextEncoder().encode(content) });
      top.push({ mode: "100644", path, oid, type: "blob" });
    } else {
      const folder = path.slice(0, slash);
      const inner = folders.get(folder) ?? {};
      inner[path.slice(slash + 1)] = content;
      folders.set(folder, inner);
    }
  }
  for (const [folder, inner] of folders) {
    top.push({ mode: "040000", path: folder, oid: await writeFiles(fs, inner), type: "tree" });
  }
  return git.writeTree({ fs, dir: DIR, tree: top });
}

/**
 * Build the fixture's history in memory. Deterministic: the same objects, and
 * so the same refs, every time.
 */
export async function buildFixtureHistory(): Promise<{
  fs: NodeFS;
  dir: string;
  refs: FixtureRefs;
}> {
  const fs = new MemoryFS().toNodeFS() as unknown as NodeFS;
  await git.init({ fs, dir: DIR, defaultBranch: DEFAULT_BRANCH });
  const commits: string[] = [];
  for (const [index, spec] of COMMITS.entries()) {
    const who = { ...AUTHOR, timestamp: EPOCH + index * 60, timezoneOffset: 0 };
    const oid = await git.writeCommit({
      fs,
      dir: DIR,
      commit: {
        tree: await writeFiles(fs, spec.files),
        parent: commits.length > 0 ? [commits[commits.length - 1] as string] : [],
        author: who,
        committer: who,
        message: `${spec.message}\n`,
      },
    });
    commits.push(oid);
  }
  const [first, second, tip] = commits as [string, string, string];
  const annotated = await git.writeTag({
    fs,
    dir: DIR,
    tag: {
      object: tip,
      type: "commit",
      tag: FIXTURE_ANNOTATED_TAG,
      tagger: { ...AUTHOR, timestamp: EPOCH + 600, timezoneOffset: 0 },
      message: "The restore drill's annotated tag\n",
    },
  });
  const refs: FixtureRefs = {
    branches: { [DEFAULT_BRANCH]: tip, [FIXTURE_SIDE_BRANCH]: second },
    tags: { [FIXTURE_LIGHT_TAG]: first, [FIXTURE_ANNOTATED_TAG]: annotated },
  };
  for (const [name, oid] of Object.entries(refs.branches)) {
    await git.writeRef({ fs, dir: DIR, ref: `refs/heads/${name}`, value: oid, force: true });
  }
  for (const [name, oid] of Object.entries(refs.tags)) {
    await git.writeRef({ fs, dir: DIR, ref: `refs/tags/${name}`, value: oid, force: true });
  }
  return { fs, dir: DIR, refs };
}

/**
 * The refs that differ between what the fixture should hold and what it holds,
 * as full ref names. Extra refs count: the fixture holds exactly its history.
 */
export function fixtureRefDifferences(expected: FixtureRefs, found: FixtureRefs): string[] {
  const differ = (prefix: string, want: Record<string, string>, have: Record<string, string>) =>
    [...new Set([...Object.keys(want), ...Object.keys(have)])]
      .filter((name) => want[name] !== have[name])
      .sort()
      .map((name) => `${prefix}${name}`);
  return [
    ...differ("refs/heads/", expected.branches, found.branches),
    ...differ("refs/tags/", expected.tags, found.tags),
  ];
}

/** What preparing the fixture did. `reason` says why it was recreated, or why it failed. */
export type FixturePreparation =
  | { ok: true; remote: string; action: "created" | "reused" }
  | { ok: true; remote: string; action: "recreated"; reason: string }
  | { ok: false; reason: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Create the fixture repository and push its whole history; deletes it again on a failure. */
async function createFixture(env: Env, logger: Logger): Promise<Result<string, string>> {
  const created = await fromPromise(env.ARTIFACTS.create(RESTORE_DRILL_FIXTURE_REPO));
  if (!created.success) {
    return { success: false, error: `Could not create it: ${message(created.error)}` };
  }
  const { remote, token } = created.data;
  // Everything after the create, building the history included, fails into
  // the same cleanup: a repo left empty is no fixture either.
  const pushed = await (async (): Promise<Result<void, string>> => {
    const history = await buildFixtureHistory();
    const main = await pushMain(remote, token, history.fs, history.dir, logger, {
      branch: DEFAULT_BRANCH,
    });
    if (!main.success) return { success: false, error: main.error.message };
    const branches = await pushBranches(
      remote,
      token,
      history.fs,
      history.dir,
      Object.keys(history.refs.branches).filter((name) => name !== DEFAULT_BRANCH),
      logger,
    );
    if (!branches.success) return { success: false, error: branches.error.message };
    const tags = await pushTags(
      remote,
      token,
      history.fs,
      history.dir,
      Object.keys(history.refs.tags),
      logger,
    );
    return tags.success
      ? { success: true, data: undefined }
      : { success: false, error: tags.error.message };
  })().catch((error: unknown): Result<void, string> => ({ success: false, error: message(error) }));
  if (!pushed.success) {
    // Half a history is no fixture: remove it, so the next pass starts clean.
    const removed = await fromPromise(env.ARTIFACTS.delete(RESTORE_DRILL_FIXTURE_REPO));
    if (!removed.success) {
      logger.warn("Restore drill could not remove a half-made fixture repo", {
        repo: RESTORE_DRILL_FIXTURE_REPO,
      });
    }
    return { success: false, error: `Could not push its history: ${pushed.error}` };
  }
  logger.info("Restore drill created its fixture repo", { repo: RESTORE_DRILL_FIXTURE_REPO });
  return { success: true, data: remote };
}

/**
 * Make sure the fixture exists and holds exactly its known history: create it
 * when it is missing, reuse it when its refs match, and delete and recreate it
 * when they don't. Never throws.
 *
 * A fixture whose refs can't be read is reported, not recreated: an outage is
 * no reason to delete anything.
 */
export async function prepareDrillFixture(env: Env, logger: Logger): Promise<FixturePreparation> {
  if (!env.ARTIFACTS) return { ok: false, reason: "The ARTIFACTS binding is not configured" };
  try {
    const existing = await fromPromise(env.ARTIFACTS.get(RESTORE_DRILL_FIXTURE_REPO));
    // `get` throws for a repo that doesn't exist, and for an outage too. Only
    // an answer that says the repo is missing leads to creating it: anything
    // else is reported, so an outage never turns into a create.
    if (!existing.success && !isMissingRepoError(existing.error)) {
      return { ok: false, reason: "The fixture repo could not be read" };
    }
    if (!existing.success || existing.data == null) {
      if (existing.success) disposeRpc(existing.data);
      const created = await createFixture(env, logger);
      return created.success
        ? { ok: true, remote: created.data, action: "created" }
        : { ok: false, reason: created.error };
    }

    const handle = existing.data;
    let remote: string;
    try {
      // Awaited because a property of an RPC stub may arrive as a promise.
      remote = await Promise.resolve(handle.remote);
    } finally {
      disposeRpc(handle);
    }
    const refs = await readRepoRefs(
      remote,
      lazyRepoToken(env.ARTIFACTS, remote, "read", logger),
      logger,
      { artifacts: env.ARTIFACTS },
    );
    if (!refs.success) {
      return { ok: false, reason: `Could not read its refs: ${refs.error.message}` };
    }
    const expected = (await buildFixtureHistory()).refs;
    const differences = fixtureRefDifferences(expected, {
      branches: refs.data.branches,
      tags: refs.data.tags,
    });
    if (differences.length === 0) return { ok: true, remote, action: "reused" };

    logger.warn("Restore drill fixture no longer holds its known history; recreating it", {
      repo: RESTORE_DRILL_FIXTURE_REPO,
      differences,
    });
    const deleted = await fromPromise(env.ARTIFACTS.delete(RESTORE_DRILL_FIXTURE_REPO));
    if (!deleted.success) {
      return {
        ok: false,
        reason: `Its refs no longer matched its history, and it could not be deleted: ${message(deleted.error)}`,
      };
    }
    const created = await createFixture(env, logger);
    if (!created.success) {
      return {
        ok: false,
        reason: `Its refs no longer matched its history, and recreating it failed. ${created.error}`,
      };
    }
    const shown = differences.slice(0, 3).join(", ");
    const more = differences.length > 3 ? ` and ${differences.length - 3} more` : "";
    return {
      ok: true,
      remote: created.data,
      action: "recreated",
      reason: `Its refs no longer matched its known history (${shown}${more}), so it was recreated`,
    };
  } catch (error) {
    logger.error(
      "Restore drill could not prepare its fixture repo",
      error instanceof Error ? error : undefined,
    );
    return { ok: false, reason: `Preparing it failed: ${message(error)}` };
  }
}

/**
 * The record the fixture's backup is kept under. Only ever written into a
 * run's repo manifest in R2, never to KV or D1, so nothing in the app lists it.
 */
export function fixtureProject(remote: string): ProjectEntry {
  return {
    id: RESTORE_DRILL_FIXTURE_ID,
    name: RESTORE_DRILL_FIXTURE_REPO,
    slug: RESTORE_DRILL_FIXTURE_REPO,
    namespace: "@restore-drill",
    ownerId: "system",
    ownerType: "org",
    remote,
    createdAt: new Date(EPOCH * 1000).toISOString(),
    visibility: "private",
  };
}

/** What backing up the fixture into a run did. */
export type FixtureBackup = { ok: true } | { ok: false; skipped?: true; reason: string };

/**
 * Back the fixture up into the run `runTs`, as the backup does a project:
 * `snapshotRepo`, then the pack and its manifest under `<runTs>/repos/`. It
 * writes no cursor and no repository size, which are D1 rows keyed by project,
 * and it leaves the run's own manifest (health, counts) as the backup wrote it,
 * so retention judges the run exactly as before. The blobs go when the run is
 * pruned. Never throws.
 */
export async function backupDrillFixture(
  env: Env,
  runTs: string,
  remote: string,
  logger: Logger,
  snapshot: typeof snapshotRepo = snapshotRepo,
): Promise<FixtureBackup> {
  const bucket = env.BACKUPS;
  if (!bucket) return { ok: false, reason: "The BACKUPS bucket is not configured" };
  try {
    const snap = await snapshot(env, fixtureProject(remote), runTs, logger);
    if (!snap.success) return { ok: false, reason: `Could not snapshot it: ${snap.error.message}` };
    const result: SnapshotResult = snap.data;
    if (result.status === "skipped") {
      return { ok: false, skipped: true, reason: result.reason };
    }
    const prefix = `${runTs}/repos/${RESTORE_DRILL_FIXTURE_ID}`;
    const pack = await putBlob(bucket, `${prefix}.pack`, result.snapshot.pack, env, logger);
    const manifest = await putBlob(
      bucket,
      `${prefix}.manifest.json`,
      new TextEncoder().encode(JSON.stringify(result.snapshot.manifest)),
      env,
      logger,
    );
    if (!pack.success || !manifest.success) {
      return { ok: false, reason: "Could not write its backup to the run" };
    }
    return { ok: true };
  } catch (error) {
    logger.error(
      "Restore drill could not back up its fixture repo",
      error instanceof Error ? error : undefined,
    );
    return { ok: false, reason: `Backing it up failed: ${message(error)}` };
  }
}
