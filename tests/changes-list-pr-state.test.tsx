/**
 * SI-243: the changes list shows each promoted change's pull request and where
 * its review stands on GitHub, and can list only those a reviewer asked to
 * change. The review state is what the pull_request_review webhook stored in
 * KV: display only, never read by the merge gate.
 *
 * The whole Worker against a real SQLite D1 and a fake KV. Only the lookup of
 * a project by its GitHub repository is answered here, since that needs a
 * linked installation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/github-bridge", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/github-bridge")>()),
  getProjectByGitHubRepo: vi.fn(),
}));

import { handlePullRequestReview } from "../src/github/webhooks";
import worker from "../src/index";
import { getProjectByGitHubRepo } from "../src/storage/github-bridge";
import {
  type StoredPrReview,
  prReviewState,
  readPrReviews,
  recordPrReview,
} from "../src/storage/pr-review-state";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { PR_REVIEW_LABELS } from "../src/ui/change-list-view";
import { hashToken } from "../src/utils/crypto";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const ORIGIN = "https://stratum.test";
const TOKEN = fakeCredential("stratum_user_", "5".repeat(32));
const AUTH = { Authorization: `Bearer ${TOKEN}` };

const PROJECT: ProjectEntry = {
  id: "prj_app",
  name: "app",
  slug: "app",
  namespace: "@owner",
  ownerId: "usr_owner",
  ownerType: "user",
  remote: "https://acct.artifacts.cloudflare.net/git/x/prj-app.git",
  createdAt: "2026-01-01T00:00:00.000Z",
  visibility: "private",
  sourceUrl: "https://github.com/owner/app",
  sourceProvider: "github",
  sourceOwner: "owner",
  sourceRepo: "app",
};

let env: Env;

interface ChangeSeed {
  id: string;
  status: string;
  pr?: { number: number; state?: string; draft?: boolean };
}

/** Each change on the list, oldest first, with its pull request if it has one. */
const CHANGES: ChangeSeed[] = [
  { id: "chg_plain", status: "accepted" },
  { id: "chg_draft", status: "promoted", pr: { number: 11, draft: true } },
  { id: "chg_waiting", status: "promoted", pr: { number: 12 } },
  { id: "chg_approved", status: "promoted", pr: { number: 13 } },
  { id: "chg_asked", status: "needs_changes", pr: { number: 14 } },
  { id: "chg_merged", status: "promoted", pr: { number: 15, state: "merged" } },
  { id: "chg_closed", status: "promoted", pr: { number: 16, state: "closed" } },
];

const review = (
  state: StoredPrReview["state"],
  submittedAt = "2026-12-16T05:00:00.000Z",
): StoredPrReview => ({ state, reviewer: "rev", submittedAt });

beforeEach(async () => {
  vi.clearAllMocks();
  const { db } = makeSqliteD1();
  env = {
    DB: db,
    STATE: makeFakeKV(),
    ARTIFACTS: {} as Env["ARTIFACTS"],
    APP_URL: ORIGIN,
  } as unknown as Env;
  await db
    .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_owner", "owner@test", "owner", await hashToken(TOKEN))
    .run();
  const stored = await setProject(env.STATE, PROJECT, logger);
  if (!stored.success) throw stored.error;
  vi.mocked(getProjectByGitHubRepo).mockResolvedValue({ success: true, data: PROJECT });

  for (const [index, change] of CHANGES.entries()) {
    await db
      .prepare(
        `INSERT INTO changes (id, project, project_id, workspace, title, status, created_at,
           github_owner, github_repo, github_branch, github_pr_number, github_pr_url,
           github_pr_state, github_pr_draft)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        change.id,
        "@owner/app",
        PROJECT.id,
        `ws-${change.id}`,
        `Change ${change.id}`,
        change.status,
        `2026-12-1${index}T00:00:00.000Z`,
        change.pr ? "owner" : null,
        change.pr ? "app" : null,
        change.pr ? `stratum/${change.id}` : null,
        change.pr?.number ?? null,
        change.pr ? `https://github.com/owner/app/pull/${change.pr.number}` : null,
        change.pr ? (change.pr.state ?? "open") : null,
        change.pr ? (change.pr.draft === true ? 1 : 0) : null,
      )
      .run();
  }
});

function reviewEvent(
  changeId: string,
  prNumber: number,
  state: string,
  submittedAt: string,
  action = "submitted",
  id = 1,
) {
  return {
    action,
    pull_request: {
      number: prNumber,
      head: { ref: `stratum/${changeId}`, repo: { full_name: "owner/app" } },
    },
    review: {
      id,
      state,
      user: { login: "rev" },
      submitted_at: submittedAt,
      commit_id: "abc123",
    },
    repository: { owner: { login: "owner" }, name: "app" },
  };
}

