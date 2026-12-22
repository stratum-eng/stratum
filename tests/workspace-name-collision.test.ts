/**
 * SI-312: a workspace's storage repo is named after the workspace alone, in a
 * namespace every project shares. Creating a named workspace whose name is
 * already used, here or by another project, is a 409 that names no project,
 * never a 500, and never touches the other project's workspace.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { getWorkspace } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { createLogger } from "../src/utils/logger";

vi.mock("../src/storage/deletion", () => ({ isTargetDeleting: vi.fn(async () => false) }));

const OWNER_TOKEN = "stratum_user_owner000000000000000000";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async (_db: unknown, token: string) =>
    token === OWNER_TOKEN
      ? { success: true, data: { id: "user_owner", email: "o@x.io", username: "owner" } }
      : { success: false, error: { message: "not found" } },
  ),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

const HOST = "https://acct.artifacts.cloudflare.net/git/stratum";
const remoteOf = (name: string) => `${HOST}/${name}.git`;

const [ALPHA, BETA]: [ProjectEntry, ProjectEntry] = [
  {
    id: "0f1e2d3c-4b5a-4978-8765-43210fedcba9",
    name: "alpha",
    slug: "alpha",
    namespace: "@owner",
    ownerId: "user_owner",
    ownerType: "user",
    remote: remoteOf("owner-alpha"),
    createdAt: new Date().toISOString(),
    visibility: "private",
  },
  {
    id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    name: "beta",
    slug: "beta",
    namespace: "@owner",
    ownerId: "user_owner",
    ownerType: "user",
    remote: remoteOf("owner-beta"),
    createdAt: new Date().toISOString(),
    visibility: "private",
  },
];
const PROJECTS = [ALPHA, BETA];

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
        .filter((k) => (prefix ? k.startsWith(prefix) : true))
        .map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

/**
 * Artifacts with one flat namespace of repo names, as the real binding has:
 * forking to a name that exists throws, as it does there.
 */
function makeArtifacts(failFork?: Error) {
  const repos = new Set(["owner-alpha", "owner-beta"]);
  const fork = vi.fn(async (name: string) => {
    if (failFork) throw failFork;
    if (repos.has(name)) throw new Error(`Repository '${name}' already exists`);
    repos.add(name);
    return { name, remote: remoteOf(name), token: "t?expires=9999999999" };
  });
  const binding = {
    get: vi.fn(async (name: string) => (repos.has(name) ? { name, fork } : null)),
    delete: vi.fn(async (name: string) => repos.delete(name)),
  };
  return { binding: binding as unknown as Env["ARTIFACTS"], repos, fork };
}

async function makeEnv(failFork?: Error) {
  const artifacts = makeArtifacts(failFork);
  const env = {
    ARTIFACTS: artifacts.binding,
    STATE: makeKV(),
    DB: {} as D1Database,
  } as Env;
  for (const project of PROJECTS) {
    await env.STATE.put(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));
  }
  return { env, artifacts };
}

async function create(env: Env, slug: string, name?: string): Promise<Response> {
  return await app.fetch(
    new Request(`http://localhost/api/workspaces/@owner/${slug}/workspaces`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(name === undefined ? {} : { name }),
    }),
    env,
  );
}

const logger = createLogger({ requestId: "test" });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("creating a named workspace whose name is in use (SI-312)", () => {
  it("answers 409 when another project's workspace has the name, and leaves that one alone", async () => {
    const { env } = await makeEnv();
    const first = await create(env, "alpha", "shared-name");
    expect(first.status).toBe(201);
    const before = await getWorkspace(env.STATE, ALPHA.id, "shared-name", logger);

    const second = await create(env, "beta", "shared-name");
    expect(second.status).toBe(409);
    const text = await second.text();
    expect(JSON.parse(text)).toEqual({
      error:
        'The workspace name "shared-name" is already in use. Pick another name, or leave the name out to get a generated one.',
      code: "WORKSPACE_NAME_TAKEN",
    });
    // Nothing about the project that holds the name.
    expect(text).not.toContain("alpha");
    expect(text).not.toContain(ALPHA.id);

    // The second project gets no workspace record, and the first keeps its own.
    const beta = await getWorkspace(env.STATE, BETA.id, "shared-name", logger);
    expect(beta.success).toBe(false);
    const after = await getWorkspace(env.STATE, ALPHA.id, "shared-name", logger);
    expect(after).toEqual(before);
  });

  it("answers 409 for a name already used in the same project, without forking", async () => {
    const { env, artifacts } = await makeEnv();
    expect((await create(env, "alpha", "mine")).status).toBe(201);
    expect(artifacts.fork).toHaveBeenCalledTimes(1);

    const again = await create(env, "alpha", "mine");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("WORKSPACE_NAME_TAKEN");
    expect(artifacts.fork).toHaveBeenCalledTimes(1);
  });

  it("answers a generic 502 when the fork fails for another reason", async () => {
    const { env } = await makeEnv(new Error("upstream unavailable: internal detail"));
    const res = await create(env, "alpha", "fresh-name");
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: "Could not create the workspace's repository. Try again.",
      code: "ARTIFACTS_ERROR",
      // A 5xx carries the request id it was logged under (SI-372).
      requestId: res.headers.get("X-Request-Id"),
    });
    expect(text).not.toContain("internal detail");
    const record = await getWorkspace(env.STATE, ALPHA.id, "fresh-name", logger);
    expect(record.success).toBe(false);
  });

  it("still creates a workspace with a generated name when none is given", async () => {
    const { env } = await makeEnv();
    const res = await create(env, "beta");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { workspace: string; remote: string };
    expect(body.workspace).toMatch(/^ws-\d+$/);
    expect(body.remote).toBe(remoteOf(body.workspace));
  });
});
