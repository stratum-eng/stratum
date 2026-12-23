/**
 * A fake Cloudflare Artifacts binding whose repositories are real git
 * repositories in memory, served over git smart HTTP.
 *
 * The Artifacts binding only exists inside workerd, so tests that drive the
 * whole Worker need a stand-in. This one keeps each repository as a
 * {@link FakeGitRemote} (real isomorphic-git objects), answers the native read
 * API (`log`, `readCommit`, `readTree`, `readBlob`, `readFile`, `listRefs`)
 * from it, and serves clones and pushes at the repository's remote URL, so
 * every git operation the Worker makes against Artifacts runs for real.
 * `import` clones the source repository the test names, as Artifacts clones a
 * public GitHub repository on its own side.
 *
 * Where Cloudflare's local simulator and production answer the same call
 * differently, this fake answers as production does (SI-418). Each such
 * behaviour has a test in `tests/artifacts-fake-production-behaviour.test.ts`
 * naming where production's behaviour comes from, and the simulator suite's
 * README (`tests/integration/artifacts-sim/README.md`) lists the same items.
 * In short:
 *
 * - refs: a short branch or tag name or a full commit hash; `HEAD` and any
 *   `refs/...` name read as not found (SI-356);
 * - `listRefs` and the path-and-ref tree listing (`readTree(opts)`) exist;
 * - `readTree(hash)` takes a commit hash (its root tree) and throws
 *   `INVALID_INPUT` for a blob or tag; `readCommit` answers null for anything
 *   that is not a commit;
 * - `log` takes `limit: 0`, honours `offset`, and caps `limit` at 1,000;
 * - remotes are `https://<account>.artifacts.cloudflare.net/git/<ns>/<repo>.git`;
 * - handles are disposable, and a disposed handle refuses further calls;
 * - tokens: `art_v2_x_<40 hex>?expires=<unix seconds>`, scoped `read` or
 *   `write`, revocable, and checked (repository, scope, expiry, revocation)
 *   on every git request.
 */
import git from "isomorphic-git";
import type {
  ArtifactsCommitMetadata,
  ArtifactsCreateResult,
  ArtifactsListRefsResult,
  ArtifactsNamespace,
  ArtifactsRef,
  ArtifactsRepo,
  ArtifactsTreeEntry,
  ArtifactsTreeListing,
  ArtifactsTreeListingOptions,
  ArtifactsTreePathEntry,
} from "../../src/types";
import { FakeGitRemote } from "./fake-git-server";

interface FsPromises {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
  readFile(path: string): Promise<string | Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
}

type GitFs = Parameters<typeof git.init>[0]["fs"];

function promisesOf(fs: unknown): FsPromises {
  return (fs as { promises: FsPromises }).promises;
}

/** Copies a directory tree from one in-memory filesystem to another. */
async function copyTree(from: FsPromises, to: FsPromises, dir: string): Promise<void> {
  await to.mkdir(dir, { recursive: true }).catch(() => {});
  for (const name of await from.readdir(dir)) {
    const path = `${dir}/${name}`;
    if ((await from.stat(path)).isDirectory()) await copyTree(from, to, path);
    else await to.writeFile(path, await from.readFile(path));
  }
}

/** Copies a repository's whole object store and refs into an empty remote. */
export async function copyRepository(from: FakeGitRemote, to: FakeGitRemote): Promise<void> {
  await copyTree(promisesOf(from.repo.fs), promisesOf(to.repo.fs), "/.git");
}

/**
 * Commits files to a repository's `main` branch, as a person pushing to it.
 *
 * @param files - Path to content; directories are created as needed
 * @returns The new commit's sha
 */
export async function commitFiles(
  remote: FakeGitRemote,
  files: Record<string, string>,
  message: string,
  timestamp = 1_700_000_000,
): Promise<string> {
  const { fs, dir } = remote.repo;
  const promises = promisesOf(fs);
  for (const [path, content] of Object.entries(files)) {
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent) await promises.mkdir(`/${parent}`, { recursive: true }).catch(() => {});
    await promises.writeFile(`/${path}`, content);
    await git.add({ fs, dir, filepath: path });
  }
  const who = { name: "Repo Owner", email: "owner@example.com", timestamp, timezoneOffset: 0 };
  return git.commit({ fs, dir, message, author: who, committer: who });
}

