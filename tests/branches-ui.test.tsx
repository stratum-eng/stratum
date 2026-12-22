import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import {
  freshRepoToken,
  listRepoBranches,
  loadRepoView,
  resolveBranchRef,
} from "../src/storage/git-ops";
import { readRepoSnapshot } from "../src/storage/repo-snapshot";
import type { Env, ProjectEntry } from "../src/types";
import { FileTree } from "../src/ui/components/file-tree";
import { getFileContent } from "../src/ui/file-content";
import { buildFileTree } from "../src/ui/file-tree";
import { BRANCH_MENU_LIMIT, BranchesPage, BranchSwitcher } from "../src/ui/pages/branches";
import { AppError } from "../src/utils/errors";
import { err } from "../src/utils/result";

// Ref-scoped browsing (#181, task 6): the branches page, the no-JS switcher, and
// `?ref=` on the repo and blob views. The git leg is mocked at the git-ops
// boundary — it has its own suite (tests/git-branches.test.ts).

const DEFAULT_TIP = "a".repeat(40);
const FEATURE_TIP = "b".repeat(40);

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "mock-token" })),
    listRepoBranches: vi.fn(async () => ({
      success: true,
      data: {
        branches: [
          { name: "main", oid: "a".repeat(40) },
          { name: "release/2.x", oid: "b".repeat(40) },
        ],
        truncated: false,
        totalBranchCount: 2,
      },
    })),
    resolveBranchRef: vi.fn(
      async (_remote: string, _token: string, _logger: unknown, name: string) => ({
        success: true,
        data: { name, oid: "b".repeat(40) },
      }),
    ),
    loadRepoView: vi.fn(async () => ({
      success: true,
      data: {
        headSha: "b".repeat(40),
        files: ["src/index.ts"],
        commits: [],
        readme: null,
        complete: true,
      },
    })),
  };
});

vi.mock("../src/storage/repo-snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/repo-snapshot")>();
  return {
    ...actual,
    readRepoSnapshot: vi.fn(async () => ({
      success: true,
      data: {
        v: 1 as const,
        files: ["SNAPSHOT_ONLY.md"],
        commits: [],
        readme: null,
        readmeTruncated: false,
        snapshotAt: "2026-01-01T00:00:00.000Z",
      },
    })),
  };
});

vi.mock("../src/ui/file-content", async (importActual) => {
  const actual = await importActual<typeof import("../src/ui/file-content")>();
  return {
    ...actual,
    getFileContent: vi.fn(async () => ({
      success: true,
      data: { kind: "content" as const, value: "console.log(1);\n" },
    })),
  };
});

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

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
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function makeEnv(): Env {
  return {
    ARTIFACTS: {} as Env["ARTIFACTS"],
    STATE: makeKV(),
    DB: {} as D1Database,
  } as Env;
}

async function seedProject(env: Env, overrides: Partial<ProjectEntry> = {}): Promise<ProjectEntry> {
  const project: ProjectEntry = {
    id: "proj_1",
    name: "repo",
    slug: "repo",
    namespace: "@owner",
    ownerId: "user_test",
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/@owner/repo.git",
    createdAt: new Date().toISOString(),
    visibility: "public",
    ...overrides,
  };
  await env.STATE.put(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));
  return project;
}

