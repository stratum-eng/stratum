import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  blocksForcePushes,
  type CheckDeps,
  type CheckReport,
  cronMatches,
  cronTimesIn,
  cutoverLogRows,
  exitCodeFor,
  FORCE_PUSH_RULESET,
  fnmatchRegExp,
  forcePushRuleset,
  formatReport,
  type GhRun,
  ghEnvironment,
  guardClauses,
  needsToken,
  type Options,
  PLACEHOLDER_PROJECT,
  PLACEHOLDER_REPO,
  type Point,
  PRODUCTION_PROJECT,
  PRODUCTION_REPO,
  PRODUCTION_URL,
  PROTECT_MAIN_BEFORE,
  parseArgs,
  parseCron,
  parseGhInclude,
  parseVariableList,
  parseWindow,
  REPO_VARIABLES_BEFORE,
  readToken,
  refPatternMatchesMain,
  resolveTarget,
  rulesetCoversMain,
  rulesetDifferences,
  runChecks,
  STAGING_URL,
  sameName,
  sameSet,
  scanWorkflowSecrets,
  scratchPolicyEntries,
  type Target,
  updateRulesetIds,
  workerCrons,
} from "../scripts/cutover-check";
import { fakeCredential } from "./helpers/fake-credential";

const TOKEN = fakeCredential("stratum_user_", "7".repeat(32));
const MAIN = "a".repeat(40);
const OLD = "b".repeat(40);
const APP_ID = 4242;
const CHANGE = "chg_0123abcd4567";
/** Where the operator kept step 1's saved files, for the rolled-back check's messages. */
const SAVED_DIR = "/home/operator/cutover";

// This working tree's own files: production's policy and today's workflows.
// fileURLToPath, not .pathname: a checkout path with a space stays a space.
const ROOT = fileURLToPath(new URL("../", import.meta.url).href);
function workingFile(path: string): string | undefined {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch {
    return undefined;
  }
}
const WORKFLOW_FILES = readdirSync(join(ROOT, ".github/workflows"))
  .filter((file) => /\.ya?ml$/.test(file))
  .sort()
  .map((file) => `.github/workflows/${file}`);
const POLICY = workingFile(".stratum/policy.yaml") as string;
const RUNBOOK_PATH = "docs/developer/forge-mode-cutover.md";
// The runbook's cutover log as a fixture: the real one gains rows as operators
// record runs, which must not break these tests.
const RUNBOOK_FIXTURE = [
  "# Forge mode cutover",
  "",
  "## Cutover log",
  "",
  "| Date | Run | Operator | Staging project and scratch repository | Result | Notes / issue |",
  "| --- | --- | --- | --- | --- | --- |",
  "",
  "## Gaps found while writing this",
  "",
].join("\n");
const BREAK_GLASS_PATH = "docs/runbooks/break-glass-self-hosting.md";
// The break-glass runbook as a fixture (SI-445): a status line until the first
// rehearsal, then its rehearsal log table.
const BREAK_GLASS_HEADER = [
  "| Date | Operator | Project | Fix commit | Result | Notes / issue |",
  "| --- | --- | --- | --- | --- | --- |",
].join("\n");
const BREAK_GLASS_STATUS =
  "> **Status: not yet rehearsed.** The [rehearsal log](#rehearsal-log) is empty.";
const BREAK_GLASS_ROW =
  "| 2026-12-19 | jordan | @scratch/break-glass | 0123abcd | Pass | step 2 wording fixed |";
function breakGlassRunbook(options: { status: boolean; rows: string[] }): string {
  return [
    "# Break-glass: when Stratum can't fix itself",
    "",
    ...(options.status ? [BREAK_GLASS_STATUS, ""] : []),
    "## Rehearsal log",
    "",
    "Add a row for each rehearsal.",
    "",
    BREAK_GLASS_HEADER,
    ...options.rows,
    "",
  ].join("\n");
}
/** The clock the checks read: Dec 23, 2026, noon UTC. */
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const DRILL_PATH = "/api/admin/restore/drill";
/** A drill reply with one pass `daysAgo` days before NOW. */
function drillReply(daysAgo: number | null, status = "passed", runsHere = true): Answer {
  const passes =
    daysAgo === null
      ? []
      : [
          {
            date: new Date(NOW - daysAgo * DAY_MS).toISOString(),
            runTs: "2026-12-21T04:00:00.000Z",
            status,
            repos: [
              {
                projectId: "restore-drill-fixture",
                path: "stratum.restore-drill-fixture",
                fixture: true,
                outcome: "verified",
                verificationOk: true,
                refsChecked: 4,
                mismatches: 0,
              },
            ],
            pinnedMissing: [],
          },
        ];
  return [200, { drill: { runsHere, schedule: "Mondays", passes } }];
}
interface Person {
  username: string;
  access?: "admin" | "write";
  self?: boolean;
  kind?: string;
  meetsSignInRules?: boolean;
  secondFactor?: string;
  missing?: string[];
}
/** The project's approvers reply (SI-445), with the org's rules. */
function approversReply(
  people: Person[],
  rules: Record<string, boolean> = {
    requireSecondFactor: true,
    requireSso: false,
    ipAllowlist: false,
  },
): Answer {
  return [
    200,
    {
      approvers: {
        rules,
        people: people.map((person) => ({
          access: "write",
          self: false,
          kind: "person",
          meetsSignInRules: true,
          secondFactor: "passkey",
          missing: [],
          ...person,
        })),
      },
    },
  ];
}
const OPERATOR: Person = { username: "jordan", access: "admin", self: true };
const MAINTAINER: Person = { username: "sam", access: "write" };

// ---------------------------------------------------------------------------
// A fake GitHub and Stratum
// ---------------------------------------------------------------------------

type Answer = [number, unknown];
interface World {
  github: Record<string, Answer>;
  stratum: Record<string, Answer>;
  files: Record<string, string | undefined>;
  workflowFiles: string[];
  /** Step 1's saved files, by name, for the rolled-back check (SI-446). */
  saved?: Record<string, string | undefined>;
}

function stagingTarget(): Target {
  const parsed = resolveTarget({
    point: "preflight",
    project: "@scratch/stratum-dry-run",
    repo: "acme-scratch/stratum-copy",
    stratumUrl: STAGING_URL,
    production: false,
  });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

function productionTarget(): Target {
  const parsed = resolveTarget({
    point: "preflight",
    project: PRODUCTION_PROJECT,
    repo: PRODUCTION_REPO,
    stratumUrl: PRODUCTION_URL,
    production: true,
  });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

function protectMain(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    name: "Protect Main",
    enforcement: "active",
    bypass_actors: [],
    current_user_can_bypass: "never",
    rules: [
      { type: "deletion" },
      { type: "pull_request" },
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [
            { context: "Lint", integration_id: 15368 },
            { context: "stratum/evaluation", integration_id: APP_ID },
          ],
        },
      },
    ],
    ...overrides,
  };
}

const PRODUCTION_CI_RUNS = `repos/${PRODUCTION_REPO}/actions/workflows/ci.yml/runs?branch=main&per_page=1`;
const PRODUCTION_CI_JOBS = `repos/${PRODUCTION_REPO}/actions/runs/31/jobs?per_page=100`;

/** A setup where every preflight check passes, for `target`. */
function world(target: Target): World {
  const repo = `repos/${target.owner}/${target.name}`;
  const project = `/api/projects/${target.namespace}/${target.slug}`;
  const run = { id: 9, head_sha: MAIN, status: "completed", conclusion: "success", event: "push" };
  return {
    github: {
      [`${repo}/rulesets?per_page=100`]: [200, [{ id: 1, name: "Protect Main" }]],
      [`${repo}/rulesets/1`]: [200, protectMain()],
      [`orgs/${target.owner}/installations?per_page=100`]: [404, { message: "Not Found" }],
      "user/installations?per_page=100": [
        200,
        {
          total_count: 1,
          installations: [
            {
              id: 77,
              app_id: APP_ID,
              account: { login: target.owner, type: "Organization" },
              repository_selection: "selected",
              permissions: {
                contents: "write",
                workflows: "write",
                pull_requests: "write",
                checks: "read",
                actions: "read",
                metadata: "read",
              },
              events: ["check_run", "push", "workflow_run"],
            },
          ],
        },
      ],
      "user/installations/77/repositories?per_page=100": [
        200,
        { repositories: [{ full_name: target.repo }] },
      ],
      [`${repo}/actions/workflows?per_page=100`]: [
        200,
        {
          workflows: [
            { name: "CI - Main Branch", path: ".github/workflows/ci.yml", state: "active" },
            {
              name: "Release Autopilot",
              path: ".github/workflows/release-autopilot.yml",
              state: "active",
            },
          ],
        },
      ],
      [`${repo}/actions/workflows/ci.yml/runs?branch=main&per_page=1`]: [
        200,
        { workflow_runs: [run] },
      ],
      [`${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=1`]: [
        200,
        { workflow_runs: [run] },
      ],
      [`${repo}/actions/runs/9/jobs?per_page=100`]: [
        200,
        {
          jobs: target.production
            ? [
                { name: "Test", conclusion: "success" },
                { name: "Deploy to Staging", conclusion: "success" },
                { name: "Deploy to Production", conclusion: "success" },
              ]
            : [
                { name: "Test", conclusion: "success" },
                { name: "Deploy to Staging", conclusion: "skipped" },
                { name: "Deploy to Production", conclusion: "skipped" },
              ],
        },
      ],
      [`${repo}/commits/main`]: [200, { sha: MAIN }],
      // The off switches the cutover window reads (SI-447): on until step 1.
      [`${repo}/actions/variables/RELEASE_AUTOPILOT`]: [
        200,
        { name: "RELEASE_AUTOPILOT", value: "on" },
      ],
      [`${repo}/actions/variables/WORKSHOP`]: [200, { name: "WORKSHOP", value: "on" }],
      // In a dry run, production's own CI - Main Branch run (the deploy box's).
      ...(target.production
        ? {}
        : {
            [PRODUCTION_CI_RUNS]: [
              200,
              {
                workflow_runs: [
                  { id: 31, head_sha: OLD, status: "completed", conclusion: "success" },
                ],
              },
            ],
            [PRODUCTION_CI_JOBS]: [
              200,
              {
                jobs: [
                  { name: "Test", conclusion: "success" },
                  { name: "Deploy to Staging", conclusion: "success" },
                  { name: "Deploy to Production", conclusion: "success" },
                ],
              },
            ],
          }),
    },
    stratum: {
      [`${project}/content?path=.stratum/policy.yaml`]: [
        200,
        { kind: "content", path: ".stratum/policy.yaml", value: POLICY },
      ],
      [`${project}/content?path=.stratum/ci.yaml`]: [200, { kind: "content", value: "steps: []" }],
      [`${project}/changes?status=accepted&limit=500`]: [
        200,
        {
          changes: [
            { id: "chg_other", title: "Something else", status: "accepted" },
            {
              id: "chg_retireci",
              title: "Remove .stratum/ci.yaml for the forge mode cutover (SI-292)",
              status: "accepted",
            },
          ],
        },
      ],
      [`${project}/merge-freeze`]: [200, { frozen: false, reason: null, frozenBy: null }],
      [`${project}/mirror`]: [200, { mirror: null }],
      [`${project}/approvers`]: approversReply([OPERATOR, MAINTAINER]),
      [DRILL_PATH]: drillReply(3),
      // The operator's own token (SI-448): a person's, read_write, a week left.
      "/api/users/me": [
        200,
        {
          id: "usr_jordan",
          username: "jordan",
          actingAs: "user",
          orgs: [{ slug: target.namespace.slice(1), role: "admin" }],
          credential: {
            kind: "api_token",
            scope: "read_write",
            expiresAt: new Date(NOW + 7 * DAY_MS).toISOString(),
            binding: "unbound",
          },
        },
      ],
      [`/api/orgs/${target.namespace.slice(1)}/security`]: [
        200,
        { requireSecondFactor: true, ipAllowlist: [], maxTokenLifetimeDays: null },
      ],
    },
    files: {
      ".stratum/policy.yaml": POLICY,
      [RUNBOOK_PATH]: RUNBOOK_FIXTURE,
      [BREAK_GLASS_PATH]: breakGlassRunbook({ status: false, rows: [BREAK_GLASS_ROW] }),
      ...Object.fromEntries(WORKFLOW_FILES.map((path) => [path, workingFile(path)])),
      // The Worker's crons and Dependabot's schedule (SI-447), read only.
      "wrangler.toml": workingFile("wrangler.toml"),
      ".github/dependabot.yml": workingFile(".github/dependabot.yml"),
    },
    workflowFiles: [...WORKFLOW_FILES],
  };
}

interface Calls {
  gh: string[][];
  fetch: Array<{ url: string; method: string; auth: string | null }>;
  unknown: string[];
}

function deps(w: World, calls: Calls, extra: Partial<CheckDeps> = {}): CheckDeps {
  return {
    gh: (args): GhRun => {
      calls.gh.push([...args]);
      const path = args[args.length - 1] as string;
      const answer = w.github[path];
      if (!answer) calls.unknown.push(`gh ${path}`);
      const [status, body] = answer ?? [404, { message: "Not Found" }];
      return {
        stdout: `HTTP/2.0 ${status} X\nContent-Type: application/json; charset=utf-8\n\n${JSON.stringify(body)}`,
        stderr: status >= 400 ? `gh: (HTTP ${status})` : "",
      };
    },
    fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      calls.fetch.push({ url, method: String(init.method), auth: headers.get("Authorization") });
      const path = url.replace(/^https:\/\/[^/]+/, "");
      const answer = w.stratum[path];
      if (!answer) calls.unknown.push(`stratum ${path}`);
      const [status, body] = answer ?? [404, { code: "NOT_FOUND", message: "Not found" }];
      return new Response(JSON.stringify(body), { status });
    },
    readWorkingFile: (path) => w.files[path],
    listWorkflowFiles: () => w.workflowFiles,
    readSavedFile: (name) => w.saved?.[name],
    savedDir: SAVED_DIR,
    token: TOKEN,
    now: () => NOW,
    ...extra,
  };
}

const WRITE_FLAGS = ["-X", "--method", "-f", "--raw-field", "-F", "--field", "--input"];

/** Run one point and check that nothing but reads went out. */
async function run(
  point: Point,
  target: Target,
  w: World,
  extra: Partial<CheckDeps> = {},
): Promise<{ report: CheckReport; calls: Calls; text: string }> {
  const calls: Calls = { gh: [], fetch: [], unknown: [] };
  const report = await runChecks(point, target, deps(w, calls, extra));
  for (const call of calls.fetch) expect(call.method).toBe("GET");
  for (const args of calls.gh) {
    expect(args.slice(0, 2)).toEqual(["api", "-i"]);
    expect(args).toHaveLength(3);
    for (const flag of WRITE_FLAGS) expect(args).not.toContain(flag);
    expect(args[2]).not.toMatch(/^-/);
  }
  const text = formatReport(target, point, report, TOKEN);
  expect(text).not.toContain(TOKEN);
  return { report, calls, text };
}

function failures(report: CheckReport): string[] {
  return report.results
    .filter((result) => result.status === "fail")
    .map((result) => `${result.check}: ${result.detail}`);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Arguments, the target and the token
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
  const base = [
    "preflight",
    "--project",
    "@scratch/stratum-dry-run",
    "--repo",
    "acme-scratch/stratum-copy",
    "--stratum-url",
    STAGING_URL,
  ];

  it("reads the checkpoint and options, with or without =", () => {
    const parsed = parseArgs(["--", ...base, "--token-file=/tmp/auth", "--change", CHANGE]);
    expect(parsed).toEqual({
      ok: true,
      value: {
        point: "preflight",
        project: "@scratch/stratum-dry-run",
        repo: "acme-scratch/stratum-copy",
        stratumUrl: STAGING_URL,
        production: false,
        tokenFile: "/tmp/auth",
        changeId: CHANGE,
      },
    });
  });

  it("refuses a token as an argument, in either form, without echoing it", () => {
    for (const args of [
      [...base, "--token", TOKEN],
      [...base, `--token=${TOKEN}`],
      [...base, "--stratum-token", TOKEN],
    ]) {
      const parsed = parseArgs(args);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.message).toMatch(/--token-file PATH or the STRATUM_TOKEN/);
        expect(parsed.message).not.toContain(TOKEN);
      }
    }
  });

  it.each([
    [["step-9", ...base.slice(1)], /unknown checkpoint/],
    [base.slice(1), /exactly one of/],
    [[...base, "extra"], /exactly one of/],
    [[...base, "--nope", "x"], /unknown option --nope/],
    [base.slice(0, 5), /all required/],
    [[...base, "--change", "not-a-change"], /change id/],
    [[...base, "--project", "@a/b"], /given twice/],
    [[...base, "--production=yes"], /takes no value/],
    [[...base, "--token-file"], /needs a value/],
  ])("refuses %j", (args, message) => {
    const parsed = parseArgs(args);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(message);
  });
});