const NUMERIC_CODES = {
  INVALID_INPUT: 10100,
  INVALID_TTL: 10103,
  NOT_FOUND: 10200,
  ALREADY_EXISTS: 10201,
} as const;

/**
 * The error the binding throws: a string `code` and the REST API's numeric
 * code, as `ArtifactsError` in `@cloudflare/workers-types` declares it.
 */
export class FakeArtifactsError extends Error {
  readonly numericCode: number;
  constructor(
    readonly code: keyof typeof NUMERIC_CODES,
    message: string,
  ) {
    super(message);
    this.name = "ArtifactsError";
    this.numericCode = NUMERIC_CODES[code];
  }
}

/** A token as `createToken` answers it (`ArtifactsCreateTokenResult` in workers-types). */
export interface FakeTokenResult {
  id: string;
  plaintext: string;
  scope: "read" | "write";
  /** ISO 8601. */
  expiresAt: string;
}

/** A token's metadata, as `listTokens` answers it. */
export interface FakeTokenInfo {
  id: string;
  scope: "read" | "write";
  state: "active" | "expired" | "revoked";
  createdAt: string;
  expiresAt: string;
}

/**
 * A repo handle as production gives it: the methods `src/types.ts` declares,
 * and the token methods it does not (yet) declare. It also has `Symbol.dispose`.
 */
export type FakeArtifactsRepo = ArtifactsRepo & {
  listTokens(): Promise<{ total: number; tokens: FakeTokenInfo[] }>;
  revokeToken(tokenOrId: string): Promise<boolean>;
};

export interface FakeArtifacts {
  /** The binding, typed as `Env` declares it. */
  binding: ArtifactsNamespace;
  /** Repositories by Artifacts name. */
  repos: Map<string, FakeGitRemote>;
  /** Repo handles `get` gave out, and how many of them were disposed. */
  handles: { opened: number; disposed: number };
  /** The repository behind a remote URL, if it is one of these. */
  repoAt(remote: string): FakeGitRemote | undefined;
  /** Answers a git request to one of these repositories, or null if `url` is not one. */
  serve(url: URL, init?: RequestInit): Promise<Response> | null;
}

/** The fake's account host: production's form, `<account>.artifacts.cloudflare.net`. */
export const FAKE_ARTIFACTS_HOST = "acct.artifacts.cloudflare.net";
const HOST = FAKE_ARTIFACTS_HOST;
const NAMESPACE = "stratum";

const FULL_HASH = /^[0-9a-f]{40}$/;
/** `log`'s documented cap. */
const MAX_LOG_LIMIT = 1_000;
const DEFAULT_LOG_LIMIT = 50;
const MAX_LIST_REFS_LIMIT = 100;
const MAX_TREE_LIMIT = 1_000;
const MAX_TREE_DEPTH = 64;
const DEFAULT_TOKEN_TTL = 86_400;
const MIN_TOKEN_TTL = 60;
const MAX_TOKEN_TTL = 31_536_000;

type ObjectType = "commit" | "tree" | "blob" | "tag";

const typeOf = (mode: string): ArtifactsTreeEntry["type"] => {
  if (mode === "040000" || mode === "40000") return "tree";
  if (mode === "160000") return "gitlink";
  if (mode === "120000") return "symlink";
  if (mode === "100755") return "exec";
  return "blob";
};

const canonicalMode = (mode: string) => (mode === "040000" ? "40000" : mode);

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomId(): string {
  // 32 symbols, picked with the low 5 bits of each byte, so every symbol is
  // equally likely.
  const alphabet = "0123456789abcdefghijklmnopqrstuv";
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => alphabet[byte & 31])
    .join("");
}

/** The part of a token before `?expires=`: what HTTP Basic auth carries. */
function secretOf(token: string): string {
  return token.split("?", 1)[0] ?? "";
}

/** Git object reads for one repository, answering as the binding does. */
class Objects {
  constructor(private readonly fs: GitFs) {}

