import { beforeEach, describe, expect, it, vi } from "vitest";

// Stratum issue #20: promoted changes whose pull requests merged on GitHub
// stayed `promoted`, because the webhook looked them up by the project's UUID
// in a column that holds its display name. These run on the real schema.

vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(async () => "layer" as const),
}));

vi.mock("../src/github/app-auth", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/app-auth")>()),
  resolveGitHubToken: vi.fn(async () => ({ success: true, data: { token: "tok" } })),
}));

const getPullRequest = vi.fn();
vi.mock("../src/github/client", async (importActual) => ({
  ...(await importActual<typeof import("../src/github/client")>()),
  // biome-ignore lint/complexity/useArrowFunction: Vitest 4 calls a class mock with new, which an arrow function can't take
  GitHubClient: vi.fn().mockImplementation(function () {
    return { getPullRequest };
  }),
}));

import {
  applyPullRequestClosed,
  RECONCILE_BATCH_LIMIT,
  reconcileOnView,
  reconcilePromotedChange,
  reconcilePromotedChanges,
} from "../src/github/pr-reconcile";
import { autoCloseLinkedIssues } from "../src/queue/issue-autoclose";
import {
  createChange,
  getChange,
  getChangeByGitHubBranch,
  listPromotedChanges,
} from "../src/storage/changes";
import { listProjectEvents } from "../src/storage/events";
import { createIssue, getIssueByNumber } from "../src/storage/issues";
import { pushMirrorMode } from "../src/storage/push-mirrors";
import type { Change, Env, ProjectEntry } from "../src/types";
import { describeEvent } from "../src/ui/pages/activity";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const PROJECT: ProjectEntry = {
  id: "ce7d6103-0000-0000-0000-000000000001",
  name: "stratum",
  slug: "stratum",
  namespace: "@stratum",
  ownerId: "org_1",
  ownerType: "org",
  remote: "https://artifacts.example/stratum.git",
  createdAt: "2026-01-01T00:00:00.000Z",
  sourceUrl: "https://github.com/stratum-eng/stratum",
  sourceProvider: "github",
};
const SCOPE = { id: PROJECT.id, displayName: "@stratum/stratum" };
const LONG_AGO = "2026-12-05T10:00:00.000Z";
const NOW = new Date("2026-12-05T19:00:00.000Z");

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

/** A promoted change as the API opens it: display name in `project`. */
async function promoted(
  db: D1Database,
  raw: Raw,
  args: {
    branch: string;
    prNumber: number;
    project?: string;
    projectId?: string | null;
    promotedAt?: string;
  },
): Promise<Change> {
  const created = await createChange(db, logger, {
    project: args.project ?? SCOPE.displayName,
    ...(args.projectId !== null ? { projectId: args.projectId ?? PROJECT.id } : {}),
    workspace: args.branch,
  });
  if (!created.success) throw created.error;
  raw
    .prepare(
      "UPDATE changes SET status = 'promoted', github_branch = ?, github_pr_number = ?, github_owner = 'stratum-eng', github_repo = 'stratum', github_pr_state = 'open', github_pr_draft = 1, promoted_at = ? WHERE id = ?",
    )
    .run(args.branch, args.prNumber, args.promotedAt ?? LONG_AGO, created.data.id);
  const read = await getChange(db, logger, created.data.id);
  if (!read.success) throw read.error;
  return read.data;
}

function envWith(db: D1Database): Env {
  return { DB: db, STATE: makeFakeKV() } as unknown as Env;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(pushMirrorMode).mockResolvedValue("layer");
});

