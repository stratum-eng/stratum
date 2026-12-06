/**
 * SI-48: before an import starts, the repository is checked against the
 * Cloudflare Artifacts limits (1 GB per repository, 32 MiB per file) from
 * GitHub's API, and a person sees a plain result instead of a failed import.
 *
 * The judgement itself is a pure function, tested branch by branch. The route
 * is driven through the whole Worker against real SQLite and the real import
 * lock, with GitHub's API stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import {
  ARTIFACTS_FILE_LIMIT_BYTES,
  ARTIFACTS_REPO_LIMIT_BYTES,
  MAX_NAMED_FILES,
  assessImportSize,
  describeImportSizeCheck,
  formatFileBytes,
  formatRepoBytes,
  inspectImportSource,
} from "../src/services/import-size-check";
import { githubProvider } from "../src/storage/git-providers";
import type { TreeSizes } from "../src/storage/git-providers";
import { getProjectByPath } from "../src/storage/state";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const MiB = 1024 * 1024;
const GB = 1_000_000_000;

function tip(overrides: Partial<TreeSizes> = {}): TreeSizes {
  return { totalBytes: 5 * MiB, fileCount: 120, truncated: false, largeFiles: [], ...overrides };
}

describe("formatting sizes", () => {
  it("states repository sizes in decimal units, as the 1 GB limit is", () => {
    expect(formatRepoBytes(1_400_000_000)).toBe("1.4 GB");
    expect(formatRepoBytes(GB)).toBe("1 GB");
    expect(formatRepoBytes(12_000_000_000)).toBe("12 GB");
    expect(formatRepoBytes(850_000_000)).toBe("850 MB");
    expect(formatRepoBytes(12_400)).toBe("12 KB");
    expect(formatRepoBytes(10)).toBe("1 KB");
  });

  it("states file sizes in MiB, as the 32 MiB limit is", () => {
    expect(formatFileBytes(ARTIFACTS_FILE_LIMIT_BYTES)).toBe("32 MiB");
    expect(formatFileBytes(48 * MiB)).toBe("48 MiB");
    expect(formatFileBytes(1.5 * MiB)).toBe("1.5 MiB");
  });

  it("never shows a size just over a limit as the limit itself", () => {
    expect(formatFileBytes(32 * MiB + 10 * 1024)).toBe("32.1 MiB");
    expect(formatRepoBytes(1_020_000_000)).toBe("1.1 GB");
  });
});

describe("assessImportSize", () => {
  it("says it fits when the history and every file are under the limits", () => {
    const check = assessImportSize({ historyBytes: 300_000_000, tip: tip() }, 0);
    expect(check.verdict).toBe("fits");
    expect(check.summary).toBe(
      "This repository fits: it is about 300 MB of the 1 GB limit, and no file is over 32 MiB.",
    );
    expect(check.problems).toEqual([]);
    expect(check.remedies).toEqual([]);
  });

  it("says a shallow import is under the limit without quoting the whole history", () => {
    const check = assessImportSize({ historyBytes: 300_000_000, tip: tip() }, 10);
    expect(check.verdict).toBe("fits");
    expect(check.summary).toBe(
      "This repository fits: it is under the 1 GB limit, and no file is over 32 MiB.",
    );
  });

  it("says what it could check when only one of the facts is known", () => {
    expect(assessImportSize({ historyBytes: 1_000_000 }, 10).summary).toBe(
      "This repository fits: it is under the 1 GB limit.",
    );
    expect(assessImportSize({ tip: tip() }, 10).summary).toBe(
      "This repository fits: no file is over 32 MiB.",
    );
  });

  it("is unchecked, not refused, when the provider told us nothing", () => {
    const check = assessImportSize({}, 10);
    expect(check.verdict).toBe("unchecked");
    expect(check.problems).toEqual([]);
  });

  it("refuses a file over 32 MiB, naming it and what to do", () => {
    const check = assessImportSize(
      {
        historyBytes: 90_000_000,
        tip: tip({ largeFiles: [{ path: "assets/demo.mp4", bytes: 48 * MiB }] }),
      },
      10,
    );
    expect(check.verdict).toBe("too_big");
    expect(check.summary).toBe("This repository is too big to import into Stratum.");
    expect(check.problems).toEqual([
      "One file is over the 32 MiB limit for a single file: assets/demo.mp4 (48 MiB).",
    ]);
    expect(check.remedies[0]).toBe(
      "Remove that file from the branch, or move it to Git LFS or a release download, then import again.",
    );
    expect(check.oversizedFiles).toEqual([{ path: "assets/demo.mp4", bytes: 48 * MiB }]);
  });

  it("counts the oversized files it does not name", () => {
    const largeFiles = Array.from({ length: MAX_NAMED_FILES + 2 }, (_, i) => ({
      path: `blobs/${i}.bin`,
      bytes: 40 * MiB,
    }));
    const check = assessImportSize({ tip: tip({ largeFiles }) }, 10);
    expect(check.problems[0]).toMatch(/^12 files are over the 32 MiB limit/);
    expect(check.problems[0]).toMatch(/blobs\/9\.bin \(40 MiB\) and 2 more\.$/);
    expect(check.remedies[0]).toMatch(/^Remove those files/);
  });

  it("ignores a file at exactly 32 MiB, which Artifacts accepts", () => {
    const check = assessImportSize(
      { tip: tip({ largeFiles: [{ path: "a.bin", bytes: ARTIFACTS_FILE_LIMIT_BYTES }] }) },
      10,
    );
    expect(check.verdict).toBe("fits");
  });

  it("refuses a full-history import over 1 GB and suggests recent history", () => {
    const check = assessImportSize({ historyBytes: 1_400_000_000, tip: tip() }, 0);
    expect(check.verdict).toBe("too_big");
    expect(check.problems).toEqual([
      "With its full history it is about 1.4 GB, and a Stratum repository holds at most 1 GB.",
    ]);
    expect(check.remedies[0]).toMatch(/^Import recent history only/);
  });

  it("warns on a full-history import at 80% of the limit or more", () => {
    const check = assessImportSize({ historyBytes: 850_000_000, tip: tip() }, 0);
    expect(check.verdict).toBe("warn");
    expect(check.summary).toBe("This repository might not fit in Stratum.");
    expect(check.problems[0]).toMatch(/about 850 MB, close to the 1 GB/);
  });

  it("lets a shallow import of a big history through when its files are small, saying only what was measured", () => {
    const check = assessImportSize(
      { historyBytes: 3 * GB, tip: tip({ totalBytes: 200_000_000 }) },
      10,
    );
    expect(check.verdict).toBe("fits");
    expect(check.summary).toBe(
      "This repository fits: its latest files add up to about 200 MB, and only the latest 10 commits are imported, so it should be under the 1 GB limit, and no file is over 32 MiB.",
    );
  });

  it("warns on a shallow import of a big history when the files alone are large", () => {
    const check = assessImportSize(
      { historyBytes: 3 * GB, tip: tip({ totalBytes: 900_000_000 }) },
      10,
    );
    expect(check.verdict).toBe("warn");
    expect(check.problems[0]).toMatch(
      /about 3 GB, over the 1 GB .* Only the latest 10 commits are imported/,
    );
  });

  it("warns on a shallow import of a big history when the files couldn't be listed", () => {
    expect(assessImportSize({ historyBytes: 3 * GB }, 1).problems[0]).toMatch(
      /Only the latest 1 commit is imported/,
    );
  });

  it("warns when GitHub stopped listing files, without repeating the same advice", () => {
    const check = assessImportSize(
      { historyBytes: 3 * GB, tip: tip({ truncated: true, fileCount: 100_000 }) },
      10,
    );
    expect(check.verdict).toBe("warn");
    expect(check.problems).toHaveLength(2);
    expect(check.problems[1]).toMatch(/more files than GitHub lists at once \(over 100,000\)/);
    expect(new Set(check.remedies).size).toBe(check.remedies.length);
  });

  it("refuses rather than warns when both a refusal and a warning apply", () => {
    const check = assessImportSize(
      {
        historyBytes: 3 * GB,
        tip: tip({ truncated: true, largeFiles: [{ path: "a.bin", bytes: 64 * MiB }] }),
      },
      10,
    );
    expect(check.verdict).toBe("too_big");
    expect(check.problems).toHaveLength(1);
  });

  it("describes the whole result in one message for API callers", () => {
    const check = assessImportSize({ historyBytes: 1_400_000_000 }, 0);
    expect(describeImportSizeCheck(check)).toBe(
      [check.summary, ...check.problems, ...check.remedies].join(" "),
    );
    expect(ARTIFACTS_REPO_LIMIT_BYTES).toBe(GB);
  });
});

// ----------------------------------------------------------------------------
// GitHub's API, stubbed
// ----------------------------------------------------------------------------

interface FakeRepo {
  defaultBranch?: string;
  /** GitHub reports KiB. */
  sizeKb?: number;
  files?: Array<{ path: string; size: number }>;
  truncated?: boolean;
  metadataStatus?: number;
  treeStatus?: number;
}

