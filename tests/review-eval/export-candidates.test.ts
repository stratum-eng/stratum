import { describe, expect, it, vi } from "vitest";
import {
  buildCandidate,
  type Candidate,
  DEFAULT_OUT_DIR,
  DEFAULT_STRATUM_URL,
  DIFF_SECRET_REASON,
  type ExportDeps,
  exportCandidates,
  formatResult,
  isIsoDate,
  MAX_PAGES,
  type Mark,
  type Options,
  parseArgs,
  parseFinding,
  REMOVED,
  RefusedError,
  safeName,
  scrubText,
  stratumOrigin,
} from "../../scripts/export-review-candidates";
import { type CaseScore, countPairs, validateCase } from "../../src/evaluation/review-eval";
import { fakeCredential, pemBlock } from "../helpers/fake-credential";

// Turning Useful and Wrong marks into candidate eval cases (SI-320).

const TOKEN = fakeCredential("stratum_user_", "5".repeat(32));
const BASE = "a".repeat(40);
const SHA = "b".repeat(40);
const CHANGE = "chg_0123abcd4567ef";
const PROJECT_ID = "pid_stratum";

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,3 +10,6 @@",
  " const a = 1;",
  "+const user = maybe();",
  "+use(user.name);",
  "",
].join("\n");

const USEFUL =
  "[major] src/a.ts:12 Null dereference: `user` can be undefined here (correctness, confidence 0.9)";
const WRONG =
  "[minor] src/a.ts:11-12 Unused variable: `user` is never read (maintainability, confidence 0.6)";
const UNMARKED = "[nit] src/a.ts:12 Name: prefer a longer name (style, confidence 0.4)";
const NOT_A_FINDING = "Not reviewed (no verdict): src/big.ts";

const options: Options = {
  project: "@stratum/stratum",
  since: "2026-12-01",
  out: DEFAULT_OUT_DIR,
  stratumUrl: DEFAULT_STRATUM_URL,
};

interface World {
  marks: Mark[];
  page?: Record<string, unknown>;
  /**
   * The marks listing as pages: page i answers `after=c<i>` (the first, no
   * `after`), and says hasMore with nextCursor `c<i+1>` unless it is the last.
   */
  pages?: Mark[][];
  changes: Record<string, unknown>;
  status?: Record<string, number>;
}

function world(overrides: Partial<World> = {}): World {
  return {
    marks: [
      { changeId: CHANGE, findingKey: "erun_1.1", verdict: "useful", at: "2026-12-10T10:00:00Z" },
      {
        changeId: CHANGE,
        findingKey: "erun_1.2",
        verdict: "wrong",
        at: "2026-12-11T10:00:00Z",
        note: `It is read on the next line. Token ${TOKEN} and ops@example.com`,
      },
    ],
    changes: {
      [CHANGE]: {
        change: {
          id: CHANGE,
          project: "@stratum/stratum",
          projectId: PROJECT_ID,
          title: "Read the user",
          description: "Reads the user. Ask dev@example.com.",
        },
        evalRuns: [
          {
            id: "erun_1",
            evaluatorType: "llm",
            issues: [NOT_A_FINDING, USEFUL, WRONG, UNMARKED],
            llmModel: "openai/gpt-5.6-luna",
            review: { toSha: SHA, baseSha: BASE },
          },
        ],
      },
    },
    ...overrides,
  };
}

function deps(w: World, diff: ExportDeps["diff"] = () => DIFF) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const path = url.slice(DEFAULT_STRATUM_URL.length);
    const answer = (status: number, body: unknown) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    if (path.startsWith("/api/projects/@stratum/stratum/review-findings/feedback?")) {
      const status = w.status?.marks ?? 200;
      if (status !== 200) return answer(status, { error: "Forbidden", message: "needs write" });
      const after = new URL(url).searchParams.get("after");
      const index = after === null ? 0 : Number(after.slice(1));
      const pages = w.pages ?? [w.marks];
      const last = index >= pages.length - 1;
      return answer(200, {
        project: "@stratum/stratum",
        projectId: PROJECT_ID,
        since: "2026-12-01",
        marks: pages[index] ?? [],
        hasMore: !last,
        nextCursor: last ? null : `c${index + 1}`,
        complete: true,
        ...w.page,
      });
    }
    const id = path.replace("/api/changes/", "");
    const change = w.changes[id];
    if (change === undefined) return answer(404, "not json");
    return answer(200, change);
  });
  const d: ExportDeps = { fetch, token: TOKEN, diff, today: "2026-12-17" };
  return { deps: d, calls, fetch };
}