describe("getChangeByGitHubBranch (issue #20)", () => {
  it("finds a change opened through the API, which stores the display name", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "stratum/chg_1", prNumber: 475 });

    const found = await getChangeByGitHubBranch(db, logger, SCOPE, "stratum/chg_1");

    expect(found?.id).toBe(change.id);
  });

  it("finds a webhook-created change and a legacy row with no project_id", async () => {
    const { db, raw } = makeSqliteD1();
    const webhook = await promoted(db, raw, {
      branch: "ws-a",
      prNumber: 1,
      project: PROJECT.id,
    });
    const legacyByName = await promoted(db, raw, {
      branch: "ws-b",
      prNumber: 2,
      projectId: null,
    });
    const legacyById = await promoted(db, raw, {
      branch: "ws-c",
      prNumber: 3,
      project: PROJECT.id,
      projectId: null,
    });

    expect((await getChangeByGitHubBranch(db, logger, SCOPE, "ws-a"))?.id).toBe(webhook.id);
    expect((await getChangeByGitHubBranch(db, logger, SCOPE, "ws-b"))?.id).toBe(legacyByName.id);
    expect((await getChangeByGitHubBranch(db, logger, SCOPE, "ws-c"))?.id).toBe(legacyById.id);
  });

  it("never finds another project's change on the same branch name", async () => {
    const { db, raw } = makeSqliteD1();
    await promoted(db, raw, {
      branch: "shared",
      prNumber: 9,
      project: "@other/repo",
      projectId: "other-uuid",
    });
    await promoted(db, raw, {
      branch: "legacy-shared",
      prNumber: 10,
      project: "@other/repo",
      projectId: null,
    });

    expect(await getChangeByGitHubBranch(db, logger, SCOPE, "shared")).toBeNull();
    expect(await getChangeByGitHubBranch(db, logger, SCOPE, "legacy-shared")).toBeNull();
  });
});

describe("listPromotedChanges", () => {
  it("lists this project's promoted changes with a pull request, oldest promotion first", async () => {
    const { db, raw } = makeSqliteD1();
    const later = await promoted(db, raw, {
      branch: "b2",
      prNumber: 2,
      promotedAt: "2026-12-05T12:00:00.000Z",
    });
    const earlier = await promoted(db, raw, {
      branch: "b1",
      prNumber: 1,
      promotedAt: "2026-12-05T11:00:00.000Z",
    });
    await promoted(db, raw, { branch: "o", prNumber: 3, project: "@x/y", projectId: "x" });
    const merged = await promoted(db, raw, { branch: "m", prNumber: 4 });
    raw.prepare("UPDATE changes SET status = 'merged' WHERE id = ?").run(merged.id);

    const listed = await listPromotedChanges(db, logger, SCOPE, 10);

    expect(listed.success && listed.data.map((c) => c.id)).toEqual([earlier.id, later.id]);
  });
});

