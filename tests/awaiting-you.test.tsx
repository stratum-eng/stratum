/**
 * SI-299: "Awaiting you" lists, across a person's projects and orgs, the
 * accepted changes only a person can promote (they edit GitHub workflows or
 * the merge-protection config), and only those the person could promote.
 * SI-302: a change whose evaluated diff edits `.github/` is listed as soon as
 * it is accepted, before any agent tries to promote it.
 *
 * The whole Worker against a real SQLite D1 and a fake KV.
 */
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { AWAITING_LIMIT, listAwaitingChanges } from "../src/storage/awaiting-changes";
import { updateChangeStatus } from "../src/storage/changes";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const ORIGIN = "https://stratum.test";

const TOKENS = {
  alice: fakeCredential("stratum_user_", "a".repeat(32)),
  bob: fakeCredential("stratum_user_", "b".repeat(32)),
  carol: fakeCredential("stratum_user_", "c".repeat(32)),
  dave: fakeCredential("stratum_user_", "d".repeat(32)),
  agent: fakeCredential("stratum_agent_", "awaitingagent0000000000"),
};
type Who = keyof typeof TOKENS;

const INSIDE = "203.0.113.7";
const OUTSIDE = "198.51.100.9";

let env: Env;
let raw: ReturnType<typeof makeSqliteD1>["raw"];

function project(
  id: string,
  namespace: string,
  slug: string,
  owner: { id: string; type: "user" | "org" },
  github = true,
): ProjectEntry {
  return {
    id,
    name: slug,
    slug,
    namespace,
    ownerId: owner.id,
    ownerType: owner.type,
    remote: `https://acct.artifacts.cloudflare.net/git/x/${id}.git`,
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "private",
    ...(github
      ? {
          sourceUrl: `https://github.com/${namespace.slice(1)}/${slug}`,
          sourceProvider: "github",
          sourceOwner: namespace.slice(1),
          sourceRepo: slug,
        }
      : {}),
  } as ProjectEntry;
}

interface ChangeSeed {
  id: string;
  projectId: string;
  status: string;
  title?: string | null;
  touches?: boolean;
  /** Whether the evaluated diff edits `.github/`; left out, NULL, as on a row from before SI-302. */
  touchesGitHub?: boolean;
  /** A recorded refusal: its reason, and whether it is for the evaluated revision. */
  waiting?: { reason: string; current: boolean };
  evaluatedAt?: string;
}

async function seedChange(change: ChangeSeed): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO changes (id, project, project_id, workspace, title, status, created_at,
       touches_protected_config, touches_github_config, evaluated_sha, promotion_waiting_sha,
       promotion_waiting_reason, promotion_waiting_since)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      change.id,
      "legacy-name",
      change.projectId,
      `ws-${change.id}`,
      change.title === undefined ? `Change ${change.id}` : change.title,
      change.status,
      "2026-12-01T00:00:00.000Z",
      change.touches === true ? 1 : 0,
      change.touchesGitHub === undefined ? null : change.touchesGitHub ? 1 : 0,
      "sha-evaluated",
      change.waiting ? (change.waiting.current ? "sha-evaluated" : "sha-older") : null,
      change.waiting?.reason ?? null,
      change.waiting ? "2026-12-10T09:00:00.000Z" : null,
    )
    .run();
  if (change.evaluatedAt !== undefined) {
    await env.DB.prepare(
      "INSERT INTO eval_runs (id, change_id, evaluator_type, passed, ran_at) VALUES (?, ?, 'tests', 1, ?)",
    )
      .bind(`run_${change.id}`, change.id, change.evaluatedAt)
      .run();
  }
}

