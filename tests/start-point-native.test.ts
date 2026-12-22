/**
 * `startPointOnBranchNative` (SI-211): whether a raw sha is on the default
 * branch's first-parent history, read through the Artifacts binding, so a
 * branch can be created there without a clone.
 */
import { describe, expect, it, vi } from "vitest";
import {
  MAX_START_POINT_COMMITS,
  START_POINT_LOG_PAGE,
  startPointOnBranchNative,
} from "../src/storage/native-repo-checks";
import type { ArtifactsNamespace } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/repo.git";
const sha = (n: number) => n.toString(16).padStart(40, "0");

/** A repository whose main has `length` first-parent commits, newest first, and also holds `extra`. */
function binding(length: number, extra: string[] = []) {
  const history = Array.from({ length }, (_, i) => sha(i + 1));
  const held = new Set([...history, ...extra]);
  const log = vi.fn(
    async ({ ref, limit = 30, offset = 0 }: { ref?: string; limit?: number; offset?: number }) =>
      ref === "main" ? history.slice(offset, offset + limit).map((hash) => ({ hash })) : [],
  );
  const repo = {
    info: async () => ({ name: "repo", remote: REMOTE, defaultBranch: "main" }),
    log,
    readCommit: async (hash: string) => (held.has(hash) ? { hash } : null),
  };
  return { artifacts: { get: async () => repo } as unknown as ArtifactsNamespace, log };
}

describe("startPointOnBranchNative", () => {
  it("reads a fully qualified branch as the branch (SI-356)", async () => {
    const { artifacts, log } = binding(10);
    const result = await startPointOnBranchNative(
      artifacts,
      REMOTE,
      "refs/heads/main",
      sha(5),
      logger,
    );
    expect(result).toEqual({ success: true, data: "found" });
    expect(log).toHaveBeenCalledWith({ ref: "main", limit: START_POINT_LOG_PAGE, offset: 0 });
  });

  it("finds a commit deep in main's first-parent history, a page at a time", async () => {
    const { artifacts, log } = binding(1_200);
    const result = await startPointOnBranchNative(artifacts, REMOTE, "main", sha(1_100), logger);
    expect(result).toEqual({ success: true, data: "found" });
    expect(log).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenLastCalledWith({
      ref: "main",
      limit: START_POINT_LOG_PAGE,
      offset: 1_000,
    });
  });

  it("answers missing for a sha the repository does not hold, without reading history", async () => {
    const { artifacts, log } = binding(10);
    const result = await startPointOnBranchNative(
      artifacts,
      REMOTE,
      "main",
      "f".repeat(40),
      logger,
    );
    expect(result).toEqual({ success: true, data: "missing" });
    expect(log).not.toHaveBeenCalled();
  });

  it("answers not-found for a held commit that is not on main's first-parent chain", async () => {
    const other = "e".repeat(40);
    const { artifacts } = binding(10, [other]);
    const result = await startPointOnBranchNative(artifacts, REMOTE, "main", other, logger);
    expect(result).toEqual({ success: true, data: "not-found" });
  });

  it("stops searching after its limit and answers not-found, so the caller clones", async () => {
    const { artifacts, log } = binding(MAX_START_POINT_COMMITS + 100);
    const deep = sha(MAX_START_POINT_COMMITS + 50);
    const result = await startPointOnBranchNative(artifacts, REMOTE, "main", deep, logger);
    expect(result).toEqual({ success: true, data: "not-found" });
    expect(log).toHaveBeenCalledTimes(MAX_START_POINT_COMMITS / START_POINT_LOG_PAGE);
  });

  it("fails, rather than guessing, when the binding fails", async () => {
    const artifacts = {
      get: async () => {
        throw new Error("binding down");
      },
    } as unknown as ArtifactsNamespace;
    const result = await startPointOnBranchNative(artifacts, REMOTE, "main", sha(1), logger);
    expect(result.success).toBe(false);
  });
});
