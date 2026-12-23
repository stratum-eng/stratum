/**
 * The native commit log lists the full history, merged-in commits included,
 * in the same order as the clone path (SI-425).
 *
 * The binding's own `log` follows first parents only (`src/types.ts`), so on a
 * history with a merge the fast path used to drop the commits the merge brought
 * in, while the clone path (`getCommitLog`, `loadRepoView`, isomorphic-git's
 * `log`) listed them. Here both paths read the same in-memory repository: the
 * native one through the fake binding, whose `log` is first-parent as
 * production's is, and the clone one by really cloning it over git smart HTTP.
 */
import git from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCommitLogPreferNative,
  MAX_NATIVE_LOG_DEPTH,
  MAX_NATIVE_LOG_WALK_CALLS,
  readRepoViewNative,
  walkCommitLogNative,
} from "../src/storage/artifacts-reads";
import { getCommitLog, loadRepoView, type NodeFS } from "../src/storage/git-ops";
import type { CommitLogEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { type FakeArtifacts, makeFakeArtifacts } from "./helpers/fake-artifacts-namespace";
import { type Calls, fakeRepo } from "./helpers/fake-artifacts-repo";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

const BASE = 1_700_000_000;

/** One commit: a label (also its message), its parents by label, its committer date. */
type Spec = { label: string; parents: string[]; at: number; authoredAt?: number };

/**
 * Writes `specs` (parents before children) into `fs` and points `main` at the
 * last one. Each commit adds a file named after its label, so every commit is
 * distinct. Returns each commit's hash by label.
 */
async function writeHistory(fs: NodeFS, specs: Spec[]): Promise<Map<string, string>> {
  const oids = new Map<string, string>();
  const files: { mode: string; path: string; oid: string; type: "blob" }[] = [];
  for (const spec of specs) {
    const blob = await git.writeBlob({ fs, dir: "/", blob: new TextEncoder().encode(spec.label) });
    files.push({ mode: "100644", path: `${spec.label}.txt`, oid: blob, type: "blob" });
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    const tree = await git.writeTree({ fs, dir: "/", tree: files });
    const who = (timestamp: number) => ({
      name: "Ada",
      email: "ada@test",
      timestamp,
      timezoneOffset: 0,
    });
    const oid = await git.writeCommit({
      fs,
      dir: "/",
      commit: {
        tree,
        parent: spec.parents.map((label) => {
          const parent = oids.get(label);
          if (!parent) throw new Error(`unknown parent ${label}`);
          return parent;
        }),
        author: who(spec.authoredAt ?? spec.at),
        committer: who(spec.at),
        message: `${spec.label}\n`,
      },
    });
    oids.set(spec.label, oid);
  }
  const tip = specs[specs.length - 1] as Spec;
  await git.writeRef({
    fs,
    dir: "/",
    ref: "refs/heads/main",
    value: oids.get(tip.label) as string,
    force: true,
  });
  return oids;
}

/** The issue's repro: main c1 -> c2, side1 off c2, merged with --no-ff, then c3. */
const MERGE: Spec[] = [
  { label: "c1", parents: [], at: BASE },
  { label: "c2", parents: ["c1"], at: BASE + 10 },
  { label: "side1", parents: ["c2"], at: BASE + 20 },
  { label: "merge", parents: ["c2", "side1"], at: BASE + 30 },
  { label: "c3", parents: ["merge"], at: BASE + 40 },
];

/**
 * Harder orderings: a long side branch interleaved with main by date, main
 * merged into the side branch and back, an octopus merge, two commits with the
 * same date (the one queued first goes first), and a parent dated after its
 * child (a skewed clock), listed straight after that child, ahead of older
 * commits queued before it.
 */
const TANGLED: Spec[] = [
  { label: "root", parents: [], at: BASE },
  { label: "m1", parents: ["root"], at: BASE + 10 },
  { label: "s1", parents: ["root"], at: BASE + 15 },
  { label: "m2", parents: ["m1"], at: BASE + 20 },
  { label: "s2", parents: ["s1"], at: BASE + 25 },
  { label: "s3", parents: ["s2", "m2"], at: BASE + 30 },
  { label: "t1", parents: ["m1"], at: BASE + 35 },
  { label: "u1", parents: ["m1"], at: BASE + 35 },
  { label: "skew", parents: ["m2"], at: BASE + 90 },
  { label: "m3", parents: ["skew"], at: BASE + 40 },
  { label: "octopus", parents: ["m3", "t1", "u1"], at: BASE + 50 },
  { label: "m4", parents: ["octopus", "s3"], at: BASE + 60 },
  { label: "m5", parents: ["m4"], at: BASE + 70 },
];

const REMOTE_NAME = "owner__walk";

describe("the commit log walk (SI-425)", () => {
  let artifacts: FakeArtifacts;

  beforeEach(() => {
    artifacts = makeFakeArtifacts(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        return (
          (await artifacts.serve(url, init)) ??
          new Response("no network in this test", { status: 599 })
        );
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A repository holding `specs`, with what both paths need to read it. */
  async function repoWith(specs: Spec[]) {
    const created = await artifacts.binding.create(REMOTE_NAME);
    const remote = artifacts.repos.get(REMOTE_NAME);
    if (!remote) throw new Error("the fake did not create the repository");
    const fs = remote.repo.fs as unknown as NodeFS;
    const oids = await writeHistory(fs, specs);
    const labelOf = new Map([...oids].map(([label, oid]) => [oid, label]));
    const labels = (log: { sha: string }[]) => log.map((c) => labelOf.get(c.sha));
    const token = created.token.split("?")[0] as string;
    return { remote: created.remote, token, fs, oids, labels };
  }

  async function cloneLog(remote: string, token: string, depth: number) {
    const log = await getCommitLog(remote, token, logger, depth);
    if (!log.success) throw log.error;
    return log.data;
  }

  async function nativeLog(remote: string, token: string, depth: number) {
    const log = await getCommitLogPreferNative(artifacts.binding, remote, token, logger, depth);
    if (!log.success) throw log.error;
    return log.data;
  }

  it("lists the commits a merge brought in, as the clone path does", async () => {
    const { remote, token, labels } = await repoWith(MERGE);
    const clone = await cloneLog(remote, token, 20);
    expect(labels(clone)).toEqual(["c3", "merge", "side1", "c2", "c1"]);
    const native = await nativeLog(remote, token, 20);
    expect(native).toEqual(clone);
  });

  it("orders by committer date and breaks ties by queue order, as the clone path does", async () => {
    const { remote, token, labels } = await repoWith(TANGLED);
    const clone = await cloneLog(remote, token, 50);
    // Pinned so a change to the reference order is seen, not silently matched.
    expect(labels(clone)).toEqual([
      "m5",
      "m4",
      "octopus",
      "m3",
      "skew",
      "t1",
      "u1",
      "s3",
      "s2",
      "m2",
      "s1",
      "m1",
      "root",
    ]);
    expect(await nativeLog(remote, token, 50)).toEqual(clone);
  });

  it("gives the same answer as the clone path at every limit and offset", async () => {
    for (const specs of [MERGE, TANGLED]) {
      artifacts.repos.delete(REMOTE_NAME);
      const { remote, token, fs } = await repoWith(specs);
      const full: CommitLogEntry[] = await cloneLog(remote, token, 50);
      const repo = fakeRepo(fs, remote, { log: 0, readCommit: 0, readTree: 0, readBlob: 0 });
      for (let limit = 1; limit <= specs.length + 1; limit++) {
        expect(await cloneLog(remote, token, limit)).toEqual(full.slice(0, limit));
        expect(await nativeLog(remote, token, limit)).toEqual(full.slice(0, limit));
        for (let offset = 0; offset <= specs.length; offset++) {
          const page = await walkCommitLogNative(repo, "main", limit, offset);
          expect(page.map((c) => c.hash)).toEqual(
            full.slice(offset, offset + limit).map((c) => c.sha),
          );
        }
      }
    }
  });

  it("gives the repo view the same commits as the clone path's view", async () => {
    const { remote, token, labels } = await repoWith(TANGLED);
    const clone = await loadRepoView(remote, token, logger, "main", 6);
    const native = await readRepoViewNative(artifacts.binding, remote, logger, "main", {
      commitDepth: 6,
    });
    if (!clone.success || !native.success) throw new Error("a view did not read");
    expect(labels(native.data.commits)).toEqual(["m5", "m4", "octopus", "m3", "skew", "t1"]);
    expect(native.data.commits).toEqual(clone.data.commits);
    expect(native.data.headSha).toBe(clone.data.headSha);
  });

  it("costs one read on a linear history, and one more per merge whose side branch it reaches", async () => {
    const linear: Spec[] = Array.from({ length: 30 }, (_, i) => ({
      label: `l${i}`,
      parents: i === 0 ? [] : [`l${i - 1}`],
      at: BASE + i,
    }));
    const { fs, remote } = await repoWith(linear);
    const calls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };
    const page = await walkCommitLogNative(fakeRepo(fs, remote, calls), "main", 20);
    expect(page).toHaveLength(20);
    expect(calls).toEqual({ log: 1, readCommit: 0, readTree: 0, readBlob: 0 });

    artifacts.repos.delete(REMOTE_NAME);
    const merged = await repoWith(MERGE);
    const mergeCalls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };
    await walkCommitLogNative(fakeRepo(merged.fs, merged.remote, mergeCalls), "main", 20);
    // The tip's chain, then side1's.
    expect(mergeCalls).toEqual({ log: 2, readCommit: 0, readTree: 0, readBlob: 0 });

    // A page that stops above the merge never reads the side branch.
    const shortCalls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };
    await walkCommitLogNative(fakeRepo(merged.fs, merged.remote, shortCalls), "main", 1);
    expect(shortCalls.log).toBe(1);
  });

  it("hands a walk past its read cap to the clone path, which gives the same answer", async () => {
    // An octopus with more parents than the walk may read for one page.
    const parents = Array.from({ length: MAX_NATIVE_LOG_WALK_CALLS + 5 }, (_, i) => `p${i}`);
    const specs: Spec[] = [
      ...parents.map((label, i) => ({ label, parents: [], at: BASE + i })),
      { label: "octopus", parents, at: BASE + 1_000 },
    ];
    const { remote, token, fs } = await repoWith(specs);
    const repo = fakeRepo(fs, remote, { log: 0, readCommit: 0, readTree: 0, readBlob: 0 });
    await expect(walkCommitLogNative(repo, "main", 5)).rejects.toThrow(/more than/);

    const warn = vi.spyOn(logger, "warn");
    const native = await nativeLog(remote, token, 5);
    expect(warn).toHaveBeenCalledWith("Falling back to a clone for the commit log", {
      remote,
      branch: "main",
    });
    expect(native).toEqual(await cloneLog(remote, token, 5));
    warn.mockRestore();
  });

  it("caps a page at the clone path's depth, and checks its arguments", async () => {
    const linear: Spec[] = Array.from({ length: MAX_NATIVE_LOG_DEPTH + 10 }, (_, i) => ({
      label: `l${i}`,
      parents: i === 0 ? [] : [`l${i - 1}`],
      at: BASE + i,
    }));
    const { fs, remote } = await repoWith(linear);
    const repo = fakeRepo(fs, remote, { log: 0, readCommit: 0, readTree: 0, readBlob: 0 });
    expect(await walkCommitLogNative(repo, "main", 100)).toHaveLength(MAX_NATIVE_LOG_DEPTH);
    expect(await walkCommitLogNative(repo, "main", 10, 45)).toHaveLength(5);
    expect(await walkCommitLogNative(repo, "main", 10, MAX_NATIVE_LOG_DEPTH)).toEqual([]);
    expect(await walkCommitLogNative(repo, "no-such-branch", 10)).toEqual([]);
    await expect(walkCommitLogNative(repo, "main", 0)).rejects.toThrow(RangeError);
    await expect(walkCommitLogNative(repo, "main", 5, -1)).rejects.toThrow(RangeError);
    await expect(walkCommitLogNative(repo, "main", Number.NaN)).rejects.toThrow(RangeError);
  });

  it("fails, rather than skipping it, on a parent the binding cannot read", async () => {
    const { fs, remote, oids } = await repoWith(MERGE);
    const tip = oids.get("c3") as string;
    const { commit } = await git.readCommit({ fs, dir: "/", oid: tip });
    const orphan = await git.writeCommit({
      fs,
      dir: "/",
      commit: { ...commit, parent: [tip, "f".repeat(40)], message: "merge a ghost\n" },
    });
    await git.writeRef({ fs, dir: "/", ref: "refs/heads/main", value: orphan, force: true });
    const repo = fakeRepo(fs, remote, { log: 0, readCommit: 0, readTree: 0, readBlob: 0 });
    await expect(walkCommitLogNative(repo, "main", 10)).rejects.toThrow(/could not be read/);
  });
});
