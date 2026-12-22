/**
 * The mirror alert sweep (SI-339): closes push-mirror and mirror-lag alerts
 * that a failed close, a disable racing an in-flight push, or a missing KV
 * marker left open, and keeps every alert whose mirror is still stuck.
 *
 * D1 is real SQLite with the production migrations; KV is in memory.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mirrorAlertKey, mirrorAlertTitle, retireMirrorAlert } from "../src/github/mirror";
import { mirrorLagAlertTitle, mirrorLagKey } from "../src/services/deploy-lag";
import { parseMirrorAlertTitle, sweepMirrorAlerts } from "../src/services/mirror-alert-sweep";
import { raiseOpsAlert } from "../src/services/ops-alerts";
import { createIssue, listIssues, SYSTEM_AUTHOR_ID } from "../src/storage/issues";
import { upsertPushMirror } from "../src/storage/push-mirrors";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

const NOW = "2026-12-21T18:00:00.000Z";
const HEAD = "e".repeat(40);
const OLD = "d".repeat(40);
const NEW = "f".repeat(40);

const ops: ProjectEntry = {
  id: "proj_ops",
  name: "ops",
  slug: "ops",
  namespace: "@stratum",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://acct.artifacts.cloudflare.net/git/stratum__ops.git",
  createdAt: NOW,
  visibility: "private",
};

const app: ProjectEntry = {
  ...ops,
  id: "proj_app",
  name: "app",
  slug: "app",
  namespace: "@acme",
  remote: "https://acct.artifacts.cloudflare.net/git/acme__app.git",
};

const PUSH_TITLE = mirrorAlertTitle(app);
const LAG_TITLE = mirrorLagAlertTitle(app);

beforeEach(() => {
  vi.clearAllMocks();
});

/** An env whose issue UPDATEs fail while `failUpdates.on` is set. */
function makeEnv(overrides: Partial<Env> = {}) {
  const { db } = makeSqliteD1();
  const failUpdates = { on: false };
  const flaky = {
    ...db,
    prepare: (sql: string) => {
      if (failUpdates.on && /^\s*UPDATE issues/i.test(sql)) {
        throw new Error("D1 is unavailable");
      }
      return db.prepare(sql);
    },
    batch: db.batch.bind(db),
  } as unknown as D1Database;
  const kv = makeFakeKV();
  kv.store.set("project:@stratum:ops", JSON.stringify(ops));
  kv.store.set("project:@acme:app", JSON.stringify(app));
  const env = {
    DB: flaky,
    STATE: kv,
    OPS_ALERT_PROJECT: "@stratum/ops",
    ...overrides,
  } as unknown as Env;
  return { env, kv, failUpdates };
}

async function addMirror(
  env: Env,
  row: { state?: string; lastPushedSha?: string | null; enabled?: boolean } = {},
) {
  const saved = await upsertPushMirror(env.DB, logger, {
    projectId: app.id,
    namespace: app.namespace,
    slug: app.slug,
    repoOwner: "acme",
    repoName: "app",
    enabled: row.enabled ?? true,
    configuredBy: "usr_1",
  });
  if (!saved.success) throw saved.error;
  await env.DB.prepare(
    "UPDATE push_mirrors SET state = ?, last_pushed_sha = ?, enabled = ? WHERE project_id = ?",
  )
    .bind(
      row.state ?? "ok",
      row.lastPushedSha === undefined ? HEAD : row.lastPushedSha,
      (row.enabled ?? true) ? 1 : 0,
      app.id,
    )
    .run();
}

const removeMirror = (env: Env) =>
  env.DB.prepare("DELETE FROM push_mirrors WHERE project_id = ?").bind(app.id).run();

const raise = (env: Env, title: string) => raiseOpsAlert(env, logger, { title, body: "stuck" });

const openTitles = async (env: Env) => {
  const listed = await listIssues(env.DB, logger, ops.name, "open", { projectId: ops.id });
  if (!listed.success) throw listed.error;
  return listed.data.map((issue) => issue.title);
};