describe("applyPullRequestClosed", () => {
  it("marks a merged pull request's change merged at GitHub's time, once", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });

    const first = await applyPullRequestClosed(db, logger, change, {
      merged: true,
      mergedAt: "2026-12-05T18:56:27Z",
    });
    const replay = await applyPullRequestClosed(db, logger, change, {
      merged: true,
      mergedAt: "2026-12-05T19:30:00Z",
    });

    expect(first).toBe("merged");
    expect(replay).toBeNull();
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "merged",
      mergedAt: "2026-12-05T18:56:27Z",
      githubPrState: "closed",
    });
  });

  it("puts the change's title on the change.merged it records (SI-393)", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });

    await applyPullRequestClosed(
      db,
      logger,
      { ...change, title: "Fix the login" },
      { merged: true, mergedBy: "octo" },
    );

    const row = raw.prepare("SELECT payload FROM events WHERE type = 'change.merged'").get() as {
      payload: string;
    };
    expect(JSON.parse(row.payload)).toMatchObject({
      changeId: change.id,
      via: "github",
      githubMergedBy: "octo",
      title: "Fix the login",
    });
  });

  it("rejects an unmerged one, and never undoes a merge", async () => {
    const { db, raw } = makeSqliteD1();
    const open = await promoted(db, raw, { branch: "a", prNumber: 1 });
    const merged = await promoted(db, raw, { branch: "b", prNumber: 2 });
    await applyPullRequestClosed(db, logger, merged, { merged: true });

    expect(await applyPullRequestClosed(db, logger, open, { merged: false })).toBe("rejected");
    expect(await applyPullRequestClosed(db, logger, merged, { merged: false })).toBeNull();
    const read = await getChange(db, logger, merged.id);
    expect(read.success && read.data.status).toBe("merged");
  });

  it("never brings a reverted change back to merged, but still records the closed PR (SI-49)", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    raw.prepare("UPDATE changes SET status = 'reverted' WHERE id = ?").run(change.id);

    expect(await applyPullRequestClosed(db, logger, change, { merged: true })).toBeNull();

    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({
      status: "reverted",
      githubPrState: "closed",
    });
  });

  it("writes the merged status and the closed PR state in one statement (SI-49)", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    const prepare = vi.spyOn(db, "prepare");

    await applyPullRequestClosed(db, logger, change, { merged: true });

    const writes = prepare.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.startsWith("UPDATE changes"));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("status = 'merged'");
    expect(writes[0]).toContain("github_pr_state = 'closed'");
  });

  it("writes the status and its event together, so a failed write leaves neither (SI-283)", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    const batch = vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("D1 unavailable"));

    expect(await applyPullRequestClosed(db, logger, change, { merged: true })).toBeNull();
    expect(raw.prepare("SELECT status FROM changes WHERE id = ?").get(change.id)).toEqual({
      status: "promoted",
    });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });

    // The next delivery finds the change still open and records both.
    batch.mockRestore();
    expect(await applyPullRequestClosed(db, logger, change, { merged: true })).toBe("merged");
    expect(
      raw.prepare("SELECT type, status FROM events WHERE type = 'change.merged'").all(),
    ).toEqual([{ type: "change.merged", status: "pending" }]);
  });
});

describe("reconcilePromotedChange", () => {
  const repo = { owner: "stratum-eng", repo: "stratum" };

  it("records a merge GitHub reports", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 475 });
    getPullRequest.mockResolvedValue({
      success: true,
      data: { state: "closed", merged: true, merged_at: "2026-12-05T17:00:00Z", draft: false },
    });

    const written = await reconcilePromotedChange(db, logger, { getPullRequest }, repo, change);

    expect(written).toBe("merged");
    expect(getPullRequest).toHaveBeenCalledWith("stratum-eng", "stratum", 475);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.mergedAt).toBe("2026-12-05T17:00:00Z");
  });

  it("updates only the draft flag of an open pull request", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    getPullRequest.mockResolvedValue({ success: true, data: { state: "open", draft: false } });

    expect(await reconcilePromotedChange(db, logger, { getPullRequest }, repo, change)).toBeNull();
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data).toMatchObject({ status: "promoted", githubPrDraft: false });
  });

  it("leaves the change alone when GitHub fails, answers oddly, or throws", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    getPullRequest
      .mockResolvedValueOnce({ success: false, error: "boom", status: 502 })
      .mockResolvedValueOnce({ success: true, data: { state: "weird" } })
      .mockRejectedValueOnce(new Error("network"));

    for (let i = 0; i < 3; i++) {
      expect(
        await reconcilePromotedChange(db, logger, { getPullRequest }, repo, change),
      ).toBeNull();
    }
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("promoted");
  });
});

