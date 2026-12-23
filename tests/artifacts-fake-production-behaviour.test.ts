/**
 * SI-418: the Artifacts test fake (`tests/helpers/fake-artifacts-namespace.ts`)
 * answers as production does wherever Cloudflare's local simulator does not.
 *
 * Three behaviours exist for each binding call: production's, the local
 * simulator's (`npm run test:artifacts-sim`), and the fake's, which most of
 * our Artifacts tests run against. One test below per known difference
 * between the simulator and production, in the order of the table "Where the
 * simulator differs from production" in `tests/integration/artifacts-sim/README.md`
 * (keep the two lists the same). Each test says what the simulator does, what
 * production does, and where production's behaviour comes from. Changing the
 * fake to the simulator's behaviour for any of them fails that test.
 *
 * Sources named below:
 * - "SDK notes": the Artifacts SDK authors' notes of Dec 8 2026, quoted in
 *   SI-350 ("the simulator resolves HEAD and refs/heads/x (production
 *   doesn't), has no listRefs and no recursive tree listing, rejects a commit
 *   hash in readTree, returns INTERNAL_ERROR for readCommit of a tree hash,
 *   and rejects log({ limit: 0 })").
 * - "binding docs": Cloudflare's Artifacts Workers binding reference
 *   (developers.cloudflare.com/artifacts/api/workers-binding/), as of the
 *   2026-12-17 SDK release.
 * - "workers-types": `ArtifactsRepo` and `Artifacts` in
 *   `@cloudflare/workers-types` 5.20261211.1 (installed, not yet imported by
 *   `src/types.ts`).
 * - "git protocol docs": developers.cloudflare.com/artifacts/api/git-protocol/
 *   and /artifacts/guides/authentication/.
 * - `src/types.ts` (the binding as our code declares it) and
 *   `src/storage/native-reads.ts` (`toArtifactsRef`, SI-356).
 */
import git from "isomorphic-git";
import { beforeAll, describe, expect, it } from "vitest";
import { artifactsRepoNameFromRemote } from "../src/storage/artifacts-remote";
import { listTreeNative, toArtifactsRef, withNativeRepo } from "../src/storage/native-reads";
import type {
  ArtifactsRepo,
  ArtifactsTreeListing,
  ArtifactsTreeListingOptions,
} from "../src/types";
import type { Logger } from "../src/utils/logger";
import {
  commitFiles,
  type FakeArtifacts,
  type FakeArtifactsRepo,
  type FakeTokenResult,
  makeFakeArtifacts,
} from "./helpers/fake-artifacts-namespace";
import type { FakeGitRemote } from "./helpers/fake-git-server";

const logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

/** The production remote form: `https://<account>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`. */
const PRODUCTION_REMOTE =
  /^https:\/\/[a-z0-9-]+\.artifacts\.cloudflare\.net\/git\/[^/]+\/[^/]+\.git$/;
const REPO = "behaviour";

interface Fixture {
  artifacts: FakeArtifacts;
  remote: FakeGitRemote;
  /** `main`, newest first: the merge, then its first parents. */
  main: string[];
  /** The commit on `feature/login` that the merge brought in. */
  featureTip: string;
  /** The commit `v1.0` (lightweight) and `v2.0` (annotated) name. */
  v1: string;
  v2: string;
  /** The annotated tag object behind `v2.0`. */
  v2Tag: string;
  /** `main`'s root tree, and a blob in it. */
  rootTree: string;
  blob: string;
}

let fx: Fixture;

/**
 * One repository: `main` is c1, c2, c3 and a merge of `feature/login` (c2 plus
 * one commit) onto c3; `v1.0` is a lightweight tag on c1, `v2.0` an annotated
 * tag on c2. Files are nested two folders deep for the tree listing.
 */
