/**
 * Query budgets for the pages people open most (SI-452).
 *
 * Each route below is requested through the whole Worker, signed in with a
 * browser session, against a real SQLite D1 wrapped so every query is counted
 * (tests/helpers/counting-d1.ts). The same fixture is seeded twice: once at
 * 1x and once with ten times as many orgs, projects, changes, members, teams,
 * events, invites and credentials. Two rules hold for every route:
 *
 *  1. Its query count stays within the budget in BUDGETS.
 *  2. Its query count does not grow with the data: the 10x count equals the
 *     1x count. A page that runs one query per project, change or member (an
 *     N+1) fails here long before it is slow in production, where every D1
 *     query is a round trip.
 *
 * A route whose count does grow, and whose fix is too big to make alongside
 * this test, is listed in GROWTH_EXCEPTIONS with its reason and what it is
 * counted per; rule 2 then lets it grow by exactly that much and no more, and
 * rule 1 still caps it.
 *
 * KV reads are not counted: projects live in KV, and listing a namespace is
 * one list call whatever the D1 counts are.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createAgent } from "../src/storage/agents";
import { createApiToken } from "../src/storage/api-tokens";
import { issueTokens, registerClient } from "../src/storage/oauth";
import { createOrgInvite } from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { writeRepoSnapshot } from "../src/storage/repo-snapshot";
import { createSession } from "../src/storage/sessions";
import { setProject } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { batchedStatements, makeCountingD1, type QueryCounts } from "./helpers/counting-d1";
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

const ORIGIN = "https://stratum.test";
const TARGET_CHANGE = "chg_target";

/** The routes under budget, by a name the failure messages use. */
const ROUTES = {
  dashboard: "/",
  "project page": "/@acme/app",
  "project change list": "/@acme/app/changes",
  "change page": `/changes/${TARGET_CHANGE}`,
  awaiting: "/awaiting",
  "org members page": "/orgs/acme/members",
  "org activity page": "/orgs/acme/activity",
  "change list API": "/api/projects/@acme/app/changes",
  // The org credentials list (SI-439): the API route the MCP tool
  // stratum_list_org_credentials calls. Org admins only; the viewer owns acme.
  "org credentials API": "/api/orgs/acme/credentials",
} as const;
type RouteName = keyof typeof ROUTES;

/**
 * The most statements and batch calls each route may make, at either scale.
 * Each is the count measured at 10x when this test was written (in the
 * comment), with a little room. Raise one only for a query the page really
 * needs, never for one per row.
 */
const BUDGETS: Record<RouteName, { statements: number; batches: number }> = {
  dashboard: { statements: 32, batches: 1 }, // 30 statements, 0 batches at 10x
  "project page": { statements: 10, batches: 1 }, // 9, 0
  "project change list": { statements: 12, batches: 1 }, // 11, 0
  "change page": { statements: 19, batches: 1 }, // 17, 0
  awaiting: { statements: 18, batches: 1 }, // 16, 0
  "org members page": { statements: 10, batches: 1 }, // 9, 0 (18 before SI-452's fix)
  "org activity page": { statements: 58, batches: 1 }, // 54, 0
  "change list API": { statements: 6, batches: 1 }, // 5, 0
  "org credentials API": { statements: 9, batches: 1 }, // 8, 0
};

/**
 * Routes known to run a query per row, too big a fix to make with this test.
 * Each may grow by `statementsPer` statements for each extra row of its unit
 * between 1x and 10x, and by nothing else. Every entry needs a follow-up
 * issue; remove it when that lands (the test says so once the growth stops).
 */
const GROWTH_EXCEPTIONS: Partial<
  Record<RouteName, { per: GrowthUnit; statementsPer: number; reason: string }>
