/**
 * SI-132: bring a workspace up to date with its project's default branch from
 * the API and MCP, so an agent that cannot push a git merge stops rebuilding
 * its change after every `.github/` merge.
 *
 * Two halves. The merge rules run against real in-memory repositories: what
 * counts as up to date, a fast-forward, a merge, and a conflict that names its
 * files and moves nothing. The route runs through the real application (auth,
 * the MCP dispatcher, the workspaces router) against SQLite with every
 * migration applied, with only the git network step stubbed: who may update,
 * that the answer carries what landed, that every open change is evaluated
 * again, and that each update is audited.
 */
import git from "isomorphic-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "test-artifacts-token" })),
    updateWorkspaceFromProject: vi.fn(),
  };
});

import app from "../src/index";
import { createAgent } from "../src/storage/agents";
import { commitLanded } from "../src/storage/commit-landed";
import {
  type DeepenFetch,
  type NodeFS,
  type WorkspaceUpdate,
  mergeProjectTipIntoWorkspace,
  updateWorkspaceFromProject,
} from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import type { Env, ProjectEntry, WorkspaceEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { ok } from "../src/utils/result";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

// ── The merge, against real repositories ─────────────────────────────────

const DIR = "/repo";
const author = { name: "t", email: "t@x.com", timestamp: 1_700_000_000, timezoneOffset: 0 };
type GitFS = Parameters<typeof git.init>[0]["fs"];

async function initRepo(): Promise<{ fs: NodeFS; gfs: GitFS }> {
  const fs = new MemoryFS().toNodeFS() as unknown as NodeFS;
  const gfs = fs as GitFS;
  await git.init({ fs: gfs, dir: DIR, defaultBranch: "main" });
  return { fs, gfs };
}

async function commitFiles(gfs: GitFS, files: Record<string, string>, message = "c") {
  for (const [path, content] of Object.entries(files)) {
    const slash = path.lastIndexOf("/");
    if (slash > 0) {
      await (gfs as unknown as NodeFS).promises
        .mkdir(`${DIR}/${path.slice(0, slash)}`, { recursive: true } as never)
        .catch(() => {});
    }
    await (gfs as unknown as NodeFS).promises.writeFile(`${DIR}/${path}`, content);
    await git.add({ fs: gfs, dir: DIR, filepath: path });
  }
  return git.commit({ fs: gfs, dir: DIR, message, author });
}

/**
 * A workspace (`main`) and the project's tip (`refs/remotes/project/main`)
 * sharing a base commit. `project` and `workspace` are the files each side
 * commits on top of the base; an empty map leaves that side at the base.
 */
async function forked(
  base: Record<string, string>,
  project: Record<string, string>,
  workspace: Record<string, string>,
) {
  const { fs, gfs } = await initRepo();
  const baseOid = await commitFiles(gfs, base, "base");
  let projectTip = baseOid;
  if (Object.keys(project).length > 0) projectTip = await commitFiles(gfs, project, "project");
  await git.writeRef({ fs: gfs, dir: DIR, ref: "refs/remotes/project/main", value: projectTip });
  await git.writeRef({ fs: gfs, dir: DIR, ref: "refs/heads/main", value: baseOid, force: true });
  await git.checkout({ fs: gfs, dir: DIR, ref: "main", force: true });
  let workspaceTip = baseOid;
  if (Object.keys(workspace).length > 0) {
    workspaceTip = await commitFiles(gfs, workspace, "workspace");
  }
  return { fs, gfs, baseOid, projectTip, workspaceTip };
}

function noDeepen(): { workspace: DeepenFetch; project: DeepenFetch } & {
  calls: () => number;
} {
  let calls = 0;
  const fn: DeepenFetch = async () => {
    calls++;
    return ok(undefined);
  };
  return { workspace: fn, project: fn, calls: () => calls };
}

async function merge(fs: NodeFS, projectTip: string, deepen = noDeepen()) {
  return mergeProjectTipIntoWorkspace(
    fs,
    DIR,
    {
      branch: "main",
      projectTip,
      projectRef: "refs/remotes/project/main",
      message: "Merge main into workspace ws",
      startDepth: 50,
      maxDepth: 500,
      deepen,
    },
    logger,
  );
}

async function headOf(gfs: GitFS) {
  return git.resolveRef({ fs: gfs, dir: DIR, ref: "main" });
}

describe("mergeProjectTipIntoWorkspace (real git, in-memory)", () => {
  it("is up to date when the workspace already holds the project's tip", async () => {
    const { fs, gfs, workspaceTip, baseOid } = await forked(
      { "a.txt": "a\n" },
      {},
      { "b.txt": "b\n" },
    );
    const result = await merge(fs, baseOid);
    expect(result).toEqual({ success: true, data: { kind: "up-to-date", commit: workspaceTip } });
    expect(await headOf(gfs)).toBe(workspaceTip);
  });

  it("fast-forwards a workspace with no commits of its own", async () => {
    const { fs, gfs, projectTip } = await forked({ "a.txt": "a\n" }, { "a.txt": "a2\n" }, {});
    const result = await merge(fs, projectTip);
    expect(result).toEqual({ success: true, data: { kind: "fast-forwarded", commit: projectTip } });
    expect(await headOf(gfs)).toBe(projectTip);
  });

  it("reports everything a multi-commit fast-forward brought in, not only its last commit", async () => {
    const { fs, gfs } = await initRepo();
    const baseOid = await commitFiles(gfs, { "a.txt": "a\n" }, "base");
    await commitFiles(gfs, { "b.txt": "b\n" }, "project 1");
    const projectTip = await commitFiles(gfs, { "c.txt": "c\n" }, "project 2");
    await git.writeRef({ fs: gfs, dir: DIR, ref: "refs/remotes/project/main", value: projectTip });
    await git.writeRef({ fs: gfs, dir: DIR, ref: "refs/heads/main", value: baseOid, force: true });
    await git.checkout({ fs: gfs, dir: DIR, ref: "main", force: true });
    const result = await merge(fs, projectTip);
    if (!result.success || result.data.kind !== "fast-forwarded") throw new Error("expected ff");
    const landed = await commitLanded(fs, DIR, result.data.commit, logger, [], baseOid);
    if (!landed.success) throw landed.error;
    expect(landed.data.paths.map((p) => [p.path, p.change])).toEqual([
      ["b.txt", "added"],
      ["c.txt", "added"],
    ]);
  });

  it("joins both sides with a merge commit whose first parent is the workspace's head", async () => {
    const { fs, gfs, projectTip, workspaceTip } = await forked(
      { "a.txt": "a\n", ".github/ci.yml": "v1\n" },
      { ".github/ci.yml": "v2\n" },
      { "src/x.ts": "x\n" },
    );
    const result = await merge(fs, projectTip);
    if (!result.success || result.data.kind !== "merged") throw new Error("expected a merge");
    const { commit } = await git.readCommit({ fs: gfs, dir: DIR, oid: result.data.commit });
    expect(commit.parent).toEqual([workspaceTip, projectTip]);
    expect(commit.message.trim()).toBe("Merge main into workspace ws");
    expect(await headOf(gfs)).toBe(result.data.commit);

    // What the update brought in: the project's .github edit, and not the
    // workspace's own file, which was already there.
    const landed = await commitLanded(fs, DIR, result.data.commit, logger, [], workspaceTip);
    if (!landed.success) throw landed.error;
    expect(landed.data.paths.map((p) => [p.path, p.change])).toEqual([
      [".github/ci.yml", "modified"],
    ]);
  });

  it("names the clashing files on a conflict and leaves the workspace where it was", async () => {
    const { fs, gfs, projectTip, workspaceTip } = await forked(
      { "a.txt": "line\n", "b.txt": "b\n" },
      { "a.txt": "project\n" },
      { "a.txt": "workspace\n" },
    );
    const result = await merge(fs, projectTip);
    expect(result).toEqual({ success: true, data: { kind: "conflict", conflicts: ["a.txt"] } });
    expect(await headOf(gfs)).toBe(workspaceTip);
  });

  it("calls unrelated, complete histories a conflict without fetching more", async () => {
    const { fs, gfs } = await initRepo();
    const workspaceTip = await commitFiles(gfs, { "a.txt": "a\n" }, "ws root");
    // A second root, on its own branch: no shared ancestor at all.
    await git.branch({ fs: gfs, dir: DIR, ref: "other", checkout: false });
    await git.writeRef({
      fs: gfs,
      dir: DIR,
      ref: "refs/heads/other",
      value: await git.writeCommit({
        fs: gfs,
        dir: DIR,
        commit: {
          message: "project root\n",
          tree: (await git.readCommit({ fs: gfs, dir: DIR, oid: workspaceTip })).commit.tree,
          parent: [],
          author,
          committer: author,
        },
      }),
      force: true,
    });
    const projectTip = await git.resolveRef({ fs: gfs, dir: DIR, ref: "other" });
    await git.writeRef({ fs: gfs, dir: DIR, ref: "refs/remotes/project/main", value: projectTip });
    const deepen = noDeepen();
    const result = await merge(fs, projectTip, deepen);
    expect(result).toEqual({ success: true, data: { kind: "conflict", conflicts: [] } });
    expect(deepen.calls()).toBe(0);
    expect(await headOf(gfs)).toBe(workspaceTip);
  });
});

// ── The route ────────────────────────────────────────────────────────────

const ORIGIN = "https://stratum.test";
const OWNER = "usr_owner";
const OTHER = "usr_other";
const OWNER_TOKEN = fakeCredential("stratum_user_", "0123456789abcdef0123456789abcdef");
const OTHER_TOKEN = fakeCredential("stratum_user_", "f".repeat(32));
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const update = vi.mocked(updateWorkspaceFromProject);

let env: Env;
let sent: unknown[];

function project(): ProjectEntry {
  return {
    id: PROJECT_ID,
    name: "mine",
    slug: "mine",
    namespace: "@owner",
    ownerId: OWNER,
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/@owner/mine.git",
    createdAt: new Date().toISOString(),
    visibility: "private",
  };
}

async function putWorkspace(name: string, createdByUserId: string): Promise<void> {
  const entry: WorkspaceEntry = {
    name,
    remote: `https://acct.artifacts.cloudflare.net/git/@owner/mine-${name}.git`,
    parent: PROJECT_ID,
    createdAt: new Date().toISOString(),
    branchName: name,
    createdByUserId,
  };
  await env.STATE.put(`workspace:${PROJECT_ID}:${name}`, JSON.stringify(entry));
}

async function putChange(
  id: string,
  workspace: string,
  status: string,
  baseSha: string | null = null,
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO changes (id, project, project_id, workspace, status, created_at, base_sha) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, "@owner/mine", PROJECT_ID, workspace, status, new Date().toISOString(), baseSha)
    .run();
}

