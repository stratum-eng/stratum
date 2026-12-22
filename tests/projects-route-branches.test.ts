/**
 * SI-309: the branches of `src/routes/projects.ts` the other suites leave out,
 * driven through the whole Worker (`src/index.ts`) as a client would — the real
 * `authMiddleware`, real SQLite with every migration applied, an in-memory KV
 * holding the projects, and API tokens minted at runtime.
 *
 * What runs for real: authorization (owner, org writer, org reader, outsider,
 * agent, a token bound to another project), D1 reads and writes (imports,
 * provenance, events, audit, deletion jobs) and the KV project entries. What is
 * stood in for: anything that reaches a git remote or the Artifacts binding,
 * and, per test, one storage call made to fail so its error branch runs.
 *
 * The refusal tests also check what a refusal says: a read route answers a
 * caller who may not read a private project with the same 404 it gives a
 * project that does not exist, so it cannot be used to find private projects.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/git-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    // Everything here reaches a git remote; each test says what it answers.
    freshRepoToken: vi.fn(),
    resolveBranchRef: vi.fn(),
    listRepoBranches: vi.fn(),
    listRepoTags: vi.fn(),
    createBranchRef: vi.fn(),
    deleteBranchRef: vi.fn(),
  };
});

vi.mock("../src/storage/artifacts-reads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/artifacts-reads")>();
  return {
    ...actual,
    getCommitLogPreferNative: vi.fn(),
    listFilesInRepoPreferNative: vi.fn(),
  };
});

vi.mock("../src/ui/file-content", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/ui/file-content")>();
  return { ...actual, getFileContent: vi.fn() };
});

vi.mock("../src/storage/native-repo-checks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/native-repo-checks")>();
  return { ...actual, startPointOnBranchNative: vi.fn(), resolveTagDetailsNative: vi.fn() };
});

// The storage modules below run for real unless a test steers one call.
vi.mock("../src/storage/state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/state")>();
  return {
    ...actual,
    getProjectByPath: vi.fn(actual.getProjectByPath),
    getProjectById: vi.fn(actual.getProjectById),
    setProject: vi.fn(actual.setProject),
    listProjectsByNamespace: vi.fn(actual.listProjectsByNamespace),
  };
});

vi.mock("../src/storage/orgs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/orgs")>();
  return { ...actual, listOrgMembershipsForUser: vi.fn(actual.listOrgMembershipsForUser) };
});

vi.mock("../src/storage/imports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/imports")>();
  return {
    ...actual,
    getImportProgress: vi.fn(actual.getImportProgress),
    updateImportStatus: vi.fn(actual.updateImportStatus),
    createImportJob: vi.fn(actual.createImportJob),
    deleteImportJobById: vi.fn(actual.deleteImportJobById),
    cancelImportJob: vi.fn(actual.cancelImportJob),
    recoverStalledImport: vi.fn(actual.recoverStalledImport),
  };
});

vi.mock("../src/storage/provenance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/provenance")>();
  return { ...actual, listProvenance: vi.fn(actual.listProvenance) };
});

vi.mock("../src/storage/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/events")>();
  return { ...actual, listProjectEvents: vi.fn(actual.listProjectEvents) };
});

vi.mock("../src/storage/deletion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/deletion")>();
  return {
    ...actual,
    captureDeletionTarget: vi.fn(actual.captureDeletionTarget),
    isTargetDeleting: vi.fn(actual.isTargetDeleting),
  };
});

vi.mock("../src/services/project-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/project-sync")>();
  return { ...actual, importProjectSource: vi.fn(), syncOrImportProject: vi.fn() };
});

vi.mock("../src/queue/import-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/queue/import-queue")>();
  return { ...actual, queueImportJob: vi.fn(), queueSyncJob: vi.fn() };
});

import app from "../src/index";
import { queueImportJob } from "../src/queue/import-queue";
import { importProjectSource } from "../src/services/project-sync";
import {
  getCommitLogPreferNative,
  listFilesInRepoPreferNative,
} from "../src/storage/artifacts-reads";
import { isTargetDeleting } from "../src/storage/deletion";
import { insertEvent, listProjectEvents } from "../src/storage/events";
import {
  createBranchRef,
  deleteBranchRef,
  freshRepoToken,
  listRepoBranches,
  listRepoTags,
  resolveBranchRef,
} from "../src/storage/git-ops";
import {
  cancelImportJob,
  deleteImportJobById,
  getImportProgress,
  recoverStalledImport,
  updateImportStatus,
} from "../src/storage/imports";
import { startPointOnBranchNative } from "../src/storage/native-repo-checks";
import { listOrgMembershipsForUser } from "../src/storage/orgs";
import { listProvenance } from "../src/storage/provenance";
import { getProjectById, getProjectByPath, listProjectsByNamespace } from "../src/storage/state";
import type { ProjectEntry } from "../src/types";
import { getFileContent } from "../src/ui/file-content";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { makeFakeKV } from "./helpers/fake-kv";
import {
  type BodyOptions,
  type Caller,
  OTHER,
  PERSONAL,
  PUBLIC,
  type TestEnv,
  type Tokens,
  backgroundContext,
  buildRequest,
  errorOf,
  expectInternalError,
  expectProjectNotFound,
  importStatusOf as importStatusRow,
  orgProject,
  seedImport as seedImportRow,
  seedPeople,
  storageError,
} from "./helpers/projects-route-harness";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const realState =
  await vi.importActual<typeof import("../src/storage/state")>("../src/storage/state");

const logger = createLogger({ component: "projects-route-branches-test" });
const background = backgroundContext();

let env: TestEnv;
let tokens: Tokens;
let ORG_PROJECT: ProjectEntry;

async function resetProjects(): Promise<void> {
  env.STATE.store.clear();
  for (const entry of [PERSONAL, OTHER, PUBLIC, ORG_PROJECT]) {
    const saved = await realState.setProject(env.STATE, entry, logger);
    if (!saved.success) throw saved.error;
  }
}

beforeAll(async () => {
  const { db } = makeSqliteD1();
  env = { DB: db, STATE: makeFakeKV() } as unknown as TestEnv;
  const people = await seedPeople(env, logger);
  tokens = people.tokens;
  ORG_PROJECT = orgProject(people.orgId);
});

let originalFetch: typeof fetch;
beforeAll(() => {
  originalFetch = globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  // Back to each wrapper's real implementation (or none, for the git stand-ins).
  vi.resetAllMocks();
  // Nothing here should reach the network; fail loudly if a route does.
  globalThis.fetch = vi.fn(async () => new Response("unexpected", { status: 599 })) as never;
  vi.mocked(freshRepoToken).mockResolvedValue(ok("repo-capability"));
  background.reset();
  await resetProjects();
  await env.DB.prepare("DELETE FROM import_jobs").run();
  await env.DB.prepare("DELETE FROM events").run();
  // Bindings the individual tests switch on.
  env.IMPORT_QUEUE = undefined as never;
  env.ARTIFACTS = undefined as never;
});

afterEach(async () => {
  await background.settle();
});

/** Through the whole Worker, as a client would. */
async function call(
  method: string,
  path: string,
  who: Caller,
  body?: unknown,
  opts: BodyOptions = {},
): Promise<Response> {
  return await app.fetch(buildRequest(method, path, tokens[who], body, opts), env, background.ctx);
}