let calls: string[];

function stubGitHub(repo: FakeRepo): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (/\/git\/trees\//.test(url)) {
        if (repo.treeStatus) return new Response("nope", { status: repo.treeStatus });
        return Response.json({
          sha: "abc",
          truncated: repo.truncated ?? false,
          tree: [
            { path: "src", type: "tree", sha: "t1" },
            ...(repo.files ?? [{ path: "README.md", size: 1200 }]).map((f) => ({
              ...f,
              type: "blob",
              sha: "b",
            })),
            { path: "vendor/lib", type: "commit", sha: "c1" },
          ],
        });
      }
      if (repo.metadataStatus) return new Response("nope", { status: repo.metadataStatus });
      return Response.json({
        name: "repo",
        full_name: "owner/repo",
        description: null,
        private: false,
        default_branch: repo.defaultBranch ?? "main",
        clone_url: "https://github.com/owner/repo.git",
        ssh_url: "git@github.com:owner/repo.git",
        html_url: "https://github.com/owner/repo",
        stargazers_count: 0,
        forks_count: 0,
        updated_at: "2026-12-01T00:00:00Z",
        size: repo.sizeKb ?? 2048,
      });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("githubProvider.getTreeSizes", () => {
  it("sums the blobs and keeps only those at or over the threshold, largest first", async () => {
    stubGitHub({
      files: [
        { path: "small.txt", size: 10 },
        { path: "big.bin", size: 40 * MiB },
        { path: "bigger.bin", size: 50 * MiB },
      ],
    });
    const result = await githubProvider.getTreeSizes(
      "owner",
      "repo",
      "feat/x",
      32 * MiB,
      undefined,
      logger,
    );
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      totalBytes: 10 + 90 * MiB,
      fileCount: 3,
      truncated: false,
      largeFiles: [
        { path: "bigger.bin", bytes: 50 * MiB },
        { path: "big.bin", bytes: 40 * MiB },
      ],
    });
    expect(calls[0]).toBe("https://api.github.com/repos/owner/repo/git/trees/feat%2Fx?recursive=1");
  });

  it("reports GitHub's truncation", async () => {
    stubGitHub({ truncated: true });
    const result = await githubProvider.getTreeSizes("o", "r", "main", MiB, undefined, logger);
    expect(result.data?.truncated).toBe(true);
  });

  it("fails on an error status, an unexpected shape or a network error", async () => {
    stubGitHub({ treeStatus: 404 });
    expect(
      (await githubProvider.getTreeSizes("o", "r", "main", MiB, undefined, logger)).success,
    ).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ message: "hi" })),
    );
    const shape = await githubProvider.getTreeSizes("o", "r", "main", MiB, undefined, logger);
    expect(shape.success).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const down = await githubProvider.getTreeSizes("o", "r", "main", MiB, undefined, logger);
    expect(down).toMatchObject({ success: false, error: "network down" });
  });
});