describe("resolveTarget (the runbook's shell guard)", () => {
  const options = (overrides: Partial<Options>): Options => ({
    point: "preflight",
    project: "@scratch/stratum-dry-run",
    repo: "acme-scratch/stratum-copy",
    stratumUrl: STAGING_URL,
    production: false,
    ...overrides,
  });

  it("accepts a staging dry run and production with --production", () => {
    expect(resolveTarget(options({ stratumUrl: `${STAGING_URL}/` }))).toEqual({
      ok: true,
      value: {
        stratumUrl: STAGING_URL,
        project: "@scratch/stratum-dry-run",
        namespace: "@scratch",
        slug: "stratum-dry-run",
        repo: "acme-scratch/stratum-copy",
        owner: "acme-scratch",
        name: "stratum-copy",
        production: false,
      },
    });
    expect(productionTarget()).toMatchObject({ production: true, owner: "stratum-eng" });
  });

  it("reads production's repository in any case as production, in its own spelling", () => {
    const parsed = resolveTarget(
      options({
        project: PRODUCTION_PROJECT,
        repo: "Stratum-Eng/STRATUM",
        stratumUrl: PRODUCTION_URL,
        production: true,
      }),
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: { repo: PRODUCTION_REPO, owner: "stratum-eng", name: "stratum", production: true },
    });
    expect(sameName("Stratum-Eng/Stratum", PRODUCTION_REPO)).toBe(true);
    expect(sameName(undefined, PRODUCTION_REPO)).toBe(false);
  });

  it.each([
    [
      "production's names without --production",
      { project: PRODUCTION_PROJECT, repo: PRODUCTION_REPO, stratumUrl: PRODUCTION_URL },
      /pass --production/,
    ],
    [
      "--production with the staging URL",
      { project: PRODUCTION_PROJECT, repo: PRODUCTION_REPO, production: true },
      /production is https:\/\/app\.usestratum\.dev/,
    ],
    [
      "--production with a scratch project and repository",
      { stratumUrl: PRODUCTION_URL, production: true },
      /don't match/,
    ],
    ["staging with production's repository", { repo: PRODUCTION_REPO }, /must not use production/],
    [
      "staging with production's repository in other case",
      { repo: "Stratum-Eng/Stratum" },
      /must not use production/,
    ],
    [
      "staging with production's project in other case",
      { project: "@stratum/Stratum" },
      /must not use production/,
    ],
    [
      "staging with production's project",
      { project: PRODUCTION_PROJECT },
      /must not use production/,
    ],
    ["production's URL with scratch names", { stratumUrl: PRODUCTION_URL }, /is production/],
    ["another instance", { stratumUrl: "https://evil.example" }, /must be https/],
    ["the runbook's placeholder project", { project: PLACEHOLDER_PROJECT }, /placeholder/],
    ["the runbook's placeholder repository", { repo: PLACEHOLDER_REPO }, /placeholder/],
    [
      "the placeholder repository in other case",
      { repo: "Owner/Scratch-Repository" },
      /placeholder/,
    ],
    ["a repository with shell characters", { repo: "acme/x;rm -rf ~" }, /owner\/name/],
    ["a repository starting with a dash", { repo: "-X/POST" }, /owner\/name/],
    ["a repository named ..", { repo: "acme/.." }, /owner\/name/],
    ["a path-like repository", { repo: "acme/x/../y" }, /owner\/name/],
    ["a project without @", { project: "scratch/x" }, /@namespace\/slug/],
    ["a project with a query", { project: "@scratch/x?status=1" }, /@namespace\/slug/],
  ])("refuses %s", (_name, overrides, message) => {
    const parsed = resolveTarget(options(overrides as Partial<Options>));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(message);
  });
});

describe("readToken", () => {
  const file = (mode: number, content: string, isFile = true) => ({
    stat: () => ({ mode, isFile: () => isFile }),
    read: () => content,
  });

  it("refuses a token file others can read, and says why", () => {
    for (const mode of [0o100644, 0o100640, 0o100604]) {
      const read = readToken("/tmp/auth", {}, file(mode, TOKEN));
      expect(read.ok).toBe(false);
      if (!read.ok) {
        expect(read.message).toMatch(/other accounts on this machine can read the token/);
        expect(read.message).toMatch(/chmod 600/);
        expect(read.message).not.toContain(TOKEN);
      }
    }
  });

  it("reads a bare token or the runbook's curl header line from a 600 file", () => {
    expect(readToken("/tmp/a", {}, file(0o100600, `${TOKEN}\n`))).toEqual({
      ok: true,
      value: TOKEN,
    });
    const header = `header = "Authorization: Bearer ${TOKEN}"\n`;
    expect(readToken("/tmp/a", {}, file(0o100600, header))).toEqual({ ok: true, value: TOKEN });
  });

  it("prefers the file, falls back to STRATUM_TOKEN, and refuses neither", () => {
    expect(readToken(undefined, { STRATUM_TOKEN: TOKEN }, file(0o100600, ""))).toEqual({
      ok: true,
      value: TOKEN,
    });
    const none = readToken(undefined, {}, file(0o100600, ""));
    expect(none.ok).toBe(false);
  });

  it("refuses a directory, an unreadable file and text that is not one token", () => {
    expect(readToken("/tmp", {}, file(0o040700, "", false)).ok).toBe(false);
    const missing = {
      stat: () => {
        throw new Error("ENOENT");
      },
      read: () => "",
    };
    expect(readToken("/nope", {}, missing).ok).toBe(false);
    const twoLines = readToken("/tmp/a", {}, file(0o100600, `${TOKEN}\nsecond line`));
    expect(twoLines.ok).toBe(false);
    if (!twoLines.ok) expect(twoLines.message).not.toContain(TOKEN);
  });

  it("is only asked for when a point reads Stratum", () => {
    expect(needsToken("preflight")).toBe(true);
    expect(needsToken("step-0")).toBe(false);
    expect(needsToken("step-6")).toBe(false);
    expect(needsToken("step-7")).toBe(true);
  });
});

describe("ghEnvironment", () => {
  it("pins gh to github.com, keeps the rest of the environment and adds nothing else", () => {
    const env = { PATH: "/usr/bin", GH_HOST: "github.example.com", HOME: "/home/op" };
    const pinned = ghEnvironment(env);
    expect(pinned).toEqual({ PATH: "/usr/bin", GH_HOST: "github.com", HOME: "/home/op" });
    expect(env.GH_HOST).toBe("github.example.com");
    expect(Object.keys(ghEnvironment({ PATH: "/bin" })).sort()).toEqual(["GH_HOST", "PATH"]);
  });
});