describe("exportCandidates", () => {
  it("turns a Useful mark into expected and a Wrong one into a false alarm, skipping the rest", async () => {
    const { deps: d, calls } = deps(world());
    const result = await exportCandidates(options, d);
    expect(result.skipped).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    const { file, candidate } = result.candidates[0] as { file: string; candidate: Candidate };
    expect(file).toBe("chg-0123abcd4567-bbbbbbb.json");
    expect(candidate).toMatchObject({
      name: "chg-0123abcd4567-bbbbbbb",
      source: {
        change: CHANGE,
        run: "erun_1",
        sha: SHA,
        base: BASE,
        reviewedBy: ["stratum-review"],
        model: "openai/gpt-5.6-luna",
      },
      title: "Read the user",
      shouldPass: false,
      diff: DIFF,
    });
    // mustFind: the Useful finding.
    expect(candidate.expected).toEqual([
      {
        file: "src/a.ts",
        lines: [12, 12],
        category: "correctness",
        severity: "major",
        summary: "Null dereference: `user` can be undefined here",
        foundBy: ["stratum-review"],
      },
    ]);
    // mustNotFind: the Wrong finding, with its note scrubbed.
    expect(candidate.falseAlarms).toEqual([
      {
        file: "src/a.ts",
        lines: [11, 12],
        summary: "Unused variable: `user` is never read",
        why: `It is read on the next line. Token ${REMOVED} and ${REMOVED}`,
      },
    ]);
    // The unmarked finding and the coverage note are left out.
    expect(JSON.stringify(candidate)).not.toContain("prefer a longer name");
    expect(JSON.stringify(candidate)).not.toContain(TOKEN);
    expect(JSON.stringify(candidate)).not.toContain("@example.com");
    expect(candidate.description).toBe(`Reads the user. Ask ${REMOVED}.`);
    // It passes the schema the eval loads.
    expect(validateCase(candidate)).toEqual([]);

    // GET only, to the one instance, never following a redirect, token in the header only.
    expect(calls.map((c) => c.url)).toEqual([
      `${DEFAULT_STRATUM_URL}/api/projects/@stratum/stratum/review-findings/feedback?since=2026-12-01&limit=200`,
      `${DEFAULT_STRATUM_URL}/api/changes/${CHANGE}`,
    ]);
    for (const { url, init } of calls) {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      expect(url).not.toContain(TOKEN);
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(formatResult(result, DEFAULT_OUT_DIR)).toContain(
      "chg-0123abcd4567-bbbbbbb.json  1 Useful, 1 Wrong",
    );
  });

  it("refuses a change from another project, and marks listed for another project", async () => {
    const w = world();
    (w.changes[CHANGE] as { change: { projectId: string } }).change.projectId = "pid_other";
    await expect(exportCandidates(options, deps(w).deps)).rejects.toBeInstanceOf(RefusedError);

    const legacy = world();
    const view = legacy.changes[CHANGE] as { change: { projectId?: string; project: string } };
    view.change.projectId = undefined;
    view.change.project = "@someone/else";
    await expect(exportCandidates(options, deps(legacy).deps)).rejects.toThrow(/not in/);
    view.change.project = "stratum/stratum";
    await expect(exportCandidates(options, deps(legacy).deps)).resolves.toMatchObject({
      candidates: [expect.anything()],
    });

    const other = world({ page: { project: "@other/project" } });
    await expect(exportCandidates(options, deps(other).deps)).rejects.toThrow(/refusing/);

    const odd = world({
      marks: [{ changeId: "../admin", findingKey: "erun_1.1", verdict: "useful", at: "x" }],
    });
    await expect(exportCandidates(options, deps(odd).deps)).rejects.toThrow(/unexpected shape/);

    const swapped = world();
    (swapped.changes[CHANGE] as { change: { id: string } }).change.id = "chg_somethingelse";
    await expect(exportCandidates(options, deps(swapped).deps)).rejects.toThrow(/not in/);
  });

  it("says why a run or a finding was left out", async () => {
    const w = world({
      marks: [
        { changeId: CHANGE, findingKey: "erun_1.1", verdict: "useful", at: "2026-12-10" },
        { changeId: CHANGE, findingKey: "erun_1.1", verdict: "wrong", at: "2026-12-10" },
        { changeId: CHANGE, findingKey: "erun_1.0", verdict: "useful", at: "2026-12-10" },
        { changeId: CHANGE, findingKey: "erun_1.9", verdict: "useful", at: "2026-12-10" },
        { changeId: CHANGE, findingKey: "nope", verdict: "useful", at: "2026-12-10" },
        { changeId: CHANGE, findingKey: "erun_404.0", verdict: "useful", at: "2026-12-10" },
      ],
    });
    const result = await exportCandidates(options, deps(w).deps);
    expect(result.candidates).toEqual([]);
    expect(result.skipped).toEqual([
      `a mark on ${CHANGE} has an unreadable finding key`,
      `${CHANGE} erun_1.0: the run has no finding there`,
      `${CHANGE} erun_1.1: marked both Useful and Wrong`,
      `${CHANGE} erun_1.9: the run has no finding there`,
      `${CHANGE} erun_1: no marked finding could be used`,
      `${CHANGE} erun_404: no such AI review run on the change`,
    ]);
  });

  it("skips a run whose commits are unrecorded or not in the checkout", async () => {
    const noShas = world();
    const run = (noShas.changes[CHANGE] as { evalRuns: Array<{ review: unknown }> }).evalRuns[0];
    (run as { review: unknown }).review = { toSha: "short" };
    const a = await exportCandidates(options, deps(noShas).deps);
    expect(a.skipped).toEqual([`${CHANGE} erun_1: the review recorded no commits to diff`]);

    const b = await exportCandidates(options, deps(world(), () => null).deps);
    expect(b.skipped[0]).toMatch(/not both in this checkout/);
  });

  it("reads every page before grouping, so a run split across two pages is one candidate", async () => {
    const [useful, wrong] = world().marks as [Mark, Mark];
    const w = world({ pages: [[useful], [wrong]] });
    const { deps: d, calls } = deps(w);
    const result = await exportCandidates(options, d);
    expect(calls.map((c) => c.url)).toEqual([
      `${DEFAULT_STRATUM_URL}/api/projects/@stratum/stratum/review-findings/feedback?since=2026-12-01&limit=200`,
      `${DEFAULT_STRATUM_URL}/api/projects/@stratum/stratum/review-findings/feedback?since=2026-12-01&limit=200&after=c1`,
      `${DEFAULT_STRATUM_URL}/api/changes/${CHANGE}`,
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0]?.candidate as Candidate;
    expect(candidate.expected?.map((e) => e.summary)).toEqual([
      "Null dereference: `user` can be undefined here",
    ]);
    expect(candidate.falseAlarms?.map((f) => f.summary)).toEqual([
      "Unused variable: `user` is never read",
    ]);
  });

  it("refuses, writing nothing, past the page cap", async () => {
    const [useful] = world().marks as [Mark];
    const w = world({ pages: Array.from({ length: MAX_PAGES + 1 }, () => [useful]) });
    const { deps: d, fetch } = deps(w);
    const error = await exportCandidates(options, d).catch((e: Error) => e);
    expect(error).toBeInstanceOf(RefusedError);
    expect(String(error)).toContain(`more than ${MAX_PAGES * 200} marks since 2026-12-01`);
    // It stopped at the cap and never went on to read a change.
    expect(fetch).toHaveBeenCalledTimes(MAX_PAGES);

    // Exactly the cap is fine.
    const atCap = world({ pages: Array.from({ length: MAX_PAGES }, () => [useful]) });
    await expect(exportCandidates(options, deps(atCap).deps)).resolves.toMatchObject({
      candidates: [expect.anything()],
    });
  });

  it("stops when the listing says there are more but gives no usable cursor", async () => {
    for (const nextCursor of [null, "", "../x", "c0"]) {
      const w = world({ pages: [world().marks, []], page: { nextCursor } });
      await expect(exportCandidates(options, deps(w).deps)).rejects.toThrow(/no cursor/);
    }
  });

  it("refuses when a later page is another project's", async () => {
    let n = 0;
    const w = world({ pages: [world().marks, []] });
    const { deps: d } = deps(w);
    const inner = d.fetch;
    d.fetch = async (url, init) => {
      const response = await inner(url, init);
      if (!url.includes("review-findings") || n++ === 0) return response;
      const body = (await response.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, projectId: "pid_other" }), { status: 200 });
    };
    await expect(exportCandidates(options, d)).rejects.toThrow(/changed project between pages/);
  });

  it("says the listing may be incomplete when Stratum's read was cut short", async () => {
    const w = world({ page: { complete: false } });
    const result = await exportCandidates(options, deps(w).deps);
    expect(result.candidates).toHaveLength(1);
    expect(result.warnings).toEqual([
      "Stratum's listing of marks was cut short, so it may be incomplete: some marks may be missing from these candidates.",
    ]);
    const text = formatResult({ ...result, skipped: ["x: y"] }, DEFAULT_OUT_DIR);
    expect(text).toContain("Skipped 1:\n  x: y");
    expect(text).toContain("Note: Stratum's listing of marks was cut short");
  });

  it("skips a run whose diff holds a credential, and keeps one that only has an email", async () => {
    const leaky = [
      `${DIFF}diff --git a/.env b/.env`,
      "--- a/.env",
      "+++ b/.env",
      "@@ -1 +1 @@",
      `-GH=${fakeCredential("ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8")}`,
      "+GH=",
      "",
    ].join("\n");
    const a = await exportCandidates(options, deps(world(), () => leaky).deps);
    expect(a.candidates).toEqual([]);
    expect(a.skipped).toEqual([`${CHANGE} erun_1: ${DIFF_SECRET_REASON}`]);
    expect(JSON.stringify(a)).not.toContain("ghp_");

    const key = [
      `${DIFF}diff --git a/k.pem b/k.pem`,
      "--- /dev/null",
      "+++ b/k.pem",
      "@@ -0,0 +1,3 @@",
      ...pemBlock("RSA PRIVATE KEY", "MIIBOgIBAAJBAK")
        .trimEnd()
        .split("\n")
        .map((line) => `+${line}`),
      "",
    ].join("\n");
    const b = await exportCandidates(options, deps(world(), () => key).deps);
    expect(b.skipped).toEqual([`${CHANGE} erun_1: ${DIFF_SECRET_REASON}`]);

    const jwt = `eyJ${"h".repeat(12)}.eyJ${"p".repeat(12)}.${"s".repeat(8)}`;
    const c = await exportCandidates(
      options,
      deps(world(), () => `${DIFF}+const t = "${jwt}";\n`).deps,
    );
    expect(c.skipped).toEqual([`${CHANGE} erun_1: ${DIFF_SECRET_REASON}`]);

    const withEmail = `${DIFF.slice(0, -1)}\n+// Ask ops@example.com before changing this.\n`;
    const d = await exportCandidates(options, deps(world(), () => withEmail).deps);
    expect(d.skipped).toEqual([]);
    expect(d.candidates[0]?.candidate.diff).toBe(withEmail);
  });

  it("fails readably when Stratum refuses, and never echoes the token", async () => {
    const w = world({ status: { marks: 403 } });
    const error = await exportCandidates(options, deps(w).deps).catch((e: Error) => e);
    expect(String(error)).toContain("answered 403: needs write (the token must be a writer's");
    expect(String(error)).not.toContain(TOKEN);

    const missing = world({ changes: {} });
    await expect(exportCandidates(options, deps(missing).deps)).rejects.toThrow(
      `GET /api/changes/${CHANGE} answered 404 (the token must`,
    );

    const bad = world({ changes: { [CHANGE]: { change: null } } });
    await expect(exportCandidates(options, deps(bad).deps)).rejects.toThrow(/unexpected shape/);

    const badPage = world({ page: { marks: "x" } });
    await expect(exportCandidates(options, deps(badPage).deps)).rejects.toThrow(/unexpected shape/);
  });

  it("names two runs at the same commit apart", async () => {
    const w = world({
      marks: [
        { changeId: CHANGE, findingKey: "erun_1.1", verdict: "useful", at: "2026-12-10" },
        { changeId: CHANGE, findingKey: "erun_2.0", verdict: "wrong", at: "2026-12-10" },
      ],
    });
    (w.changes[CHANGE] as { evalRuns: unknown[] }).evalRuns.push({
      id: "erun_2",
      evaluatorType: "llm",
      issues: [WRONG],
      review: { toSha: SHA, baseSha: BASE, model: "m" },
    });
    const result = await exportCandidates(options, deps(w).deps);
    expect(result.candidates.map((c) => c.file)).toEqual([
      "chg-0123abcd4567-bbbbbbb.json",
      "chg-0123abcd4567-bbbbbbb-2.json",
    ]);
    const second = result.candidates[1]?.candidate as Candidate;
    expect(second.shouldPass).toBe(true);
    expect(second.expected).toEqual([]);
    expect(second.source.model).toBe("m");
    expect(validateCase(second)).toEqual([]);
  });
});

