/**
 * Storage for the GitHub issue importer (SI-430): every function of
 * src/storage/github-issue-import.ts against a real SQLite D1.
 *
 * What the importer counts on: one active run per project (a stale one can be
 * replaced), progress that resumes where a page stopped, and writes that are
 * all-or-nothing, so a page that fails halfway leaves no issue or comment
 * without the mapping that stops the next run from creating it again, and a
 * repeated import updates rather than duplicates.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createIssueImportRun,
  findUserByGitHubId,
  getIssueImportRun,
  getLatestIssueImportRun,
  IMPORTED_CLOSED_BY,
  type ImportedCommentFields,
  type ImportedIssueFields,
  loadCommentMap,
  loadIssueNumberMap,
  recordIssueImportProgress,
  STALE_RUN_MS,
  upsertImportedComment,
  upsertImportedIssue,
} from "../src/storage/github-issue-import";
import { AppError } from "../src/utils/errors";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

const PROJECT = "prj_alpha";
const REPO = "acme/widgets";
const ADMIN = "usr_admin";
const OTHER_ADMIN = "usr_other";

let db: D1Database;
let raw: Raw;

function issueFields(
  githubNumber: number,
  overrides: Partial<ImportedIssueFields> = {},
): ImportedIssueFields {
  return {
    projectId: PROJECT,
    projectName: "alpha",
    githubRepo: REPO,
    githubNumber,
    githubUrl: `https://github.com/${REPO}/issues/${githubNumber}`,
    title: `Issue ${githubNumber}`,
    body: `Body ${githubNumber}`,
    status: "open",
    labels: ["bug"],
    authorId: ADMIN,
    externalAuthor: "octocat",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    closedAt: null,
    ...overrides,
  };
}

function commentFields(
  issueId: string,
  githubCommentId: number,
  body = "hello",
): ImportedCommentFields {
  return {
    issueId,
    githubCommentId,
    githubUrl: `https://github.com/${REPO}/issues/1#issuecomment-${githubCommentId}`,
    body,
    authorId: ADMIN,
    externalAuthor: "octocat",
    createdAt: "2026-01-03T00:00:00.000Z",
  };
}

async function numberMap(): Promise<Map<number, { issueId: string; number: number }>> {
  const result = await loadIssueNumberMap(db, logger, PROJECT, REPO);
  if (!result.success) throw result.error;
  return result.data;
}

/** One page of the importer: each issue created or refreshed through the map. */
async function importPage(
  issues: ImportedIssueFields[],
): Promise<{ created: number; updated: number }> {
  const map = await numberMap();
  let created = 0;
  let updated = 0;
  for (const fields of issues) {
    const result = await upsertImportedIssue(db, logger, fields, map.get(fields.githubNumber));
    if (!result.success) throw result.error;
    if (result.data.created) created++;
    else updated++;
  }
  return { created, updated };
}

function count(sql: string, ...binds: string[]): number {
  return (raw.prepare(sql).get(...binds) as { n: number }).n;
}

function labelsOf(issueId: string): string[] {
  return (
    raw
      .prepare("SELECT label FROM issue_labels WHERE issue_id = ? ORDER BY label")
      .all(issueId) as {
      label: string;
    }[]
  ).map((row) => row.label);
}

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("import runs", () => {
  it("opens a queued run and reads it back", async () => {
    const created = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    if (!created.success) throw created.error;
    expect(created.data).toMatchObject({
      projectId: PROJECT,
      githubRepo: REPO,
      status: "queued",
      initiatedBy: ADMIN,
      nextPage: 1,
      issuesCreated: 0,
      issuesUpdated: 0,
      commentsImported: 0,
      pullsSkipped: 0,
    });
    expect(created.data.id).toMatch(/^ghi/);
    expect(created.data.resume).toBeUndefined();
    expect(created.data.message).toBeUndefined();
    expect(created.data.completedAt).toBeUndefined();
    expect(await getIssueImportRun(db, logger, created.data.id)).toEqual({
      success: true,
      data: created.data,
    });
  });

  it("answers null for an unknown run and for a project that never imported", async () => {
    expect(await getIssueImportRun(db, logger, "ghi_none")).toEqual({ success: true, data: null });
    expect(await getLatestIssueImportRun(db, logger, PROJECT)).toEqual({
      success: true,
      data: null,
    });
  });

  it("refuses a second run while one is active, and allows one in another project", async () => {
    const first = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    expect(first.success).toBe(true);
    const second = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: OTHER_ADMIN,
    });
    expect(second.success).toBe(false);
    if (second.success) return;
    expect(second.error.code).toBe("IMPORT_ACTIVE");
    expect(second.error.statusCode).toBe(409);
    const elsewhere = await createIssueImportRun(db, logger, {
      projectId: "prj_beta",
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    expect(elsewhere.success).toBe(true);
  });

  it("replaces an active run that made no progress for two hours, failing it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
    const stale = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    if (!stale.success) throw stale.error;

    vi.setSystemTime(new Date(Date.parse("2026-12-01T00:00:00.000Z") + STALE_RUN_MS - 1000));
    const tooSoon = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    expect(tooSoon.success).toBe(false);

    vi.setSystemTime(new Date(Date.parse("2026-12-01T00:00:00.000Z") + STALE_RUN_MS + 1000));
    const fresh = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    if (!fresh.success) throw fresh.error;
    const old = await getIssueImportRun(db, logger, stale.data.id);
    expect(old.success && old.data).toMatchObject({
      status: "failed",
      message: "Abandoned: no progress for two hours",
      completedAt: expect.any(String),
    });
    const latest = await getLatestIssueImportRun(db, logger, PROJECT);
    expect(latest.success && latest.data?.id).toBe(fresh.data.id);
  });

  it("allows a new run once the last one completed or failed", async () => {
    const first = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    if (!first.success) throw first.error;
    await recordIssueImportProgress(db, logger, first.data.id, { status: "completed" });
    const second = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    if (!second.success) throw second.error;
    await recordIssueImportProgress(db, logger, second.data.id, {
      status: "failed",
      message: "boom",
    });
    const third = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    expect(third.success).toBe(true);
  });
});