function req(path: string): Request {
  return new Request(`http://localhost${path}`);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("BranchesPage", () => {
  const project = { name: "repo", namespace: "@owner", slug: "repo" };

  it("renders every branch with its short tip sha, a browse link, and the default marked", () => {
    const html = renderToString(
      <BranchesPage
        project={project}
        branches={[
          { name: "main", oid: DEFAULT_TIP },
          { name: "release/2.x", oid: FEATURE_TIP },
        ]}
        defaultBranch="main"
        truncated={false}
        totalBranchCount={2}
      />,
    );

    expect(html).toContain("main");
    expect(html).toContain("release/2.x");
    expect(html).toContain(DEFAULT_TIP.slice(0, 7));
    expect(html).toContain(FEATURE_TIP.slice(0, 7));
    expect(html).toContain(">Default<");
    // The default branch keeps its bare URL; every other branch carries the ref.
    expect(html).toContain('href="/@owner/repo"');
    expect(html).toContain('href="/@owner/repo?ref=release%2F2.x"');
  });

  it("says so in place when the listing was truncated, never passing it off as complete", () => {
    const html = renderToString(
      <BranchesPage
        project={project}
        branches={[{ name: "main", oid: DEFAULT_TIP }]}
        defaultBranch="main"
        truncated={true}
        totalBranchCount={640}
      />,
    );

    expect(html).toContain("640");
    expect(html.toLowerCase()).toContain("not listed");
  });

  it("renders an empty state for a repo that advertises no branches", () => {
    const html = renderToString(
      <BranchesPage
        project={project}
        branches={[]}
        defaultBranch="main"
        truncated={false}
        totalBranchCount={0}
      />,
    );

    expect(html).toContain("No branches yet");
  });
});

describe("BranchSwitcher", () => {
  it("is a <details> menu of links to ?ref=, with the current branch checked and no script", () => {
    const html = renderToString(
      <BranchSwitcher
        action="/@owner/repo"
        branchNames={["main", "release/2.x"]}
        currentRef="release/2.x"
        defaultBranch="main"
      />,
    );

    // The shared menu component (DESIGN.md, "Pickers"), as on the Changes list.
    expect(html).toContain('<details class="menu ref-picker">');
    expect(html).toContain('<span class="ref-picker-current">release/2.x</span>');
    expect(html).toContain(
      '<a class="menu-item" href="/@owner/repo?ref=release%2F2.x" aria-current="true">release/2.x</a>',
    );
    // The default branch keeps its bare URL.
    expect(html).toContain('<a class="menu-item" href="/@owner/repo">main</a>');
    // A choice that navigates is a list of links, not a select plus a
    // "Switch" button (DESIGN.md, "Pickers"), and needs no client script.
    expect(html).not.toContain("<select");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Switch</button>");
    expect(html).not.toContain("<script");
  });

  it("renders nothing at all when no branches are known", () => {
    const html = renderToString(
      <BranchSwitcher action="/@owner/repo" branchNames={[]} currentRef="main" />,
    );

    expect(html).not.toContain("ref-picker");
  });

  it("keeps the branch on screen in the menu when a truncated listing omitted it", () => {
    const html = renderToString(
      <BranchSwitcher action="/@owner/repo" branchNames={["main"]} currentRef="zz-experiment" />,
    );

    expect(html).toContain('href="/@owner/repo?ref=zz-experiment" aria-current="true"');
  });

  it("lists ten branches and links the rest to the branches page", () => {
    const names = Array.from({ length: 15 }, (_, i) => `b${String(i).padStart(2, "0")}`);
    const html = renderToString(
      <BranchSwitcher
        action="/@owner/repo"
        branchNames={names}
        currentRef="b14"
        allBranchesHref="/@owner/repo/branches"
      />,
    );

    expect(html.match(/class="menu-item"/g)).toHaveLength(BRANCH_MENU_LIMIT);
    // The branch on screen stays listed even when it falls past the cap.
    expect(html).toContain('href="/@owner/repo?ref=b14" aria-current="true"');
    expect(html).not.toContain(">b09<");
    expect(html).toContain(
      '<a class="menu-footer" href="/@owner/repo/branches">View all branches</a>',
    );
  });

  it("offers no 'View all' link when every branch fits", () => {
    const html = renderToString(
      <BranchSwitcher
        action="/@owner/repo"
        branchNames={["main", "dev"]}
        currentRef="main"
        allBranchesHref="/@owner/repo/branches"
      />,
    );

    expect(html).not.toContain("View all branches");
  });
});

describe("FileTree ref threading", () => {
  const nodes = buildFileTree(["src/index.ts"]);

  it("carries the ref on every blob link when browsing a non-default branch", () => {
    const html = renderToString(
      <FileTree
        nodes={nodes}
        namespace="@owner"
        slug="repo"
        nonce="test-nonce"
        refName="release/2.x"
      />,
    );

    expect(html).toContain('href="/@owner/repo/blob/src/index.ts?ref=release%2F2.x"');
  });

  it("omits the parameter on the default branch so existing URLs are unchanged", () => {
    const html = renderToString(
      <FileTree nodes={nodes} namespace="@owner" slug="repo" nonce="test-nonce" />,
    );

    expect(html).toContain('href="/@owner/repo/blob/src/index.ts"');
    expect(html).not.toContain("?ref=");
  });
});

describe("UI GET /:namespace/:slug/branches", () => {
  it("renders the branch table with tips and the default marked", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo/branches"), env);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Branches");
    expect(html).toContain("release/2.x");
    expect(html).toContain(DEFAULT_TIP.slice(0, 7));
    expect(html).toContain(">Default<");
  });

  it("lists against the project's own default branch, not a hardcoded 'main'", async () => {
    const env = makeEnv();
    await seedProject(env, { sourceDefaultBranch: "trunk" });

    await app.fetch(req("/@owner/repo/branches"), env);

    // A token minter, not a token: the page reads refs with `listRefs` (SI-348).
    expect(vi.mocked(listRepoBranches)).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Function),
      expect.anything(),
      "trunk",
      undefined,
      { artifacts: env.ARTIFACTS },
    );
  });

  it("404s a missing project and a private one seen anonymously", async () => {
    const env = makeEnv();
    const missing = await app.fetch(req("/@owner/nope/branches"), env);
    expect(missing.status).toBe(404);

    await seedProject(env, { visibility: "private" });
    const hidden = await app.fetch(req("/@owner/repo/branches"), env);
    expect(hidden.status).toBe(404);
  });

  it("400s an invalid project path", async () => {
    const env = makeEnv();
    const res = await app.fetch(req("/@bad__ns!/repo/branches"), env);
    expect(res.status).toBe(400);
  });

  it("500s when the advertisement fails", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(listRepoBranches).mockResolvedValueOnce(
      err(new AppError("Failed to read remote refs", "EXTERNAL_SERVICE_ERROR", 502)),
    );

    const res = await app.fetch(req("/@owner/repo/branches"), env);

    expect(res.status).toBe(500);
    expect(await res.text()).toContain("Error loading branches");
  });
});

