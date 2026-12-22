/**
 * Bulk import of private GitHub repositories (SI-379), against real SQLite:
 * each repository in a batch is checked the way single import checks it
 * (SI-226) before anything is created for it. A private repository needs a
 * GitHub App installation linked to the project's owner that covers it; a
 * public one is imported anonymously, as before; a refusal fails that repo
 * alone and the rest of the batch goes on.
 *
 * `resolveGitHubToken` is replaced so each case can say what the App grants
 * (its link and coverage checks have their own tests). GitHub's API answers
 * 404 for `acme/secret`, as it does to a credential that can't see a private
 * repository, and public metadata for `acme/open`. The logger keeps every
 * line, so the token is checked against all of them.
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
import { PRIVATE_SOURCE_MESSAGE } from "../src/github/private-source";
import { processRepoImport } from "../src/routes/bulk-import";
import { getProjectByPath } from "../src/storage/state";
import type { Env } from "../src/types";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const APP_TOKEN = fakeCredential("ghs_", "Z".repeat(36));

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
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://api.github.com/repos/acme/open") return publicMetadata();
      return new Response("Not Found", { status: 404 });
    }),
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

  for (const [id, username] of [
    ["usr_ada", "ada"],
    ["usr_wren", "wren"],
  ] as const) {
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(id, `${username}@test`, username, `hash-${id}`);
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

/** GitHub's metadata for the public repository `acme/open`. */
function publicMetadata(): Response {
  return new Response(
    JSON.stringify({
      name: "open",
      full_name: "acme/open",
      private: false,
      default_branch: "trunk",
      clone_url: "https://github.com/acme/open.git",
      html_url: "https://github.com/acme/open",
      size: 10,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const SECRET = "https://github.com/acme/secret";
const OPEN = "https://github.com/acme/open";

/** One batch, run the way the bulk route runs it: each repo in turn. */
async function runBatch(
  repos: Array<{ url: string; namespace?: string; visibility?: "private" | "public" }>,
  owner: { id: string; type: "user" | "org" } = { id: "usr_ada", type: "user" },
) {
  const results = [];
  for (const [index, request] of repos.entries()) {
    results.push(
      await processRepoImport(
        env,
        "job_private",
        request,
        "usr_ada",
        "ada",
        index,
        repos.length,
        undefined,
        undefined,
        owner,
      ),
    );
  }
  return results;
}

async function project(namespace: string, slug: string) {
  const found = await getProjectByPath(env.STATE, namespace, slug, logger);
  return found.success ? found.data : null;
}

describe("bulk import of private GitHub repositories (SI-379)", () => {
  it("imports a covered private repository with the App and a public one anonymously, in one batch", async () => {
    linkedTo.add("user:usr_ada");
    const results = await runBatch([{ url: SECRET }, { url: OPEN }]);

    expect(results).toEqual([
      { success: true, repo: SECRET },
      { success: true, repo: OPEN },
    ]);
    const secret = await project("@ada", "secret");
    expect(secret?.sourcePrivate).toBe(true);
    expect(secret?.visibility).toBe("private");
    // The public one is not marked private, and its branch is GitHub's default.
    const open = await project("@ada", "open");
    expect(open?.sourcePrivate).toBeUndefined();
    expect(open?.sourceDefaultBranch).toBe("trunk");
    expect(queued).toHaveLength(2);
    // The check asked for a token for that repository alone, read-only, for the owner.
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
    // Nothing returned, queued or stored carries the token.
    expect(JSON.stringify(results)).not.toContain(APP_TOKEN);
    expect(JSON.stringify(queued)).not.toContain(APP_TOKEN);
    expect(JSON.stringify(secret)).not.toContain(APP_TOKEN);
    const jobs = await env.DB.prepare("SELECT * FROM import_jobs").all();
    expect(JSON.stringify(jobs.results)).not.toContain(APP_TOKEN);
  });

  it("refuses a private repository no installation covers, with the setup message, and imports the rest", async () => {
    const results = await runBatch([{ url: SECRET }, { url: OPEN }]);

    expect(results[0]).toEqual({ success: false, error: PRIVATE_SOURCE_MESSAGE, repo: SECRET });
    expect(results[1]).toEqual({ success: true, repo: OPEN });
    expect(PRIVATE_SOURCE_MESSAGE).toContain("/github/app/setup");
    // Nothing was created for the refused repository.
    expect(await project("@ada", "secret")).toBeNull();
    const jobs = await env.DB.prepare("SELECT slug FROM import_jobs").all<{ slug: string }>();
    expect(jobs.results.map((row) => row.slug)).toEqual(["open"]);
    expect(queued).toHaveLength(1);
  });

  it("does not count an installation linked to another owner", async () => {
    linkedTo.add("user:usr_wren");
    const [result] = await runBatch([{ url: SECRET }]);
    expect(result).toEqual({ success: false, error: PRIVATE_SOURCE_MESSAGE, repo: SECRET });
    expect(await project("@ada", "secret")).toBeNull();
  });

  it("checks an org's repository against the org's installation, not the importer's own", async () => {
    const org = { id: "org_acme", type: "org" } as const;
    linkedTo.add("user:usr_ada");
    const [refused] = await runBatch([{ url: SECRET, namespace: "@acme" }], org);
    expect(refused?.success).toBe(false);

    linkedTo.add("org:org_acme");
    const [imported] = await runBatch([{ url: SECRET, namespace: "@acme" }], org);
    expect(imported).toEqual({ success: true, repo: SECRET });
    expect((await project("@acme", "secret"))?.sourcePrivate).toBe(true);
  });

  it("refuses to make a private repository's project public", async () => {
    linkedTo.add("user:usr_ada");
    const [result] = await runBatch([{ url: SECRET, visibility: "public" }]);
    expect(result).toEqual({
      success: false,
      error: "This GitHub repository is private, so its project has to be private too.",
      repo: SECRET,
    });
    expect(await project("@ada", "secret")).toBeNull();
    expect(queued).toHaveLength(0);
  });

  it("still imports a public repository as public when asked", async () => {
    const [result] = await runBatch([{ url: OPEN, visibility: "public" }]);
    expect(result).toEqual({ success: true, repo: OPEN });
    expect((await project("@ada", "open"))?.visibility).toBe("public");
  });

  it("fails that repo, asking to try again, when the App check can't be made", async () => {
    vi.mocked(resolveGitHubToken).mockResolvedValue({
      success: false,
      error: new AppError("GitHub is down", "GITHUB_ERROR", 502),
    });
    const [result] = await runBatch([{ url: SECRET }]);
    expect(result).toEqual({
      success: false,
      error: "Couldn't check access to this GitHub repository. Try again shortly.",
      repo: SECRET,
    });
    expect(await project("@ada", "secret")).toBeNull();
  });
});
