/**
 * `freshRepoToken` releases the Artifacts RPC objects it touches: the repo
 * handle from `ARTIFACTS.get` and the `createToken` result. Left undisposed,
 * the runtime logs "RPC result/stub was not disposed" on every evaluation.
 */
import { describe, expect, it, vi } from "vitest";
import { freshRepoToken } from "../src/storage/git-ops";
import type { ArtifactsNamespace } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
} as unknown as Logger;

/** Untyped because this repo's `lib` is ES2022. */
const DISPOSE = (Symbol as unknown as { dispose: symbol }).dispose;
const remote = "https://acct.artifacts.cloudflare.net/git/stratum-prod/owner__repo.git";

function stubs(createToken: () => Promise<unknown>) {
  const repoDisposed = vi.fn();
  const repo = { createToken, [DISPOSE]: repoDisposed };
  const artifacts = { get: vi.fn().mockResolvedValue(repo) } as unknown as ArtifactsNamespace;
  return { artifacts, repoDisposed };
}

describe("freshRepoToken releases its RPC objects", () => {
  it("disposes the repo handle and the token result, and still answers the token", async () => {
    const tokenDisposed = vi.fn();
    const { artifacts, repoDisposed } = stubs(async () => ({
      plaintext: "fresh_token",
      expiresAt: 1,
      [DISPOSE]: tokenDisposed,
    }));

    const result = await freshRepoToken(artifacts, remote, "read", logger);

    expect(result.success && result.data).toBe("fresh_token");
    expect(repoDisposed).toHaveBeenCalledTimes(1);
    expect(tokenDisposed).toHaveBeenCalledTimes(1);
  });

  it("disposes the repo handle when minting fails", async () => {
    const { artifacts, repoDisposed } = stubs(async () => {
      throw new Error("boom");
    });

    const result = await freshRepoToken(artifacts, remote, "read", logger);

    expect(result.success).toBe(false);
    expect(repoDisposed).toHaveBeenCalledTimes(1);
  });

  it("does not fail when disposing throws or there is nothing to dispose", async () => {
    const artifacts = {
      get: vi.fn().mockResolvedValue({
        createToken: async () => ({ plaintext: "t", expiresAt: 1 }),
        [DISPOSE]: () => {
          throw new Error("already released");
        },
      }),
    } as unknown as ArtifactsNamespace;

    const result = await freshRepoToken(artifacts, remote, "read", logger);

    expect(result.success && result.data).toBe("t");
  });
});