describe("UI GET /:namespace/:slug — ?ref=", () => {
  it("serves the KV snapshot on the default branch, as before", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo"), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("SNAPSHOT_ONLY.md");
    expect(vi.mocked(loadRepoView)).not.toHaveBeenCalled();
  });

  it("does no git work at all when the snapshot serves the default branch", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo"), env);
    expect(res.status).toBe(200);

    // This is the busiest page in the product and, on a snapshot hit, it made
    // zero git calls before multi-branch support. Minting a read token or
    // advertising refs for the switcher would add a fixed round trip to every
    // view for a control most readers never touch.
    expect(vi.mocked(freshRepoToken)).not.toHaveBeenCalled();
    expect(vi.mocked(listRepoBranches)).not.toHaveBeenCalled();
  });

  it("treats an empty ?ref= as unspecified rather than an invalid name", async () => {
    const env = makeEnv();
    await seedProject(env);

    // A GET form submitted with nothing chosen sends exactly this. Answering a
    // browser's own default submission with a 400 would be a worse contract
    // than reading it as "no preference" — which is what the API route does.
    const res = await app.fetch(req("/@owner/repo?ref="), env);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("SNAPSHOT_ONLY.md");
    expect(vi.mocked(resolveBranchRef)).not.toHaveBeenCalled();
  });

  it("bypasses the snapshot for a non-default ref and clones that branch instead", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo?ref=release/2.x"), env);

    expect(res.status).toBe(200);
    const html = await res.text();
    // The snapshot is keyed by project alone and only describes the default
    // branch, so it must not be read at all for another ref.
    expect(vi.mocked(readRepoSnapshot)).not.toHaveBeenCalled();
    expect(html).not.toContain("SNAPSHOT_ONLY.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledWith(
      expect.any(String),
      "mock-token",
      expect.anything(),
      "release/2.x",
    );
    // File links stay on the branch the reader chose.
    expect(html).toContain('href="/@owner/repo/blob/src/index.ts?ref=release%2F2.x"');
  });

  it("round-trips the percent-encoded ref its own links generate", async () => {
    const env = makeEnv();
    await seedProject(env);

    // The branches page and file tree emit `?ref=release%2F2.x`; hierarchical
    // branch names only work if that arrives back as a real slash.
    const res = await app.fetch(req("/@owner/repo?ref=release%2F2.x"), env);

    expect(res.status).toBe(200);
    expect(vi.mocked(resolveBranchRef)).toHaveBeenCalledWith(
      expect.any(String),
      "mock-token",
      expect.anything(),
      "release/2.x",
      undefined,
      { artifacts: env.ARTIFACTS },
    );
  });

  it("renders the switcher with the requested ref selected", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo?ref=release/2.x"), env);

    const html = await res.text();
    expect(html).toContain('<span class="ref-picker-current">release/2.x</span>');
    expect(html).toContain('href="/@owner/repo?ref=release%2F2.x" aria-current="true"');
  });

  it("404s an unknown ref, naming it, rather than falling back to the default", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(resolveBranchRef).mockResolvedValueOnce(err({ kind: "not-found", name: "nope" }));

    const res = await app.fetch(req("/@owner/repo?ref=nope"), env);

    expect(res.status).toBe(404);
    expect(await res.text()).toContain("nope");
    expect(vi.mocked(loadRepoView)).not.toHaveBeenCalled();
  });

  it("409s a ref that names both a branch and a tag, naming both namespaces", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(resolveBranchRef).mockResolvedValueOnce(err({ kind: "ambiguous", name: "v1" }));

    const res = await app.fetch(req("/@owner/repo?ref=v1"), env);

    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("refs/heads/v1");
    expect(html).toContain("refs/tags/v1");
  });

  it("400s an invalid ref name", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(resolveBranchRef).mockResolvedValueOnce(err({ kind: "invalid", name: "../etc" }));

    const res = await app.fetch(req("/@owner/repo?ref=../etc"), env);

    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Invalid branch name");
  });
});