describe("parseGhInclude", () => {
  it("reads the status and the JSON body", () => {
    expect(parseGhInclude('HTTP/2.0 404 Not Found\r\nA: b\r\n\r\n{"message":"Not Found"}')).toEqual(
      { status: 404, body: { message: "Not Found" } },
    );
    expect(parseGhInclude("HTTP/1.1 200 OK\n\nplain")).toEqual({ status: 200, body: "plain" });
    expect(parseGhInclude("gh: not logged in")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The workflow scan
// ---------------------------------------------------------------------------

describe("scanWorkflowSecrets", () => {
  it("passes today's workflows: every pull_request secret is guarded", () => {
    const files = WORKFLOW_FILES.map((path) => ({ path, text: workingFile(path) as string }));
    const { uses, errors } = scanWorkflowSecrets(files);
    expect(errors).toEqual([]);
    expect(uses.filter((use) => !use.guard)).toEqual([]);
    const docs = uses.find((use) => use.file.endsWith("docs.yml"));
    expect(docs?.secrets).toEqual(["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]);
    expect(docs?.guard).toMatch(/github\.event_name == 'push'/);
    const evalUse = uses.find((use) => use.file.endsWith("review-eval.yml"));
    expect(evalUse?.guard).toMatch(/!github\.event\.pull_request\.draft/);
    const review = uses.filter((use) => use.file.endsWith("claude-review.yml"));
    expect(review.length).toBeGreaterThan(0);
    for (const use of review) {
      expect(use.secrets).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
      expect(use.guard).toMatch(/workflow_dispatch|pull_request\.draft == false/);
    }
    // push-only and dispatch-only workflows are not listed
    expect(uses.some((use) => use.file.endsWith("ci.yml"))).toBe(false);
  });

  it("fails an unguarded step secret, a workflow env secret and secrets: inherit", () => {
    const text = `
on:
  pull_request:
env:
  SHARED: \${{ secrets.SHARED_KEY }}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        env:
          TOKEN: \${{ secrets['DEPLOY_TOKEN'] }}
          GH: \${{ secrets.GITHUB_TOKEN }}
        run: ./deploy
  call:
    uses: ./.github/workflows/reusable.yml
    secrets: inherit
`;
    const { uses } = scanWorkflowSecrets([{ path: "x.yml", text }]);
    expect(uses).toEqual([
      { file: "x.yml", where: "workflow env, job build", secrets: ["SHARED_KEY"] },
      { file: "x.yml", where: 'job build, step "Deploy"', secrets: ["DEPLOY_TOKEN"] },
      { file: "x.yml", where: "workflow env, job call", secrets: ["SHARED_KEY"] },
      { file: "x.yml", where: "job call", secrets: ["secrets: inherit"] },
    ]);
  });

  it("takes a step's guard, else its job's, and ignores workflows not on pull requests", () => {
    const guarded = `
on: [pull_request_target]
jobs:
  a:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    env:
      K: \${{ secrets.JOB_KEY }}
    steps:
      - run: echo \${{ secrets.STEP_KEY }}
      - name: Own guard
        if: github.event_name == 'workflow_dispatch'
        with:
          key: \${{ secrets.OTHER_KEY }}
`;
    const pushOnly = "on:\n  push:\njobs:\n  a:\n    steps:\n      - run: echo ${{ secrets.X }}\n";
    const { uses } = scanWorkflowSecrets([
      { path: "g.yml", text: guarded },
      { path: "p.yml", text: pushOnly },
    ]);
    expect(uses).toEqual([
      {
        file: "g.yml",
        where: "job a",
        secrets: ["JOB_KEY"],
        guard: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
        guardIn: "job",
      },
      {
        file: "g.yml",
        where: 'job a, step "#1"',
        secrets: ["STEP_KEY"],
        guard: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
        guardIn: "job",
      },
      {
        file: "g.yml",
        where: 'job a, step "Own guard"',
        secrets: ["OTHER_KEY"],
        guard: "github.event_name == 'workflow_dispatch'",
        guardIn: "step",
      },
    ]);
  });

  it("does not count a github.ref comparison alone as a guard", () => {
    // Under pull_request_target github.ref is the base branch, so a draft
    // pull request against main satisfies it.
    const text = `
on: [pull_request_target]
jobs:
  a:
    if: github.ref == 'refs/heads/main'
    steps:
      - run: echo \${{ secrets.KEY }}
`;
    const { uses } = scanWorkflowSecrets([{ path: "r.yml", text }]);
    expect(uses).toEqual([{ file: "r.yml", where: 'job a, step "#1"', secrets: ["KEY"] }]);
    expect(guardClauses("github.ref == 'refs/heads/main'")).toEqual([]);
  });

  it("picks out the clauses that make an if a guard", () => {
    expect(
      guardClauses(
        "github.repository == 'stratum-eng/stratum' && (github.event_name == 'workflow_dispatch' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft))",
      ),
    ).toEqual(["github.event_name == 'workflow_dispatch'", "!github.event.pull_request.draft"]);
  });

  it("does not count an if that keeps nothing off pull requests, and reports bad YAML", () => {
    const text = `
on: pull_request
jobs:
  a:
    if: github.actor != 'dependabot[bot]'
    steps:
      - run: echo \${{ secrets.KEY }}
`;
    const { uses, errors } = scanWorkflowSecrets([
      { path: "a.yml", text },
      { path: "b.yml", text: "on: [pull_request\n" },
    ]);
    expect(uses).toEqual([{ file: "a.yml", where: 'job a, step "#1"', secrets: ["KEY"] }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^b\.yml: /);
  });
});

// ---------------------------------------------------------------------------
// preflight
// ---------------------------------------------------------------------------

describe("preflight", () => {
  it("passes on a matching staging setup, reading only, and prints the scratch policy", async () => {
    const target = stagingTarget();
    const { report, calls, text } = await run("preflight", target, world(target));
    expect(failures(report)).toEqual([]);
    expect(exitCodeFor(report.results)).toBe(0);
    expect(calls.unknown).toEqual([]);
    expect(calls.fetch.length).toBeGreaterThan(0);
    for (const call of calls.fetch) expect(call.auth).toBe(`Bearer ${TOKEN}`);
    const pass = (check: string) =>
      report.results.find((result) => result.check === check && result.status === "pass");
    expect(pass("Protect Main ruleset")?.detail).toMatch(String(APP_ID));
    expect(pass("GitHub App permissions and events")).toBeDefined();
    expect(pass("Project policy github_checks and merge.requiredChecks")).toBeDefined();
    // A title is only a name, so the change it finds is left for a person to confirm.
    expect(
      report.results.find((result) => result.check === "Change removing .stratum/ci.yaml"),
    ).toMatchObject({ status: "by hand", detail: expect.stringContaining("chg_retireci") });
    expect(pass("pull_request workflows and deploy secrets")).toBeDefined();
    expect(pass("CI - Main Branch on main")).toBeDefined();
    expect(pass("Test job")).toBeDefined();
    expect(pass("Merge freeze")).toBeDefined();
    expect(pass("Push mirror")).toBeDefined();
    expect(pass("merge.requiredChecks")).toBeDefined();
    expect(
      report.results.filter((result) => result.check === "Secret on pull_request").length,
    ).toBeGreaterThan(0);
    // The whole if, for a person to read, then the clauses that matched.
    expect(text).toMatch(
      /claude-review\.yml, job review, step "Claude Code review": CLAUDE_CODE_OAUTH_TOKEN; confirm the guard in the job's if: .*github\.repository == 'stratum-eng\/stratum' && github\.event_name == 'pull_request' && .*github\.event\.pull_request\.head\.repo\.full_name == github\.repository \(guarding clauses: github\.event\.pull_request\.draft == false\)/,
    );
    // Each line names the runbook section it comes from.
    expect(text).toMatch(
      /^\[pass\] {4}Merge freeze: not frozen, merges are open \(runbook: Before you start\)$/m,
    );
    expect(text).toMatch(/^\[by hand\] Phase 2 go-ahead: /m);
    expect(text).toMatch(/^\[to do\] {3}Dry run in the cutover log: /m);
    expect(text).toMatch(/\d+ pass, 0 fail, \d+ to do, \d+ by hand/);
    // The scratch project's expected entries, from production's policy.
    expect(report.notes).toHaveLength(2);
    expect(report.notes[0]).toContain("type: github_checks");
    expect(report.notes[0]).toContain(".github/workflows/pr-checks.yml");
    expect(report.notes[0]).toMatch(/requiredChecks:\n\s+- Lint/);
    // Then the dry-run setup commands (SI-397), for this scratch repository and project.
    const setup = `npm run cutover:dry-run-setup -- --scratch-repo ${target.repo} --staging-app-id <staging App id> --project ${target.project}`;
    expect(report.notes[1]).toContain(`${setup}\n${setup} --apply`);
    expect(text).toContain(`${setup} --apply`);
  });

  type Mutation = [string, (w: World, repo: string, project: string) => void, RegExp];
  const mismatches: Mutation[] = [
    [
      "the project has no github_checks entry",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [
          200,
          { value: POLICY.replace("type: github_checks", "type: other_checks") },
        ];
      },
      /Project policy github_checks and merge\.requiredChecks: differs .*no github_checks entry/,
    ],
    [
      "the project requires other checks",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [
          200,
          {
            value: POLICY.replace(
              'requiredChecks: ["Lint", "Type Check", "Unit Tests", "Integration Tests"]',
              'requiredChecks: ["Lint"]',
            ),
          },
        ];
      },
      /merge\.requiredChecks: \["Lint"\], expected \[Lint, Type Check, Unit Tests, Integration Tests\]/,
    ],
    [
      "the project lists a required check twice instead of another",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [
          200,
          {
            value: POLICY.replace(
              'requiredChecks: ["Lint", "Type Check", "Unit Tests", "Integration Tests"]',
              'requiredChecks: ["Lint", "Lint", "Type Check", "Unit Tests"]',
            ),
          },
        ];
      },
      /merge\.requiredChecks: \["Lint","Lint","Type Check","Unit Tests"\], expected/,
    ],
    [
      "the project's github_checks entry has another deadlineMs",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [
          200,
          { value: POLICY.replace("deadlineMs: 3600000", "deadlineMs: 600000") },
        ];
      },
      /github_checks\.deadlineMs is 600000, expected 3600000/,
    ],
    [
      "the project's github_checks entry has no deadlineMs",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [
          200,
          { value: POLICY.replace("    deadlineMs: 3600000\n", "") },
        ];
      },
      /github_checks\.deadlineMs is absent, expected 3600000/,
    ],
    [
      "the mirror reply has no mirror object",
      (w, _r, p) => {
        w.stratum[`${p}/mirror`] = [200, { error: "something else" }];
      },
      /Push mirror: could not read the mirror state/,
    ],
    [
      "the mirror reply has no boolean enabled",
      (w, _r, p) => {
        w.stratum[`${p}/mirror`] = [200, { mirror: { enabled: "yes" } }];
      },
      /Push mirror: could not read the mirror state/,
    ],
    [
      "the project allows force merges",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [
          200,
          { value: POLICY.replace("allowForce: false", "allowForce: true") },
        ];
      },
      /merge\.allowForce: true, expected false/,
    ],
    [
      "the project's policy cannot be read",
      (w, _r, p) => {
        w.stratum[`${p}/content?path=.stratum/policy.yaml`] = [401, { message: "Unauthorized" }];
      },
      /could not read the project's \.stratum\/policy\.yaml: HTTP 401 Unauthorized \(is the sign-in or token right/,
    ],
    [
      "Protect Main names no App for stratum/evaluation",
      (w, r) => {
        w.github[`${r}/rulesets/1`] = [200, protectMain({ rules: [{ type: "deletion" }] })];
      },
      /Protect Main ruleset: its required stratum\/evaluation check names no integration_id/,
    ],
    [
      "there is no Protect Main ruleset",
      (w, r) => {
        w.github[`${r}/rulesets?per_page=100`] = [200, [{ id: 5, name: "Other" }]];
      },
      /Protect Main ruleset: no ruleset named Protect Main/,
    ],
    [
      "the App can only read workflows",
      (w) => {
        const answer = w.github["user/installations?per_page=100"] as Answer;
        const body = answer[1] as { installations: Array<{ permissions: Record<string, string> }> };
        (body.installations[0] as { permissions: Record<string, string> }).permissions.workflows =
          "read";
      },
      /App 4242 lacks Workflows: read and write/,
    ],
    [
      "the App does not receive Workflow run events",
      (w) => {
        const answer = w.github["user/installations?per_page=100"] as Answer;
        const body = answer[1] as { installations: Array<{ events: string[] }> };
        (body.installations[0] as { events: string[] }).events = ["check_run"];
      },
      /App 4242 lacks the Workflow run event/,
    ],
    [
      "the App is not installed on the repository",
      (w) => {
        w.github["user/installations/77/repositories?per_page=100"] = [200, { repositories: [] }];
      },
      /App 4242 lacks access to acme-scratch\/stratum-copy/,
    ],
    [
      "CI - Main Branch is disabled",
      (w, r) => {
        w.github[`${r}/actions/workflows?per_page=100`] = [
          200,
          { workflows: [{ name: "CI - Main Branch", state: "disabled_manually" }] },
        ];
      },
      /CI - Main Branch workflow: disabled_manually, expected active/,
    ],
    [
      "the latest CI run on main failed",
      (w, r) => {
        w.github[`${r}/actions/workflows/ci.yml/runs?branch=main&per_page=1`] = [
          200,
          {
            workflow_runs: [{ id: 9, head_sha: MAIN, status: "completed", conclusion: "failure" }],
          },
        ];
      },
      /CI - Main Branch on main: the latest run \(aaaaaaaaaaaa\) concluded failure/,
    ],
    [
      "the latest CI run on main is still running",
      (w, r) => {
        w.github[`${r}/actions/workflows/ci.yml/runs?branch=main&per_page=1`] = [
          200,
          { workflow_runs: [{ id: 9, head_sha: MAIN, status: "in_progress", conclusion: null }] },
        ];
      },
      /still in_progress; not a pass yet, run this again when it finishes/,
    ],
    [
      "merges are already frozen",
      (w, _r, p) => {
        w.stratum[`${p}/merge-freeze`] = [
          200,
          { frozen: true, frozenBy: "jordan", frozenAt: "2026-12-17T10:00:00Z" },
        ];
      },
      /Merge freeze: frozen by jordan at 2026-12-17T10:00:00Z; expected open/,
    ],
    [
      "the token cannot write the project",
      (w, _r, p) => {
        w.stratum[`${p}/merge-freeze`] = [403, { code: "FORBIDDEN", message: "No write access" }];
      },
      /Merge freeze: could not read the merge freeze \(it needs write access to the project\): HTTP 403 FORBIDDEN/,
    ],
    [
      "the mirror is already on",
      (w, _r, p) => {
        w.stratum[`${p}/mirror`] = [200, { mirror: { enabled: true, state: "ok" } }];
      },
      /Push mirror: already enabled/,
    ],
    [
      "no accepted change removes ci.yaml",
      (w, _r, p) => {
        w.stratum[`${p}/changes?status=accepted&limit=500`] = [200, { changes: [] }];
      },
      /Change removing \.stratum\/ci\.yaml: no accepted change whose title names ci\.yaml/,
    ],
    [
      "a pull_request workflow reads a secret with no guard",
      (w) => {
        w.workflowFiles.push(".github/workflows/leak.yml");
        w.files[".github/workflows/leak.yml"] =
          "on: pull_request\njobs:\n  a:\n    steps:\n      - name: Leak\n        run: echo ${{ secrets.CLOUDFLARE_API_TOKEN }}\n";
      },
      /Secret on pull_request: \.github\/workflows\/leak\.yml, job a, step "Leak": CLOUDFLARE_API_TOKEN with no if/,
    ],
  ];

  it.each(mismatches)("fails when %s", async (_name, mutate, message) => {
    const target = stagingTarget();
    const w = clone(world(target));
    mutate(
      w,
      `repos/${target.owner}/${target.name}`,
      `/api/projects/${target.namespace}/${target.slug}`,
    );
    const { report } = await run("preflight", target, w);
    const failed = failures(report);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.some((line) => message.test(line))).toBe(true);
    expect(exitCodeFor(report.results)).toBe(1);
  });

  it("passes when ci.yaml is already gone from the project", async () => {
    const target = stagingTarget();
    const w = world(target);
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/content?path=.stratum/ci.yaml`] = [
      404,
      { code: "NOT_FOUND" },
    ];
    const { report } = await run("preflight", target, w);
    expect(
      report.results.find((result) => result.check === "Change removing .stratum/ci.yaml"),
    ).toMatchObject({ status: "pass", detail: expect.stringMatching(/already/) });
  });

  it("passes deadlineMs when it is absent from both policies (SI-324)", async () => {
    const target = stagingTarget();
    const w = world(target);
    const noDeadline = POLICY.replace("    deadlineMs: 3600000\n", "");
    expect(noDeadline).not.toContain("deadlineMs");
    w.files[".stratum/policy.yaml"] = noDeadline;
    w.stratum[
      `/api/projects/${target.namespace}/${target.slug}/content?path=.stratum/policy.yaml`
    ] = [200, { value: noDeadline }];
    const { report } = await run("preflight", target, w);
    expect(failures(report)).toEqual([]);
    // Present in ours, absent in theirs, is a difference; the printed entry has it.
    w.files[".stratum/policy.yaml"] = POLICY;
    const differs = await run("preflight", target, w);
    expect(failures(differs.report)).toEqual([
      expect.stringMatching(/github_checks\.deadlineMs is absent, expected 3600000/),
    ]);
    expect(differs.report.notes[0]).toContain("deadlineMs: 3600000");
  });

  it("in a dry run, reads production's CI - Main Branch run with gh only (SI-324)", async () => {
    const target = stagingTarget();
    const check = `Production's CI - Main Branch on main (${PRODUCTION_REPO})`;
    const w = world(target);
    const ok = await run("preflight", target, w);
    expect(ok.report.results.find((r) => r.check === check)).toMatchObject({
      status: "pass",
      detail:
        "the latest run (bbbbbbbbbbbb) concluded success; Deploy to Staging success, Deploy to Production success",
      source: "Before you start",
    });
    // The by-hand note stays, after the line it points to.
    const checks = ok.report.results.map((r) => r.check);
    expect(checks.indexOf("Production deploys")).toBe(checks.indexOf(check) + 1);
    expect(ok.report.results.find((r) => r.check === "Production deploys")?.status).toBe("by hand");
    // Production's run went through gh, read-only; Stratum was only asked on staging.
    const ghPaths = ok.calls.gh.map((args) => args[2]);
    expect(ghPaths).toContain(PRODUCTION_CI_RUNS);
    expect(ghPaths).toContain(PRODUCTION_CI_JOBS);
    for (const call of ok.calls.fetch) {
      expect(call.url.startsWith(`${STAGING_URL}/`)).toBe(true);
      expect(call.url).not.toContain(PRODUCTION_REPO);
      expect(call.url).not.toContain(PRODUCTION_URL);
    }
    // A red, running or unreadable production run is for a person, not a dry-run failure.
    const cases: Array<[Answer, Answer | undefined, RegExp]> = [
      [
        [
          200,
          {
            workflow_runs: [{ id: 31, head_sha: OLD, status: "completed", conclusion: "failure" }],
          },
        ],
        undefined,
        /concluded failure; the deploy box is not ticked yet/,
      ],
      [
        [200, { workflow_runs: [{ id: 31, head_sha: OLD, status: "in_progress" }] }],
        undefined,
        /still in_progress/,
      ],
      [
        [403, { message: "Resource not accessible" }],
        undefined,
        /HTTP 403.*check it on stratum-eng\/stratum/,
      ],
      [
        w.github[PRODUCTION_CI_RUNS] as Answer,
        [
          200,
          {
            jobs: [
              { name: "Deploy to Staging", conclusion: "success" },
              { name: "Deploy to Production", conclusion: "skipped" },
            ],
          },
        ],
        /Deploy to Production skipped; the deploy box is not ticked yet/,
      ],
    ];
    for (const [runs, jobs, message] of cases) {
      const v = clone(world(target));
      v.github[PRODUCTION_CI_RUNS] = runs;
      if (jobs) v.github[PRODUCTION_CI_JOBS] = jobs;
      const { report } = await run("preflight", target, v);
      expect(failures(report)).toEqual([]);
      expect(report.results.find((r) => r.check === check)).toMatchObject({
        status: "by hand",
        detail: expect.stringMatching(message),
      });
    }
  });

  it("in production, does not read production's run a second time as a dry-run line", async () => {
    const target = productionTarget();
    const w = world(target);
    w.files[RUNBOOK_PATH] = RUNBOOK_FIXTURE.replace(
      "| --- | --- | --- | --- | --- | --- |",
      "| --- | --- | --- | --- | --- | --- |\n| 2026-12-18 | Dry run | jordan | @scratch/x, acme/y | Pass | |",
    );
    const { report } = await run("preflight", target, w);
    expect(report.results.some((r) => r.check.startsWith("Production's CI"))).toBe(false);
    expect(report.results.some((r) => r.check === "Production deploys")).toBe(false);
  });

  it("fails, rather than stopping, when this working tree's policy does not parse", async () => {
    const target = stagingTarget();
    const w = world(target);
    w.files[".stratum/policy.yaml"] = "merge: [unclosed";
    const { report } = await run("preflight", target, w);
    expect(
      report.results.find(
        (result) => result.check === "Project policy github_checks and merge.requiredChecks",
      ),
    ).toMatchObject({ status: "fail", detail: expect.stringContaining("does not parse") });
  });

  it("leaves the App to a person when gh cannot see its installation", async () => {
    const target = stagingTarget();
    const w = world(target);
    w.github["user/installations?per_page=100"] = [403, { message: "Resource not accessible" }];
    const { report, calls } = await run("preflight", target, w);
    expect(
      report.results.find((result) => result.check === "GitHub App permissions and events"),
    ).toMatchObject({
      status: "by hand",
      detail: expect.stringMatching(
        /orgs\/acme-scratch\/installations: HTTP 404.*user\/installations: HTTP 403 .*settings page/,
      ),
    });
    expect(calls.gh.map((args) => args[2])).toContain(
      "orgs/acme-scratch/installations?per_page=100",
    );
  });

  it("does not take the App's installation on another account", async () => {
    const target = stagingTarget();
    const w = world(target);
    const answer = w.github["user/installations?per_page=100"] as Answer;
    const body = answer[1] as { installations: Array<{ account: { login: string } }> };
    (body.installations[0] as { account: { login: string } }).account.login = "someone-else";
    const { report } = await run("preflight", target, w);
    expect(
      report.results.find((result) => result.check === "GitHub App permissions and events"),
    ).toMatchObject({
      status: "by hand",
      detail: expect.stringContaining(
        "user/installations lists no installation of App 4242 on acme-scratch",
      ),
    });
    // The owner's login in another case is the same account.
    (body.installations[0] as { account: { login: string } }).account.login = "ACME-Scratch";
    const again = await run("preflight", target, w);
    expect(
      again.report.results.find((result) => result.check === "GitHub App permissions and events")
        ?.status,
    ).toBe("pass");
  });

  it("reads the App from the organization's installations when it can", async () => {
    const target = stagingTarget();
    const w = world(target);
    w.github["orgs/acme-scratch/installations?per_page=100"] = w.github[
      "user/installations?per_page=100"
    ] as Answer;
    w.github["user/installations?per_page=100"] = [500, { message: "should not be read" }];
    const { report, calls } = await run("preflight", target, w);
    expect(
      report.results.find((result) => result.check === "GitHub App permissions and events")?.status,
    ).toBe("pass");
    expect(calls.gh.map((args) => args[2])).not.toContain("user/installations?per_page=100");
  });

  it("in production, checks the deploy jobs and wants a passed dry run in the log", async () => {
    const target = productionTarget();
    const w = world(target);
    const first = await run("preflight", target, w);
    expect(first.report.notes).toEqual([]);
    expect(failures(first.report)).toEqual([
      "Dry run in the cutover log: no dry-run row with a pass result in this working tree's runbook",
    ]);
    expect(first.report.results.find((r) => r.check === "Deploy to Production job")?.status).toBe(
      "pass",
    );
    const runbook = (w.files[RUNBOOK_PATH] as string).replace(
      /(\| --- \| --- \| --- \| --- \| --- \| --- \|)\n/,
      "$1\n| 2026-12-20 | Dry run | Jordan | @scratch/stratum-dry-run, acme-scratch/stratum-copy | Pass | SI-318 |\n",
    );
    w.files[RUNBOOK_PATH] = runbook;
    const second = await run("preflight", target, w);
    expect(failures(second.report)).toEqual([]);
    expect(
      second.report.results.find((r) => r.check === "Dry run in the cutover log")?.detail,
    ).toBe("passed on 2026-12-20 with @scratch/stratum-dry-run, acme-scratch/stratum-copy");
  });

  it("fails production when a deploy job was skipped", async () => {
    const target = productionTarget();
    const w = world(target);
    w.github[`repos/${target.owner}/${target.name}/actions/runs/9/jobs?per_page=100`] = [
      200,
      {
        jobs: [
          { name: "Deploy to Staging", conclusion: "success" },
          { name: "Deploy to Production", conclusion: "skipped" },
        ],
      },
    ];
    const { report } = await run("preflight", target, w);
    expect(failures(report)).toContain("Deploy to Production job: concluded skipped");
  });
});

describe("preflight: second maintainer, restore drill and break-glass rehearsal (SI-445)", () => {
  const result = (report: CheckReport, check: string) =>
    report.results.find((r) => r.check === check);
  const approversPath = (target: Target) =>
    `/api/projects/${target.namespace}/${target.slug}/approvers`;

  it("passes a second maintainer who meets the org's sign-in rules, by username", async () => {
    for (const target of [stagingTarget(), productionTarget()]) {
      const { report, calls } = await run("preflight", target, world(target));
      expect(result(report, "Second maintainer")).toMatchObject({
        status: "pass",
        detail: expect.stringContaining("@sam"),
        source: "Who must be present",
      });
      expect(result(report, "Second maintainer")?.detail).not.toContain("@jordan");
      // Read from the instance being checked, with the token, by GET only.
      const read = calls.fetch.find((call) => call.url.endsWith(approversPath(target)));
      expect(read).toMatchObject({ method: "GET", auth: `Bearer ${TOKEN}` });
      expect(read?.url.startsWith(target.stratumUrl)).toBe(true);
    }
  });

  it("names every maintainer who can approve, and the org's network rule", async () => {
    const target = productionTarget();
    const w = world(target);
    w.stratum[approversPath(target)] = approversReply(
      [OPERATOR, MAINTAINER, { username: "ana", access: "admin", secondFactor: "single sign-on" }],
      { requireSecondFactor: true, requireSso: true, ipAllowlist: true },
    );
    const { report } = await run("preflight", target, w);
    const line = result(report, "Second maintainer");
    expect(line?.status).toBe("pass");
    expect(line?.detail).toMatch(/@sam/);
    expect(line?.detail).toMatch(/@ana/);
    expect(line?.detail).toMatch(/allowed networks/);
  });

  type Case = [string, Answer, RegExp];
  const failing: Case[] = [
    ["only the operator", approversReply([OPERATOR]), /no one but you \(@jordan\)/],
    [
      "only an agent",
      approversReply([OPERATOR, { username: "release-bot", kind: "agent" }]),
      /no one but you \(@jordan\).*an agent cannot approve: @release-bot/,
    ],
    [
      "a maintainer without the second factor the org requires",
      approversReply([
        OPERATOR,
        {
          username: "sam",
          meetsSignInRules: false,
          secondFactor: "none",
          missing: ["a passkey (the org requires a second factor)"],
        },
      ]),
      /@sam lacks a passkey \(the org requires a second factor\)/,
    ],
    [
      "a maintainer the reply does not say meets the rules",
      approversReply([OPERATOR, { username: "sam", meetsSignInRules: undefined }]),
      /@sam lacks/,
    ],
    [
      "an unreadable list",
      [403, { code: "FORBIDDEN", message: "Project access denied" }],
      /could not read the project's maintainers: HTTP 403/,
    ],
  ];
  it.each(failing)("fails with %s", async (_name, answer, message) => {
    for (const target of [stagingTarget(), productionTarget()]) {
      const w = world(target);
      w.stratum[approversPath(target)] = answer;
      const { report } = await run("preflight", target, w);
      expect(result(report, "Second maintainer")).toMatchObject({
        status: "fail",
        detail: expect.stringMatching(message),
      });
    }
  });

  it("leaves the second maintainer by hand when no one listed can approve and the list is cut short", async () => {
    const target = productionTarget();
    const w = world(target);
    const reply = approversReply([OPERATOR]);
    (reply[1] as { approvers: Record<string, unknown> }).approvers.truncated = true;
    w.stratum[approversPath(target)] = reply;
    const { report } = await run("preflight", target, w);
    expect(result(report, "Second maintainer")).toMatchObject({
      status: "by hand",
      detail: expect.stringMatching(/the list is cut short/),
    });
  });

  it("passes production's restore drill box on a pass 3 days old, with its date", async () => {
    const target = productionTarget();
    const { report, calls } = await run("preflight", target, world(target));
    expect(result(report, "Restore drill")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("2026-12-20"),
    });
    const read = calls.fetch.find((call) => call.url === `${PRODUCTION_URL}${DRILL_PATH}`);
    expect(read).toMatchObject({ method: "GET", auth: `Bearer ${TOKEN}` });
  });

  it("fails production's restore drill box on a pass 20 days old, or none", async () => {
    const target = productionTarget();
    const cases: Array<[Answer, RegExp]> = [
      [drillReply(20), /last pass 2026-12-03/],
      [drillReply(2, "failed"), /last pass none/],
      [drillReply(null), /last pass none/],
      // Dated tomorrow: a pass that hasn't happened yet.
      [drillReply(-1), /dated 2026-12-24.*after now: check the instance's clock/],
    ];
    for (const [answer, message] of cases) {
      const w = world(target);
      w.stratum[DRILL_PATH] = answer;
      const { report } = await run("preflight", target, w);
      expect(result(report, "Restore drill")).toMatchObject({
        status: "fail",
        detail: expect.stringMatching(message),
      });
    }
  });

  it("leaves the drill box by hand where it can't be read, never a pass", async () => {
    const target = productionTarget();
    const cases: Array<[Answer, RegExp]> = [
      // Drills run on staging only: production keeps none.
      [drillReply(null, "passed", false), /drills run on staging only/],
      [[403, { error: "Administrator access required" }], /HTTP 403/],
    ];
    for (const [answer, message] of cases) {
      const w = world(target);
      w.stratum[DRILL_PATH] = answer;
      const { report } = await run("preflight", target, w);
      expect(result(report, "Restore drill")).toMatchObject({
        status: "by hand",
        detail: expect.stringMatching(message),
      });
    }
  });

  it("keeps the drill box informational in a dry run", async () => {
    const target = stagingTarget();
    const recent = await run("preflight", target, world(target));
    expect(result(recent.report, "Restore drill")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("2026-12-20"),
    });
    const w = world(target);
    w.stratum[DRILL_PATH] = drillReply(20);
    const { report } = await run("preflight", target, w);
    expect(failures(report)).toEqual([]);
    expect(result(report, "Restore drill")).toMatchObject({
      status: "by hand",
      detail: expect.stringMatching(/last pass 2026-12-03/),
    });
  });

  it("passes the break-glass box on a rehearsal row, and fails an empty log", async () => {
    const target = productionTarget();
    const { report } = await run("preflight", target, world(target));
    expect(result(report, "Break-glass rehearsal")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("2026-12-19"),
    });
    const cases: Array<[string | undefined, RegExp]> = [
      [breakGlassRunbook({ status: true, rows: [] }), /no row in its rehearsal log/],
      [breakGlassRunbook({ status: false, rows: [] }), /no row in its rehearsal log/],
      [
        breakGlassRunbook({ status: true, rows: [BREAK_GLASS_ROW] }),
        /still says it is not yet rehearsed/,
      ],
      [undefined, /no docs\/runbooks\/break-glass-self-hosting\.md/],
    ];
    for (const [file, message] of cases) {
      const w = world(target);
      w.files[BREAK_GLASS_PATH] = file;
      const { report: failed } = await run("preflight", target, w);
      expect(result(failed, "Break-glass rehearsal")).toMatchObject({
        status: "fail",
        detail: expect.stringMatching(message),
      });
    }
  });

  it("keeps the break-glass box informational in a dry run", async () => {
    const target = stagingTarget();
    const w = world(target);
    w.files[BREAK_GLASS_PATH] = breakGlassRunbook({ status: true, rows: [] });
    const { report } = await run("preflight", target, w);
    expect(failures(report)).toEqual([]);
    expect(result(report, "Break-glass rehearsal")).toMatchObject({
      status: "by hand",
      detail: expect.stringMatching(/no row in its rehearsal log/),
    });
  });

  it("reads this checkout's real break-glass runbook", async () => {
    const text = workingFile(BREAK_GLASS_PATH) as string;
    expect(text).toContain("## Rehearsal log");
    expect(text).toContain("| Date | Operator | Project | Fix commit | Result | Notes / issue |");
  });
});

