/**
 * Deleting a finished workspace a week after its change merged (SI-242): the
 * daily sweep's early delete, and the project setting that turns it off.
 */
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runTtlSweep } from "../src/queue/ttl-sweep";
import { FINISHED_WORKSPACE_KEEP_DAYS } from "../src/services/workspace-cleanup";
import { createAgent } from "../src/storage/agents";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "Test" });
const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROJECT_ID = "proj_app";
const EVALUATED = "a".repeat(40);
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

async function setup(projectExtra: Record<string, unknown> = {}) {
  const sqlite = makeSqliteD1();
  const raw = sqlite.raw;
  const kv = makeFakeKV();
  const deleted: string[] = [];
  const env = {
    DB: sqlite.db,
    STATE: kv,
    ARTIFACTS: { delete: async (name: string) => void deleted.push(name) },
  } as unknown as Env;
  for (const [id, username] of [
    ["usr_admin", "admin"],
    ["usr_writer", "writer"],
  ] as const) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, `${username}@test`, username, await hashToken(`stratum_user_${id}_token`));
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  await addOrgMember(env.DB, logger, org.data.id, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, org.data.id, "usr_writer", "member");
  const project = {
    id: PROJECT_ID,
    name: "app",
    slug: "app",
    namespace: "@acme",
    ownerId: org.data.id,
    ownerType: "org",
    visibility: "private",
    remote: "https://artifacts.test/acme-app.git",
    createdAt: daysAgo(100),
    ...projectExtra,
  };
  kv.store.set("project:@acme:app", JSON.stringify(project));

  let n = 0;
  /** A workspace made `ageDays` ago with one change in it. */
  const workspace = (
    name: string,
    change: {
      status: string;
      mergedDaysAgo?: number;
      evaluated?: string | null;
      headSha?: string;
    },
    ageDays = 20,
  ) => {
    kv.store.set(
      `workspace:${PROJECT_ID}:${name}`,
      JSON.stringify({
        name,
        remote: `https://artifacts.test/${name}.git`,
        parent: PROJECT_ID,
        createdAt: daysAgo(ageDays),
      }),
    );
    raw
      .prepare(
        `INSERT INTO changes (id, project, project_id, workspace, status, created_at, merged_at, evaluated_sha, workspace_head_sha)
         VALUES (?, '@acme/app', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `chg_${n++}`,
        PROJECT_ID,
        name,
        change.status,
        daysAgo(ageDays - 1),
        change.mergedDaysAgo === undefined ? null : daysAgo(change.mergedDaysAgo),
        change.evaluated === undefined ? EVALUATED : change.evaluated,
        change.headSha ?? null,
      );
  };
  const tips = new Map<string, string | null>();
  const readTip = vi.fn(async (_env: unknown, remote: string) =>
    tips.has(remote) ? (tips.get(remote) ?? null) : EVALUATED,
  );
  const sweep = () => runTtlSweep(env, logger, { readTip });
  const has = (name: string) => kv.store.has(`workspace:${PROJECT_ID}:${name}`);
  return { env, raw, kv, deleted, workspace, tips, readTip, sweep, has };
}

describe("the sweep's early delete of finished workspaces", () => {
  it("deletes a workspace a week after its change merged, through the marked delete path", async () => {
    const { sweep, workspace, has, deleted, raw } = await setup();
    workspace("ws-done", { status: "merged", mergedDaysAgo: FINISHED_WORKSPACE_KEEP_DAYS + 1 });
    expect(await sweep()).toEqual({ deleted: 1 });
    expect(has("ws-done")).toBe(false);
    expect(deleted).toEqual(["ws-done"]);
    // The same path an expired workspace takes: it was marked as being deleted.
    const marks = raw.prepare("SELECT workspace_key FROM workspace_deletions").all() as Array<{
      workspace_key: string;
    }>;
    expect(marks.map((m) => m.workspace_key)).toEqual([`workspace:${PROJECT_ID}:ws-done`]);
  });

  it("keeps one whose change merged 6 days ago", async () => {
    const { sweep, workspace, has, readTip } = await setup();
    workspace("ws-recent", { status: "merged", mergedDaysAgo: 6 });
    expect(await sweep()).toEqual({ deleted: 0 });
    expect(has("ws-recent")).toBe(true);
    expect(readTip).not.toHaveBeenCalled();
  });

  it("keeps one with another change still open on it", async () => {
    const { sweep, workspace, has, raw } = await setup();
    workspace("ws-busy", { status: "merged", mergedDaysAgo: 10 });
    raw
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_open', '@acme/app', ?, 'ws-busy', 'open')",
      )
      .run(PROJECT_ID);
    expect(await sweep()).toEqual({ deleted: 0 });
    expect(has("ws-busy")).toBe(true);
  });

  it("keeps one with commits after the change's evaluated commit, or whose tip can't be read", async () => {
    const { sweep, workspace, has, tips } = await setup();
    workspace("ws-moved", { status: "merged", mergedDaysAgo: 10 });
    workspace("ws-unread", { status: "merged", mergedDaysAgo: 10 });
    // No evaluated commit, even with a head recorded that matches the tip.
    workspace("ws-unknown-eval", {
      status: "merged",
      mergedDaysAgo: 10,
      evaluated: null,
      headSha: EVALUATED,
    });
    tips.set("https://artifacts.test/ws-moved.git", "b".repeat(40));
    tips.set("https://artifacts.test/ws-unread.git", null);
    expect(await sweep()).toEqual({ deleted: 0 });
    expect(has("ws-moved")).toBe(true);
    expect(has("ws-unread")).toBe(true);
    expect(has("ws-unknown-eval")).toBe(true);
  });

  it("keeps a rejected change's workspace until 30 days, since rejection has no recorded time", async () => {
    const { sweep, workspace, has } = await setup();
    workspace("ws-rejected", { status: "rejected" });
    workspace("ws-rejected-old", { status: "rejected" }, 31);
    expect(await sweep()).toEqual({ deleted: 1 });
    expect(has("ws-rejected")).toBe(true);
    expect(has("ws-rejected-old")).toBe(false);
  });

  it("keeps everything younger than 30 days when the project turned the setting off", async () => {
    const { sweep, workspace, has, readTip } = await setup({ deleteFinishedWorkspaces: false });
    workspace("ws-done", { status: "merged", mergedDaysAgo: 10 });
    workspace("ws-old", { status: "merged", mergedDaysAgo: 35 }, 40);
    expect(await sweep()).toEqual({ deleted: 1 });
    expect(has("ws-done")).toBe(true);
    // The 30-day rule still applies.
    expect(has("ws-old")).toBe(false);
    expect(readTip).not.toHaveBeenCalled();
  });
});

describe("the Delete finished workspaces setting", () => {
  async function session(env: Env, userId: string) {
    const s = await createSession(env.DB, userId, logger, true, {});
    if (!s.success) throw s.error;
    return `stratum_session=${s.data.id}`;
  }

  function send(env: Env, path: string, init: RequestInit & { cookie?: string } = {}) {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("Cookie", init.cookie);
    headers.set("Origin", ORIGIN);
    return worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
  }

  const PATH = "/api/projects/@acme/app/workspace-cleanup";

  it("lets a project admin turn it off and on, from the page's form and as JSON, audited", async () => {
    const { env, kv, raw } = await setup();
    const cookie = await session(env, "usr_admin");
    const off = await send(env, PATH, {
      method: "POST",
      cookie,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "",
      redirect: "manual",
    });
    expect(off.status).toBe(302);
    expect(off.headers.get("Location")).toBe("/@acme/app/settings?workspaces=off#workspaces");
    expect(JSON.parse(kv.store.get("project:@acme:app") as string).deleteFinishedWorkspaces).toBe(
      false,
    );

    const on = await send(env, PATH, {
      method: "POST",
      headers: {
        Authorization: "Bearer stratum_user_usr_admin_token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ deleteFinishedWorkspaces: true });
    const stored = JSON.parse(kv.store.get("project:@acme:app") as string);
    expect(stored.deleteFinishedWorkspaces).toBe(true);
    // Everything else on the project is kept.
    expect(stored.remote).toBe("https://artifacts.test/acme-app.git");
    const audits = raw
      .prepare(
        "SELECT detail FROM audit_log WHERE action = 'project.workspace_cleanup_changed' ORDER BY rowid",
      )
      .all() as Array<{ detail: string }>;
    expect(audits.map((a) => JSON.parse(a.detail))).toEqual([
      { enabled: false },
      { enabled: true },
    ]);
  });

  it("refuses a writer who isn't an admin, an agent, and a body that isn't a boolean", async () => {
    const { env, kv } = await setup();
    const writer = await send(env, PATH, {
      method: "POST",
      headers: {
        Authorization: "Bearer stratum_user_usr_writer_token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect([403, 404]).toContain(writer.status);
    const agent = await createAgent(env.DB, "usr_admin", "bot", logger);
    if (!agent.success) throw agent.error;
    const asAgent = await send(env, PATH, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agent.data.plaintext}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect([401, 403]).toContain(asAgent.status);
    const bad = await send(env, PATH, {
      method: "POST",
      headers: {
        Authorization: "Bearer stratum_user_usr_admin_token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: "no" }),
    });
    expect(bad.status).toBe(400);
    expect(
      JSON.parse(kv.store.get("project:@acme:app") as string).deleteFinishedWorkspaces,
    ).toBeUndefined();
  });

  it("shows the card on the settings page to an admin, ticked by default", async () => {
    const { env } = await setup();
    const res = await send(env, "/@acme/app/settings", {
      cookie: await session(env, "usr_admin"),
      headers: { Accept: "text/html" },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="/api/projects/@acme/app/workspace-cleanup"');
    expect(html).toMatch(/name="enabled" checked/);
  });
});
