/**
 * Bulk import (SI-288): a job's status lives in KV, so any isolate reads it;
 * the create answer and the stored job say the same status; a job is only
 * ever shown to its owner; and a batch can target an org the caller can write
 * to, by the same rule single import uses.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BULK_IMPORT_NAMESPACE_REFUSAL, bulkImportRouter } from "../src/routes/bulk-import";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { getProjectByPath } from "../src/storage/state";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
};

const USERS = {
  alice: "usr_alice",
  bob: "usr_bob",
  carol: "usr_carol",
} as const;
type Who = keyof typeof USERS;

let env: Env;
let kv: ReturnType<typeof makeFakeKV>;
let orgId = "";

function appFor(router: typeof bulkImportRouter, who: Who) {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    c.set("userId", USERS[who]);
    c.set("username", who);
    await next();
  });
  app.route("/api/bulk-import", router);
  return app;
}

async function start(who: Who, repos: unknown[], router = bulkImportRouter) {
  const res = await appFor(router, who).request(
    "/api/bulk-import",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repos }),
    },
    env,
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { jobId: string; status: string };
}

async function status(who: Who, jobId: string, router = bulkImportRouter) {
  return appFor(router, who).request(`/api/bulk-import/${jobId}`, {}, env);
}

/** Poll until the batch has finished and written its final status. */
async function finished(who: Who, jobId: string) {
  let body: { status: string; errors?: Array<{ repo: string; error: string }> } = {
    status: "processing",
  };
  await vi.waitFor(
    async () => {
      const res = await status(who, jobId);
      body = (await res.json()) as typeof body;
      expect(body.status).not.toBe("processing");
    },
    { timeout: 5000, interval: 50 },
  );
  return body;
}

beforeEach(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("Unavailable", { status: 503 })),
  );
  const { db } = makeSqliteD1();
  kv = makeFakeKV();
  env = {
    DB: db,
    STATE: kv,
    ARTIFACTS: {
      create: async (name: string) => ({
        name,
        remote: `https://artifacts.test/${name}.git`,
        token: "tok",
      }),
      delete: async () => true,
    },
    IMPORT_QUEUE: { send: async () => {} },
  } as unknown as Env;
  for (const [who, id] of Object.entries(USERS)) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${who}@test`, who, `hash-${id}`)
      .run();
  }
  // Alice administers acme, Bob is a plain member, Carol is not in it.
  const org = await createOrg(db, logger, USERS.alice, "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(db, logger, orgId, USERS.alice, "admin");
  await addOrgMember(db, logger, orgId, USERS.bob, "member");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const repo = (namespace: string, slug: string) => ({
  url: `https://github.com/octo/${slug}`,
  namespace,
  slug,
  branch: "main",
});

describe("bulk import into an org (SI-288)", () => {
  it("lets an org admin import into the org, owned by the org", async () => {
    const { jobId } = await start("alice", [repo("@acme", "api"), repo("@alice", "mine")]);
    const done = await finished("alice", jobId);
    expect(done.errors).toBeUndefined();
    expect(done.status).toBe("completed");
    const project = await getProjectByPath(env.STATE, "@acme", "api", logger);
    expect(project.success && project.data).toMatchObject({ ownerType: "org", ownerId: orgId });
    const own = await getProjectByPath(env.STATE, "@alice", "mine", logger);
    expect(own.success && own.data).toMatchObject({ ownerType: "user", ownerId: USERS.alice });
  });

  it.each([
    ["a plain member", "bob"],
    ["someone outside the org", "carol"],
  ] as const)("refuses %s, with the rule in the message", async (_label, who) => {
    const { jobId } = await start(who, [repo("@acme", "api")]);
    const done = await finished(who, jobId);
    expect(done.status).toBe("failed");
    expect(done.errors).toEqual([
      { repo: "https://github.com/octo/api", error: BULK_IMPORT_NAMESPACE_REFUSAL },
    ]);
    expect((await getProjectByPath(env.STATE, "@acme", "api", logger)).success).toBe(false);
  });

  it("refuses another user's namespace the same way", async () => {
    const { jobId } = await start("carol", [repo("@alice", "squat")]);
    const done = await finished("carol", jobId);
    expect(done.errors?.[0]?.error).toBe(BULK_IMPORT_NAMESPACE_REFUSAL);
  });
});

