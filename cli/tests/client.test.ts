import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseProjectRef, StratumClient } from "../src/client.js";

const fetchMock = vi.fn();

function lastCall(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return { url: call[0], init: call[1] };
}

describe("parseProjectRef", () => {
  it("parses namespace/slug with and without @", () => {
    expect(parseProjectRef("@user/repo")).toEqual({ namespace: "@user", slug: "repo" });
    expect(parseProjectRef("user/repo")).toEqual({ namespace: "@user", slug: "repo" });
  });

  it("rejects malformed references", () => {
    expect(() => parseProjectRef("just-a-name")).toThrow(/namespace\/slug/);
  });

  it("rejects extra path segments instead of silently truncating", () => {
    expect(() => parseProjectRef("team/repo/extra")).toThrow(/namespace\/slug/);
  });

  it("rejects an empty namespace", () => {
    expect(() => parseProjectRef("@/repo")).toThrow(/namespace\/slug/);
    expect(() => parseProjectRef("/repo")).toThrow(/namespace\/slug/);
  });
});

describe("StratumClient", () => {
  let client: StratumClient;

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }));
    client = new StratumClient("https://stratum.example.com/", "stratum_user_key");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("deletes the account with the username as confirmation", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ status: "deleting", jobId: "job_1" }), { status: 202 }),
    );
    await expect(client.deleteAccount("alice")).resolves.toEqual({
      status: "deleting",
      jobId: "job_1",
    });
    const { url, init } = lastCall();
    expect(url).toBe("https://stratum.example.com/api/users/me");
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(String(init.body))).toEqual({ confirm: "alice" });
  });

  it("points to the browser when the token can't delete the account (SI-435)", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ error: "needs a session", code: "ACCOUNT_DELETE_NEEDS_SESSION" }),
          { status: 403 },
        ),
    );
    const failure = client.deleteAccount("alice");
    await expect(failure).rejects.toThrow(
      "Confirm the deletion in your browser instead: https://stratum.example.com/settings#danger",
    );
    await expect(failure).rejects.toMatchObject({
      status: 403,
      code: "ACCOUNT_DELETE_NEEDS_SESSION",
    });
  });

  it("points a read token to the browser too", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ error: "read-only token", code: "TOKEN_SCOPE_INSUFFICIENT" }),
          { status: 403 },
        ),
    );
    await expect(client.deleteAccount("alice")).rejects.toThrow(
      "This token can't delete your account. Confirm the deletion in your browser instead: https://stratum.example.com/settings#danger",
    );
  });

  it("passes other account deletion errors through", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "Confirmation must equal your username" }), {
          status: 400,
        }),
    );
    await expect(client.deleteAccount("bob")).rejects.toThrow(
      "Confirmation must equal your username",
    );
  });

  it("sends the bearer token and strips trailing slash from host", async () => {
    await client.listProjects();
    const { url, init } = lastCall();
    expect(url).toBe("https://stratum.example.com/api/projects");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer stratum_user_key");
  });

  it("hits the namespaced workspace endpoints", async () => {
    const ref = parseProjectRef("@user/repo");
    await client.createWorkspace(ref, "ws-1");
    expect(lastCall().url).toBe(
      "https://stratum.example.com/api/workspaces/%40user/repo/workspaces",
    );
    expect(lastCall().init.method).toBe("POST");

    await client.listWorkspaces(ref);
    expect(lastCall().url).toBe(
      "https://stratum.example.com/api/workspaces/%40user/repo/workspaces",
    );

    await client.deleteWorkspace("ws-1", "proj_123");
    expect(lastCall().url).toBe(
      "https://stratum.example.com/api/workspaces/ws-1?projectId=proj_123",
    );
    expect(lastCall().init.method).toBe("DELETE");
  });

  it("commits with projectId in the body", async () => {
    await client.commitToWorkspace("ws-1", "proj_123", { "a.ts": "x" }, "msg");
    const { url, init } = lastCall();
    expect(url).toBe("https://stratum.example.com/api/workspaces/ws-1/commit");
    expect(JSON.parse(init.body as string)).toEqual({
      files: { "a.ts": "x" },
      message: "msg",
      projectId: "proj_123",
    });
  });

  it("lists changes on the two-segment project route (Stratum issue #8)", async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ changes: [] }));
    await client.listChanges("@user/repo", "open");
    expect(lastCall().url).toBe(
      "https://stratum.example.com/api/projects/%40user/repo/changes?status=open",
    );

    fetchMock.mockImplementationOnce(async () => Response.json({ changes: [] }));
    await client.listChanges("user/repo");
    expect(lastCall().url).toBe("https://stratum.example.com/api/projects/%40user/repo/changes");

    // A legacy project name has no namespace to split off.
    fetchMock.mockImplementationOnce(async () => Response.json({ changes: [] }));
    await client.listChanges("legacy-project");
    expect(lastCall().url).toBe("https://stratum.example.com/api/projects/legacy-project/changes");
  });

  it("creates and merges changes via the real endpoints", async () => {
    await client.createChange("@user/repo", "ws-1");
    expect(lastCall().url).toBe("https://stratum.example.com/api/projects/%40user%2Frepo/changes");

    expect(JSON.parse(String(lastCall().init.body))).toEqual({ workspace: "ws-1" });

    await client.createChange("@user/repo", "ws-1", { title: "A title", description: "Why." });
    expect(JSON.parse(String(lastCall().init.body))).toEqual({
      workspace: "ws-1",
      title: "A title",
      description: "Why.",
    });

    await client.mergeChange("chg_1", { force: true, strategy: "squash" });
    expect(lastCall().url).toBe(
      "https://stratum.example.com/api/changes/chg_1/merge?force=true&strategy=squash",
    );

    await client.mergeChange("chg_1");
    expect(lastCall().url).toBe("https://stratum.example.com/api/changes/chg_1/merge");
  });

  it("reads an inline verdict and a queued evaluation alike from createChange", async () => {
    fetchMock.mockImplementationOnce(async () =>
      Response.json({ change: { id: "chg_1", status: "evaluating" } }, { status: 202 }),
    );
    const queued = await client.createChange("@user/repo", "ws-1");
    expect(queued.change.status).toBe("evaluating");
    expect(queued.eval).toBeUndefined();
  });

  it("waits for a queued evaluation to finish", async () => {
    const statuses = ["evaluating", "evaluating", "accepted"];
    fetchMock.mockImplementation(async () =>
      Response.json({
        change: { id: "chg_1", status: statuses.shift(), evalScore: 1, evalPassed: true },
        evalRuns: [],
        costs: [],
      }),
    );
    const sleep = vi.fn(async () => undefined);
    const result = await client.waitForEvaluation("chg_1", { sleep, intervalMs: 5 });
    expect(result.change.status).toBe("accepted");
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(lastCall().url).toBe("https://stratum.example.com/api/changes/chg_1");
  });

  it("gives up waiting at the deadline instead of reporting a verdict", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ change: { id: "chg_1", status: "evaluating" }, evalRuns: [], costs: [] }),
    );
    let clock = 0;
    await expect(
      client.waitForEvaluation("chg_1", {
        timeoutMs: 10,
        intervalMs: 5,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    ).rejects.toThrow(/still evaluating/);
  });

  it("submits review verdicts", async () => {
    await client.reviewChange("chg_1", "approve", "lgtm");
    const { url, init } = lastCall();
    expect(url).toBe("https://stratum.example.com/api/changes/chg_1/reviews");
    expect(JSON.parse(init.body as string)).toEqual({ verdict: "approve", comment: "lgtm" });
  });

  it("turns a refused approval into a pointer to the browser", async () => {
    fetchMock.mockImplementationOnce(async () =>
      Response.json(
        {
          error: "Approving a change requires a signed-in browser session",
          code: "SESSION_REQUIRED",
        },
        { status: 403 },
      ),
    );
    await expect(client.reviewChange("chg_1", "approve")).rejects.toMatchObject({
      status: 403,
      code: "SESSION_REQUIRED",
      message: expect.stringContaining("https://stratum.example.com/changes/chg_1"),
    });
  });

  it("passes other review errors through unchanged", async () => {
    fetchMock.mockImplementationOnce(async () =>
      Response.json({ error: "Cannot review a merged change" }, { status: 400 }),
    );
    await expect(client.reviewChange("chg_1", "request_changes")).rejects.toMatchObject({
      status: 400,
      message: "Cannot review a merged change",
    });
  });

  it("manages issues through the namespaced endpoints", async () => {
    const ref = parseProjectRef("@user/repo");
    await client.createIssue(ref, "Bug", "details", "chg_1");
    expect(lastCall().url).toBe("https://stratum.example.com/api/projects/%40user/repo/issues");
    expect(JSON.parse(lastCall().init.body as string)).toEqual({
      title: "Bug",
      body: "details",
      linkedChangeId: "chg_1",
    });

    await client.listIssues(ref, "closed");
    expect(lastCall().url).toBe(
      "https://stratum.example.com/api/projects/%40user/repo/issues?status=closed",
    );

    await client.updateIssue(ref, 4, { status: "closed" });
    expect(lastCall().url).toBe("https://stratum.example.com/api/projects/%40user/repo/issues/4");
    expect(lastCall().init.method).toBe("PATCH");
  });

  it("surfaces API error messages including protection reasons", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "Merge blocked by branch protection",
          reasons: ["Requires 1 approval, has 0"],
        }),
        { status: 403 },
      ),
    );
    await expect(client.mergeChange("chg_1")).rejects.toThrow(
      /Merge blocked by branch protection[\s\S]*Requires 1 approval/,
    );
  });
});
