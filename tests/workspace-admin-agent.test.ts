/**
 * The admin override on workspaces is for a person only (SI-427). An org
 * admin, signed in as themselves, may write any member's workspace on the
 * org's projects; an agent acting for that admin may not: it writes the
 * workspaces its owner created, like any agent, and gets the same 404 as any
 * non-creator elsewhere.
 *
 * The whole Worker runs over SQLite with the production migrations; the
 * Artifacts binding is `helpers/fake-artifacts-namespace.ts` (real git
 * repositories in memory), so commits are real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Many requests here are refused on purpose; their log lines say nothing.
vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  const silent: import("../src/utils/logger").Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => silent,
  };
  return { ...actual, createLogger: () => silent };
});

import worker from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { getProjectById } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import type { Env, ProjectEntry, WorkspaceEntry } from "../src/types";
import { canWriteWorkspace } from "../src/utils/authz";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { type FakeArtifacts, makeFakeArtifacts } from "./helpers/fake-artifacts-namespace";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const WORKSPACES = "/api/workspaces/@acme/app/workspaces";
const logger = createLogger({ component: "workspace-admin-agent" });

let pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (promise: Promise<unknown>) => {
    pending.push(promise.catch(() => {}));
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let artifacts: FakeArtifacts;
let projectId = "";
const tokens: Record<string, string> = {};

function must<T>(result: { success: true; data: T } | { success: false; error: Error }): T {
  if (!result.success) throw result.error;
  return result.data;
}

async function call(who: string, method: string, path: string, body?: unknown): Promise<Response> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { Authorization: `Bearer ${tokens[who]}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    ctx,
  );
  while (pending.length > 0) await Promise.all(pending.splice(0));
  return res;
}

function commitBody(path: string) {
  return { projectId, message: `Add ${path}`, files: { [path]: `${path}\n` } };
}

async function headOf(workspace: string): Promise<string | undefined> {
  return artifacts.repos.get(workspace)?.repo.ref("refs/heads/main");
}

async function workspaceNames(): Promise<string[]> {
  const res = await call("admin", "GET", WORKSPACES);
  const body = (await res.json()) as { workspaces: Array<{ name: string }> };
  return body.workspaces.map((workspace) => workspace.name).sort();
}

/** The four writes to a workspace this test tries, by name, with their answers. */
async function writes(who: string, workspace: string): Promise<Record<string, number>> {
  return {
    update: (await call(who, "POST", `${WORKSPACES}/${workspace}/update`, {})).status,
    "remote-credential": (
      await call(who, "POST", `${WORKSPACES}/${workspace}/remote-credential`, {})
    ).status,
    commit: (await call(who, "POST", `/api/workspaces/${workspace}/commit`, commitBody("x.txt")))
      .status,
    "commit-parts": (
      await call(who, "POST", `/api/workspaces/${workspace}/commit-parts`, {
        projectId,
        kind: "diff",
        part: 1,
        data: "x",
        sha256: "0".repeat(64),
      })
    ).status,
  };
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  pending = [];
  artifacts = makeFakeArtifacts(() => undefined);
  env = { DB: sqlite.db, STATE: makeFakeKV(), ARTIFACTS: artifacts.binding } as unknown as Env;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      return artifacts.serve(url, init) ?? new Response("unexpected", { status: 599 });
    }),
  );

  for (const who of ["owner", "admin", "writer"]) {
    sqlite.raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(`usr_${who}`, `${who}@example.com`, who, await hashToken(`legacy-${who}`));
  }
  const org = must(await createOrg(env.DB, logger, "usr_owner", "Acme", "acme"));
  await addOrgMember(env.DB, logger, org.id, "usr_owner", "admin");
  await addOrgMember(env.DB, logger, org.id, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, org.id, "usr_writer", "member");
  const writers = must(await createTeam(env.DB, logger, org.id, "Writers", "writers", "write"));
  await addTeamMember(env.DB, logger, writers.id, "usr_writer");
  for (const who of ["owner", "admin", "writer"]) {
    tokens[who] = must(
      await createApiToken(env.DB, logger, {
        userId: `usr_${who}`,
        name: who,
        scope: "read_write",
      }),
    ).plaintext;
  }
  tokens.agent = must(await createAgent(env.DB, "usr_admin", "admin-bot", logger)).plaintext;

  const created = await call("owner", "POST", "/api/projects", {
    name: "app",
    org: "acme",
    visibility: "private",
    files: { "README.md": "# app\n" },
  });
  expect(created.status).toBe(201);
  projectId = ((await created.json()) as { id: string }).id;

  // The writer's workspace, the admin's own (made as a person) and the agent's.
  expect((await call("writer", "POST", WORKSPACES, { name: "ws-writer" })).status).toBe(201);
  expect((await call("admin", "POST", WORKSPACES, { name: "ws-admin" })).status).toBe(201);
  expect((await call("agent", "POST", WORKSPACES, { name: "ws-agent" })).status).toBe(201);
  vi.mocked(fetch).mockClear();
});