describe("a page that fails halfway", () => {
  let runId: string;

  beforeEach(async () => {
    const run = await createIssueImportRun(db, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    if (!run.success) throw run.error;
    runId = run.data.id;
  });

  it("records where the page stopped, adds to the totals, and resumes from there", async () => {
    await recordIssueImportProgress(db, logger, runId, {
      status: "running",
      nextPage: 2,
      issuesCreated: 30,
      commentsImported: 12,
      pullsSkipped: 3,
    });
    await recordIssueImportProgress(db, logger, runId, {
      issuesCreated: 5,
      issuesUpdated: 2,
      resume: { issue: 41, commentPage: 3 },
      message: "Waiting for GitHub's rate limit",
    });
    const paused = await getIssueImportRun(db, logger, runId);
    expect(paused.success && paused.data).toMatchObject({
      status: "running",
      nextPage: 2,
      resume: { issue: 41, commentPage: 3 },
      issuesCreated: 35,
      issuesUpdated: 2,
      commentsImported: 12,
      pullsSkipped: 3,
      message: "Waiting for GitHub's rate limit",
    });
    expect(paused.success && paused.data?.completedAt).toBeUndefined();

    // The next message finishes the page and clears the resume point and message.
    await recordIssueImportProgress(db, logger, runId, {
      nextPage: 3,
      resume: null,
      message: null,
    });
    const resumed = await getIssueImportRun(db, logger, runId);
    expect(resumed.success && resumed.data?.resume).toBeUndefined();
    expect(resumed.success && resumed.data?.message).toBeUndefined();
    expect(resumed.success && resumed.data?.nextPage).toBe(3);
  });

  it("marks a failed run completed-at, keeping its detail", async () => {
    await recordIssueImportProgress(db, logger, runId, {
      status: "failed",
      message: "GitHub said 404",
    });
    const failed = await getIssueImportRun(db, logger, runId);
    expect(failed.success && failed.data).toMatchObject({
      status: "failed",
      message: "GitHub said 404",
      completedAt: expect.any(String),
    });
  });

  it("leaves no issue behind when its write fails midway, and the retry creates it once", async () => {
    await importPage([issueFields(1)]);
    // Issue 2's labels repeat, so the batch fails after the issue row went in.
    const failed = await upsertImportedIssue(
      db,
      logger,
      issueFields(2, { labels: ["bug", "bug"] }),
      undefined,
    );
    expect(failed.success).toBe(false);
    if (!failed.success) expect(failed.error.code).toBe("DATABASE_ERROR");
    expect(count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", PROJECT)).toBe(1);
    expect((await numberMap()).has(2)).toBe(false);

    // The run picks the page up again.
    expect(await importPage([issueFields(1), issueFields(2), issueFields(3)])).toEqual({
      created: 2,
      updated: 1,
    });
    expect(count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", PROJECT)).toBe(3);
    const map = await numberMap();
    expect([...map.keys()].sort()).toEqual([1, 2, 3]);
    expect(map.get(2)?.number).toBe(2);
  });

  it("rolls back a refresh whose write fails midway, keeping the issue as it was", async () => {
    await importPage([issueFields(1, { labels: ["bug"] })]);
    const existing = (await numberMap()).get(1);
    const failed = await upsertImportedIssue(
      db,
      logger,
      issueFields(1, { title: "Changed", labels: ["dup", "dup"] }),
      existing,
    );
    expect(failed.success).toBe(false);
    const row = raw
      .prepare("SELECT title FROM issues WHERE id = ?")
      .get(existing?.issueId ?? "") as {
      title: string;
    };
    expect(row.title).toBe("Issue 1");
    expect(labelsOf(existing?.issueId ?? "")).toEqual(["bug"]);
  });

  it("refuses a second creation of an issue a concurrent run already mapped", async () => {
    await importPage([issueFields(1)]);
    // A run that loaded its map before the first one wrote: it thinks 1 is new.
    const duplicate = await upsertImportedIssue(db, logger, issueFields(1), undefined);
    expect(duplicate.success).toBe(false);
    expect(count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", PROJECT)).toBe(1);
  });

  it("leaves no comment behind when its write fails midway", async () => {
    await importPage([issueFields(1)]);
    const issueId = (await numberMap()).get(1)?.issueId ?? "";
    // A mapping for GitHub comment 900 already exists (written by a concurrent run).
    raw
      .prepare(
        "INSERT INTO github_issue_comment_map (issue_id, github_comment_id, comment_id, created_at) VALUES (?, 900, 'icm_other', 'x')",
      )
      .run(issueId);
    const failed = await upsertImportedComment(db, logger, commentFields(issueId, 900), undefined);
    expect(failed.success).toBe(false);
    expect(count("SELECT COUNT(*) AS n FROM issue_comments WHERE issue_id = ?", issueId)).toBe(0);
  });
});

describe("a repeated import of the same issues", () => {
  it("updates instead of duplicating, keeping numbers and authorship", async () => {
    raw
      .prepare(
        "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run("usr_octo", "octo@example.com", "octo", "h", "583231");
    const author = await findUserByGitHubId(db, logger, "583231");
    expect(author).toEqual({ success: true, data: "usr_octo" });

    expect(
      await importPage([
        issueFields(5, { authorId: "usr_octo", externalAuthor: null }),
        issueFields(9, { labels: ["bug", "help wanted"] }),
      ]),
    ).toEqual({ created: 2, updated: 0 });
    const firstMap = await numberMap();

    // Re-run by a different admin, after GitHub closed #9 and relabelled it.
    expect(
      await importPage([
        issueFields(5, { authorId: OTHER_ADMIN, externalAuthor: null, title: "Renamed on GitHub" }),
        issueFields(9, {
          authorId: OTHER_ADMIN,
          status: "closed",
          closedAt: "2026-02-01T00:00:00.000Z",
          labels: ["wontfix"],
          body: null,
          githubUrl: "https://github.com/acme/widgets-moved/issues/9",
        }),
      ]),
    ).toEqual({ created: 0, updated: 2 });

    expect(count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", PROJECT)).toBe(2);
    expect(await numberMap()).toEqual(firstMap);

    const five = raw
      .prepare("SELECT * FROM issues WHERE id = ?")
      .get(firstMap.get(5)?.issueId ?? "") as Record<string, unknown>;
    expect(five).toMatchObject({
      title: "Renamed on GitHub",
      author_id: "usr_octo",
      external_author: null,
    });

    const nineId = firstMap.get(9)?.issueId ?? "";
    const nine = raw.prepare("SELECT * FROM issues WHERE id = ?").get(nineId) as Record<
      string,
      unknown
    >;
    expect(nine).toMatchObject({
      status: "closed",
      closed_by: IMPORTED_CLOSED_BY,
      closed_at: "2026-02-01T00:00:00.000Z",
      body: null,
      author_id: ADMIN,
      external_author: "octocat",
      external_url: "https://github.com/acme/widgets-moved/issues/9",
    });
    expect(labelsOf(nineId)).toEqual(["wontfix"]);
    const mapped = raw
      .prepare("SELECT github_url FROM github_issue_map WHERE issue_id = ?")
      .get(nineId) as {
      github_url: string;
    };
    expect(mapped.github_url).toBe("https://github.com/acme/widgets-moved/issues/9");

    // Reopened on GitHub: the closer is cleared.
    await importPage([issueFields(9, { status: "open", closedAt: null })]);
    const reopened = raw.prepare("SELECT status, closed_by FROM issues WHERE id = ?").get(nineId);
    expect(reopened).toEqual({ status: "open", closed_by: null });
  });

  it("numbers imported issues after the project's native ones", async () => {
    raw
      .prepare(
        `INSERT INTO issues (id, project, project_id, number, title, status, author_type, author_id, created_at, updated_at)
         VALUES ('iss_native', 'alpha', ?, 7, 'native', 'open', 'user', ?, 'x', 'x')`,
      )
      .run(PROJECT, ADMIN);
    const created = await upsertImportedIssue(db, logger, issueFields(1), undefined);
    expect(created.success && created.data).toMatchObject({ number: 8, created: true });
  });

  it("keeps two source repositories' maps apart in one project", async () => {
    await importPage([issueFields(1)]);
    await upsertImportedIssue(db, logger, issueFields(1, { githubRepo: "acme/other" }), undefined);
    const other = await loadIssueNumberMap(db, logger, PROJECT, "acme/other");
    expect(other.success && [...other.data.values()].map((entry) => entry.number)).toEqual([2]);
    expect([...(await numberMap()).values()].map((entry) => entry.number)).toEqual([1]);
  });

  it("refreshes a comment's body instead of adding it again", async () => {
    await importPage([issueFields(1)]);
    const issueId = (await numberMap()).get(1)?.issueId ?? "";
    const first = await upsertImportedComment(
      db,
      logger,
      commentFields(issueId, 900, "v1"),
      undefined,
    );
    if (!first.success) throw first.error;
    expect(first.data.created).toBe(true);

    const comments = await loadCommentMap(db, logger, issueId);
    if (!comments.success) throw comments.error;
    expect(comments.data.get(900)).toBe(first.data.commentId);
    const again = await upsertImportedComment(
      db,
      logger,
      commentFields(issueId, 900, "v2"),
      comments.data.get(900),
    );
    expect(again).toEqual({
      success: true,
      data: { commentId: first.data.commentId, created: false },
    });
    expect(count("SELECT COUNT(*) AS n FROM issue_comments WHERE issue_id = ?", issueId)).toBe(1);
    const body = raw
      .prepare("SELECT body FROM issue_comments WHERE id = ?")
      .get(first.data.commentId);
    expect(body).toEqual({ body: "v2" });
  });

  it("finds no Stratum user for a GitHub id nobody linked", async () => {
    expect(await findUserByGitHubId(db, logger, "1")).toEqual({ success: true, data: null });
  });
});

describe("when D1 fails", () => {
  for (const thrown of [new Error("D1 down"), "plain string failure"]) {
    const label = thrown instanceof Error ? "an Error" : "a non-Error";

    it(`returns a database error for ${label}`, async () => {
      const failing = makeThrowingD1(thrown);
      const results = [
        await createIssueImportRun(failing, logger, {
          projectId: PROJECT,
          githubRepo: REPO,
          initiatedBy: ADMIN,
        }),
        await getIssueImportRun(failing, logger, "ghi_1"),
        await getLatestIssueImportRun(failing, logger, PROJECT),
        await recordIssueImportProgress(failing, logger, "ghi_1", {}),
        await loadIssueNumberMap(failing, logger, PROJECT, REPO),
        await findUserByGitHubId(failing, logger, "1"),
        await upsertImportedIssue(failing, logger, issueFields(1), undefined),
        await upsertImportedIssue(failing, logger, issueFields(1), { issueId: "iss_1", number: 1 }),
        await loadCommentMap(failing, logger, "iss_1"),
        await upsertImportedComment(failing, logger, commentFields("iss_1", 1), undefined),
        await upsertImportedComment(failing, logger, commentFields("iss_1", 1), "icm_1"),
      ];
      for (const result of results) {
        expect(result.success).toBe(false);
        if (result.success) continue;
        expect(result.error.code).toBe("DATABASE_ERROR");
        expect(result.error.statusCode).toBe(500);
        if (thrown instanceof Error) expect(result.error.message).toBe("D1 down");
        else expect(result.error.message).toMatch(/^Failed in /);
      }
      expect(logger.error).toHaveBeenCalledTimes(results.length);
    });
  }

  it("passes an AppError through unchanged", async () => {
    const appError = new AppError("quota", "RATE_LIMITED", 429);
    const result = await getIssueImportRun(makeThrowingD1(appError), logger, "ghi_1");
    expect(result).toEqual({ success: false, error: appError });
  });

  it("reports an insert that returned no row", async () => {
    const sparse = makeSparseD1({ meta: { changes: 0 } });
    const run = await createIssueImportRun(sparse, logger, {
      projectId: PROJECT,
      githubRepo: REPO,
      initiatedBy: ADMIN,
    });
    expect(run.success).toBe(false);
    if (!run.success) expect(run.error.message).toBe("Import run insert returned no row");
    const issue = await upsertImportedIssue(sparse, logger, issueFields(1), undefined);
    expect(issue.success).toBe(false);
    if (!issue.success) expect(issue.error.message).toBe("Imported issue vanished after insert");
  });
});
