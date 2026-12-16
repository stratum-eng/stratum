/**
 * A fake Cloudflare Artifacts binding whose repositories are real git
 * repositories in memory, served over git smart HTTP.
 *
 * The Artifacts binding only exists inside workerd, so tests that drive the
 * whole Worker need a stand-in. This one keeps each repository as a
 * {@link FakeGitRemote} (real isomorphic-git objects), answers the native read
 * API (`log`, `readCommit`, `readTree`, `readBlob`, `readFile`) from it, and
 * serves clones and pushes at the repository's remote URL, so every git
 * operation the Worker makes against Artifacts runs for real. `import` clones
 * the source repository the test names, as Artifacts clones a public GitHub
 * repository on its own side.
 *
 * Tokens are checked: a git request must carry a token minted for that
 * repository, as Artifacts requires.
 */
import git from "isomorphic-git";
import type { NodeFS } from "../../src/storage/git-ops";
import type { ArtifactsCreateResult, ArtifactsNamespace, ArtifactsRepo } from "../../src/types";
import { type Calls, fakeRepo } from "./fake-artifacts-repo";
import { FakeGitRemote } from "./fake-git-server";

interface FsPromises {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
  readFile(path: string): Promise<string | Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
}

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

export interface FakeArtifacts {
  /** The binding, typed as `Env` declares it. */
  binding: ArtifactsNamespace;
  /** Repositories by Artifacts name. */
  repos: Map<string, FakeGitRemote>;
  /** The repository behind a remote URL, if it is one of these. */
  repoAt(remote: string): FakeGitRemote | undefined;
  /** Answers a git request to one of these repositories, or null if `url` is not one. */
  serve(url: URL, init?: RequestInit): Promise<Response> | null;
}

const HOST = "acct.artifacts.cloudflare.net";
const NAMESPACE = "stratum";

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
  /** Token secret, mapped to the repository it opens. */
  const tokens = new Map<string, string>();
  const calls: Calls = { log: 0, readCommit: 0, readTree: 0, readBlob: 0 };

  const remoteOf = (name: string) => `https://${HOST}/git/${NAMESPACE}/${name}.git`;
  const mint = (name: string) => {
    const secret = `art_v1_${crypto.randomUUID().replace(/-/g, "")}`;
    tokens.set(secret, name);
    return secret;
  };
  const created = (name: string): ArtifactsCreateResult => ({
    name,
    remote: remoteOf(name),
    token: `${mint(name)}?expires=${Math.floor(Date.now() / 1000) + 3600}`,
  });

  async function make(name: string, from?: FakeGitRemote): Promise<ArtifactsCreateResult> {
    if (repos.has(name)) throw new Error(`Repository '${name}' already exists`);
    const remote = new FakeGitRemote();
    await remote.init();
    if (from) await copyRepository(from, remote);
    repos.set(name, remote);
    return created(name);
  }

  function handle(name: string): ArtifactsRepo {
    const remote = repos.get(name);
    if (!remote) throw new Error(`Repository '${name}' not found`);
    const fs = remote.repo.fs as unknown as NodeFS;
    const base = fakeRepo(fs, remoteOf(name), calls);
    return {
      ...base,
      name,
      info: async () => ({
        name,
        remote: remoteOf(name),
        defaultBranch: (await git.currentBranch({ fs, dir: "/" })) ?? "main",
      }),
      readFile: async ({ ref, path }) => {
        try {
          const oid = await git.resolveRef({ fs, dir: "/", ref }).catch(() => ref);
          const { blob } = await git.readBlob({ fs, dir: "/", oid, filepath: path });
          return new Blob([blob]);
        } catch {
          return null;
        }
      },
      createToken: async () => ({
        plaintext: `${mint(name)}?expires=${Math.floor(Date.now() / 1000) + 3600}`,
        expiresAt: Date.now() + 3_600_000,
      }),
      fork: async (forkName) => make(forkName, remote),
    };
  }

  const binding: ArtifactsNamespace = {
    create: async (name) => make(name),
    get: async (name) => handle(name),
    list: async () => ({ repos: [...repos.keys()].map((name) => ({ name })) }),
    delete: async (name) => repos.delete(name),
    // Artifacts clones the source itself; a public source needs no credential.
    import: async ({ source, target }) => {
      const from = sourceFor(source.url);
      if (!from) throw new Error(`Could not clone ${source.url}: repository not found`);
      return make(target.name, from);
    },
  };

  return {
    binding,
    repos,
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
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const secret = auth.startsWith("Basic ") ? atob(auth.slice(6)).split(":")[1] : undefined;
      if (secret === undefined || tokens.get(secret) !== name) {
        return Promise.resolve(
          new Response("auth required", {
            status: 401,
            headers: { "WWW-Authenticate": 'Basic realm="artifacts"' },
          }),
        );
      }
      return remote.serve(url, init);
    },
  };
}
