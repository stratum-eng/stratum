import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { getProjectByPath } from "../src/storage/state";
import type { Env } from "../src/types";
import { ProjectHeader } from "../src/ui/components/project-header";
import { NewProjectPage } from "../src/ui/pages/new-project";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

/**
 * SI-252: the New project page offers an Owner select, so an invited lead can
 * create or import straight into their organization, where teammates see it.
 * Driven through the whole Worker against real SQLite, so org membership and
 * team grants are the real ones; only the repository store and the queue are
 * stand-ins.
 */

// Only the initial push of a blank project is stubbed; the rest of git-ops
// stays real.
vi.mock("../src/storage/git-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/git-ops")>()),
  initAndPush: vi.fn(async () => ({ success: true, data: "sha_init" })),
}));

const ORIGIN = "https://stratum.test";
const logger = createLogger({ requestId: "test" });

const TOKENS = {
  admin: fakeCredential("stratum_user_", "a".repeat(32)),
  writer: fakeCredential("stratum_user_", "w".repeat(32)),
  reader: fakeCredential("stratum_user_", "r".repeat(32)),
  loner: fakeCredential("stratum_user_", "l".repeat(32)),
} as const;

let env: Env;

beforeEach(async () => {
  // The import route asks GitHub for the repository's size (SI-48); answer
  // "unavailable" so the check is skipped and nothing leaves the test.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("Unavailable", { status: 503 })),
  );
  const { db, raw } = makeSqliteD1();
  env = {
    DB: db,
    STATE: makeFakeKV(),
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

  const users: Array<[string, string, string]> = [
    ["usr_admin", "ada", TOKENS.admin],
    ["usr_writer", "wren", TOKENS.writer],
    ["usr_reader", "reed", TOKENS.reader],
    ["usr_loner", "lou", TOKENS.loner],
  ];
  for (const [id, username, token] of users) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const org = raw.prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)");
  org.run("org_acme", "Acme", "acme", "usr_admin");
  org.run("org_zeta", "Zeta", "zeta", "usr_admin");
  const member = raw.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)");
  member.run("org_acme", "usr_admin", "admin");
  member.run("org_zeta", "usr_admin", "owner");
  member.run("org_acme", "usr_writer", "member");
  member.run("org_acme", "usr_reader", "member");
  // Write access for a plain member comes from a team grant.
  raw
    .prepare("INSERT INTO teams (id, org_id, name, slug, permissions) VALUES (?, ?, ?, ?, ?)")
    .run("team_dev", "org_acme", "Dev", "dev", "write");
  raw
    .prepare("INSERT INTO team_members (team_id, user_id) VALUES (?, ?)")
    .run("team_dev", "usr_writer");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function getNewPage(token: string): Promise<string> {
  const response = await app.fetch(
    new Request(`${ORIGIN}/new`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/html" },
    }),
    env,
  );
  expect(response.status).toBe(200);
  return response.text();
}

async function postForm(path: string, token: string, fields: Record<string, string>) {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "text/html",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    }),
    env,
  );
}

/** The Owner select's options, as `value` → text. */
function ownerOptions(html: string): Array<[string, string]> {
  const select = html.match(/<select id="np-owner"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  if (select === undefined) return [];
  return [...select.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [
    m[1] as string,
    (m[2] as string).trim(),
  ]);
}

/** The option the select shows chosen. */
function selectedOwner(html: string): string | undefined {
  const select = html.match(/<select id="np-owner"[^>]*>([\s\S]*?)<\/select>/)?.[1] ?? "";
  return select.match(/<option value="([^"]*)" selected/)?.[1];
}