async function statusOf(id: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT status FROM changes WHERE id = ?")
    .bind(id)
    .first<{ status: string }>();
  return row?.status;
}

async function post(path: string, bearer: string): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}` },
    }),
    env,
  );
}

const UPDATE_PATH = "/api/workspaces/@owner/mine/workspaces/ws/update";

const MERGED: WorkspaceUpdate = {
  status: "merged",
  previousHead: "a".repeat(40),
  head: "b".repeat(40),
  projectTip: "c".repeat(40),
  landed: { tree: "d".repeat(40), paths: [{ path: ".github/ci.yml", change: "modified" }] },
};

beforeEach(async () => {
  const made = makeSqliteD1();
  sent = [];
  env = {
    DB: made.db,
    STATE: makeFakeKV(),
    ARTIFACTS: { delete: vi.fn(async () => {}) },
    EVALUATION_QUEUE: { send: vi.fn(async (m: unknown) => void sent.push(m)) },
  } as unknown as Env;
  for (const [id, username, token] of [
    [OWNER, "owner", OWNER_TOKEN],
    [OTHER, "other", OTHER_TOKEN],
  ] as const) {
    await made.db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const entry = project();
  await env.STATE.put(`project:${entry.namespace}:${entry.slug}`, JSON.stringify(entry));
  await env.STATE.put(`project-id:${entry.id}`, JSON.stringify(entry));
  await putWorkspace("ws", OWNER);
  vi.clearAllMocks();
  update.mockResolvedValue({ success: true, data: MERGED });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/workspaces/:ns/:slug/workspaces/:name/update", () => {
  it("merges the project's default branch, answers with what landed and evaluates every open change again", async () => {
    await putChange("chg_open", "ws", "needs_changes");
    await putChange("chg_promoted", "ws", "promoted");
    await putChange("chg_merged", "ws", "merged");
    await putChange("chg_external", "ws", "external");
    await putChange("chg_elsewhere", "ws2", "accepted");

    const res = await post(UPDATE_PATH, OWNER_TOKEN);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      head: string;
      previousHead: string;
      projectTip: string;
      landed: unknown;
      evaluations: Array<{ changeId: string; status: string; wasPromoted?: boolean }>;
    };
    expect(body.status).toBe("merged");
    expect(body.head).toBe(MERGED.status === "merged" ? MERGED.head : "");
    expect(body.landed).toEqual(MERGED.status === "merged" ? MERGED.landed : undefined);

    // Only the project's own default branch, read with the project's remote:
    // nothing from the request reaches the merge.
    expect(update).toHaveBeenCalledTimes(1);
    const args = update.mock.calls[0]?.[0];
    expect(args?.projectRemote).toBe(project().remote);
    expect(args?.branch).toBe("main");
    expect(args?.workspaceRemote).toContain("mine-ws.git");

    const evaluated = body.evaluations.map((e) => e.changeId).sort();
    expect(evaluated).toEqual(["chg_open", "chg_promoted"]);
    expect(body.evaluations.find((e) => e.changeId === "chg_promoted")?.wasPromoted).toBe(true);
    expect(await statusOf("chg_open")).toBe("evaluating");
    expect(await statusOf("chg_promoted")).toBe("evaluating");
    expect(await statusOf("chg_merged")).toBe("merged");
    expect(await statusOf("chg_external")).toBe("external");
    expect(await statusOf("chg_elsewhere")).toBe("accepted");
    expect(sent).toHaveLength(2);

    const audit = await env.DB.prepare(
      "SELECT action, actor_type, actor_id, subject, detail FROM audit_log WHERE action = 'workspace.updated'",
    ).first<{ actor_type: string; actor_id: string; subject: string; detail: string }>();
    expect(audit?.actor_type).toBe("user");
    expect(audit?.actor_id).toBe(OWNER);
    expect(audit?.subject).toBe("ws");
    const detail = JSON.parse(audit?.detail ?? "{}") as Record<string, unknown>;
    expect(detail.outcome).toBe("merged");
    expect((detail.reevaluated as string[]).sort()).toEqual(["chg_open", "chg_promoted"]);
  });

  it("changes nothing on a conflict and names the clashing files", async () => {
    await putChange("chg_open", "ws", "needs_changes");
    update.mockResolvedValue({
      success: true,
      data: {
        status: "conflict",
        head: "a".repeat(40),
        projectTip: "c".repeat(40),
        conflicts: ["src/a.ts", ".github/ci.yml"],
      },
    });
    const res = await post(UPDATE_PATH, OWNER_TOKEN);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string; conflicts: string[] };
    expect(body.code).toBe("WORKSPACE_UPDATE_CONFLICT");
    // The code leads the text too, since an MCP client passes on only the text.
    expect(body.error.startsWith("WORKSPACE_UPDATE_CONFLICT:")).toBe(true);
    expect(body.conflicts).toEqual(["src/a.ts", ".github/ci.yml"]);
    expect(body.error).toContain("src/a.ts");
    expect(await statusOf("chg_open")).toBe("needs_changes");
    expect(sent).toHaveLength(0);
  });

  it("when up to date, evaluates only the changes not yet evaluated against the project tip", async () => {
    // Evaluated against the current tip: left alone, however its workspace
    // has moved since, so an update is no way to re-run gates at will.
    await putChange("chg_current", "ws", "accepted", "c".repeat(40));
    // Left behind by an earlier update that moved the head but never started
    // its evaluation: picked up now.
    await putChange("chg_behind", "ws", "accepted", "e".repeat(40));
    update.mockResolvedValue({
      success: true,
      data: { status: "up-to-date", head: "a".repeat(40), projectTip: "c".repeat(40) },
    });
    const res = await post(UPDATE_PATH, OWNER_TOKEN);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      evaluations: Array<{ changeId: string; status: string }>;
    };
    expect(body.status).toBe("up_to_date");
    expect(body.evaluations.map((e) => [e.changeId, e.status])).toEqual([
      ["chg_behind", "evaluating"],
    ]);
    expect(await statusOf("chg_current")).toBe("accepted");
    expect(await statusOf("chg_behind")).toBe("evaluating");
    expect(sent).toHaveLength(1);
  });

  it("says the evaluations are incomplete when the open changes cannot be read", async () => {
    await env.DB.prepare("ALTER TABLE changes RENAME TO changes_unreadable").run();
    const res = await post(UPDATE_PATH, OWNER_TOKEN);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; evaluationsIncomplete?: boolean };
    expect(body.status).toBe("merged");
    expect(body.evaluationsIncomplete).toBe(true);
  });

  it("answers 404 to someone who cannot write the workspace, without touching it", async () => {
    // Another user, on the owner's private project: not found, not forbidden.
    expect((await post(UPDATE_PATH, OTHER_TOKEN)).status).toBe(404);
    // A workspace the project does not have.
    expect(
      (await post("/api/workspaces/@owner/mine/workspaces/missing/update", OWNER_TOKEN)).status,
    ).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses a malformed workspace name before any work", async () => {
    const res = await post("/api/workspaces/@owner/mine/workspaces/..%2Fx/update", OWNER_TOKEN);
    expect([400, 404]).toContain(res.status);
    expect(update).not.toHaveBeenCalled();
  });

  it("says to try again when a push landed while the update ran", async () => {
    update.mockResolvedValue({
      success: false,
      error: Object.assign(new Error("The workspace moved"), {
        code: "WORKSPACE_MOVED",
        statusCode: 409,
      }) as never,
    });
    const res = await post(UPDATE_PATH, OWNER_TOKEN);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("WORKSPACE_MOVED");
  });

  it("is a tool an agent can call over MCP", async () => {
    await putChange("chg_open", "ws", "needs_changes");
    const agent = await createAgent(env.DB, OWNER, "builder", logger);
    if (!agent.success) throw agent.error;
    const res = await app.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${agent.data.plaintext}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "stratum_update_workspace",
            arguments: { project: "@owner/mine", workspace: "ws" },
          },
        }),
      }),
      env,
    );
    const reply = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(reply.result?.isError, text).toBeFalsy();
    const body = JSON.parse(text) as { status: string; evaluations: unknown[] };
    expect(body.status).toBe("merged");
    expect(body.evaluations).toHaveLength(1);

    const audit = await env.DB.prepare(
      "SELECT actor_type, actor_id FROM audit_log WHERE action = 'workspace.updated'",
    ).first<{ actor_type: string; actor_id: string }>();
    expect(audit).toEqual({ actor_type: "agent", actor_id: agent.data.agent.id });
  });
});
