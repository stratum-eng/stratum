import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient, resetCircuitBreakersForTests } from "../src/github/client";
import type { Logger } from "../src/utils/logger";

/**
 * SI-310: deleting a branch counts as done when it is gone, and only then. A
 * 422 that says anything but "Reference does not exist" leaves it in place.
 */
const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => resetCircuitBreakersForTests());
afterEach(() => vi.unstubAllGlobals());

async function deleteWith(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  const result = await new GitHubClient("tok", logger).deleteBranch(
    "acme",
    "api",
    "stratum/checks/chg_1",
  );
  return { result, fetchMock };
}

describe("GitHubClient.deleteBranch", () => {
  it("deletes the branch's ref", async () => {
    const { result, fetchMock } = await deleteWith(new Response(null, { status: 204 }));
    expect(result).toEqual({ success: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/acme/api/git/refs/heads/stratum/checks/chg_1");
    expect(init.method).toBe("DELETE");
  });

  it("counts a branch that is already gone as deleted", async () => {
    expect((await deleteWith(json({ message: "Not Found" }, 404))).result).toEqual({
      success: true,
    });
    expect((await deleteWith(json({ message: "Reference does not exist" }, 422))).result).toEqual({
      success: true,
    });
  });

  it("fails on any other 422, so a branch still there is not counted as deleted", async () => {
    const { result } = await deleteWith(json({ message: "Cannot delete protected branch" }, 422));
    expect(result).toMatchObject({ success: false, status: 422 });
  });
});