describe("buildCandidate", () => {
  const change = { id: CHANGE };
  const input = (
    issues: string[],
    findings: Map<number, { useful: number; wrong: number; notes: string[] }>,
  ) => ({
    name: "c",
    change,
    run: { id: "erun_1", evaluatorType: "llm", issues },
    findings,
    diff: DIFF,
    base: BASE,
    sha: SHA,
    today: "2026-12-17",
  });

  it("needs a file and line in the diff for a Useful finding, and keeps a Wrong one without", () => {
    const outside = "[major] src/elsewhere.ts:3 Bug: something (correctness, confidence 0.9)";
    const noLine = "[minor] src/a.ts Wording: unclear";
    const built = buildCandidate(
      input(
        [outside, noLine, outside],
        new Map([
          [0, { useful: 1, wrong: 0, notes: [] }],
          [1, { useful: 0, wrong: 2, notes: ["no", "no", ""] }],
          [2, { useful: 0, wrong: 1, notes: [] }],
        ]),
      ),
    );
    expect(built.skipped).toEqual([
      `${CHANGE} erun_1.0: a Useful finding needs a file and line in the diff`,
    ]);
    expect("candidate" in built && built.candidate.falseAlarms).toEqual([
      { file: "src/a.ts", summary: "Wording: unclear", why: "no" },
      { summary: "Bug: something" },
    ]);
    expect("candidate" in built && built.candidate.shouldPass).toBe(true);
    expect("candidate" in built && built.candidate.title).toBeUndefined();
  });

  it("refuses what the case schema would refuse", () => {
    const built = buildCandidate({
      ...input([USEFUL], new Map([[0, { useful: 1, wrong: 0, notes: [] }]])),
      diff: "not a diff\n+++ b/src/a.ts",
    });
    expect("reason" in built && built.reason).toMatch(/diff is not a unified git diff/);
  });

  it("skips a finding line it cannot read", () => {
    const built = buildCandidate(
      input(["[major] "], new Map([[0, { useful: 1, wrong: 0, notes: [] }]])),
    );
    expect(built.skipped).toEqual([`${CHANGE} erun_1.0: the run has no finding there`]);
    const odd = buildCandidate(
      input(["[major] x"], new Map([[0, { useful: 1, wrong: 0, notes: [] }]])),
    );
    expect(odd.skipped).toEqual([`${CHANGE} erun_1.0: the finding's text could not be read`]);
  });
});

