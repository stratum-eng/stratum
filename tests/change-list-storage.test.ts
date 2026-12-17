import { beforeEach, describe, expect, it } from "vitest";
import {
  countChangesByState,
  listChangeAuthors,
  listChangePage,
  loadChangeListFacts,
  summarizeGates,
} from "../src/storage/change-list";
import { createLogger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

/**
 * The Changes list's reads (forge #21) against the real schema: which tab a
 * change lands on, the Open tab's group order, the filters, and the gates and
 * reviews each row shows.
 */
const logger = createLogger({ path: "test" });
const PROJECT = { projectId: "proj-1", projectName: "web" };

let db: D1Database;
let raw: ReturnType<typeof makeSqliteD1>["raw"];

function addUser(id: string, username: string): void {
  raw
    .prepare("INSERT INTO users (id, email, token_hash, username) VALUES (?, ?, ?, ?)")
    .run(id, `${username}@example.com`, `hash-${id}`, username);
}

function addAgent(id: string, name: string, ownerId: string): void {
  raw
    .prepare("INSERT INTO agents (id, name, owner_id, token_hash) VALUES (?, ?, ?, ?)")
    .run(id, name, ownerId, `hash-${id}`);
}

function addChange(change: {
  id: string;
  status: string;
  createdAt: string;
  title?: string;
  workspace?: string;
  projectId?: string | null;
  agentId?: string;
  createdBy?: string;
  prState?: string;
  prNumber?: number;
  mergedAt?: string;
  evalRequestedAt?: string;
}): void {
  raw
    .prepare(
      `INSERT INTO changes (id, project, project_id, workspace, title, status, agent_id,
         created_by_user_id, created_at, merged_at, github_pr_state, github_pr_number,
         github_pr_url, eval_requested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      change.id,
      "web",
      change.projectId === undefined ? PROJECT.projectId : change.projectId,
      change.workspace ?? `ws-${change.id}`,
      change.title ?? null,
      change.status,
      change.agentId ?? null,
      change.createdBy ?? null,
      change.createdAt,
      change.mergedAt ?? null,
      change.prState ?? null,
      change.prNumber ?? null,
      change.prNumber !== undefined ? `https://github.com/acme/web/pull/${change.prNumber}` : null,
      change.evalRequestedAt ?? null,
    );
}

function addRun(changeId: string, type: string, passed: boolean, roundId: string): void {
  raw
    .prepare(
      `INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, round_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `evl-${changeId}-${type}-${roundId}`,
      changeId,
      type,
      passed ? 1 : 0,
      passed ? 1 : 0,
      "",
      roundId.split("#")[0] ?? roundId,
      roundId,
    );
}

const page = (state: "open" | "merged" | "closed" | "all", extra = {}) =>
  listChangePage(db, logger, { ...PROJECT, state, limit: 50, offset: 0, ...extra });

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
  addUser("usr-ana", "ana");
  addUser("usr-bo", "bo");
  addAgent("agt-1", "fixer", "usr-ana");
  addChange({
    id: "c-accepted",
    status: "accepted",
    createdAt: "2026-12-01T10:00:00.000Z",
    createdBy: "usr-ana",
    title: "Speed up the change page",
  });
  addChange({
    id: "c-needs",
    status: "needs_changes",
    createdAt: "2026-12-02T10:00:00.000Z",
    createdBy: "usr-bo",
  });
  addChange({
    id: "c-eval",
    status: "evaluating",
    createdAt: "2026-12-03T10:00:00.000Z",
    createdBy: "usr-ana",
    agentId: "agt-1",
  });
  addChange({
    id: "c-review",
    status: "promoted",
    createdAt: "2026-11-20T10:00:00.000Z",
    createdBy: "usr-ana",
    prState: "open",
    prNumber: 495,
  });
  addChange({
    id: "c-pr-merged",
    status: "promoted",
    createdAt: "2026-11-19T10:00:00.000Z",
    createdBy: "usr-ana",
    prState: "merged",
    prNumber: 490,
  });
  addChange({
    id: "c-pr-closed",
    status: "promoted",
    createdAt: "2026-11-18T10:00:00.000Z",
    prState: "closed",
    prNumber: 480,
  });
  addChange({
    id: "c-merged",
    status: "merged",
    createdAt: "2026-11-10T10:00:00.000Z",
    mergedAt: "2026-11-11T10:00:00.000Z",
    createdBy: "usr-bo",
  });
  addChange({ id: "c-rejected", status: "rejected", createdAt: "2026-11-09T10:00:00.000Z" });
  addChange({
    id: "c-other-project",
    status: "accepted",
    createdAt: "2026-12-04T10:00:00.000Z",
    projectId: "proj-2",
  });
});

describe("listChangePage", () => {
  it("puts live work on Open, grouped in order, and finished work elsewhere", async () => {
    const open = await page("open");
    expect(open.success && open.data.rows.map((row) => row.id)).toEqual([
      "c-accepted",
      "c-needs",
      "c-eval",
      "c-review",
    ]);
    const merged = await page("merged");
    expect(merged.success && merged.data.rows.map((row) => row.id)).toEqual([
      "c-pr-merged",
      "c-merged",
    ]);
    const closed = await page("closed");
    expect(closed.success && closed.data.rows.map((row) => row.id).sort()).toEqual([
      "c-pr-closed",
      "c-rejected",
    ]);
  });

  it("never lists another project's changes", async () => {
    const all = await page("all");
    expect(all.success && all.data.rows.map((row) => row.id)).not.toContain("c-other-project");
  });

  it("reads the author, agent and pull request", async () => {
    const open = await page("open");
    const evalRow = open.success ? open.data.rows.find((row) => row.id === "c-eval") : undefined;
    expect(evalRow).toMatchObject({ authorUsername: "ana", agentId: "agt-1", agentName: "fixer" });
    const review = open.success ? open.data.rows.find((row) => row.id === "c-review") : undefined;
    expect(review).toMatchObject({ githubPrNumber: 495, githubPrState: "open" });
  });

  it("filters by author handle, by agents or people, and by title or workspace", async () => {
    const bo = await page("all", { author: { kind: "user", username: "bo" } });
    expect(bo.success && bo.data.rows.map((row) => row.id).sort()).toEqual(["c-merged", "c-needs"]);
    const agents = await page("all", { author: { kind: "agents" } });
    expect(agents.success && agents.data.rows.map((row) => row.id)).toEqual(["c-eval"]);
    const byTitle = await page("all", { q: "change page" });
    expect(byTitle.success && byTitle.data.rows.map((row) => row.id)).toEqual(["c-accepted"]);
    const byWorkspace = await page("all", { q: "ws-c-rej" });
    expect(byWorkspace.success && byWorkspace.data.rows.map((row) => row.id)).toEqual([
      "c-rejected",
    ]);
    const literal = await page("all", { q: "%" });
    expect(literal.success && literal.data.rows).toEqual([]);
  });

  it("orders a group by when each change was opened, so activity doesn't move a row (SI-86)", async () => {
    addChange({
      id: "c-old-needs",
      status: "needs_changes",
      createdAt: "2026-11-01T10:00:00.000Z",
    });
    // Newer activity than anything on c-needs: it used to lift this row above it.
    addRun("c-old-needs", "diff", false, "2026-12-04T09:00:00.000Z#evr_1");
    const open = await page("open");
    const authorGroup = open.success
      ? open.data.rows.filter((row) => row.status === "needs_changes").map((row) => row.id)
      : [];
    expect(authorGroup).toEqual(["c-needs", "c-old-needs"]);
    // The row still says when it last saw activity.
    const oldNeeds = open.success
      ? open.data.rows.find((row) => row.id === "c-old-needs")
      : undefined;
    expect(oldNeeds?.updatedAt).toBe("2026-12-04T09:00:00.000Z");
  });

  it("pages, and says whether an older page exists", async () => {
    const first = await listChangePage(db, logger, {
      ...PROJECT,
      state: "all",
      limit: 3,
      offset: 0,
    });
    expect(first.success && first.data).toMatchObject({ hasMore: true });
    expect(first.success && first.data.rows).toHaveLength(3);
    const last = await listChangePage(db, logger, {
      ...PROJECT,
      state: "all",
      limit: 3,
      offset: 6,
    });
    expect(last.success && last.data).toMatchObject({ hasMore: false });
    expect(last.success && last.data.rows).toHaveLength(2);
  });
});

describe("countChangesByState", () => {
  it("counts each tab, under the same filters as the page", async () => {
    const counts = await countChangesByState(db, logger, PROJECT);
    expect(counts.success && counts.data).toEqual({ open: 4, merged: 2, closed: 2, all: 8 });
    const ana = await countChangesByState(db, logger, {
      ...PROJECT,
      author: { kind: "user", username: "ana" },
    });
    expect(ana.success && ana.data).toEqual({ open: 3, merged: 1, closed: 0, all: 4 });
  });
});

describe("listChangeAuthors", () => {
  it("lists the people who opened changes, most recent first", async () => {
    expect(await listChangeAuthors(db, logger, PROJECT)).toEqual(["ana", "bo"]);
  });
});

describe("gates and reviews", () => {
  it("reads gates the way the merge gate does: newest round per evaluator", () => {
    const gates = summarizeGates([
      { change_id: "c", evaluator_type: "diff", passed: 0, ran_at: "1", round_id: "2026-12-01#a" },
      { change_id: "c", evaluator_type: "diff", passed: 1, ran_at: "2", round_id: "2026-12-02#b" },
      { change_id: "c", evaluator_type: "llm", passed: 0, ran_at: "2", round_id: "2026-12-02#b" },
      {
        change_id: "c",
        evaluator_type: "secret_scan",
        passed: 1,
        ran_at: "1",
        round_id: "2026-12-01#a",
      },
      {
        change_id: "c",
        evaluator_type: "webhook",
        passed: 1,
        ran_at: "2",
        round_id: "2026-12-02#b",
      },
      {
        change_id: "c",
        evaluator_type: "webhook",
        passed: 0,
        ran_at: "2",
        round_id: "2026-12-02#b",
      },
    ]);
    expect(gates.get("c")).toEqual({ passed: 2, total: 4, failing: ["llm", "webhook"] });
  });

  it("loads gates and reviews for a page of changes", async () => {
    addRun("c-needs", "diff", true, "2026-12-02T11:00:00.000Z#evr_a");
    addRun("c-needs", "llm", false, "2026-12-02T11:00:00.000Z#evr_a");
    raw
      .prepare(
        "INSERT INTO change_reviews (id, change_id, reviewer_id, verdict, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("rev-1", "c-needs", "usr-ana", "request_changes", "2026-12-02T12:00:00.000Z");
    raw
      .prepare(
        "INSERT INTO change_reviews (id, change_id, reviewer_id, verdict, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("rev-2", "c-accepted", "usr-bo", "approve", "2026-12-02T12:00:00.000Z");
    const facts = await loadChangeListFacts(db, logger, ["c-needs", "c-accepted"]);
    expect(facts.gates.get("c-needs")).toEqual({ passed: 1, total: 2, failing: ["llm"] });
    expect(facts.reviews.get("c-needs")).toEqual({ approvals: 0, changesRequestedBy: ["ana"] });
    expect(facts.reviews.get("c-accepted")).toEqual({ approvals: 1, changesRequestedBy: [] });
  });

  it("reads nothing for an empty page", async () => {
    const facts = await loadChangeListFacts(db, logger, []);
    expect(facts.gates.size).toBe(0);
  });
});

describe("a change waiting on a person to promote it (SI-54)", () => {
  it("carries the reason only while it is about the evaluated revision of an accepted change", async () => {
    raw
      .prepare(
        `UPDATE changes SET evaluated_sha = 'sha-1', promotion_waiting_sha = 'sha-1',
           promotion_waiting_reason = 'github_workflows', promotion_waiting_since = ?,
           promotion_waiting_user_id = 'usr-ana'
         WHERE id = 'c-accepted'`,
      )
      .run("2026-12-01T11:00:00.000Z");
    let result = await page("open");
    if (!result.success) throw result.error;
    expect(result.data.rows.find((r) => r.id === "c-accepted")?.promotionWaitingReason).toBe(
      "github_workflows",
    );

    // Re-evaluated since: the record is about an older revision.
    raw.prepare("UPDATE changes SET evaluated_sha = 'sha-2' WHERE id = 'c-accepted'").run();
    result = await page("open");
    if (!result.success) throw result.error;
    expect(
      result.data.rows.find((r) => r.id === "c-accepted")?.promotionWaitingReason,
    ).toBeUndefined();
  });

  it("carries whether the evaluated diff edits .github/ (SI-310)", async () => {
    raw.prepare("UPDATE changes SET touches_github_config = 1 WHERE id = 'c-accepted'").run();
    const result = await page("open");
    if (!result.success) throw result.error;
    const rows = result.data.rows;
    expect(rows.find((r) => r.id === "c-accepted")?.touchesGitHubConfig).toBe(true);
    expect(rows.filter((r) => r.id !== "c-accepted").every((r) => !r.touchesGitHubConfig)).toBe(
      true,
    );
  });
});
