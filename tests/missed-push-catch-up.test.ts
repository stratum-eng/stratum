/**
 * The hourly check for a missed GitHub push (SI-380), against the real SQLite
 * D1 harness and an in-memory KV. GitHub is a fetch the test answers; the App
 * token is a stub, so no credential is minted and nothing touches the network.
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  resolveGitHubToken: vi.fn(),
}));

import { resolveGitHubToken } from "../src/github/app-auth";
import {
  CATCH_UP_CHECKED_KEY,
  CATCH_UP_PROJECT_LIMIT,
  CATCH_UP_RUN_DEADLINE_MS,
  type CatchUpEnv,
  catchUpMissedPushes,
  MISSED_WEBHOOK_REASON,
} from "../src/services/missed-push-catch-up";
import { getProjectByPath, setProject } from "../src/storage/state";
import { getSyncStatus } from "../src/storage/sync";
import type { ProjectEntry, SyncJobMessage } from "../src/types";
import { AppError } from "../src/utils/errors";
import { createLogger, type Logger } from "../src/utils/logger";
import { err, ok } from "../src/utils/result";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "missed-push-catch-up-test" });
const SYNCED = "a".repeat(40);
const AHEAD = "b".repeat(40);
const NOW = Date.parse("2026-12-22T10:30:00.000Z");
const APP_TOKEN = fakeCredential("ghs_", "catchupinstallationtoken0000000000");

const open: DatabaseSync[] = [];
let raw: DatabaseSync;
let env: CatchUpEnv & { STATE: ReturnType<typeof makeFakeKV> };
let send: ReturnType<typeof vi.fn>;

function makeEnv(overrides: Partial<CatchUpEnv> = {}) {
  const handle = makeSqliteD1();
  open.push(handle.raw);
  raw = handle.raw;
  send = vi.fn(async () => {});
  return {
    DB: handle.db,
    STATE: makeFakeKV(),
    IMPORT_QUEUE: { send, sendBatch: vi.fn() } as unknown as CatchUpEnv["IMPORT_QUEUE"],
    GITHUB_APP_ID: "123",
    GITHUB_APP_PRIVATE_KEY: "not-a-real-key",
    ...overrides,
  } as CatchUpEnv & { STATE: ReturnType<typeof makeFakeKV> };
}

function project(slug: string, overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: `prj_${slug}`,
    name: slug,
    slug,
    namespace: "@acme",
    ownerId: "usr_owner",
    ownerType: "user",
    remote: `https://artifacts.example.com/git/acme/${slug}.git`,
    createdAt: "2026-12-01T00:00:00.000Z",
    sourceUrl: `https://github.com/acme/${slug}`,
    sourceProvider: "github",
    lastSyncedCommit: SYNCED,
    autoSyncEnabled: true,
    ...overrides,
  };
}

async function seed(...entries: ProjectEntry[]): Promise<void> {
  for (const entry of entries) {
    const saved = await setProject(env.STATE, entry, logger);
    if (!saved.success) throw saved.error;
  }
}

/** Links an App installation on GitHub account `acme` to the projects' owner. */
function linkApp(): void {
  raw
    .prepare(
      `INSERT INTO github_app_installations
         (installation_id, account_login, account_id, account_type,
          stratum_owner_type, stratum_owner_id)
       VALUES (1, 'acme', '1', 'Organization', 'user', 'usr_owner')`,
    )
    .run();
}

function enableMirror(entry: ProjectEntry): void {
  raw
    .prepare(
      `INSERT INTO push_mirrors
         (project_id, namespace, slug, repo_owner, repo_name, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'acme', ?, 1, '2026-12-01', '2026-12-01')`,
    )
    .run(entry.id, entry.namespace, entry.slug, entry.slug);
}

type Answer = (url: string) => Response | Promise<Response>;