async function buildFixture(): Promise<Fixture> {
  const artifacts = makeFakeArtifacts(() => undefined);
  await artifacts.binding.create(REPO);
  const remote = artifacts.repos.get(REPO) as FakeGitRemote;
  const { fs, dir } = remote.repo;
  const c1 = await commitFiles(remote, { "README.md": "# Behaviour\n" }, "c1", 1_700_000_001);
  const c2 = await commitFiles(
    remote,
    { "src/lib/a.ts": "export const a = 1;\n" },
    "c2",
    1_700_000_002,
  );
  const c3 = await commitFiles(remote, { "docs/guide.md": "guide\n" }, "c3", 1_700_000_003);
  const who = { name: "Ada", email: "ada@test", timestamp: 1_700_000_010, timezoneOffset: 0 };
  const { commit: c2Commit } = await git.readCommit({ fs, dir, oid: c2 });
  const featureTip = await git.writeCommit({
    fs,
    dir,
    commit: { tree: c2Commit.tree, parent: [c2], author: who, committer: who, message: "login\n" },
  });
  await git.writeRef({ fs, dir, ref: "refs/heads/feature/login", value: featureTip });
  const { commit: c3Commit } = await git.readCommit({ fs, dir, oid: c3 });
  const merge = await git.writeCommit({
    fs,
    dir,
    commit: {
      tree: c3Commit.tree,
      parent: [c3, featureTip],
      author: who,
      committer: who,
      message: "merge login\n",
    },
  });
  await git.writeRef({ fs, dir, ref: "refs/heads/main", value: merge, force: true });
  await git.tag({ fs, dir, ref: "v1.0", object: c1 });
  await git.annotatedTag({ fs, dir, ref: "v2.0", object: c2, message: "v2\n", tagger: who });
  const v2Tag = await git.resolveRef({ fs, dir, ref: "refs/tags/v2.0" });
  const { tree } = await git.readTree({ fs, dir, oid: c3Commit.tree });
  const readme = tree.find((entry) => entry.path === "README.md");
  return {
    artifacts,
    remote,
    main: [merge, c3, c2, c1],
    featureTip,
    v1: c1,
    v2: c2,
    v2Tag,
    rootTree: c3Commit.tree,
    blob: readme?.oid as string,
  };
}

/** A fresh handle on the fixture repo, with the methods production has. */
async function repo(): Promise<FakeArtifactsRepo> {
  return (await fx.artifacts.binding.get(REPO)) as FakeArtifactsRepo;
}

const hashes = (commits: { hash: string }[]) => commits.map((commit) => commit.hash);
const text = async (blob: Blob | null) => (blob === null ? null : blob.text());
const listing = (handle: ArtifactsRepo, opts: ArtifactsTreeListingOptions) =>
  (
    handle.readTree as unknown as (
      o: ArtifactsTreeListingOptions,
    ) => Promise<ArtifactsTreeListing | null>
  )(opts);

beforeAll(async () => {
  fx = await buildFixture();
});