describe("the cutover log", () => {
  it("has a column for the staging project and scratch repository", () => {
    // The real runbook: its table header only, since its rows change as runs are recorded.
    const runbook = workingFile(RUNBOOK_PATH) as string;
    expect(runbook).toMatch(
      /\| Date \| Run \| Operator \| Staging project and scratch repository \| Result \| Notes \/ issue \|/,
    );
    expect(runbook).toContain("npm run cutover:check -- preflight");
    expect(cutoverLogRows(RUNBOOK_FIXTURE)).toEqual([]);
  });

  it("reads rows by heading", () => {
    const text =
      "# x\n\n## Cutover log\n\n| Date | Run | Result |\n| --- | --- | --- |\n| d | Dry run | Pass |\n\n## Next\n| a | b |\n";
    expect(cutoverLogRows(text)).toEqual([{ Date: "d", Run: "Dry run", Result: "Pass" }]);
    expect(cutoverLogRows("no log")).toEqual([]);
  });
});

describe("scratchPolicyEntries", () => {
  it("derives the github_checks entry and requiredChecks from production's policy", () => {
    const text = scratchPolicyEntries(POLICY);
    expect(text).toContain("type: github_checks");
    for (const job of [
      "Lint",
      "Type Check",
      "Unit Tests",
      "Integration Tests",
      "Dependency audit",
      "Secret scan",
    ]) {
      expect(text).toContain(job);
    }
    expect(text).not.toContain("type: llm");
    expect(text).toMatch(/^merge:\n {2}requiredChecks:/m);
  });
});

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

function stepWorld(target: Target): World {
  const w = world(target);
  const repo = `repos/${target.owner}/${target.name}`;
  const project = `/api/projects/${target.namespace}/${target.slug}`;
  Object.assign(w.github, {
    [repo]: [200, { full_name: target.repo, private: true }],
    [`${repo}/contents/.stratum/ci.yaml?ref=main`]: [404, { message: "Not Found" }],
    [`${repo}/rules/branches/main`]: [
      200,
      ["deletion", "non_fast_forward", "pull_request", "required_status_checks", "update"].map(
        (type) => ({
          type,
          ruleset_source_type: "Repository",
          ruleset_source: target.repo,
          ruleset_id: type === "non_fast_forward" ? 2 : 1,
        }),
      ),
    ],
    [`${repo}/pulls?state=open&per_page=100`]: [200, []],
    [`${repo}/actions/variables/RELEASE_AUTOPILOT`]: [
      200,
      { name: "RELEASE_AUTOPILOT", value: "off" },
    ],
    [`${repo}/actions/variables/WORKSHOP`]: [200, { name: "WORKSHOP", value: "off" }],
    [`${repo}/rulesets?per_page=100`]: [
      200,
      [
        { id: 1, name: "Protect Main" },
        { id: 2, name: FORCE_PUSH_RULESET },
      ],
    ],
    [`${repo}/rulesets/2`]: [
      200,
      {
        id: 2,
        target: "branch",
        enforcement: "active",
        bypass_actors: [],
        conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
        rules: [{ type: "non_fast_forward" }],
      },
    ],
    [`${repo}/pulls?state=open&head=${target.owner}:stratum/checks/${CHANGE}&per_page=100`]: [
      200,
      [],
    ],
    [`${repo}/git/ref/heads/stratum/checks/${CHANGE}`]: [404, { message: "Not Found" }],
  });
  Object.assign(w.stratum, {
    [`${project}/changes?status=promoted&limit=500`]: [200, { changes: [] }],
    [`${project}/sync/status`]: [
      200,
      { lastSyncStatus: "success", lastSyncedCommit: MAIN, commitsBehind: 0, hasUpdates: false },
    ],
    [`${project}/branches`]: [
      200,
      {
        branches: [
          { name: "dev", oid: OLD },
          { name: "main", oid: MAIN },
        ],
      },
    ],
    [`${project}/content?path=.stratum/ci.yaml`]: [404, { code: "NOT_FOUND" }],
    [`${project}/mirror`]: [
      200,
      {
        mirror: {
          repo: target.repo,
          enabled: true,
          state: "ok",
          pending: false,
          lastPushedSha: MAIN,
          lastError: null,
          acceptPullRequests: true,
          requireContributorAgreement: true,
        },
      },
    ],
    [`${project}/deployments?limit=5`]: [200, { deployments: [] }],
    [`/api/changes/${CHANGE}/checks`]: [
      200,
      {
        checks: ["Lint", "Type Check", "Unit Tests", "Integration Tests", "Secret scan"].map(
          (name) => ({ name, status: "passed" }),
        ),
      },
    ],
    "/api/health/simple": [200, { deployed: { commit: MAIN } }],
  });
  return w;
}