/** A compare answer with `status`, shaped like GitHub's. */
function compareSays(status: string): Answer {
  return () =>
    new Response(
      JSON.stringify({ status, ahead_by: 1, behind_by: 0, total_commits: 1, commits: [] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
}

const COMPARE_URL = `https://api.github.com/repos/acme/widgets/compare/${SYNCED}...${AHEAD}?per_page=1`;

/**
 * A GitHub that answers every branch-head read with `sha` (or what the
 * function returns), and every compare read with `compare`, by default "ahead".
 */
function githubAt(sha: string | Answer, compare: Answer = compareSays("ahead")) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/compare/")) return compare(url);
    if (typeof sha === "function") return sha(url);
    return new Response(sha, { status: 200 });
  });
}

function calledUrls(fetchImpl: ReturnType<typeof githubAt>): string[] {
  return fetchImpl.mock.calls.map((call) => String(call[0]));
}

function sentMessages(): SyncJobMessage[] {
  return send.mock.calls.map((call) => call[0] as SyncJobMessage);
}

function claims() {
  return raw.prepare("SELECT namespace, slug, claimed_by FROM sync_claims").all() as Array<{
    namespace: string;
    slug: string;
    claimed_by: string;
  }>;
}

function importJobs() {
  return raw.prepare("SELECT id, project_id, status FROM import_jobs").all() as Array<{
    id: string;
    project_id: string;
    status: string;
  }>;
}

async function checkedTimes(): Promise<Record<string, number>> {
  const stored = await env.STATE.get(CATCH_UP_CHECKED_KEY);
  return stored ? (JSON.parse(stored) as Record<string, number>) : {};
}

function spyLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const record =
    (level: string) =>
    (message: string, ...rest: unknown[]) => {
      lines.push(`${level} ${message} ${JSON.stringify(rest)}`);
    };
  const spy = {
    lines,
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    child: () => spy,
  };
  return spy as unknown as Logger & { lines: string[] };
}

beforeEach(() => {
  env = makeEnv();
  vi.mocked(resolveGitHubToken).mockResolvedValue(
    err(new AppError("not installed", "GITHUB_APP_NOT_INSTALLED", 404)),
  );
});

afterEach(() => {
  for (const db of open.splice(0)) db.close();
  vi.resetAllMocks();
});