type Target = "personal" | "org" | "public" | "missing";

function entryFor(target: Exclude<Target, "missing">): ProjectEntry {
  if (target === "org") return ORG_PROJECT;
  if (target === "public") return PUBLIC;
  return PERSONAL;
}

function pathFor(target: Target, suffix = ""): string {
  const base =
    target === "missing"
      ? "/api/projects/@owner/no-such-project"
      : `/api/projects/${entryFor(target).namespace}/${entryFor(target).slug}`;
  return suffix === "" ? base : `${base}/${suffix}`;
}

/** A storage failure on one project's KV read; every other read runs for real. */
function failProjectReadFor(entry: ProjectEntry): void {
  vi.mocked(getProjectByPath).mockImplementation(async (kv, namespace, slug, lg) =>
    namespace === entry.namespace && slug === entry.slug
      ? err(new AppError("KV is unavailable", "STORAGE_ERROR", 500))
      : realState.getProjectByPath(kv, namespace, slug, lg),
  );
}

const seedImport = (
  entry: { id: string; namespace: string; slug: string },
  status: string,
  opts?: { updatedAt?: string; depth?: number },
) => seedImportRow(env, logger, entry, status, opts);
const importStatusOf = (id: string) => importStatusRow(env, id);

/**
 * Callers a READ route must answer exactly as it answers a missing project.
 * The agent belongs to the owner, so for it the org project (where the owner
 * is an admin) is readable; it is refused only where its owner would be.
 */
const unreadable: Array<[string, Caller, Target]> = [
  ["an outsider, on a private personal project", "outsider", "personal"],
  ["an outsider, on a private org project", "outsider", "org"],
  ["the owner's token bound to another project", "boundElsewhere", "personal"],
  ["anyone, on a project that does not exist", "owner", "missing"],
];

// ---------------------------------------------------------------------------
// GET /api/projects
// ---------------------------------------------------------------------------