  /** The object's type, or null if the store lacks it. */
  async type(oid: string): Promise<ObjectType | null> {
    try {
      const { type } = await git.readObject({ fs: this.fs, dir: "/", oid, format: "content" });
      return type as ObjectType;
    } catch {
      return null;
    }
  }

  /** Follows annotated tags to the object they name. */
  async peel(oid: string): Promise<{ oid: string; type: ObjectType } | null> {
    let current = oid;
    for (let depth = 0; depth < 16; depth++) {
      const type = await this.type(current);
      if (type !== "tag") return type === null ? null : { oid: current, type };
      const { tag } = await git.readTag({ fs: this.fs, dir: "/", oid: current });
      current = tag.object;
    }
    return null;
  }

  async commit(oid: string): Promise<ArtifactsCommitMetadata | null> {
    if ((await this.type(oid)) !== "commit") return null;
    const { commit } = await git.readCommit({ fs: this.fs, dir: "/", oid });
    return {
      hash: oid,
      treeHash: commit.tree,
      message: commit.message.replace(/\n$/, ""),
      author: { name: commit.author.name, email: commit.author.email },
      committer: { name: commit.committer.name, email: commit.committer.email },
      parents: commit.parent,
      authoredAt: commit.author.timestamp,
      committedAt: commit.committer.timestamp,
    };
  }

  /** A tree's entries, read without peeling: the caller has checked the type. */
  async tree(oid: string): Promise<ArtifactsTreeEntry[]> {
    const { tree } = await git.readTree({ fs: this.fs, dir: "/", oid });
    return tree.map((entry) => ({
      name: entry.path,
      mode: canonicalMode(entry.mode),
      hash: entry.oid,
      type: typeOf(entry.mode),
    }));
  }

  async blob(oid: string): Promise<Uint8Array> {
    const { blob } = await git.readBlob({ fs: this.fs, dir: "/", oid });
    return blob;
  }

  /** The repository's current branch: where `HEAD` points. */
  async defaultBranch(): Promise<string> {
    return (await git.currentBranch({ fs: this.fs, dir: "/" }).catch(() => undefined)) ?? "main";
  }

  /**
   * The commit a ref names, as production resolves it: a short branch or tag
   * name, or a full commit hash. `HEAD` and every `refs/...` name read as not
   * found (SI-356). An omitted ref is the default branch. Short hashes do not
   * resolve (production's answer is not established; the simulator's is "not
   * found").
   */
  async resolve(ref: string | undefined): Promise<string | null> {
    const given = ref ?? (await this.defaultBranch());
    if (given === "HEAD" || given.startsWith("refs/") || given === "") return null;
    let oid: string | undefined;
    if (FULL_HASH.test(given)) {
      oid = given;
    } else {
      // A branch is looked up before a tag of the same name; production's
      // order for that clash is not established.
      for (const full of [`refs/heads/${given}`, `refs/tags/${given}`]) {
        try {
          oid = await git.resolveRef({ fs: this.fs, dir: "/", ref: full });
          break;
        } catch {
          // Try the next namespace.
        }
      }
    }
    if (oid === undefined) return null;
    const peeled = await this.peel(oid);
    return peeled?.type === "commit" ? peeled.oid : null;
  }

  /** Every ref under `refs/`, by full name, with the oid it holds. */
  async refs(): Promise<{ name: string; hash: string }[]> {
    const names = await git.listRefs({ fs: this.fs, dir: "/", filepath: "refs" }).catch(() => []);
    const out: { name: string; hash: string }[] = [];
    for (const name of names) {
      const full = `refs/${name}`;
      try {
        out.push({ name: full, hash: await git.resolveRef({ fs: this.fs, dir: "/", ref: full }) });
      } catch {
        // A ref that does not resolve is not listed.
      }
    }
    return out;
  }
}

function assertHash(hash: unknown): asserts hash is string {
  if (typeof hash !== "string" || !FULL_HASH.test(hash)) {
    throw new FakeArtifactsError(
      "INVALID_INPUT",
      "Invalid hash: expected a 40-character SHA-1 hex hash.",
    );
  }
}