async function page(query = ""): Promise<string> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/@owner/app/changes${query}`, {
      headers: { ...AUTH, Accept: "text/html" },
    }),
    env,
  );
  expect(res.status).toBe(200);
  return res.text();
}

/** The PR cell of one change's row: its link and review badge. */
function prCell(html: string, changeId: string): string | undefined {
  const rowStart = html.indexOf(`href="/changes/${changeId}"`);
  if (rowStart === -1) return undefined;
  const rowEnd = html.indexOf("</li>", rowStart);
  const rowHtml = html.slice(rowStart, rowEnd);
  return rowHtml.match(/<div class="change-row-pr">([\s\S]*?)<\/div>/)?.[1];
}

/** Stores the reviews the webhook would have, through the webhook itself. */
async function seedReviews() {
  await handlePullRequestReview(
    env,
    reviewEvent("chg_approved", 13, "approved", "2026-12-16T05:00:00Z"),
    logger,
  );
  await handlePullRequestReview(
    env,
    reviewEvent("chg_asked", 14, "changes_requested", "2026-12-16T05:00:00Z"),
    logger,
  );
}

describe("the review webhook records the newest review (SI-243)", () => {
  it("records an approval without changing the change's status", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "approved", "2026-12-16T05:00:00Z"),
      logger,
    );
    const stored = await readPrReviews(env.STATE, ["chg_approved"], logger);
    expect(stored.get("chg_approved")).toEqual({
      state: "approved",
      reviewer: "rev",
      submittedAt: "2026-12-16T05:00:00Z",
      commitSha: "abc123",
      reviewId: 1,
    });
    const row = await env.DB.prepare("SELECT status FROM changes WHERE id = ?")
      .bind("chg_approved")
      .first<{ status: string }>();
    expect(row?.status).toBe("promoted");
  });

  it("keeps a newer review when an older delivery arrives late", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_waiting", 12, "changes_requested", "2026-12-16T06:00:00Z", "submitted", 2),
      logger,
    );
    await handlePullRequestReview(
      env,
      reviewEvent("chg_waiting", 12, "approved", "2026-12-16T05:00:00Z", "submitted", 1),
      logger,
    );
    const stored = await readPrReviews(env.STATE, ["chg_waiting"], logger);
    expect(stored.get("chg_waiting")?.state).toBe("changes_requested");
  });

  it("clears the state when the review is dismissed", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "approved", "2026-12-16T05:00:00Z"),
      logger,
    );
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "dismissed", "2026-12-16T05:00:00Z", "dismissed"),
      logger,
    );
    expect((await readPrReviews(env.STATE, ["chg_approved"], logger)).size).toBe(0);
  });

  it("keeps a newer review when an older one is dismissed after it", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "changes_requested", "2026-12-16T05:00:00Z", "submitted", 1),
      logger,
    );
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "approved", "2026-12-16T06:00:00Z", "submitted", 2),
      logger,
    );
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "dismissed", "2026-12-16T05:00:00Z", "dismissed", 1),
      logger,
    );
    const stored = await readPrReviews(env.STATE, ["chg_approved"], logger);
    expect(stored.get("chg_approved")?.state).toBe("approved");
  });

  it("keeps the newest review when deliveries land at the same time", async () => {
    await Promise.all([
      handlePullRequestReview(
        env,
        reviewEvent("chg_waiting", 12, "approved", "2026-12-16T06:00:00Z", "submitted", 31),
        logger,
      ),
      handlePullRequestReview(
        env,
        reviewEvent(
          "chg_waiting",
          12,
          "changes_requested",
          "2026-12-16T05:00:00Z",
          "submitted",
          30,
        ),
        logger,
      ),
    ]);
    const stored = await readPrReviews(env.STATE, ["chg_waiting"], logger);
    expect(stored.get("chg_waiting")?.state).toBe("approved");
  });

  it("tells reviews from the same second apart by their id", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "approved", "2026-12-16T05:00:00Z", "submitted", 21),
      logger,
    );
    // An older review from the same second, delivered late, and its dismissal.
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "changes_requested", "2026-12-16T05:00:00Z", "submitted", 20),
      logger,
    );
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "dismissed", "2026-12-16T05:00:00Z", "dismissed", 20),
      logger,
    );
    const stored = await readPrReviews(env.STATE, ["chg_approved"], logger);
    expect(stored.get("chg_approved")?.state).toBe("approved");
  });

  it("keeps a dismissed review dismissed when its delivery arrives late", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "dismissed", "2026-12-16T05:00:00Z", "dismissed", 7),
      logger,
    );
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "approved", "2026-12-16T05:00:00Z", "submitted", 7),
      logger,
    );
    expect((await readPrReviews(env.STATE, ["chg_approved"], logger)).size).toBe(0);
    // A newer review after the dismissal still counts.
    await handlePullRequestReview(
      env,
      reviewEvent("chg_approved", 13, "approved", "2026-12-16T06:00:00Z", "submitted", 8),
      logger,
    );
    const stored = await readPrReviews(env.STATE, ["chg_approved"], logger);
    expect(stored.get("chg_approved")?.state).toBe("approved");
  });

  it("ignores a comment-only review", async () => {
    await handlePullRequestReview(
      env,
      reviewEvent("chg_waiting", 12, "commented", "2026-12-16T05:00:00Z"),
      logger,
    );
    expect((await readPrReviews(env.STATE, ["chg_waiting"], logger)).size).toBe(0);
  });
});

describe("prReviewState", () => {
  const pr = { githubPrNumber: 1 };

  it("names every state, and none without a pull request", () => {
    expect(prReviewState({}, review("approved"))).toBeUndefined();
    expect(prReviewState({ ...pr, githubPrDraft: true }, undefined)).toBe("draft");
    expect(prReviewState(pr, undefined)).toBe("awaiting_review");
    expect(prReviewState(pr, review("approved"))).toBe("approved");
    expect(prReviewState(pr, review("changes_requested"))).toBe("changes_requested");
    expect(prReviewState({ ...pr, githubPrState: "merged" }, review("approved"))).toBe("merged");
    expect(prReviewState({ ...pr, githubPrState: "closed" }, review("approved"))).toBe("closed");
  });

  it("shows a request for changes even on a draft, but not an approval", () => {
    expect(prReviewState({ ...pr, githubPrDraft: true }, review("changes_requested"))).toBe(
      "changes_requested",
    );
    expect(prReviewState({ ...pr, githubPrDraft: true }, review("approved"))).toBe("draft");
  });

  it("ignores a stored value it didn't write", async () => {
    await env.STATE.put("pr-review:chg_waiting:r9", "", { metadata: { state: "merged" } });
    expect((await readPrReviews(env.STATE, ["chg_waiting"], logger)).size).toBe(0);
    await recordPrReview(env.STATE, "chg_waiting", review("approved"));
    expect(
      (await readPrReviews(env.STATE, ["chg_waiting"], logger)).get("chg_waiting")?.state,
    ).toBe("approved");
  });
});

describe("the changes list (SI-243)", () => {
  it("shows each pull request's review state with its link", async () => {
    await seedReviews();
    const html = await page("?state=all");
    const expected: Array<[string, number, keyof typeof PR_REVIEW_LABELS]> = [
      ["chg_draft", 11, "draft"],
      ["chg_waiting", 12, "awaiting_review"],
      ["chg_approved", 13, "approved"],
      ["chg_asked", 14, "changes_requested"],
      ["chg_merged", 15, "merged"],
      ["chg_closed", 16, "closed"],
    ];
    for (const [id, number, state] of expected) {
      const cell = prCell(html, id);
      expect(cell, id).toContain(`href="https://github.com/owner/app/pull/${number}"`);
      expect(cell, id).toContain(`PR #${number}`);
      expect(cell, id).toContain(`>${PR_REVIEW_LABELS[state].label}</span>`);
    }
    expect(prCell(html, "chg_approved")).toContain("badge badge-success");
    expect(prCell(html, "chg_asked")).toContain("badge badge-warning");
  });

  it("shows neither a link nor a state for an unpromoted change", async () => {
    const cell = prCell(await page("?state=all"), "chg_plain");
    expect(cell).toBeDefined();
    expect(cell).not.toContain("PR #");
    expect(cell).not.toContain("change-pr-review");
  });

  it("lists only the changes a reviewer asked to change", async () => {
    await seedReviews();
    const html = await page("?review=changes_requested");
    expect(html).toContain('href="/changes/chg_asked"');
    for (const id of ["chg_plain", "chg_draft", "chg_waiting", "chg_approved"]) {
      expect(html, id).not.toContain(`href="/changes/${id}"`);
    }
    expect(html).toContain("changes requested on GitHub");
    // The filter is on, and the link turns it off.
    expect(html).toMatch(/href="\/@owner\/app\/changes"[^>]*aria-current="true"/);
  });

  it("says so when no pull request has a request for changes", async () => {
    const html = await page("?review=changes_requested");
    expect(html).toContain("No changes match these filters.");
  });
});

describe("listing changes over the API and MCP (SI-243)", () => {
  it("includes prNumber and prReviewState", async () => {
    await seedReviews();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/projects/@owner/app/changes`, { headers: AUTH }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      changes: Array<{ id: string; prNumber: number | null; prReviewState: string | null }>;
    };
    const byId = new Map(body.changes.map((change) => [change.id, change]));
    expect(byId.get("chg_plain")).toMatchObject({ prNumber: null, prReviewState: null });
    expect(byId.get("chg_draft")).toMatchObject({ prNumber: 11, prReviewState: "draft" });
    expect(byId.get("chg_waiting")).toMatchObject({
      prNumber: 12,
      prReviewState: "awaiting_review",
    });
    expect(byId.get("chg_approved")).toMatchObject({ prNumber: 13, prReviewState: "approved" });
    expect(byId.get("chg_asked")).toMatchObject({
      prNumber: 14,
      prReviewState: "changes_requested",
    });
    expect(byId.get("chg_merged")).toMatchObject({ prNumber: 15, prReviewState: "merged" });
    expect(byId.get("chg_closed")).toMatchObject({ prNumber: 16, prReviewState: "closed" });
  });
});
