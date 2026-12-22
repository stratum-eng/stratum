/**
 * A private GitHub repository as a project's source (SI-226): the first
 * import, the sync, and the issue import read it only with a GitHub App
 * installation token narrowed to that one repository, sent only to that
 * repository's github.com URL, and never logged.
 *
 * `resolveGitHubToken` (whose installation-link and coverage checks have their
 * own tests) is replaced so each case can say what the App grants; the git
 * transport and the Artifacts push are replaced so nothing leaves the test.
 * The logger keeps every line, so "the token is never logged" is checked
 * against everything the code tried to log.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeCredential } from "./helpers/fake-credential";

const recorded = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../src/utils/logger", () => {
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
  return { createLogger: make, defaultLogger: make() };
});

vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  resolveGitHubToken: vi.fn(),
}));

vi.mock("../src/github/remote", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/remote")>()),
  fetchGitHubBranch: vi.fn(),
}));

vi.mock("../src/storage/git-ops", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/git-ops")>()),
  freshRepoToken: vi.fn(async () => ({ success: true, data: "artifacts-write-token" })),
  pushBranchFastForward: vi.fn(async () => ({ success: true, data: { status: "pushed" } })),
  syncFromGitHub: vi.fn(async () => ({ success: true, data: {} })),
  importFromGitHub: vi.fn(async () => ({
    success: true,
    data: { name: "n", remote: "https://acc.artifacts.cloudflare.net/git/ns/n.git", token: "t" },
  })),
}));

import { resolveGitHubToken } from "../src/github/app-auth";
import {
  ISSUE_VISIBILITY_UNCHECKED,
  PRIVATE_ISSUES_REFUSED,
  resolveIssueReadToken,
} from "../src/github/issue-import-credential";
import {
  checkPrivateSourceAccess,
  importPrivateSource,
  PRIVATE_SOURCE_MESSAGE,
  PRIVATE_SOURCE_REFUSED,
  privateSourceAuth,
  resolveImportSourceAccess,
} from "../src/github/private-source";
import { fetchGitHubBranch } from "../src/github/remote";
import { importProjectSource, syncOrImportProject } from "../src/services/project-sync";
import {
  freshRepoToken,
  importFromGitHub,
  pushBranchFastForward,
  syncFromGitHub,
} from "../src/storage/git-ops";
import type { ArtifactsNamespace, Env, ProjectEntry } from "../src/types";
import { NEW_PROJECT_ERROR_PRIVATE_SOURCE, newProjectError } from "../src/ui/pages/new-project";
import { AppError } from "../src/utils/errors";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ component: "Test" });
/** The narrowed installation token the App hands out in these tests. */
const APP_TOKEN = fakeCredential("ghs_", "N".repeat(36));
/** The instance PAT; it must never read a private source. */
const PAT = fakeCredential("ghp_", "P".repeat(36));
const ARTIFACTS_REMOTE = "https://acc.artifacts.cloudflare.net/git/stratum/acme-widgets.git";

const env = {
  STATE: {} as KVNamespace,
  DB: {} as D1Database,
  ARTIFACTS: {} as ArtifactsNamespace,
} as unknown as Env;

function project(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: "prj_1",
    name: "widgets",
    slug: "widgets",
    namespace: "acme",
    ownerId: "usr_owner",
    ownerType: "user",
    remote: ARTIFACTS_REMOTE,
    createdAt: "2026-12-01T00:00:00.000Z",
    sourceUrl: "https://github.com/acme/widgets",
    sourceProvider: "github",
    sourceOwner: "acme",
    sourceRepo: "widgets",
    sourcePrivate: true,
    ...overrides,
  };
}

const appGrants = () =>
  vi
    .mocked(resolveGitHubToken)
    .mockImplementation(async (_env, target) =>
      target.repoScope
        ? { success: true, data: { token: APP_TOKEN, source: "app" } }
        : { success: true, data: { token: PAT, source: "pat" } },
    );

const appRefuses = (code = "GITHUB_APP_NOT_AUTHORIZED") =>
  vi
    .mocked(resolveGitHubToken)
    .mockImplementation(async (_env, target) =>
      target.repoScope
        ? { success: false, error: new AppError("not linked", code, 403) }
        : { success: true, data: { token: PAT, source: "pat" } },
    );

function expectNoTokenLogged(): void {
  for (const line of recorded.lines) {
    expect(line).not.toContain(APP_TOKEN);
    expect(line).not.toContain(PAT);
  }
}

beforeEach(() => {
  recorded.lines.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  expectNoTokenLogged();
});