describe("a Wrong finding repeated by a reviewer", () => {
  it("counts against precision and leaves recall as it was", () => {
    const findings = [
      { file: "src/a.ts", line: 12, text: USEFUL },
      { file: "src/a.ts", line: 11, text: WRONG },
    ];
    const expected = [
      {
        file: "src/a.ts",
        lines: [12, 12] as [number, number],
        category: "correctness",
        severity: "major" as const,
        summary: "Null dereference",
      },
    ];
    // The judge's list is expected, then false alarms; index 1 is the Wrong finding.
    const withRepeat = countPairs(expected, findings, [
      [0, 0],
      [1, 1],
    ]);
    const withoutRepeat = countPairs(expected, findings.slice(0, 1), [[0, 0]]);
    expect(withRepeat.falsePositives).toBe(1);
    expect(withoutRepeat.falsePositives).toBe(0);
    const recall = (s: Pick<CaseScore, "found" | "foundAnywhere">) => [s.found, s.foundAnywhere];
    expect(recall(withRepeat)).toEqual(recall(withoutRepeat));
  });
});

describe("arguments", () => {
  it("needs a project and an ISO date, and takes no token", () => {
    expect(parseArgs(["--", "--project", "@stratum/stratum", "--since=2026-12-01"])).toEqual({
      ok: true,
      value: options,
    });
    const full = parseArgs([
      "--project=@stratum/stratum",
      "--since",
      "2026-12-01",
      "--out",
      "tmp/c",
      "--stratum-url",
      "http://localhost:8787/",
      "--token-file",
      "/tmp/t",
    ]);
    expect(full).toEqual({
      ok: true,
      value: {
        ...options,
        out: "tmp/c",
        stratumUrl: "http://localhost:8787",
        tokenFile: "/tmp/t",
      },
    });
    const refused = (argv: string[]) => {
      const parsed = parseArgs(argv);
      return parsed.ok ? "" : parsed.message;
    };
    expect(refused(["--project", "@s/s", "--since", "2026-12-01", "--token", TOKEN])).toMatch(
      /not accepted/,
    );
    expect(refused(["--project", "@s/s", "--since", "2026-12-01", "--token", TOKEN])).not.toContain(
      TOKEN,
    );
    expect(refused(["--project", "@s/s"])).toMatch(/both required/);
    expect(refused(["--project", "stratum", "--since", "2026-12-01"])).toMatch(/@namespace/);
    expect(refused(["--project", "@s/s", "--since", "2026-02-30"])).toMatch(/YYYY-MM-DD/);
    expect(refused(["--project", "@s/s", "--since", "2026-12-01", "--what", "x"])).toMatch(
      /unknown option/,
    );
    expect(refused(["--project", "@s/s", "--since"])).toMatch(/needs a value/);
    expect(refused(["--project", "@s/s", "--project", "@s/t"])).toMatch(/twice/);
    expect(refused(["stray"])).toMatch(/unexpected argument/);
    expect(
      refused(["--project", "@s/s", "--since", "2026-12-01", "--stratum-url", "http://evil.test"]),
    ).toMatch(/https/);
  });

  it("takes only an instance's bare https address", () => {
    expect(stratumOrigin("https://staging.app.usestratum.dev")).toEqual({
      ok: true,
      value: "https://staging.app.usestratum.dev",
    });
    expect(stratumOrigin("http://127.0.0.1:8787")).toEqual({
      ok: true,
      value: "http://127.0.0.1:8787",
    });
    for (const bad of [
      "not a url",
      "ftp://x.test",
      "https://user:pw@x.test",
      "https://x.test/api",
      "https://x.test/?q=1",
      "https://x.test/#a",
    ]) {
      expect(stratumOrigin(bad).ok).toBe(false);
    }
  });

  it("knows a real date", () => {
    expect(isIsoDate("2026-12-01")).toBe(true);
    expect(isIsoDate("2026-12-1")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
  });
});

describe("scrubbing", () => {
  it("removes things that look like tokens or emails and keeps ordinary words", () => {
    const jwt = `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(8)}`;
    const text = [
      "Bearer abc.def",
      fakeCredential("ghp_", "0123456789abcdefABCDEF0123456789abcd"),
      "github_pat_ABCdef123456",
      "sk-live0123456789",
      jwt,
      "f".repeat(40),
      "Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0LzXc",
      "jo.doe+x@mail.example.org",
      "src/evaluation/review-findings.ts:1050 and MAX_FEEDBACK_LIST_LIMIT, see 3aeeb44",
    ].join(" | ");
    expect(scrubText(text)).toBe(
      [
        REMOVED,
        REMOVED,
        REMOVED,
        REMOVED,
        REMOVED,
        REMOVED,
        REMOVED,
        REMOVED,
        "src/evaluation/review-findings.ts:1050 and MAX_FEEDBACK_LIST_LIMIT, see 3aeeb44",
      ].join(" | "),
    );
  });
});

describe("reading findings and names", () => {
  it("reads a finding's severity, place, category and summary", () => {
    expect(parseFinding(WRONG)).toEqual({
      severity: "minor",
      file: "src/a.ts",
      line: 11,
      endLine: 12,
      category: "maintainability",
      summary: "Unused variable: `user` is never read",
    });
    expect(parseFinding("[nit] a.md:0 Typo")).toEqual({
      severity: "nit",
      file: "a.md",
      summary: "Typo",
    });
    expect(parseFinding("[nit] a.md:5-2 Typo")).toEqual({
      severity: "nit",
      file: "a.md",
      line: 5,
      summary: "Typo",
    });
    expect(parseFinding("plain text")).toBeNull();
  });

  it("makes a safe file name from any id", () => {
    expect(safeName("chg-../../ETC/passwd")).toBe("chg-etc-passwd");
    expect(safeName("///")).toBe("candidate");
    expect(safeName(`chg-${"a".repeat(70)}`)).toHaveLength(64);
    expect(safeName(`${"a".repeat(63)}-b`)).toBe("a".repeat(63));
  });
});