describe("a project whose GitHub head equals Stratum's", () => {
  it("makes one GitHub read and starts no sync", async () => {
    await seed(project("widgets"));
    const fetchImpl = githubAt(SYNCED);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://api.github.com/repos/acme/widgets/commits/main",
    );
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Accept).toBe("application/vnd.github.sha");
    expect(headers.Authorization).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(claims()).toEqual([]);
    expect(importJobs()).toEqual([]);
    expect(result).toMatchObject({ checked: 1, upToDate: 1, queued: 0, errors: 0 });
    expect(await checkedTimes()).toEqual({ prj_widgets: NOW });
  });

  it("compares the heads without regard to case", async () => {
    await seed(project("widgets", { lastSyncedCommit: "A".repeat(40) }));

    const result = await catchUpMissedPushes(env, logger, {
      nowMs: NOW,
      fetchImpl: githubAt(`${SYNCED}\n`),
    });

    expect(result).toMatchObject({ upToDate: 1, queued: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("a project GitHub is ahead of", () => {
  it("starts one sync, marked auto with the reason missed webhook", async () => {
    await seed(project("widgets", { sourceDefaultBranch: "release/2.x" }));
    const fetchImpl = githubAt(AHEAD);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(calledUrls(fetchImpl)).toEqual([
      "https://api.github.com/repos/acme/widgets/commits/release/2.x",
      COMPARE_URL,
    ]);
    const compareHeaders = fetchImpl.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(compareHeaders.Accept).toBe("application/vnd.github+json");
    expect(fetchImpl.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(result).toMatchObject({ checked: 1, upToDate: 0, queued: 1, notAhead: 0 });
    const messages = sentMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "github.sync",
      projectId: "prj_widgets",
      namespace: "@acme",
      slug: "widgets",
      githubUrl: "https://github.com/acme/widgets",
      branch: "release/2.x",
      depth: 10,
      trigger: "auto",
      reason: MISSED_WEBHOOK_REASON,
    });
    // The same bookkeeping a push webhook does: the claim, the job, the status.
    const importId = messages[0]?.importId;
    expect(claims()).toEqual([{ namespace: "@acme", slug: "widgets", claimed_by: importId }]);
    expect(importJobs()).toEqual([
      expect.objectContaining({ id: importId, project_id: "prj_widgets" }),
    ]);
    const status = await getSyncStatus(env.STATE, "@acme", "widgets", logger);
    expect(status.success && status.data?.lastSyncStatus).toBe("in_progress");
  });

  it("uses the depth the project was imported at", async () => {
    await seed(project("widgets"));
    const created = await (await import("../src/storage/imports")).createImportJob(
      env.DB,
      {
        id: "imp_old",
        projectId: "prj_widgets",
        namespace: "@acme",
        slug: "widgets",
        sourceUrl: "https://github.com/acme/widgets",
        branch: "main",
        depth: 250,
      },
      logger,
    );
    if (!created.success) throw created.error;

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl: githubAt(AHEAD) });

    expect(sentMessages()[0]?.depth).toBe(250);
  });

  it("stands aside when a sync already holds the project", async () => {
    await seed(project("widgets"));
    raw
      .prepare(
        "INSERT INTO sync_claims (namespace, slug, claimed_by, claimed_at_ms) VALUES (?, ?, ?, ?)",
      )
      // The claim's clock is the real one.
      .run("@acme", "widgets", "imp_running", Date.now());

    const result = await catchUpMissedPushes(env, logger, {
      nowMs: NOW,
      fetchImpl: githubAt(AHEAD),
    });

    expect(result).toMatchObject({ queued: 0, alreadySyncing: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(claims()).toEqual([{ namespace: "@acme", slug: "widgets", claimed_by: "imp_running" }]);
  });

  it.each([
    ["an error", new Error("queue unavailable")],
    ["a bare value", "queue unavailable"],
  ])("gives the claim back when the queue refuses the job with %s", async (_label, refusal) => {
    await seed(project("widgets"));
    send.mockRejectedValueOnce(refusal);

    const result = await catchUpMissedPushes(env, logger, {
      nowMs: NOW,
      fetchImpl: githubAt(AHEAD),
    });

    expect(result).toMatchObject({ queued: 0, errors: 1 });
    expect(claims()).toEqual([]);
    expect(importJobs()).toEqual([]);
  });

  it("does not touch the project entry itself", async () => {
    const entry = project("widgets");
    await seed(entry);

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl: githubAt(AHEAD) });

    const stored = await getProjectByPath(env.STATE, "@acme", "widgets", logger);
    expect(stored.success && stored.data).toEqual(entry);
  });
});

describe("which projects are checked", () => {
  it("skips a project that mirrors to GitHub", async () => {
    const mirrored = project("widgets");
    await seed(mirrored);
    enableMirror(mirrored);
    const fetchImpl = githubAt(AHEAD);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(result.checked).toBe(0);
  });

  it("skips a project with neither auto-sync nor a linked App", async () => {
    await seed(project("widgets", { autoSyncEnabled: false }));
    const fetchImpl = githubAt(AHEAD);

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await checkedTimes()).toEqual({});
  });

  it("checks a project with auto-sync off whose owner is linked to the App, with the App's token", async () => {
    await seed(project("widgets", { autoSyncEnabled: false }));
    linkApp();
    vi.mocked(resolveGitHubToken).mockResolvedValue(ok({ token: APP_TOKEN, source: "app" }));
    const fetchImpl = githubAt(AHEAD);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    // The head read, then the compare, both with the App's token.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const call of fetchImpl.mock.calls) {
      const headers = call[1]?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${APP_TOKEN}`);
    }
    // Narrowed to the one repository, read-only, so the PAT is never used.
    expect(resolveGitHubToken).toHaveBeenCalledWith(
      env,
      {
        owner: "acme",
        repo: "widgets",
        principal: { type: "user", id: "usr_owner" },
        repoScope: { permissions: { contents: "read" } },
      },
      expect.anything(),
    );
    expect(result.queued).toBe(1);
  });

  it("checks a project whose owner the operator bound to the repo's GitHub owner", async () => {
    env = makeEnv({ GITHUB_ALLOWED_OWNERS: "acme=user:usr_owner" });
    await seed(project("widgets", { autoSyncEnabled: false }));
    const fetchImpl = githubAt(SYNCED);

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("reads a public repository anonymously when the App gives no token", async () => {
    await seed(project("widgets", { autoSyncEnabled: false }));
    linkApp();
    const fetchImpl = githubAt(SYNCED);

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it("does not ask for an App token when the App is not configured", async () => {
    env = makeEnv({ GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined });
    await seed(project("widgets"));
    linkApp();

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl: githubAt(SYNCED) });

    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("never reads a private repository anonymously", async () => {
    await seed(project("widgets", { sourcePrivate: true }));
    const fetchImpl = githubAt(AHEAD);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(result.checked).toBe(0);
    // Stamped, so it does not hold the front of the queue every hour.
    expect(await checkedTimes()).toEqual({ prj_widgets: NOW });
  });

  it("reads a private repository with its narrowed App token, and never logs the token", async () => {
    await seed(project("widgets", { sourcePrivate: true }));
    linkApp();
    vi.mocked(resolveGitHubToken).mockResolvedValue(ok({ token: APP_TOKEN, source: "app" }));
    const fetchImpl = githubAt(AHEAD);
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.queued).toBe(1);
    expect(spy.lines.join("\n")).not.toContain(APP_TOKEN);
  });

  it.each([
    ["has no recorded synced commit", { lastSyncedCommit: undefined }],
    ["has a recorded commit that is not a sha", { lastSyncedCommit: "main" }],
    ["has not finished its import", { importCompleted: false }],
    ["has no Artifacts repository", { remote: "" }],
    ["has no upstream", { sourceUrl: undefined }],
    [
      "follows another provider",
      { sourceUrl: "https://gitlab.com/acme/widgets", sourceProvider: "gitlab" as const },
    ],
    ["names an owner GitHub would not accept", { sourceUrl: "https://github.com/-acme/widgets" }],
    ["has a branch name that is not a plain ref", { sourceDefaultBranch: "main?x=1" }],
    ["has a branch with a dot-dot segment", { sourceDefaultBranch: "a/../b" }],
  ])("skips a project that %s, without a GitHub read", async (_label, overrides) => {
    await seed(project("widgets", overrides as Partial<ProjectEntry>));
    const fetchImpl = githubAt(AHEAD);

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("does nothing without an import queue", async () => {
    env = makeEnv({ IMPORT_QUEUE: undefined });
    await seed(project("widgets"));
    const fetchImpl = githubAt(AHEAD);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.checked).toBe(0);
  });

  it("does nothing when the projects can't be listed", async () => {
    env.STATE.list = (async () => {
      throw new Error("kv down");
    }) as unknown as typeof env.STATE.list;
    const fetchImpl = githubAt(AHEAD);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.checked).toBe(0);
  });
});

describe("a GitHub read that fails", () => {
  it.each([
    ["a server error", () => new Response("oops", { status: 500 })],
    ["a not-found", () => new Response("Not Found", { status: 404 })],
    ["a refusal that is not a rate limit", () => new Response("Forbidden", { status: 403 })],
    ["an answer that is not a sha", () => new Response("<html>", { status: 200 })],
  ])("skips that project on %s and checks the rest", async (_label, answer) => {
    await seed(project("alpha"), project("beta"));
    const fetchImpl = githubAt((url) =>
      url.includes("/alpha/") ? answer() : new Response(AHEAD, { status: 200 }),
    );

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    // alpha's head, beta's head, beta's compare.
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ errors: 1, checked: 1, queued: 1, rateLimited: false });
    expect(sentMessages().map((message) => message.slug)).toEqual(["beta"]);
  });

  it("skips a project whose answer can't be read", async () => {
    await seed(project("alpha"));
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error("stream reset"));
      },
    });
    const fetchImpl = githubAt(() => new Response(broken, { status: 200 }));

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ errors: 1, checked: 0 });
  });

  it("uses the global fetch and the real clock when none is given", async () => {
    await seed(project("alpha"));
    const globalFetch = githubAt(SYNCED);
    vi.stubGlobal("fetch", globalFetch);
    const before = Date.now();

    try {
      const result = await catchUpMissedPushes(env, logger);
      expect(result).toMatchObject({ checked: 1, upToDate: 1 });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(globalFetch).toHaveBeenCalledOnce();
    expect((await checkedTimes()).prj_alpha).toBeGreaterThanOrEqual(before);
  });

  it("skips a project whose read throws, and never logs GitHub's error body", async () => {
    await seed(project("alpha"), project("beta"));
    const fetchImpl = githubAt((url) => {
      if (url.includes("/alpha/")) throw new Error("network down");
      return new Response("secret body text", { status: 502 });
    });
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ errors: 2, checked: 0, queued: 0 });
    expect(spy.lines.join("\n")).not.toContain("secret body text");
  });

  it.each([
    ["429", () => new Response("slow down", { status: 429 })],
    [
      "403 with no requests left",
      () =>
        new Response("rate limit", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    ],
    [
      "403 with retry-after",
      () => new Response("secondary", { status: 403, headers: { "retry-after": "60" } }),
    ],
  ])("stops the run on a rate limit (%s) without failing it", async (_label, answer) => {
    await seed(project("alpha"), project("beta"), project("gamma"));
    const fetchImpl = githubAt(answer);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ rateLimited: true, rateLimitedSkipped: 3, checked: 0 });
    expect(send).not.toHaveBeenCalled();
    // The limited project is not stamped, so it is first next hour.
    expect(await checkedTimes()).toEqual({});
  });
});

describe("the cap", () => {
  it("is 200 projects a run by default", () => {
    expect(CATCH_UP_PROJECT_LIMIT).toBe(200);
  });

  it("checks at most the cap, oldest check first, and leaves the rest for the next run", async () => {
    await seed(project("alpha"), project("beta"), project("gamma"));
    await env.STATE.put(
      CATCH_UP_CHECKED_KEY,
      JSON.stringify({ prj_alpha: NOW - 1_000, prj_beta: NOW - 3_000 }),
    );
    const fetchImpl = githubAt(SYNCED);
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, { nowMs: NOW, fetchImpl, limit: 2 });

    // gamma was never checked, then beta is older than alpha.
    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://api.github.com/repos/acme/gamma/commits/main",
      "https://api.github.com/repos/acme/beta/commits/main",
    ]);
    expect(result).toMatchObject({ checked: 2, overCap: 1 });
    expect(spy.lines.some((line) => line.includes("left projects for the next run"))).toBe(true);
    expect(await checkedTimes()).toEqual({
      prj_alpha: NOW - 1_000,
      prj_beta: NOW,
      prj_gamma: NOW,
    });

    // The next run starts with the one the cap left out.
    const next = githubAt(SYNCED);
    await catchUpMissedPushes(env, logger, { nowMs: NOW + 1, fetchImpl: next, limit: 1 });
    expect(next.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://api.github.com/repos/acme/alpha/commits/main",
    ]);
  });

  it("does not spend the cap on projects that are not checked", async () => {
    const mirrored = project("alpha");
    await seed(mirrored, project("beta", { autoSyncEnabled: false }), project("gamma"));
    enableMirror(mirrored);
    const fetchImpl = githubAt(SYNCED);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl, limit: 1 });

    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://api.github.com/repos/acme/gamma/commits/main",
    ]);
    expect(result).toMatchObject({ checked: 1, overCap: 0 });
  });

  it("drops check times of projects that no longer follow GitHub, and ignores a bad record", async () => {
    await seed(project("alpha"));
    await env.STATE.put(CATCH_UP_CHECKED_KEY, JSON.stringify({ prj_gone: 1, prj_alpha: "x" }));

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl: githubAt(SYNCED) });

    expect(await checkedTimes()).toEqual({ prj_alpha: NOW });
  });

  it.each([
    ["not JSON", "not json"],
    ["a list", "[1, 2]"],
    ["null", "null"],
  ])("reads a record that is %s as never checked", async (_label, stored) => {
    await seed(project("alpha"));
    await env.STATE.put(CATCH_UP_CHECKED_KEY, stored);
    const fetchImpl = githubAt(SYNCED);

    await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("reads the check times as never checked when KV can't be read", async () => {
    await seed(project("alpha"));
    const get = env.STATE.get.bind(env.STATE);
    env.STATE.get = (async (key: string) => {
      if (key === CATCH_UP_CHECKED_KEY) throw "kv down";
      return get(key);
    }) as typeof env.STATE.get;
    const fetchImpl = githubAt(SYNCED);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(result.checked).toBe(1);
  });

  it.each([
    ["an error", new Error("kv down")],
    ["a bare value", "kv down"],
  ])("finishes the run when the check times can't be written (%s)", async (_label, failure) => {
    await seed(project("alpha"));
    const put = env.STATE.put.bind(env.STATE);
    env.STATE.put = (async (key: string, value: string) => {
      if (key === CATCH_UP_CHECKED_KEY) throw failure;
      return put(key, value);
    }) as typeof env.STATE.put;

    const result = await catchUpMissedPushes(env, logger, {
      nowMs: NOW,
      fetchImpl: githubAt(SYNCED),
    });

    expect(result).toMatchObject({ checked: 1, upToDate: 1 });
  });
});

describe("a head that moved, asked of GitHub's compare", () => {
  it.each([
    ["behind", "behind"],
    ["diverged (a force-push)", "diverged"],
  ])("starts no sync when GitHub is %s", async (_label, status) => {
    await seed(project("widgets"));
    const fetchImpl = githubAt(AHEAD, compareSays(status));
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, { nowMs: NOW, fetchImpl });

    expect(calledUrls(fetchImpl)).toEqual([
      "https://api.github.com/repos/acme/widgets/commits/main",
      COMPARE_URL,
    ]);
    expect(result).toMatchObject({ checked: 1, notAhead: 1, queued: 0, upToDate: 0, errors: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(claims()).toEqual([]);
    expect(importJobs()).toEqual([]);
    expect(await checkedTimes()).toEqual({ prj_widgets: NOW });
    const line = spy.lines.find((entry) => entry.includes("not ahead of the last synced commit"));
    expect(line).toContain("prj_widgets");
    expect(line).toContain(status);
    expect(line?.startsWith("info ")).toBe(true);
  });

  it("starts no sync when GitHub no longer has the last synced commit (404)", async () => {
    await seed(project("widgets"));
    const fetchImpl = githubAt(AHEAD, () => new Response("secret body text", { status: 404 }));
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ checked: 1, notAhead: 1, queued: 0, errors: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await checkedTimes()).toEqual({ prj_widgets: NOW });
    expect(spy.lines.join("\n")).toContain("base not found");
    expect(spy.lines.join("\n")).not.toContain("secret body text");
  });

  it("counts an identical answer as up to date", async () => {
    await seed(project("widgets"));
    const fetchImpl = githubAt(AHEAD, compareSays("identical"));

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ checked: 1, upToDate: 1, notAhead: 0, queued: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await checkedTimes()).toEqual({ prj_widgets: NOW });
  });

  it.each([
    ["429", () => new Response("slow down", { status: 429 })],
    [
      "403 with no requests left",
      () =>
        new Response("rate limit", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    ],
  ])("stops the run when the compare is rate-limited (%s)", async (_label, answer) => {
    await seed(project("alpha"), project("beta"));
    const fetchImpl = githubAt(AHEAD, answer);

    const result = await catchUpMissedPushes(env, logger, { nowMs: NOW, fetchImpl });

    // alpha's head and alpha's compare; beta is not read.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      rateLimited: true,
      rateLimitedSkipped: 2,
      checked: 1,
      queued: 0,
      notAhead: 0,
    });
    expect(send).not.toHaveBeenCalled();
    // Not stamped, so alpha is first next hour.
    expect(await checkedTimes()).toEqual({});
  });

  it.each([
    ["a server error", () => new Response("secret body text", { status: 500 })],
    ["an unprocessable answer", () => new Response("secret body text", { status: 422 })],
    ["a refusal that is not a rate limit", () => new Response("secret body text", { status: 403 })],
    ["an answer that is not JSON", () => new Response("secret body text", { status: 200 })],
    ["JSON that is not an object", () => new Response("null", { status: 200 })],
    [
      "a status GitHub does not give",
      () => new Response(JSON.stringify({ status: "secret body text" }), { status: 200 }),
    ],
    [
      "a read that throws",
      () => {
        throw new Error("network down");
      },
    ],
  ])("skips that project on %s and checks the rest", async (_label, answer) => {
    await seed(project("alpha"), project("beta"));
    const fetchImpl = githubAt(AHEAD, (url) =>
      url.includes("/alpha/") ? answer() : compareSays("ahead")(url),
    );
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, { nowMs: NOW, fetchImpl });

    expect(result).toMatchObject({ checked: 2, errors: 1, queued: 1, notAhead: 0 });
    expect(sentMessages().map((message) => message.slug)).toEqual(["beta"]);
    expect(await checkedTimes()).toEqual({ prj_alpha: NOW, prj_beta: NOW });
    expect(spy.lines.join("\n")).not.toContain("secret body text");
  });
});

describe("the run deadline", () => {
  it("is four minutes by default, well inside a scheduled run's limit", () => {
    expect(CATCH_UP_RUN_DEADLINE_MS).toBe(240_000);
  });

  it("starts no check after the deadline, leaves the rest unstamped, and still records the run", async () => {
    await seed(project("alpha"), project("beta"), project("gamma"));
    let clock = 5_000;
    // Each GitHub read takes 600 ms of the run's clock.
    const fetchImpl = githubAt(() => {
      clock += 600;
      return new Response(SYNCED, { status: 200 });
    });
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, {
      nowMs: NOW,
      fetchImpl,
      deadlineMs: 1_000,
      now: () => clock,
    });

    // alpha at 0 ms, beta at 600 ms, gamma would start at 1,200 ms.
    expect(calledUrls(fetchImpl)).toEqual([
      "https://api.github.com/repos/acme/alpha/commits/main",
      "https://api.github.com/repos/acme/beta/commits/main",
    ]);
    expect(result).toMatchObject({ checked: 2, upToDate: 2, deadlineSkipped: 1, overCap: 0 });
    expect(await checkedTimes()).toEqual({ prj_alpha: NOW, prj_beta: NOW });
    const text = spy.lines.join("\n");
    expect(text).toContain("reached its run deadline");
    expect(text).toContain("left projects for the next run");

    // The next run starts with the one the deadline left out.
    const next = githubAt(SYNCED);
    await catchUpMissedPushes(env, logger, { nowMs: NOW + 1, fetchImpl: next, limit: 1 });
    expect(calledUrls(next)).toEqual(["https://api.github.com/repos/acme/gamma/commits/main"]);
  });

  it("checks the deadline again after the slow lookups, just before the GitHub read (SI-394)", async () => {
    await seed(project("alpha"));
    // The clock is read when the run starts, at the top of alpha's turn, and
    // again before its GitHub read. The mode, authorization and credential
    // lookups in between take 2 seconds.
    const readings = [0, 0, 2_000];
    const fetchImpl = githubAt(SYNCED);
    const spy = spyLogger();

    const result = await catchUpMissedPushes(env, spy, {
      nowMs: NOW,
      fetchImpl,
      deadlineMs: 1_000,
      now: () => readings.shift() ?? 2_000,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ checked: 0, deadlineSkipped: 1 });
    expect(await checkedTimes()).toEqual({});
    expect(spy.lines.join("\n")).toContain("reached its run deadline");
  });

  it("uses the default deadline when none is given", async () => {
    await seed(project("alpha"), project("beta"));
    let clock = 0;
    const fetchImpl = githubAt(() => {
      clock += CATCH_UP_RUN_DEADLINE_MS;
      return new Response(SYNCED, { status: 200 });
    });

    const result = await catchUpMissedPushes(env, logger, {
      nowMs: NOW,
      fetchImpl,
      now: () => clock,
    });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ checked: 1, deadlineSkipped: 1 });
  });

  it("checks every project when the run is quick", async () => {
    await seed(project("alpha"), project("beta"));

    const result = await catchUpMissedPushes(env, logger, {
      nowMs: NOW,
      fetchImpl: githubAt(SYNCED),
      now: () => 0,
    });

    expect(result).toMatchObject({ checked: 2, deadlineSkipped: 0 });
  });
});