describe("bulk import job status (SI-288)", () => {
  it("answers creation with the status the stored job has", async () => {
    const created = await start("alice", [repo("@alice", "one")]);
    const stored = JSON.parse(kv.store.get(`bulk-import:${created.jobId}`) ?? "{}") as {
      status: string;
    };
    expect(created.status).toBe("processing");
    expect(stored.status).toBe(created.status);
    await finished("alice", created.jobId);
  });

  it("reads a job from another isolate, while it runs and once it is done", async () => {
    const { jobId } = await start("alice", [repo("@alice", "one"), repo("@alice", "two")]);
    // A fresh copy of the module has none of the first one's memory, as a
    // request landing on another isolate would.
    vi.resetModules();
    const fresh = (await import("../src/routes/bulk-import")).bulkImportRouter;
    const running = await status("alice", jobId, fresh);
    expect(running.status).toBe(200);
    expect(((await running.json()) as { jobId: string }).jobId).toBe(jobId);

    await finished("alice", jobId);
    const done = (await (await status("alice", jobId, fresh)).json()) as {
      status: string;
      successfulRepos: number;
    };
    expect(done).toMatchObject({ status: "completed", successfulRepos: 2 });
  });

  it("stores the job and the owner's index for a week, then they are gone", async () => {
    const put = vi.spyOn(kv, "put");
    const { jobId } = await start("alice", [repo("@alice", "one")]);
    await finished("alice", jobId);
    const ttls = put.mock.calls
      .filter(
        ([key]) =>
          key === `bulk-import:${jobId}` ||
          (key.startsWith(`bulk-import-user:${USERS.alice}:`) && key.endsWith(`:${jobId}`)),
      )
      .map(([, , opts]) => (opts as { expirationTtl?: number } | undefined)?.expirationTtl);
    expect(ttls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(ttls)).toEqual(new Set([7 * 24 * 60 * 60]));

    // KV drops an expired key; the job then reads as not found.
    kv.store.delete(`bulk-import:${jobId}`);
    expect((await status("alice", jobId)).status).toBe(404);
  });

  it("never shows a job to anyone but its owner, nor lists it for them", async () => {
    const { jobId } = await start("alice", [repo("@alice", "one")]);
    await finished("alice", jobId);

    // Not found, rather than forbidden, so an id says nothing about existence.
    expect((await status("bob", jobId)).status).toBe(404);
    const bobs = await appFor(bulkImportRouter, "bob").request("/api/bulk-import", {}, env);
    expect(((await bobs.json()) as { jobs: unknown[] }).jobs).toEqual([]);

    const alices = await appFor(bulkImportRouter, "alice").request("/api/bulk-import", {}, env);
    const listed = (await alices.json()) as { jobs: Array<{ jobId: string }> };
    expect(listed.jobs.map((job) => job.jobId)).toEqual([jobId]);
  });

  it("lists both of two batches started at the same moment, newest first", async () => {
    const [a, b] = await Promise.all([
      start("alice", [repo("@alice", "one")]),
      start("alice", [repo("@alice", "two")]),
    ]);
    await finished("alice", a.jobId);
    await finished("alice", b.jobId);
    const res = await appFor(bulkImportRouter, "alice").request("/api/bulk-import", {}, env);
    const listed = (await res.json()) as { jobs: Array<{ jobId: string }> };
    expect(new Set(listed.jobs.map((job) => job.jobId))).toEqual(new Set([a.jobId, b.jobId]));
  });

  it("tries the final write again when KV refuses it", async () => {
    const { jobId } = await start("alice", [repo("@alice", "one")]);
    const realPut = kv.put.bind(kv);
    let refused = 0;
    vi.spyOn(kv, "put").mockImplementation(async (key, value, opts) => {
      // Refuse the first write that records the finished job.
      if (
        key === `bulk-import:${jobId}` &&
        refused === 0 &&
        !String(value).includes('"processing"')
      ) {
        refused++;
        throw new Error("KV PUT failed: 429 Too Many Requests");
      }
      return realPut(key, value, opts);
    });
    const done = await finished("alice", jobId);
    expect(refused).toBe(1);
    expect(done.status).toBe("completed");
  });

  it("starts nothing and holds no id when the job can't be stored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      vi.spyOn(kv, "put").mockRejectedValue(new Error("KV unavailable"));
      const req = appFor(bulkImportRouter, "alice").request(
        "/api/bulk-import",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repos: [repo("@alice", "one")] }),
        },
        env,
      );
      await vi.runAllTimersAsync();
      const res = await req;
      expect(res.status).toBe(500);
      expect((await getProjectByPath(env.STATE, "@alice", "one", logger)).success).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads an id that isn't a job id as not found without touching KV", async () => {
    const get = vi.spyOn(kv, "get");
    expect((await status("alice", "not-a-job")).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("bulk import repository URLs (SI-373)", () => {
  async function post(repos: unknown[]) {
    return appFor(bulkImportRouter, "alice").request(
      "/api/bulk-import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repos }),
      },
      env,
    );
  }

  it.each([
    "http://github.com/octo/api",
    "http://gitlab.com/octo/tools/api",
    "http://bitbucket.org/octo/api",
    "git@github.com:octo/api.git",
  ])("refuses %s, as single import does, and starts nothing", async (url) => {
    const put = vi.spyOn(kv, "put");
    const res = await post([{ url, namespace: "@alice", slug: "api", branch: "main" }]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    expect(JSON.stringify(body)).toContain(url);
    expect(JSON.stringify(body)).toContain("https://");
    expect(put).not.toHaveBeenCalled();
    expect((await getProjectByPath(env.STATE, "@alice", "api", logger)).success).toBe(false);
  });

  it("refuses the whole batch when one entry is http://", async () => {
    const res = await post([
      repo("@alice", "one"),
      { url: "http://github.com/octo/two", namespace: "@alice", slug: "two", branch: "main" },
    ]);
    expect(res.status).toBe(400);
    expect((await getProjectByPath(env.STATE, "@alice", "one", logger)).success).toBe(false);
  });

  it("still takes an https:// URL on each provider", async () => {
    const { jobId } = await start("alice", [
      { url: "https://github.com/octo/gh", namespace: "@alice", slug: "gh", branch: "main" },
      { url: "https://gitlab.com/octo/tools/gl", namespace: "@alice", slug: "gl", branch: "main" },
      { url: "https://bitbucket.org/octo/bb", namespace: "@alice", slug: "bb", branch: "main" },
    ]);
    const done = await finished("alice", jobId);
    expect(done.errors).toBeUndefined();
    expect(done.status).toBe("completed");
  });
});