describe("step checks", () => {
  it("step-0: 404 passes, 200 fails, anything else says nothing about the file", async () => {
    const target = stagingTarget();
    const path = `repos/${target.owner}/${target.name}/contents/.stratum/ci.yaml?ref=main`;
    const w = stepWorld(target);
    const gone = await run("step-0", target, w, { token: undefined });
    expect(gone.report.results).toEqual([
      {
        status: "pass",
        check: "GitHub main has no .stratum/ci.yaml",
        detail: "404 Not Found",
        source: "Step 0 Check",
      },
    ]);
    expect(gone.calls.fetch).toEqual([]);
    w.github[path] = [200, { name: "ci.yaml" }];
    expect(failures((await run("step-0", target, w)).report)[0]).toMatch(
      /200: the file is still there/,
    );
    w.github[path] = [403, { message: "Forbidden" }];
    expect(failures((await run("step-0", target, w)).report)[0]).toMatch(
      /HTTP 403 Forbidden.*says nothing about the file/,
    );
  });

  it("step-0: a 404 on the file proves nothing when the repository can't be read", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    w.github[`repos/${target.owner}/${target.name}`] = [404, { message: "Not Found" }];
    const { report, calls } = await run("step-0", target, w, { token: undefined });
    expect(failures(report)).toEqual([
      expect.stringMatching(
        /^GitHub main has no \.stratum\/ci\.yaml: can't read the repository, so a missing file proves nothing: could not read acme-scratch\/stratum-copy: HTTP 404/,
      ),
    ]);
    expect(calls.gh.map((args) => args[2])).not.toContain(
      `repos/${target.owner}/${target.name}/contents/.stratum/ci.yaml?ref=main`,
    );
  });

  it("step-0: says so when gh gives no HTTP answer", async () => {
    const target = stagingTarget();
    const calls: Calls = { gh: [], fetch: [], unknown: [] };
    const d = deps(stepWorld(target), calls);
    d.gh = (args) => {
      calls.gh.push([...args]);
      return { stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login\n" };
    };
    const report = await runChecks("step-0", target, d);
    expect(failures(report)[0]).toMatch(/gh gave no HTTP answer: To get started/);
  });

  it("step-1: passes once main is locked, variables are off and merges are frozen", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/merge-freeze`] = [
      200,
      { frozen: true, frozenBy: "jordan", frozenAt: "2026-12-20T15:00:00Z" },
    ];
    expect(failures((await run("step-1", target, w)).report)).toEqual([]);
    w.github[`${repo}/actions/variables/WORKSHOP`] = [200, { value: "on" }];
    w.github[`${repo}/actions/variables/RELEASE_AUTOPILOT`] = [404, { message: "Not Found" }];
    w.github[`${repo}/rulesets/1`] = [200, protectMain({ current_user_can_bypass: "always" })];
    w.github[`${repo}/pulls?state=open&per_page=100`] = [200, [{ number: 12 }]];
    const { report } = await run("step-1", target, w);
    expect(failures(report)).toEqual([
      'Protect Main bypass: 0 bypass actors, current_user_can_bypass "always"; expected none and "never"',
      "Variable RELEASE_AUTOPILOT: not set; step 1 sets it to off",
      'Variable WORKSHOP: "on", expected "off"',
    ]);
    expect(report.results.find((r) => r.check === "Open pull requests")).toMatchObject({
      status: "by hand",
      detail: expect.stringContaining("#12"),
    });
  });

  it("steps 1 and 4: checks the bypass list of the ruleset that carries update (SI-324)", async () => {
    const target = stagingTarget();
    const repo = `repos/${target.owner}/${target.name}`;
    const lockPath = `${repo}/rulesets/5?includes_parents=true`;
    const lockRules = (ids: Array<number | undefined>) =>
      [
        { type: "deletion", ruleset_id: 1 },
        { type: "pull_request", ruleset_id: 1 },
        { type: "required_status_checks", ruleset_id: 1 },
        { type: "non_fast_forward", ruleset_id: 2 },
        ...ids.map((id) =>
          id === undefined ? { type: "update" } : { type: "update", ruleset_id: id },
        ),
      ] as unknown[];
    const lockRuleset = (overrides: Record<string, unknown> = {}) => ({
      id: 5,
      name: "Lock main",
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      current_user_can_bypass: "never",
      rules: [{ type: "update" }],
      ...overrides,
    });
    const frozen = (w: World) => {
      w.stratum[`/api/projects/${target.namespace}/${target.slug}/merge-freeze`] = [
        200,
        { frozen: true },
      ];
    };
    const line = (report: CheckReport) =>
      report.results.find((r) => r.check === 'Bypass on ruleset 5 "Lock main"');

    // Carried by Protect Main only: no second read, no extra line.
    const plain = stepWorld(target);
    frozen(plain);
    const one = await run("step-1", target, plain);
    expect(failures(one.report)).toEqual([]);
    expect(
      one.calls.gh.map((args) => args[2]).some((path) => path?.includes("includes_parents")),
    ).toBe(false);
    expect(one.report.results.some((r) => r.check.startsWith("Bypass on"))).toBe(false);

    // Step 1: carried by another ruleset, whose list is empty and "never": pass.
    const w = stepWorld(target);
    frozen(w);
    w.github[`${repo}/rules/branches/main`] = [200, lockRules([5])];
    w.github[lockPath] = [200, lockRuleset()];
    const ok = await run("step-1", target, w);
    expect(failures(ok.report)).toEqual([]);
    expect(ok.calls.unknown).toEqual([]);
    expect(line(ok.report)).toMatchObject({
      status: "pass",
      detail:
        'it carries the update rule, not Protect Main: 0 bypass actors, current_user_can_bypass "never"',
      source: "Step 1 Check",
    });
    // A bypass actor on it is a fail, though Protect Main's own list is empty.
    w.github[lockPath] = [
      200,
      lockRuleset({
        bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
        current_user_can_bypass: "always",
      }),
    ];
    expect(failures((await run("step-1", target, w)).report)).toEqual([
      'Bypass on ruleset 5 "Lock main": it carries the update rule, not Protect Main: 1 bypass actors, current_user_can_bypass "always"; expected none and "never"',
    ]);
    // No bypass_actors in the reply: by hand, as for Protect Main.
    const { bypass_actors: _unseen, ...unseen } = lockRuleset();
    w.github[lockPath] = [200, unseen];
    const hidden = await run("step-1", target, w);
    expect(failures(hidden.report)).toEqual([]);
    expect(line(hidden.report)).toMatchObject({
      status: "by hand",
      detail: expect.stringContaining("no bypass_actors list"),
    });
    // Unreadable: a fail that names the ruleset.
    w.github[lockPath] = [404, { message: "Not Found" }];
    expect(failures((await run("step-1", target, w)).report)).toEqual([
      expect.stringMatching(
        /^Bypass on ruleset 5: it carries the update rule; could not read ruleset 5: HTTP 404/,
      ),
    ]);
    // An update rule with no ruleset_id: by hand.
    w.github[`${repo}/rules/branches/main`] = [200, lockRules([undefined])];
    const unnamed = await run("step-1", target, w);
    expect(failures(unnamed.report)).toEqual([]);
    expect(
      unnamed.report.results.find((r) => r.check === "Bypass on the update ruleset"),
    ).toMatchObject({ status: "by hand", detail: expect.stringContaining("no ruleset_id") });

    // Step 4: the other ruleset must let only the App through, like Protect Main.
    const four = stepWorld(target);
    four.github[`${repo}/rulesets/1`] = [
      200,
      protectMain({
        bypass_actors: [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }],
      }),
    ];
    four.github[`${repo}/rules/branches/main`] = [200, lockRules([1, 5, 5])];
    four.github[lockPath] = [200, lockRuleset()];
    const missingApp = await run("step-4", target, four, { token: undefined });
    expect(failures(missingApp.report)).toEqual([
      `Bypass on ruleset 5 "Lock main": it carries the update rule, not Protect Main: [], current_user_can_bypass "never"; expected only App ${APP_ID} (Integration, always) and "never"`,
    ]);
    // Read once, though two of its rules came back.
    expect(missingApp.calls.gh.filter((args) => args[2] === lockPath)).toHaveLength(1);
    four.github[lockPath] = [
      200,
      lockRuleset({
        bypass_actors: [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }],
      }),
    ];
    const appOnly = await run("step-4", target, four, { token: undefined });
    expect(failures(appOnly.report)).toEqual([]);
    expect(line(appOnly.report)).toMatchObject({
      status: "pass",
      detail: `it carries the update rule, not Protect Main: only App ${APP_ID}, always; "never" for you`,
    });
  });

  it("lists the rulesets that carry update, once each", () => {
    expect(
      updateRulesetIds([
        { type: "update", ruleset_id: 1 },
        { type: "update", ruleset_id: 7 },
        { type: "update", ruleset_id: 1 },
        { type: "deletion", ruleset_id: 9 },
      ]),
    ).toEqual({ ids: [1, 7], unattributed: false });
    expect(updateRulesetIds([{ type: "update", ruleset_id: "1" }, { type: "update" }])).toEqual({
      ids: [],
      unattributed: true,
    });
    expect(updateRulesetIds([{ type: "update", ruleset_id: -3 }])).toEqual({
      ids: [],
      unattributed: true,
    });
    expect(updateRulesetIds({ message: "Not Found" })).toEqual({ ids: [], unattributed: false });
  });

  it("step-2: passes when the three commits agree, and fails when they don't", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const ok = await run("step-2", target, w);
    expect(failures(ok.report)).toEqual([]);
    expect(ok.report.results.at(-1)?.detail).toMatch(/write it down/);
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/sync/status`] = [
      200,
      { lastSyncStatus: "failed", lastSyncedCommit: OLD, commitsBehind: 2, hasUpdates: true },
    ];
    const { report } = await run("step-2", target, w);
    expect(failures(report)).toEqual([
      'lastSyncStatus: "failed"',
      "commitsBehind: 2",
      "hasUpdates: true; sync again until false",
      "Same main commit: GitHub aaaaaaaaaaaa, Stratum aaaaaaaaaaaa, lastSyncedCommit bbbbbbbbbbbb",
    ]);
  });

  it("step-3: checks the merge block, the github_checks entry and ci.yaml", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const ok = await run("step-3", target, w);
    expect(failures(ok.report)).toEqual([]);
    expect(ok.report.results.find((r) => r.check === "stratum policy check")?.status).toBe(
      "by hand",
    );
    const project = `/api/projects/${target.namespace}/${target.slug}`;
    w.stratum[`${project}/content?path=.stratum/policy.yaml`] = [
      200,
      {
        value: POLICY.replace('      - "Secret scan"\n', "").replace(
          "requiredApprovals: 1",
          "requiredApprovals: 0",
        ),
      },
    ];
    w.stratum[`${project}/content?path=.stratum/ci.yaml`] = [200, { value: "steps: []" }];
    const { report } = await run("step-3", target, w);
    expect(failures(report)).toEqual([
      "merge.requiredApprovals: 0, expected 1",
      expect.stringMatching(
        /^github_checks entry: checks are \[Lint, Type Check, Unit Tests, Integration Tests, Dependency audit\]/,
      ),
      "Stratum main has no .stratum/ci.yaml: the file is still there: step 0 is not done",
    ]);
  });

  it("step-4: passes with only the App as bypass and a force-push ruleset", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.github[`${repo}/rulesets/1`] = [
      200,
      protectMain({
        bypass_actors: [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }],
      }),
    ];
    const ok = await run("step-4", target, w, { token: undefined });
    expect(failures(ok.report)).toEqual([]);
    expect(ok.calls.fetch).toEqual([]);
    w.github[`${repo}/rulesets/1`] = [
      200,
      protectMain({
        bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
      }),
    ];
    w.github[`${repo}/rulesets?per_page=100`] = [200, [{ id: 1, name: "Protect Main" }]];
    w.github[`${repo}/rules/branches/main`] = [200, [{ type: "update" }]];
    const { report } = await run("step-4", target, w);
    expect(failures(report).map((line) => line.split(":")[0])).toEqual([
      "Rules on main",
      "Protect Main bypass",
      "Block force pushes on main ruleset",
    ]);
  });

  it("step-4: fails a force-push ruleset that does not apply to main", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.github[`${repo}/rulesets/2`] = [
      200,
      {
        id: 2,
        target: "branch",
        enforcement: "active",
        bypass_actors: [],
        conditions: { ref_name: { include: ["refs/heads/release"], exclude: [] } },
        rules: [{ type: "non_fast_forward" }],
      },
    ];
    const { report } = await run("step-4", target, w);
    expect(
      report.results.find((result) => result.check === "Block force pushes on main ruleset"),
    ).toMatchObject({ status: "fail", detail: expect.stringContaining("does not apply to main") });
  });

  it("step-4: force pushes blocked only inside Protect Main fail, pointing to the runbook (SI-400)", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const app = [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }];
    const withForce = (rules: unknown[]) => [...rules, { type: "non_fast_forward" }];
    // The layout the issue describes: the App bypass on a Protect Main that holds the block.
    const inside = protectMain({ bypass_actors: app });
    inside.rules = withForce(inside.rules as unknown[]);
    w.github[`${repo}/rulesets/1`] = [200, inside];
    w.github[`${repo}/rulesets?per_page=100`] = [200, [{ id: 1, name: "Protect Main" }]];
    w.github[`${repo}/rules/branches/main`] = [
      200,
      ["deletion", "non_fast_forward", "pull_request", "required_status_checks", "update"].map(
        (type) => ({ type, ruleset_id: 1 }),
      ),
    ];
    const only = await run("step-4", target, w, { token: undefined });
    expect(failures(only.report)).toEqual([
      expect.stringMatching(
        /^Block force pushes on main ruleset: not found: force pushes are blocked only inside Protect Main, where the App's bypass covers them\..*docs\/developer\/forge-mode-cutover\.md, step 4, items 2 and 3/,
      ),
      expect.stringMatching(
        /^Protect Main has no force-push rule: Protect Main carries non_fast_forward.*docs\/developer\/forge-mode-cutover\.md, step 4, item 3/,
      ),
    ]);
    expect(
      only.report.results.find((r) => r.check === "Block force pushes on main ruleset"),
    ).toMatchObject({ source: "Step 4, item 2" });
    expect(exitCodeFor(only.report.results)).toBe(1);

    // The separate ruleset alone is not enough while Protect Main still holds the rule.
    const both = stepWorld(target);
    both.github[`${repo}/rulesets/1`] = [200, inside];
    expect(failures((await run("step-4", target, both, { token: undefined })).report)).toEqual([
      expect.stringMatching(/^Protect Main has no force-push rule: /),
    ]);

    // A separate, empty-bypass force-push ruleset and a Protect Main without the rule pass.
    const split = stepWorld(target);
    split.github[`${repo}/rulesets/1`] = [200, protectMain({ bypass_actors: app })];
    split.github[`${repo}/rulesets/2`] = [200, { id: 2, ...forcePushRuleset() }];
    const ok = await run("step-4", target, split, { token: undefined });
    expect(failures(ok.report)).toEqual([]);
    expect(
      ok.report.results.filter(
        (r) =>
          r.check === "Block force pushes on main ruleset" ||
          r.check === "Protect Main has no force-push rule",
      ),
    ).toEqual([
      expect.objectContaining({
        status: "pass",
        detail: "active on main, non_fast_forward, no bypass",
      }),
      expect.objectContaining({ status: "pass" }),
    ]);

    // The separate ruleset with any bypass actor fails.
    split.github[`${repo}/rulesets/2`] = [
      200,
      { id: 2, ...forcePushRuleset(), bypass_actors: app },
    ];
    expect(failures((await run("step-4", target, split, { token: undefined })).report)).toEqual([
      expect.stringMatching(/^Block force pushes on main ruleset: .*1 bypass actors/),
    ]);
  });

  it("step-4: with no force-push rule anywhere, says to create the ruleset (SI-400)", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.github[`${repo}/rulesets/1`] = [
      200,
      protectMain({
        bypass_actors: [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }],
      }),
    ];
    w.github[`${repo}/rulesets?per_page=100`] = [200, [{ id: 1, name: "Protect Main" }]];
    const { report } = await run("step-4", target, w, { token: undefined });
    expect(
      report.results.find((r) => r.check === "Block force pushes on main ruleset"),
    ).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("step 4, item 2"),
    });
  });

  it("the force-push ruleset blocks only force pushes, on main, with no bypass", () => {
    const body = forcePushRuleset();
    expect(body).toMatchObject({
      name: FORCE_PUSH_RULESET,
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      rules: [{ type: "non_fast_forward" }],
    });
    expect(rulesetCoversMain(body)).toBe(true);
    expect(blocksForcePushes(body)).toBe(true);
    expect(blocksForcePushes(protectMain())).toBe(false);
  });

  it("steps 1 and 4: a ruleset reply without bypass_actors is by hand, not a pass", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const { bypass_actors: _shown, ...unseen } = protectMain();
    w.github[`${repo}/rulesets/1`] = [200, unseen];
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/merge-freeze`] = [
      200,
      { frozen: true },
    ];
    const one = await run("step-1", target, w);
    expect(failures(one.report)).toEqual([]);
    expect(one.report.results.find((r) => r.check === "Protect Main bypass")).toMatchObject({
      status: "by hand",
      detail: expect.stringContaining("no bypass_actors list"),
    });
    const { bypass_actors: _forceShown, ...forcePush } = (
      w.github[`${repo}/rulesets/2`] as Answer
    )[1] as Record<string, unknown>;
    w.github[`${repo}/rulesets/2`] = [200, forcePush];
    const four = await run("step-4", target, w);
    expect(failures(four.report)).toEqual([]);
    for (const check of ["Protect Main bypass", "Block force pushes on main ruleset"]) {
      expect(four.report.results.find((r) => r.check === check)).toMatchObject({
        status: "by hand",
        detail: expect.stringContaining("no bypass_actors list"),
      });
    }
    // An unseen list doesn't hide the rest: a ruleset off main still fails.
    forcePush.conditions = { ref_name: { include: ["refs/heads/release"], exclude: [] } };
    const off = await run("step-4", target, w);
    expect(failures(off.report)).toEqual([
      expect.stringMatching(
        /^Block force pushes on main ruleset: .*bypass actors not shown, does not apply to main$/,
      ),
    ]);
  });

  it("reads a ruleset as covering main only when its conditions include main and don't exclude it", () => {
    const ruleset = (include: string[], exclude: string[] = [], target = "branch") => ({
      target,
      conditions: { ref_name: { include, exclude } },
    });
    expect(rulesetCoversMain(ruleset(["~DEFAULT_BRANCH"]))).toBe(true);
    expect(rulesetCoversMain(ruleset(["~ALL"]))).toBe(true);
    expect(rulesetCoversMain(ruleset(["refs/heads/main"]))).toBe(true);
    expect(rulesetCoversMain(ruleset(["refs/heads/release"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/heads/main"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["~DEFAULT_BRANCH"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], [], "tag"))).toBe(false);
    expect(rulesetCoversMain({})).toBe(false);
    // Patterns, as GitHub reads them.
    expect(rulesetCoversMain(ruleset(["refs/heads/*"]))).toBe(true);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/heads/*"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/heads/ma?n"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/**"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["~ALL"]))).toBe(false);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/heads/release/*"]))).toBe(true);
  });

  it("matches ref patterns against refs/heads/main", () => {
    expect(refPatternMatchesMain("refs/heads/main")).toBe(true);
    expect(refPatternMatchesMain("refs/heads/m*")).toBe(true);
    expect(refPatternMatchesMain("refs/*/main")).toBe(true);
    expect(refPatternMatchesMain("refs/**")).toBe(true);
    expect(refPatternMatchesMain("refs/heads/main2")).toBe(false);
    expect(refPatternMatchesMain("refs/*")).toBe(false);
    expect(refPatternMatchesMain("refs/heads/ma.n")).toBe(false);
    expect(refPatternMatchesMain(7)).toBe(false);
  });

  it("reads ** then a slash as zero or more directories, and character classes (SI-323)", () => {
    expect(refPatternMatchesMain("refs/heads/**/main")).toBe(true);
    expect(refPatternMatchesMain("refs/**/main")).toBe(true);
    expect(refPatternMatchesMain("**/main")).toBe(true);
    expect(refPatternMatchesMain("refs/**/heads/main")).toBe(true);
    expect(refPatternMatchesMain("refs/heads/**/release")).toBe(false);
    expect(refPatternMatchesMain("refs/heads/[m]ain")).toBe(true);
    expect(refPatternMatchesMain("refs/heads/[a-z]ain")).toBe(true);
    expect(refPatternMatchesMain("refs/heads/[!m]ain")).toBe(false);
    expect(refPatternMatchesMain("refs/heads/[^m]ain")).toBe(false);
    expect(refPatternMatchesMain("refs/heads/[!a-l]ain")).toBe(true);
    expect(refPatternMatchesMain("refs/heads/[xyz]ain")).toBe(false);
    expect(refPatternMatchesMain("refs/heads[/]main")).toBe(false);
    // No closing bracket: a literal "[".
    expect(refPatternMatchesMain("refs/heads/[main")).toBe(false);
    expect(fnmatchRegExp("refs/heads/[main")?.test("refs/heads/[main")).toBe(true);
    expect(fnmatchRegExp("a+b(c)")?.test("a+b(c)")).toBe(true);
    expect(rulesetCoversMain({ conditions: { ref_name: { include: ["refs/**/main"] } } })).toBe(
      true,
    );
    expect(
      rulesetCoversMain({
        conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/[m]ain"] } },
      }),
    ).toBe(false);
  });

  it("reads a malformed character range as unknown, never a throw (SI-324)", () => {
    expect(() => fnmatchRegExp("refs/heads/[z-a]ain")).not.toThrow();
    expect(fnmatchRegExp("refs/heads/[z-a]ain")).toBeUndefined();
    expect(refPatternMatchesMain("refs/heads/[z-a]ain")).toBeUndefined();
    const ruleset = (include: string[], exclude: string[] = []) => ({
      target: "branch",
      conditions: { ref_name: { include, exclude } },
    });
    expect(rulesetCoversMain(ruleset(["refs/heads/[z-a]ain"]))).toBeUndefined();
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/heads/[z-a]ain"]))).toBeUndefined();
    // A clear answer elsewhere still decides.
    expect(rulesetCoversMain(ruleset(["refs/heads/[z-a]ain", "~DEFAULT_BRANCH"]))).toBe(true);
    expect(rulesetCoversMain(ruleset(["~ALL"], ["refs/heads/[z-a]ain", "refs/heads/main"]))).toBe(
      false,
    );
    expect(rulesetCoversMain(ruleset(["refs/heads/release", "refs/heads/[z-a]"]))).toBeUndefined();
  });

  it("step-4: a malformed ref pattern on the force-push ruleset is by hand (SI-324)", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.github[`${repo}/rulesets/1`] = [
      200,
      protectMain({
        bypass_actors: [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }],
      }),
    ];
    const force = (w.github[`${repo}/rulesets/2`] as Answer)[1] as Record<string, unknown>;
    force.conditions = { ref_name: { include: ["~ALL"], exclude: ["refs/heads/[z-a]"] } };
    const { report } = await run("step-4", target, w, { token: undefined });
    expect(failures(report)).toEqual([]);
    expect(report.results.some((r) => r.check === "Check run")).toBe(false);
    expect(
      report.results.find((r) => r.check === "Block force pushes on main ruleset"),
    ).toMatchObject({
      status: "by hand",
      detail: expect.stringContaining("[z-a]"),
    });
    // Still a fail when something else is wrong with it.
    force.enforcement = "disabled";
    expect(failures((await run("step-4", target, w)).report)).toEqual([
      expect.stringMatching(/^Block force pushes on main ruleset: .*a ref pattern can't be read$/),
    ]);
  });

  it("compares lists as sets, with a duplicate counting as a difference", () => {
    expect(sameSet(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameSet([], [])).toBe(true);
    expect(sameSet(["a", "a", "b"], ["a", "b", "c"])).toBe(false);
    expect(sameSet(["a", "b", "c"], ["a", "a", "b"])).toBe(false);
    expect(sameSet(["a", "b"], ["a", "b", "b"])).toBe(false);
    expect(sameSet(["a"], ["b"])).toBe(false);
  });

  it("step-5: the mirror is on, ok and level with both mains; the sync refusal is by hand", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const ok = await run("step-5", target, w);
    expect(failures(ok.report)).toEqual([]);
    expect(ok.report.results.find((r) => r.check === "Sync is refused")?.status).toBe("by hand");
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/mirror`] = [
      200,
      {
        mirror: {
          repo: "someone/else",
          enabled: true,
          state: "diverged",
          pending: true,
          lastPushedSha: OLD,
          lastError: "GitHub main moved",
          acceptPullRequests: false,
          requireContributorAgreement: true,
        },
      },
    ];
    const { report } = await run("step-5", target, w);
    expect(failures(report)).toEqual([
      'Mirror repository: "someone/else", expected acme-scratch/stratum-copy',
      'Mirror state: "diverged"; lastError: GitHub main moved',
      "Mirror pending: true",
      "lastPushedSha: bbbbbbbbbbbb; GitHub main aaaaaaaaaaaa, Stratum main aaaaaaaaaaaa",
      "acceptPullRequests: false",
    ]);
  });

  it("step-5: fails when the mirror reply can't be read as a mirror state", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/mirror`] = [200, {}];
    expect(failures((await run("step-5", target, w)).report)).toEqual([
      "Push mirror: could not read the mirror state: the reply has no mirror object with a boolean enabled",
    ]);
  });

  it("step-5: fails when no mirror is configured", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/mirror`] = [200, { mirror: null }];
    expect(failures((await run("step-5", target, w)).report)).toEqual([
      "Push mirror: not configured",
    ]);
  });

  it("step-6: CI and Release Autopilot stay active, with RELEASE_AUTOPILOT off", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const ok = await run("step-6", target, w, { token: undefined });
    expect(failures(ok.report)).toEqual([]);
    expect(ok.report.results.find((r) => r.check === "Release Autopilot workflow")).toMatchObject({
      status: "pass",
      detail: "active",
    });
    expect(ok.report.results.find((r) => r.check === "Variable RELEASE_AUTOPILOT")).toMatchObject({
      status: "pass",
      detail: "off",
    });
    w.github[`${repo}/actions/workflows?per_page=100`] = [
      200,
      {
        workflows: [
          { name: "CI - Main Branch", state: "active" },
          { name: "Release Autopilot", state: "disabled_manually" },
        ],
      },
    ];
    w.github[`${repo}/actions/variables/RELEASE_AUTOPILOT`] = [
      200,
      { name: "RELEASE_AUTOPILOT", value: "on" },
    ];
    expect(failures((await run("step-6", target, w)).report)).toEqual([
      "Release Autopilot workflow: disabled_manually, expected active",
      'Variable RELEASE_AUTOPILOT: "on", expected "off"',
    ]);
  });

  it("step-7 on staging: mirror pushed, CI ran its Test job, checks pull request closed", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const ok = await run("step-7", target, w, { changeId: CHANGE });
    expect(failures(ok.report)).toEqual([]);
    expect(ok.calls.unknown).toEqual([]);
    expect(ok.report.results.find((r) => r.check === "Deployed commit")?.status).toBe("by hand");
    expect(ok.calls.fetch.some((call) => call.url.endsWith("/api/health/simple"))).toBe(false);
    const without = await run("step-7", target, w);
    expect(
      without.report.results.find((r) => r.check === "Checks pull request closed")?.status,
    ).toBe("to do");
  });

  it("step-7: the checks branch must be gone, not only its pull request (SI-324)", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const ref = `${repo}/git/ref/heads/stratum/checks/${CHANGE}`;
    const branchLine = (report: CheckReport) =>
      report.results.find((r) => r.check === "Checks branch deleted");
    const gone = await run("step-7", target, w, { changeId: CHANGE });
    expect(gone.calls.gh.map((args) => args[2])).toContain(ref);
    expect(branchLine(gone.report)).toMatchObject({
      status: "pass",
      detail: `stratum/checks/${CHANGE} is gone (404)`,
      source: "Step 7 Check",
    });
    w.github[ref] = [200, { ref: `refs/heads/stratum/checks/${CHANGE}`, object: { sha: OLD } }];
    expect(failures((await run("step-7", target, w, { changeId: CHANGE })).report)).toEqual([
      `Checks branch deleted: stratum/checks/${CHANGE} is still on ${target.repo} (Stratum deletes it with the pull request, within five minutes of the merge)`,
    ]);
    w.github[ref] = [403, { message: "Forbidden" }];
    const forbidden = await run("step-7", target, w, { changeId: CHANGE });
    expect(failures(forbidden.report)).toEqual([]);
    expect(branchLine(forbidden.report)).toMatchObject({
      status: "by hand",
      detail: expect.stringMatching(/HTTP 403 Forbidden.*check the branch list/),
    });
    // A 404 proves nothing when GitHub won't answer for the repository's main either.
    w.github[ref] = [404, { message: "Not Found" }];
    w.github[`${repo}/commits/main`] = [404, { message: "Not Found" }];
    const blind = await run("step-7", target, w, { changeId: CHANGE });
    expect(branchLine(blind.report)).toMatchObject({
      status: "by hand",
      detail: expect.stringContaining("proves nothing"),
    });
  });

  it("step-7: refuses a change id of the wrong shape before building any path", async () => {
    const target = stagingTarget();
    const bad = "chg_../../orgs/x";
    const { report, calls } = await run("step-7", target, stepWorld(target), { changeId: bad });
    expect(report.results.find((r) => r.check === "Checks pull request closed")).toMatchObject({
      status: "fail",
      detail: "the change id is not one like chg_0123abcd",
    });
    for (const args of calls.gh) expect(args[2]).not.toContain("chg_");
    for (const call of calls.fetch) expect(call.url).not.toContain("chg_");
    expect(report.results.some((r) => r.check === "Checks branch deleted")).toBe(false);
  });

  it("step-7 in production: production must report the merged commit", async () => {
    const target = productionTarget();
    const w = stepWorld(target);
    const ok = await run("step-7", target, w, { changeId: CHANGE });
    expect(failures(ok.report)).toEqual([]);
    const health = ok.calls.fetch.find(
      (call) => call.url === `${PRODUCTION_URL}/api/health/simple`,
    );
    expect(health?.auth).toBeNull();
    w.stratum["/api/health/simple"] = [200, { deployed: { commit: OLD } }];
    w.github[
      `repos/${target.owner}/${target.name}/pulls?state=open&head=${target.owner}:stratum/checks/${CHANGE}&per_page=100`
    ] = [200, [{ number: 950 }]];
    w.stratum[`/api/changes/${CHANGE}/checks`] = [
      200,
      { checks: [{ name: "Lint", status: "queued" }] },
    ];
    const { report } = await run("step-7", target, w, { changeId: CHANGE });
    expect(failures(report)).toEqual([
      "Production runs the merged commit: deployed.commit bbbbbbbbbbbb, GitHub main aaaaaaaaaaaa",
      "Checks pull request closed: still open: #950 (closes within five minutes of the merge)",
      "Check Lint: queued",
      "Check Type Check: not on the change",
      "Check Unit Tests: not on the change",
      "Check Integration Tests: not on the change",
    ]);
  });

  it("never prints the token, even when a reply echoes it", async () => {
    const target = stagingTarget();
    const w = stepWorld(target);
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/sync/status`] = [
      401,
      { message: `bad token ${TOKEN}` },
    ];
    const { text } = await run("step-2", target, w);
    expect(text).toContain("bad token [redacted]");
  });

  it("reports a network failure as a fail, not a crash", async () => {
    const target = stagingTarget();
    const calls: Calls = { gh: [], fetch: [], unknown: [] };
    const d = deps(stepWorld(target), calls);
    d.fetch = async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    };
    const report = await runChecks("step-2", target, d);
    expect(failures(report)[0]).toMatch(/request failed: getaddrinfo ENOTFOUND/);
  });
});

// ---------------------------------------------------------------------------
// rolled-back: the whole cutover's rollback left the project in layer mode (SI-446)
// ---------------------------------------------------------------------------

describe("rolled-back (SI-446)", () => {
  const SAVED_VARIABLES = [
    "RELEASE_AUTOPILOT\ton\t2026-12-01T10:00:00Z",
    "WORKSHOP\ton\t2026-12-02T10:00:00Z",
    "CVE_SCAN\ton\t2026-11-30T10:00:00Z",
    "",
  ].join("\n");
  const LIVE_VARIABLES = [
    { name: "CVE_SCAN", value: "on" },
    { name: "RELEASE_AUTOPILOT", value: "on" },
    { name: "WORKSHOP", value: "on" },
  ];

  /** The state a complete rollback leaves, with step 1's saved files beside it. */
  function rolledBackWorld(target: Target): World {
    const w = stepWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const project = `/api/projects/${target.namespace}/${target.slug}`;
    w.stratum[`${project}/mirror`] = [
      200,
      {
        mirror: {
          repo: target.repo,
          enabled: false,
          state: "ok",
          pending: false,
          lastPushedSha: MAIN,
          acceptPullRequests: true,
          requireContributorAgreement: true,
        },
      },
    ];
    w.stratum[`${project}/changes?status=external&limit=500`] = [200, { changes: [] }];
    w.github[`${repo}/actions/variables?per_page=30&page=1`] = [
      200,
      { total_count: LIVE_VARIABLES.length, variables: LIVE_VARIABLES },
    ];
    // What `gh api repos/$REPO/rulesets/$RULESET_ID > protect-main-before.json`
    // kept: GitHub's whole answer, links and all.
    const saved = {
      ...protectMain(),
      source_type: "Repository",
      source: target.repo,
      _links: { self: { href: `https://api.github.com/${repo}/rulesets/1` } },
    };
    w.saved = {
      [PROTECT_MAIN_BEFORE]: `${JSON.stringify(saved, null, 2)}\n`,
      [REPO_VARIABLES_BEFORE]: SAVED_VARIABLES,
    };
    return w;
  }

  it("needs the token and takes --saved-dir, which no other point takes", () => {
    expect(needsToken("rolled-back")).toBe(true);
    const base = [
      "--project",
      "@scratch/stratum-dry-run",
      "--repo",
      "acme-scratch/stratum-copy",
      "--stratum-url",
      STAGING_URL,
    ];
    expect(parseArgs(["rolled-back", ...base, "--saved-dir", "/home/operator/cutover"])).toEqual({
      ok: true,
      value: expect.objectContaining({ point: "rolled-back", savedDir: "/home/operator/cutover" }),
    });
    const refused = parseArgs(["step-1", ...base, "--saved-dir", "/tmp"]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toMatch(/--saved-dir is only for rolled-back/);
  });

  it("passes a complete rollback, reading only, in a dry run and in production", async () => {
    for (const target of [stagingTarget(), productionTarget()]) {
      const { report, calls, text } = await run("rolled-back", target, rolledBackWorld(target));
      expect(failures(report)).toEqual([]);
      expect(calls.unknown).toEqual([]);
      expect(exitCodeFor(report.results)).toBe(0);
      const status = (check: string) => report.results.find((r) => r.check === check)?.status;
      for (const check of [
        "Push mirror disabled",
        "Mirror's last push",
        "Merge freeze",
        "Protect Main matches protect-main-before.json",
        "Block force pushes on main ruleset",
        "Variable RELEASE_AUTOPILOT",
        "Variable WORKSHOP",
        "Other repository variables",
        "CI - Main Branch workflow",
        "Release Autopilot workflow",
        "Sync hasUpdates",
        "External changes",
      ]) {
        expect(status(check), check).toBe("pass");
      }
      expect(text).toMatch(/^\[pass\] {4}Variable RELEASE_AUTOPILOT: "on", as saved/m);
    }
  });

  type Breakage = [string, (w: World, repo: string, project: string) => void, string];
  const breakages: Breakage[] = [
    [
      "the mirror still on",
      (w, _repo, project) => {
        const mirror = (w.stratum[`${project}/mirror`] as Answer)[1] as {
          mirror: Record<string, unknown>;
        };
        mirror.mirror.enabled = true;
      },
      "Push mirror disabled: still enabled, so the project is still in forge mode: step 5's rollback disables it",
    ],
    [
      "the mirror behind Stratum's main",
      (w, _repo, project) => {
        const mirror = (w.stratum[`${project}/mirror`] as Answer)[1] as {
          mirror: Record<string, unknown>;
        };
        mirror.mirror.lastPushedSha = OLD;
        w.github[`${_repo}/compare/${MAIN}...main`] = [200, { status: "behind" }];
      },
      "Mirror's last push: GitHub's main lacks commits on Stratum's main aaaaaaaaaaaa (behind): push them before GitHub merges again",
    ],
    [
      "Block force pushes on main with an update rule added",
      (w, repo) => {
        w.github[`${repo}/rulesets/2`] = [
          200,
          {
            id: 2,
            ...forcePushRuleset(),
            rules: [{ type: "non_fast_forward" }, { type: "update" }],
          },
        ];
      },
      'Block force pushes on main ruleset: enforcement "active", rules [non_fast_forward, update], 0 bypass actors, applies to main',
    ],
    [
      "the freeze left on",
      (w, _repo, project) => {
        w.stratum[`${project}/merge-freeze`] = [
          200,
          { frozen: true, frozenBy: "jordan", frozenAt: "2026-12-28T16:00:00Z" },
        ];
      },
      "Merge freeze: frozen by jordan at 2026-12-28T16:00:00Z; expected open",
    ],
    [
      "Protect Main still locked to the App",
      (w, repo) => {
        w.github[`${repo}/rulesets/1`] = [
          200,
          protectMain({
            bypass_actors: [{ actor_id: APP_ID, actor_type: "Integration", bypass_mode: "always" }],
            rules: [
              ...(protectMain().rules as unknown[]),
              { type: "update", parameters: { update_allows_fetch_and_merge: false } },
            ],
          }),
        ];
      },
      `Protect Main matches protect-main-before.json: rules: on GitHub but not saved: update; bypass_actors: saved [], on GitHub [{"actor_id":${APP_ID},"actor_type":"Integration","bypass_mode":"always"}]`,
    ],
    [
      "a variable left off",
      (w, repo) => {
        w.github[`${repo}/actions/variables?per_page=30&page=1`] = [
          200,
          {
            total_count: 3,
            variables: [
              { name: "CVE_SCAN", value: "on" },
              { name: "RELEASE_AUTOPILOT", value: "on" },
              { name: "WORKSHOP", value: "off" },
            ],
          },
        ];
      },
      'Variable WORKSHOP: "off", saved "on": gh variable set WORKSHOP --body VALUE -R "$REPO" with the saved value',
    ],
    [
      "an open external change",
      (w, _repo, project) => {
        w.stratum[`${project}/changes?status=external&limit=500`] = [
          200,
          { changes: [{ id: "chg_external1", status: "external" }] },
        ];
      },
      "External changes: chg_external1 still open: reject each on its change page (its pull request stays open on GitHub)",
    ],
  ];

  it.each(breakages)("fails with its own line: %s", async (_name, breakIt, line) => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    breakIt(
      w,
      `repos/${target.owner}/${target.name}`,
      `/api/projects/${target.namespace}/${target.slug}`,
    );
    const { report } = await run("rolled-back", target, w);
    expect(failures(report)).toEqual([line]);
    expect(exitCodeFor(report.results)).toBe(1);
  });

  it("fails a variable set now that was not set before, or gone now, and names other variables", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.saved = {
      ...w.saved,
      [REPO_VARIABLES_BEFORE]:
        "WORKSHOP\ton\t2026-12-02T10:00:00Z\nCVE_SCAN\ton\t2026-11-30T10:00:00Z\n",
    };
    w.github[`${repo}/actions/variables?per_page=30&page=1`] = [
      200,
      { total_count: 1, variables: [{ name: "RELEASE_AUTOPILOT", value: "off" }] },
    ];
    expect(failures((await run("rolled-back", target, w)).report)).toEqual([
      'Variable RELEASE_AUTOPILOT: "off", not set before: gh variable delete RELEASE_AUTOPILOT -R "$REPO"',
      'Variable WORKSHOP: not set, saved "on": gh variable set WORKSHOP --body VALUE -R "$REPO" with the saved value',
      'Other repository variables: CVE_SCAN not set, saved "on"',
    ]);
  });

  it("reads every page of the repository's variables", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `V${i}`, value: String(i) }));
    w.github[`${repo}/actions/variables?per_page=30&page=1`] = [
      200,
      { total_count: 33, variables: many },
    ];
    w.github[`${repo}/actions/variables?per_page=30&page=2`] = [
      200,
      { total_count: 33, variables: LIVE_VARIABLES },
    ];
    w.saved = {
      ...w.saved,
      [REPO_VARIABLES_BEFORE]: [
        ...many.map((v) => `${v.name}\t${v.value}\t2026-12-01T10:00:00Z`),
        SAVED_VARIABLES,
      ].join("\n"),
    };
    const { report, calls } = await run("rolled-back", target, w);
    expect(failures(report)).toEqual([]);
    expect(calls.unknown).toEqual([]);
  });

  it("passes the mirror's last push once GitHub merged again and Stratum synced it", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const mirror = (
      w.stratum[`/api/projects/${target.namespace}/${target.slug}/mirror`] as Answer
    )[1] as {
      mirror: Record<string, unknown>;
    };
    mirror.mirror.lastPushedSha = OLD;
    w.github[`${repo}/compare/${MAIN}...main`] = [200, { status: "ahead" }];
    const { report, calls } = await run("rolled-back", target, w);
    expect(failures(report)).toEqual([]);
    expect(report.results.find((r) => r.check === "Mirror's last push")).toMatchObject({
      status: "pass",
    });
    expect(calls.unknown).toEqual([]);
  });

  it("fails the mirror's last push when GitHub doesn't have Stratum's main at all", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const mirror = (
      w.stratum[`/api/projects/${target.namespace}/${target.slug}/mirror`] as Answer
    )[1] as {
      mirror: Record<string, unknown>;
    };
    mirror.mirror.lastPushedSha = OLD;
    const { report } = await run("rolled-back", target, w);
    expect(report.results.find((r) => r.check === "Mirror's last push")).toMatchObject({
      status: "fail",
    });
  });

  it("fails the variables rather than compare a list GitHub hasn't finished", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    for (let page = 1; page <= 17; page++) {
      w.github[`${repo}/actions/variables?per_page=30&page=${page}`] = [
        200,
        {
          variables: Array.from({ length: 30 }, (_, i) => ({
            name: `V${page}_${i}`,
            value: "x",
          })),
        },
      ];
    }
    const { report, calls } = await run("rolled-back", target, w);
    expect(failures(report)).toEqual([
      "Repository variables: GitHub still had variables after 17 pages of 30, more than a repository can hold: compare them by hand",
    ]);
    expect(calls.unknown).toEqual([]);
  });

  it("fails each missing saved file with where step 1 saves it", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    w.saved = {};
    const { report } = await run("rolled-back", target, w);
    expect(failures(report)).toEqual([
      `Protect Main matches protect-main-before.json: protect-main-before.json is not in ${SAVED_DIR}. Step 1, item 3 saves it in the directory it ran in (gh api "repos/$REPO/rulesets/$RULESET_ID" > protect-main-before.json): run this from there, or pass --saved-dir`,
      `Repository variables: repo-variables-before.txt is not in ${SAVED_DIR}. Step 1, item 3 saves it in the directory it ran in (gh variable list -R "$REPO" > repo-variables-before.txt): run this from there, or pass --saved-dir`,
    ]);
  });

  it("fails saved files it can't read, rather than passing them", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    w.saved = {
      [PROTECT_MAIN_BEFORE]: "not json",
      [REPO_VARIABLES_BEFORE]: "NAME   VALUE   UPDATED\nWORKSHOP   on   about 1 day ago\n",
    };
    const lines = failures((await run("rolled-back", target, w)).report);
    expect(lines[0]).toMatch(
      /^Protect Main matches protect-main-before\.json: protect-main-before\.json is not a ruleset in JSON/,
    );
    expect(lines[1]).toMatch(
      /^Repository variables: repo-variables-before\.txt lines 1, 2 have no tab between name and value/,
    );
    expect(lines).toHaveLength(2);
  });

  it("allows the sync's one true answer for Stratum's own main (gap 16), as a to do", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const project = `/api/projects/${target.namespace}/${target.slug}`;
    w.stratum[`${project}/sync/status`] = [
      200,
      { lastSyncStatus: "success", hasUpdates: true, commitsBehind: 1, latestCommit: MAIN },
    ];
    const once = await run("rolled-back", target, w);
    expect(failures(once.report)).toEqual([]);
    expect(once.report.results.find((r) => r.check === "Sync hasUpdates")).toMatchObject({
      status: "to do",
      detail: expect.stringMatching(/gap 16.*sync again/),
    });
    w.stratum[`${project}/sync/status`] = [
      200,
      { lastSyncStatus: "success", hasUpdates: true, commitsBehind: 3, latestCommit: OLD },
    ];
    expect(failures((await run("rolled-back", target, w)).report)).toEqual([
      "Sync hasUpdates: true, 3 commits behind, latest bbbbbbbbbbbb; GitHub has commits Stratum lacks: sync until it answers false and find out where they came from",
    ]);
  });

  it("fails a missing force-push ruleset: step 4's rollback leaves it in place", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.github[`${repo}/rulesets?per_page=100`] = [200, [{ id: 1, name: "Protect Main" }]];
    expect(failures((await run("rolled-back", target, w)).report)).toEqual([
      `Block force pushes on main ruleset: not found: step 4's rollback leaves it in place. Create it with an empty bypass list, as ${RUNBOOK_PATH}, step 4, item 2 says`,
    ]);
  });

  it("leaves a bypass list GitHub doesn't show to a person, never a pass", async () => {
    const target = stagingTarget();
    const w = rolledBackWorld(target);
    const repo = `repos/${target.owner}/${target.name}`;
    const { bypass_actors: _unseen, ...live } = protectMain();
    w.github[`${repo}/rulesets/1`] = [200, live];
    const { report } = await run("rolled-back", target, w);
    expect(failures(report)).toEqual([]);
    expect(
      report.results.find((r) => r.check === "Protect Main matches protect-main-before.json"),
    ).toMatchObject({ status: "by hand", detail: expect.stringMatching(/bypass_actors/) });
  });
});