describe("reconcilePromotedChanges (after a sync)", () => {
  it("backfills every stuck change, skipping ones promoted in the last two minutes", async () => {
    const { db, raw } = makeSqliteD1();
    const stuck = await promoted(db, raw, { branch: "a", prNumber: 1 });
    const closed = await promoted(db, raw, { branch: "b", prNumber: 2 });
    const fresh = await promoted(db, raw, {
      branch: "c",
      prNumber: 3,
      promotedAt: "2026-12-05T18:59:30.000Z",
    });
    getPullRequest.mockImplementation(async (_o: string, _r: string, n: number) => ({
      success: true,
      data: n === 1 ? { state: "closed", merged: true } : { state: "closed", merged: false },
    }));

    const moved = await reconcilePromotedChanges(envWith(db), logger, PROJECT, NOW);

    expect(moved).toBe(2);
    expect(getPullRequest).toHaveBeenCalledTimes(2);
    const statuses = await Promise.all(
      [stuck, closed, fresh].map(async (c) => {
        const read = await getChange(db, logger, c.id);
        return read.success ? read.data.status : null;
      }),
    );
    expect(statuses).toEqual(["merged", "rejected", "promoted"]);
  });

  it("does nothing in forge mode", async () => {
    const { db, raw } = makeSqliteD1();
    await promoted(db, raw, { branch: "a", prNumber: 1 });
    vi.mocked(pushMirrorMode).mockResolvedValue("forge");

    expect(await reconcilePromotedChanges(envWith(db), logger, PROJECT, NOW)).toBe(0);
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it(`asks GitHub about at most ${RECONCILE_BATCH_LIMIT} changes per pass`, async () => {
    const { db, raw } = makeSqliteD1();
    for (let i = 0; i < RECONCILE_BATCH_LIMIT + 3; i++) {
      await promoted(db, raw, { branch: `b${i}`, prNumber: i + 1 });
    }
    getPullRequest.mockResolvedValue({ success: true, data: { state: "open", draft: true } });

    await reconcilePromotedChanges(envWith(db), logger, PROJECT, NOW);

    expect(getPullRequest).toHaveBeenCalledTimes(RECONCILE_BATCH_LIMIT);
  });

  it("pages through a backlog longer than one batch, then starts over (SI-49)", async () => {
    const { db, raw } = makeSqliteD1();
    const total = RECONCILE_BATCH_LIMIT + 3;
    for (let i = 0; i < total; i++) {
      const minute = String(i % 60).padStart(2, "0");
      const hour = String(Math.floor(i / 60)).padStart(2, "0");
      await promoted(db, raw, {
        branch: `b${i}`,
        prNumber: i + 1,
        promotedAt: `2026-12-05T${hour}:${minute}:00.000Z`,
      });
    }
    getPullRequest.mockResolvedValue({ success: true, data: { state: "open", draft: true } });
    const env = envWith(db);
    const askedAbout = () => getPullRequest.mock.calls.map(([, , pr]) => pr as number);

    await reconcilePromotedChanges(env, logger, PROJECT, NOW);
    const first = askedAbout();
    getPullRequest.mockClear();
    await reconcilePromotedChanges(env, logger, PROJECT, NOW);
    const second = askedAbout();
    getPullRequest.mockClear();
    await reconcilePromotedChanges(env, logger, PROJECT, NOW);
    const third = askedAbout();

    expect(first).toHaveLength(RECONCILE_BATCH_LIMIT);
    // The second pass reaches the three newest, which a fixed oldest-first
    // window never did.
    expect(second).toEqual([total - 2, total - 1, total]);
    expect(new Set([...first, ...second]).size).toBe(total);
    // A short pass clears the cursor, so the next one starts from the oldest.
    expect(third).toEqual(first);
  });

  it("pages past a full batch of changes with no promotion time (SI-49)", async () => {
    const { db, raw } = makeSqliteD1();
    const total = RECONCILE_BATCH_LIMIT + 3;
    for (let i = 0; i < total; i++) {
      const change = await promoted(db, raw, { branch: `b${i}`, prNumber: i + 1 });
      // A re-push can promote a change without stamping promoted_at.
      raw.prepare("UPDATE changes SET promoted_at = NULL WHERE id = ?").run(change.id);
    }
    getPullRequest.mockResolvedValue({ success: true, data: { state: "open", draft: true } });
    const env = envWith(db);
    const askedAbout = () => getPullRequest.mock.calls.map(([, , pr]) => pr as number);

    await reconcilePromotedChanges(env, logger, PROJECT, NOW);
    const first = askedAbout();
    getPullRequest.mockClear();
    await reconcilePromotedChanges(env, logger, PROJECT, NOW);
    const second = askedAbout();

    expect(first).toHaveLength(RECONCILE_BATCH_LIMIT);
    expect(second).toHaveLength(3);
    expect(new Set([...first, ...second]).size).toBe(total);
  });
});

describe("reconcileOnView", () => {
  it("checks a viewed promoted change in the background, at most once a minute", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "a", prNumber: 1 });
    getPullRequest.mockResolvedValue({ success: true, data: { state: "closed", merged: true } });
    const env = envWith(db);
    const pending: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => {
      pending.push(p);
    };

    reconcileOnView(env, logger, PROJECT, change, waitUntil, NOW);
    await Promise.all(pending);
    reconcileOnView(env, logger, PROJECT, change, waitUntil, NOW);
    await Promise.all(pending);

    expect(getPullRequest).toHaveBeenCalledTimes(1);
    const read = await getChange(db, logger, change.id);
    expect(read.success && read.data.status).toBe("merged");
  });

  it("leaves a fresh promotion, and a change that is not promoted, to the webhooks", async () => {
    const { db, raw } = makeSqliteD1();
    const fresh = await promoted(db, raw, {
      branch: "a",
      prNumber: 1,
      promotedAt: "2026-12-05T18:59:30.000Z",
    });
    const waitUntil = vi.fn();

    reconcileOnView(envWith(db), logger, PROJECT, fresh, waitUntil, NOW);
    reconcileOnView(
      envWith(db),
      logger,
      PROJECT,
      { ...fresh, status: "accepted", promotedAt: LONG_AGO },
      waitUntil,
      NOW,
    );

    expect(waitUntil).not.toHaveBeenCalled();
  });
});

