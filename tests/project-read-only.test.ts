/**
 * A member who can read an org project but not change it is told how to get
 * write access (SI-281), on create workspace, commit and create change. Anyone
 * who can't read keeps the refusal they had.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env, ProjectEntry } from "../src/types";
import { PROJECT_READ_ONLY_MESSAGE } from "../src/utils/authz";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "secret?expires=9999999999" })),
    cloneRepo: vi.fn(async () => ({ success: true, data: { fs: {}, dir: "/tmp/x" } })),
    commitAndPush: vi.fn(async () => ({ success: true, data: "abc123" })),
    stageWorkspaceTree: vi.fn(async () => ({ success: false, error: { message: "skip" } })),
  };
});

const READER_TOKEN = "stratum_user_reader00000000000000000";
const STRANGER_TOKEN = "stratum_user_stranger000000000000000";
const AGENT_TOKEN = "stratum_agent_reader0000000000000000";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async (_db: unknown, token: string) => {
    if (token === READER_TOKEN)
      return { success: true, data: { id: "user_reader", email: "r@x.io", username: "reader" } };
    if (token === STRANGER_TOKEN)
      return { success: true, data: { id: "user_stranger", email: "s@x.io", username: "s" } };
    return { success: false, error: { message: "not found" } };
  }),
  // An agent's owner has to exist for its token to work.
  getUser: vi.fn(async (_db: unknown, id: string) =>
    id === "user_reader"
      ? { success: true, data: { id: "user_reader", email: "r@x.io", username: "reader" } }
      : { success: false, error: { message: "not found" } },
  ),
}));

vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async (_db: unknown, token: string) => {
    if (token === AGENT_TOKEN)
      return { success: true, data: { id: "agent_1", ownerId: "user_reader" } };
    return { success: false, error: { message: "not found" } };
  }),
}));

// user_reader is an org member with read only; user_stranger isn't in the org.
vi.mock("../src/storage/orgs", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/orgs")>();
  return (await import("./helpers/org-access-mock")).withOrgAccess({
    ...actual,
    getOrgAccessLevel: vi.fn(async (_db: unknown, _logger: unknown, _orgId: string, uid: string) =>
      uid === "user_reader" ? "read" : "none",
    ),
  });
});

import { commitAndPush } from "../src/storage/git-ops";

const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";

const NO_ROWS_DB = {
  prepare: () => {
    const stmt = {
      bind: () => stmt,
      all: async () => ({ results: [] }),
      first: async () => null,
      run: async () => ({ success: true }),
    };
    return stmt;
  },
} as unknown as D1Database;

async function makeEnv(overrides: Partial<ProjectEntry> = {}): Promise<Env> {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
    list: async ({ prefix }: { prefix?: string } = {}) => ({
      keys: [...store.keys()]
        .filter((k) => (prefix ? k.startsWith(prefix) : true))
        .map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
  const project: ProjectEntry = {
    id: PROJECT_ID,
    name: "repo",
    slug: "repo",
    namespace: "@acme",
    ownerId: "org_1",
    ownerType: "org",
    remote: "https://acct.artifacts.cloudflare.net/git/@acme/repo.git",
    createdAt: new Date().toISOString(),
    visibility: "private",
    ...overrides,
  };
  await kv.put(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));
  await kv.put(`project-id:${project.id}`, JSON.stringify(project));
  await kv.put(
    `workspace:${PROJECT_ID}:myws`,
    JSON.stringify({
      name: "myws",
      remote: "https://acct.artifacts.cloudflare.net/git/@acme/myws.git",
      parent: PROJECT_ID,
      createdAt: new Date().toISOString(),
      createdByUserId: "user_reader",
    }),
  );
  return {
    ARTIFACTS: { delete: vi.fn() } as unknown as Env["ARTIFACTS"],
    STATE: kv,
    DB: NO_ROWS_DB,
  } as Env;
}

function call(token: string, path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const createWorkspace = (token: string) =>
  call(token, "/api/workspaces/%40acme/repo/workspaces", { name: "mine" });
const commit = (token: string) =>
  call(token, "/api/workspaces/myws/commit", {
    projectId: PROJECT_ID,
    message: "m",
    files: { "a.txt": "hi" },
  });
const createChange = (token: string) =>
  call(token, "/api/projects/@acme/repo/changes", { workspace: "myws", title: "t" });

async function expectReadOnly(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({
    error: PROJECT_READ_ONLY_MESSAGE,
    code: "PROJECT_READ_ONLY",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("a read-only org member trying to change a project (SI-281)", () => {
  it("is told how to get write access on create workspace, commit and create change", async () => {
    const env = await makeEnv();
    await expectReadOnly(await app.fetch(createWorkspace(READER_TOKEN), env));
    await expectReadOnly(await app.fetch(commit(READER_TOKEN), env));
    await expectReadOnly(await app.fetch(createChange(READER_TOKEN), env));
    expect(vi.mocked(commitAndPush)).not.toHaveBeenCalled();
  });

  it("gives their agent the same answer", async () => {
    const env = await makeEnv();
    await expectReadOnly(await app.fetch(createWorkspace(AGENT_TOKEN), env));
    await expectReadOnly(await app.fetch(commit(AGENT_TOKEN), env));
    await expectReadOnly(await app.fetch(createChange(AGENT_TOKEN), env));
  });

  it("leaves someone outside the org with the refusal they had", async () => {
    const env = await makeEnv();
    const ws = await app.fetch(createWorkspace(STRANGER_TOKEN), env);
    expect(ws.status).toBe(403);
    expect(await ws.json()).not.toMatchObject({ code: "PROJECT_READ_ONLY" });
    const committed = await app.fetch(commit(STRANGER_TOKEN), env);
    expect(committed.status).toBe(404);
    const change = await app.fetch(createChange(STRANGER_TOKEN), env);
    expect(change.status).toBe(403);
    expect(await change.json()).not.toMatchObject({ code: "PROJECT_READ_ONLY" });
  });

  it("doesn't tell a reader of someone's public personal project to ask an org admin", async () => {
    const env = await makeEnv({
      namespace: "@acme",
      ownerId: "user_owner",
      ownerType: "user",
      visibility: "public",
    });
    const res = await app.fetch(createWorkspace(READER_TOKEN), env);
    expect(res.status).toBe(403);
    expect(await res.json()).not.toMatchObject({ code: "PROJECT_READ_ONLY" });
  });
});