describe("inspectImportSource", () => {
  const URL_ = "https://github.com/owner/repo";

  it("uses the provider's default branch and reports the size", async () => {
    stubGitHub({ defaultBranch: "trunk", sizeKb: 1024 });
    const result = await inspectImportSource(URL_, undefined, 10, {}, logger);
    expect(result.branch).toBe("trunk");
    expect(result.sizeCheck).toMatchObject({ verdict: "fits", historyBytes: 1024 * 1024 });
    expect(calls.some((u) => u.includes("/git/trees/trunk"))).toBe(true);
  });

  it("keeps a requested branch and checks that branch's files", async () => {
    stubGitHub({ defaultBranch: "trunk", files: [{ path: "x.iso", size: 700 * MiB }] });
    const result = await inspectImportSource(URL_, "release", 10, {}, logger);
    expect(result.branch).toBe("release");
    expect(result.sizeCheck.verdict).toBe("too_big");
    expect(calls.some((u) => u.includes("/git/trees/release"))).toBe(true);
  });

  it("fails open to main and an unchecked result when GitHub can't be asked", async () => {
    stubGitHub({ metadataStatus: 429, treeStatus: 429 });
    const result = await inspectImportSource(URL_, undefined, 10, {}, logger);
    expect(result.branch).toBe("main");
    expect(result.sizeCheck.verdict).toBe("unchecked");
  });

  it("still checks the files when only the metadata lookup fails", async () => {
    stubGitHub({ metadataStatus: 500, files: [{ path: "a.bin", size: 33 * MiB }] });
    const result = await inspectImportSource(URL_, undefined, 10, {}, logger);
    expect(result.sizeCheck.verdict).toBe("too_big");
  });

  it("does not call the network for a URL it doesn't recognise", async () => {
    stubGitHub({});
    const result = await inspectImportSource("https://example.com/a/b", undefined, 10, {}, logger);
    expect(result).toMatchObject({ branch: "main", sizeCheck: { verdict: "unchecked" } });
    expect(calls).toEqual([]);
  });

  it("checks only the history size for a provider with no file listing", async () => {
    stubGitHub({});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return Response.json({
          path_with_namespace: "g/p",
          name: "p",
          visibility: "public",
          default_branch: "main",
          http_url_to_repo: "https://gitlab.com/g/p.git",
          web_url: "https://gitlab.com/g/p",
          statistics: { repository_size: 2_000_000_000 },
        });
      }),
    );
    const result = await inspectImportSource("https://gitlab.com/g/p", undefined, 0, {}, logger);
    expect(calls.some((u) => u.includes("/git/trees/"))).toBe(false);
    expect(result.sizeCheck.verdict).toBe("too_big");
  });
});