describe("GET /api/projects", () => {
  it("accepts a namespace filter written without the @", async () => {
    const res = await call("GET", "/api/projects?namespace=acme", "owner");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: Array<{ path: string }> };
    expect(body.projects.map((p) => p.path)).toEqual(["/@acme/app"]);
  });

  it("lists nothing for a namespace filter that is not a namespace's shape", async () => {
    const res = await call("GET", "/api/projects?namespace=@bad%20name", "owner");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: [] });
  });

  it("lists an agent's projects as its owner sees them", async () => {
    const res = await call("GET", "/api/projects", "agent");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: Array<{ path: string }> };
    expect(body.projects.map((p) => p.path).sort()).toEqual(
      ["/@acme/app", "/@owner/open", "/@owner/other", "/@owner/repo"].sort(),
    );
  });

  it("lists only the bound project for a project-bound token", async () => {
    const res = await call("GET", "/api/projects", "boundElsewhere");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: Array<{ path: string }> };
    expect(body.projects.map((p) => p.path)).toEqual(["/@owner/other"]);
  });

  it("answers 500 when the caller's organizations can't be read", async () => {
    vi.mocked(listOrgMembershipsForUser).mockRejectedValueOnce(new Error("D1 down"));
    await expectInternalError(await call("GET", "/api/projects", "owner"));
  });

  it("answers 500 when a namespace's projects can't be listed", async () => {
    vi.mocked(listProjectsByNamespace).mockResolvedValueOnce(storageError("KV list failed"));
    await expectInternalError(await call("GET", "/api/projects", "owner"));
  });

  it("answers 500 when a bound token's project can't be read for a reason other than absence", async () => {
    vi.mocked(getProjectById).mockImplementation(async (kv, id, lg) =>
      id === OTHER.id ? storageError("KV read failed") : realState.getProjectById(kv, id, lg),
    );
    await expectInternalError(await call("GET", "/api/projects", "boundElsewhere"));
  });

  it("lists nothing, without an error, for a token bound to a project that is gone", async () => {
    vi.mocked(getProjectById).mockImplementation(async (kv, id, lg) =>
      id === OTHER.id
        ? err(new AppError("gone", "NOT_FOUND", 404))
        : realState.getProjectById(kv, id, lg),
    );
    const res = await call("GET", "/api/projects", "boundElsewhere");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: [] });
  });
});

// ---------------------------------------------------------------------------
// GET /api/projects/:namespace/:slug
// ---------------------------------------------------------------------------

describe("GET /api/projects/:namespace/:slug", () => {
  it("answers 500 when the project entry can't be read", async () => {
    failProjectReadFor(PERSONAL);
    await expectInternalError(await call("GET", pathFor("personal"), "owner"));
  });

  it("hides the storage remote from a reader of a public project", async () => {
    const res = await call("GET", pathFor("public"), "outsider");
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("remote");
  });

  it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
    await expectProjectNotFound(await call("GET", pathFor(target), who));
  });
});

// ---------------------------------------------------------------------------
// The repository read routes: files, content, log, tags, branches
// ---------------------------------------------------------------------------

/** Each read route, with the query it needs and what its git read answers. */
/**
 * A git-layer stand-in that, like the real one where `listRefs` is unavailable
 * (SI-348), mints the token it was handed as a minter, and fails as the mint
 * does; otherwise answers `answer`.
 */
function mintingThen<T>(answer: T) {
  return async (_remote: string, token: unknown) => {
    if (typeof token === "function") {
      const minted = (await token()) as { success: boolean };
      if (!minted.success) return minted;
    }
    return answer;
  };
}

const readRoutes: Array<[string, string, () => void]> = [
  [
    "files",
    "files",
    () => vi.mocked(listFilesInRepoPreferNative).mockResolvedValue(ok(["README.md"])),
  ],
  [
    "content",
    "content?path=README.md",
    () => vi.mocked(getFileContent).mockResolvedValue(ok({ kind: "content", value: "# hi" })),
  ],
  ["log", "log", () => vi.mocked(getCommitLogPreferNative).mockResolvedValue(ok([]))],
  [
    "tags",
    "tags",
    () =>
      vi
        .mocked(listRepoTags)
        .mockImplementation(
          mintingThen(ok({ tags: [], truncated: false, totalTagCount: 0 })) as never,
        ),
  ],
  [
    "branches",
    "branches",
    () =>
      vi
        .mocked(listRepoBranches)
        .mockImplementation(
          mintingThen(ok({ branches: [], truncated: false, totalBranchCount: 0 })) as never,
        ),
  ],
];

describe("repository read routes", () => {
  describe.each(readRoutes)("GET .../%s", (_name, suffix, answer) => {
    beforeEach(() => answer());

    it("serves the owner", async () => {
      const res = await call("GET", pathFor("personal", suffix), "owner");
      expect(res.status).toBe(200);
    });

    it("serves an agent reading its owner's project", async () => {
      const res = await call("GET", pathFor("personal", suffix), "agent");
      expect(res.status).toBe(200);
    });

    it("serves an org member with read only", async () => {
      const res = await call("GET", pathFor("org", suffix), "reader");
      expect(res.status).toBe(200);
    });

    it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
      await expectProjectNotFound(await call("GET", pathFor(target, suffix), who));
      expect(freshRepoToken).not.toHaveBeenCalled();
    });

    it("answers 500 when the project entry can't be read", async () => {
      failProjectReadFor(PERSONAL);
      await expectInternalError(await call("GET", pathFor("personal", suffix), "owner"));
    });

    it("answers 500 when no repository read token can be had", async () => {
      vi.mocked(freshRepoToken).mockResolvedValue(storageError("Artifacts refused a token"));
      await expectInternalError(await call("GET", pathFor("personal", suffix), "owner"));
    });
  });

  it.each([
    ["files", () => vi.mocked(listFilesInRepoPreferNative)],
    ["content?path=README.md", () => vi.mocked(getFileContent)],
    ["log", () => vi.mocked(getCommitLogPreferNative)],
    ["tags", () => vi.mocked(listRepoTags)],
    ["branches", () => vi.mocked(listRepoBranches)],
  ] as const)("answers 500 when the git read behind .../%s fails", async (suffix, read) => {
    (read() as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue(
      storageError("clone failed"),
    );
    await expectInternalError(await call("GET", pathFor("personal", suffix), "owner"));
  });
});