/**
 * A cursor is base64 of the JSON's UTF-8 bytes: `btoa` alone takes only
 * Latin-1, and a ref name (which a `listRefs` cursor holds) may be any text.
 */
function encodeCursor(value: unknown): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(value))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeCursor<T>(cursor: string): T {
  try {
    const bytes = Uint8Array.from(atob(cursor), (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new FakeArtifactsError("INVALID_INPUT", "Invalid cursor.");
  }
}

const utf8 = new TextEncoder();

/**
 * Orders two names by their UTF-8 bytes, as production's `listRefs` does
 * ("refs in ascending UTF-8 order"). JavaScript's own `<` compares UTF-16 code
 * units, which puts a character outside the Basic Multilingual Plane (a
 * surrogate pair, 0xD800 up) before U+E000 to U+FFFF; in UTF-8 it comes after.
 */
function compareUtf8(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const length = Math.min(x.length, y.length);
  for (let i = 0; i < length; i++) {
    const diff = (x[i] as number) - (y[i] as number);
    if (diff !== 0) return diff;
  }
  return x.length - y.length;
}

const byName = (a: { name: string }, b: { name: string }) => compareUtf8(a.name, b.name);

/** One page of `listRefs`, as the binding documents it. */
async function listRefsPage(
  objects: Objects,
  opts: { prefix?: string; limit?: number; cursor?: string } = {},
): Promise<ArtifactsListRefsResult> {
  const prefix = opts.prefix ?? "refs/";
  const limit = opts.limit ?? MAX_LIST_REFS_LIMIT;
  if (!prefix.startsWith("refs/")) {
    throw new FakeArtifactsError("INVALID_INPUT", "Invalid prefix: must start with refs/.");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_REFS_LIMIT) {
    throw new FakeArtifactsError("INVALID_INPUT", "Invalid limit: must be 1 to 100.");
  }
  let after: string | undefined;
  if (opts.cursor !== undefined) {
    const cursor = decodeCursor<{ prefix: string; after: string }>(opts.cursor);
    if (cursor.prefix !== prefix) {
      throw new FakeArtifactsError("INVALID_INPUT", "Invalid cursor: prefix does not match.");
    }
    after = cursor.after;
  }
  const matching = (await objects.refs())
    .filter(
      (ref) =>
        ref.name.startsWith(prefix) && (after === undefined || compareUtf8(ref.name, after) > 0),
    )
    .sort(byName);
  const page = matching.slice(0, limit);
  const refs: ArtifactsRef[] = [];
  for (const ref of page) {
    const kind = ref.name.startsWith("refs/heads/")
      ? "branch"
      : ref.name.startsWith("refs/tags/")
        ? "tag"
        : "other";
    const entry: ArtifactsRef = {
      name: ref.name,
      shortName: ref.name.replace(/^refs\/(heads|tags)\//, ""),
      kind,
      hash: ref.hash,
    };
    if ((await objects.type(ref.hash)) === "tag") {
      const peeled = await objects.peel(ref.hash);
      if (peeled?.type === "commit") entry.peeledHash = peeled.oid;
    }
    refs.push(entry);
  }
  const branch = await objects.defaultBranch();
  const headHash = await objects.resolve(branch);
  const last = page[page.length - 1];
  return {
    head: headHash === null ? null : { target: `refs/heads/${branch}`, hash: headHash },
    refs,
    ...(matching.length > limit && last
      ? { cursor: encodeCursor({ prefix, after: last.name }) }
      : {}),
  };
}

interface TreeCursor {
  treeHash: string;
  path: string;
  recursive: boolean;
  maxDepth: number;
  offset: number;
}

/** The path-and-ref tree listing (`readTree(opts)`), as the binding documents it. */
async function listTree(
  objects: Objects,
  opts: ArtifactsTreeListingOptions = {},
): Promise<ArtifactsTreeListing | null> {
  const limit = opts.limit ?? MAX_TREE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TREE_LIMIT) {
    throw new FakeArtifactsError("INVALID_INPUT", "Invalid limit: must be 1 to 1000.");
  }
  let pinned: TreeCursor;
  if (opts.cursor !== undefined) {
    pinned = decodeCursor<TreeCursor>(opts.cursor);
  } else {
    const maxDepth = opts.maxDepth ?? MAX_TREE_DEPTH;
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TREE_DEPTH) {
      throw new FakeArtifactsError("INVALID_INPUT", "Invalid maxDepth: must be 1 to 64.");
    }
    const commit = await objects.resolve(opts.ref);
    if (commit === null) return null;
    const head = await objects.commit(commit);
    if (head === null) return null;
    const path = (opts.path ?? "").replace(/^\/+|\/+$/g, "");
    let tree = head.treeHash;
    for (const segment of path === "" ? [] : path.split("/")) {
      const next = (await objects.tree(tree)).find(
        (entry) => entry.name === segment && entry.type === "tree",
      );
      if (!next) return null;
      tree = next.hash;
    }
    pinned = { treeHash: tree, path, recursive: opts.recursive === true, maxDepth, offset: 0 };
  }

  const entries: ArtifactsTreePathEntry[] = [];
  let deeper = false;
  const walk = async (tree: string, prefix: string, depth: number): Promise<void> => {
    for (const entry of await objects.tree(tree)) {
      const path = `${prefix}${entry.name}`;
      const listed: ArtifactsTreePathEntry = { ...entry, path };
      if (entry.type === "blob" || entry.type === "exec" || entry.type === "symlink") {
        listed.size = (await objects.blob(entry.hash)).byteLength;
      }
      entries.push(listed);
      if (entry.type === "tree" && pinned.recursive) {
        if (depth < pinned.maxDepth) await walk(entry.hash, `${path}/`, depth + 1);
        else if ((await objects.tree(entry.hash)).length > 0) deeper = true;
      }
    }
  };
  await walk(pinned.treeHash, "", 1);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const page = entries.slice(pinned.offset, pinned.offset + limit);
  const more = pinned.offset + limit < entries.length;
  return {
    treeHash: pinned.treeHash,
    path: pinned.path,
    truncated: more || deeper,
    entries: page,
    ...(more ? { cursor: encodeCursor({ ...pinned, offset: pinned.offset + limit }) } : {}),
  };
}

interface TokenRecord {
  id: string;
  repo: string;
  scope: "read" | "write";
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
}

const tokenState = (token: TokenRecord): FakeTokenInfo["state"] =>
  token.revokedAt !== undefined ? "revoked" : token.expiresAt > Date.now() ? "active" : "expired";

/**
 * Makes the fake binding.
 *
 * @param sourceFor - The repository a clone URL names, for `import`; undefined
 *   when no such repository exists
 */
export function makeFakeArtifacts(
  sourceFor: (url: string) => FakeGitRemote | undefined,
): FakeArtifacts {
  const repos = new Map<string, FakeGitRemote>();
  /** Token secret (the part before `?expires=`), mapped to its record. */
  const tokens = new Map<string, TokenRecord>();
  const handles = { opened: 0, disposed: 0 };

  const remoteOf = (name: string) => `https://${HOST}/git/${NAMESPACE}/${name}.git`;
  const mint = (name: string, scope: "read" | "write", ttl: number) => {
    const secret = `art_v2_x_${randomHex(20)}`;
    const createdAt = Date.now();
    const record: TokenRecord = {
      id: randomId(),
      repo: name,
      scope,
      createdAt,
      expiresAt: createdAt + ttl * 1000,
    };
    tokens.set(secret, record);
    return { record, plaintext: `${secret}?expires=${Math.floor(record.expiresAt / 1000)}` };
  };
  const created = (name: string): ArtifactsCreateResult => ({
    name,
    remote: remoteOf(name),
    token: mint(name, "write", DEFAULT_TOKEN_TTL).plaintext,
  });

  async function make(name: string, from?: FakeGitRemote): Promise<ArtifactsCreateResult> {
    if (repos.has(name)) {
      throw new FakeArtifactsError("ALREADY_EXISTS", `Repository '${name}' already exists`);
    }
    const remote = new FakeGitRemote();
    await remote.init();
    if (from) await copyRepository(from, remote);
    repos.set(name, remote);
    return created(name);
  }

  function handle(name: string): FakeArtifactsRepo {
    const remote = repos.get(name);
    if (!remote) throw new FakeArtifactsError("NOT_FOUND", `Repository '${name}' not found`);
    const fs = remote.repo.fs as unknown as GitFs;
    const objects = new Objects(fs);
    let disposed = false;
    // Production's handle is an RPC stub: once disposed, a call on it fails
    // with the runtime's "RPC stub used after being disposed".
    const live =
      <A extends unknown[], R>(method: string, fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        if (disposed) throw new Error(`RPC stub used after being disposed (${method})`);
        return fn(...args);
      };

    const readTree = async (
      arg: string | ArtifactsTreeListingOptions,
    ): Promise<ArtifactsTreeEntry[] | ArtifactsTreeListing | null> => {
      if (typeof arg === "object" && arg !== null) return listTree(objects, arg);
      assertHash(arg);
      const type = await objects.type(arg);
      if (type === null) return null;
      if (type === "commit") {
        const commit = await objects.commit(arg);
        return commit === null ? null : objects.tree(commit.treeHash);
      }
      if (type === "tree") return objects.tree(arg);
      throw new FakeArtifactsError("INVALID_INPUT", `Invalid hash: ${arg} is a ${type}.`);
    };

    const repo: FakeArtifactsRepo = {
      name,
      remote: remoteOf(name),
      info: live("info", async () => ({
        name,
        remote: remoteOf(name),
        defaultBranch: await objects.defaultBranch(),
      })),
      log: live("log", async (opts: { ref?: string; limit?: number; offset?: number } = {}) => {
        const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LOG_LIMIT, 0), MAX_LOG_LIMIT);
        let skip = Math.max(opts.offset ?? 0, 0);
        const start = await objects.resolve(opts.ref);
        const out: ArtifactsCommitMetadata[] = [];
        for (let next: string | undefined = start ?? undefined; next && out.length < limit; ) {
          const commit = await objects.commit(next);
          if (!commit) break;
          if (skip > 0) skip--;
          else out.push(commit);
          next = commit.parents[0];
        }
        return out;
      }),
      readCommit: live("readCommit", async (hash: string) => {
        assertHash(hash);
        return objects.commit(hash);
      }),
      readTree: live("readTree", readTree) as ArtifactsRepo["readTree"],
      readBlob: live("readBlob", async (hash: string) => {
        assertHash(hash);
        if ((await objects.type(hash)) !== "blob") return null;
        return new Blob([await objects.blob(hash)]);
      }),
      readFile: live("readFile", async ({ ref, path }: { ref: string; path: string }) => {
        if (!ref) throw new FakeArtifactsError("INVALID_INPUT", "Invalid ref: ref required.");
        if (!path) throw new FakeArtifactsError("INVALID_INPUT", "Invalid path: path required.");
        const commit = await objects.resolve(ref);
        if (commit === null) return null;
        try {
          const { blob } = await git.readBlob({ fs, dir: "/", oid: commit, filepath: path });
          return new Blob([blob]);
        } catch {
          return null;
        }
      }),
      listRefs: live("listRefs", (opts?: { prefix?: string; limit?: number; cursor?: string }) =>
        listRefsPage(objects, opts),
      ),
      createToken: live("createToken", async (scope: "read" | "write" = "write", ttl?: number) => {
        if (scope !== "read" && scope !== "write") {
          throw new FakeArtifactsError("INVALID_INPUT", "Token scope must be read or write.");
        }
        const seconds = ttl ?? DEFAULT_TOKEN_TTL;
        if (!Number.isInteger(seconds) || seconds < MIN_TOKEN_TTL || seconds > MAX_TOKEN_TTL) {
          throw new FakeArtifactsError(
            "INVALID_TTL",
            `Invalid TTL ${seconds}: must be between 60 and 31536000 seconds.`,
          );
        }
        const { record, plaintext } = mint(name, scope, seconds);
        const result: FakeTokenResult = {
          id: record.id,
          plaintext,
          scope,
          expiresAt: new Date(record.expiresAt).toISOString(),
        };
        // `src/types.ts` declares `expiresAt` as a number; the binding answers
        // an ISO string (workers-types, and the simulator). Nothing reads it.
        return result as unknown as { plaintext: string; expiresAt: number };
      }),
      listTokens: live("listTokens", async () => {
        const mine = [...tokens.values()].filter((token) => token.repo === name).reverse();
        const info = (token: TokenRecord): FakeTokenInfo => ({
          id: token.id,
          scope: token.scope,
          state: tokenState(token),
          createdAt: new Date(token.createdAt).toISOString(),
          expiresAt: new Date(token.expiresAt).toISOString(),
        });
        const ordered = [
          ...mine.filter((token) => tokenState(token) === "active"),
          ...mine.filter((token) => tokenState(token) !== "active"),
        ];
        return { total: mine.length, tokens: ordered.map(info) };
      }),
      revokeToken: live("revokeToken", async (tokenOrId: string) => {
        if (!tokenOrId) {
          throw new FakeArtifactsError("INVALID_INPUT", "Invalid tokenOrId: must not be empty.");
        }
        const record =
          tokens.get(secretOf(tokenOrId)) ??
          [...tokens.values()].find((token) => token.id === tokenOrId);
        if (!record || record.repo !== name || tokenState(record) !== "active") return false;
        record.revokedAt = Date.now();
        return true;
      }),
      fork: live("fork", (forkName: string) => make(forkName, remote)),
    };
    const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
    if (dispose !== undefined) {
      Object.defineProperty(repo, dispose, {
        value: () => {
          if (disposed) return;
          disposed = true;
          handles.disposed++;
        },
      });
    }
    handles.opened++;
    return repo;
  }

  const binding: ArtifactsNamespace = {
    create: async (name) => make(name),
    get: async (name) => handle(name),
    list: async () => ({ repos: [...repos.keys()].map((name) => ({ name })) }),
    delete: async (name) => {
      for (const [secret, token] of tokens) if (token.repo === name) tokens.delete(secret);
      return repos.delete(name);
    },
    // Artifacts clones the source itself; a public source needs no credential.
    import: async ({ source, target }) => {
      const from = sourceFor(source.url);
      if (!from) {
        throw new FakeArtifactsError(
          "NOT_FOUND",
          `Could not clone ${source.url}: repository not found`,
        );
      }
      return make(target.name, from);
    },
  };

  /** The token a git request carries: HTTP Basic (the secret) or Bearer (the whole token). */
  function presented(init?: RequestInit): string | undefined {
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    if (/^Bearer\s+/i.test(auth)) return secretOf(auth.replace(/^Bearer\s+/i, ""));
    if (!auth.startsWith("Basic ")) return undefined;
    try {
      return atob(auth.slice(6)).split(":").slice(1).join(":");
    } catch {
      return undefined;
    }
  }

  return {
    binding,
    repos,
    handles,
    repoAt(remote) {
      const match = new URL(remote).pathname.match(/^\/git\/[^/]+\/([^/]+?)\.git/);
      return match ? repos.get(match[1] as string) : undefined;
    },
    serve(url, init) {
      if (url.host !== HOST) return null;
      const match = url.pathname.match(/^\/git\/[^/]+\/([^/]+?)\.git\//);
      const name = match?.[1];
      const remote = name ? repos.get(name) : undefined;
      if (!name || !remote) return Promise.resolve(new Response("not found", { status: 404 }));
      const secret = presented(init);
      const token = secret === undefined ? undefined : tokens.get(secret);
      if (!token || token.repo !== name || tokenState(token) !== "active") {
        return Promise.resolve(
          new Response("auth required", {
            status: 401,
            headers: { "WWW-Authenticate": 'Basic realm="artifacts"' },
          }),
        );
      }
      const pushes =
        url.pathname.endsWith("/git-receive-pack") ||
        url.searchParams.get("service") === "git-receive-pack";
      if (pushes && token.scope !== "write") {
        return Promise.resolve(
          new Response("Artifacts token requires write scope", { status: 403 }),
        );
      }
      return remote.serve(url, init);
    },
  };
}