> = {
  dashboard: {
    per: "org the viewer belongs to",
    statementsPer: 2,
    reason:
      "filterMemberProjects, then the awaiting count's filterWritableProjects, each read the " +
      "viewer's access to every org they belong to, one getOrgAccess query per org " +
      "(src/utils/authz.ts). Follow-up issue needed: resolve the viewer's access to all their " +
      "orgs in one query, once per request.",
  },
  awaiting: {
    per: "org the viewer belongs to",
    statementsPer: 1,
    reason:
      "filterWritableProjects reads the viewer's access to every org they belong to, one " +
      "getOrgAccess query per org (src/utils/authz.ts). Follow-up issue needed, the same as " +
      "the dashboard's.",
  },
  "org activity page": {
    per: "project in acme",
    statementsPer: 2,
    reason:
      "canReadProject and then canWriteProject for each of the org's projects, each a " +
      "getOrgAccess query for the same org and person (src/routes/org-activity-page.tsx). " +
      "Follow-up issue needed: resolve the org access once for the page, keeping " +
      "canReadProject's rules for public and still-importing projects and the second-factor " +
      "notice it records.",
  },
};

/** Text each route shows from the seeded data, at both scales. */
const SHOWN: Record<RouteName, string> = {
  dashboard: "lib-1",
  "project page": "README.md",
  "project change list": "Change chg_prj_acme0_",
  "change page": "Comment 1",
  awaiting: "Change chg_prj_",
  "org members page": "Team 0",
  "org activity page": "Change chg_prj_acme",
  "change list API": '"id":"chg_prj_acme0_',
  "org credentials API": '"kind":"api_token"',
};

interface Fixture {
  env: Env;
  counter: ReturnType<typeof makeCountingD1>;
  cookie: string;
  /** How many of each thing a growth exception is counted in. */
  sizes: Record<GrowthUnit, number>;
}

/** What a known per-row query is counted per, for GROWTH_EXCEPTIONS. */
type GrowthUnit = "org the viewer belongs to" | "project in acme";

/**
 * Seeds the fixture at `scale` times the base sizes. Every count below is
 * multiplied by the scale, so a query per row shows up as a tenfold count.
 */