const sweep = (env: Env, head: string | null = HEAD) => {
  const readHead = vi.fn(async () => head);
  return { readHead, result: sweepMirrorAlerts(env, logger, { readHead }) };
};

describe("parseMirrorAlertTitle", () => {
  it("reads both mirror alert titles back into their project", () => {
    expect(parseMirrorAlertTitle(PUSH_TITLE)).toEqual({
      kind: "push",
      namespace: "@acme",
      slug: "app",
    });
    expect(parseMirrorAlertTitle(LAG_TITLE)).toEqual({
      kind: "lag",
      namespace: "@acme",
      slug: "app",
    });
    expect(parseMirrorAlertTitle(mirrorAlertTitle({ namespace: "jo", slug: "site.v2" }))).toEqual({
      kind: "push",
      namespace: "jo",
      slug: "site.v2",
    });
  });

  it("ignores every other title", () => {
    expect(parseMirrorAlertTitle("Production is behind main")).toBeNull();
    expect(parseMirrorAlertTitle(`${PUSH_TITLE} again`)).toBeNull();
    expect(parseMirrorAlertTitle("Push mirror for a/b/c has stopped pushing to GitHub")).toBeNull();
  });
});

describe("sweepMirrorAlerts (SI-339)", () => {
  it("closes an alert whose close failed while the mirror was being disabled (case 1)", async () => {
    const { env, kv, failUpdates } = makeEnv();
    await addMirror(env, { state: "failed" });
    await raise(env, PUSH_TITLE);
    await kv.put(mirrorAlertKey(app.id), NOW);

    // The admin disables the mirror; the route's close fails, so the alert and
    // its marker stay, and this mirror will never push to close them.
    await env.DB.prepare("UPDATE push_mirrors SET enabled = 0 WHERE project_id = ?")
      .bind(app.id)
      .run();
    failUpdates.on = true;
    await retireMirrorAlert(env, logger, {
      projectId: app.id,
      namespace: app.namespace,
      slug: app.slug,
    });
    expect(await openTitles(env)).toEqual([PUSH_TITLE]);
    expect(kv.store.has(mirrorAlertKey(app.id))).toBe(true);

    failUpdates.on = false;
    const { result, readHead } = sweep(env);
    expect(await result).toMatchObject({ status: "swept", closed: 1, kept: 0, failed: 0 });
    expect(await openTitles(env)).toEqual([]);
    expect(kv.store.has(mirrorAlertKey(app.id))).toBe(false);
    // A disabled mirror needs no head read.
    expect(readHead).not.toHaveBeenCalled();
  });

  it("closes an alert a run raised after the mirror was removed under it (case 2)", async () => {
    const { env, kv } = makeEnv();
    await addMirror(env);
    // The admin removes the mirror (nothing was open to retire), then a run
    // that loaded the mirror before that records its failure and raises.
    await removeMirror(env);
    await kv.put(mirrorAlertKey(app.id), NOW);
    await raise(env, PUSH_TITLE);

    const { result } = sweep(env);
    expect(await result).toMatchObject({ closed: 1, kept: 0 });
    expect(await openTitles(env)).toEqual([]);
    expect(kv.store.has(mirrorAlertKey(app.id))).toBe(false);
  });

  it("closes an alert raised without its marker once the mirror is healthy (case 3)", async () => {
    const { env, kv } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: HEAD });
    await raise(env, PUSH_TITLE);
    expect(kv.store.has(mirrorAlertKey(app.id))).toBe(false);

    const { result, readHead } = sweep(env, HEAD);
    expect(await result).toMatchObject({ closed: 1 });
    expect(readHead).toHaveBeenCalledWith(expect.objectContaining({ id: app.id }));
    expect(await openTitles(env)).toEqual([]);
  });

  it("closes a lag alert left open after the mirror was removed, and its marker", async () => {
    const { env, kv } = makeEnv();
    await raise(env, LAG_TITLE);
    await kv.put(mirrorLagKey(app.id), JSON.stringify({ head: HEAD, since: NOW, raisedAt: NOW }));

    expect(await sweep(env).result).toMatchObject({ closed: 1 });
    expect(await openTitles(env)).toEqual([]);
    expect(kv.store.has(mirrorLagKey(app.id))).toBe(false);
  });

  it("closes a lag alert once GitHub is on Stratum's head", async () => {
    const { env } = makeEnv();
    await addMirror(env, { state: "idle", lastPushedSha: HEAD });
    await raise(env, LAG_TITLE);
    expect(await sweep(env, HEAD).result).toMatchObject({ closed: 1 });
    expect(await openTitles(env)).toEqual([]);
  });

  it.each(["failed", "diverged", "retrying", "pushing"])(
    "keeps both alerts open while the mirror is %s",
    async (state) => {
      const { env, kv } = makeEnv();
      await addMirror(env, { state, lastPushedSha: HEAD });
      await raise(env, PUSH_TITLE);
      await raise(env, LAG_TITLE);
      await kv.put(mirrorAlertKey(app.id), NOW);

      const { result, readHead } = sweep(env, HEAD);
      expect(await result).toMatchObject({ closed: 0, kept: 2 });
      expect(await openTitles(env)).toHaveLength(2);
      expect(kv.store.has(mirrorAlertKey(app.id))).toBe(true);
      expect(readHead).not.toHaveBeenCalled();
    },
  );

  it("keeps alerts open while GitHub is behind Stratum, reading the head once per project", async () => {
    const { env } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: OLD });
    await raise(env, PUSH_TITLE);
    await raise(env, LAG_TITLE);

    const { result, readHead } = sweep(env, HEAD);
    expect(await result).toMatchObject({ closed: 0, kept: 2 });
    expect(await openTitles(env)).toHaveLength(2);
    expect(readHead).toHaveBeenCalledTimes(1);
  });

  it("decides a project's alerts from one mirror row and the head read after it, so a push between them can't close one on a stale head", async () => {
    const { env } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: OLD });
    await raise(env, PUSH_TITLE);
    await raise(env, LAG_TITLE);
    // The head read sees GitHub behind; then the mirror pushes that head and a
    // new merge moves Stratum on. Neither alert may close on that push.
    const readHead = vi.fn(async () => {
      await env.DB.prepare("UPDATE push_mirrors SET last_pushed_sha = ? WHERE project_id = ?")
        .bind(HEAD, app.id)
        .run();
      return HEAD;
    });
    expect(await sweepMirrorAlerts(env, logger, { readHead })).toMatchObject({
      closed: 0,
      kept: 2,
    });
    expect(readHead).toHaveBeenCalledTimes(1);
    expect(await openTitles(env)).toHaveLength(2);
  });

  it("closes both of a healthy project's alerts, reading the head again before the second", async () => {
    const { env } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: HEAD });
    await raise(env, PUSH_TITLE);
    await raise(env, LAG_TITLE);
    const { result, readHead } = sweep(env, HEAD);
    expect(await result).toMatchObject({ closed: 2, kept: 0 });
    expect(readHead).toHaveBeenCalledTimes(2);
    expect(await openTitles(env)).toEqual([]);
  });

  /** Runs `between` once, after the sweep's first close (when it clears that alert's marker). */
  function afterFirstClose(kv: ReturnType<typeof makeEnv>["kv"], between: () => Promise<void>) {
    const remove = kv.delete.bind(kv);
    let done = false;
    kv.delete = async (key: string) => {
      await remove(key);
      if (!done) {
        done = true;
        await between();
      }
    };
  }

  it("keeps a project's next alert open when its mirror fails after the first close", async () => {
    const { env, kv } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: HEAD });
    await raise(env, PUSH_TITLE);
    await raise(env, LAG_TITLE);
    afterFirstClose(kv, async () => {
      await env.DB.prepare("UPDATE push_mirrors SET state = 'failed' WHERE project_id = ?")
        .bind(app.id)
        .run();
    });
    const { result, readHead } = sweep(env, HEAD);
    expect(await result).toMatchObject({ closed: 1, kept: 1 });
    expect(readHead).toHaveBeenCalledTimes(1);
    expect(await openTitles(env)).toHaveLength(1);
  });

  it("keeps a project's next alert open when Stratum's head moves after the first close", async () => {
    const { env, kv } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: HEAD });
    await raise(env, PUSH_TITLE);
    await raise(env, LAG_TITLE);
    let head = HEAD;
    // A merge lands on Stratum after the first close; the mirror row is unchanged.
    afterFirstClose(kv, async () => {
      head = NEW;
    });
    const readHead = vi.fn(async () => head);
    expect(await sweepMirrorAlerts(env, logger, { readHead })).toMatchObject({
      closed: 1,
      kept: 1,
    });
    expect(readHead).toHaveBeenCalledTimes(2);
    expect(await openTitles(env)).toHaveLength(1);
  });

  it("keeps a project's next alert open when the head can't be read again after the first close", async () => {
    const { env, kv } = makeEnv();
    await addMirror(env, { state: "ok", lastPushedSha: HEAD });
    await raise(env, PUSH_TITLE);
    await raise(env, LAG_TITLE);
    let fail = false;
    afterFirstClose(kv, async () => {
      fail = true;
    });
    const readHead = vi.fn(async () => {
      if (fail) throw new Error("storage down");
      return HEAD;
    });
    expect(await sweepMirrorAlerts(env, logger, { readHead })).toMatchObject({
      closed: 1,
      kept: 1,
    });
  });

  it("keeps a project's next alert open when its mirror pushes again, or comes back, after the first close", async () => {
    const pushed = makeEnv();
    await addMirror(pushed.env, { state: "ok", lastPushedSha: HEAD });
    await raise(pushed.env, PUSH_TITLE);
    await raise(pushed.env, LAG_TITLE);
    afterFirstClose(pushed.kv, async () => {
      await pushed.env.DB.prepare(
        "UPDATE push_mirrors SET last_pushed_sha = ? WHERE project_id = ?",
      )
        .bind(OLD, app.id)
        .run();
    });
    expect(await sweep(pushed.env, HEAD).result).toMatchObject({ closed: 1, kept: 1 });

    const added = makeEnv();
    await raise(added.env, PUSH_TITLE);
    await raise(added.env, LAG_TITLE);
    afterFirstClose(added.kv, async () => {
      await addMirror(added.env, { state: "failed", lastPushedSha: OLD });
    });
    expect(await sweep(added.env, HEAD).result).toMatchObject({ closed: 1, kept: 1 });
  });

  it("closes a removed mirror's alerts when it stays removed, and keeps the rest open when its row can't be read again", async () => {
    const removed = makeEnv();
    await raise(removed.env, PUSH_TITLE);
    await raise(removed.env, LAG_TITLE);
    expect(await sweep(removed.env, HEAD).result).toMatchObject({ closed: 2, kept: 0 });

    const unreadable = makeEnv();
    await addMirror(unreadable.env, { state: "ok", lastPushedSha: HEAD });
    await raise(unreadable.env, PUSH_TITLE);
    await raise(unreadable.env, LAG_TITLE);
    afterFirstClose(unreadable.kv, async () => {
      await unreadable.env.DB.prepare("DROP TABLE push_mirrors").run();
    });
    expect(await sweep(unreadable.env, HEAD).result).toMatchObject({ closed: 1, kept: 1 });
  });

  it("keeps an alert open when the mirror never pushed or the head cannot be read", async () => {
    const { env } = makeEnv();
    await addMirror(env, { state: "idle", lastPushedSha: null });
    await raise(env, PUSH_TITLE);
    expect(await sweep(env, HEAD).result).toMatchObject({ closed: 0, kept: 1 });

    await env.DB.prepare("UPDATE push_mirrors SET last_pushed_sha = ? WHERE project_id = ?")
      .bind(HEAD, app.id)
      .run();
    expect(await sweep(env, null).result).toMatchObject({ closed: 0, kept: 1 });
    expect(await openTitles(env)).toEqual([PUSH_TITLE]);
  });

  it("keeps an alert for a project that can no longer be found", async () => {
    const { env, kv } = makeEnv();
    await raise(env, PUSH_TITLE);
    kv.store.delete("project:@acme:app");
    expect(await sweep(env).result).toMatchObject({ closed: 0, kept: 1 });
    expect(await openTitles(env)).toEqual([PUSH_TITLE]);
  });

  it("never closes a person's issue that shares an alert's title", async () => {
    const { env } = makeEnv();
    const created = await createIssue(env.DB, logger, {
      project: ops.name,
      projectId: ops.id,
      title: PUSH_TITLE,
      body: "filed by hand",
      authorType: "user",
      authorId: "usr_1",
    });
    expect(created.success).toBe(true);
    expect(await sweep(env).result).toMatchObject({ closed: 0, kept: 0 });
    expect(await openTitles(env)).toEqual([PUSH_TITLE]);
  });

  it("leaves other alerts alone and reads no mirror when none is a mirror alert", async () => {
    const { env } = makeEnv();
    await raise(env, "Production is behind main");
    const prepare = vi.spyOn(env.DB, "prepare");
    const { result, readHead } = sweep(env);
    expect(await result).toMatchObject({ closed: 0, kept: 0 });
    expect(prepare.mock.calls.some(([sql]) => /push_mirrors/.test(String(sql)))).toBe(false);
    expect(readHead).not.toHaveBeenCalled();
    expect(await openTitles(env)).toEqual(["Production is behind main"]);
  });

  it("still reaches an alert behind more than a page of newer open issues", async () => {
    const { env } = makeEnv();
    await raise(env, PUSH_TITLE);
    for (let i = 0; i < 205; i++) {
      const filed = await createIssue(env.DB, logger, {
        project: ops.name,
        projectId: ops.id,
        title: `Unrelated ${i}`,
        body: "",
        authorType: "user",
        authorId: "usr_1",
      });
      if (!filed.success) throw filed.error;
    }
    expect(await sweep(env).result).toMatchObject({ closed: 1 });
    expect((await openTitles(env)).includes(PUSH_TITLE)).toBe(false);
  });

  it("logs a close that fails and keeps the marker, so the next tick retries", async () => {
    const { env, kv, failUpdates } = makeEnv();
    await raise(env, PUSH_TITLE);
    await kv.put(mirrorAlertKey(app.id), NOW);
    failUpdates.on = true;
    expect(await sweep(env).result).toMatchObject({ closed: 0, failed: 1 });
    expect(logger.error).toHaveBeenCalledWith(
      "Mirror alert sweep could not close an alert",
      undefined,
      expect.objectContaining({ title: PUSH_TITLE }),
    );
    expect(kv.store.has(mirrorAlertKey(app.id))).toBe(true);

    failUpdates.on = false;
    expect(await sweep(env).result).toMatchObject({ closed: 1 });
    expect(await openTitles(env)).toEqual([]);
  });

  it("does nothing when no alert project is configured", async () => {
    const { env } = makeEnv({ OPS_ALERT_PROJECT: undefined });
    expect(await sweep(env).result).toMatchObject({ status: "logged-only", closed: 0 });
  });

  it("reports a failed list without throwing", async () => {
    const { env } = makeEnv();
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1 is down");
        },
      },
    } as unknown as Env;
    expect(await sweep(broken).result).toMatchObject({ status: "failed" });
  });
});

describe("SYSTEM_AUTHOR_ID", () => {
  it("is what raiseOpsAlert files under, which the sweep relies on", async () => {
    const { env } = makeEnv();
    await raise(env, PUSH_TITLE);
    const listed = await listIssues(env.DB, logger, ops.name, "open", { projectId: ops.id });
    expect(listed.success && listed.data[0]?.authorId).toBe(SYSTEM_AUTHOR_ID);
  });
});
