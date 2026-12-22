import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeLink,
  inertMarkdown,
  isEligible,
  MAX_LINES,
  marksBody,
  parseEvalSourceProjects,
  projectMatches,
  REVIEW_MARKS_REPORT_TITLE,
  readFinding,
  reportReviewMarks,
} from "../src/billing/review-marks-report";
import { listIssueComments } from "../src/storage/issue-comments";
import { listIssues, SYSTEM_AUTHOR_ID } from "../src/storage/issues";
import { type FindingVerdict, recordFindingFeedback } from "../src/storage/review-feedback";
import type { Env, ProjectEntry } from "../src/types";
import { renderMarkdown } from "../src/ui/markdown";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1, makeThrowingD1 } from "./helpers/sqlite-d1";

// Weekly list of findings marked Useful or Wrong (SI-386).

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;
(logger.child as ReturnType<typeof vi.fn>).mockReturnValue(logger);

beforeEach(() => {
  vi.clearAllMocks();
});

/** Monday 7 December 2026: the list covers 30 November to 6 December. */
const MONDAY = new Date("2026-12-07T06:00:00.000Z");
const IN_WEEK = new Date("2026-12-02T10:00:00.000Z");
const LUNA = "openai/gpt-5.6-luna";
const APP_URL = "https://app.example.test";

function project(id: string, namespace: string, slug: string, visibility?: "private" | "public") {
  return {
    id,
    name: slug,
    slug,
    namespace,
    ownerId: "org_1",
    ownerType: "org",
    remote: `https://git.example.test/${slug}.git`,
    createdAt: MONDAY.toISOString(),
    ...(visibility !== undefined ? { visibility } : {}),
  } satisfies ProjectEntry;
}

const OPS = project("proj_ops", "@acme", "ops", "private");
const API = project("proj_api", "@acme", "api", "private");
const WEB = project("proj_web", "@acme", "web", "private");
const LIB = project("proj_lib", "@other", "lib", "public");

function makeEnv(overrides: Partial<Env> = {}) {
  const { db } = makeSqliteD1();
  const kv = makeFakeKV();
  for (const p of [OPS, API, WEB, LIB]) {
    kv.store.set(`project:${p.namespace}:${p.slug}`, JSON.stringify(p));
  }
  const send = vi.fn(async () => undefined);
  const env = {
    DB: db,
    STATE: kv,
    OPS_ALERT_PROJECT: "@acme/ops",
    OPS_ALERT_EMAIL: "ops@example.com",
    EMAIL: { send },
    EMAIL_FROM_ADDRESS: "noreply@example.com",
    APP_URL,
    ...overrides,
  } as unknown as Env;
  return { env, kv, send };
}

const finding = (path: string, line: number, title: string, severity = "major") =>
  `[${severity}] ${path}:${line} ${title}: some detail (correctness, confidence 0.9)`;

async function addRun(
  db: D1Database,
  run: {
    id: string;
    changeId: string;
    /** The change's project id; null for a change from before ids, named by `projectName`. */
    projectId: string | null;
    projectName?: string;
    /** A string is stored as it is, to test rows that aren't a JSON list. */
    issues: string[] | string | null;
    type?: string;
    model?: string | null;
    review?: string | null;
  },
) {
  await db
    .prepare(
      "INSERT OR IGNORE INTO changes (id, project, project_id, workspace, status) VALUES (?, ?, ?, 'ws', 'open')",
    )
    .bind(run.changeId, run.projectName ?? run.projectId, run.projectId)
    .run();
  await db
    .prepare(
      "INSERT INTO eval_runs (id, change_id, evaluator_type, score, passed, reason, ran_at, issues, llm_model, review) VALUES (?, ?, ?, 1, 1, 'ok', ?, ?, ?, ?)",
    )
    .bind(
      run.id,
      run.changeId,
      run.type ?? "llm",
      IN_WEEK.toISOString(),
      Array.isArray(run.issues) ? JSON.stringify(run.issues) : run.issues,
      run.model === undefined ? LUNA : run.model,
      run.review ?? null,
    )
    .run();
}

