import { describe, expect, it } from "vitest";
import {
  type LandOptions,
  type StratumApi,
  StratumApiError,
  landRelease,
  mergeBlock,
  projectMergeMode,
} from "../scripts/release-stratum";
import { requiredCheckReasons } from "../src/merge/protection";

/**
 * A mocked Stratum API (SI-316). Each route answers from a queue, so a test
 * can script a merge that is blocked, then allowed. A route with no answer
 * left fails the test rather than guessing.
 */
type Answer = { status: number; body: unknown };

function mockApi(routes: Record<string, Answer[]>): { api: StratumApi; calls: string[] } {
  const calls: string[] = [];
  const api: StratumApi = async <T>(method: string, path: string): Promise<T> => {
    const key = `${method} ${path}`;
    calls.push(key);
    const queue = routes[key];
    const answer = queue && queue.length > 1 ? queue.shift() : queue?.[0];
    if (!answer) throw new Error(`unexpected call ${key}`);
    if (answer.status >= 400) {
      throw new StratumApiError(method, path, answer.status, JSON.stringify(answer.body));
    }
    return answer.body as T;
  };
  return { api, calls };
}

const MIRROR = "GET /api/projects/%40stratum/stratum/mirror";
const PROMOTE = "POST /api/changes/chg_1/github-pr";
const MERGE = "POST /api/changes/chg_1/merge";

const forgeOn: Answer = { status: 200, body: { mirror: { enabled: true, state: "ok" } } };
const mirrorAdminOnly: Answer = { status: 403, body: { error: "Project access denied" } };
const blocked = (...reasons: string[]): Answer => ({
  status: 403,
  body: { error: "Merge blocked by branch protection", code: "PROTECTION_BLOCKED", reasons },
});
const merged: Answer = {
  status: 200,
  body: { merged: true, changeId: "chg_1", commit: "abc123", postMerge: { status: "passed" } },
};

function options(overrides: Partial<LandOptions> = {}): LandOptions & { lines: string[] } {
  const lines: string[] = [];
  let clock = 0;
  return {
    projectPath: "%40stratum/stratum",
    projectRef: "@stratum/stratum",
    changeId: "chg_1",
    version: "0.9.0",
    base: "https://app.usestratum.dev",
    pollMs: 30_000,
    checksTimeoutMs: 10 * 60_000,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: (line) => lines.push(line),
    lines,
    ...overrides,
  };
}