describe("rulesetDifferences and parseVariableList (SI-446)", () => {
  it("compares the fields step 1's rollback puts back, rules in any order", () => {
    const saved = protectMain();
    const live = protectMain({ rules: [...(saved.rules as unknown[])].reverse(), id: 9 });
    expect(rulesetDifferences(saved, live)).toEqual({ differences: [], unseen: [] });
    const changed = protectMain({
      enforcement: "disabled",
      conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
      rules: [{ type: "deletion" }, { type: "pull_request", parameters: { x: 1 } }],
    });
    expect(rulesetDifferences(saved, changed).differences).toEqual([
      'enforcement: saved "active", on GitHub "disabled"',
      'conditions: saved null, on GitHub {"ref_name":{"exclude":[],"include":["refs/heads/main"]}}',
      "rules: on GitHub but not saved: pull_request; saved but not on GitHub: pull_request, required_status_checks",
    ]);
  });

  it("reads gh variable list's tab-separated output, and names lines it can't read", () => {
    expect(parseVariableList("A\t1\t2026-12-01\nb_two\tx y\t2026-12-01\n\n")).toEqual({
      variables: new Map([
        ["A", "1"],
        ["B_TWO", "x y"],
      ]),
      unreadable: [],
    });
    expect(parseVariableList("").variables.size).toBe(0);
    expect(parseVariableList("NAME  VALUE\nOK\t1\n").unreadable).toEqual([1]);
  });
});