describe("resolveImportSourceAccess (SI-379)", () => {
  const owner = { type: "user" as const, id: "usr_ada" };

  it.each([
    ["a public GitHub repository", "https://github.com/acme/widgets", "public"],
    [
      "a repository whose visibility could not be read",
      "https://github.com/acme/widgets",
      undefined,
    ],
    ["a private repository on another provider", "https://gitlab.com/acme/widgets", "private"],
    ["a URL that is not a string", 42, "private"],
  ] as const)("treats %s as a public source, asking the App nothing", async (_label, url, seen) => {
    const access = await resolveImportSourceAccess(env, url, seen, owner, logger);
    expect(access).toEqual({ success: true, data: { sourcePrivate: false } });
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it.each(["private", "not_found"] as const)(
    "checks a GitHub repository the provider called %s, and marks it private when covered",
    async (seen) => {
      appGrants();
      const access = await resolveImportSourceAccess(
        env,
        "https://github.com/acme/widgets",
        seen,
        owner,
        logger,
      );
      expect(access).toEqual({ success: true, data: { sourcePrivate: true } });
      expect(resolveGitHubToken).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ owner: "acme", repo: "widgets", principal: owner }),
        logger,
      );
    },
  );

  it("refuses with the install-and-link fix when no linked installation covers it", async () => {
    appRefuses("GITHUB_APP_NOT_AUTHORIZED");
    const access = await resolveImportSourceAccess(
      env,
      "https://github.com/acme/widgets",
      "private",
      owner,
      logger,
    );
    expect(access.success).toBe(false);
    if (access.success) return;
    expect(access.error.code).toBe(PRIVATE_SOURCE_REFUSED);
  });
});

describe("checkPrivateSourceAccess (SI-226)", () => {
  it("asks for a token narrowed to the one repository, read-only, for the import's owner", async () => {
    appGrants();
    const owner = { type: "org" as const, id: "org_acme" };
    const checked = await checkPrivateSourceAccess(
      env,
      { owner: "acme", repo: "widgets" },
      owner,
      logger,
    );
    expect(checked.success).toBe(true);
    expect(resolveGitHubToken).toHaveBeenCalledWith(
      env,
      {
        owner: "acme",
        repo: "widgets",
        principal: owner,
        repoScope: { permissions: { contents: "read" } },
      },
      logger,
    );
  });

  it.each([
    "GITHUB_APP_NOT_CONFIGURED",
    "GITHUB_APP_NOT_INSTALLED",
    "GITHUB_APP_NOT_AUTHORIZED",
    "GITHUB_APP_PERMISSION_DENIED",
  ])("refuses with the install-and-link fix when the App answers %s", async (code) => {
    appRefuses(code);
    const checked = await checkPrivateSourceAccess(
      env,
      { owner: "acme", repo: "widgets" },
      { type: "user", id: "usr_someone_else" },
      logger,
    );
    expect(checked.success).toBe(false);
    if (checked.success) return;
    expect(checked.error.code).toBe(PRIVATE_SOURCE_REFUSED);
    expect(checked.error.statusCode).toBe(403);
    expect(checked.error.message).toBe(PRIVATE_SOURCE_MESSAGE);
    expect(checked.error.message).toContain("/github/app/setup");
  });

  it("passes on a transient failure rather than calling it a refusal", async () => {
    vi.mocked(resolveGitHubToken).mockResolvedValue({
      success: false,
      error: new AppError("GitHub is down", "GITHUB_ERROR", 502),
    });
    const checked = await checkPrivateSourceAccess(
      env,
      { owner: "acme", repo: "widgets" },
      { type: "user", id: "usr_owner" },
      logger,
    );
    expect(checked.success).toBe(false);
    if (checked.success) return;
    expect(checked.error.code).toBe("GITHUB_ERROR");
  });

  it("tells the form the same fix", () => {
    expect(newProjectError(NEW_PROJECT_ERROR_PRIVATE_SOURCE)?.message).toBe(PRIVATE_SOURCE_MESSAGE);
  });
});