// ----------------------------------------------------------------------------
// The import route
// ----------------------------------------------------------------------------

const ORIGIN = "https://stratum.test";
// Not hex, so the secret scan does not take it for a real token.
const TOKEN = "stratum_user_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
const SOURCE = "https://github.com/owner/repo";

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let queued: Array<Record<string, unknown>>;

beforeEach(async () => {
  const made = makeSqliteD1();
  raw = made.raw;
  queued = [];
  env = {
    DB: made.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {
      create: async (name: string) => ({
        name,
        remote: `https://artifacts.test/${name}.git`,
        token: "tok",
      }),
      delete: async () => true,
    },
    IMPORT_QUEUE: {
      send: async (message: Record<string, unknown>) => {
        queued.push(message);
      },
    },
  } as unknown as Env;
  await made.db
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_ada", "ada@test", "ada", await hashToken(TOKEN))
    .run();
});

async function postJson(slug: string, body: Record<string, unknown>): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}/api/projects/@ada/${slug}/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );
}

async function postForm(slug: string, fields: Record<string, string>): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}/api/projects/@ada/${slug}/import`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html",
      },
      body: new URLSearchParams({ mode: "import", name: slug, ...fields }).toString(),
    }),
    env,
  );
}

function importJobCount(): number {
  return (raw.prepare("SELECT COUNT(*) AS n FROM import_jobs").get() as { n: number }).n;
}

describe("POST /api/projects/:namespace/:slug/import, size check (SI-48)", () => {
  it("imports a repository that fits, and says so in the response", async () => {
    stubGitHub({ sizeKb: 4096 });
    const res = await postJson("small", { url: SOURCE });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { sizeCheck: { verdict: string; summary: string } };
    expect(body.sizeCheck.verdict).toBe("fits");
    expect(queued).toHaveLength(1);
  });

  it("refuses an API import that is too big with 422, creating nothing, and frees the lock", async () => {
    stubGitHub({ files: [{ path: "assets/demo.mp4", size: 48 * MiB }] });
    const res = await postJson("big", { url: SOURCE });
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      code: string;
      sizeCheck: { verdict: string; oversizedFiles: unknown[] };
    };
    expect(body.code).toBe("IMPORT_TOO_LARGE");
    expect(body.error).toMatch(/^This repository is too big to import into Stratum\. One file/);
    expect(body.error).toContain("assets/demo.mp4 (48 MiB)");
    expect(body.sizeCheck.verdict).toBe("too_big");
    expect(importJobCount()).toBe(0);
    expect((await getProjectByPath(env.STATE, "@ada", "big", logger)).success).toBe(false);
    expect(queued).toHaveLength(0);

    // The refusal gave the per-project import lock back: a fixed retry is
    // checked again at once instead of being told an import is running.
    stubGitHub({});
    const retry = await postJson("big", { url: SOURCE });
    expect(retry.status).toBe(201);
  });

  it("lets an API import past a warning, with the warning in the response", async () => {
    stubGitHub({ sizeKb: Math.round(900_000_000 / 1024) });
    const res = await postJson("close", { url: SOURCE, depth: 0 });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { sizeCheck: { verdict: string } }).sizeCheck.verdict).toBe(
      "warn",
    );
  });

  it("imports when GitHub can't be asked", async () => {
    stubGitHub({ metadataStatus: 503, treeStatus: 503 });
    const res = await postJson("unknown", { url: SOURCE });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { sizeCheck: { verdict: string } }).sizeCheck.verdict).toBe(
      "unchecked",
    );
  });

  it("shows a refused form what is too big and what to do, keeping what was entered", async () => {
    stubGitHub({ files: [{ path: "assets/demo.mp4", size: 48 * MiB }] });
    const res = await postForm("big", { url: SOURCE, visibility: "public" });
    expect(res.status).toBe(422);
    const html = await res.text();
    expect(html).toContain('class="callout callout-danger"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Too big to import");
    expect(html).toContain("assets/demo.mp4 (48 MiB)");
    expect(html).toContain("What you can do");
    expect(html).toContain(`value="${SOURCE}"`);
    expect(html).toMatch(/<option value="public" selected/);
    // No way past a refusal.
    expect(html).not.toContain('name="size_ack"');
    expect(html).not.toContain("Import anyway");
    expect(importJobCount()).toBe(0);
  });

  it("stops a form once on a warning, then imports when it is resubmitted for the same URL", async () => {
    stubGitHub({ truncated: true });
    const first = await postForm("huge-tree", { url: SOURCE });
    expect(first.status).toBe(200);
    const html = await first.text();
    expect(html).toContain('class="callout callout-warning"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Check before importing");
    expect(html).toContain(`<input type="hidden" name="size_ack" value="${SOURCE}"`);
    expect(html).toContain("Import anyway");
    expect(importJobCount()).toBe(0);

    const second = await postForm("huge-tree", { url: SOURCE, size_ack: SOURCE });
    expect(second.status).toBe(302);
    expect(second.headers.get("Location")).toBe("/@ada/huge-tree?import=active");
    expect(queued).toHaveLength(1);
  });

  it("checks afresh when the acknowledged URL is not the one submitted", async () => {
    stubGitHub({ truncated: true });
    const res = await postForm("swapped", {
      url: SOURCE,
      size_ack: "https://github.com/owner/other",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check before importing");
    expect(importJobCount()).toBe(0);
  });
});
