import { afterEach, describe, expect, it, vi } from "vitest";
import { MergeQueue } from "../src/queue/merge-queue";
import {
  ARTIFACTS_OPS_HEADING,
  artifactsOpsReport,
  readArtifactsOps,
} from "../src/services/evaluation-health";
import {
  ARTIFACTS_OP_DATASET,
  ARTIFACTS_OP_INDEX,
  ARTIFACTS_OP_WEIGHTS,
  type ArtifactsOpCount,
  artifactsGitOp,
  artifactsOpCounts,
  fetchArtifactsGit,
  meteredArtifacts,
  meteredEnv,
  projectArtifactsMonthlyUsd,
  recordArtifactsOp,
  setArtifactsOpSink,
} from "../src/storage/artifacts-op-meter";
import { createHttpClient } from "../src/storage/git-ops";
import { disposeRpc } from "../src/storage/rpc-dispose";
import type { ArtifactsNamespace, ArtifactsRepo, Env } from "../src/types";

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/secret-project.git";

function makeDataset() {
  return { writeDataPoint: vi.fn() };
}

/** A repo handle with every method the binding documents, each answering at once. */
function makeRepo() {
  return {
    name: "secret-project",
    remote: REMOTE,
    info: vi.fn(async () => ({ name: "secret-project", remote: REMOTE, defaultBranch: "main" })),
    createToken: vi.fn(async () => ({ plaintext: "tok", expiresAt: 0 })),
    revokeToken: vi.fn(async () => true),
    fork: vi.fn(async () => ({ name: "fork", remote: REMOTE, token: "t" })),
    log: vi.fn(async () => []),
    readBlob: vi.fn(async () => null),
    readCommit: vi.fn(async () => null),
    readFile: vi.fn(async () => null),
    readTree: vi.fn(async () => []),
    readTreeAtPath: vi.fn(async () => null),
    listRefs: vi.fn(async () => ({ head: null, refs: [] })),
  };
}

function makeNamespace(repo: object = makeRepo()) {
  return {
    create: vi.fn(async () => ({ name: "n", remote: REMOTE, token: "t" })),
    import: vi.fn(async () => ({ name: "n", remote: REMOTE, token: "t" })),
    get: vi.fn(async () => repo),
    list: vi.fn(async () => []),
    delete: vi.fn(async () => true),
  };
}

/** The [kind, outcome, weight] of every point written, in order. */
function points(dataset: ReturnType<typeof makeDataset>): Array<[string, string, number]> {
  return dataset.writeDataPoint.mock.calls.map(([point]) => {
    const { blobs, doubles } = point as { blobs: string[]; doubles: number[] };
    return [blobs[0] as string, blobs[1] as string, doubles[1] as number];
  });
}