describe("GET .../files for a tree too large to list (SI-349)", () => {
  it("answers 413 with the TREE_TOO_LARGE code, not a 500", async () => {
    const { treeTooLargeError, TREE_TOO_LARGE } = await import("../src/storage/native-reads");
    vi.mocked(listFilesInRepoPreferNative).mockResolvedValue({
      success: false,
      error: treeTooLargeError(),
    });
    const res = await call("GET", pathFor("personal", "files"), "owner");
    expect(res.status).toBe(413);
    expect(((await res.json()) as { code: string }).code).toBe(TREE_TOO_LARGE);
  });
});

describe("GET .../content", () => {
  it("asks for a path", async () => {
    const res = await call("GET", pathFor("personal", "content"), "owner");
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("Missing required query parameter: path");
  });

  it.each([["../etc/passwd"], ["/absolute"], ["a/./b"], ["nul\0byte"]])(
    "refuses the path %s before reading anything",
    async (filePath) => {
      const res = await call(
        "GET",
        pathFor("personal", `content?path=${encodeURIComponent(filePath)}`),
        "owner",
      );
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe("Invalid file path");
      expect(getFileContent).not.toHaveBeenCalled();
    },
  );

  it("checks the path before it looks the project up, so a bad path says nothing about the project", async () => {
    const res = await call("GET", pathFor("personal", "content?path=../x"), "outsider");
    expect(res.status).toBe(400);
  });

  it("answers 404 for a file that is not in the repository", async () => {
    vi.mocked(getFileContent).mockResolvedValue(ok({ kind: "not-found" }));
    const res = await call("GET", pathFor("personal", "content?path=missing.txt"), "owner");
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toMatch(/^File .*missing\.txt.* not found/);
  });

  it("returns a file's text with the branch it came from", async () => {
    vi.mocked(getFileContent).mockResolvedValue(ok({ kind: "content", value: "# hi" }));
    const res = await call("GET", pathFor("personal", "content?path=README.md"), "owner");
    expect(await res.json()).toEqual({
      namespace: "@owner",
      slug: "repo",
      path: "README.md",
      ref: "main",
      kind: "content",
      value: "# hi",
    });
  });

  it.each([["binary"], ["oversize"]] as const)(
    "names a %s file's kind without its bytes",
    async (kind) => {
      vi.mocked(getFileContent).mockResolvedValue(ok({ kind, bytes: 10 }));
      const res = await call("GET", pathFor("personal", "content?path=logo.png"), "owner");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        namespace: "@owner",
        slug: "repo",
        path: "logo.png",
        ref: "main",
        kind,
      });
    },
  );
});

describe("the ?ref= read parameter", () => {
  beforeEach(() => {
    vi.mocked(getFileContent).mockResolvedValue(ok({ kind: "content", value: "x" }));
  });

  const contentAt = (ref: string) =>
    call("GET", pathFor("personal", `content?path=a.txt&ref=${encodeURIComponent(ref)}`), "owner");

  it("reads the default branch for an empty ref, as a form with nothing chosen sends", async () => {
    const res = await contentAt("");
    expect(res.status).toBe(200);
    expect(resolveBranchRef).not.toHaveBeenCalled();
    expect(((await res.json()) as { ref: string }).ref).toBe("main");
  });

  it("reads the branch a ref resolves to", async () => {
    vi.mocked(resolveBranchRef).mockResolvedValue(ok({ name: "feature", oid: "a".repeat(40) }));
    const res = await contentAt("feature");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ref: string }).ref).toBe("feature");
    expect(vi.mocked(getFileContent).mock.calls[0]?.[4]).toBe("feature");
  });

  it("refuses an invalid ref with a 400", async () => {
    vi.mocked(resolveBranchRef).mockResolvedValue(err({ kind: "invalid", name: "a..b" }));
    const res = await contentAt("a..b");
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("Invalid ref: a..b");
    expect(getFileContent).not.toHaveBeenCalled();
  });

  it("refuses a ref naming both a branch and a tag with a 409", async () => {
    vi.mocked(resolveBranchRef).mockResolvedValue(err({ kind: "ambiguous", name: "v1" }));
    const res = await contentAt("v1");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("AMBIGUOUS_REF");
  });

  it("answers 404 for a branch the repository doesn't have, never the default branch's file", async () => {
    vi.mocked(resolveBranchRef).mockResolvedValue(err({ kind: "not-found", name: "gone" }));
    const res = await contentAt("gone");
    expect(res.status).toBe(404);
    expect(getFileContent).not.toHaveBeenCalled();
  });

  it("answers 500 when the refs can't be read", async () => {
    vi.mocked(resolveBranchRef).mockResolvedValue(storageError("advertisement failed"));
    await expectInternalError(await contentAt("feature"));
  });

  it.each([["files"], ["log"]])("applies to .../%s as well", async (suffix) => {
    vi.mocked(resolveBranchRef).mockResolvedValue(err({ kind: "invalid", name: "a..b" }));
    const res = await call("GET", pathFor("personal", `${suffix}?ref=a..b`), "owner");
    expect(res.status).toBe(400);
  });
});