describe("a GitHub merge or close is announced like one in Stratum (SI-283)", () => {
  it("keys the event to the project for a change stored without a project id", async () => {
    const { db, raw } = makeSqliteD1();
    const legacy = await promoted(db, raw, { branch: "old", prNumber: 3, projectId: null });
    expect(legacy.projectId).toBeUndefined();
    getPullRequest.mockResolvedValue({ success: true, data: { state: "closed", merged: true } });

    const moved = await reconcilePromotedChanges(envWith(db), logger, PROJECT, NOW);

    expect(moved).toBe(1);
    expect(raw.prepare("SELECT project_id FROM events WHERE type = 'change.merged'").all()).toEqual(
      [{ project_id: PROJECT.id }],
    );
  });

  const MERGE_SHA = "9".repeat(40);

  async function events(db: D1Database, type: string) {
    const listed = await listProjectEvents(db, logger, PROJECT.id);
    if (!listed.success) throw listed.error;
    return listed.data.filter((event) => event.type === type);
  }

  async function linkedIssue(db: D1Database, change: Change) {
    const created = await createIssue(db, logger, {
      project: change.project,
      projectId: PROJECT.id,
      title: "Upload retries forever",
      authorType: "user",
      authorId: "usr_1",
      linkedChangeId: change.id,
    });
    if (!created.success) throw created.error;
    return created.data;
  }

  async function issueStatus(db: D1Database, project: string, number: number) {
    const read = await getIssueByNumber(db, logger, project, number);
    if (!read.success) throw read.error;
    return read.data.status;
  }

  it("emits one change.merged with the merge commit; the feed shows it and a linked issue closes", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    const issue = await linkedIssue(db, change);

    expect(
      await applyPullRequestClosed(db, logger, change, {
        merged: true,
        mergedAt: "2026-12-05T18:56:27Z",
        mergeCommit: MERGE_SHA,
        mergedBy: "octocat",
      }),
    ).toBe("merged");

    const merged = await events(db, "change.merged");
    expect(merged).toHaveLength(1);
    const [event] = merged;
    if (!event) throw new Error("no event");
    // The Stratum merge's shape, so every consumer reads it unchanged.
    expect(event).toMatchObject({
      project: change.project,
      projectId: PROJECT.id,
      actorType: "system",
      payload: {
        changeId: change.id,
        commit: MERGE_SHA,
        via: "github",
        githubMergedBy: "octocat",
      },
    });
    expect(describeEvent(event)).toContain("Merged");
    expect(describeEvent(event)).toContain(MERGE_SHA.slice(0, 7));

    await autoCloseLinkedIssues({ DB: db } as unknown as Env, event, logger);
    expect(await issueStatus(db, change.project, issue.number)).toBe("closed");
  });

  it("emits nothing more on a replayed webhook", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    const closed = { merged: true, mergeCommit: MERGE_SHA };

    await applyPullRequestClosed(db, logger, change, closed);
    expect(await applyPullRequestClosed(db, logger, change, closed)).toBeNull();

    expect(await events(db, "change.merged")).toHaveLength(1);
  });

  it("emits one change.rejected for a pull request closed unmerged, and leaves the issue open", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    const issue = await linkedIssue(db, change);

    expect(await applyPullRequestClosed(db, logger, change, { merged: false })).toBe("rejected");
    expect(await applyPullRequestClosed(db, logger, change, { merged: false })).toBeNull();

    const rejected = await events(db, "change.rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.payload).toMatchObject({ changeId: change.id, via: "github" });
    expect(await events(db, "change.merged")).toEqual([]);
    for (const event of rejected) {
      await autoCloseLinkedIssues({ DB: db } as unknown as Env, event, logger);
    }
    expect(await issueStatus(db, change.project, issue.number)).toBe("open");
  });

  it("emits nothing when the change was already merged in Stratum", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    raw.prepare("UPDATE changes SET status = 'merged' WHERE id = ?").run(change.id);

    expect(await applyPullRequestClosed(db, logger, change, { merged: true })).toBeNull();
    expect(await events(db, "change.merged")).toEqual([]);
  });

  it("sends the event to the events queue when one is bound", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 1 });
    const send = vi.fn(async () => {});

    await applyPullRequestClosed(db, logger, change, { merged: true, mergeCommit: MERGE_SHA }, {
      send,
    } as unknown as Parameters<typeof applyPullRequestClosed>[4]);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a reconcile that finds the merge emits it once, with GitHub's merge commit", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 475 });
    getPullRequest.mockResolvedValue({
      success: true,
      data: {
        state: "closed",
        merged: true,
        merged_at: "2026-12-05T18:56:27Z",
        merge_commit_sha: MERGE_SHA,
        merged_by: { login: "octocat" },
      },
    });
    const repo = { owner: "stratum-eng", repo: "stratum" };

    expect(await reconcilePromotedChange(db, logger, { getPullRequest }, repo, change)).toBe(
      "merged",
    );
    const read = await getChange(db, logger, change.id);
    if (!read.success) throw read.error;
    // Read again after the merge: the change is no longer promoted, so nothing more.
    expect(await reconcilePromotedChange(db, logger, { getPullRequest }, repo, read.data)).toBe(
      null,
    );

    const merged = await events(db, "change.merged");
    expect(merged).toHaveLength(1);
    expect(merged[0]?.payload).toMatchObject({ commit: MERGE_SHA, githubMergedBy: "octocat" });
  });

  it("a reconcile after the webhook already recorded the merge emits nothing", async () => {
    const { db, raw } = makeSqliteD1();
    const change = await promoted(db, raw, { branch: "b", prNumber: 475 });
    // The webhook landed between the reconcile's list and its write.
    await applyPullRequestClosed(db, logger, change, { merged: true, mergeCommit: MERGE_SHA });
    getPullRequest.mockResolvedValue({
      success: true,
      data: { state: "closed", merged: true, merge_commit_sha: MERGE_SHA },
    });

    expect(
      await reconcilePromotedChange(
        db,
        logger,
        { getPullRequest },
        { owner: "stratum-eng", repo: "stratum" },
        change,
      ),
    ).toBeNull();
    expect(await events(db, "change.merged")).toHaveLength(1);
  });
});