describe("releases in forge mode (SI-316)", () => {
  it("mirror on, gates pass: waits for the required checks, merges, never promotes", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [
        blocked("Required check 'Lint' is queued", "Required check 'Unit Tests' is still running"),
        blocked(
          "Required check 'Integration Tests' has not been reported for the evaluated revision. It runs on GitHub Actions: re-evaluate the change to send it there",
        ),
        merged,
      ],
    });
    const opts = options();
    await expect(landRelease(api, opts)).resolves.toEqual({ kind: "merged", commit: "abc123" });
    expect(calls).toEqual([MIRROR, MERGE, MERGE, MERGE]);
    expect(calls).not.toContain(PROMOTE);
    expect(opts.lines[0]).toContain("Required check 'Lint' is queued");
  });

  it("mirror unreadable by the token: promote's 409 PUSH_MIRROR_ENABLED takes the merge path", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [mirrorAdminOnly],
      [PROMOTE]: [
        {
          status: 409,
          body: { error: "This project mirrors to GitHub", code: "PUSH_MIRROR_ENABLED" },
        },
      ],
      [MERGE]: [merged],
    });
    await expect(landRelease(api, options())).resolves.toEqual({
      kind: "merged",
      commit: "abc123",
    });
    expect(calls).toEqual([MIRROR, PROMOTE, MERGE]);
  });

  it("mirror on, a gate fails: no merge, and the run fails so the blocked path runs", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [
        blocked("Required check 'Lint' is still running"),
        blocked("Required check 'Unit Tests' failed", "Requires 1 approval, has 0"),
      ],
    });
    await expect(landRelease(api, options())).rejects.toThrow(
      "change chg_1 cannot merge: Required check 'Unit Tests' failed. v0.9.0 was not released",
    );
    // Two refused attempts and nothing else: no promotion, no merge went through.
    expect(calls).toEqual([MIRROR, MERGE, MERGE]);
  });

  it("stops with a plain error when the checks never finish in time", async () => {
    const { api } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [blocked("Required check 'Lint' is still running")],
    });
    await expect(landRelease(api, options({ checksTimeoutMs: 60_000 }))).rejects.toThrow(
      "could not merge within 1 minutes; still waiting on: Required check 'Lint' is still running. Nothing was merged",
    );
  });

  it("checks green but an approval missing: says who must approve and where", async () => {
    const { api } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [
        blocked("Required check 'Lint' is queued", "Requires 1 approval, has 0"),
        blocked("Requires 1 approval, has 0"),
      ],
    });
    const error = await landRelease(api, options()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("needs an approval to merge");
    expect((error as Error).message).toContain(
      "A maintainer approves it and merges it at https://app.usestratum.dev/changes/chg_1",
    );
  });

  it("a merge refused for the token's kind stops with the plain error", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [
        { status: 401, body: { error: "Only authenticated users can trigger merges directly" } },
      ],
    });
    await expect(landRelease(api, options())).rejects.toThrow(
      "STRATUM_API_TOKEN may not merge change chg_1 (401). In forge mode the release merges in Stratum, which takes a person's API token with write access to @stratum/stratum; agent credentials cannot merge.",
    );
    expect(calls).toEqual([MIRROR, MERGE]);
  });

  it("a token without write access is the same plain error", async () => {
    const { api } = mockApi({
      [MIRROR]: [mirrorAdminOnly],
      [PROMOTE]: [{ status: 409, body: { code: "PUSH_MIRROR_ENABLED" } }],
      [MERGE]: [{ status: 403, body: { error: "Project access denied" } }],
    });
    await expect(landRelease(api, options())).rejects.toThrow(
      "STRATUM_API_TOKEN may not merge change chg_1 (403)",
    );
  });

  it("a held release is left for a person: no merge", async () => {
    const { api, calls } = mockApi({ [MIRROR]: [forgeOn] });
    const opts = options({ hold: "Breaking entries" });
    await expect(landRelease(api, opts)).resolves.toEqual({ kind: "held" });
    expect(calls).toEqual([MIRROR]);
    expect(opts.lines[0]).toContain("held for a person: Breaking entries");
  });

  it("main moved after evaluation: reports moved, so the next run cuts again", async () => {
    const { api } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [{ status: 409, body: { code: "STALE_BASE", error: "Change base is stale" } }],
    });
    await expect(landRelease(api, options())).resolves.toMatchObject({ kind: "moved" });
  });

  it("frozen merges stop with a plain error", async () => {
    const { api } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [{ status: 409, body: { code: "MERGE_FROZEN", error: "Merges are frozen" } }],
    });
    await expect(landRelease(api, options())).rejects.toThrow(
      "merges are frozen on @stratum/stratum",
    );
  });

  it("waits out an evaluation in flight and a passing outage, then merges", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [
        { status: 409, body: { code: "EVALUATION_PENDING" } },
        { status: 503, body: { code: "MERGE_FREEZE_UNVERIFIABLE" } },
        merged,
      ],
    });
    await expect(landRelease(api, options())).resolves.toMatchObject({ kind: "merged" });
    expect(calls).toEqual([MIRROR, MERGE, MERGE, MERGE]);
  });

  it("a merge the post-merge check reverted is not a release", async () => {
    const { api } = mockApi({
      [MIRROR]: [forgeOn],
      [MERGE]: [
        { status: 200, body: { merged: true, commit: "abc", postMerge: { status: "reverted" } } },
      ],
    });
    await expect(landRelease(api, options())).rejects.toThrow("post-merge check reverted it");
  });

  it("stops on answers it cannot read as a merge", async () => {
    const run = (answer: Answer) =>
      landRelease(mockApi({ [MIRROR]: [forgeOn], [MERGE]: [answer] }).api, options());
    await expect(run({ status: 200, body: { merged: false } })).rejects.toThrow(
      "answered without merging",
    );
    await expect(run(blocked())).rejects.toThrow("refused by branch protection with no reason");
    await expect(run({ status: 404, body: { error: "Change not found" } })).rejects.toThrow(
      "STRATUM_API_TOKEN may not merge change chg_1 (404)",
    );
    await expect(run({ status: 409, body: { code: "STALE_WORKSPACE" } })).rejects.toThrow(
      "answered 409",
    );
    await expect(
      landRelease(
        mockApi({
          [MIRROR]: [forgeOn],
          [MERGE]: [{ status: 409, body: { code: "WORKSPACE_UNVERIFIABLE" } }, merged],
        }).api,
        options(),
      ),
    ).resolves.toMatchObject({ kind: "merged" });
  });

  it("mirror off: today's promote path, unchanged, and never merges", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [{ status: 200, body: { mirror: null } }],
      [PROMOTE]: [
        {
          status: 201,
          body: {
            github: { pullRequestUrl: "https://github.com/o/r/pull/7", pullRequestNumber: 7 },
          },
        },
      ],
    });
    await expect(landRelease(api, options({ hold: "Breaking entries" }))).resolves.toEqual({
      kind: "promoted",
      url: "https://github.com/o/r/pull/7",
      number: 7,
    });
    expect(calls).toEqual([MIRROR, PROMOTE]);
  });

  it("mirror unreadable and promote succeeds: layer mode as before", async () => {
    const { api, calls } = mockApi({
      [MIRROR]: [mirrorAdminOnly],
      [PROMOTE]: [
        {
          status: 201,
          body: {
            github: { pullRequestUrl: "https://github.com/o/r/pull/8", pullRequestNumber: 8 },
          },
        },
      ],
    });
    await expect(landRelease(api, options())).resolves.toMatchObject({ kind: "promoted" });
    expect(calls).toEqual([MIRROR, PROMOTE]);
  });

  it("other promotion failures are still failures", async () => {
    const { api } = mockApi({
      [MIRROR]: [mirrorAdminOnly],
      [PROMOTE]: [{ status: 503, body: { code: "PUSH_MIRROR_UNKNOWN" } }],
    });
    await expect(landRelease(api, options())).rejects.toThrow("answered 503");
    const empty = mockApi({ [MIRROR]: [mirrorAdminOnly], [PROMOTE]: [{ status: 200, body: {} }] });
    await expect(landRelease(empty.api, options())).rejects.toThrow(
      "promotion answered without a pull request",
    );
  });

  it("reads the mirror as forge, layer or unknown", async () => {
    const read = (answer: Answer) =>
      projectMergeMode(mockApi({ [MIRROR]: [answer] }).api, "%40stratum/stratum");
    await expect(read(forgeOn)).resolves.toBe("forge");
    await expect(read({ status: 200, body: { mirror: { enabled: false } } })).resolves.toBe(
      "layer",
    );
    await expect(read({ status: 200, body: { mirror: null } })).resolves.toBe("layer");
    await expect(read({ status: 200, body: {} })).resolves.toBe("unknown");
    await expect(read(mirrorAdminOnly)).resolves.toBe("unknown");
  });

  it("sorts protection reasons into pending, approvals and failures", () => {
    expect(
      mergeBlock([
        "Evaluation is still pending",
        "Required check 'Lint' is queued",
        "Requires 2 approvals, has 1",
        "Required check 'Lint' did not report before its deadline",
        "Required evaluator 'secret_scan' failed",
      ]),
    ).toEqual({
      pending: ["Evaluation is still pending", "Required check 'Lint' is queued"],
      approvals: ["Requires 2 approvals, has 1"],
      failed: [
        "Required check 'Lint' did not report before its deadline",
        "Required evaluator 'secret_scan' failed",
      ],
    });
  });

  it("reads the merge gate's own check reasons the way they are written", () => {
    // The reasons come from src/merge/protection.ts; if their wording changes,
    // this fails instead of the script waiting on, or stopping at, the wrong thing.
    const now = new Date("2026-12-17T12:00:00Z");
    const later = "2026-12-17T13:00:00Z";
    const earlier = "2026-12-17T11:00:00Z";
    const github = { names: new Set(["Lint", "Unit Tests"]), mode: "forge" as const };
    const pending = requiredCheckReasons(
      [
        { name: "Lint", status: "queued", deadlineAt: later },
        { name: "Type Check", status: "running", deadlineAt: later },
      ],
      ["Lint", "Type Check", "Unit Tests"],
      now,
      github,
    );
    expect(pending).toHaveLength(3);
    expect(mergeBlock(pending)).toEqual({ pending, approvals: [], failed: [] });
    const failed = requiredCheckReasons(
      [
        { name: "Lint", status: "failed", deadlineAt: later },
        { name: "Type Check", status: "errored", deadlineAt: later },
        { name: "Unit Tests", status: "running", deadlineAt: earlier },
      ],
      ["Lint", "Type Check", "Unit Tests"],
      now,
      github,
    );
    expect(mergeBlock(failed)).toEqual({ pending: [], approvals: [], failed });
  });

  it("keeps the API error's message, status and code", () => {
    const error = new StratumApiError("POST", "/x", 409, '{"code":"STALE_BASE","error":"e"}');
    expect(error.message).toBe('POST /x answered 409: {"code":"STALE_BASE","error":"e"}');
    expect(error.status).toBe(409);
    expect(error.code).toBe("STALE_BASE");
    expect(error.reasons).toEqual([]);
    expect(new StratumApiError("GET", "/y", 502, "<html>").code).toBeUndefined();
  });
});
