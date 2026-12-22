/**
 * A small network of in-memory git repositories behind a stubbed `fetch`, for
 * tests that drive the git operations module against real git (SI-368).
 *
 * Each repository is a {@link FakeGitRemote} served at `https://git.test/<name>.git`.
 * One credential opens every repository; anything else gets a 401, an unknown
 * name gets a 404, and `networkDown` makes every request fail as a dropped
 * connection does. `beforeRequest` runs before a request reaches its
 * repository, so a test can stage a race (move a branch between the clone and
 * the push) or hold a request open to exercise a timeout.
 */
import { cloneRepo, type NodeFS } from "../../src/storage/git-ops";
import type { Logger } from "../../src/utils/logger";
import { copyRepository } from "./fake-artifacts-namespace";
import { fakeCredential } from "./fake-credential";
import { FakeGitRemote } from "./fake-git-server";

/** The password every repository accepts (a placeholder built at runtime, not a real credential). */
export const GOOD_PASSWORD = fakeCredential("good-", "placeholder");
/** The credential every repository accepts; the `?expires=` suffix is stripped before use. */
export const TOKEN = `${GOOD_PASSWORD}?expires=4102444800`;
/** A credential no repository accepts. */
export const BAD_TOKEN = `${fakeCredential("stale-", "placeholder")}?expires=1`;

export const quietLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => quietLogger,
} as unknown as Logger;

export class FakeGitNetwork {
  readonly remotes = new Map<string, FakeGitRemote>();
  /** When set, every request fails as a dropped connection would. */
  networkDown = false;
  /** Runs before each authorized request reaches its repository. */
  beforeRequest: ((url: URL, init?: RequestInit) => Promise<void>) | null = null;

  /** The remote URL of a repository on this network. */
  urlOf(name: string): string {
    return `https://git.test/${name}.git`;
  }

  /** The `fetch` to stub in. */
  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (this.networkDown) throw new TypeError("fetch failed: connection reset");
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const match = url.pathname.match(/^\/([^/]+)\.git\//);
    const remote = match ? this.remotes.get(match[1] as string) : undefined;
    if (!remote) return new Response("repository not found", { status: 404 });
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    if (auth !== `Basic ${btoa(`x:${GOOD_PASSWORD}`)}`) {
      return new Response("auth required", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="git"' },
      });
    }
    if (this.beforeRequest) await this.beforeRequest(url, init);
    return remote.serve(url, init);
  };

  /** A new empty repository. */
  async repo(name: string): Promise<FakeGitRemote> {
    const remote = new FakeGitRemote();
    await remote.init();
    this.remotes.set(name, remote);
    return remote;
  }

  /** A new repository holding a copy of `from`'s history, as an Artifacts fork does. */
  async forkOf(from: FakeGitRemote, name: string): Promise<FakeGitRemote> {
    const remote = await this.repo(name);
    await copyRepository(from, remote);
    return remote;
  }

  /** A local clone of a repository, for the functions that take an fs. */
  async clone(name: string, opts: { ref?: string } = {}): Promise<{ fs: NodeFS; dir: string }> {
    const cloned = await cloneRepo(this.urlOf(name), TOKEN, quietLogger, opts);
    if (!cloned.success) throw cloned.error;
    return cloned.data;
  }
}

/** True for the advertisement a push asks for before it sends anything. */
export function isPushAdvertisement(url: URL): boolean {
  return (
    url.pathname.endsWith("/info/refs") && url.searchParams.get("service") === "git-receive-pack"
  );
}