describe("the New project page's Owner select (SI-252)", () => {
  it("lists the person, then each org they can create in", async () => {
    const html = await getNewPage(TOKENS.admin);
    expect(ownerOptions(html)).toEqual([
      ["", "@ada (you)"],
      ["acme", "@acme (Acme)"],
      ["zeta", "@zeta (Zeta)"],
    ]);
    // The person is the default.
    expect(selectedOwner(html)).toBe("");
  });

  it("offers an org where a team grants write", async () => {
    expect(ownerOptions(await getNewPage(TOKENS.writer))).toEqual([
      ["", "@wren (you)"],
      ["acme", "@acme (Acme)"],
    ]);
  });

  it("leaves out an org where the person can only read, and hides the select with none left", async () => {
    const html = await getNewPage(TOKENS.reader);
    expect(html).not.toContain('id="np-owner"');
    expect(html).toContain("Private (only you can see it)");
  });

  it("hides the select for someone in no org", async () => {
    expect(await getNewPage(TOKENS.loner)).not.toContain('id="np-owner"');
  });

  it("creates a blank project in the chosen org", async () => {
    const response = await postForm("/api/projects", TOKENS.writer, {
      mode: "blank",
      name: "demo",
      org: "acme",
      visibility: "private",
    });
    expect(response.status).toBeLessThan(400);
    const project = await getProjectByPath(env.STATE, "@acme", "demo", logger);
    if (!project.success) throw project.error;
    expect(project.data).toMatchObject({ ownerType: "org", ownerId: "org_acme" });
  });

  it("imports into the chosen org at @org/...", async () => {
    // The form script posts an import to the chosen owner's namespace.
    const response = await postForm("/api/projects/@acme/repo/import", TOKENS.writer, {
      mode: "import",
      name: "repo",
      org: "acme",
      url: "https://github.com/owner/repo",
      visibility: "public",
    });
    expect(response.status).toBeLessThan(400);
    const project = await getProjectByPath(env.STATE, "@acme", "repo", logger);
    if (!project.success) throw project.error;
    expect(project.data).toMatchObject({ ownerType: "org", ownerId: "org_acme" });
  });

  it("refuses an org the person can't write to with the existing 403", async () => {
    const blank = await postForm("/api/projects", TOKENS.reader, {
      mode: "blank",
      name: "demo",
      org: "acme",
    });
    expect(blank.status).toBe(403);
    expect(await blank.text()).toContain("requires write access");
    expect((await getProjectByPath(env.STATE, "@acme", "demo", logger)).success).toBe(false);

    const imported = await postForm("/api/projects/@acme/repo/import", TOKENS.reader, {
      mode: "import",
      name: "repo",
      org: "acme",
      url: "https://github.com/owner/repo",
    });
    expect(imported.status).toBe(403);
    expect((await getProjectByPath(env.STATE, "@acme", "repo", logger)).success).toBe(false);
  });

  it("keeps the org chosen when a refused form comes back", async () => {
    const response = await postForm("/api/projects", TOKENS.writer, {
      mode: "blank",
      name: "Not A Slug",
      org: "acme",
    });
    expect(response.status).toBe(400);
    expect(selectedOwner(await response.text())).toBe("acme");
  });

  it("keeps an import's org chosen when the form comes back", async () => {
    const response = await postForm("/api/projects/@acme/repo/import", TOKENS.writer, {
      mode: "import",
      name: "repo",
      org: "acme",
      url: "not a url",
    });
    expect(response.status).toBe(400);
    expect(selectedOwner(await response.text())).toBe("acme");
  });
});

describe("the form's markup", () => {
  it("renders no Owner select without orgs", () => {
    const html = String(
      <NewProjectPage user={{ id: "u", email: "u@test", username: "u" }} nonce="n" />,
    );
    expect(html).not.toContain('name="org"');
  });

  it("never selects an org it doesn't offer", () => {
    const html = String(
      <NewProjectPage
        user={{ id: "u", email: "u@test", username: "u" }}
        owners={[{ slug: "acme", name: "Acme" }]}
        values={{ org: "elsewhere" }}
        nonce="n"
      />,
    );
    expect(ownerOptions(html).map(([value]) => value)).toEqual(["", "acme"]);
    expect(selectedOwner(html)).toBe("");
  });
});

