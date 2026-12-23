/**
 * The org activity page (SI-334): one feed of every org project's events for a
 * member of the org, each project checked as its own Activity page checks it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { parseActivityCursor } from "../src/routes/org-activity-page";
import { changeTitlesById, changeTitlesForProjects } from "../src/routes/ui";
import { listEventsForProjects } from "../src/storage/events";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let orgId: string;
const cookies = { admin: "", member: "", outsider: "" };

async function session(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId, logger, true, {});
  if (!s.success) throw s.error;
  return `stratum_session=${s.data.id}`;
}

async function get(path: string, cookie = ""): Promise<Response> {
  const headers = new Headers({ Accept: "text/html" });
  if (cookie) headers.set("Cookie", cookie);
  return worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env, ctx);
}

async function page(path: string, cookie: string): Promise<string> {
  const res = await get(path, cookie);
  expect(res.status).toBe(200);
  return res.text();
}

async function addProject(
  id: string,
  slug: string,
  opts: {
    namespace?: string;
    ownerId?: string;
    ownerType?: string;
    importCompleted?: boolean;
  } = {},
) {
  const namespace = opts.namespace ?? "@acme";
  await env.STATE.put(
    `project:${namespace}:${slug}`,
    JSON.stringify({
      id,
      name: slug,
      slug,
      namespace,
      ownerId: opts.ownerId ?? orgId,
      ownerType: opts.ownerType ?? "org",
      visibility: "private",
      remote: `https://acct.artifacts.cloudflare.net/git/x/${slug}.git`,
      createdAt: "2026-11-01T00:00:00.000Z",
      ...(opts.importCompleted !== undefined ? { importCompleted: opts.importCompleted } : {}),
    }),
  );
}

let seq = 0;
function addEvent(
  projectId: string | null,
  type: string,
  createdAt: string,
  payload: Record<string, unknown> = {},
  id = `evt_${String(++seq).padStart(4, "0")}`,
  actor: { type: "user" | "agent" | "system"; id?: string } = { type: "user", id: "usr_member" },
): string {
  raw
    .prepare(
      `INSERT INTO events (id, type, project, project_id, actor_type, actor_id, payload, status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'processed', 1, ?)`,
    )
    .run(
      id,
      type,
      projectId ?? "legacy",
      projectId,
      actor.type,
      actor.id ?? null,
      JSON.stringify(payload),
      createdAt,
    );
  return id;
}

const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** The issue titles on a page, in the order shown. */
function issueTitles(html: string): string[] {
  return [...html.matchAll(/#\d+ (T-[A-Za-z0-9-]+)/g)].map((m) => m[1] ?? "");
}

function olderHref(html: string): string | undefined {
  const match = html.match(/href="([^"]*before=[^"]*)"[^>]*>\s*Older/);
  return match?.[1]?.replace(/&amp;/g, "&");
}

beforeEach(async () => {
  seq = 0;
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = { DB: sqlite.db, STATE: makeFakeKV() } as unknown as Env;
  for (const [id, username] of [
    ["usr_admin", "ari"],
    ["usr_member", "mo"],
    ["usr_outsider", "otto"],
  ] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(`legacy-${id}`))
      .run();
  }
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  await addOrgMember(env.DB, logger, orgId, "usr_admin", "admin");
  await addOrgMember(env.DB, logger, orgId, "usr_member", "member");

  await addProject("prj_api", "api");
  await addProject("prj_web", "web");
  // Still importing: only writers (here the admin) can read it.
  await addProject("prj_draft", "draft", { importCompleted: false });
  // Another account's project, in another namespace.
  await addProject("prj_side", "side", {
    namespace: "@otto",
    ownerId: "usr_outsider",
    ownerType: "user",
  });

  cookies.admin = await session("usr_admin");
  cookies.member = await session("usr_member");
  cookies.outsider = await session("usr_outsider");
});

describe("GET /orgs/:slug/activity", () => {
  it("interleaves the org projects' events by time, each naming and linking its project", async () => {
    addEvent("prj_api", "issue.opened", at(0), { issueNumber: 1, title: "T-api-first" });
    addEvent("prj_web", "issue.opened", at(1), { issueNumber: 7, title: "T-web-middle" });
    addEvent("prj_api", "issue.opened", at(2), { issueNumber: 2, title: "T-api-last" });
    addEvent("prj_side", "issue.opened", at(3), { issueNumber: 3, title: "T-side" });
    addEvent(null, "issue.opened", at(4), { issueNumber: 4, title: "T-legacy" });

    const html = await page("/orgs/acme/activity", cookies.member);
    expect(issueTitles(html)).toEqual(["T-api-last", "T-web-middle", "T-api-first"]);
    expect(html).toContain('href="/@acme/api/activity"');
    expect(html).toContain('href="/@acme/web/activity"');
    // Each issue link points at its own project.
    expect(html).toContain('href="/@acme/web/issues/7"');
    expect(html).toContain('href="/@acme/api/issues/2"');
    expect(html).not.toContain("/@acme/api/issues/7");
  });

  it("names a change by its title from the event's own project", async () => {
    raw
      .prepare(
        "INSERT INTO changes (id, project, workspace, project_id, title) VALUES (?, ?, ?, ?, ?)",
      )
      .run("chg_api1", "@acme/api", "ws-1", "prj_api", "Fix the login redirect");
    addEvent("prj_api", "change.merged", at(1), { changeId: "chg_api1" });
    // The same change id claimed by another project's event gets no title.
    addEvent("prj_web", "change.rejected", at(2), { changeId: "chg_api1" });
    const html = await page("/orgs/acme/activity", cookies.member);
    expect(html).toMatch(/Merged <a href="\/changes\/chg_api1">Fix the login redirect<\/a>/);
    expect(html).toMatch(/Rejected <a href="\/changes\/chg_api1">chg_api1<\/a>/);
  });

  it("leaves out a project the viewer can't read: its events and its name", async () => {
    addEvent("prj_api", "issue.opened", at(1), { issueNumber: 1, title: "T-api" });
    addEvent("prj_draft", "issue.opened", at(2), { issueNumber: 1, title: "T-draft-secret" });

    const member = await page("/orgs/acme/activity", cookies.member);
    expect(member).toContain("T-api");
    expect(member).not.toContain("T-draft-secret");
    expect(member).not.toContain("draft");

    // Its filter is refused like a project that doesn't exist.
    expect((await get("/orgs/acme/activity?project=draft", cookies.member)).status).toBe(400);

    const admin = await page("/orgs/acme/activity", cookies.admin);
    expect(admin).toContain("T-draft-secret");
  });

  it("is a 404 for anyone outside the org, and for a signed-out visitor", async () => {
    addEvent("prj_api", "issue.opened", at(1), { issueNumber: 1, title: "T-api" });
    for (const cookie of [cookies.outsider, ""]) {
      const res = await get("/orgs/acme/activity", cookie);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("T-api");
    }
    expect((await get("/orgs/nope/activity", cookies.member)).status).toBe(404);
  });

  it("filters by project", async () => {
    addEvent("prj_api", "issue.opened", at(1), { issueNumber: 1, title: "T-api" });
    addEvent("prj_web", "issue.opened", at(2), { issueNumber: 2, title: "T-web" });
    const html = await page("/orgs/acme/activity?project=web", cookies.member);
    expect(issueTitles(html)).toEqual(["T-web"]);
    expect(html).toContain('<option value="web" selected="">');
    expect(html).toContain('href="/orgs/acme/activity">Clear filters');
    expect((await get("/orgs/acme/activity?project=side", cookies.member)).status).toBe(400);
  });

  it("filters by event type", async () => {
    addEvent("prj_api", "change.merged", at(1), { changeId: "chg_1", commit: "abcdef1234" });
    addEvent("prj_web", "issue.opened", at(2), { issueNumber: 2, title: "T-web" });
    addEvent("prj_web", "change.merged", at(3), { changeId: "chg_2", commit: "1234567abc" });
    const html = await page("/orgs/acme/activity?type=change.merged", cookies.member);
    expect(issueTitles(html)).toEqual([]);
    expect(html).toContain("as abcdef1");
    expect(html).toContain("as 1234567");
    expect(html).toContain("Showing merges");

    const both = await page("/orgs/acme/activity?type=change.merged&project=web", cookies.member);
    expect(both).toContain("as 1234567");
    expect(both).not.toContain("as abcdef1");
  });

  it("answers 400 for a filter or cursor it doesn't know", async () => {
    for (const query of [
      "type=bogus",
      "type=change.merged%27--",
      "project=nope",
      "before=garbage",
      "before=2026-12-20T10:00:00.000Z",
      "before=2026-12-20T10:00:00.000Z~evt_1~x",
      "before=2026-13-40T10:00:00.000Z~evt_1",
      "before=2026-12-20%2010:00:00~evt_1",
      "before=2026-12-20T10:00:00.000Z~chg_1",
      "before=2026-12-20T10:00:00.000Z~evt_1%27%20OR%201=1",
    ]) {
      const res = await get(`/orgs/acme/activity?${query}`, cookies.member);
      expect(res.status, query).toBe(400);
    }
    // An empty value is the form's "All".
    expect((await get("/orgs/acme/activity?project=&type=", cookies.member)).status).toBe(200);
  });

  it("pages with no duplicates or gaps, also across equal timestamps", async () => {
    const expected: string[] = [];
    // 130 events, three to a timestamp, alternating projects.
    for (let i = 0; i < 130; i++) {
      const minute = Math.floor(i / 3);
      const time = `2026-12-20T${String(10 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`;
      const title = `T-${i}`;
      addEvent(i % 2 === 0 ? "prj_api" : "prj_web", "issue.opened", time, {
        issueNumber: i + 1,
        title,
      });
      expected.push(title);
    }
    // Newest first; equal times by id, descending (ids rise with i).
    expected.reverse();

    const seen: string[] = [];
    let path: string | undefined = "/orgs/acme/activity";
    let pages = 0;
    while (path !== undefined) {
      const html = await page(path, cookies.member);
      seen.push(...issueTitles(html));
      if (pages > 0) expect(html).toContain(">Newest<");
      path = olderHref(html);
      pages += 1;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(130);
  });

  it("keeps the filters on the Older link", async () => {
    for (let i = 0; i < 55; i++) {
      addEvent("prj_web", "issue.opened", at(i % 60), { issueNumber: i + 1, title: `T-w${i}` });
      addEvent("prj_api", "issue.opened", at(i % 60), { issueNumber: i + 1, title: `T-a${i}` });
    }
    const html = await page("/orgs/acme/activity?project=web", cookies.member);
    const older = olderHref(html);
    expect(older).toMatch(/^\/orgs\/acme\/activity\?project=web&before=/);
    const next = await page(older ?? "", cookies.member);
    const titles = issueTitles(next);
    expect(titles).toHaveLength(5);
    expect(titles.every((title) => title.startsWith("T-w"))).toBe(true);
  });

  it("shows an empty org the empty state with the import link", async () => {
    const empty = await createOrg(env.DB, logger, "usr_admin", "Quiet", "quiet");
    if (!empty.success) throw empty.error;
    await addOrgMember(env.DB, logger, empty.data.id, "usr_member", "member");
    const html = await page("/orgs/quiet/activity", cookies.member);
    expect(html).toContain("No activity yet.");
    expect(html).toContain('href="/new"');
    expect(html).not.toContain("activity-list");
  });

  it("keeps writer-only events from a member who can only read the project", async () => {
    addEvent("prj_api", "issue.opened", at(1), { issueNumber: 1, title: "T-api" });
    addEvent(
      "prj_api",
      "mirror.failed",
      at(2),
      { repo: "acme/api-mirror", reason: "secret upstream error" },
      undefined,
      { type: "system" },
    );
    addEvent(
      "prj_api",
      "sync.completed",
      at(3),
      { commit: "abc1234def", error: "raw failure text" },
      undefined,
      { type: "system" },
    );

    const member = await page("/orgs/acme/activity", cookies.member);
    expect(member).toContain("T-api");
    expect(member).toContain("Synced from upstream");
    expect(member).not.toContain("Push mirror");
    expect(member).not.toContain("acme/api-mirror");
    // Not offered as a filter either, and asking for it lists nothing.
    expect(member).not.toContain("Push mirror failures");
    const filtered = await page("/orgs/acme/activity?type=mirror.failed", cookies.member);
    expect(filtered).toContain("No activity matches these filters.");

    const admin = await page("/orgs/acme/activity", cookies.admin);
    expect(admin).toContain("Push mirror to acme/api-mirror failed");
  });

  it("is linked from the members page and from an org project's activity page", async () => {
    const members = await page("/orgs/acme/members", cookies.admin);
    expect(members).toContain('href="/orgs/acme/activity"');

    const project = await page("/@acme/api/activity", cookies.member);
    expect(project).toContain('href="/orgs/acme/activity"');

    // A project the user owns has no org to link.
    const own = await page("/@otto/side/activity", cookies.outsider);
    expect(own).not.toContain("/orgs/");

    // The org page links back to Members for an admin only.
    expect(await page("/orgs/acme/activity", cookies.admin)).toContain('href="/orgs/acme/members"');
    expect(await page("/orgs/acme/activity", cookies.member)).not.toContain(
      'href="/orgs/acme/members"',
    );
  });

  it("shows the owner the admin page even with no member row", async () => {
    raw.prepare("DELETE FROM org_members WHERE org_id = ? AND user_id = ?").run(orgId, "usr_admin");
    const res = await get("/orgs/acme/activity", cookies.admin);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('href="/orgs/acme/members"');
  });
});

describe("listEventsForProjects", () => {
  it("pages small batches across equal timestamps and many projects", async () => {
    const ids: string[] = [];
    // 120 projects: more than one query's worth of ids.
    const projectIds = Array.from({ length: 120 }, (_, i) => `prj_${i}`);
    for (let i = 0; i < 25; i++) {
      ids.push(addEvent(projectIds[(i * 7) % 120] ?? "", "issue.opened", at(i % 4)));
    }
    addEvent(null, "issue.opened", at(9));
    const expected = [...ids].sort((a, b) => {
      const ta = at(ids.indexOf(a) % 4);
      const tb = at(ids.indexOf(b) % 4);
      return ta === tb ? (a < b ? 1 : -1) : ta < tb ? 1 : -1;
    });

    const seen: string[] = [];
    let before: { createdAt: string; id: string } | undefined;
    for (let round = 0; round < 10; round++) {
      const result = await listEventsForProjects(env.DB, logger, {
        groups: [{ projectIds }],
        ...(before !== undefined ? { before } : {}),
        limit: 4,
      });
      if (!result.success) throw result.error;
      seen.push(...result.data.events.map((e) => e.id));
      const last = result.data.events[result.data.events.length - 1];
      if (!result.data.hasMore || last === undefined) break;
      before = { createdAt: last.createdAt, id: last.id };
    }
    expect(seen).toEqual(expected);
  });

  it("leaves a group's excluded types out and skips it for a type it excludes", async () => {
    addEvent("prj_a", "mirror.failed", at(1));
    addEvent("prj_b", "mirror.failed", at(2));
    addEvent("prj_b", "issue.opened", at(3));
    const result = await listEventsForProjects(env.DB, logger, {
      groups: [
        { projectIds: ["prj_a"] },
        { projectIds: ["prj_b"], excludeTypes: ["mirror.failed"] },
      ],
    });
    if (!result.success) throw result.error;
    expect(result.data.events.map((e) => [e.projectId, e.type])).toEqual([
      ["prj_b", "issue.opened"],
      ["prj_a", "mirror.failed"],
    ]);
    const typed = await listEventsForProjects(env.DB, logger, {
      groups: [{ projectIds: ["prj_b"], excludeTypes: ["mirror.failed"] }],
      type: "mirror.failed",
    });
    expect(typed.success && typed.data.events).toEqual([]);
  });
});

describe("parseActivityCursor", () => {
  it("takes a time and an event id, and nothing else", () => {
    expect(parseActivityCursor("2026-12-20T10:00:00.000Z~evt_abc123")).toEqual({
      createdAt: "2026-12-20T10:00:00.000Z",
      id: "evt_abc123",
    });
    expect(parseActivityCursor("2026-12-20T10:00:00Z~evt_1")).toBeNull();
    expect(parseActivityCursor("2026-02-30T10:00:00.000Z~evt_1")).toBeNull();
    expect(parseActivityCursor("~evt_1")).toBeNull();
    expect(parseActivityCursor(`2026-12-20T10:00:00.000Z~evt_${"a".repeat(65)}`)).toBeNull();
  });
});

describe("changeTitlesForProjects (SI-452)", () => {
  const api = { id: "prj_api", name: "api" };
  const web = { id: "prj_web", name: "web" };

  it("gives each project the titles changeTitlesById would, from one query", async () => {
    const { db, raw: sqlite } = makeSqliteD1();
    const insert = sqlite.prepare(
      "INSERT INTO changes (id, project, workspace, project_id, title) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("chg_api1", "api", "ws-api1", "prj_api", "Fix the login redirect");
    insert.run("chg_api2", "api", "ws-api2", "prj_api", null);
    insert.run("chg_web1", "web", "ws-web1", "prj_web", "Faster builds");
    // A row from before project ids, known only by the project's name.
    insert.run("chg_old", "web", "ws-old", null, "An old change");
    const requests = [
      { project: api, changeIds: ["chg_api1", "chg_api2", "chg_web1", "chg_api1"] },
      { project: web, changeIds: ["chg_web1", "chg_old", "chg_api1", "chg_missing"] },
    ];
    let queries = 0;
    const counted = {
      prepare: (sql: string) => {
        queries += 1;
        return db.prepare(sql);
      },
    } as unknown as D1Database;
    const titles = await changeTitlesForProjects(counted, logger, requests);
    expect(queries).toBe(1);
    expect(Object.fromEntries(titles)).toEqual({
      prj_api: { chg_api1: "Fix the login redirect", chg_api2: "ws-api2" },
      prj_web: { chg_web1: "Faster builds", chg_old: "An old change" },
    });
    for (const { project, changeIds } of requests) {
      expect(titles.get(project.id)).toEqual(
        await changeTitlesById(db, logger, project, changeIds),
      );
    }
  });

  it("reads nothing when no project names a change, and gives none when the read fails", async () => {
    const broken = makeThrowingD1("D1_ERROR: boom");
    expect(Object.fromEntries(await changeTitlesForProjects(broken, logger, []))).toEqual({});
    expect(
      Object.fromEntries(
        await changeTitlesForProjects(broken, logger, [{ project: api, changeIds: [] }]),
      ),
    ).toEqual({ prj_api: {} });
    expect(
      Object.fromEntries(
        await changeTitlesForProjects(broken, logger, [
          { project: api, changeIds: ["chg_api1"] },
          { project: web, changeIds: ["chg_web1"] },
        ]),
      ),
    ).toEqual({ prj_api: {}, prj_web: {} });
  });
});