async function seed(scale: number): Promise<Fixture> {
  const sqlite = makeSqliteD1();
  const counter = makeCountingD1(sqlite.db);
  const kv = makeFakeKV();
  // Seeding runs against the inner database so it is not counted; requests
  // run against the counting one.
  const db = sqlite.db;
  const env = { DB: counter.db, STATE: kv, APP_URL: ORIGIN } as unknown as Env;

  const members = Array.from({ length: 3 * scale }, (_, i) => ({
    id: `usr_m${i}`,
    username: `member${i}`,
  }));
  for (const user of [{ id: "usr_olive", username: "olive" }, ...members]) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(user.id, `${user.username}@example.test`, user.username, await hashToken(user.id))
      .run();
  }

  const org = await createOrg(db, logger, "usr_olive", "Acme", "acme");
  if (!org.success) throw org.error;
  const orgId = org.data.id;
  for (const [i, member] of members.entries()) {
    const added = await addOrgMember(db, logger, orgId, member.id, i === 0 ? "admin" : "member");
    if (!added.success) throw added.error;
  }
  for (let t = 0; t < scale; t++) {
    const team = await createTeam(db, logger, orgId, `Team ${t}`, `team-${t}`, "write");
    if (!team.success) throw team.error;
    for (const member of members.slice(t * 3, t * 3 + 3)) {
      await addTeamMember(db, logger, team.data.id, member.id);
    }
  }
  for (let i = 0; i < scale; i++) {
    await createOrgInvite(db, {
      orgId,
      role: "member",
      invitedBy: "usr_olive",
      limit: 1000,
      email: `invitee${i}@example.test`,
    });
  }

  // More orgs the viewer belongs to, each with a project, so the dashboard
  // and awaiting page read more namespaces as well as more projects.
  const otherOrgProjects: ProjectEntry[] = [];
  for (let o = 0; o < scale; o++) {
    const other = await createOrg(
      db,
      logger,
      members[0]?.id ?? "usr_olive",
      `Guild ${o}`,
      `guild-${o}`,
    );
    if (!other.success) throw other.error;
    const added = await addOrgMember(db, logger, other.data.id, "usr_olive", "member");
    if (!added.success) throw added.error;
    otherOrgProjects.push(
      projectEntry(`prj_guild${o}`, `@guild-${o}`, "tools", other.data.id, "org", true),
    );
  }

  // Org projects in @acme, the first of them `app`, and personal ones in
  // @olive, so the dashboard lists both namespaces. Every org project but
  // `app` has a GitHub repository, so the awaiting list has changes to read;
  // `app` has none, so its page makes no GitHub App call.
  const projects: ProjectEntry[] = [
    ...otherOrgProjects,
    ...Array.from({ length: 2 * scale }, (_, i) =>
      i === 0
        ? projectEntry("prj_acme0", "@acme", "app", orgId, "org")
        : projectEntry(`prj_acme${i}`, "@acme", `lib-${i}`, orgId, "org", true),
    ),
    ...Array.from({ length: scale }, (_, i) =>
      projectEntry(`prj_olive${i}`, "@olive", `notes-${i}`, "usr_olive", "user"),
    ),
  ];
  for (const project of projects) {
    const stored = await setProject(kv, project, logger);
    if (!stored.success) throw stored.error;
  }
  // The project page reads its file list and README from the KV snapshot, so
  // it does no git work.
  const snapshot = await writeRepoSnapshot(
    kv,
    { namespace: "@acme", slug: "app" },
    { files: ["README.md", "src/index.ts"], commits: [], readme: null, readmeTruncated: false },
    logger,
  );
  if (!snapshot.success) throw snapshot.error;

  // Changes on every org project, in every status, by different people. A
  // few accepted ones edit `.github/`, so the awaiting page lists something.
  const statuses = ["open", "accepted", "needs_changes", "merged", "rejected", "promoted"];
  const orgProjects = projects.filter((p) => p.namespace === "@acme");
  let n = 0;
  for (const project of projects.filter((p) => p.ownerType === "org")) {
    for (let c = 0; c < 3 * scale; c++) {
      const status = statuses[c % statuses.length] ?? "open";
      const author = members[n % members.length]?.id ?? "usr_olive";
      await insertChange(db, {
        id: `chg_${project.id}_${c}`,
        projectId: project.id,
        slug: project.slug,
        status,
        author,
        touchesGitHub: status === "accepted" && c % 4 === 1,
        createdAt: minute(n),
      });
      n++;
    }
  }

  // The change page's change: evaluated, with eval runs, comments, reviews,
  // checks and costs that all scale.
  await insertChange(db, {
    id: TARGET_CHANGE,
    projectId: "prj_acme0",
    slug: "app",
    status: "accepted",
    author: members[0]?.id ?? "usr_olive",
    touchesGitHub: false,
    createdAt: minute(n + 1),
  });
  for (let i = 0; i < 2 * scale; i++) {
    const author = members[i % members.length]?.id ?? "usr_olive";
    await db
      .prepare(
        "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, round_id) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
      )
      .bind(`run_${i}`, TARGET_CHANGE, `evaluator-${i}`, 90, "Looks fine", minute(i), "round_1")
      .run();
    await db
      .prepare(
        "INSERT INTO change_comments (id, change_id, author_type, author_id, body, created_at) VALUES (?, ?, 'user', ?, ?, ?)",
      )
      .bind(`cmt_${i}`, TARGET_CHANGE, author, `Comment ${i}`, minute(i))
      .run();
    await db
      .prepare(
        "INSERT INTO checks (id, change_id, project_id, revision, name, attempt, status, secret_ref, created_at, updated_at, deadline_at) VALUES (?, ?, 'prj_acme0', 'sha-evaluated', ?, 1, 'passed', ?, ?, ?, ?)",
      )
      .bind(`chk_${i}`, TARGET_CHANGE, `check-${i}`, `ref_${i}`, minute(i), minute(i), minute(i))
      .run();
    await db
      .prepare(
        "INSERT INTO cost_records (id, project, change_id, kind, quantity, created_at, project_id, owner_id, owner_type) VALUES (?, 'app', ?, 'llm_tokens', 100, ?, 'prj_acme0', ?, 'org')",
      )
      .bind(`cost_${i}`, TARGET_CHANGE, minute(i), orgId)
      .run();
  }
  for (const member of members.slice(0, 2 * scale)) {
    await db
      .prepare(
        "INSERT INTO change_reviews (id, change_id, reviewer_id, verdict, comment, created_at) VALUES (?, ?, ?, 'approve', NULL, ?)",
      )
      .bind(`rev_${member.id}`, TARGET_CHANGE, member.id, minute(1))
      .run();
  }

  // Events on every org project, the org activity page's feed. They take
  // turns across the projects, so the newest page names many projects.
  for (let e = 0; e < 3 * scale * orgProjects.length; e++) {
    const project = orgProjects[e % orgProjects.length];
    if (project === undefined) continue;
    const i = Math.floor(e / orgProjects.length);
    {
      const actor = members[e % members.length]?.id ?? "usr_olive";
      await db
        .prepare(
          `INSERT INTO events (id, type, project, project_id, actor_type, actor_id, payload, status, attempts, created_at)
           VALUES (?, 'change.created', ?, ?, 'user', ?, ?, 'processed', 1, ?)`,
        )
        .bind(
          `evt_${String(e).padStart(5, "0")}`,
          project.slug,
          project.id,
          actor,
          JSON.stringify({ changeId: `chg_${project.id}_${i}` }),
          minute(e),
        )
        .run();
    }
  }

  // Credentials that reach the org: account-wide and org-bound tokens, agents
  // and OAuth grants, for members and the owner.
  const client = await registerClient(db, logger, {
    clientName: "Editor",
    redirectUris: ["http://127.0.0.1:9000/cb"],
  });
  if (!client.success) throw client.error;
  for (const [i, member] of members.entries()) {
    const token = await createApiToken(db, logger, {
      userId: member.id,
      name: `token ${i}`,
      scope: "read_write",
      ...(i % 2 === 0 ? { binding: { kind: "org" as const, orgId } } : {}),
    });
    if (!token.success) throw token.error;
    if (i % 3 === 0) {
      const agent = await createAgent(db, member.id, `bot-${i}`, logger);
      if (!agent.success) throw agent.error;
      const grant = await issueTokens(db, logger, {
        clientId: client.data.client.id,
        userId: member.id,
        scope: "mcp:read mcp:write",
      });
      if (!grant.success) throw grant.error;
    }
  }

  const session = await createSession(db, "usr_olive", logger, true, {});
  if (!session.success) throw session.error;
  return {
    env,
    counter,
    cookie: `stratum_session=${session.data.id}`,
    sizes: {
      // acme and the guilds.
      "org the viewer belongs to": 1 + scale,
      "project in acme": orgProjects.length,
    },
  };
}