describe("the personal-namespace note and the Owner help (SI-270)", () => {
  const person = { id: "u", email: "u@test", username: "u" };

  it("tells a person with no org where the project goes, linking org creation", () => {
    const html = String(<NewProjectPage user={person} nonce="n" />);
    const note = html
      .match(/<p class="help-text" id="np-owner-note">([\s\S]*?)<\/p>/)?.[1]
      ?.replace(/\s+/g, " ");
    expect(note).toBeDefined();
    expect(note).toContain("The project will be in your own namespace, @u.");
    expect(note).toMatch(/<a href="\/settings#organizations">create an organization<\/a> first/);
    expect(note).toContain("move it into an organization later from the project&#39;s settings");
    // It sits under the name field, after the name's own help.
    expect(html.indexOf('id="np-owner-note"')).toBeGreaterThan(html.indexOf('id="np-name-help"'));
  });

  it("leaves the note out when the Owner select is there", () => {
    const html = String(
      <NewProjectPage user={person} owners={[{ slug: "acme", name: "Acme" }]} nonce="n" />,
    );
    expect(html).not.toContain('id="np-owner-note"');
  });

  it("says a personal project can be moved later, not that it can't be moved", () => {
    const html = String(
      <NewProjectPage user={person} owners={[{ slug: "acme", name: "Acme" }]} nonce="n" />,
    );
    // JSX escapes the apostrophe, so match either spelling.
    expect(html).not.toMatch(/can(?:'|&#39;)t be moved/);
    const help = html.match(/<p class="help-text" id="np-owner-help">([\s\S]*?)<\/p>/)?.[1];
    expect(help?.replace(/\s+/g, " ")).toContain(
      "A personal project can be moved into an organization later from its settings page.",
    );
  });

  it("links the GitHub App setup page from the URL help", () => {
    const html = String(<NewProjectPage user={person} nonce="n" />);
    const help = html.match(/<p class="help-text" id="np-url-help">([\s\S]*?)<\/p>/)?.[1];
    expect(help).toMatch(/<a href="\/github\/app\/setup">Stratum GitHub App<\/a>/);
  });
});

describe("the empty dashboard's setup steps read the person's own state (SI-270)", () => {
  async function dashboard(token: string): Promise<string> {
    const response = await app.fetch(
      new Request(`${ORIGIN}/`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "text/html" },
      }),
      env,
    );
    expect(response.status).toBe(200);
    return response.text();
  }

  /** Whether each step, in order, says Done. */
  function done(html: string): boolean[] {
    return [...html.matchAll(/<h3 class="setup-step-title">[^<]*(<span[^>]*>Done<\/span>)?/g)].map(
      (m) => m[1] !== undefined,
    );
  }

  async function installation(id: number, owner: string | null, suspended = false) {
    // Raw SQL on the same database the Worker reads.
    await env.DB.prepare(
      `INSERT INTO github_app_installations
         (installation_id, account_login, account_id, account_type,
          stratum_owner_type, stratum_owner_id, suspended_at)
       VALUES (?, ?, ?, 'Organization', ?, ?, ?)`,
    )
      .bind(
        id,
        `gh${id}`,
        String(id),
        owner === null ? null : owner.split(":")[0],
        owner === null ? null : owner.split(":")[1],
        suspended ? "2026-12-01T00:00:00Z" : null,
      )
      .run();
  }

  it("shows nothing done for a person in no org with nothing linked", async () => {
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, false, false, false]);
  });

  it("marks the org step done for an org member", async () => {
    expect(done(await dashboard(TOKENS.writer))).toEqual([true, false, false, false]);
  });

  it("marks the App step done once an installation is linked to them or their org", async () => {
    await installation(1, "user:usr_loner");
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, true, false, false]);
    await installation(2, "org:org_acme");
    expect(done(await dashboard(TOKENS.admin))).toEqual([true, true, false, false]);
  });

  it("doesn't count an unlinked, suspended or someone else's installation", async () => {
    await installation(3, null);
    await installation(4, "user:usr_loner", true);
    await installation(5, "user:usr_admin");
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, false, false, false]);
  });

  it("marks the agent step done for a live MCP connection or an agent token (SI-286)", async () => {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (id, client_name, redirect_uris, scope, token_endpoint_auth_method, created_at)
       VALUES ('cli_1', 'Editor', '["http://127.0.0.1/cb"]', 'mcp:read', 'none', '2026-12-01T00:00:00Z')`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (id, access_token_hash, client_id, user_id, scope, access_expires_at, created_at)
       VALUES ('tok_1', 'h1', 'cli_1', 'usr_loner', 'mcp:read', '2999-01-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    ).run();
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, false, false, true]);
    await env.DB.prepare(
      "INSERT INTO agents (id, name, owner_id, token_hash) VALUES ('agt_1', 'bot', 'usr_writer', 'h2')",
    ).run();
    expect(done(await dashboard(TOKENS.writer))).toEqual([true, false, false, true]);
  });

  it("doesn't count a revoked connection or an agent made for a connection", async () => {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (id, client_name, redirect_uris, scope, token_endpoint_auth_method, created_at)
       VALUES ('cli_1', 'Editor', '["http://127.0.0.1/cb"]', 'mcp:read', 'none', '2026-12-01T00:00:00Z')`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (id, access_token_hash, client_id, user_id, scope, access_expires_at, created_at, revoked_at)
       VALUES ('tok_1', 'h1', 'cli_1', 'usr_loner', 'mcp:read', '2999-01-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')`,
    ).run();
    await env.DB.prepare(
      "INSERT INTO agents (id, name, owner_id, token_hash, credential) VALUES ('agt_2', 'bot', 'usr_loner', 'h3', 'oauth_grant')",
    ).run();
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, false, false, false]);
  });

  it("doesn't count a connection bound to a deleted agent", async () => {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (id, client_name, redirect_uris, scope, token_endpoint_auth_method, created_at)
       VALUES ('cli_1', 'Editor', '["http://127.0.0.1/cb"]', 'mcp:read', 'none', '2026-12-01T00:00:00Z')`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO oauth_tokens (id, access_token_hash, client_id, user_id, scope, access_expires_at, created_at, agent_id)
       VALUES ('tok_1', 'h1', 'cli_1', 'usr_loner', 'mcp:read', '2999-01-01T00:00:00Z', '2026-12-01T00:00:00Z', 'agt_gone')`,
    ).run();
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, false, false, false]);
    await env.DB.prepare(
      "INSERT INTO agents (id, name, owner_id, token_hash, credential) VALUES ('agt_gone', 'bot', 'usr_loner', 'h4', 'oauth_grant')",
    ).run();
    expect(done(await dashboard(TOKENS.loner))).toEqual([false, false, false, true]);
  });

  it("shows a step not done, not an error, when its lookup fails", async () => {
    await env.DB.prepare("DROP TABLE github_app_installations").run();
    expect(done(await dashboard(TOKENS.writer))).toEqual([true, false, false, false]);
  });
});

describe("the project header shows whose namespace the project is in", () => {
  const base = { name: "demo", namespace: "@acme", slug: "demo" };

  it("marks an org's project", () => {
    const html = String(<ProjectHeader project={{ ...base, ownerType: "org" }} />);
    expect(html).toContain('<span class="badge badge-owner">Organization</span>');
  });

  it("marks a personal project", () => {
    const html = String(
      <ProjectHeader project={{ ...base, namespace: "@ada", ownerType: "user" }} />,
    );
    expect(html).toContain('<span class="badge badge-owner">Personal</span>');
  });

  it("shows nothing when the owner isn't known", () => {
    expect(String(<ProjectHeader project={base} />)).not.toContain("badge-owner");
  });
});