describe("importing a private source (SI-226)", () => {
  beforeEach(() => {
    vi.mocked(fetchGitHubBranch).mockResolvedValue({
      success: true,
      data: { tip: "a".repeat(40) },
    });
  });

  it("fetches from github.com with the narrowed token and pushes into the project's repository", async () => {
    appGrants();
    const result = await importProjectSource(
      env,
      project(),
      {
        artifactsRepoName: "acme-widgets",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        depth: 10,
      },
      logger,
    );
    expect(result).toEqual({ success: true, data: { remote: ARTIFACTS_REMOTE } });
    // Artifacts' own (anonymous) import is never used for a private source.
    expect(importFromGitHub).not.toHaveBeenCalled();
    expect(resolveGitHubToken).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        owner: "acme",
        repo: "widgets",
        principal: { type: "user", id: "usr_owner" },
        repoScope: { permissions: { contents: "read" } },
      }),
      logger,
    );
    const [, , remote, branch, opts] = vi.mocked(fetchGitHubBranch).mock.calls[0] ?? [];
    expect(remote).toEqual({
      owner: "acme",
      repo: "widgets",
      url: "https://github.com/acme/widgets.git",
      token: APP_TOKEN,
    });
    expect(branch).toBe("main");
    expect(opts).toMatchObject({ depth: 10 });
    expect(freshRepoToken).toHaveBeenCalledWith(env.ARTIFACTS, ARTIFACTS_REMOTE, "write", logger);
    const push = vi.mocked(pushBranchFastForward).mock.calls[0];
    expect(push?.[0]).toBe(ARTIFACTS_REMOTE);
    // The GitHub token never goes to Artifacts.
    expect(push?.[1]).toBe("artifacts-write-token");
  });

  it("fetches from the URL built for the token, never the stored source URL", async () => {
    appGrants();
    await importProjectSource(
      env,
      project({ sourceUrl: "https://github.com/acme/widgets.git/" }),
      { artifactsRepoName: "n", sourceUrl: "https://evil.test/x", branch: "main", depth: 10 },
      logger,
    );
    const remote = vi.mocked(fetchGitHubBranch).mock.calls[0]?.[2];
    expect(remote?.url).toBe("https://github.com/acme/widgets.git");
  });

  it("is refused with the fix when the App can't read it for this owner", async () => {
    appRefuses();
    const result = await importProjectSource(
      env,
      project(),
      {
        artifactsRepoName: "n",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        depth: 10,
      },
      logger,
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe(PRIVATE_SOURCE_REFUSED);
    expect(fetchGitHubBranch).not.toHaveBeenCalled();
    expect(importFromGitHub).not.toHaveBeenCalled();
  });

  it("retries with full history when Artifacts refuses the shallow push", async () => {
    vi.mocked(pushBranchFastForward)
      .mockResolvedValueOnce({ success: true, data: { status: "rejected", detail: "shallow" } })
      .mockResolvedValueOnce({ success: true, data: { status: "pushed" } });
    const result = await importPrivateSource(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      {
        owner: "acme",
        repo: "widgets",
        url: "https://github.com/acme/widgets.git",
        token: APP_TOKEN,
      },
      "main",
      10,
      logger,
    );
    expect(result.success).toBe(true);
    const fetches = vi.mocked(fetchGitHubBranch).mock.calls;
    expect(fetches).toHaveLength(2);
    expect(fetches[0]?.[4]).toMatchObject({ depth: 10 });
    expect(fetches[1]?.[4]).not.toHaveProperty("depth");
  });

  it("doesn't retry a fetch GitHub refused", async () => {
    vi.mocked(fetchGitHubBranch).mockResolvedValue({
      success: false,
      error: new AppError("GitHub refused", "GITHUB_ACCESS_DENIED", 403),
    });
    const result = await importPrivateSource(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      {
        owner: "acme",
        repo: "widgets",
        url: "https://github.com/acme/widgets.git",
        token: APP_TOKEN,
      },
      "main",
      10,
      logger,
    );
    expect(result.success).toBe(false);
    expect(fetchGitHubBranch).toHaveBeenCalledTimes(1);
    expect(pushBranchFastForward).not.toHaveBeenCalled();
  });

  it("leaves a public source to Artifacts' own import, with no token", async () => {
    const result = await importProjectSource(
      env,
      project({ sourcePrivate: undefined }),
      {
        artifactsRepoName: "n",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        depth: 10,
      },
      logger,
    );
    expect(result.success).toBe(true);
    expect(importFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      "n",
      "https://github.com/acme/widgets",
      logger,
      "main",
      10,
    );
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });
});