describe("GET .../log depth", () => {
  beforeEach(() => {
    vi.mocked(getCommitLogPreferNative).mockResolvedValue(ok([]));
  });

  it.each([
    ["5", 5],
    ["500", 50],
    ["0", 20],
    ["-3", 20],
    ["abc", 20],
    ["2.5", 20],
  ])("reads depth=%s as %d commits", async (raw, expected) => {
    const res = await call("GET", pathFor("personal", `log?depth=${raw}`), "owner");
    expect(res.status).toBe(200);
    expect(vi.mocked(getCommitLogPreferNative).mock.calls[0]?.[4]).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// GET .../provenance and GET .../activity
// ---------------------------------------------------------------------------

describe("GET .../provenance", () => {
  it("lists the project's records for a reader", async () => {
    const res = await call("GET", pathFor("org", "provenance"), "reader");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      namespace: "@acme",
      slug: "app",
      path: "/@acme/app",
      records: [],
    });
    expect(vi.mocked(listProvenance).mock.calls[0]?.[4]).toEqual({ projectId: ORG_PROJECT.id });
  });

  it.each([
    [undefined, 50],
    ["10", 10],
    ["1000", 200],
    ["0", 50],
    ["-1", 50],
    ["ten", 50],
  ])("bounds limit=%s to %d rows", async (raw, expected) => {
    const suffix = raw === undefined ? "provenance" : `provenance?limit=${raw}`;
    const res = await call("GET", pathFor("personal", suffix), "owner");
    expect(res.status).toBe(200);
    expect(vi.mocked(listProvenance).mock.calls[0]?.[3]).toBe(expected);
  });

  it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
    await expectProjectNotFound(await call("GET", pathFor(target, "provenance"), who));
    expect(listProvenance).not.toHaveBeenCalled();
  });

  it("answers 500 when the project entry can't be read", async () => {
    failProjectReadFor(PERSONAL);
    await expectInternalError(await call("GET", pathFor("personal", "provenance"), "owner"));
  });

  it("answers 500 when the records can't be read", async () => {
    vi.mocked(listProvenance).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("GET", pathFor("personal", "provenance"), "owner"));
  });
});

describe("GET .../activity", () => {
  async function seedEvent(actorId?: string): Promise<void> {
    const inserted = await insertEvent(env.DB, logger, {
      type: "project.created",
      project: PERSONAL.name,
      projectId: PERSONAL.id,
      actorType: actorId === undefined ? "system" : "user",
      ...(actorId !== undefined ? { actorId } : {}),
      payload: { project: PERSONAL.name },
    });
    if (!inserted.success) throw inserted.error;
  }

  it("lists the project's events, with an actor only where one is recorded", async () => {
    await seedEvent("usr_owner");
    await seedEvent();
    const res = await call("GET", pathFor("personal", "activity"), "owner");
    expect(res.status).toBe(200);
    const { events } = (await res.json()) as { events: Array<Record<string, unknown>> };
    expect(events).toHaveLength(2);
    expect(events.filter((e) => "actorId" in e)).toHaveLength(1);
  });

  it.each([
    ["5", 5],
    ["999", 200],
    ["0", 50],
    ["x", 50],
  ])("bounds limit=%s to %d events", async (raw, expected) => {
    const res = await call("GET", pathFor("personal", `activity?limit=${raw}`), "owner");
    expect(res.status).toBe(200);
    expect(vi.mocked(listProjectEvents).mock.calls[0]?.[3]).toBe(expected);
  });

  it("serves a public project's feed to an outsider", async () => {
    const res = await call("GET", pathFor("public", "activity"), "outsider");
    expect(res.status).toBe(200);
  });

  it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
    await expectProjectNotFound(await call("GET", pathFor(target, "activity"), who));
    expect(listProjectEvents).not.toHaveBeenCalled();
  });

  it("answers 500 when the project entry can't be read", async () => {
    failProjectReadFor(PERSONAL);
    await expectInternalError(await call("GET", pathFor("personal", "activity"), "owner"));
  });

  it("answers 500 when the events can't be read", async () => {
    vi.mocked(listProjectEvents).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("GET", pathFor("personal", "activity"), "owner"));
  });
});

// ---------------------------------------------------------------------------
// POST .../branches and DELETE .../branches/*
// ---------------------------------------------------------------------------

/** Callers a WRITE route must answer exactly as it answers a missing project. */
const unwritable: Array<[string, Caller, Target]> = [
  ["an org member with read only", "reader", "org"],
  ["an outsider", "outsider", "personal"],
  ["an outsider, on a public project", "outsider", "public"],
  ["the owner's token bound to another project", "boundElsewhere", "personal"],
  ["anyone, on a project that does not exist", "owner", "missing"],
];