describe("UI GET /:namespace/:slug/blob/* — ?ref=", () => {
  it("reads the file from the requested branch and keeps its links on it", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo/blob/src/index.ts?ref=release/2.x"), env);

    expect(res.status).toBe(200);
    expect(vi.mocked(getFileContent)).toHaveBeenCalledWith(
      expect.any(String),
      "mock-token",
      "src/index.ts",
      expect.anything(),
      "release/2.x",
      env.ARTIFACTS,
    );
    const html = await res.text();
    // The query string never leaks into the wildcard file path.
    expect(html).toContain('href="/@owner/repo?ref=release%2F2.x"');
    // Each branch in the menu reopens this same file on that branch.
    expect(html).toContain(
      'href="/@owner/repo/blob/src/index.ts?ref=release%2F2.x" aria-current="true"',
    );
  });

  it("reads the default branch when no ref is given", async () => {
    const env = makeEnv();
    await seedProject(env, { sourceDefaultBranch: "trunk" });

    const res = await app.fetch(req("/@owner/repo/blob/src/index.ts"), env);

    expect(res.status).toBe(200);
    expect(vi.mocked(getFileContent)).toHaveBeenCalledWith(
      expect.any(String),
      "mock-token",
      "src/index.ts",
      expect.anything(),
      "trunk",
      env.ARTIFACTS,
    );
    expect(vi.mocked(resolveBranchRef)).not.toHaveBeenCalled();
  });

  it("404s an unknown ref before reading any file", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(resolveBranchRef).mockResolvedValueOnce(err({ kind: "not-found", name: "nope" }));

    const res = await app.fetch(req("/@owner/repo/blob/src/index.ts?ref=nope"), env);

    expect(res.status).toBe(404);
    expect(await res.text()).toContain("nope");
    expect(vi.mocked(getFileContent)).not.toHaveBeenCalled();
  });
});

