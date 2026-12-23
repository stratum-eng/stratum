/**
 * The project page's "Set up this project" card (SI-449): five items for a
 * team starting out, shown to the project's admins until every one is done or
 * an admin dismisses it.
 *
 * End to end through the whole Worker against a real SQLite D1 and a fake KV,
 * with the repository view served from the KV snapshot so the page does no git
 * work. The GitHub App's coverage is the one thing mocked: it calls GitHub.
 */
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appCoverage } from "../src/github/app-auth";
import app from "../src/index";
import {
  loadProjectSetupChecklist,
  type ProjectSetupChecklist,
  projectSetupKey,
} from "../src/services/project-setup";
import { createOrgInvite } from "../src/storage/org-invites";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import { writeRepoSnapshot } from "../src/storage/repo-snapshot";
import { createSession } from "../src/storage/sessions";
import { setProject } from "../src/storage/state";
import { addTeamMember, createTeam } from "../src/storage/teams";
import type { Env, ProjectEntry } from "../src/types";
import { ProjectSetupCard } from "../src/ui/components/project-setup-card";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

vi.mock("../src/github/app-auth", async (importActual) => {
  const actual = await importActual<typeof import("../src/github/app-auth")>();
  return { ...actual, appCoverage: vi.fn(async () => "not_covered" as const) };
});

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
const PAGE = "/@acme/app";
const DISMISS = "/api/projects/@acme/app/setup/dismiss";
const PROJECT_ID = "prj_app";

// olive owns acme; ada is an org admin; wes writes through a team; rita reads.
const USERS: Array<[string, string, string]> = [
  ["usr_olive", "olive@example.com", "olive"],
  ["usr_ada", "ada@example.com", "ada"],
  ["usr_wes", "wes@example.com", "wes"],
  ["usr_rita", "rita@example.com", "rita"],
  ["usr_solo", "solo@example.com", "solo"],
];

let env: Env;
let orgId = "";
const cookies: Record<string, string> = {};

function project(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: PROJECT_ID,
    name: "app",
    namespace: "@acme",
    slug: "app",
    ownerId: orgId,
    ownerType: "org",
    remote: "https://acct.artifacts.cloudflare.net/git/x/prj-app.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "private",
    sourceProvider: "github",
    sourceUrl: "https://github.com/acme/app",
    sourceOwner: "acme",
    sourceRepo: "app",
    ...overrides,
  };
}

async function seedUsers(ids: string[]): Promise<void> {
  for (const [id, email, username] of USERS.filter(([id]) => ids.includes(id))) {
    await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, username, await hashToken(`legacy-${id}`))
      .run();
    const session = await createSession(env.DB, id, logger);
    if (!session.success) throw session.error;
    cookies[username] = `stratum_session=${session.data.id}`;
  }
}

async function snapshot(files: string[], namespace = "@acme", slug = "app"): Promise<void> {
  const written = await writeRepoSnapshot(
    env.STATE,
    { namespace, slug },
    { files, commits: [], readme: null, readmeTruncated: false },
    logger,
  );
  if (!written.success) throw written.error;
}

async function page(who: string, path = PAGE): Promise<{ status: number; html: string }> {
  const res = await app.fetch(
    new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookies[who] ?? "" } }),
    env,
  );
  return { status: res.status, html: await res.text() };
}

async function dismiss(who: string, origin: string | null = ORIGIN): Promise<Response> {
  const headers: Record<string, string> = {
    Cookie: cookies[who] ?? "",
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "text/html",
  };
  if (origin !== null) headers.Origin = origin;
  return app.fetch(new Request(`${ORIGIN}${DISMISS}`, { method: "POST", headers, body: "" }), env);
}

async function addVerdict(): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO changes (id, project, project_id, workspace, status, eval_passed) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind("chg_first", "app", PROJECT_ID, "ws", "accepted", 1)
    .run();
}

async function addSecret(name: string): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO project_secrets (id, project_id, name, ciphertext, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(`psec_${name}`, PROJECT_ID, name, "x", "usr_olive", "usr_olive", now, now)
    .run();
}

async function checklist(
  overrides: Partial<Env> = {},
  entry: ProjectEntry = project(),
  policy: "applies" | "absent" | "unread" = "absent",
): Promise<ProjectSetupChecklist | null> {
  const policyApplies = policy === "unread" ? undefined : policy === "applies";
  return loadProjectSetupChecklist(
    { ...env, ...overrides } as Env,
    entry,
    { viewerId: "usr_olive", policyApplies },
    logger,
  );
}