beforeEach(async () => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    APP_URL: ORIGIN,
  } as unknown as Env;

  for (const who of ["alice", "bob", "carol", "dave"] as const) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(`usr_${who}`, `${who}@test`, who, await hashToken(TOKENS[who]))
      .run();
  }
  await env.DB.prepare("INSERT INTO agents (id, name, owner_id, token_hash) VALUES (?, ?, ?, ?)")
    .bind("agt_alice", "Alice's agent", "usr_alice", await hashToken(TOKENS.agent))
    .run();

  // Alice administers acme; Carol is a plain member, so she can read acme's
  // projects but not write to them.
  const acme = await createOrg(env.DB, logger, "usr_alice", "Acme", "acme");
  if (!acme.success) throw acme.error;
  await addOrgMember(env.DB, logger, acme.data.id, "usr_alice", "admin");
  await addOrgMember(env.DB, logger, acme.data.id, "usr_carol", "member");

  const projects = [
    project("prj_app", "@alice", "app", { id: "usr_alice", type: "user" }),
    project("prj_web", "@acme", "web", { id: acme.data.id, type: "org" }),
    project("prj_secret", "@bob", "secret", { id: "usr_bob", type: "user" }),
    // No GitHub repository: nothing in it is ever promoted.
    project("prj_local", "@alice", "local", { id: "usr_alice", type: "user" }, false),
    // Mirrors to GitHub: its changes merge in Stratum, not by promotion.
    project("prj_forge", "@alice", "forge", { id: "usr_alice", type: "user" }),
  ];
  for (const entry of projects) {
    const stored = await setProject(env.STATE, entry, logger);
    if (!stored.success) throw stored.error;
  }
  raw
    .prepare(
      `INSERT INTO push_mirrors (project_id, namespace, slug, repo_owner, repo_name, enabled,
         created_at, updated_at)
       VALUES ('prj_forge', '@alice', 'forge', 'alice', 'forge', 1, '2026-12-01', '2026-12-01')`,
    )
    .run();

  const seeds: ChangeSeed[] = [
    {
      id: "chg_policy",
      projectId: "prj_app",
      status: "accepted",
      title: "Tighten <b>merge</b> rules & more",
      touches: true,
      evaluatedAt: "2026-12-12 08:00:00",
    },
    {
      id: "chg_workflow",
      projectId: "prj_app",
      status: "accepted",
      title: null,
      waiting: { reason: "github_workflows", current: true },
    },
    { id: "chg_plain", projectId: "prj_app", status: "accepted" },
    { id: "chg_promoted", projectId: "prj_app", status: "promoted", touches: true },
    { id: "chg_failed", projectId: "prj_app", status: "needs_changes", touches: true },
    {
      id: "chg_stale_refusal",
      projectId: "prj_app",
      status: "accepted",
      waiting: { reason: "github_workflows", current: false },
    },
    { id: "chg_web", projectId: "prj_web", status: "accepted", title: "Web policy", touches: true },
    {
      id: "chg_secret",
      projectId: "prj_secret",
      status: "accepted",
      title: "Bob's secret plan",
      touches: true,
    },
    { id: "chg_local", projectId: "prj_local", status: "accepted", touches: true },
    { id: "chg_forge", projectId: "prj_forge", status: "accepted", touches: true },
  ];
  for (const seed of seeds) await seedChange(seed);
});

async function get(path: string, who: Who, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      headers: { Authorization: `Bearer ${TOKENS[who]}`, Accept: "text/html", ...headers },
      redirect: "manual",
    }),
    env,
  );
}

interface ApiBody {
  changes: Array<{
    id: string;
    title: string;
    project: string;
    reason: string;
    reasonText: string;
    waitingSince: string;
    url: string;
  }>;
  count: number;
  hasMore: boolean;
}