describe("RepoPage branches link", () => {
  it("offers the branches page beside Tags", async () => {
    const env = makeEnv();
    await seedProject(env);

    const res = await app.fetch(req("/@owner/repo"), env);

    const html = await res.text();
    expect(html).toContain('href="/@owner/repo/branches"');
    expect(html).toContain('href="/@owner/repo/tags"');
  });
});

describe("UI GET /:namespace/:slug — view cache on a snapshot miss", () => {
  // Production had no `repo_snapshot:` entries at all, so every overview fell
  // through to the clone path — three clones and ~24s of CPU per view. These
  // pin that a miss clones once, and that the view cache it fills is only ever
  // served for the exact commit it was read at.

  function missSnapshot(): void {
    vi.mocked(readRepoSnapshot).mockResolvedValue({ success: true, data: null });
  }

  function cloneReads(headSha: string, files: string[] = ["CLONED.md"]): void {
    vi.mocked(loadRepoView).mockResolvedValue({
      success: true,
      data: { headSha, files, commits: [], readme: null, complete: true },
    });
  }

  function advertise(mainTip: string): void {
    vi.mocked(listRepoBranches).mockResolvedValue({
      success: true,
      data: {
        branches: [
          { name: "main", oid: mainTip },
          { name: "release/2.x", oid: FEATURE_TIP },
        ],
        truncated: false,
        totalBranchCount: 2,
      },
    });
  }

  beforeEach(() => {
    vi.mocked(readRepoSnapshot).mockReset();
    vi.mocked(loadRepoView).mockReset();
    vi.mocked(listRepoBranches).mockReset();
    missSnapshot();
    advertise(DEFAULT_TIP);
    cloneReads(DEFAULT_TIP);
  });

  it("clones once, then serves the next view of the same commit from the cache", async () => {
    const env = makeEnv();
    await seedProject(env);

    const first = await app.fetch(req("/@owner/repo"), env);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("CLONED.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(1);

    const second = await app.fetch(req("/@owner/repo"), env);
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("CLONED.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(1);
  });

  it("re-reads the repository once the branch has moved", async () => {
    const env = makeEnv();
    await seedProject(env);
    await app.fetch(req("/@owner/repo"), env);

    const movedTip = "c".repeat(40);
    advertise(movedTip);
    cloneReads(movedTip, ["AFTER_MERGE.md"]);
    const res = await app.fetch(req("/@owner/repo"), env);

    const html = await res.text();
    expect(html).toContain("AFTER_MERGE.md");
    expect(html).not.toContain("CLONED.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  /** An execution context whose `waitUntil` work the test can wait for. */
  function backgroundCtx(): { ctx: ExecutionContext; settle: () => Promise<void> } {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    return {
      ctx,
      settle: async () => {
        await Promise.all(pending.splice(0));
      },
    };
  }

  it("serves the earlier view at once after a push, and catches it up in the background", async () => {
    const env = makeEnv();
    await seedProject(env);
    const bg = backgroundCtx();
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    const movedTip = "c".repeat(40);
    advertise(movedTip);
    cloneReads(movedTip, ["AFTER_PUSH.md"]);
    const behind = await app.fetch(req("/@owner/repo"), env, bg.ctx);

    // The reader is not made to wait for the clone: the cached page renders,
    // saying which commit it shows.
    const behindHtml = await behind.text();
    expect(behindHtml).toContain("CLONED.md");
    expect(behindHtml).toContain(`Showing commit <code>${DEFAULT_TIP.slice(0, 7)}</code>`);

    await bg.settle();
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);

    const caughtUp = await app.fetch(req("/@owner/repo"), env, bg.ctx);
    const caughtUpHtml = await caughtUp.text();
    expect(caughtUpHtml).toContain("AFTER_PUSH.md");
    expect(caughtUpHtml).not.toContain("Showing commit");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("starts one background refresh for a burst of views of a page that is behind", async () => {
    const env = makeEnv();
    await seedProject(env);
    const bg = backgroundCtx();
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    advertise("c".repeat(40));
    await Promise.all([
      app.fetch(req("/@owner/repo"), env, bg.ctx),
      app.fetch(req("/@owner/repo"), env, bg.ctx),
      app.fetch(req("/@owner/repo"), env, bg.ctx),
    ]);
    await bg.settle();

    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("refreshes again for a push that lands right after a refresh finished", async () => {
    const env = makeEnv();
    await seedProject(env);
    const bg = backgroundCtx();
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    advertise("c".repeat(40));
    cloneReads("c".repeat(40), ["FIRST_PUSH.md"]);
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    // A second push well inside the claim TTL: the finished refresh released
    // its claim, so this viewer's refresh runs instead of waiting it out.
    advertise("d".repeat(40));
    cloneReads("d".repeat(40), ["SECOND_PUSH.md"]);
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    const res = await app.fetch(req("/@owner/repo"), env, bg.ctx);
    expect(await res.text()).toContain("SECOND_PUSH.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(3);
  });

  it("does not re-clone on every view when the refreshed view cannot be stored", async () => {
    const env = makeEnv();
    await seedProject(env);
    const bg = backgroundCtx();
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    // The branch moves to a commit whose view never caches (here: incomplete).
    // Releasing the claim anyway would let each viewer start another clone.
    const movedTip = "c".repeat(40);
    advertise(movedTip);
    vi.mocked(loadRepoView).mockResolvedValue({
      success: true,
      data: { headSha: movedTip, files: ["X.md"], commits: [], readme: null, complete: false },
    });
    for (let i = 0; i < 3; i++) {
      await app.fetch(req("/@owner/repo"), env, bg.ctx);
      await bg.settle();
    }

    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the earlier view when the background refresh fails", async () => {
    const env = makeEnv();
    await seedProject(env);
    const bg = backgroundCtx();
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    advertise("c".repeat(40));
    vi.mocked(loadRepoView).mockResolvedValue(
      err(new AppError("Failed to clone", "EXTERNAL_SERVICE_ERROR", 502)),
    );
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    const res = await app.fetch(req("/@owner/repo"), env, bg.ctx);
    expect(await res.text()).toContain("CLONED.md");
  });

  it("never serves a deleted project's view to a new project created at the same path", async () => {
    const env = makeEnv();
    await seedProject(env, { id: "proj_old" });
    const bg = backgroundCtx();
    await app.fetch(req("/@owner/repo"), env, bg.ctx);
    await bg.settle();

    // Same namespace and slug, different project: its first view must clone,
    // not show the old occupant's files as a "behind" page.
    await seedProject(env, { id: "proj_new" });
    advertise("e".repeat(40));
    cloneReads("e".repeat(40), ["NEW_PROJECT.md"]);
    const res = await app.fetch(req("/@owner/repo"), env, bg.ctx);

    const html = await res.text();
    expect(html).toContain("NEW_PROJECT.md");
    expect(html).not.toContain("CLONED.md");
    expect(html).not.toContain("Showing commit");
  });

  it("does not cache a view whose file listing failed", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(loadRepoView).mockResolvedValueOnce({
      success: true,
      data: { headSha: DEFAULT_TIP, files: null, commits: [], readme: null, complete: false },
    });

    await app.fetch(req("/@owner/repo"), env);
    const res = await app.fetch(req("/@owner/repo"), env);

    expect(await res.text()).toContain("CLONED.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("does not cache a view whose log or README read failed, even with files listed", async () => {
    const env = makeEnv();
    await seedProject(env);
    // Files read fine but a later part of the view did not: the page renders
    // what it got, but pinning that partial view to the commit would keep the
    // log or README missing until the branch moves.
    vi.mocked(loadRepoView).mockResolvedValueOnce({
      success: true,
      data: {
        headSha: DEFAULT_TIP,
        files: ["CLONED.md"],
        commits: [],
        readme: null,
        complete: false,
      },
    });

    await app.fetch(req("/@owner/repo"), env);
    await app.fetch(req("/@owner/repo"), env);

    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("keys the cache by branch, so another ref never sees the default branch's view", async () => {
    const env = makeEnv();
    await seedProject(env);
    await app.fetch(req("/@owner/repo"), env);

    cloneReads(FEATURE_TIP, ["FEATURE_ONLY.md"]);
    const feature = await app.fetch(req("/@owner/repo?ref=release/2.x"), env);
    expect(await feature.text()).toContain("FEATURE_ONLY.md");

    const featureAgain = await app.fetch(req("/@owner/repo?ref=release/2.x"), env);
    expect(await featureAgain.text()).toContain("FEATURE_ONLY.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("caches a requested branch the truncated switcher listing left out", async () => {
    const env = makeEnv();
    await seedProject(env);
    // The switcher keeps the default branch and caps the rest, so a requested
    // branch past the cut is absent from it. Its tip still comes from the full
    // advertisement resolveBranchRef read, and that is what the cache checks.
    vi.mocked(listRepoBranches).mockResolvedValue({
      success: true,
      data: {
        branches: [{ name: "main", oid: DEFAULT_TIP }],
        truncated: true,
        totalBranchCount: 500,
      },
    });
    cloneReads(FEATURE_TIP, ["FEATURE_ONLY.md"]);

    await app.fetch(req("/@owner/repo?ref=release/2.x"), env);
    const again = await app.fetch(req("/@owner/repo?ref=release/2.x"), env);

    expect(await again.text()).toContain("FEATURE_ONLY.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(1);
  });

  it("checks the cache against the later of the two advertisements when a branch moves mid-request", async () => {
    const env = makeEnv();
    await seedProject(env);
    cloneReads(FEATURE_TIP, ["BEFORE_PUSH.md"]);
    await app.fetch(req("/@owner/repo?ref=release/2.x"), env);

    // The branch moves between resolveUiRef's advertisement (still the old
    // tip) and the switcher's (already the new one). Serving the view cached
    // at the old tip would show the reader a page from before the push.
    const movedTip = "d".repeat(40);
    vi.mocked(resolveBranchRef).mockResolvedValueOnce({
      success: true,
      data: { name: "release/2.x", oid: FEATURE_TIP },
    });
    vi.mocked(listRepoBranches).mockResolvedValue({
      success: true,
      data: {
        branches: [
          { name: "main", oid: DEFAULT_TIP },
          { name: "release/2.x", oid: movedTip },
        ],
        truncated: false,
        totalBranchCount: 2,
      },
    });
    cloneReads(movedTip, ["AFTER_PUSH.md"]);
    const res = await app.fetch(req("/@owner/repo?ref=release/2.x"), env);

    expect(await res.text()).toContain("AFTER_PUSH.md");
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("clones without caching when the advertisement failed and there is no tip to check", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(listRepoBranches).mockResolvedValue(
      err(new AppError("Failed to read remote refs", "EXTERNAL_SERVICE_ERROR", 502)),
    );

    await app.fetch(req("/@owner/repo"), env);
    const res = await app.fetch(req("/@owner/repo"), env);

    expect(res.status).toBe(200);
    expect(vi.mocked(loadRepoView)).toHaveBeenCalledTimes(2);
  });

  it("renders an empty page when the clone fails", async () => {
    const env = makeEnv();
    await seedProject(env);
    vi.mocked(loadRepoView).mockResolvedValue(
      err(new AppError("Failed to clone", "EXTERNAL_SERVICE_ERROR", 502)),
    );

    const res = await app.fetch(req("/@owner/repo"), env);

    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("CLONED.md");
  });
});
