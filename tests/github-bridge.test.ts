/**
 * `getProjectByGitHubRepo`, the one export of github-bridge.ts with a caller
 * (the webhook handlers): each way the lookup can end (SI-368).
 *
 * The authorization rules themselves live in `resolveInboundProject` and are
 * tested with it; here it is stubbed so each of its answers can be fed in.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/github/repo-authorization", () => ({ resolveInboundProject: vi.fn() }));

import { resolveInboundProject } from "../src/github/repo-authorization";
import { getProjectByGitHubRepo } from "../src/storage/github-bridge";
import type { Env, ProjectEntry } from "../src/types";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger & { error: ReturnType<typeof vi.fn> };

const env = {} as Pick<Env, "STATE" | "DB" | "GITHUB_ALLOWED_OWNERS" | "GITHUB_APP_ALLOWED_OWNERS">;
const project = { id: "proj_1", name: "@acme/app" } as unknown as ProjectEntry;

afterEach(() => vi.clearAllMocks());

describe("getProjectByGitHubRepo", () => {
  it("returns the authorized project, passing the event's installation through", async () => {
    vi.mocked(resolveInboundProject).mockResolvedValueOnce(ok(project));

    const result = await getProjectByGitHubRepo(env, "acme", "app", 42, logger);

    expect(result).toEqual({ success: true, data: project });
    expect(resolveInboundProject).toHaveBeenCalledWith(env, "acme", "app", 42, logger);
  });

  it("answers NOT_FOUND when no project is authorized for the repository", async () => {
    vi.mocked(resolveInboundProject).mockResolvedValueOnce(ok(null));

    const result = await getProjectByGitHubRepo(env, "acme", "app", undefined, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("NOT_FOUND");
    expect(result.error.statusCode).toBe(404);
  });

  it("passes the lookup's own error through unchanged", async () => {
    const lookupError = new AppError("D1 unavailable", "STORAGE_ERROR", 500);
    vi.mocked(resolveInboundProject).mockResolvedValueOnce(err(lookupError));

    const result = await getProjectByGitHubRepo(env, "acme", "app", 42, logger);

    expect(result).toEqual({ success: false, error: lookupError });
  });

  it("turns a thrown lookup into a storage error and logs it", async () => {
    const thrown = new Error("binding missing");
    vi.mocked(resolveInboundProject).mockRejectedValueOnce(thrown);

    const result = await getProjectByGitHubRepo(env, "acme", "app", 42, logger);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STORAGE_ERROR");
    expect(result.error.message).toBe("Failed to lookup project");
    expect(logger.error).toHaveBeenCalledWith("Failed to route GitHub event to a project", thrown, {
      owner: "acme",
      repo: "app",
    });
  });

  it("logs a thrown value that is not an Error without a cause", async () => {
    vi.mocked(resolveInboundProject).mockRejectedValueOnce("timeout");

    const result = await getProjectByGitHubRepo(env, "acme", "app", 42, logger);

    expect(result.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to route GitHub event to a project",
      undefined,
      { owner: "acme", repo: "app" },
    );
  });
});