afterEach(() => {
  setArtifactsOpSink(undefined, undefined);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("counting Artifacts binding calls (SI-357)", () => {
  it("writes one point per call with its kind and billed weight", async () => {
    const dataset = makeDataset();
    setArtifactsOpSink(dataset, "production");
    const raw = makeNamespace();
    const artifacts = meteredArtifacts(raw as unknown as ArtifactsNamespace);

    await artifacts.create("a");
    await artifacts.import({ source: { url: "https://github.com/o/r" }, target: { name: "b" } });
    const repo = await artifacts.get("secret-project");
    // `get` and `list` are not billed; `delete` is.
    expect(dataset.writeDataPoint).toHaveBeenCalledTimes(2);
    await artifacts.delete("gone");
    expect(raw.delete).toHaveBeenCalledWith("gone");

    await repo.createToken("read", 3600);
    await (repo as unknown as { revokeToken(id: string): Promise<boolean> }).revokeToken("id");
    await repo.fork("f");
    await repo.log({ ref: "main" });
    await repo.readBlob("abc");
    await repo.readCommit("abc");
    await repo.readFile({ ref: "main", path: "README.md" });
    await repo.readTree("abc");
    await (repo.readTree as unknown as (o: object) => Promise<unknown>)({ ref: "main", path: "" });
    await repo.readTreeAtPath?.({ ref: "main", recursive: true });
    await repo.listRefs?.({ prefix: "refs/" });
    await repo.info();

    expect(points(dataset)).toEqual([
      ["repo-create", "ok", 1],
      ["repo-create", "ok", 1],
      ["repo-delete", "ok", 1],
      ["token-mint", "ok", 0.2],
      ["token-revoke", "ok", 0.2],
      ["fork", "ok", 1],
      ["log", "ok", 0.01],
      ["content-read", "ok", 0.01],
      ["content-read", "ok", 0.01],
      ["content-read", "ok", 0.01],
      ["content-read", "ok", 0.01],
      ["tree-listing", "ok", 0.01],
      ["tree-listing", "ok", 0.01],
      ["list-refs", "ok", 0],
    ]);
  });

  it("holds only the kind, outcome, weight and environment, never the repo", async () => {
    const dataset = makeDataset();
    setArtifactsOpSink(dataset, "staging");
    const repo = await meteredArtifacts(makeNamespace() as unknown as ArtifactsNamespace).get(
      "secret-project",
    );
    await repo.readFile({ ref: "main", path: "secrets/config.yaml" });
    expect(dataset.writeDataPoint).toHaveBeenCalledWith({
      indexes: [ARTIFACTS_OP_INDEX],
      blobs: ["content-read", "ok", "staging"],
      doubles: [1, 0.01],
    });
    expect(JSON.stringify(dataset.writeDataPoint.mock.calls)).not.toMatch(
      /secret|README|config|main|tok/,
    );
  });

  it("passes the call's arguments, value and rejection through unchanged, counting a failure", async () => {
    const dataset = makeDataset();
    setArtifactsOpSink(dataset, "production");
    const raw = makeRepo();
    raw.createToken.mockRejectedValueOnce(new Error("quota"));
    const artifacts = meteredArtifacts(makeNamespace(raw) as unknown as ArtifactsNamespace);
    const repo = await artifacts.get("secret-project");

    await expect(repo.createToken("write", 60)).rejects.toThrow("quota");
    expect(raw.createToken).toHaveBeenCalledWith("write", 60);
    expect(await repo.createToken("read")).toEqual({ plaintext: "tok", expiresAt: 0 });
    expect(points(dataset)).toEqual([
      ["token-mint", "error", 0.2],
      ["token-mint", "ok", 0.2],
    ]);
  });

  it("counts a call that throws synchronously as an error and rethrows it", async () => {
    const dataset = makeDataset();
    setArtifactsOpSink(dataset, "production");
    const raw = {
      ...makeRepo(),
      log: () => {
        throw new TypeError("not a function");
      },
    };
    const repo = await meteredArtifacts(makeNamespace(raw) as unknown as ArtifactsNamespace).get(
      "x",
    );
    expect(() => repo.log()).toThrow("not a function");
    expect(points(dataset)).toEqual([["log", "error", 0.01]]);
  });

  it("never fails the call when the Analytics write throws", async () => {
    const dataset = {
      writeDataPoint: vi.fn(() => {
        throw new Error("analytics unavailable");
      }),
    };
    setArtifactsOpSink(dataset, "production");
    const artifacts = meteredArtifacts(makeNamespace() as unknown as ArtifactsNamespace);
    const repo = await artifacts.get("secret-project");
    await expect(repo.createToken("read")).resolves.toEqual({ plaintext: "tok", expiresAt: 0 });
    await expect(repo.log()).resolves.toEqual([]);
    expect(dataset.writeDataPoint).toHaveBeenCalledTimes(2);
    expect(() => recordArtifactsOp("fork", "ok")).not.toThrow();
  });

  it("writes nothing with no sink", async () => {
    const repo = await meteredArtifacts(makeNamespace() as unknown as ArtifactsNamespace).get("x");
    await expect(repo.log()).resolves.toEqual([]);
  });

  it("keeps a missing method missing, data properties, `this` and disposal", async () => {
    setArtifactsOpSink(makeDataset(), "production");
    const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
    class FakeRepo {
      readonly #remote = REMOTE;
      readonly name = "fake";
      disposedWith: unknown = null;
      async info() {
        return { name: this.name, remote: this.#remote, defaultBranch: "main" };
      }
      async log() {
        return this.#remote ? [] : null;
      }
    }
    const raw = new FakeRepo();
    if (dispose) {
      (raw as unknown as Record<symbol, unknown>)[dispose] = function (this: FakeRepo) {
        this.disposedWith = this;
      };
    }
    const repo = (await meteredArtifacts(makeNamespace(raw) as unknown as ArtifactsNamespace).get(
      "fake",
    )) as unknown as ArtifactsRepo & FakeRepo;

    expect(typeof repo.listRefs).toBe("undefined");
    expect(typeof repo.readTreeAtPath).toBe("undefined");
    expect(repo.name).toBe("fake");
    // Private fields work: methods run with the real object as `this`.
    await expect(repo.info()).resolves.toMatchObject({ remote: REMOTE });
    await expect(repo.log()).resolves.toEqual([]);
    if (dispose) {
      disposeRpc(repo);
      expect(raw.disposedWith).toBe(raw);
    }
  });

  it("returns an awaitable property as it is, as an RPC stub's `remote` is", async () => {
    const remote = Object.assign(() => undefined, {
      // biome-ignore lint/suspicious/noThenProperty: an RPC property is thenable
      then: (resolve: (value: string) => void) => resolve(REMOTE),
    });
    const raw = { ...makeRepo(), remote };
    const repo = await meteredArtifacts(makeNamespace(raw) as unknown as ArtifactsNamespace).get(
      "x",
    );
    expect(repo.remote).toBe(remote);
    expect(await Promise.resolve(repo.remote)).toBe(REMOTE);
  });

  it("passes through a missing repo and never wraps twice", async () => {
    const raw = makeNamespace();
    raw.get.mockResolvedValueOnce(null as never);
    const artifacts = meteredArtifacts(raw as unknown as ArtifactsNamespace);
    expect(await artifacts.get("gone")).toBeNull();
    expect(meteredArtifacts(artifacts)).toBe(artifacts);
  });
});

describe("meteredEnv (SI-357)", () => {
  it("leaves an environment without ANALYTICS unchanged", () => {
    const env = { ARTIFACTS: makeNamespace() } as unknown as Env;
    expect(meteredEnv(env)).toBe(env);
    expect(meteredEnv(undefined)).toBeUndefined();
  });

  it("wraps ARTIFACTS, keeps every other binding and sets the sink", async () => {
    const dataset = makeDataset();
    const raw = makeNamespace();
    const env = {
      ARTIFACTS: raw,
      ANALYTICS: dataset,
      STRATUM_ENVIRONMENT: "staging",
      DB: { d1: true },
    } as unknown as Env;
    const metered = meteredEnv(env);
    expect(metered).not.toBe(env);
    expect(metered.DB).toBe(env.DB);
    expect(meteredEnv(metered)).toBe(metered);
    await metered.ARTIFACTS.create("a");
    expect(raw.create).toHaveBeenCalledWith("a");
    expect(dataset.writeDataPoint.mock.calls[0]?.[0].blobs).toEqual([
      "repo-create",
      "ok",
      "staging",
    ]);
  });

  it("is applied where a Durable Object takes its environment", async () => {
    const dataset = makeDataset();
    const raw = makeNamespace();
    const env = { ARTIFACTS: raw, ANALYTICS: dataset } as unknown as Env;
    const queue = new MergeQueue({} as DurableObjectState, env);
    const repo = await (queue as unknown as { env: Env }).env.ARTIFACTS.get("x");
    await repo.createToken("read");
    expect(points(dataset)).toEqual([["token-mint", "ok", 0.2]]);
  });
});

describe("counting git requests to Artifacts (SI-357)", () => {
  it("names upload-pack and receive-pack POSTs to an Artifacts host only", () => {
    expect(artifactsGitOp(`${REMOTE}/git-upload-pack`, "POST")).toBe("upload-pack");
    expect(artifactsGitOp(`${REMOTE}/git-receive-pack`, "post")).toBe("receive-pack");
    expect(artifactsGitOp(`${REMOTE}/info/refs?service=git-upload-pack`, "GET")).toBeNull();
    expect(artifactsGitOp(`${REMOTE}/git-upload-pack`, undefined)).toBeNull();
    expect(artifactsGitOp("https://github.com/o/r.git/git-upload-pack", "POST")).toBeNull();
    expect(
      artifactsGitOp("https://artifacts.cloudflare.net.evil.test/git/a/b/git-upload-pack", "POST"),
    ).toBeNull();
    expect(
      artifactsGitOp("http://acct.artifacts.cloudflare.net/git/a/b/git-upload-pack", "POST"),
    ).toBeNull();
    expect(artifactsGitOp("not a url", "POST")).toBeNull();
  });

  it("counts a fetch, a push refused, and a transport failure", async () => {
    const dataset = makeDataset();
    setArtifactsOpSink(dataset, "production");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
      .mockResolvedValueOnce(new Response("no", { status: 403 }))
      .mockRejectedValueOnce(new Error("reset"))
      .mockResolvedValueOnce(new Response("refs", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const init = { method: "POST", body: "x" };
    expect((await fetchArtifactsGit(`${REMOTE}/git-upload-pack`, init)).status).toBe(200);
    expect((await fetchArtifactsGit(`${REMOTE}/git-receive-pack`, init)).status).toBe(403);
    await expect(fetchArtifactsGit(`${REMOTE}/git-upload-pack`, init)).rejects.toThrow("reset");
    await fetchArtifactsGit(`${REMOTE}/info/refs?service=git-upload-pack`, { method: "GET" });

    expect(fetchMock).toHaveBeenCalledWith(`${REMOTE}/git-upload-pack`, init);
    expect(points(dataset)).toEqual([
      ["upload-pack", "ok", 1],
      ["receive-pack", "error", 1],
      ["upload-pack", "error", 1],
    ]);
  });

  it("counts the git client's requests to an Artifacts remote", async () => {
    const dataset = makeDataset();
    setArtifactsOpSink(dataset, "production");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("pack", { status: 200 })),
    );
    const client = createHttpClient();
    await client.request({ url: `${REMOTE}/git-upload-pack`, method: "POST" });
    await client.request({ url: "https://github.com/o/r.git/git-upload-pack", method: "POST" });
    expect(points(dataset)).toEqual([["upload-pack", "ok", 1]]);
  });
});

/**
 * A fixture day. Billed: 600 pulls + 40 pushes + 500 tokens / 5 + 10 creates
 * + 7 deletes + 50 forks + (5,000 content reads + 100 tree listings + 200
 * logs) / 100 = 860 (refs are free). A month: 25,800; less the 10,000
 * included, 15,800 at $0.15 per 1,000 = $2.37.
 */
const FIXTURE_ROWS = [
  { kind: "upload-pack", outcome: "ok", n: 590 },
  { kind: "upload-pack", outcome: "error", n: 10 },
  { kind: "receive-pack", outcome: "ok", n: 40 },
  { kind: "token-mint", outcome: "ok", n: 500 },
  { kind: "repo-create", outcome: "ok", n: 10 },
  { kind: "repo-delete", outcome: "ok", n: 7 },
  { kind: "fork", outcome: "ok", n: 50 },
  { kind: "content-read", outcome: "ok", n: 5000 },
  { kind: "list-refs", outcome: "ok", n: 900 },
  { kind: "tree-listing", outcome: "ok", n: 100 },
  { kind: "log", outcome: "ok", n: 200 },
  // Rows the reader drops: an unknown kind and a bad count.
  { kind: "secret-project", outcome: "ok", n: 5 },
  { kind: "log", outcome: "ok", n: "x" },
];

function sqlFetcher(rows: unknown[] = FIXTURE_ROWS) {
  return vi.fn(async () => Response.json({ data: rows })) as unknown as typeof fetch & {
    mock: { calls: Array<[string, RequestInit]> };
  };
}

describe("the daily Artifacts operations report (SI-357)", () => {
  it("projects a month from the day's billed operations", () => {
    expect(projectArtifactsMonthlyUsd(860)).toBeCloseTo(2.37, 10);
    // Under the included 10,000 a month: nothing.
    expect(projectArtifactsMonthlyUsd(300)).toBe(0);
    expect(projectArtifactsMonthlyUsd(-5)).toBe(0);
    expect(ARTIFACTS_OP_WEIGHTS["content-read"] * 100).toBe(1);
  });

  it("reads the day's counts per kind for its own environment", async () => {
    const fetcher = sqlFetcher();
    const read = await artifactsOpCounts(
      { accountId: "acct", apiToken: "token", environment: "production" },
      fetcher,
    );
    expect(read.ok).toBe(true);
    const counts = read.ok ? read.counts : [];
    expect(counts.find((c) => c.kind === "upload-pack")).toEqual({
      kind: "upload-pack",
      calls: 600,
      errors: 10,
      billed: 600,
    });
    expect(counts.find((c) => c.kind === "token-mint")?.billed).toBeCloseTo(100, 6);
    expect(counts.reduce((sum, c) => sum + c.billed, 0)).toBeCloseTo(860, 6);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toContain("/accounts/acct/analytics_engine/sql");
    expect(String(init?.body)).toContain(`FROM ${ARTIFACTS_OP_DATASET}`);
    expect(String(init?.body)).toContain(`index1 = '${ARTIFACTS_OP_INDEX}'`);
    expect(String(init?.body)).toContain("blob3 = 'production'");
  });

  it("reports the fixture day with its projection and assumptions", async () => {
    const read = await readArtifactsOps(
      {
        CLOUDFLARE_ACCOUNT_ID: "acct",
        REVIEW_RECONCILE_API_TOKEN: "token",
        STRATUM_ENVIRONMENT: "production",
      },
      sqlFetcher(),
    );
    const report = artifactsOpsReport(read.counts, read.why);
    expect(report).toBe(
      [
        "Artifacts operations (last 24 hours)",
        "- content-read: 5,000 calls, 50 billed",
        "- fork: 50 calls, 50 billed",
        "- list-refs: 900 calls, 0 billed",
        "- log: 200 calls, 2 billed",
        "- receive-pack: 40 calls, 40 billed",
        "- repo-create: 10 calls, 10 billed",
        "- repo-delete: 7 calls, 7 billed",
        "- token-mint: 500 calls, 100 billed",
        "- tree-listing: 100 calls, 1 billed",
        "- upload-pack: 600 calls (10 failed), 600 billed",
        "- Total: 7,407 calls, 860 billed operations",
        "- 30-day projection: $2.37 (860 x 30 = 25,800 billed operations a month)",
        "- Assumptions: 10,000 operations included per month; then $0.15 per 1,000; reads of files, trees, commits and logs count 1/100; token create and revoke count 1/5; listRefs counts 0 (not on the pricing page); creates, forks, deletes, pulls and pushes count 1; failed calls are counted as billed",
      ].join("\n"),
    );
  });

  it("says skipped when unconfigured and unknown when the read fails, never alerting", async () => {
    const skipped = await readArtifactsOps({ STRATUM_ENVIRONMENT: "production" }, sqlFetcher());
    expect(skipped).toEqual({
      counts: null,
      why: "skipped, not configured: CLOUDFLARE_ACCOUNT_ID, REVIEW_RECONCILE_API_TOKEN unset",
    });
    expect(artifactsOpsReport(skipped.counts, skipped.why)).toBe(
      `${ARTIFACTS_OPS_HEADING}\n- skipped, not configured: CLOUDFLARE_ACCOUNT_ID, REVIEW_RECONCILE_API_TOKEN unset`,
    );

    const failing = vi.fn(
      async () => new Response("no", { status: 500 }),
    ) as unknown as typeof fetch;
    const unknown = await readArtifactsOps(
      {
        CLOUDFLARE_ACCOUNT_ID: "acct",
        REVIEW_RECONCILE_API_TOKEN: "token",
        STRATUM_ENVIRONMENT: "production",
      },
      failing,
    );
    expect(unknown).toEqual({
      counts: null,
      why: "unknown, analytics API answered HTTP 500",
      unknown: true,
    });

    const empty: ArtifactsOpCount[] = [];
    expect(artifactsOpsReport(empty)).toContain("- no operations counted");
    expect(artifactsOpsReport(empty)).toContain("- 30-day projection: $0.00");
  });

  it("refuses an environment name it cannot put in the query", async () => {
    const fetcher = sqlFetcher();
    expect(
      await artifactsOpCounts(
        { accountId: "a", apiToken: "t", environment: "prod' OR 1=1 --" },
        fetcher,
      ),
    ).toEqual({ ok: false, why: "the environment name is not one the query can use" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
