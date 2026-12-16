import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

// SI-49: the "Ready to promote" label followed GitHub linkage alone, so a
// linked project with a push mirror on (forge mode) offered a promotion that
// answers 409 PUSH_MIRROR_ENABLED.

vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(),
}));

vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  resolveGitHubToken: vi.fn(),
}));
vi.mock("../src/storage/changes", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/changes")>()),
  getChange: vi.fn(),
}));
vi.mock("../src/storage/state", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/state")>()),
  getProject: vi.fn(),
}));
vi.mock("../src/storage/users", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/users")>()),
  getUserByToken: vi.fn(),
  getUser: vi.fn(),
}));
vi.mock("../src/storage/agents", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/agents")>()),
  getAgentByToken: vi.fn(),
}));

import { resolveGitHubToken } from "../src/github/app-auth";
import { StratumClient } from "../src/mcp/client";
import { authMiddleware } from "../src/middleware/auth";
import { htmlErrorPagesMiddleware } from "../src/middleware/html-errors";
import { changesRouter } from "../src/routes/changes";
import { promotesToGitHub } from "../src/routes/ui";
import { getAgentByToken } from "../src/storage/agents";
import { getChange } from "../src/storage/changes";
import { pushMirrorMode } from "../src/storage/push-mirrors";
import { getProject } from "../src/storage/state";
import { getUser, getUserByToken } from "../src/storage/users";
import type { Change, Env, ProjectEntry } from "../src/types";
import { AppError, NotFoundError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
} as unknown as Logger;
const env = { DB: {} } as unknown as Env;

const project = (linked: boolean): ProjectEntry => ({
  id: "proj-1",
  name: "app",
  slug: "app",
  namespace: "@acme",
  ownerId: "usr_1",
  ownerType: "user",
  remote: "https://acct.artifacts.cloudflare.net/git/ns/acme__app.git",
  createdAt: "2026-12-01T00:00:00.000Z",
  ...(linked ? { sourceUrl: "https://github.com/acme/app", sourceProvider: "github" } : {}),
});

describe("promotesToGitHub", () => {
  it("promotes for a linked project in layer mode", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("layer");
    expect(await promotesToGitHub(env, logger, project(true))).toBe(true);
  });

  it("merges in Stratum for a linked project with a push mirror on", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("forge");
    expect(await promotesToGitHub(env, logger, project(true))).toBe(false);
  });

  it("keeps the linked label when the mirror cannot be read", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("unknown");
    expect(await promotesToGitHub(env, logger, project(true))).toBe(true);
  });

  it("never promotes, and reads no mirror, for a project not linked to GitHub", async () => {
    vi.mocked(pushMirrorMode).mockClear();
    expect(await promotesToGitHub(env, logger, project(false))).toBe(false);
    expect(pushMirrorMode).not.toHaveBeenCalled();
  });
});