async function api(who: Who, headers: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/me/awaiting`, {
      headers: { Authorization: `Bearer ${TOKENS[who]}`, ...headers },
    }),
    env,
  );
  return { status: res.status, body: (await res.json()) as ApiBody };
}

/** The change ids the page lists, in order. */
function pageIds(html: string): string[] {
  return [...html.matchAll(/<a href="\/changes\/([^"]+)">/g)].map((m) => m[1] as string);
}

describe("GET /api/me/awaiting", () => {
  it("lists accepted protected-config changes from every project the admin can write", async () => {
    const { status, body } = await api("alice");
    expect(status).toBe(200);
    expect(body.changes.map((c) => c.id).sort()).toEqual(["chg_policy", "chg_web", "chg_workflow"]);
    expect(body.count).toBe(body.changes.length);
    expect(body.hasMore).toBe(false);

    const byId = new Map(body.changes.map((c) => [c.id, c]));
    expect(byId.get("chg_policy")).toMatchObject({
      project: "@alice/app",
      reason: "protected_config",
      reasonText: "Edits merge protection config",
      title: "Tighten <b>merge</b> rules & more",
      waitingSince: "2026-12-12T08:00:00Z",
      url: `${ORIGIN}/changes/chg_policy`,
    });
    // No title: the workspace name stands in. The wait is from the refusal.
    expect(byId.get("chg_workflow")).toMatchObject({
      project: "@alice/app",
      reason: "github_workflows",
      reasonText: "Edits GitHub workflows",
      title: "ws-chg_workflow",
      waitingSince: "2026-12-10T09:00:00Z",
    });
    expect(byId.get("chg_web")).toMatchObject({ project: "@acme/web" });
  });

  it("lists the longest waiting first", async () => {
    const { body } = await api("alice");
    const since = body.changes.map((c) => c.waitingSince);
    expect([...since].sort()).toEqual(since);
  });

  it("shows another user's projects, private ones included, to nobody else", async () => {
    const alice = await api("alice");
    expect(JSON.stringify(alice.body)).not.toContain("secret");
    const bob = await api("bob");
    expect(bob.body.changes.map((c) => c.id)).toEqual(["chg_secret"]);
    expect(bob.body.count).toBe(1);
  });

  it("lists nothing to an org member who can read the project but not promote", async () => {
    const { status, body } = await api("carol");
    expect(status).toBe(200);
    expect(body).toEqual({ changes: [], count: 0, hasMore: false });
  });

  it("refuses an agent token", async () => {
    const { status, body } = await api("agent");
    expect(status).toBe(401);
    expect(JSON.stringify(body)).not.toContain("chg_");
  });

  it("leaves out an org's projects to a request from outside its IP allowlist", async () => {
    raw
      .prepare("UPDATE orgs SET ip_allowlist = ? WHERE slug = 'acme'")
      .run(JSON.stringify(["203.0.113.0/24"]));
    const outside = await api("alice", { "CF-Connecting-IP": OUTSIDE });
    expect(outside.body.changes.map((c) => c.id).sort()).toEqual(["chg_policy", "chg_workflow"]);
    const inside = await api("alice", { "CF-Connecting-IP": INSIDE });
    expect(inside.body.changes.map((c) => c.id)).toContain("chg_web");
  });
});

describe("GET /awaiting", () => {
  it("lists the same changes as the API, with project, reason and wait", async () => {
    const res = await get("/awaiting", "alice");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>Awaiting you</h1>");
    const { body } = await api("alice");
    expect(pageIds(html)).toEqual(body.changes.map((c) => c.id));
    expect(html).toContain("Edits GitHub workflows");
    expect(html).toContain("Edits merge protection config");
    expect(html).toContain('href="/@acme/web"');
    expect(html).toMatch(/<time datetime="2026-12-10T09:00:00Z"/);
    // The count on the menu link matches the rows.
    expect(html).toMatch(/Awaiting you<span class="badge badge-warning badge-count">3/);
    expect(html).not.toContain("secret");
  });

  it("escapes a change's title", async () => {
    const html = await (await get("/awaiting", "alice")).text();
    expect(html).toContain("Tighten &lt;b&gt;merge&lt;/b&gt; rules &amp; more");
    expect(html).not.toContain("<b>merge</b>");
  });

  it("says nothing is waiting, with no count, when nothing is", async () => {
    for (const who of ["carol", "dave"] as const) {
      const html = await (await get("/awaiting", who)).text();
      expect(html).toContain("Nothing is waiting on you.");
      expect(pageIds(html)).toEqual([]);
      expect(html).not.toContain("badge-count");
    }
  });

  it("sends an agent to sign in rather than showing anything", async () => {
    const res = await get("/awaiting", "agent");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/auth/login");
  });
});

describe("the dashboard", () => {
  it("links the page from the account menu and says how many are waiting", async () => {
    const html = await (await get("/", "alice")).text();
    expect(html).toContain('href="/awaiting"');
    expect(html).toContain("3 changes are waiting on you");
    expect(html).toMatch(/Awaiting you<span class="badge badge-warning badge-count">3/);
  });

  it("shows the link but no count or notice when nothing waits", async () => {
    const html = await (await get("/", "carol")).text();
    expect(html).toContain('href="/awaiting"');
    expect(html).not.toContain("waiting on you");
    expect(html).not.toContain("badge-count");
  });

  it("keeps the link, with no count, on other pages", async () => {
    const html = await (await get("/new", "alice")).text();
    expect(html).toContain('href="/awaiting"');
    expect(html).not.toContain("badge-count");
  });
});

describe("listAwaitingChanges", () => {
  it("reads only the projects it is given, however many", async () => {
    const many = Array.from({ length: 250 }, (_, i) => `prj_other_${i}`);
    const result = await listAwaitingChanges(env.DB, logger, [...many, "prj_web"]);
    if (!result.success) throw result.error;
    expect(result.data.rows.map((row) => row.id)).toEqual(["chg_web"]);
  });

  it("leaves out forge-mode projects before the row cap, not after it", async () => {
    // More waiting changes in the forge project than the cap, all older than
    // the one in prj_web: none of them may push prj_web's out of the list.
    for (let i = 0; i <= AWAITING_LIMIT; i++) {
      await seedChange({
        id: `chg_forge_${String(i).padStart(3, "0")}`,
        projectId: "prj_forge",
        status: "accepted",
        touches: true,
        evaluatedAt: "2026-11-01 00:00:00",
      });
    }
    const result = await listAwaitingChanges(env.DB, logger, ["prj_forge", "prj_web"]);
    if (!result.success) throw result.error;
    expect(result.data.rows.map((row) => row.id)).toEqual(["chg_web"]);
    expect(result.data.hasMore).toBe(false);
  });
});

describe("a change that edits .github/ (SI-302)", () => {
  it("is listed as soon as it is accepted, with no promote attempt", async () => {
    await seedChange({
      id: "chg_gh",
      projectId: "prj_app",
      status: "accepted",
      title: "Add workflow x.yml",
      touchesGitHub: true,
      evaluatedAt: "2026-12-11 07:00:00",
    });
    const { body } = await api("alice");
    expect(body.changes.find((c) => c.id === "chg_gh")).toMatchObject({
      project: "@alice/app",
      reason: "github_workflows",
      reasonText: "Edits GitHub workflows",
      title: "Add workflow x.yml",
      waitingSince: "2026-12-11T07:00:00Z",
    });
    expect(body.count).toBe(4);

    const html = await (await get("/awaiting", "alice")).text();
    expect(pageIds(html)).toContain("chg_gh");
  });

  it("drops off once promoted", async () => {
    await seedChange({
      id: "chg_gh",
      projectId: "prj_app",
      status: "accepted",
      touchesGitHub: true,
    });
    expect((await api("alice")).body.changes.map((c) => c.id)).toContain("chg_gh");

    const promoted = await updateChangeStatus(env.DB, logger, "chg_gh", "promoted");
    if (!promoted.success) throw promoted.error;
    expect((await api("alice")).body.changes.map((c) => c.id)).not.toContain("chg_gh");
  });

  it("drops off once re-evaluated without the .github/ edit", async () => {
    await seedChange({
      id: "chg_gh",
      projectId: "prj_app",
      status: "accepted",
      touchesGitHub: true,
    });
    expect((await api("alice")).body.changes.map((c) => c.id)).toContain("chg_gh");

    const reevaluated = await updateChangeStatus(env.DB, logger, "chg_gh", "accepted", {
      evaluatedSha: "sha-without-github",
      touchesGitHubConfig: false,
      touchesProtectedConfig: false,
    });
    if (!reevaluated.success) throw reevaluated.error;
    expect((await api("alice")).body.changes.map((c) => c.id)).not.toContain("chg_gh");
  });

  it("keeps a row from before the flag (NULL) off unless an agent was refused", async () => {
    // Every seed in beforeEach leaves the flag NULL: the list is SI-299's.
    const { body } = await api("alice");
    expect(body.changes.map((c) => c.id).sort()).toEqual(["chg_policy", "chg_web", "chg_workflow"]);
    const row = raw
      .prepare("SELECT touches_github_config AS flag FROM changes WHERE id = 'chg_plain'")
      .get() as { flag: number | null };
    expect(row.flag).toBeNull();
  });

  it("still leaves out a forge-mode project's flagged change", async () => {
    await seedChange({
      id: "chg_forge_gh",
      projectId: "prj_forge",
      status: "accepted",
      touchesGitHub: true,
    });
    expect((await api("alice")).body.changes.map((c) => c.id)).not.toContain("chg_forge_gh");
    const result = await listAwaitingChanges(env.DB, logger, ["prj_forge"]);
    if (!result.success) throw result.error;
    expect(result.data.rows).toEqual([]);
  });

  it("is shown only to people who can write the project", async () => {
    await seedChange({
      id: "chg_secret_gh",
      projectId: "prj_secret",
      status: "accepted",
      title: "Bob's secret workflow",
      touchesGitHub: true,
    });
    await seedChange({
      id: "chg_web_gh",
      projectId: "prj_web",
      status: "accepted",
      touchesGitHub: true,
    });
    const alice = await api("alice");
    expect(alice.body.changes.map((c) => c.id)).toContain("chg_web_gh");
    expect(JSON.stringify(alice.body)).not.toContain("secret");
    expect((await api("bob")).body.changes.map((c) => c.id).sort()).toEqual([
      "chg_secret",
      "chg_secret_gh",
    ]);
    expect((await api("carol")).body).toEqual({ changes: [], count: 0, hasMore: false });
    expect((await api("dave")).body).toEqual({ changes: [], count: 0, hasMore: false });
  });

  it("leaves a change in a project with no GitHub repository off", async () => {
    await seedChange({
      id: "chg_local_gh",
      projectId: "prj_local",
      status: "accepted",
      touchesGitHub: true,
    });
    expect((await api("alice")).body.changes.map((c) => c.id)).not.toContain("chg_local_gh");
  });
});