beforeEach(async () => {
  vi.mocked(appCoverage).mockResolvedValue("not_covered");
  const sqlite = makeSqliteD1();
  env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    APP_URL: ORIGIN,
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "key",
  } as unknown as Env;
  await seedUsers(USERS.map(([id]) => id));
  const org = await createOrg(env.DB, logger, "usr_olive", "Acme", "acme");
  if (!org.success) throw org.error;
  orgId = org.data.id;
  const stored = await setProject(env.STATE, project(), logger);
  if (!stored.success) throw stored.error;
  await snapshot(["README.md", "src/index.ts"]);
});

describe("the setup card's items", () => {
  it("shows all five not done for a new imported project", async () => {
    const list = await checklist();
    expect(list).toEqual({
      app: "todo",
      policy: "todo",
      aiReview: { status: "done", funding: { kind: "daily_budget", usd: 2 } },
      firstVerdict: "todo",
      people: { status: "todo", personal: false, orgSlug: "acme", others: 0, openInvites: 0 },
    });
    // With the instance paying nothing, the AI review item is not done either.
    const unpaid = await checklist({
      REVIEW_BUDGET_PROJECT_DAILY_USD: "0",
      LLM_PROVIDERS: PROVIDERS,
    });
    expect(unpaid?.aiReview.status).toBe("todo");
  });

  it("flips each item to done when its condition holds", async () => {
    vi.mocked(appCoverage).mockResolvedValue("covered");
    expect((await checklist())?.app).toBe("done");
    expect((await checklist({}, project(), "applies"))?.policy).toBe("done");
    await addVerdict();
    expect((await checklist())?.firstVerdict).toBe("done");
    await addOrgMember(env.DB, logger, orgId, "usr_ada", "admin");
    expect((await checklist())?.people).toMatchObject({ status: "done", others: 1 });
  });

  it("counts an open invite when nobody else is in the org yet", async () => {
    await createOrgInvite(env.DB, {
      orgId,
      email: "new@example.com",
      role: "member",
      invitedBy: "usr_olive",
      limit: 100,
    });
    expect((await checklist())?.people).toMatchObject({
      status: "done",
      others: 0,
      openInvites: 1,
    });
  });

  it("doesn't count a disabled member, or the viewer", async () => {
    await addOrgMember(env.DB, logger, orgId, "usr_rita", "member");
    await env.DB.prepare("UPDATE users SET disabled_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), "usr_rita")
      .run();
    expect((await checklist())?.people).toMatchObject({ status: "todo", others: 0 });
  });

  it("shows the App item as not needed for a blank project, or on an instance with no App", async () => {
    const blank = project({
      sourceProvider: undefined,
      sourceUrl: undefined,
      sourceOwner: undefined,
      sourceRepo: undefined,
    });
    expect(await checklist({}, blank)).toMatchObject({
      app: "not_needed",
      appNotNeeded: "no_repo",
    });
    expect(await checklist({ GITHUB_APP_ID: undefined })).toMatchObject({
      app: "not_needed",
      appNotNeeded: "no_app",
    });
    expect(appCoverage).not.toHaveBeenCalled();
  });

  it("says the App couldn't be checked when GitHub didn't answer", async () => {
    vi.mocked(appCoverage).mockResolvedValue("unknown");
    const result = await checklist();
    expect(result?.app).toBe("unknown");
    expect(result?.appNotNeeded).toBeUndefined();
  });

  it("shows the policy as unknown when the page couldn't read the default branch", async () => {
    expect((await checklist({}, project(), "unread"))?.policy).toBe("unknown");
  });

  it("asks a personal project to move to an org", async () => {
    const personal = project({ ownerType: "user", ownerId: "usr_olive", namespace: "@olive" });
    expect((await checklist({}, personal))?.people).toEqual({
      status: "todo",
      personal: true,
      others: 0,
      openInvites: 0,
    });
  });
});

const PROVIDERS = JSON.stringify([
  { name: "anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com" },
]);

describe("the AI review item", () => {
  it("reads included, daily budget and own key for the three budget configs", async () => {
    // No daily cap for the project: off, or the namespace is exempt.
    expect((await checklist({ REVIEW_BUDGET_PROJECT_DAILY_USD: "off" }))?.aiReview).toEqual({
      status: "done",
      funding: { kind: "included" },
    });
    expect(
      (
        await checklist({
          REVIEW_BUDGET_PROJECT_DAILY_USD: "0",
          REVIEW_BUDGET_EXEMPT_NAMESPACES: "acme",
        })
      )?.aiReview.funding,
    ).toEqual({ kind: "included" });
    expect((await checklist({ REVIEW_BUDGET_PROJECT_DAILY_USD: "5" }))?.aiReview).toEqual({
      status: "done",
      funding: { kind: "daily_budget", usd: 5 },
    });
    expect(
      (await checklist({ REVIEW_BUDGET_PROJECT_DAILY_USD: "0", LLM_PROVIDERS: PROVIDERS }))
        ?.aiReview,
    ).toEqual({
      status: "todo",
      funding: { kind: "own_key", hasKey: false, providersOffered: true },
    });
  });

  it("is done once the project stores its own key for a provider the instance offers", async () => {
    await addSecret("OTHER_API_KEY");
    const env0 = { REVIEW_BUDGET_PROJECT_DAILY_USD: "0", LLM_PROVIDERS: PROVIDERS };
    expect((await checklist(env0))?.aiReview.status).toBe("todo");
    await addSecret("ANTHROPIC_API_KEY");
    expect((await checklist(env0))?.aiReview).toEqual({
      status: "done",
      funding: { kind: "own_key", hasKey: true, providersOffered: true },
    });
  });

  it("is not needed when the instance pays nothing and offers no provider", async () => {
    expect((await checklist({ REVIEW_BUDGET_PROJECT_DAILY_USD: "0" }))?.aiReview).toEqual({
      status: "not_needed",
      funding: { kind: "own_key", hasKey: false, providersOffered: false },
    });
  });
});

describe("the card on the project page", () => {
  it("shows the five items to an org's owner and admins", async () => {
    await addOrgMember(env.DB, logger, orgId, "usr_ada", "admin");
    for (const who of ["olive", "ada"]) {
      const { status, html } = await page(who);
      expect(status).toBe(200);
      expect(html).toContain("Set up this project");
      for (const title of [
        "Install the Stratum GitHub App",
        "Add a policy",
        "Decide who pays for AI review",
        "Get a first verdict",
        "Give a teammate access",
      ]) {
        expect(html).toContain(title);
      }
      expect(html).toContain(`action="${DISMISS}"`);
    }
  });

  it("never shows the card to a writer or a reader", async () => {
    await addOrgMember(env.DB, logger, orgId, "usr_wes", "member");
    await addOrgMember(env.DB, logger, orgId, "usr_rita", "member");
    const team = await createTeam(env.DB, logger, orgId, "Builders", "builders", "write");
    if (!team.success) throw team.error;
    await addTeamMember(env.DB, logger, team.data.id, "usr_wes");
    for (const who of ["wes", "rita"]) {
      const { status, html } = await page(who);
      expect(status).toBe(200);
      expect(html).not.toContain("Set up this project");
    }
  });

  it("names nobody: the people item shows counts only", async () => {
    await addOrgMember(env.DB, logger, orgId, "usr_ada", "admin");
    await addOrgMember(env.DB, logger, orgId, "usr_rita", "member");
    const { html } = await page("olive");
    expect(html).toContain("2 other people in the organization can see this project.");
    for (const name of ["ada@example.com", "rita@example.com", ">ada<", ">rita<"]) {
      expect(html).not.toContain(name);
    }
  });

  it("isn't shown on another branch", async () => {
    const { html } = await page("olive", `${PAGE}?ref=release`);
    expect(html).not.toContain("Set up this project");
  });

  it("disappears for good once every item is done", async () => {
    vi.mocked(appCoverage).mockResolvedValue("covered");
    await snapshot(["README.md", ".stratum/policy.yaml"]);
    await addVerdict();
    await addOrgMember(env.DB, logger, orgId, "usr_ada", "admin");
    expect((await page("olive")).html).not.toContain("Set up this project");
    expect(await env.STATE.get(projectSetupKey(PROJECT_ID))).toBe("done");
    // Closed for good: losing the teammate later doesn't bring it back.
    await env.DB.prepare("DELETE FROM org_members WHERE user_id = ?").bind("usr_ada").run();
    expect((await page("olive")).html).not.toContain("Set up this project");
  });
});

describe("dismissing the card", () => {
  it("hides it for every admin, and says so", async () => {
    await addOrgMember(env.DB, logger, orgId, "usr_ada", "admin");
    const res = await dismiss("ada");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${PAGE}?setup=dismissed`);
    expect(await env.STATE.get(projectSetupKey(PROJECT_ID))).toBe("dismissed");
    expect((await page("olive")).html).not.toContain("Set up this project");
    expect((await page("ada", `${PAGE}?setup=dismissed`)).html).toContain(
      "The setup card is dismissed.",
    );
  });

  it("refuses a dismissal with no same-origin Origin, and changes nothing", async () => {
    for (const origin of [null, "https://evil.example.net"]) {
      const res = await dismiss("olive", origin);
      expect(res.status).toBe(403);
    }
    expect(await env.STATE.get(projectSetupKey(PROJECT_ID))).toBeNull();
    expect((await page("olive")).html).toContain("Set up this project");
  });

  it("refuses a writer with 403 and a reader with 404", async () => {
    await addOrgMember(env.DB, logger, orgId, "usr_wes", "member");
    await addOrgMember(env.DB, logger, orgId, "usr_rita", "member");
    const team = await createTeam(env.DB, logger, orgId, "Builders", "builders", "write");
    if (!team.success) throw team.error;
    await addTeamMember(env.DB, logger, team.data.id, "usr_wes");
    expect((await dismiss("wes")).status).toBe(403);
    expect((await dismiss("rita")).status).toBe(404);
    expect(await env.STATE.get(projectSetupKey(PROJECT_ID))).toBeNull();
  });
});

describe("the card's words", () => {
  const base: ProjectSetupChecklist = {
    app: "todo",
    policy: "todo",
    aiReview: { status: "done", funding: { kind: "daily_budget", usd: 2 } },
    firstVerdict: "todo",
    people: { status: "todo", personal: false, orgSlug: "acme", others: 0, openInvites: 0 },
  };
  const render = (checklist: ProjectSetupChecklist) =>
    renderToString(<ProjectSetupCard checklist={checklist} namespace="@acme" slug="app" />);

  it("says how AI review is paid for", () => {
    expect(render(base)).toContain("up to $2.00 of AI review on this project a day");
    expect(
      render({ ...base, aiReview: { status: "done", funding: { kind: "included" } } }),
    ).toContain("This instance pays for AI review on this project.");
    const ownKey = render({
      ...base,
      aiReview: {
        status: "todo",
        funding: { kind: "own_key", hasKey: false, providersOffered: true },
      },
    });
    expect(ownKey).toContain("pays for no AI review on this project. Add your own provider key");
    expect(ownKey).toContain("Bringing your own model key");
  });

  it("says why the App isn't needed", () => {
    expect(render({ ...base, app: "not_needed", appNotNeeded: "no_repo" })).toContain(
      "This project has no GitHub repository for the App to reach",
    );
    const noApp = render({ ...base, app: "not_needed", appNotNeeded: "no_app" });
    expect(noApp).toContain("This instance has no Stratum GitHub App set up");
    expect(noApp).not.toContain("no GitHub repository");
  });

  it("says a provider key couldn't be checked rather than asking for one", () => {
    const html = render({
      ...base,
      aiReview: {
        status: "unknown",
        funding: { kind: "own_key", hasKey: false, providersOffered: true },
      },
    });
    expect(html).toContain("couldn&#39;t check the project&#39;s provider keys just now");
    expect(html).not.toContain("Add your own provider key");
    expect(html).not.toContain("Bringing your own model key");
  });

  it("marks each state in words", () => {
    const html = render({ ...base, app: "not_needed", policy: "unknown", firstVerdict: "done" });
    expect(html).toContain("Not needed");
    expect(html).toContain("Couldn&#39;t check");
    expect(html).toContain("Done");
    expect(html).toContain("To do");
  });

  it("links a personal project to its move form", () => {
    const html = render({
      ...base,
      people: { status: "todo", personal: true, others: 0, openInvites: 0 },
    });
    expect(html).toContain('href="/@acme/app/settings#move"');
    expect(html).toContain("Only you can see a personal project.");
  });
});
