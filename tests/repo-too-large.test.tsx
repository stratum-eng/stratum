import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env, ProjectEntry } from "../src/types";
import { RepoPage } from "../src/ui/pages/repo";
import { AppError } from "../src/utils/errors";

vi.mock("../src/middleware/rate-limit", () => ({
  rateLimitMiddleware: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  checkImportRateLimit: vi.fn(async () => ({ allowed: true })),
  recordImportAttempt: vi.fn(),
  importRateLimitMiddleware: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  releaseImportLock: vi.fn(),
}));

vi.mock("../src/middleware/analytics", () => ({
  analyticsMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
}));

vi.mock("../src/storage/git-ops", () => ({
  freshRepoToken: vi.fn(async () => ({ success: true, data: "mock-read-token" })),
  listRepoBranches: vi.fn(async () => ({
    success: true,
    data: { branches: [{ name: "main", oid: "abc1234" }], truncated: false, totalBranchCount: 1 },
  })),
  resolveBranchRef: vi.fn(async () => ({ success: true, data: { name: "main", oid: "abc1234" } })),
}));

// No stored snapshot: SI-349 leaves none for a tree too large to list, so the
// page goes on to read the repository live.
vi.mock("../src/storage/repo-snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/repo-snapshot")>();
  return { ...actual, readRepoSnapshot: vi.fn(async () => ({ success: true, data: null })) };
});

const mockLoadView = vi.fn();
vi.mock("../src/storage/artifacts-reads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/artifacts-reads")>();
  return { ...actual, loadRepoViewPreferNative: (...args: unknown[]) => mockLoadView(...args) };
});

function makeKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix?: string } = {}) => ({
      keys: [...store.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
      cursor: "",
    }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function makeEnv(kv: KVNamespace): Env {
  return {
    ARTIFACTS: { create: vi.fn(), get: vi.fn(), delete: vi.fn(), list: vi.fn(), import: vi.fn() },
    STATE: kv,
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        run: vi.fn().mockResolvedValue({ success: true, results: [], meta: {} }),
        all: vi.fn().mockResolvedValue({ results: [] }),
        first: vi.fn().mockResolvedValue(null),
      })),
    },
    IMPORT_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
  } as unknown as Env;
}

const stored: ProjectEntry = {
  id: "proj-001",
  name: "monorepo",
  slug: "monorepo",
  namespace: "@owner",
  ownerId: "user_owner",
  ownerType: "user",
  remote: "https://artifacts.example.com/repos/owner-monorepo",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "public",
};

async function getPage(path: string): Promise<string> {
  const kv = makeKV();
  await kv.put(`project:${stored.namespace}:${stored.slug}`, JSON.stringify(stored));
  await kv.put(`project:${stored.name}`, JSON.stringify(stored));
  const res = await app.fetch(new Request(`http://localhost${path}`), makeEnv(kv));
  expect(res.status).toBe(200);
  return res.text();
}

const project = {
  name: "monorepo",
  namespace: "@ada",
  slug: "monorepo",
  remote: "https://artifacts.test/monorepo.git",
  createdAt: "2026-12-01T00:00:00Z",
};

const baseProps = {
  project,
  files: [] as string[],
  log: [],
  readme: null,
  user: null,
  importProgress: null,
  syncStatus: null,
  nonce: "n",
};

const CLONE = "git clone https://app.test/@ada/monorepo.git";

describe("Project page: repository too large to list (SI-358)", () => {
  it("says so plainly and offers the clone command", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        filesUnavailable
        treeTooLarge
        cloneUrl="https://app.test/@ada/monorepo.git"
      />,
    );
    expect(html).toContain("too large for Stratum to list in the browser (over 200,000 files and");
    expect(html).toContain("Changes, reviews and merges still work");
    expect(html).toContain(CLONE);
    expect(html).not.toContain("No commits yet");
    expect(html).not.toContain("<h2>Files</h2>");
  });

  it("shows nothing about it for a repository that listed fine", () => {
    const html = renderToString(
      <RepoPage {...baseProps} files={["README.md"]} cloneUrl="https://app.test/x.git" />,
    );
    expect(html).not.toContain("over 200,000");
    expect(html).not.toContain("git clone");
    expect(html).toContain("<h2>Files</h2>");
  });

  it("shows nothing about it when the listing failed for another reason", () => {
    const html = renderToString(<RepoPage {...baseProps} filesUnavailable />);
    expect(html).not.toContain("over 200,000");
  });
});

describe("Project page routes: repository too large to list (SI-358)", () => {
  beforeEach(() => {
    mockLoadView.mockReset();
  });

  it.each(["/@owner/monorepo", "/p/monorepo"])(
    "%s shows the notice and the clone command when the listing is past the cap",
    async (path) => {
      mockLoadView.mockResolvedValue({
        success: false,
        error: new AppError("tree too large to list", "ARTIFACTS_TREE_TOO_LARGE", 413),
      });
      const html = await getPage(path);
      expect(html).toContain("over 200,000");
      expect(html).toContain("git clone http://localhost/@owner/monorepo.git");
    },
  );

  it("shows no notice when the listing worked", async () => {
    mockLoadView.mockResolvedValue({
      success: true,
      data: { headSha: "abc1234", files: ["a.ts"], commits: [], readme: null, complete: true },
    });
    expect(await getPage("/@owner/monorepo")).not.toContain("over 200,000");
  });

  it("shows no notice when the read failed for another reason", async () => {
    mockLoadView.mockResolvedValue({
      success: false,
      error: new AppError("read failed", "ARTIFACTS_READ_FAILED", 502),
    });
    expect(await getPage("/@owner/monorepo")).not.toContain("over 200,000");
  });
});