describe("branch writes", () => {
  it.each(unwritable)(
    "answers %s with the missing-project 404 on create and delete",
    async (_label, who, target) => {
      await expectProjectNotFound(
        await call("POST", pathFor(target, "branches"), who, { name: "feature" }),
      );
      await expectProjectNotFound(await call("DELETE", pathFor(target, "branches/feature"), who));
      expect(createBranchRef).not.toHaveBeenCalled();
      expect(deleteBranchRef).not.toHaveBeenCalled();
    },
  );

  it("lets an org writer create a branch, credited to them in the audit log", async () => {
    vi.mocked(createBranchRef).mockResolvedValue(ok({ name: "feature", oid: "b".repeat(40) }));
    const res = await call("POST", pathFor("org", "branches"), "writer", { name: "feature" });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare(
      "SELECT actor_type, actor_id FROM audit_log WHERE action = 'branch.created' ORDER BY rowid DESC LIMIT 1",
    ).first<{ actor_type: string; actor_id: string }>();
    expect(row).toEqual({ actor_type: "user", actor_id: "usr_writer" });
  });

  it("credits an agent's branch to the agent, under its owner's id", async () => {
    vi.mocked(createBranchRef).mockResolvedValue(ok({ name: "bot", oid: "c".repeat(40) }));
    const res = await call("POST", pathFor("personal", "branches"), "agent", { name: "bot" });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare(
      "SELECT actor_type, actor_id FROM audit_log WHERE action = 'branch.created' ORDER BY rowid DESC LIMIT 1",
    ).first<{ actor_type: string; actor_id: string }>();
    expect(row).toEqual({ actor_type: "agent", actor_id: "usr_owner" });
  });

  it("answers 500 when the project entry can't be read", async () => {
    failProjectReadFor(PERSONAL);
    await expectInternalError(
      await call("POST", pathFor("personal", "branches"), "owner", { name: "feature" }),
    );
  });

  it("refuses a startPoint that isn't a string", async () => {
    const res = await call("POST", pathFor("personal", "branches"), "owner", {
      name: "feature",
      startPoint: 7,
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("startPoint must be a string");
  });

  it("answers 500 when no write token can be had, on create and delete", async () => {
    vi.mocked(freshRepoToken).mockResolvedValue(storageError("Artifacts refused a token"));
    // The git layer mints the write token for its push (SI-348).
    vi.mocked(createBranchRef).mockImplementation(
      mintingThen(ok({ name: "x", oid: "a" })) as never,
    );
    vi.mocked(deleteBranchRef).mockImplementation(mintingThen(ok(undefined)) as never);
    await expectInternalError(
      await call("POST", pathFor("personal", "branches"), "owner", { name: "feature" }),
    );
    await expectInternalError(
      await call("DELETE", pathFor("personal", "branches/feature"), "owner"),
    );
  });

  it.each([
    ["found", "found"],
    ["an unsettled native read", "unknown"],
  ])(
    "asks the native read whether a sha start point is on the default branch (%s)",
    async (_label, answer) => {
      vi.mocked(startPointOnBranchNative).mockResolvedValue(
        answer === "found" ? ok("found") : storageError("native read failed"),
      );
      let seen: unknown;
      vi.mocked(createBranchRef).mockImplementation(async (_remote, _token, _lg, opts) => {
        seen = await opts.startPointInHistory?.("d".repeat(40));
        return ok({ name: opts.name, oid: "d".repeat(40) });
      });
      const res = await call("POST", pathFor("personal", "branches"), "owner", {
        name: "from-sha",
        startPoint: "d".repeat(40),
      });
      expect(res.status).toBe(201);
      expect(seen).toBe(answer);
    },
  );

  it.each([
    [{ kind: "invalid-name", name: "x" }, 400],
    [{ kind: "no-default-branch", name: "main" }, 409],
  ] as const)("maps the create failure %o to %d", async (failure, status) => {
    vi.mocked(createBranchRef).mockResolvedValue(err(failure));
    const res = await call("POST", pathFor("personal", "branches"), "owner", { name: "feature" });
    expect(res.status).toBe(status);
  });

  it("answers an unrecognised branch failure with a 500", async () => {
    vi.mocked(createBranchRef).mockResolvedValue(err({ kind: "surprise" } as never));
    await expectInternalError(
      await call("POST", pathFor("personal", "branches"), "owner", { name: "feature" }),
    );
  });

  it("refuses to delete a branch while the project is being deleted", async () => {
    vi.mocked(isTargetDeleting).mockResolvedValue(true);
    const res = await call("DELETE", pathFor("personal", "branches/feature"), "owner");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("TARGET_DELETING");
    expect(deleteBranchRef).not.toHaveBeenCalled();
  });

  it.each([
    ["a malformed percent-escape", "branches/%E0%A4%A"],
    ["no name at all", "branches/"],
  ])("refuses to delete a branch named by %s", async (_label, suffix) => {
    const res = await call("DELETE", pathFor("personal", suffix), "owner");
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("Invalid branch name");
    expect(deleteBranchRef).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Import jobs: status, stream, retry, delete, cancel
// ---------------------------------------------------------------------------

describe("GET .../import/status", () => {
  it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
    if (target !== "missing") await seedImport(entryFor(target), "completed");
    await expectProjectNotFound(await call("GET", pathFor(target, "import/status"), who));
  });

  it("answers 404 when the project has no import job", async () => {
    const res = await call("GET", pathFor("personal", "import/status"), "owner");
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toMatch(/^Import job/);
  });

  it("answers 500 when the job can't be read", async () => {
    vi.mocked(getImportProgress).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("GET", pathFor("personal", "import/status"), "owner"));
  });

  it("recovers a stalled import for a writer and returns the recovered state", async () => {
    const id = await seedImport(PERSONAL, "cloning", {
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    const res = await call("GET", pathFor("personal", "import/status"), "owner");
    expect(res.status).toBe(200);
    expect(recoverStalledImport).toHaveBeenCalledOnce();
    const body = (await res.json()) as { id: string; status: string };
    expect(body.id).toBe(id);
    expect(body.status).toBe(await importStatusOf(id));
    expect(body.status).not.toBe("cloning");
  });

  it("leaves a stalled import alone for a reader, whose GET writes nothing", async () => {
    const id = await seedImport(PUBLIC, "cloning", {
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    const res = await call("GET", pathFor("public", "import/status"), "outsider");
    expect(res.status).toBe(200);
    expect(recoverStalledImport).not.toHaveBeenCalled();
    expect(await importStatusOf(id)).toBe("cloning");
  });

  it("returns the job as it was when recovery finds nothing to recover", async () => {
    await seedImport(PERSONAL, "processing", {
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    vi.mocked(recoverStalledImport).mockResolvedValueOnce(ok(false) as never);
    const res = await call("GET", pathFor("personal", "import/status"), "owner");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("processing");
  });

  it("does not try to recover a job that moved recently", async () => {
    await seedImport(PERSONAL, "cloning");
    const res = await call("GET", pathFor("personal", "import/status"), "owner");
    expect(res.status).toBe(200);
    expect(recoverStalledImport).not.toHaveBeenCalled();
  });
});

describe("GET .../import/stream", () => {
  it.each(unreadable)("answers %s with the missing-project 404", async (_label, who, target) => {
    await expectProjectNotFound(await call("GET", pathFor(target, "import/stream"), who));
  });

  it("sends a finished job's state once and closes the stream", async () => {
    await seedImport(PERSONAL, "completed");
    const res = await call("GET", pathFor("personal", "import/stream"), "owner");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const text = await res.text();
    expect(text).toMatch(/^data: \{.*"status":"completed".*\}\n\n$/);
  });

  it("closes the stream when the job can't be read", async () => {
    vi.mocked(getImportProgress).mockRejectedValueOnce(new Error("D1 down"));
    const res = await call("GET", pathFor("personal", "import/stream"), "owner");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});

describe("POST .../import/retry", () => {
  it("answers an agent with 401: imports are a person's", async () => {
    const res = await call("POST", pathFor("personal", "import/retry"), "agent");
    expect(res.status).toBe(401);
  });

  it.each([
    ["an org member with read only", "reader", "org"],
    ["an outsider", "outsider", "personal"],
  ] as const)("refuses %s with the namespace 403", async (_label, who, target) => {
    const id = await seedImport(entryFor(target), "failed");
    const res = await call("POST", pathFor(target, "import/retry"), who);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe(
      "You can only retry imports in your own namespace or in an organization you have write access to",
    );
    expect(await importStatusOf(id)).toBe("failed");
  });

  it("answers a token bound to another project with the missing-project 404", async () => {
    await seedImport(PERSONAL, "failed");
    await expectProjectNotFound(
      await call("POST", pathFor("personal", "import/retry"), "boundElsewhere"),
    );
  });

  it("answers 404 when there is no job to retry", async () => {
    const res = await call("POST", pathFor("personal", "import/retry"), "owner");
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toMatch(/^Import job/);
  });

  it("answers 404 for a job whose project entry is gone", async () => {
    await seedImport({ id: "proj_ghost", namespace: "@owner", slug: "ghost" }, "failed");
    await expectProjectNotFound(
      await call("POST", "/api/projects/@owner/ghost/import/retry", "owner"),
    );
  });

  it("answers 500 when the job can't be read", async () => {
    vi.mocked(getImportProgress).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("POST", pathFor("personal", "import/retry"), "owner"));
  });

  it("answers 500 when the job can't be reset", async () => {
    await seedImport(PERSONAL, "failed");
    vi.mocked(updateImportStatus).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("POST", pathFor("personal", "import/retry"), "owner"));
  });

  it("re-queues an org import for an org writer, keeping the job's depth", async () => {
    env.IMPORT_QUEUE = {} as never;
    const id = await seedImport(ORG_PROJECT, "failed", { depth: 0 });
    const res = await call("POST", pathFor("org", "import/retry"), "writer");
    expect(res.status).toBe(200);
    expect(await importStatusOf(id)).toBe("queued");
    expect(vi.mocked(queueImportJob).mock.calls[0]?.[1]).toMatchObject({
      importId: id,
      depth: 0,
      initiatedBy: "usr_writer",
    });
  });

  it("marks the job failed and answers 500 when the queue refuses it", async () => {
    env.IMPORT_QUEUE = {} as never;
    vi.mocked(queueImportJob).mockRejectedValueOnce(new Error("queue full"));
    const id = await seedImport(PERSONAL, "failed");
    await expectInternalError(await call("POST", pathFor("personal", "import/retry"), "owner"));
    expect(await importStatusOf(id)).toBe("failed");
  });

  it("without a queue, runs the import itself and records its failure", async () => {
    vi.mocked(importProjectSource).mockResolvedValue(storageError("clone refused"));
    const id = await seedImport(PERSONAL, "failed");
    const res = await call("POST", pathFor("personal", "import/retry"), "owner");
    expect(res.status).toBe(200);
    await background.settle();
    expect(importProjectSource).toHaveBeenCalledOnce();
    expect(await importStatusOf(id)).toBe("failed");
  });

  it("without a queue, honours a cancel that lands while the clone runs", async () => {
    const id = await seedImport(PERSONAL, "failed");
    vi.mocked(importProjectSource).mockImplementation(async () => {
      await env.DB.prepare("UPDATE import_jobs SET status = 'cancelling' WHERE id = ?")
        .bind(id)
        .run();
      return storageError("aborted");
    });
    const res = await call("POST", pathFor("personal", "import/retry"), "owner");
    expect(res.status).toBe(200);
    await background.settle();
    // A cancelled import's job is removed rather than marked failed.
    expect(await importStatusOf(id)).toBeUndefined();
  });

  it("without a queue, records a failure when the import throws", async () => {
    vi.mocked(importProjectSource).mockRejectedValue(new Error("worker crashed"));
    const id = await seedImport(PERSONAL, "failed");
    const res = await call("POST", pathFor("personal", "import/retry"), "owner");
    expect(res.status).toBe(200);
    await background.settle();
    expect(await importStatusOf(id)).toBe("failed");
  });
});

describe("POST .../import/delete", () => {
  it.each([
    ["an org member with read only", "reader", "org"],
    ["an outsider", "outsider", "personal"],
  ] as const)("refuses %s with the namespace 403 and deletes nothing", async (_l, who, target) => {
    const id = await seedImport(entryFor(target), "failed");
    const res = await call("POST", pathFor(target, "import/delete"), who);
    expect(res.status).toBe(403);
    expect(await importStatusOf(id)).toBe("failed");
  });

  it("answers 404 when there is no job", async () => {
    const res = await call("POST", pathFor("personal", "import/delete"), "owner");
    expect(res.status).toBe(404);
  });

  it("answers 500 when the job can't be read", async () => {
    vi.mocked(getImportProgress).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("POST", pathFor("personal", "import/delete"), "owner"));
  });

  it.each([["queued"], ["cloning"], ["completed"]])(
    "refuses to delete a %s job with a 409",
    async (status) => {
      const id = await seedImport(PERSONAL, status);
      const res = await call("POST", pathFor("personal", "import/delete"), "owner");
      expect(res.status).toBe(409);
      expect(await importStatusOf(id)).toBe(status);
    },
  );

  it("lets an org writer delete an org project's failed import", async () => {
    const id = await seedImport(ORG_PROJECT, "cancelled");
    const res = await call("POST", pathFor("org", "import/delete"), "writer");
    expect(res.status).toBe(200);
    expect(await importStatusOf(id)).toBeUndefined();
  });

  it("answers 500 when the delete fails", async () => {
    await seedImport(PERSONAL, "failed");
    vi.mocked(deleteImportJobById).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("POST", pathFor("personal", "import/delete"), "owner"));
  });

  it("answers 404 when the job changed between the check and the delete", async () => {
    await seedImport(PERSONAL, "failed");
    vi.mocked(deleteImportJobById).mockResolvedValueOnce(ok(false));
    const res = await call("POST", pathFor("personal", "import/delete"), "owner");
    expect(res.status).toBe(404);
  });
});

describe("POST .../import/cancel", () => {
  it("refuses an org member with read only with the namespace 403", async () => {
    const id = await seedImport(ORG_PROJECT, "cloning");
    const res = await call("POST", pathFor("org", "import/cancel"), "reader");
    expect(res.status).toBe(403);
    expect(await importStatusOf(id)).toBe("cloning");
  });

  it("answers 404 when there is no job", async () => {
    const res = await call("POST", pathFor("personal", "import/cancel"), "owner");
    expect(res.status).toBe(404);
  });

  it("refuses to cancel a finished job with a 400", async () => {
    await seedImport(PERSONAL, "completed");
    const res = await call("POST", pathFor("personal", "import/cancel"), "owner");
    expect(res.status).toBe(400);
  });

  it("answers 500 when the cancel can't be recorded", async () => {
    vi.mocked(cancelImportJob).mockResolvedValueOnce(storageError());
    await expectInternalError(await call("POST", pathFor("personal", "import/cancel"), "owner"));
  });

  it.each([
    ["cancelling", "Import cancelled"],
    ["cloning", "Import cancellation requested"],
  ])("cancels a %s job: %s", async (status, message) => {
    await seedImport(PERSONAL, status);
    const res = await call("POST", pathFor("personal", "import/cancel"), "owner");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { message: string }).message).toBe(message);
  });
});