async function mark(
  kv: KVNamespace,
  vote: {
    changeId: string;
    key: string;
    verdict: FindingVerdict;
    voter?: string;
    note?: string;
    at?: Date;
  },
) {
  await recordFindingFeedback(kv, {
    changeId: vote.changeId,
    findingKey: vote.key,
    voter: { type: "user", id: vote.voter ?? "usr_1" },
    verdict: vote.verdict,
    ...(vote.note !== undefined ? { note: vote.note } : {}),
    model: LUNA,
    verify: false,
    now: vote.at ?? IN_WEEK,
  });
}

async function postedComments(env: Env) {
  const open = await listIssues(env.DB, logger, OPS.name, "open", { projectId: OPS.id });
  const issues = (open.success ? open.data : []).filter(
    (issue) => issue.title === REVIEW_MARKS_REPORT_TITLE,
  );
  const comments =
    issues[0] === undefined ? [] : await listIssueComments(env.DB, logger, issues[0].id);
  return {
    issues,
    bodies: Array.isArray(comments) || !comments.success ? [] : comments.data.map((c) => c.body),
  };
}

describe("eligibility", () => {
  it("parses the comma-separated list and skips entries that are not namespace/slug", () => {
    expect(parseEvalSourceProjects(" @acme/web , acme/api,not a project,, @x/")).toEqual([
      { namespace: "@acme", slug: "web" },
      { namespace: "acme", slug: "api" },
    ]);
    expect(parseEvalSourceProjects(undefined)).toEqual([]);
  });

  it("matches a namespace with @ exactly, and one without either way, ignoring case", () => {
    expect(projectMatches(WEB, { namespace: "@ACME", slug: "Web" })).toBe(true);
    expect(projectMatches(WEB, { namespace: "acme", slug: "web" })).toBe(true);
    expect(
      projectMatches({ namespace: "acme", slug: "web" }, { namespace: "@acme", slug: "web" }),
    ).toBe(false);
    expect(projectMatches(WEB, { namespace: "@acme", slug: "api" })).toBe(false);
  });

  it("shows public projects and listed ones; a project with no visibility counts as private", () => {
    const allowed = [{ namespace: "@acme", slug: "ops" }];
    expect(isEligible(LIB, allowed)).toBe(true);
    expect(isEligible(OPS, allowed)).toBe(true);
    expect(isEligible(API, allowed)).toBe(false);
    expect(isEligible(project("p", "@acme", "legacy"), allowed)).toBe(false);
  });
});