describe("an org admin's agent", () => {
  it("is refused on another member's workspace, and writes nothing", async () => {
    const head = await headOf("ws-writer");
    expect(await writes("agent", "ws-writer")).toEqual({
      update: 404,
      "remote-credential": 404,
      commit: 404,
      "commit-parts": 404,
    });
    expect((await call("agent", "DELETE", `${WORKSPACES}/ws-writer`)).status).toBe(404);
    expect(
      (await call("agent", "DELETE", `/api/workspaces/ws-writer?projectId=${projectId}`)).status,
    ).toBe(404);
    expect(await headOf("ws-writer")).toBe(head);
    expect(await workspaceNames()).toContain("ws-writer");
  });

  it("is answered as the writer's other colleagues are", async () => {
    // A writer who didn't create a workspace gets the same answers.
    expect((await call("writer", "POST", WORKSPACES, { name: "ws-writer-2" })).status).toBe(201);
    expect(await writes("agent", "ws-writer-2")).toEqual(await writes("agent", "ws-writer"));
  });

  it("still writes the workspaces its owner created, as a person or through it", async () => {
    for (const workspace of ["ws-admin", "ws-agent"]) {
      const head = await headOf(workspace);
      const committed = await call(
        "agent",
        "POST",
        `/api/workspaces/${workspace}/commit`,
        commitBody(`${workspace}.txt`),
      );
      expect(committed.status, workspace).toBe(200);
      expect(await headOf(workspace)).not.toBe(head);
      const credential = await call(
        "agent",
        "POST",
        `${WORKSPACES}/${workspace}/remote-credential`,
        {},
      );
      expect(credential.status, workspace).toBe(201);
      expect((await call("agent", "DELETE", `${WORKSPACES}/${workspace}`)).status, workspace).toBe(
        200,
      );
    }
    expect(await workspaceNames()).not.toContain("ws-admin");
    expect(await workspaceNames()).not.toContain("ws-agent");
  });
});

describe("an org admin, as a person", () => {
  it("still writes another member's workspace through the admin override", async () => {
    const head = await headOf("ws-writer");
    const committed = await call(
      "admin",
      "POST",
      "/api/workspaces/ws-writer/commit",
      commitBody("admin.txt"),
    );
    expect(committed.status).toBe(200);
    expect(await headOf("ws-writer")).not.toBe(head);
    expect((await call("admin", "POST", `${WORKSPACES}/ws-writer/update`, {})).status).toBe(200);
    expect(
      (await call("admin", "POST", `${WORKSPACES}/ws-writer/remote-credential`, {})).status,
    ).toBe(201);
    expect((await call("admin", "DELETE", `${WORKSPACES}/ws-writer`)).status).toBe(200);
    expect(await workspaceNames()).not.toContain("ws-writer");
  });
});

describe("canWriteWorkspace on a workspace with no recorded creator", () => {
  const legacy = (project: ProjectEntry): WorkspaceEntry => ({
    name: "ws-legacy",
    remote: `https://acct.artifacts.cloudflare.net/git/x/${project.id}-ws-legacy.git`,
    parent: project.id,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const unbound = { kind: "unbound" } as const;

  it("lets an org admin in as a person, and not their agent", async () => {
    const project = must(await getProjectById(env.STATE, projectId, logger));
    const workspace = legacy(project);
    expect(await canWriteWorkspace(env.DB, project, workspace, unbound, "usr_admin")).toBe(true);
    expect(
      await canWriteWorkspace(env.DB, project, workspace, unbound, undefined, "usr_admin"),
    ).toBe(false);
    expect(await canWriteWorkspace(env.DB, project, workspace, unbound, "usr_writer")).toBe(false);
  });

  it("lets the owner's agent in on the owner's personal project, where no one else writes", async () => {
    const personal: ProjectEntry = {
      id: "0f8fad5b-d9cb-469f-a165-70867728950e",
      name: "mine",
      slug: "mine",
      namespace: "@admin",
      ownerId: "usr_admin",
      ownerType: "user",
      remote: "https://acct.artifacts.cloudflare.net/git/x/mine.git",
      createdAt: "2026-01-01T00:00:00.000Z",
      visibility: "private",
    };
    const workspace = legacy(personal);
    expect(
      await canWriteWorkspace(env.DB, personal, workspace, unbound, undefined, "usr_admin"),
    ).toBe(true);
    expect(
      await canWriteWorkspace(env.DB, personal, workspace, unbound, undefined, "usr_writer"),
    ).toBe(false);
  });
});
