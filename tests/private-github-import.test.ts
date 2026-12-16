/**
 * Importing a private GitHub repository (SI-226), through the whole Worker
 * against real SQLite: the import route checks, before anything is created,
 * that a GitHub App installation linked to the project's owner covers the
 * repository, and records the project as a private source.
 *
 * `resolveGitHubToken` is replaced so each case can say what the App grants
 * (its link and coverage checks have their own tests); GitHub's API answers
 * 404, as it does to a credential that can't see a private repository. The
 * logger keeps every line, so the token is checked against all of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeCredential } from "./helpers/fake-credential";

const recorded = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../src/utils/logger", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/logger")>();
  const make = (context: Record<string, unknown> = {}): Record<string, unknown> => {
    const line =
      (level: string) =>
      (msg: string, ...rest: unknown[]): void => {
        recorded.lines.push(
          JSON.stringify({ level, ...context, msg, rest }, (_key, item: unknown) =>
            item instanceof Error ? { name: item.name, message: item.message } : item,
          ),
        );
      };
    return {
      trace: line("trace"),
      debug: line("debug"),
      info: line("info"),
      warn: line("warn"),
      error: line("error"),
      fatal: line("fatal"),
      child: (more: Record<string, unknown>) => make({ ...context, ...more }),
    };
  };
  return { ...actual, createLogger: make, defaultLogger: make() };
});

vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  resolveGitHubToken: vi.fn(),
}));

import { resolveGitHubToken } from "../src/github/app-auth";
import { PRIVATE_SOURCE_MESSAGE, PRIVATE_SOURCE_REFUSED } from "../src/github/private-source";
import app from "../src/index";
import { getProjectByPath } from "../src/storage/state";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const logger = createLogger({ requestId: "test" });
const APP_TOKEN = fakeCredential("ghs_", "Z".repeat(36));
const TOKENS = {
  ada: fakeCredential("stratum_user_", "a".repeat(32)),
  wren: fakeCredential("stratum_user_", "w".repeat(32)),
} as const;

let env: Env;
let queued: Array<Record<string, unknown>>;
/** Which Stratum owners an installation covering owner/repo is linked to. */
let linkedTo: Set<string>;

beforeEach(async () => {
  recorded.lines.length = 0;
  vi.clearAllMocks();
  linkedTo = new Set();
  // GitHub answers 404 to anyone without access, as it does for a private
  // repository read anonymously.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("Not Found", { status: 404 })),
  );
  vi.mocked(resolveGitHubToken).mockImplementation(async (_env, target) => {
    const principal = target.principal;
    if (!target.repoScope || !principal || !linkedTo.has(`${principal.type}:${principal.id}`)) {
      return {
        success: false,
        error: new AppError("not linked", "GITHUB_APP_NOT_AUTHORIZED", 403),
      };
    }
    return { success: true, data: { token: APP_TOKEN, source: "app" } };
  });

  const { db, raw } = makeSqliteD1();
  queued = [];
  env = {
    DB: db,
    STATE: makeFakeKV(),
    ARTIFACTS: {
      create: async (name: string) => ({
        name,
        remote: `https://acc.artifacts.cloudflare.net/git/stratum/${name}.git`,
        token: "tok",
      }),
      delete: async () => true,
    },
    IMPORT_QUEUE: {
      send: async (message: Record<string, unknown>) => {
        queued.push(message);
      },
    },
  } as unknown as Env;

  for (const [id, username, token] of [
    ["usr_ada", "ada", TOKENS.ada],
    ["usr_wren", "wren", TOKENS.wren],
  ] as const) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run("org_acme", "Acme", "acme", "usr_ada");
  raw
    .prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)")
    .run("org_acme", "usr_ada", "admin");
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const line of recorded.lines) expect(line).not.toContain(APP_TOKEN);
});

function importRepo(token: string, path: string, body: Record<string, unknown> = {}) {
  return app.fetch(
    new Request(`${ORIGIN}/api/projects/${path}/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://github.com/acme/secret", branch: "main", ...body }),
    }),
    env,
  );
}

describe("importing a private GitHub repository (SI-226)", () => {
  it("imports it as a private project when an installation linked to the importer covers it", async () => {
    linkedTo.add("user:usr_ada");
    const response = await importRepo(TOKENS.ada, "@ada/secret");
    expect(response.status).toBe(201);

    const project = await getProjectByPath(env.STATE, "@ada", "secret", logger);
    if (!project.success) throw project.error;
    expect(project.data.sourcePrivate).toBe(true);
    expect(project.data.visibility).toBe("private");
    expect(queued).toHaveLength(1);
    // The token was asked for the repository alone, read-only, for the owner.
    expect(resolveGitHubToken).toHaveBeenCalledWith(
      expect.anything(),
      {
        owner: "acme",
        repo: "secret",
        principal: { type: "user", id: "usr_ada" },
        repoScope: { permissions: { contents: "read" } },
      },
      expect.anything(),
    );
    // Nothing that went into the queue or the project carries the token.
    expect(JSON.stringify(queued)).not.toContain(APP_TOKEN);
    expect(JSON.stringify(project.data)).not.toContain(APP_TOKEN);
  });

  it("refuses, naming the fix, when no installation linked to the importer covers it", async () => {
    // Linked to someone else: their installation doesn't serve this importer.
    linkedTo.add("user:usr_wren");
    const response = await importRepo(TOKENS.ada, "@ada/secret");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: PRIVATE_SOURCE_MESSAGE,
      code: PRIVATE_SOURCE_REFUSED,
    });
    expect(queued).toHaveLength(0);
    const project = await getProjectByPath(env.STATE, "@ada", "secret", logger);
    expect(project.success).toBe(false);
  });

  it("refuses to make a private repository's project public", async () => {
    linkedTo.add("user:usr_ada");
    const response = await importRepo(TOKENS.ada, "@ada/secret", { visibility: "public" });
    expect(response.status).toBe(400);
    expect(queued).toHaveLength(0);
  });

  it("checks an org import against the org's installation, not the importer's own", async () => {
    linkedTo.add("user:usr_ada");
    const refused = await importRepo(TOKENS.ada, "@acme/secret");
    expect(refused.status).toBe(403);

    linkedTo.add("org:org_acme");
    const response = await importRepo(TOKENS.ada, "@acme/secret");
    expect(response.status).toBe(201);
    expect(resolveGitHubToken).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ principal: { type: "org", id: "org_acme" } }),
      expect.anything(),
    );
  });
});

describe("the New project form's private-repository refusal (SI-270)", () => {
  it("links the GitHub App setup page in the error, with the words escaped as text", async () => {
    const response = await app.fetch(
      new Request(`${ORIGIN}/api/projects/@ada/secret/import`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKENS.ada}`,
          Accept: "text/html",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          mode: "import",
          name: "secret",
          url: "https://github.com/acme/secret",
        }).toString(),
      }),
      env,
    );
    expect(response.status).toBe(403);
    const html = await response.text();
    const error = html.match(/<p class="field-error" id="np-url-error">([\s\S]*?)<\/p>/)?.[1];
    expect(error).toBeDefined();
    expect(error).toContain('<a href="/github/app/setup">/github/app/setup</a>');
    // The rest of the sentence is the same message the API gives, as text.
    expect(
      error
        ?.replace('<a href="/github/app/setup">/github/app/setup</a>', "/github/app/setup")
        .replace(/&#39;/g, "'"),
    ).toBe(PRIVATE_SOURCE_MESSAGE);
    // Only that one fixed link: nothing from the request becomes markup.
    expect(error?.match(/<a /g)).toHaveLength(1);
  });
});