describe("syncing a private source (SI-226)", () => {
  it("fetches with the narrowed token from the repository's github.com URL", async () => {
    appGrants();
    const outcome = await syncOrImportProject(
      env.ARTIFACTS,
      {
        remote: ARTIFACTS_REMOTE,
        artifactsRepoName: "acme-widgets",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        privateSource: { env, project: project() },
      },
      logger,
    );
    expect(outcome).toEqual({ remote: ARTIFACTS_REMOTE });
    expect(syncFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      "https://github.com/acme/widgets.git",
      logger,
      "main",
      undefined,
      undefined,
      APP_TOKEN,
    );
  });

  it("fails the sync with the fix when the App no longer reads it, and fetches nothing", async () => {
    appRefuses();
    const outcome = await syncOrImportProject(
      env.ARTIFACTS,
      {
        remote: ARTIFACTS_REMOTE,
        artifactsRepoName: "acme-widgets",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        privateSource: { env, project: project() },
      },
      logger,
    );
    expect(outcome.error?.code).toBe(PRIVATE_SOURCE_REFUSED);
    expect(syncFromGitHub).not.toHaveBeenCalled();
  });

  it("syncs a public source anonymously, exactly as before", async () => {
    await syncOrImportProject(
      env.ARTIFACTS,
      {
        remote: ARTIFACTS_REMOTE,
        artifactsRepoName: "acme-widgets",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        privateSource: { env, project: project({ sourcePrivate: undefined }) },
      },
      logger,
    );
    expect(syncFromGitHub).toHaveBeenCalledWith(
      env.ARTIFACTS,
      ARTIFACTS_REMOTE,
      "https://github.com/acme/widgets",
      logger,
      "main",
    );
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("reads a private source's latest commit with its own token, and nothing else's", async () => {
    appGrants();
    expect(await privateSourceAuth(env, project(), logger)).toEqual({ token: APP_TOKEN });
    expect(await privateSourceAuth(env, project({ sourcePrivate: undefined }), logger)).toBe(
      undefined,
    );
    appRefuses();
    expect(await privateSourceAuth(env, project(), logger)).toBe(undefined);
  });
});

describe("resolveIssueReadToken (SI-226)", () => {
  const visibility = (body: Record<string, unknown> | null, status = 200) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        body === null
          ? new Response("unavailable", { status })
          : new Response(JSON.stringify(body), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
      ),
    );

  it("reads a public repository with the owner's usual credential", async () => {
    appGrants();
    visibility({ private: false, visibility: "public" });
    const token = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(token).toEqual({ success: true, data: { token: PAT, private: false } });
  });

  it("reads a private repository only with an App token narrowed to issues: read", async () => {
    appGrants();
    visibility({ private: true, visibility: "private" });
    const token = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(token).toEqual({ success: true, data: { token: APP_TOKEN, private: true } });
    expect(resolveGitHubToken).toHaveBeenLastCalledWith(
      env,
      {
        owner: "acme",
        repo: "widgets",
        principal: { type: "user", id: "usr_owner" },
        repoScope: { permissions: { issues: "read" } },
      },
      logger,
    );
  });

  it("refuses a private repository the App can't read, rather than use the PAT", async () => {
    appRefuses("GITHUB_APP_PERMISSION_DENIED");
    visibility({ private: true });
    const token = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(token.success).toBe(false);
    if (token.success) return;
    expect(token.error.code).toBe(PRIVATE_ISSUES_REFUSED);
  });

  it("fails closed when GitHub doesn't answer the visibility check", async () => {
    appGrants();
    // Not a 404, which would send it to the App; not a 5xx, which the client retries.
    visibility(null, 401);
    const token = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(token.success).toBe(false);
    if (token.success) return;
    expect(token.error.code).toBe(ISSUE_VISIBILITY_UNCHECKED);
  });

  it("tries the App when the usual credential can't see the repository", async () => {
    appGrants();
    visibility(null, 404);
    const token = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(token).toEqual({ success: true, data: { token: APP_TOKEN, private: true } });
  });

  it("refuses an unseen repository the App can't read either", async () => {
    appRefuses("GITHUB_APP_NOT_INSTALLED");
    visibility(null, 404);
    const token = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(token.success).toBe(false);
    if (token.success) return;
    expect(token.error.code).toBe(PRIVATE_ISSUES_REFUSED);
  });

  it("tries the App when there is no usual credential, and keeps the old refusal otherwise", async () => {
    vi.mocked(resolveGitHubToken).mockImplementation(async (_env, target) =>
      target.repoScope
        ? { success: true, data: { token: APP_TOKEN, source: "app" } }
        : { success: false, error: new AppError("not bound", "GITHUB_NOT_AUTHORIZED", 403) },
    );
    const granted = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(granted).toEqual({ success: true, data: { token: APP_TOKEN, private: true } });

    vi.mocked(resolveGitHubToken).mockImplementation(async (_env, target) =>
      target.repoScope
        ? { success: false, error: new AppError("no app", "GITHUB_APP_NOT_INSTALLED", 404) }
        : { success: false, error: new AppError("not bound", "GITHUB_NOT_AUTHORIZED", 403) },
    );
    const refused = await resolveIssueReadToken(
      env,
      project(),
      { owner: "acme", repo: "widgets" },
      logger,
    );
    expect(refused.success).toBe(false);
    if (refused.success) return;
    expect(refused.error.code).toBe("GITHUB_NOT_AUTHORIZED");
    expectNoTokenLogged();
  });
});