function projectEntry(
  id: string,
  namespace: string,
  slug: string,
  ownerId: string,
  ownerType: "user" | "org",
  github = false,
): ProjectEntry {
  return {
    id,
    name: slug,
    namespace,
    slug,
    ownerId,
    ownerType,
    remote: `https://acct.artifacts.cloudflare.net/git/x/${id}.git`,
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "private",
    ...(github
      ? {
          sourceProvider: "github" as const,
          sourceUrl: `https://github.com/example-${namespace.slice(1)}/${slug}`,
          sourceOwner: `example-${namespace.slice(1)}`,
          sourceRepo: slug,
        }
      : {}),
  };
}

async function insertChange(
  db: D1Database,
  change: {
    id: string;
    projectId: string;
    slug: string;
    status: string;
    author: string;
    touchesGitHub: boolean;
    createdAt: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO changes (id, project, project_id, workspace, title, status, created_at,
         created_by_user_id, evaluated_sha, touches_protected_config, touches_github_config, eval_passed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sha-evaluated', 0, ?, ?)`,
    )
    .bind(
      change.id,
      change.slug,
      change.projectId,
      `ws-${change.id}`,
      `Change ${change.id}`,
      change.status,
      change.createdAt,
      change.author,
      change.touchesGitHub ? 1 : 0,
      change.status === "accepted" ? 1 : null,
    )
    .run();
}

/** A timestamp a given number of minutes into 20 December 2026. */
function minute(n: number): string {
  return new Date(Date.UTC(2026, 11, 20, 0, n)).toISOString();
}

/**
 * Requests one route as the signed-in owner and returns what it queried,
 * including work the request left running through `waitUntil`.
 */
async function measure(
  fixture: Fixture,
  path: string,
): Promise<QueryCounts & { status: number; body: string }> {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const headers = new Headers({ Cookie: fixture.cookie, Origin: ORIGIN });
  if (!path.startsWith("/api/")) headers.set("Accept", "text/html");
  fixture.counter.reset();
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, { headers }), fixture.env, ctx);
  const body = await res.text();
  await Promise.allSettled(pending);
  return { ...fixture.counter.counts(), status: res.status, body };
}

