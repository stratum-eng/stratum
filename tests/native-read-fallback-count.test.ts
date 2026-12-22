import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countNativeReadFallbacks,
  NATIVE_FALLBACK_ALERT_SHARE,
  NATIVE_FALLBACK_MIN_READS,
} from "../src/services/evaluation-health";
import {
  fallbackReason,
  NATIVE_READ_DATASET,
  NATIVE_READ_INDEX,
  nativeReadCounts,
  recordNativeRead,
  setNativeReadSink,
} from "../src/storage/native-read-meter";
import { readNatively, withNativeRepo } from "../src/storage/native-reads";
import type { ArtifactsNamespace, ArtifactsRepo, Env } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/app.git";

function makeDataset() {
  return { writeDataPoint: vi.fn() };
}

/** A binding whose repo answers `info()` with `REMOTE`. */
function makeArtifacts(): ArtifactsNamespace {
  const repo = { info: vi.fn(async () => ({ remote: REMOTE })) } as unknown as ArtifactsRepo;
  return { get: vi.fn(async () => repo) } as unknown as ArtifactsNamespace;
}

afterEach(() => {
  setNativeReadSink(undefined, undefined);
  vi.clearAllMocks();
});

describe("counting native reads (SI-257)", () => {
  it("records one fallback point with the helper and the reason", async () => {
    const dataset = makeDataset();
    setNativeReadSink(dataset, "production");
    const result = await readNatively("diff", makeArtifacts(), REMOTE, logger, async () => {
      throw new Error("object abc123 not found");
    });
    expect(result.success).toBe(false);
    expect(dataset.writeDataPoint).toHaveBeenCalledTimes(1);
    expect(dataset.writeDataPoint).toHaveBeenCalledWith({
      indexes: [NATIVE_READ_INDEX],
      blobs: ["diff", "fallback", "not_found", "production"],
      doubles: [1],
    });
  });

  it("records a native read as native, with no fallback point", async () => {
    const dataset = makeDataset();
    setNativeReadSink(dataset, "staging");
    const result = await readNatively(
      "files-at-branch",
      makeArtifacts(),
      REMOTE,
      logger,
      async () => 1,
    );
    expect(result).toEqual({ success: true, data: 1 });
    expect(dataset.writeDataPoint).toHaveBeenCalledTimes(1);
    expect(dataset.writeDataPoint.mock.calls[0]?.[0].blobs).toEqual([
      "files-at-branch",
      "native",
      "",
      "staging",
    ]);
  });

  it("counts a read through withNativeRepo as other", async () => {
    const dataset = makeDataset();
    setNativeReadSink(dataset, "production");
    await withNativeRepo(makeArtifacts(), REMOTE, logger, async () => 1);
    expect(dataset.writeDataPoint.mock.calls[0]?.[0].blobs?.[0]).toBe("other");
  });

  it("writes nothing with no dataset bound, and never lets a write fail the read", async () => {
    recordNativeRead("diff", "native");
    const throwing = {
      writeDataPoint: vi.fn(() => {
        throw new Error("over the limit");
      }),
    };
    setNativeReadSink(throwing, "production");
    const result = await readNatively("diff", makeArtifacts(), REMOTE, logger, async () => 2);
    expect(result).toEqual({ success: true, data: 2 });
  });

  it("names the reason from the error", () => {
    expect(fallbackReason("no commits on main")).toBe("not_found");
    expect(fallbackReason("root tree abc is missing")).toBe("not_found");
    expect(fallbackReason("native diff budget exceeded")).toBe("timeout");
    expect(fallbackReason("The operation was aborted")).toBe("timeout");
    expect(fallbackReason("repo.readTree is not a function")).toBe("unsupported");
    expect(fallbackReason("internal error")).toBe("read_error");
  });
});