describe("the Artifacts fake follows production where the simulator differs (SI-418)", () => {
  it("1. HEAD reads as not found in log, readFile and the tree listing", async () => {
    // Simulator: resolves HEAD itself. Production: not found. Sources: SDK
    // notes; `toArtifactsRef` (SI-356), which exists because production refuses
    // HEAD; the tree listing's `ref` in `src/types.ts` ("not `HEAD`"). The
    // binding docs and workers-types say `log`'s ref "defaults to HEAD": that
    // is the omitted ref, which reads the default branch here.
    const handle = await repo();
    expect(await handle.log({ ref: "HEAD" })).toEqual([]);
    expect(await handle.readFile({ ref: "HEAD", path: "README.md" })).toBeNull();
    expect(await listing(handle, { ref: "HEAD" })).toBeNull();
    expect(hashes(await handle.log({ limit: 1 }))).toEqual([fx.main[0]]);
  });

  it("2. refs/heads/<name> reads as not found; the short branch name resolves", async () => {
    // Simulator: resolves `refs/heads/x`. Production: not found. Sources: SDK
    // notes; `toArtifactsRef` turns `refs/heads/x` into `x` for this reason
    // (SI-356). Branch names: binding docs ("Branch, tag, or commit hash").
    const handle = await repo();
    expect(await handle.log({ ref: "refs/heads/main" })).toEqual([]);
    expect(await handle.log({ ref: "refs/heads/feature/login" })).toEqual([]);
    expect(await handle.readFile({ ref: "refs/heads/main", path: "README.md" })).toBeNull();
    expect(await listing(handle, { ref: "refs/heads/main" })).toBeNull();
    expect(hashes(await handle.log({ ref: "feature/login", limit: 1 }))).toEqual([fx.featureTip]);
    expect(await text(await handle.readFile({ ref: "main", path: "README.md" }))).toBe(
      "# Behaviour\n",
    );
  });

  it("3. refs/tags/<name> reads as not found; bare tag names resolve, annotated ones peeled", async () => {
    // Simulator: resolves `refs/tags/x` and bare tag names. Production:
    // `refs/...` is not found (SI-356: `toArtifactsRef` turns `refs/tags/x`
    // into the tag's commit through `listRefs` for this reason); a bare tag
    // name resolves (binding docs and workers-types: "Branch, tag, or commit
    // ID"). That an annotated tag resolves to the commit it peels to is not
    // stated; reading a log "from a tag" can only start at a commit.
    const handle = await repo();
    expect(await handle.log({ ref: "refs/tags/v1.0" })).toEqual([]);
    expect(await handle.readFile({ ref: "refs/tags/v2.0", path: "README.md" })).toBeNull();
    expect(hashes(await handle.log({ ref: "v1.0" }))).toEqual([fx.v1]);
    expect(hashes(await handle.log({ ref: "v2.0", limit: 1 }))).toEqual([fx.v2]);
    expect(await text(await handle.readFile({ ref: "v2.0", path: "src/lib/a.ts" }))).toBe(
      "export const a = 1;\n",
    );
  });

  it("4. listRefs exists: sorted, paged, annotated tags peeled, prefix checked", async () => {
    // Simulator: no `listRefs` (SI-348). Production: has it. Sources:
    // `src/types.ts` (`listRefs`: "`prefix` must start with `refs/`; `limit` is
    // 1 to 100"), binding docs ("refs in ascending UTF-8 order. Annotated tags
    // that peel to a commit include `peeledHash`"; `head` is HEAD's target and
    // hash).
    const handle = await repo();
    expect(typeof handle.listRefs).toBe("function");
    const all = await handle.listRefs?.({ prefix: "refs/" });
    expect(all?.refs.map((ref) => ref.name)).toEqual([
      "refs/heads/feature/login",
      "refs/heads/main",
      "refs/tags/v1.0",
      "refs/tags/v2.0",
    ]);
    expect(all?.head).toEqual({ target: "refs/heads/main", hash: fx.main[0] });
    expect(all?.cursor).toBeUndefined();
    const v2 = all?.refs.find((ref) => ref.name === "refs/tags/v2.0");
    expect(v2).toMatchObject({ kind: "tag", shortName: "v2.0", hash: fx.v2Tag, peeledHash: fx.v2 });
    expect(all?.refs.find((ref) => ref.name === "refs/tags/v1.0")?.peeledHash).toBeUndefined();

    const first = await handle.listRefs?.({ prefix: "refs/heads/", limit: 1 });
    expect(first?.refs.map((ref) => ref.shortName)).toEqual(["feature/login"]);
    const second = await handle.listRefs?.({
      prefix: "refs/heads/",
      limit: 1,
      cursor: first?.cursor ?? undefined,
    });
    expect(second?.refs.map((ref) => ref.shortName)).toEqual(["main"]);
    expect(second?.cursor).toBeUndefined();

    await expect(handle.listRefs?.({ prefix: "heads/" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(handle.listRefs?.({ limit: 101 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    // So `toArtifactsRef` resolves a full tag name natively, as in production.
    expect(await toArtifactsRef(handle, "refs/tags/v2.0")).toBe(fx.v2);
  });

  it("5. the recursive path-and-ref tree listing exists, and listTreeNative uses it", async () => {
    // Simulator: neither `readTreeAtPath` nor the `readTree(opts)` overload
    // (SI-349), so `listTreeNative` walks folder by folder. Production: has the
    // overload. Sources: SDK notes; binding docs (`readTree(opts?)`: ref, path,
    // recursive, limit up to 1,000, maxDepth up to 64, cursor pinned to
    // `treeHash`; file entries carry `size`); `ArtifactsReadTreeListing` in
    // `src/types.ts`.
    const handle = await repo();
    const page = await listing(handle, { ref: "main", recursive: true });
    expect(page?.treeHash).toBe(fx.rootTree);
    expect(page?.truncated).toBe(false);
    expect(page?.entries.map((entry) => entry.path)).toEqual([
      "README.md",
      "docs",
      "docs/guide.md",
      "src",
      "src/lib",
      "src/lib/a.ts",
    ]);
    expect(page?.entries.find((entry) => entry.path === "README.md")?.size).toBe(12);

    const firstPage = await listing(handle, { ref: "main", recursive: true, limit: 4 });
    expect(firstPage?.truncated).toBe(true);
    const rest = await listing(handle, { cursor: firstPage?.cursor ?? undefined, limit: 4 });
    expect([...(firstPage?.entries ?? []), ...(rest?.entries ?? [])]).toEqual(page?.entries);
    expect(await listing(handle, { ref: "main", path: "src" })).toMatchObject({
      path: "src",
      entries: [{ path: "lib", type: "tree" }],
    });
    expect(await listing(handle, { ref: "main", path: "README.md" })).toBeNull();

    const listed = await listTreeNative(handle, { commitHash: fx.main[0] as string });
    expect(listed?.via).toBe("listing");
    expect(listed?.entries.map((entry) => entry.path)).toEqual(
      page?.entries.map((entry) => entry.path),
    );
  });

  it("6. readTree takes a commit hash (its root tree) and refuses a blob", async () => {
    // Simulator: rejects a commit hash. Production: "Commit hashes resolve to
    // the commit's root tree"; "Throws INVALID_INPUT if hash identifies a blob
    // or tag" (binding docs, and the 2026-12-17 changelog). Sources: SDK notes;
    // binding docs. workers-types 5.20261211.1, from before that release, says
    // a non-tree is `INTERNAL_ERROR`; the newer docs are followed.
    const handle = await repo();
    const byCommit = await handle.readTree(fx.main[0] as string);
    expect(byCommit).not.toBeNull();
    expect(byCommit).toEqual(await handle.readTree(fx.rootTree));
    await expect(handle.readTree(fx.blob)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("7. readCommit answers null for a tree or a blob", async () => {
    // Simulator: throws INTERNAL_ERROR for a tree hash. Production: null.
    // Sources: SDK notes; binding docs ("returns null if the object does not
    // exist or is not a commit (for example, a tree, blob, or tag)").
    // workers-types 5.20261211.1 says `INTERNAL_ERROR` for a non-commit; the
    // SDK notes and the newer docs are followed.
    const handle = await repo();
    expect(await handle.readCommit(fx.rootTree)).toBeNull();
    expect(await handle.readCommit(fx.blob)).toBeNull();
    expect((await handle.readCommit(fx.main[1] as string))?.hash).toBe(fx.main[1]);
  });

  it("8. log takes limit 0", async () => {
    // Simulator: throws "Invalid limit: must be a positive integer.".
    // Production: does not reject it. Source: SDK notes. What production
    // answers for it is not established; the fake answers [] (at most zero
    // commits).
    const handle = await repo();
    await expect(handle.log({ ref: "main", limit: 0 })).resolves.toEqual([]);
  });

  it("9. remotes are in production's form", async () => {
    // Simulator: `http://127.0.0.1:<port>/git/<namespace>/<repo>.git`.
    // Production: `https://<account>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`.
    // Sources: git protocol docs; workers-types ("HTTPS git remote URL");
    // `artifactsRepoNameFromRemote` reads only this form.
    const handle = await repo();
    const created = await fx.artifacts.binding.create("remote-form");
    const forked = await handle.fork("remote-form-fork");
    for (const remote of [created.remote, forked.remote, (await handle.info()).remote]) {
      expect(remote).toMatch(PRODUCTION_REMOTE);
    }
    expect(artifactsRepoNameFromRemote(created.remote)).toBe("remote-form");
    expect(artifactsRepoNameFromRemote(forked.remote)).toBe("remote-form-fork");
  });

  it("10. an annotated tag object: readCommit and readBlob answer null, readTree refuses it", async () => {
    // Simulator: `readCommit` on a tag object throws INTERNAL_ERROR (so
    // `resolveTagDetailsNative` never resolves an annotated tag there).
    // Production: null. Sources: SI-417's README; binding docs (`readCommit`:
    // null for a tag; `readBlob`: null if "not a blob"; `readTree(hash)`:
    // INVALID_INPUT for a tag).
    const handle = await repo();
    expect(await handle.readCommit(fx.v2Tag)).toBeNull();
    expect(await handle.readBlob(fx.v2Tag)).toBeNull();
    await expect(handle.readTree(fx.v2Tag)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("11. a short commit hash does not resolve (production's answer not established)", async () => {
    // Simulator: `log` and `readFile` answer [] and null for an abbreviated
    // hash. Production: not established; the binding docs and `src/types.ts`
    // speak of full hashes only, and `toArtifactsRef` passes short ones
    // through. The fake keeps the simulator's answer, the cautious one: a
    // reader that depends on a short hash finds nothing here either.
    const handle = await repo();
    const short = (fx.main[1] as string).slice(0, 7);
    expect(await handle.log({ ref: short })).toEqual([]);
    expect(await handle.readFile({ ref: short, path: "README.md" })).toBeNull();
  });

  it("12. log follows first parents, honours offset, and answers [] past the end", async () => {
    // Simulator: the same (first parents; an offset past the end is []).
    // Production: binding docs and workers-types ("first-parent chain, newest
    // first"; `offset`: "Number of matching commits to skip"; `limit` capped
    // at 1000). Before SI-418 the fake ignored `offset`. Whether production
    // caps or refuses a limit over 1,000 is stated ("capped") but not
    // exercised here.
    const handle = await repo();
    const all = hashes(await handle.log({ ref: "main" }));
    expect(all).toEqual(fx.main);
    expect(all).not.toContain(fx.featureTip);
    expect(hashes(await handle.log({ ref: "main", offset: 1, limit: 2 }))).toEqual(
      fx.main.slice(1, 3),
    );
    expect(await handle.log({ ref: "main", offset: 10 })).toEqual([]);
  });

  it("13. handles are disposable, and a disposed handle refuses calls", async () => {
    // Simulator: its stubs reach Node through Miniflare's proxy without
    // `Symbol.dispose`, so nothing can be disposed. Production: the handle is
    // an RPC stub to dispose when done (`src/types.ts`; workers-types
    // `ArtifactsRepo extends Disposable`; binding docs "Declare the handle with
    // `using`"), and a disposed stub fails with "RPC stub used after being
    // disposed" (Workers RPC lifecycle docs and compatibility-flag notes).
    const remote = (await (await repo()).info()).remote;
    const before = { ...fx.artifacts.handles };
    const read = await withNativeRepo(fx.artifacts.binding, remote, logger, async (handle) =>
      hashes(await handle.log({ ref: "main", limit: 1 })),
    );
    expect(read).toEqual({ success: true, data: [fx.main[0]] });
    expect(fx.artifacts.handles.opened - before.opened).toBe(1);
    expect(fx.artifacts.handles.disposed - before.disposed).toBe(1);

    const handle = await repo();
    const dispose = (Symbol as unknown as { dispose: symbol }).dispose;
    const release = (handle as unknown as Record<symbol, unknown>)[dispose];
    expect(typeof release).toBe("function");
    (release as () => void).call(handle);
    await expect(handle.log({ ref: "main" })).rejects.toThrow(/RPC stub used after being disposed/);
  });

  describe("14. tokens", () => {
    const TOKEN_FORMAT = /^art_v2_x_[0-9a-f]{40}\?expires=\d+$/;
    const infoRefs = (name: string, service: string) =>
      new URL(
        `https://acct.artifacts.cloudflare.net/git/stratum/${name}.git/info/refs?service=${service}`,
      );
    const basic = (token: string) => ({
      headers: { Authorization: `Basic ${btoa(`x:${token.split("?")[0]}`)}` },
    });
    const status = async (url: URL, init: RequestInit) =>
      (await (fx.artifacts.serve(url, init) as Promise<Response>)).status;

    it("are minted in production's format and shape, with its TTL limits", async () => {
      // Simulator: the same format and shape. Production: tokens are
      // `art_v2_<route>_<40 hex>?expires=<unix seconds>`, `x` for an
      // unrestricted namespace (git protocol docs); `createToken` answers `id`,
      // `plaintext`, `scope` and an ISO `expiresAt`, takes a TTL of 60 to
      // 31,536,000 seconds (default 86,400), and throws INVALID_TTL outside it
      // (workers-types). `src/types.ts` declares `expiresAt` a number; nothing
      // reads it. Before SI-418 the fake minted `art_v1_<32 hex>` tokens for an
      // hour whatever was asked, and ignored the scope.
      const handle = await repo();
      const before = Date.now();
      const token = (await handle.createToken("read", 600)) as unknown as FakeTokenResult;
      expect(token.plaintext).toMatch(TOKEN_FORMAT);
      expect(token.id).toMatch(/^[0-9a-z]{16}$/);
      expect(token.scope).toBe("read");
      const expires = Date.parse(token.expiresAt);
      expect(expires).toBeGreaterThanOrEqual(before + 600_000);
      expect(expires).toBeLessThanOrEqual(Date.now() + 600_000);
      expect(Number(token.plaintext.split("?expires=")[1])).toBe(Math.floor(expires / 1000));
      const fallback = (await handle.createToken()) as unknown as FakeTokenResult;
      expect(fallback.scope).toBe("write");
      expect(Date.parse(fallback.expiresAt) - Date.now()).toBeGreaterThan(86_000_000);
      await expect(handle.createToken("read", 59)).rejects.toMatchObject({ code: "INVALID_TTL" });
      await expect(handle.createToken("read", 31_536_001)).rejects.toMatchObject({
        code: "INVALID_TTL",
      });
      expect((await fx.artifacts.binding.create("token-format")).token).toMatch(TOKEN_FORMAT);
    });

    it("are checked on every git request: repository, scope, Basic or Bearer", async () => {
      // Simulator: the same (a token opens its own repo only; a read token
      // cannot push, 403). Production: tokens are repo-scoped; `read` allows
      // clone, fetch and pull, `write` also push (authentication docs); git
      // takes HTTP Basic with the secret before `?expires=` as the password, or
      // Bearer with the whole token (git protocol docs).
      const handle = await repo();
      const read = (await handle.createToken("read", 600)).plaintext;
      const write = (await handle.createToken("write", 600)).plaintext;
      const other = (await fx.artifacts.binding.create("token-other")).token;
      expect(await status(infoRefs(REPO, "git-upload-pack"), basic(read))).toBe(200);
      expect(await status(infoRefs(REPO, "git-receive-pack"), basic(read))).toBe(403);
      expect(await status(infoRefs(REPO, "git-receive-pack"), basic(write))).toBe(200);
      expect(await status(infoRefs(REPO, "git-upload-pack"), basic(other))).toBe(401);
      expect(await status(infoRefs(REPO, "git-upload-pack"), {})).toBe(401);
      expect(
        await status(infoRefs(REPO, "git-upload-pack"), {
          headers: { Authorization: `Bearer ${read}` },
        }),
      ).toBe(200);
    });

    it("can be revoked by plaintext or id, and a revoked or expired token is refused", async () => {
      // Simulator: `revokeToken` and `listTokens` exist and a revoked token is
      // refused (see the simulator suite's token cases). Production:
      // `revokeToken(tokenOrId)` answers true if revoked, false if not found,
      // and throws INVALID_INPUT for an empty argument; `listTokens` gives each
      // token's state (workers-types, binding docs); tokens "remain valid until
      // they expire or are revoked" (git protocol docs). `src/types.ts` does
      // not declare either method; our code does not call them. Before SI-418
      // the fake had neither, and never let a token expire.
      const handle = await repo();
      const byText = (await handle.createToken("read", 600)) as unknown as FakeTokenResult;
      const byId = (await handle.createToken("read", 600)) as unknown as FakeTokenResult;
      expect(await status(infoRefs(REPO, "git-upload-pack"), basic(byText.plaintext))).toBe(200);

      expect(await handle.revokeToken(byText.plaintext)).toBe(true);
      expect(await status(infoRefs(REPO, "git-upload-pack"), basic(byText.plaintext))).toBe(401);
      expect(await handle.revokeToken(byText.plaintext)).toBe(false);
      expect(await handle.revokeToken(byId.id)).toBe(true);
      expect(await status(infoRefs(REPO, "git-upload-pack"), basic(byId.plaintext))).toBe(401);
      expect(await handle.revokeToken("0123456789abcdef")).toBe(false);
      await expect(handle.revokeToken("")).rejects.toMatchObject({ code: "INVALID_INPUT" });
      // Another repository's handle cannot revoke this one's token.
      const live = (await handle.createToken("read", 600)).plaintext;
      const other = (await fx.artifacts.binding.get("token-other")) as FakeArtifactsRepo;
      expect(await other.revokeToken(live)).toBe(false);

      const states = (await handle.listTokens()).tokens;
      expect(states.find((token) => token.id === byText.id)?.state).toBe("revoked");
      expect(states.find((token) => token.id === byId.id)?.state).toBe("revoked");

      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 601_000;
        expect(await status(infoRefs(REPO, "git-upload-pack"), basic(live))).toBe(401);
      } finally {
        Date.now = realNow;
      }
      expect(await status(infoRefs(REPO, "git-upload-pack"), basic(live))).toBe(200);
    });
  });

  it("15. missing objects answer null, and a missing repository throws NOT_FOUND", async () => {
    // Simulator: the same (null; `get` throws "Repository not found").
    // Production: `readCommit`, `readTree` and `readBlob` answer null for a
    // missing object (`src/types.ts`, binding docs); `get` throws NOT_FOUND for
    // a repository that does not exist (workers-types). Production's message
    // wording is not established.
    const handle = await repo();
    const missing = "0".repeat(40);
    expect(await handle.readCommit(missing)).toBeNull();
    expect(await handle.readTree(missing)).toBeNull();
    expect(await handle.readBlob(missing)).toBeNull();
    await expect(fx.artifacts.binding.get("no-such-repo")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("listRefs orders names by their UTF-8 bytes, as production documents (SI-426)", () => {
  it("puts a name with a character outside the Basic Multilingual Plane after U+FF21, and pages in that order", async () => {
    const artifacts = makeFakeArtifacts(() => undefined);
    await artifacts.binding.create("utf8-order");
    const remote = artifacts.repos.get("utf8-order") as FakeGitRemote;
    const { fs, dir } = remote.repo;
    const tip = await commitFiles(remote, { "README.md": "x\n" }, "c1", 1_700_000_001);
    // U+FF21 is EF BC A1 in UTF-8 and U+1F600 is F0 9F 98 80, so UTF-8 puts
    // the fullwidth A first; JavaScript's `<` (UTF-16: FF21 against D83D)
    // would put the emoji first.
    const fullwidth = "refs/heads/\uFF21";
    const emoji = "refs/heads/\u{1F600}";
    await git.writeRef({ fs, dir, ref: fullwidth, value: tip });
    await git.writeRef({ fs, dir, ref: emoji, value: tip });
    expect(emoji < fullwidth).toBe(true);

    const handle = (await artifacts.binding.get("utf8-order")) as FakeArtifactsRepo;
    const all = await handle.listRefs?.({ prefix: "refs/heads/" });
    expect(all?.refs.map((ref) => ref.name)).toEqual(["refs/heads/main", fullwidth, emoji]);

    // The cursor compares the same way: the page after the fullwidth A holds
    // the emoji, not nothing.
    const first = await handle.listRefs?.({ prefix: "refs/heads/", limit: 2 });
    expect(first?.refs.map((ref) => ref.name)).toEqual(["refs/heads/main", fullwidth]);
    const second = await handle.listRefs?.({
      prefix: "refs/heads/",
      limit: 2,
      cursor: first?.cursor ?? undefined,
    });
    expect(second?.refs.map((ref) => ref.name)).toEqual([emoji]);
    expect(second?.cursor).toBeUndefined();
  });
});