let originalFetch: typeof fetch;
const fetched: string[] = [];
interface Measured {
  x1: QueryCounts;
  x10: QueryCounts;
  sizes: { x1: Record<GrowthUnit, number>; x10: Record<GrowthUnit, number> };
}
const results = {} as Record<RouteName, Measured>;
const bodies = {} as Record<RouteName, { x1: string; x10: string }>;

beforeAll(async () => {
  // No request here may reach the network: any fetch is recorded and refused.
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    return new Response("offline in tests", { status: 503 });
  }) as never;

  const x1 = await seed(1);
  const x10 = await seed(10);
  for (const [name, path] of Object.entries(ROUTES) as Array<[RouteName, string]>) {
    const small = await measure(x1, path);
    const large = await measure(x10, path);
    results[name] = { x1: small, x10: large, sizes: { x1: x1.sizes, x10: x10.sizes } };
    bodies[name] = { x1: small.body, x10: large.body };
    // The counts only mean something for the real page, not an error page.
    expect(small.status, `${name} (${path}) at 1x`).toBe(200);
    expect(large.status, `${name} (${path}) at 10x`).toBe(200);
  }
}, 60_000);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** One line per statement a route ran, for a failure message. */
function listing(counts: QueryCounts): string {
  return counts.sql.map((sql) => `    ${sql.replace(/\s+/g, " ").slice(0, 160)}`).join("\n");
}

describe("query budgets (SI-452)", () => {
  it("renders every route with the seeded data, so the counts are for real pages", () => {
    for (const [name, text] of Object.entries(SHOWN) as Array<[RouteName, string]>) {
      expect(bodies[name].x1, `${name} at 1x`).toContain(text);
      expect(bodies[name].x10, `${name} at 10x`).toContain(text);
    }
    expect(fetched).toEqual([]);
  });

  for (const name of Object.keys(ROUTES) as RouteName[]) {
    it(`${name} stays within its budget`, () => {
      const { x1, x10 } = results[name];
      const budget = BUDGETS[name];
      for (const [scale, counts] of [
        ["1x", x1],
        ["10x", x10],
      ] as const) {
        // Statements sent in a batch count against the same budget: a batch
        // is one round trip, but each statement in it is still a query.
        const total = counts.statements + batchedStatements(counts);
        expect(
          total,
          `${name} ran ${total} statements at ${scale} (${batchedStatements(counts)} of them in batches), over its budget of ${budget.statements}:\n${listing(counts)}`,
        ).toBeLessThanOrEqual(budget.statements);
        expect(
          counts.batches,
          `${name} made ${counts.batches} batch calls at ${scale}, over its budget of ${budget.batches}`,
        ).toBeLessThanOrEqual(budget.batches);
      }
    });

    it(`${name} makes no more queries with ten times the data`, () => {
      const { x1, x10, sizes } = results[name];
      const exception = GROWTH_EXCEPTIONS[name];
      // A known per-row query may add its statements for each extra row of
      // its unit, and no more; any other growth fails.
      const allowed =
        exception === undefined
          ? 0
          : exception.statementsPer * (sizes.x10[exception.per] - sizes.x1[exception.per]);
      const growth = x10.statements - x1.statements;
      expect(
        growth,
        `${name} ran ${x1.statements} statements at 1x and ${x10.statements} at 10x` +
          (exception === undefined
            ? ": its query count grows with the data (an N+1)"
            : `: more than its known ${exception.statementsPer} per ${exception.per} (${allowed}). ${exception.reason}`) +
          `.\n  1x:\n${listing(x1)}\n  10x:\n${listing(x10)}`,
      ).toBeLessThanOrEqual(allowed);
      if (exception !== undefined) {
        expect(
          growth,
          `${name} no longer grows with the data (${x1.statements} statements at 1x and at 10x): remove its entry from GROWTH_EXCEPTIONS`,
        ).toBeGreaterThan(0);
      }
      expect(
        x10.batches,
        `${name} made ${x1.batches} batch calls at 1x and ${x10.batches} at 10x`,
      ).toBe(x1.batches);
      expect(
        batchedStatements(x10),
        `${name} batched ${batchedStatements(x1)} statements at 1x and ${batchedStatements(x10)} at 10x`,
      ).toBe(batchedStatements(x1));
    });
  }
});