/** A fetch that answers the SQL API with `rows`, and records what it was sent. */
function sqlApi(rows: unknown[], status = 200) {
  return vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ data: rows }), { status }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("reading the counts back", () => {
  const opts = { accountId: "acct_1", apiToken: "token", environment: "production" };

  it("asks the SQL API for this environment's last day and sums per helper", async () => {
    const fetcher = sqlApi([
      { helper: "diff", outcome: "native", reason: "", n: 90 },
      { helper: "diff", outcome: "fallback", reason: "not_found", n: 6 },
      { helper: "diff", outcome: "fallback", reason: "timeout", n: 4 },
      { helper: "tip-date", outcome: "native", reason: "", n: "12" },
      { helper: "<bad>", outcome: "native", reason: "", n: 5 },
    ]);
    const read = await nativeReadCounts(opts, fetcher);
    expect(read).toEqual({
      ok: true,
      counts: [
        { helper: "diff", reads: 100, fallbacks: 10, reasons: { not_found: 6, timeout: 4 } },
        { helper: "tip-date", reads: 12, fallbacks: 0, reasons: {} },
      ],
    });
    const [url, init] = vi.mocked(fetcher).mock.calls[0] ?? [];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct_1/analytics_engine/sql");
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
      "Bearer token",
    );
    expect(init?.body).toContain(`FROM ${NATIVE_READ_DATASET}`);
    expect(init?.body).toContain("blob4 = 'production'");
    expect(init?.body).toContain("INTERVAL '1' DAY");
  });

  it("refuses an environment name it cannot put in the query", async () => {
    const fetcher = sqlApi([]);
    const read = await nativeReadCounts({ ...opts, environment: "prod' OR '1'='1" }, fetcher);
    expect(read.ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("says why when the API fails", async () => {
    expect(await nativeReadCounts(opts, sqlApi([], 403))).toEqual({
      ok: false,
      why: "analytics API answered HTTP 403",
    });
  });
});

describe("the health check's native read finding", () => {
  const env: Partial<Env> = {
    CLOUDFLARE_ACCOUNT_ID: "acct_1",
    REVIEW_RECONCILE_API_TOKEN: "token",
    STRATUM_ENVIRONMENT: "production",
  };
  const rows = (helper: string, reads: number, fallbacks: number) => [
    { helper, outcome: "native", reason: "", n: reads - fallbacks },
    { helper, outcome: "fallback", reason: "read_error", n: fallbacks },
  ];

  it("reports per-helper counts and finds nothing at or under a fifth", async () => {
    const reads = 100;
    const result = await countNativeReadFallbacks(
      env,
      sqlApi([
        ...rows("diff", reads, reads * NATIVE_FALLBACK_ALERT_SHARE),
        ...rows("tip-date", 40, 1),
      ]),
    );
    expect(result.findings).toEqual([]);
    expect(result.counts).toEqual([
      { helper: "diff", reads: 100, fallbacks: 20, reasons: { read_error: 20 } },
      { helper: "tip-date", reads: 40, fallbacks: 1, reasons: { read_error: 1 } },
    ]);
  });

  it("finds a helper that falls back on more than a fifth of its reads", async () => {
    const result = await countNativeReadFallbacks(env, sqlApi(rows("review-file", 50, 11)));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toContain("`review-file`");
    expect(result.findings[0]).toContain("11 of 50 reads");
    expect(result.findings[0]).toContain("22%: 11 read error");
  });

  it("does not judge a helper on too few reads", async () => {
    const result = await countNativeReadFallbacks(
      env,
      sqlApi(rows("tag-details", NATIVE_FALLBACK_MIN_READS - 1, NATIVE_FALLBACK_MIN_READS - 1)),
    );
    expect(result.findings).toEqual([]);
  });

  it("marks counts it was configured to read but could not as unknown", async () => {
    const result = await countNativeReadFallbacks(env, sqlApi([], 500));
    expect(result).toEqual({
      findings: [],
      counts: null,
      why: "analytics API answered HTTP 500",
      unknown: true,
    });
  });

  it("says what is missing when it cannot read the counts", async () => {
    const fetcher = sqlApi([]);
    const result = await countNativeReadFallbacks({ STRATUM_ENVIRONMENT: "production" }, fetcher);
    expect(result).toEqual({
      findings: [],
      counts: null,
      why: "not configured: CLOUDFLARE_ACCOUNT_ID, REVIEW_RECONCILE_API_TOKEN unset",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