// SI-271: promoting where no GitHub credential may act on the repository
// answered with resolveGitHubToken's own message ("No GitHub credential may act
// on o/r for this project's owner"), which names no next step. The three
// refusals a GitHub App setup fixes now say what is missing in plain words,
// with the setup page's address, and keep their codes.
describe("POST /api/changes/:id/github-pr refused for a GitHub App setup (SI-271)", () => {
  // Made up per run: the auth lookup below is mocked, so no real token is needed.
  const USER_TOKEN = `stratum_user_${crypto.randomUUID().replaceAll("-", "")}`;
  const OTHER_TOKEN = `stratum_user_${crypto.randomUUID().replaceAll("-", "")}`;
  const USER_AUTH = { Authorization: `Bearer ${USER_TOKEN}` };
  const OTHER_AUTH = { Authorization: `Bearer ${OTHER_TOKEN}` };

  const linkedProject: ProjectEntry = {
    id: "proj_promote",
    name: "widgets",
    slug: "widgets",
    namespace: "@acme",
    ownerId: "user_test",
    ownerType: "user",
    remote: "https://artifacts.example.com/repos/widgets",
    createdAt: "2026-01-01T00:00:00.000Z",
    sourceUrl: "https://github.com/acme-gh/widgets-repo",
    sourceProvider: "github",
  };

  const acceptedChange: Change = {
    id: "chg_promote1",
    project: "@acme/widgets",
    workspace: "fix-bug",
    status: "accepted",
    evalPassed: true,
    createdAt: "2026-01-01T02:00:00.000Z",
  };

  function makeApp() {
    const app = new Hono<{ Bindings: Env }>();
    app.use("*", htmlErrorPagesMiddleware);
    app.use("*", authMiddleware);
    app.route("/api", changesRouter);
    return app;
  }

  const appEnv = (): Env =>
    ({ ARTIFACTS: {} as Env["ARTIFACTS"], STATE: {} as KVNamespace, DB: {} as D1Database }) as Env;

  const user = (id: string, username: string) => ({
    success: true as const,
    data: {
      id,
      email: `${username}@example.com`,
      username,
      tokenHash: "hash",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  });

  function refuse(code: string, message: string, context?: Record<string, unknown>) {
    vi.mocked(resolveGitHubToken).mockResolvedValue({
      success: false,
      error: new AppError(message, code, 403, context),
    });
  }

  const promote = (auth = USER_AUTH) =>
    makeApp().fetch(
      new Request("http://localhost/api/changes/chg_promote1/github-pr", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...auth },
        body: "{}",
      }),
      appEnv(),
    );

  beforeEach(() => {
    vi.mocked(resolveGitHubToken).mockReset();
    vi.mocked(pushMirrorMode).mockResolvedValue("layer");
    vi.mocked(getUserByToken).mockImplementation(async (_db, token) => {
      if (token === USER_TOKEN) return user("user_test", "test");
      if (token === OTHER_TOKEN) return user("user_other", "other");
      return { success: false, error: new NotFoundError("User", token) };
    });
    vi.mocked(getUser).mockImplementation(async (_db, id) =>
      id === "user_other" ? user("user_other", "other") : user("user_test", "test"),
    );
    vi.mocked(getAgentByToken).mockResolvedValue({
      success: false,
      error: new NotFoundError("Agent", "none"),
    });
    vi.mocked(getChange).mockResolvedValue({ success: true, data: acceptedChange });
    vi.mocked(getProject).mockResolvedValue({ success: true, data: linkedProject });
  });

  const plain =
    "Stratum can't open a pull request on acme-gh/widgets-repo yet. Install the Stratum GitHub App on that repository and link it to @acme.";

  it.each([
    [
      "GITHUB_NOT_AUTHORIZED",
      "No GitHub credential may act on acme-gh/widgets-repo for this project's owner",
    ],
    [
      "GITHUB_APP_NOT_AUTHORIZED",
      "GitHub App installation for acme-gh is not linked to this project's owner",
    ],
  ])("answers %s in plain words with the setup page", async (code, original) => {
    refuse(code, original);
    const res = await promote();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: plain, code, setupUrl: "/github/app/setup" });
  });

  it("names the missing permission for GITHUB_APP_PERMISSION_DENIED, and nothing the error kept for logs", async () => {
    refuse(
      "GITHUB_APP_PERMISSION_DENIED",
      "The GitHub App lacks a permission this needs on acme-gh/widgets-repo (contents: write, pull_requests: write): Resource not accessible by integration",
      { installationId: 987654, permissions: { contents: "write", pull_requests: "write" } },
    );
    const res = await promote();
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; code: string; setupUrl: string };
    expect(body.code).toBe("GITHUB_APP_PERMISSION_DENIED");
    expect(body.setupUrl).toBe("/github/app/setup");
    expect(body.error).toContain("Stratum can't open a pull request on acme-gh/widgets-repo yet.");
    expect(body.error).toContain(
      "needs the Contents (read and write) and Pull requests (read and write) permissions on that repository, and at least one isn't granted",
    );
    expect(body.error).toContain("@acme");
    expect(body.error).not.toContain("987654");
    expect(body.error).not.toContain("pull_requests");
    expect(body.error).not.toContain("Resource not accessible");
  });

  it("still says what to do when the permission is not known", async () => {
    refuse("GITHUB_APP_PERMISSION_DENIED", "The GitHub App lacks a permission", {
      installationId: 987654,
    });
    const body = (await (await promote()).json()) as { error: string; setupUrl: string };
    expect(body.error).toContain("missing a permission it needs on that repository");
    expect(body.error).not.toContain("987654");
    expect(body.setupUrl).toBe("/github/app/setup");
  });

  it("leaves other refusals as they were, with no setup page", async () => {
    vi.mocked(resolveGitHubToken).mockResolvedValue({
      success: false,
      error: new AppError(
        "acme-gh/widgets-repo is already connected to another Stratum project",
        "GITHUB_REPO_NOT_CANONICAL",
        409,
      ),
    });
    const res = await promote();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "acme-gh/widgets-repo is already connected to another Stratum project",
      code: "GITHUB_REPO_NOT_CANONICAL",
    });
  });

  it("tells a caller who can't write to the project nothing about GitHub", async () => {
    refuse("GITHUB_NOT_AUTHORIZED", "No GitHub credential may act on acme-gh/widgets-repo");
    const res = await promote(OTHER_AUTH);
    // The write check comes first and answers as it always has.
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Project access denied" });
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("gives an MCP caller the same message and the setup page's address", async () => {
    refuse("GITHUB_NOT_AUTHORIZED", "No GitHub credential may act on acme-gh/widgets-repo");
    const app = makeApp();
    const client = new StratumClient(
      "https://stratum.test",
      USER_AUTH.Authorization,
      async (request) => app.fetch(request, appEnv()),
    );
    await expect(client.promoteChange("chg_promote1", {})).rejects.toThrow(
      `${plain}\n  Set up the GitHub App: https://stratum.test/github/app/setup`,
    );
  });

  it("passes no other address on to an MCP caller", async () => {
    const client = new StratumClient("https://stratum.test", USER_AUTH.Authorization, async () =>
      Response.json(
        { error: "Refused", code: "X", setupUrl: "https://evil.example/github/app/setup" },
        { status: 403 },
      ),
    );
    const refused = await client.promoteChange("chg_promote1", {}).catch((error: Error) => error);
    expect((refused as Error).message).toBe("Refused");
  });

  it("makes the setup page the next step when the refusal comes from the change page's form", async () => {
    refuse("GITHUB_APP_NOT_AUTHORIZED", "GitHub App installation for acme-gh is not linked");
    const res = await makeApp().fetch(
      new Request("http://localhost/api/changes/chg_promote1/github-pr", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "text/html",
          Referer: "http://localhost/@acme/widgets/changes/chg_promote1",
          ...USER_AUTH,
        },
        body: "",
      }),
      appEnv(),
    );
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("Stratum can&#39;t open a pull request on acme-gh/widgets-repo yet.");
    expect(html).toMatch(
      /<a class="btn btn-primary" href="\/github\/app\/setup">\s*Set up the GitHub App/,
    );
    expect(html).toContain('href="/@acme/widgets/changes/chg_promote1"');
  });
});