describe("formatting", () => {
  it("leaves model and marker text with no link, image, HTML or mention", () => {
    const text = inertMarkdown(
      "[click](https://evil.test) ![x](y) <b>hi</b> @alice www.evil.test `code`\nnext",
      500,
    );
    expect(text).not.toMatch(/(?<!\\)[[\]()`]/);
    expect(text).not.toContain("<b>");
    expect(text).toContain("@\u200balice");
    expect(text).toContain("https\\://evil\\.test");
    expect(text).toContain("www\\.evil\\.test");
    expect(text).not.toContain("\n");
    expect(inertMarkdown("x".repeat(50), 10)).toHaveLength(10);
  });

  it("links a change on APP_URL's origin, or by path when it is unset or not a URL", () => {
    expect(changeLink("https://app.example.test/some/path", "chg_1")).toBe(
      "[chg_1](https://app.example.test/changes/chg_1)",
    );
    expect(changeLink(undefined, "chg_1")).toBe("[chg_1](/changes/chg_1)");
    expect(changeLink("not a url", "chg_1")).toBe("[chg_1](/changes/chg_1)");
    expect(changeLink("javascript:alert(1)", "chg_1")).toBe("[chg_1](/changes/chg_1)");
    // An id that is not plain is shown inert, never linked.
    expect(changeLink(APP_URL, "chg](x)")).not.toContain("](");
  });

  it("reads a finding's severity, place and title, or says there is none", () => {
    expect(readFinding(finding("src/a.ts", 12, "Null check"))).toEqual({
      severity: "major",
      path: "src/a.ts",
      line: 12,
      endLine: null,
      title: "Null check",
    });
    expect(readFinding("[minor] src/a.ts:3-9 Range: detail (style, confidence 0.5)")?.endLine).toBe(
      9,
    );
    expect(readFinding("[nit] (unknown file) Odd: thing (style, confidence 0.4)")).toMatchObject({
      severity: "nit",
      path: null,
    });
    expect(readFinding("Not reviewed: src/big.ts")).toBeNull();
    expect(readFinding(undefined)).toBeNull();
  });

  it("says when the listing was cut short", () => {
    const body = marksBody({ useful: [], wrong: [], complete: false }, APP_URL);
    expect(body).toContain("No findings were marked this week");
    expect(body).toContain("Some marks may be missing");
  });

  it("lists a finding whose run is gone, a range and no file", () => {
    const body = marksBody(
      {
        useful: [
          {
            verdict: "useful",
            shown: true,
            project: "@acme/ops",
            changeId: "chg_1",
            findingKey: "evl_1.0",
            model: null,
            finding: null,
            marks: 2,
            notes: [],
          },
          {
            verdict: "useful",
            shown: true,
            project: "@acme/ops",
            changeId: "chg_1",
            findingKey: "evl_1.1",
            model: LUNA,
            finding: { severity: "minor", path: "a.ts", line: 3, endLine: 9, title: "T" },
            marks: 1,
            notes: [],
          },
          {
            verdict: "useful",
            shown: true,
            project: "@acme/ops",
            changeId: "chg_1",
            findingKey: "evl_1.2",
            model: "",
            finding: { severity: null, path: null, line: null, endLine: null, title: null },
            marks: 1,
            notes: [],
          },
        ],
        wrong: [],
        complete: true,
      },
      undefined,
    );
    expect(body).toContain("the finding could not be read · model not recorded · 2 marks");
    expect(body).toContain("a\\.ts\\:3\\-9 · minor");
    expect(body).toContain("no file · model not recorded");
  });
});

describe("reportReviewMarks", () => {
  it("does nothing outside Mondays", async () => {
    const { env, send } = makeEnv();
    const outcome = await reportReviewMarks(env, logger, new Date("2026-12-08T06:00:00.000Z"));
    expect(outcome.status).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("skips quietly with no OPS_ALERT_PROJECT, or one that is not namespace/slug", async () => {
    const { env, send } = makeEnv({ OPS_ALERT_PROJECT: undefined } as Partial<Env>);
    expect(await reportReviewMarks(env, logger, MONDAY)).toEqual({
      status: "skipped",
      why: "OPS_ALERT_PROJECT is not set",
    });
    const bad = makeEnv({ OPS_ALERT_PROJECT: "not a project" } as Partial<Env>);
    expect((await reportReviewMarks(bad.env, logger, MONDAY)).status).toBe("skipped");
    expect(send).not.toHaveBeenCalled();
    expect(bad.send).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("posts one comment grouped by mark, with links, and does not post the week twice", async () => {
    const { env, kv, send } = makeEnv();
    await addRun(env.DB, {
      id: "evl_ops",
      changeId: "chg_ops",
      projectId: OPS.id,
      issues: [
        "Not reviewed (no verdict): src/big.ts",
        finding("src/a.ts", 12, "Null dereference"),
        finding("src/b.ts", 7, "Off by one", "minor"),
      ],
    });
    await addRun(env.DB, {
      id: "evl_lib",
      changeId: "chg_lib",
      projectId: LIB.id,
      issues: [finding("lib/x.ts", 3, "Leaks [a link](https://evil.test) @bob", "blocker")],
    });
    await mark(kv, { changeId: "chg_ops", key: "evl_ops.1", verdict: "useful" });
    await mark(kv, { changeId: "chg_ops", key: "evl_ops.1", verdict: "useful", voter: "usr_2" });
    await mark(kv, {
      changeId: "chg_ops",
      key: "evl_ops.2",
      verdict: "wrong",
      note: "Loop is <= on purpose, see [docs](https://evil.test)",
    });
    await mark(kv, { changeId: "chg_lib", key: "evl_lib.0", verdict: "useful" });
    // Outside the week: before it, and the Monday it runs on.
    await mark(kv, {
      changeId: "chg_ops",
      key: "evl_ops.2",
      verdict: "useful",
      voter: "usr_3",
      at: new Date("2026-11-29T23:00:00.000Z"),
    });
    await mark(kv, {
      changeId: "chg_ops",
      key: "evl_ops.2",
      verdict: "useful",
      voter: "usr_4",
      at: new Date("2026-12-07T01:00:00.000Z"),
    });

    const first = await reportReviewMarks(env, logger, MONDAY);
    expect(first).toMatchObject({
      status: "reported",
      week: "2026-11-30",
      useful: 2,
      wrong: 1,
      hidden: 0,
      post: { status: "posted" },
    });
    const again = await reportReviewMarks(env, logger, MONDAY);
    expect(again).toMatchObject({ status: "reported", post: { status: "already-posted" } });

    const { issues, bodies } = await postedComments(env);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.authorId).toBe(SYSTEM_AUTHOR_ID);
    expect(bodies).toHaveLength(1);
    const body = bodies[0] as string;
    expect(body.startsWith("**Review findings marked, 2026-11-30 to 2026-12-06 (UTC)**")).toBe(
      true,
    );
    expect(body).toContain("- **Marked:** 2 Useful, 1 Wrong");
    const useful = body.indexOf("**Useful (2)**");
    const wrong = body.indexOf("**Wrong (1)**");
    expect(useful).toBeGreaterThan(0);
    expect(wrong).toBeGreaterThan(useful);
    expect(body).toContain(
      `- \`@acme/ops\` · [chg_ops](${APP_URL}/changes/chg_ops) · src/a\\.ts\\:12 · major · \`${LUNA}\` · 2 marks: Null dereference`,
    );
    expect(body).toContain(`[chg_lib](${APP_URL}/changes/chg_lib)`);
    expect(body).toContain("· blocker ·");
    // The Wrong line carries its note, inert.
    const wrongPart = body.slice(wrong);
    expect(wrongPart).toContain("src/b\\.ts\\:7 · minor");
    expect(wrongPart).toContain(
      "(note: Loop is &lt;= on purpose, see \\[docs\\]\\(https\\://evil\\.test\\))",
    );
    // Rendered, the only links are the three lines' change links, and nobody is mentioned.
    const hrefs = [...renderMarkdown(body).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      `${APP_URL}/changes/chg_ops`,
      `${APP_URL}/changes/chg_lib`,
      `${APP_URL}/changes/chg_ops`,
    ]);
    expect(body).toContain("@\u200bbob");
    expect(body).toContain("eval:candidates");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("posts 'No findings were marked this week' when there are none", async () => {
    const { env } = makeEnv();
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", useful: 0, wrong: 0 });
    const { bodies } = await postedComments(env);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("No findings were marked this week");
  });

  it("counts a mark on an unlisted private project but leaves out its text, path, project and change", async () => {
    const { env, kv } = makeEnv({ REVIEW_EVAL_SOURCE_PROJECTS: "@acme/web" } as Partial<Env>);
    await addRun(env.DB, {
      id: "evl_api",
      changeId: "chg_api",
      projectId: API.id,
      issues: [finding("secret/plan.ts", 4, "Private plan")],
    });
    await addRun(env.DB, {
      id: "evl_web",
      changeId: "chg_web",
      projectId: WEB.id,
      issues: [finding("web/page.ts", 9, "Listed project")],
    });
    await mark(kv, {
      changeId: "chg_api",
      key: "evl_api.0",
      verdict: "wrong",
      note: "private note",
    });
    await mark(kv, { changeId: "chg_web", key: "evl_web.0", verdict: "useful" });
    // A change that no longer exists is not shown either.
    await mark(kv, { changeId: "chg_gone", key: "evl_gone.0", verdict: "useful" });

    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", useful: 2, wrong: 1, hidden: 2 });
    const body = (await postedComments(env)).bodies[0] as string;
    expect(body).toContain("- **Marked:** 2 Useful, 1 Wrong");
    expect(body).toContain("web/page\\.ts\\:9");
    expect(body).not.toContain("plan");
    expect(body).not.toContain("Private");
    expect(body).not.toContain("private note");
    expect(body).not.toContain("acme/api");
    expect(body).not.toContain("chg_api");
    expect(body).not.toContain("chg_gone");
    expect(body).toContain(
      "- 1 on private projects not listed in `REVIEW_EVAL_SOURCE_PROJECTS`: counted, not shown",
    );
  });

  it("shows only the ops project's private findings when the list is unset", async () => {
    const { env, kv } = makeEnv();
    await addRun(env.DB, {
      id: "evl_web",
      changeId: "chg_web",
      projectId: WEB.id,
      issues: [finding("web/page.ts", 9, "Listed project")],
    });
    await mark(kv, { changeId: "chg_web", key: "evl_web.0", verdict: "useful" });
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ useful: 1, hidden: 1 });
    expect((await postedComments(env)).bodies[0]).not.toContain("web/page");
  });

  it("does not trust a run that belongs to another change or is not an AI review", async () => {
    const { env, kv } = makeEnv();
    await addRun(env.DB, {
      id: "evl_other",
      changeId: "chg_other",
      projectId: API.id,
      issues: [finding("secret/x.ts", 1, "Elsewhere")],
    });
    await addRun(env.DB, {
      id: "evl_lint",
      changeId: "chg_ops",
      projectId: OPS.id,
      issues: [finding("src/l.ts", 1, "Lint line")],
      type: "lint",
    });
    // Votes on an ops change naming another change's run, and a non-review run.
    await mark(kv, { changeId: "chg_ops", key: "evl_other.0", verdict: "useful" });
    await mark(kv, { changeId: "chg_ops", key: "evl_lint.0", verdict: "wrong" });
    await reportReviewMarks(env, logger, MONDAY);
    const body = (await postedComments(env)).bodies[0] as string;
    expect(body).not.toContain("secret");
    expect(body).not.toContain("Lint line");
    expect(body.match(/the finding could not be read/g)).toHaveLength(2);
  });

  it("reads what it can of older and odd rows", async () => {
    const { env, kv } = makeEnv();
    // A change from before project ids, named only by its project's path: a
    // name can't prove whose project it is, so it is counted and not shown.
    await addRun(env.DB, {
      id: "evl_legacy",
      changeId: "chg_legacy",
      projectId: null,
      projectName: "@other/lib",
      issues: ["[minor] lib/y.ts No line here: detail (style, confidence 0.5)"],
      model: null,
      review: JSON.stringify({ model: "@cf/zai-org/glm-5.3" }),
    });
    // Two changes in the ops project: its record is read once.
    await addRun(env.DB, { id: "evl_null", changeId: "chg_a", projectId: OPS.id, issues: null });
    await addRun(env.DB, {
      id: "evl_junk",
      changeId: "chg_b",
      projectId: OPS.id,
      issues: "{not json",
    });
    await mark(kv, { changeId: "chg_legacy", key: "evl_legacy.0", verdict: "useful" });
    await mark(kv, { changeId: "chg_a", key: "evl_null.0", verdict: "useful" });
    await mark(kv, { changeId: "chg_b", key: "evl_junk.0", verdict: "useful" });
    // A vote whose key names no finding.
    await mark(kv, { changeId: "chg_a", key: "not-a-finding", verdict: "wrong" });

    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", useful: 3, wrong: 1, hidden: 1 });
    const body = (await postedComments(env)).bodies[0] as string;
    expect(body).not.toContain("chg_legacy");
    expect(body).not.toContain("lib/y");
    expect(body.match(/the finding could not be read/g)).toHaveLength(3);
  });

  it("treats a legacy change with no project id as private", async () => {
    const { env, kv } = makeEnv();
    await addRun(env.DB, {
      id: "evl_legacy",
      changeId: "chg_legacy",
      projectId: null,
      projectName: "legacy-name",
      issues: [finding("x.ts", 1, "Unknown project")],
    });
    await mark(kv, { changeId: "chg_legacy", key: "evl_legacy.0", verdict: "useful" });
    const realGet = kv.get.bind(kv);
    (kv as unknown as { get: (key: string) => Promise<string | null> }).get = async (key) => {
      if (key === "project:legacy-name") throw "KV get failed";
      return realGet(key);
    };
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", useful: 1, hidden: 1 });
    expect((await postedComments(env)).bodies[0]).not.toContain("Unknown project");
  });

  it("posts nothing when a change's project cannot be read", async () => {
    const { env, kv } = makeEnv();
    await addRun(env.DB, {
      id: "evl_api",
      changeId: "chg_api",
      projectId: API.id,
      issues: [finding("api.ts", 1, "Unreadable project")],
    });
    await mark(kv, { changeId: "chg_api", key: "evl_api.0", verdict: "useful" });
    const realGet = kv.get.bind(kv);
    (kv as unknown as { get: (key: string) => Promise<string | null> }).get = async (key) => {
      if (key.startsWith("project:")) throw new Error("KV get failed");
      return realGet(key);
    };
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome.status).toBe("failed");
    expect((await postedComments(env)).bodies).toHaveLength(0);
  });

  it("counts a mark on a project that no longer exists as hidden", async () => {
    const { env, kv } = makeEnv();
    await addRun(env.DB, {
      id: "evl_gone",
      changeId: "chg_gone",
      projectId: "00000000-0000-4000-8000-000000000000",
      issues: [finding("gone.ts", 1, "Deleted project")],
    });
    await mark(kv, { changeId: "chg_gone", key: "evl_gone.0", verdict: "useful" });
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", useful: 1, hidden: 1 });
    expect((await postedComments(env)).bodies[0]).not.toContain("Deleted project");
  });

  it("prints 100 lines and says how many more were left out", async () => {
    const { env, kv } = makeEnv();
    const issues = Array.from({ length: 130 }, (_, i) => finding(`src/f${i}.ts`, i + 1, `F${i}`));
    await addRun(env.DB, { id: "evl_big", changeId: "chg_big", projectId: OPS.id, issues });
    for (let i = 0; i < 130; i++) {
      await mark(kv, {
        changeId: "chg_big",
        key: `evl_big.${i}`,
        verdict: i < 90 ? "useful" : "wrong",
      });
    }
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ useful: 90, wrong: 40 });
    const body = (await postedComments(env)).bodies[0] as string;
    const findingLines = body.split("\n").filter((line) => line.startsWith("- `@acme/ops`"));
    expect(findingLines).toHaveLength(MAX_LINES);
    // Wrong keeps all 40, Useful gets the other 60.
    expect(body).toContain("- 30 more left out: the list stops at 100 lines");
    expect(body).toContain("**Useful (90)**");
    expect(body).toContain("**Wrong (40)**");
  });

  it("splits the cap evenly when both groups are over half", async () => {
    const { env, kv } = makeEnv();
    const issues = Array.from({ length: 140 }, (_, i) => finding(`src/f${i}.ts`, i + 1, `F${i}`));
    await addRun(env.DB, { id: "evl_big", changeId: "chg_big", projectId: OPS.id, issues });
    for (let i = 0; i < 140; i++) {
      await mark(kv, {
        changeId: "chg_big",
        key: `evl_big.${i}`,
        verdict: i % 2 ? "wrong" : "useful",
      });
    }
    await reportReviewMarks(env, logger, MONDAY);
    const body = (await postedComments(env)).bodies[0] as string;
    expect(body.match(/- 20 more left out/g)).toHaveLength(2);
  });

  it("fails without throwing when the marks cannot be listed", async () => {
    const { env } = makeEnv();
    (env.STATE as unknown as { list: () => Promise<never> }).list = async () => {
      throw "KV unavailable";
    };
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toEqual({
      status: "failed",
      why: "marked findings unreadable: KV unavailable",
    });
    expect(logger.error).toHaveBeenCalled();
  });

  it("fails without throwing when the changes cannot be read", async () => {
    const { env, kv } = makeEnv();
    await mark(kv, { changeId: "chg_1", key: "evl_1.0", verdict: "useful" });
    const broken = { ...env, DB: makeThrowingD1() } as Env;
    const outcome = await reportReviewMarks(broken, logger, MONDAY);
    expect(outcome.status).toBe("failed");
    expect(logger.error).toHaveBeenCalled();
  });

  it("reports a failed post when the standing issue cannot be created", async () => {
    const { env, kv } = makeEnv();
    await mark(kv, { changeId: "chg_1", key: "evl_1.0", verdict: "useful" });
    const realPrepare = env.DB.prepare.bind(env.DB);
    (env.DB as unknown as { prepare: (sql: string) => D1PreparedStatement }).prepare = (
      sql: string,
    ) => {
      if (/INSERT INTO issues/i.test(sql)) throw new Error("issues table locked");
      return realPrepare(sql);
    };
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", post: { status: "failed" } });
    expect(logger.error).toHaveBeenCalledWith(
      "Weekly marked review findings could not be posted",
      undefined,
      expect.objectContaining({ week: "2026-11-30" }),
    );
  });

  it("fails without throwing when posting throws", async () => {
    const { env } = makeEnv();
    (logger.info as ReturnType<typeof vi.fn>).mockImplementation((message: string) => {
      if (message === "Operational report") throw new Error("log sink down");
    });
    try {
      const outcome = await reportReviewMarks(env, logger, MONDAY);
      expect(outcome).toEqual({ status: "failed", why: "log sink down" });
      expect(logger.error).toHaveBeenCalledWith(
        "Weekly marked review findings could not be posted",
        undefined,
        expect.objectContaining({ why: "log sink down" }),
      );
    } finally {
      (logger.info as ReturnType<typeof vi.fn>).mockReset();
    }
  });

  it("leaves out a note that cannot be read, and still posts", async () => {
    const { env, kv } = makeEnv();
    await addRun(env.DB, {
      id: "evl_ops",
      changeId: "chg_ops",
      projectId: OPS.id,
      issues: [finding("src/a.ts", 1, "A")],
    });
    await mark(kv, { changeId: "chg_ops", key: "evl_ops.0", verdict: "wrong", note: "n1" });
    const realGet = kv.get.bind(kv);
    (kv as unknown as { get: (key: string) => Promise<string | null> }).get = async (key) => {
      if (key.startsWith("review-feedback:")) throw new Error("note read failed");
      return realGet(key);
    };
    const outcome = await reportReviewMarks(env, logger, MONDAY);
    expect(outcome).toMatchObject({ status: "reported", post: { status: "posted" } });
    expect(logger.warn).toHaveBeenCalledWith(
      "A review finding mark's note could not be read",
      expect.objectContaining({ changeId: "chg_ops" }),
    );
    expect((await postedComments(env)).bodies[0]).not.toContain("note:");
  });
});