// ---------------------------------------------------------------------------
// preflight --window: scheduled jobs that fire during the cutover (SI-447)
// ---------------------------------------------------------------------------

describe("cron expressions (SI-447)", () => {
  const at = (iso: string) => new Date(iso);
  const spec = (expr: string) => {
    const parsed = parseCron(expr);
    if (!parsed.ok) throw new Error(parsed.message);
    return parsed.value;
  };

  it("matches *, numbers, lists, ranges and steps, in UTC", () => {
    expect(cronMatches(spec("17 14 * * *"), at("2026-12-28T14:17:00Z"))).toBe(true);
    expect(cronMatches(spec("17 14 * * *"), at("2026-12-28T14:18:00Z"))).toBe(false);
    expect(cronMatches(spec("*/5 * * * *"), at("2026-12-28T14:25:00Z"))).toBe(true);
    expect(cronMatches(spec("*/5 * * * *"), at("2026-12-28T14:26:00Z"))).toBe(false);
    expect(cronMatches(spec("0,30 9-17 * * *"), at("2026-12-28T17:30:00Z"))).toBe(true);
    expect(cronMatches(spec("0,30 9-17 * * *"), at("2026-12-28T18:00:00Z"))).toBe(false);
    expect(cronMatches(spec("10-50/20 * * * *"), at("2026-12-28T03:30:00Z"))).toBe(true);
    expect(cronMatches(spec("10-50/20 * * * *"), at("2026-12-28T03:40:00Z"))).toBe(false);
    expect(cronMatches(spec("5/15 * * * *"), at("2026-12-28T03:50:00Z"))).toBe(true);
    expect(cronMatches(spec("0 0 1 1 *"), at("2027-01-01T00:00:00Z"))).toBe(true);
    expect(cronMatches(spec("0 0 1 1 *"), at("2027-02-01T00:00:00Z"))).toBe(false);
  });

  it("reads day of week 0 and 7 as Sunday, and takes either day field when both are set", () => {
    // Dec 27, 2026 is a Sunday; Dec 28 a Monday.
    expect(cronMatches(spec("0 0 * * 0"), at("2026-12-27T00:00:00Z"))).toBe(true);
    expect(cronMatches(spec("0 0 * * 7"), at("2026-12-27T00:00:00Z"))).toBe(true);
    expect(cronMatches(spec("41 9 * * 1"), at("2026-12-28T09:41:00Z"))).toBe(true);
    expect(cronMatches(spec("41 9 * * 1-5"), at("2026-12-27T09:41:00Z"))).toBe(false);
    // POSIX: with both day fields restricted, either one matching is enough.
    expect(cronMatches(spec("0 0 15 * 1"), at("2026-12-15T00:00:00Z"))).toBe(true);
    expect(cronMatches(spec("0 0 15 * 1"), at("2026-12-28T00:00:00Z"))).toBe(true);
    expect(cronMatches(spec("0 0 15 * 1"), at("2026-12-29T00:00:00Z"))).toBe(false);
    // With one of them *, the other decides alone.
    expect(cronMatches(spec("0 0 15 * *"), at("2026-12-28T00:00:00Z"))).toBe(false);
  });

  it("refuses what is not a five-field cron, without throwing", () => {
    for (const bad of [
      "",
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "*/0 * * * *",
      "5-1 * * * *",
      "a * * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
    ]) {
      expect(parseCron(bad).ok, bad).toBe(false);
    }
  });

  it("lists a cron's times in a window, start included, end left out", () => {
    const start = Date.parse("2026-12-28T13:00:00Z");
    const times = cronTimesIn(spec("30 * * * *"), start, start + 2 * 60 * 60 * 1000);
    expect(times.map((t) => new Date(t).toISOString())).toEqual([
      "2026-12-28T13:30:00.000Z",
      "2026-12-28T14:30:00.000Z",
    ]);
    expect(cronTimesIn(spec("0 13 * * *"), start, start + 1).length).toBe(1);
  });
});

describe("parseWindow (SI-447)", () => {
  it("reads <start>/<hours>, with now as a start, and refuses the rest", () => {
    expect(parseWindow("2026-12-28T13:00:00Z/4", NOW)).toEqual({
      ok: true,
      value: { start: Date.parse("2026-12-28T13:00:00Z"), hours: 4 },
    });
    expect(parseWindow("2026-12-28T07:00-06:00/2.5", NOW)).toEqual({
      ok: true,
      value: { start: Date.parse("2026-12-28T13:00:00Z"), hours: 2.5 },
    });
    expect(parseWindow("now/6", NOW)).toEqual({ ok: true, value: { start: NOW, hours: 6 } });
    for (const bad of [
      "2026-12-28T13:00:00Z",
      "2026-12-28T13:00:00/4",
      "tomorrow/4",
      "2026-12-28T13:00:00Z/0",
      "2026-12-28T13:00:00Z/200",
      "2026-12-28T13:00:00Z/x",
      "2026-13-45T99:00:00Z/4",
    ]) {
      expect(parseWindow(bad, NOW).ok, bad).toBe(false);
    }
  });

  it("refuses a calendar date that does not exist rather than rolling it over", () => {
    for (const bad of [
      "2026-02-31T13:00:00Z/4",
      "2026-02-29T13:00:00Z/4",
      "2026-04-31T13:00:00Z/4",
      "2026-11-31T08:00-06:00/2",
    ]) {
      expect(parseWindow(bad, NOW).ok, bad).toBe(false);
    }
    expect(parseWindow("2028-02-29T13:00:00Z/4", NOW)).toEqual({
      ok: true,
      value: { start: Date.parse("2028-02-29T13:00:00Z"), hours: 4 },
    });
    expect(parseWindow("2026-12-31T23:30-06:00/1", NOW)).toEqual({
      ok: true,
      value: { start: Date.parse("2027-01-01T05:30:00Z"), hours: 1 },
    });
  });

  it("is a preflight option only", () => {
    const base = [
      "--project",
      "@scratch/stratum-dry-run",
      "--repo",
      "acme-scratch/stratum-copy",
      "--stratum-url",
      STAGING_URL,
    ];
    expect(parseArgs(["preflight", ...base, "--window", "now/4"])).toEqual({
      ok: true,
      value: expect.objectContaining({ window: "now/4" }),
    });
    const refused = parseArgs(["step-2", ...base, "--window", "now/4"]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toMatch(/--window is only for preflight/);
    const malformed = parseArgs(["preflight", ...base, "--window", "soon"]);
    expect(malformed.ok).toBe(false);
  });
});

describe("workerCrons (SI-447)", () => {
  it("reads each environment's own [triggers] crons, falling back to the top level", () => {
    const toml = [
      "[triggers]",
      'crons = ["0 4 * * *"] # top level',
      "",
      "[env.production.triggers]",
      "crons = [",
      '  "0 4 * * *",',
      '  "30 * * * *",',
      "]",
      "[[env.production.triggers.events]]",
      'type = "x"',
      "[env.staging]",
      'name = "s"',
    ].join("\n");
    expect(workerCrons(toml, "production")).toEqual({
      ok: true,
      value: ["0 4 * * *", "30 * * * *"],
    });
    expect(workerCrons(toml, "staging")).toEqual({ ok: true, value: ["0 4 * * *"] });
    expect(workerCrons("name = 'x'\n", "staging").ok).toBe(false);
  });

  it("reads this checkout's wrangler.toml", () => {
    const toml = workingFile("wrangler.toml") as string;
    for (const environment of ["production", "staging"] as const) {
      const crons = workerCrons(toml, environment);
      expect(crons.ok).toBe(true);
      if (crons.ok) expect(crons.value).toContain("30 * * * *");
    }
  });
});

describe("preflight: scheduled jobs in the cutover window (SI-447)", () => {
  /** A Monday whose 14:17 UTC is Release Autopilot's daily run. */
  const MONDAY_WINDOW = "2026-12-28T13:00:00Z/4";

  function windowWorld(target: Target, switches: { release?: string; workshop?: string } = {}) {
    const w = world(target);
    const repo = `repos/${target.owner}/${target.name}`;
    w.github[`${repo}/actions/variables/RELEASE_AUTOPILOT`] = [
      200,
      { name: "RELEASE_AUTOPILOT", value: switches.release ?? "on" },
    ];
    w.github[`${repo}/actions/variables/WORKSHOP`] = [
      200,
      { name: "WORKSHOP", value: switches.workshop ?? "on" },
    ];
    return w;
  }

  async function scheduled(
    target: Target,
    w: World,
    text: string,
  ): Promise<{ lines: CheckReport["results"]; all: CheckReport; out: string }> {
    const window = parseWindow(text, NOW);
    if (!window.ok) throw new Error(window.message);
    const {
      report,
      text: out,
      calls,
    } = await run("preflight", target, w, {
      window: window.value,
      timeZone: "America/Chicago",
    });
    expect(calls.unknown).toEqual([]);
    return {
      lines: report.results.filter((r) => r.source === "Before you start, the cutover window"),
      all: report,
      out,
    };
  }

  it("warns for a Monday release run while RELEASE_AUTOPILOT is on, and passes when it is off", async () => {
    const target = productionTarget();
    const on = await scheduled(target, windowWorld(target), MONDAY_WINDOW);
    const release = on.lines.find((r) => r.check.startsWith("Scheduled: Release Autopilot"));
    expect(release).toMatchObject({
      status: "warn",
      detail: expect.stringMatching(
        /^2026-12-28 14:17 UTC \(2026-12-28 08:17 CST\), once in the window: release: .*; RELEASE_AUTOPILOT is on/,
      ),
    });
    expect(on.lines.find((r) => r.check === "Weekly release day")).toMatchObject({
      status: "warn",
      detail: expect.stringMatching(/Monday 2026-12-28 14:17 UTC.*RELEASE_AUTOPILOT is on/),
    });
    expect(on.out).toMatch(/^\[warn\] {4}Scheduled: Release Autopilot/m);
    // A warning is for the operator to weigh: it never fails the preflight.
    expect(exitCodeFor(on.lines)).toBe(0);
    expect(on.out).toMatch(/\d+ pass, \d+ fail, \d+ to do, \d+ by hand, \d+ warn/);

    const off = await scheduled(target, windowWorld(target, { release: "off" }), MONDAY_WINDOW);
    expect(off.lines.find((r) => r.check.startsWith("Scheduled: Release Autopilot"))?.status).toBe(
      "pass",
    );
    expect(off.lines.find((r) => r.check === "Weekly release day")).toMatchObject({
      status: "pass",
      detail: expect.stringMatching(/RELEASE_AUTOPILOT is off/),
    });
  });

  it("lists the Workshop's :30 cron in any window an hour long or more, passing with WORKSHOP off", async () => {
    const target = productionTarget();
    for (const start of ["12:00", "12:31", "12:59", "13:30"]) {
      for (const workshop of ["on", "off"]) {
        const { lines } = await scheduled(
          target,
          windowWorld(target, { workshop, release: "off" }),
          `2026-12-23T${start}:00Z/1`,
        );
        const line = lines.find((r) => r.check === "Scheduled: Worker cron 30 * * * *");
        expect(line, `${start} ${workshop}`).toMatchObject({
          status: workshop === "on" ? "warn" : "pass",
          detail: expect.stringMatching(/merge: .*Workshop/),
        });
        expect(line?.detail).toMatch(`WORKSHOP is ${workshop}`);
      }
    }
  });

  it("on staging, the Worker's :30 cron starts no Workshop and Release Autopilot skips the scratch repository", async () => {
    const target = stagingTarget();
    const { lines } = await scheduled(target, windowWorld(target), MONDAY_WINDOW);
    expect(lines.filter((r) => r.status === "warn")).toEqual([]);
    expect(lines.find((r) => r.check === "Scheduled: Worker cron 30 * * * *")?.detail).toMatch(
      /nothing that touches main/,
    );
    expect(lines.find((r) => r.check.startsWith("Scheduled: Release Autopilot"))?.detail).toMatch(
      /run only in stratum-eng\/stratum/,
    );
  });

  it("does not list a cron outside the window", async () => {
    const target = productionTarget();
    // 12:00 to 16:00 UTC on a Wednesday: CVE scan (10:41), CodeQL and Security
    // (Mondays) and the 04:00 and 06:00 Worker crons all fire outside it.
    const { lines } = await scheduled(target, windowWorld(target), "2026-12-23T12:00:00Z/4");
    const names = lines.map((r) => r.check);
    for (const outside of [
      "CVE scan",
      "CodeQL",
      "Security",
      "0 4 * * *",
      "0 6 * * *",
      "Dependabot",
    ]) {
      expect(
        names.some((name) => name.includes(outside)),
        outside,
      ).toBe(false);
    }
    expect(names).toContain("Scheduled: Worker cron */5 * * * *");
  });

  it("lists an unknown scheduled workflow as unknown effect, and warns", async () => {
    const target = productionTarget();
    const w = windowWorld(target, { release: "off", workshop: "off" });
    const path = ".github/workflows/nightly-push.yml";
    w.files[path] = 'name: Nightly push\non:\n  schedule:\n    - cron: "0 15 * * *"\n';
    w.workflowFiles = [...w.workflowFiles, path];
    const { lines } = await scheduled(target, w, "2026-12-23T12:00:00Z/4");
    expect(
      lines.find((r) => r.check === "Scheduled: Nightly push (nightly-push.yml)"),
    ).toMatchObject({
      status: "warn",
      detail: expect.stringMatching(/^2026-12-23 15:00 UTC .*unknown effect/),
    });
  });

  it("lists Dependabot's weekly run with the auto-import setting, never a warning", async () => {
    const target = productionTarget();
    const { lines } = await scheduled(
      target,
      windowWorld(target, { release: "off", workshop: "off" }),
      MONDAY_WINDOW,
    );
    // Mondays at 08:00 in America/Chicago, 14:00 UTC in December.
    expect(lines.find((r) => r.check.startsWith("Scheduled: Dependabot"))).toMatchObject({
      status: "pass",
      detail: expect.stringMatching(/^2026-12-28 14:00 UTC .*auto-import: no mirror/),
    });
  });

  it("defaults to now and four hours, and says so", async () => {
    const target = productionTarget();
    const { report } = await run("preflight", target, windowWorld(target), {
      timeZone: "UTC",
    });
    expect(report.results.find((r) => r.check === "Cutover window")).toMatchObject({
      detail: expect.stringMatching(/^2026-12-23 12:00 UTC to 2026-12-23 16:00 UTC \(4 hours/),
    });
  });
});

// ---------------------------------------------------------------------------
// preflight: the operator's token and the release token's lifetime (SI-448)
// ---------------------------------------------------------------------------

describe("preflight: the operator's token and the org's token lifetime (SI-448)", () => {
  const HOUR = 60 * 60 * 1000;
  function me(overrides: Record<string, unknown> = {}, credential: Record<string, unknown> = {}) {
    return {
      id: "usr_jordan",
      email: "jordan@example.com",
      username: "jordan",
      actingAs: "user",
      orgs: [
        { slug: "scratch", role: "admin" },
        { slug: "stratum", role: "owner" },
      ],
      credential: {
        kind: "api_token",
        scope: "read_write",
        expiresAt: new Date(NOW + 7 * DAY_MS).toISOString(),
        binding: "unbound",
        ...credential,
      },
      ...overrides,
    };
  }
  function tokenWorld(
    target: Target,
    reply: unknown = me(),
    maxTokenLifetimeDays: number | null = null,
  ): World {
    const w = world(target);
    w.stratum["/api/users/me"] = [200, reply];
    w.stratum[`/api/orgs/${target.namespace.slice(1)}/security`] = [
      200,
      {
        requireSecondFactor: true,
        ipAllowlist: [],
        maxTokenLifetimeDays,
        requireSsoForVerifiedDomains: false,
      },
    ];
    return w;
  }
  async function lines(target: Target, w: World, extra: Partial<CheckDeps> = {}) {
    const { report, text, calls } = await run("preflight", target, w, extra);
    expect(calls.unknown).toEqual([]);
    const find = (check: string) => report.results.find((r) => r.check === check);
    return { operator: find("Operator token"), release: find("Release token lifetime"), text };
  }

  it("passes a person's admin token that expires in a week", async () => {
    for (const target of [stagingTarget(), productionTarget()]) {
      const { operator, release } = await lines(target, tokenWorld(target));
      expect(operator).toMatchObject({
        status: "pass",
        detail: expect.stringMatching(
          /^@jordan's personal API token, read_write, admin on .*, expires 2026-12-30 12:00 UTC/,
        ),
      });
      expect(release).toMatchObject({
        status: "pass",
        detail: expect.stringMatching(/no maximum token lifetime/),
      });
    }
  });

  it("passes the legacy key and a token that never expires", async () => {
    const target = productionTarget();
    const never = await lines(target, tokenWorld(target, me({}, { expiresAt: null })));
    expect(never.operator).toMatchObject({
      status: "pass",
      detail: expect.stringMatching(/never expires/),
    });
    const legacy = await lines(
      target,
      tokenWorld(target, me({}, { kind: "legacy_key", expiresAt: null, binding: undefined })),
    );
    expect(legacy.operator?.status).toBe("pass");
  });

  it("fails an agent credential, an OAuth grant and a read-only token, saying which", async () => {
    const target = productionTarget();
    const agent = await lines(
      target,
      tokenWorld(target, {
        actingAs: "agent",
        agent: { id: "agt_1", name: "builder" },
        owner: { id: "usr_jordan", username: "jordan" },
        credential: { kind: "oauth_grant", scope: "read_write" },
      }),
    );
    expect(agent.operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/an agent's credential \(builder\), not a person's/),
    });
    const grant = await lines(
      target,
      tokenWorld(target, me({}, { kind: "oauth_grant", expiresAt: undefined })),
    );
    expect(grant.operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/an OAuth grant, not a personal API token/),
    });
    const read = await lines(target, tokenWorld(target, me({}, { scope: "read" })));
    expect(read.operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/scope read, not read_write/),
    });
  });

  it("fails a token without admin on the project", async () => {
    const target = productionTarget();
    const w = tokenWorld(target);
    w.stratum[`/api/projects/${target.namespace}/${target.slug}/approvers`] = [
      403,
      { error: "Forbidden", code: "FORBIDDEN" },
    ];
    expect((await lines(target, w)).operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/no admin on @stratum\/stratum/),
    });
  });

  it("fails a token that expires inside the window, or within 24 hours of its end", async () => {
    const target = productionTarget();
    const inside = await lines(
      target,
      tokenWorld(target, me({}, { expiresAt: new Date(NOW + 2 * HOUR).toISOString() })),
    );
    expect(inside.operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(
        /expires 2026-12-23 14:00 UTC, before the window ends at 2026-12-23 16:00 UTC: make a new one/,
      ),
    });
    const soon = await lines(
      target,
      tokenWorld(target, me({}, { expiresAt: new Date(NOW + 20 * HOUR).toISOString() })),
    );
    expect(soon.operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(
        /expires 2026-12-24 08:00 UTC, not more than 24 hours after the window ends/,
      ),
    });
    // Exactly 24 hours after the window ends is not more than 24 hours.
    const exact = await lines(
      target,
      tokenWorld(target, me({}, { expiresAt: new Date(NOW + 28 * HOUR).toISOString() })),
    );
    expect(exact.operator).toMatchObject({
      status: "fail",
      detail: expect.stringMatching(/expires 2026-12-24 16:00 UTC, not more than 24 hours/),
    });
    // A later window, from --window: a week's token no longer lasts it.
    const later = await lines(target, tokenWorld(target), {
      window: { start: NOW + 6 * DAY_MS, hours: 4 },
    });
    expect(later.operator?.status).toBe("fail");
  });

  it("warns when the org's lifetime is under 30 days, with the date to renew by", async () => {
    const target = productionTarget();
    const { release } = await lines(target, tokenWorld(target, me(), 14), {
      window: { start: Date.parse("2027-01-04T15:00:00Z"), hours: 4 },
      // The operator's token must outlast that window too.
      now: () => NOW,
    });
    expect(release).toMatchObject({
      status: "warn",
      detail: expect.stringMatching(
        /maximum token lifetime is 14 days: a STRATUM_API_TOKEN made on cutover day \(2027-01-04\) expires by 2027-01-18, inside the 30 days after step 7\. Renew it by 2027-01-18.*Releases/,
      ),
    });
  });

  it("passes no lifetime, 30 days or 90 days", async () => {
    const target = productionTarget();
    for (const days of [null, 30, 90]) {
      const { release } = await lines(target, tokenWorld(target, me(), days));
      expect(release?.status, String(days)).toBe("pass");
    }
  });

  it("passes a personal project, which no org's lifetime covers, without reading an org", async () => {
    const target = stagingTarget();
    const personal = resolveTarget({
      project: "@jordan/stratum-dry-run",
      repo: target.repo,
      stratumUrl: STAGING_URL,
      production: false,
    });
    if (!personal.ok) throw new Error(personal.message);
    const { "/api/orgs/jordan/security": _unread, ...stratum } = tokenWorld(personal.value).stratum;
    const w = { ...tokenWorld(personal.value), stratum };
    const { release } = await lines(personal.value, w);
    expect(release).toMatchObject({
      status: "pass",
      detail: expect.stringMatching(/personal project/),
    });
  });

  it("leaves both to a person when the instance doesn't report them, never a pass", async () => {
    const target = productionTarget();
    const { credential: _old, ...older } = me();
    const w = tokenWorld(target, older);
    w.stratum["/api/orgs/stratum/security"] = [404, { error: "Org not found" }];
    const { operator, release } = await lines(target, w);
    expect(operator).toMatchObject({ status: "by hand", detail: expect.stringMatching(/SI-448/) });
    expect(release?.status).toBe("by hand");
  });

  it("never prints the token", async () => {
    const target = productionTarget();
    const { text } = await lines(target, tokenWorld(target, me({ username: `jordan ${TOKEN}` })));
    expect(text).not.toContain(TOKEN);
  });
});
