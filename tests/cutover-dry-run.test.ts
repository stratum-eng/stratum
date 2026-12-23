/**
 * `npm run cutover:dry-run -- <step>` (SI-437): runs the forge mode cutover
 * runbook's Stratum-side calls for one step on staging, prints the GitHub and
 * browser steps for a person to confirm, runs that step's `cutover:check`,
 * and prints the cutover log row. Everything here runs against a fake Stratum
 * (`fetch`) and a fake `gh`; nothing leaves the process.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type CheckDeps,
  type CheckReport,
  cutoverLogRows,
  type GhRun,
  type Point,
  STAGING_URL,
  type Target,
} from "../scripts/cutover-check";
import {
  CONFIG_PATH,
  DRY_RUN_STEPS,
  type DryRunIo,
  type DryRunStep,
  FREEZE_BODY,
  LOCAL_CONFIG_PATH,
  MIRROR_TRIES,
  mirrorOffBody,
  mirrorOnBody,
  parseStagingConfig,
  personCommands,
  ROLLBACK_FREEZE_BODY,
  runDryRunCommand,
  SYNC_TRIES,
  UNFREEZE_BODY,
} from "../scripts/cutover-dry-run";
import { fakeCredential } from "./helpers/fake-credential";

const TOKEN = fakeCredential("stratum_user_", "5".repeat(32));
const PROJECT = "@scratch/stratum-dry-run";
const REPO = "acme-scratch/stratum-copy";
const API = `${STAGING_URL}/api/projects/${PROJECT}`;
const MAIN = "c".repeat(40);
const MERGE = "d".repeat(40);
const CHANGE = "chg_0123abcd4567";

const ROOT = fileURLToPath(new URL("../", import.meta.url).href);
const RUNBOOK = readFileSync(join(ROOT, "docs/developer/forge-mode-cutover.md"), "utf8");

function config(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ stratumUrl: STAGING_URL, project: PROJECT, repo: REPO, ...overrides });
}

// ---------------------------------------------------------------------------
// A fake Stratum, gh and terminal
// ---------------------------------------------------------------------------

interface Call {
  method: string;
  url: string;
  body?: unknown;
  contentType?: string;
  authorization?: string;
  redirect?: string;
}

type Answer = [status: number, body: unknown];
/** Answers by "METHOD URL"; a list is used up one answer per call, its last answer repeating. */
type Script = Record<string, Answer | Answer[]>;

interface Harness {
  io: DryRunIo;
  calls: Call[];
  gh: string[][];
  prompts: string[];
  sleeps: number[];
  checks: Array<{ point: Point; changeId?: string; token?: string }>;
  out: () => string;
  results: () => string | undefined;
}

function harness(
  script: Script = {},
  options: {
    answers?: Array<string | null>;
    env?: Record<string, string | undefined>;
    configText?: string | undefined;
    /** ops/cutover-staging.local.json; absent unless given. */
    localText?: string;
    results?: string;
    realCheck?: boolean;
    checkStatus?: "pass" | "fail";
  } = {},
): Harness {
  const calls: Call[] = [];
  const gh: string[][] = [];
  const prompts: string[] = [];
  const sleeps: number[] = [];
  const checks: Harness["checks"] = [];
  const printed: string[] = [];
  const answers = [...(options.answers ?? [])];
  const used = new Map<string, number>();
  let results = options.results;
  const configText = "configText" in options ? options.configText : config();
  const io: DryRunIo = {
    env: options.env ?? { STRATUM_TOKEN: TOKEN },
    tokenFs: {
      stat: () => ({ mode: 0o100600, isFile: () => true }),
      read: () => TOKEN,
    },
    readWorkingFile: (path) =>
      path === CONFIG_PATH
        ? configText
        : path === LOCAL_CONFIG_PATH
          ? options.localText
          : undefined,
    listWorkflowFiles: () => [],
    gh: (args): GhRun => {
      gh.push([...args]);
      if (args.join(" ") === "api -i user") {
        return { stdout: 'HTTP/2.0 200 OK\n\n{"login":"jordan-dry-run"}', stderr: "" };
      }
      return { stdout: 'HTTP/2.0 404 Not Found\n\n{"message":"Not Found"}', stderr: "" };
    },
    fetch: async (url, init) => {
      const method = init.method ?? "GET";
      const headers = (init.headers ?? {}) as Record<string, string>;
      const call: Call = { method, url };
      if (typeof init.body === "string") call.body = JSON.parse(init.body);
      if (headers["Content-Type"]) call.contentType = headers["Content-Type"];
      if (headers.Authorization) call.authorization = headers.Authorization;
      if (init.redirect) call.redirect = init.redirect;
      calls.push(call);
      const key = `${method} ${url}`;
      const entry = script[key];
      if (entry === undefined) return new Response('{"error":"unscripted"}', { status: 599 });
      let answer: Answer;
      if (Array.isArray(entry[0])) {
        const list = entry as Answer[];
        const n = used.get(key) ?? 0;
        used.set(key, n + 1);
        answer = list[Math.min(n, list.length - 1)] as Answer;
      } else answer = entry as Answer;
      return new Response(JSON.stringify(answer[1]), { status: answer[0] });
    },
    prompt: async (question) => {
      prompts.push(question);
      if (answers.length === 0) return "";
      return answers.shift() ?? null;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    print: (text) => printed.push(text),
    error: (text) => printed.push(text),
    now: () => new Date(2026, 11, 23, 9, 30),
    readResults: () => results,
    writeResults: (text) => {
      results = text;
    },
  };
  if (!options.realCheck) {
    io.runCheck = async (point: Point, _target: Target, deps: CheckDeps): Promise<CheckReport> => {
      const entry: Harness["checks"][number] = { point };
      if (deps.changeId !== undefined) entry.changeId = deps.changeId;
      if (deps.token !== undefined) entry.token = deps.token;
      checks.push(entry);
      return {
        results: [
          {
            status: options.checkStatus ?? "pass",
            check: `Fake ${point} check`,
            detail: "ok",
            source: "test",
          },
        ],
        notes: [],
      };
    };
  }
  return {
    io,
    calls,
    gh,
    prompts,
    sleeps,
    checks,
    out: () => printed.join("\n"),
    results: () => results,
  };
}

const calls = (h: Harness) =>
  h.calls.map((c) =>
    c.body === undefined ? `${c.method} ${c.url}` : [`${c.method} ${c.url}`, c.body],
  );

const FROZEN_ANSWER: Answer = [
  200,
  {
    frozen: true,
    settled: true,
    landedWhileFreezing: [],
    landedTruncated: false,
    message: "Merges are frozen. None merged while the freeze was being set.",
  },
];
const OK_MIRROR = (sha: string): Answer => [
  200,
  {
    mirror: {
      repo: REPO,
      enabled: true,
      state: "ok",
      pending: false,
      lastPushedSha: sha,
      lastError: null,
    },
  },
];
const BRANCHES = (sha: string): Answer => [200, { branches: [{ name: "main", oid: sha }] }];

// ---------------------------------------------------------------------------
// Each step's calls
// ---------------------------------------------------------------------------

describe("each step makes the runbook's calls, in order, then runs its check", () => {
  it("step 1: lists promoted changes, waits for the GitHub items, freezes merges", async () => {
    const h = harness({
      [`GET ${API}/changes?status=promoted`]: [200, { changes: [] }],
      [`PUT ${API}/merge-freeze`]: FROZEN_ANSWER,
    });
    const code = await runDryRunCommand(["1"], h.io);
    expect(code, h.out()).toBe(0);
    expect(calls(h)).toEqual([
      `GET ${API}/changes?status=promoted`,
      [`PUT ${API}/merge-freeze`, { frozen: true, reason: "Forge mode cutover (SI-292)" }],
    ]);
    expect(h.calls[1]?.contentType).toBe("application/json");
    // Every call carries the token in the header only, and follows no redirect.
    for (const call of h.calls) {
      expect(call.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.redirect).toBe("error");
      expect(call.url).not.toContain(TOKEN);
    }
    expect(h.prompts).toHaveLength(2);
    expect(h.checks).toEqual([{ point: "step-1", token: TOKEN }]);
    expect(h.out()).toMatch(/Step 1: pass/);
  });

  it("step 1: a freeze that did not settle, or that landed changes, is printed for a person", async () => {
    const h = harness({
      [`GET ${API}/changes?status=promoted`]: [200, { changes: [] }],
      [`PUT ${API}/merge-freeze`]: [
        200,
        {
          frozen: true,
          settled: false,
          landedWhileFreezing: ["chg_aaaaaaaa"],
          landedTruncated: false,
        },
      ],
    });
    await runDryRunCommand(["1"], h.io);
    expect(h.out()).toMatch(/\[by hand\].*settled/);
    expect(h.out()).toMatch(/\[by hand\].*chg_aaaaaaaa/);
  });

  it("step 1: a refused freeze stops the step before its check", async () => {
    const h = harness({
      [`GET ${API}/changes?status=promoted`]: [200, { changes: [] }],
      [`PUT ${API}/merge-freeze`]: [403, { code: "FORBIDDEN", error: "project admins only" }],
    });
    const code = await runDryRunCommand(["1"], h.io);
    expect(code).toBe(1);
    expect(h.checks).toEqual([]);
    expect(h.out()).toMatch(/Step 1: stopped/);
  });

  it("step 2: syncs until hasUpdates is false, waiting out a running sync", async () => {
    const h = harness({
      [`POST ${API}/sync`]: [
        [200, { hasUpdates: true, status: "queued", commitsBehind: 1, latestCommit: MAIN }],
        [400, { error: "A sync is already in progress for this project" }],
        [200, { hasUpdates: false, lastSyncedCommit: MAIN }],
      ],
    });
    const code = await runDryRunCommand(["2"], h.io);
    expect(code, h.out()).toBe(0);
    expect(calls(h)).toEqual([`POST ${API}/sync`, `POST ${API}/sync`, `POST ${API}/sync`]);
    for (const call of h.calls) expect(call.contentType).toBe("application/json");
    expect(h.sleeps).toHaveLength(2);
    expect(h.checks.map((c) => c.point)).toEqual(["step-2"]);
    expect(h.out()).toContain(MAIN);
  });

  it("step 2: stops after a set number of tries", async () => {
    const h = harness({
      [`POST ${API}/sync`]: [200, { hasUpdates: true, status: "queued", commitsBehind: 3 }],
    });
    const code = await runDryRunCommand(["2"], h.io);
    expect(code).toBe(1);
    expect(h.calls).toHaveLength(SYNC_TRIES);
    expect(h.sleeps).toHaveLength(SYNC_TRIES - 1);
    expect(h.out()).toMatch(/\[fail\].*hasUpdates/);
    expect(h.out()).toMatch(/Step 2: fail/);
  });

  it("step 2: any other answer stops the loop", async () => {
    const h = harness({ [`POST ${API}/sync`]: [302, ""] });
    expect(await runDryRunCommand(["2"], h.io)).toBe(1);
    expect(h.calls).toHaveLength(1);
  });

  it("step 3: reads the policy file and the ci.yaml file", async () => {
    const h = harness({
      [`GET ${API}/content?path=.stratum/policy.yaml`]: [
        200,
        {
          value:
            "version: 1\nevaluators:\n  - type: github_checks\n    checks: [Lint]\nmerge:\n  requiredApprovals: 1\n",
        },
      ],
      [`GET ${API}/content?path=.stratum/ci.yaml`]: [404, { error: "not found" }],
    });
    expect(await runDryRunCommand(["3"], h.io), h.out()).toBe(0);
    expect(calls(h)).toEqual([
      `GET ${API}/content?path=.stratum/policy.yaml`,
      `GET ${API}/content?path=.stratum/ci.yaml`,
    ]);
    expect(h.out()).toContain("requiredApprovals: 1");
    expect(h.checks.map((c) => c.point)).toEqual(["step-3"]);
  });

  it("step 3: a ci.yaml still on Stratum's main fails", async () => {
    const h = harness({
      [`GET ${API}/content?path=.stratum/policy.yaml`]: [200, { value: "merge:\n" }],
      [`GET ${API}/content?path=.stratum/ci.yaml`]: [200, { value: "steps: []\n" }],
    });
    expect(await runDryRunCommand(["3"], h.io)).toBe(1);
  });

  it.each([
    ["4", "step-4"],
    ["6", "step-6"],
  ] as const)("step %s: GitHub only, printed for a person, then checked", async (step, point) => {
    const h = harness({}, { env: {} });
    expect(await runDryRunCommand([step], h.io), h.out()).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.prompts).toHaveLength(1);
    expect(h.checks).toEqual([{ point }]);
  });

  it("step 5: turns the mirror on, waits for ok, and checks that sync is refused", async () => {
    const h = harness({
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: true } }],
      [`GET ${API}/mirror`]: [
        [200, { mirror: { enabled: true, state: "pending", pending: true, lastPushedSha: null } }],
        OK_MIRROR(MAIN),
      ],
      [`POST ${API}/sync`]: [409, { code: "PUSH_MIRROR_ENABLED", error: "mirror on" }],
    });
    expect(await runDryRunCommand(["5"], h.io), h.out()).toBe(0);
    expect(calls(h)).toEqual([
      [
        `PUT ${API}/mirror`,
        {
          repo: REPO,
          enabled: true,
          acceptPullRequests: true,
          requireContributorAgreement: true,
        },
      ],
      `GET ${API}/mirror`,
      `GET ${API}/mirror`,
      `POST ${API}/sync`,
    ]);
    expect(h.calls[3]?.contentType).toBe("application/json");
    expect(h.sleeps).toHaveLength(1);
    expect(h.checks.map((c) => c.point)).toEqual(["step-5"]);
  });

  it("step 5: a refused mirror stops the step, naming the refusal", async () => {
    const h = harness({
      [`PUT ${API}/mirror`]: [400, { code: "not-installed", error: "App not installed" }],
    });
    expect(await runDryRunCommand(["5"], h.io)).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(h.out()).toContain("not-installed");
    expect(h.checks).toEqual([]);
  });

  it("step 5: stops waiting for the mirror after a set number of tries", async () => {
    const h = harness({
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: true } }],
      [`GET ${API}/mirror`]: [
        200,
        { mirror: { enabled: true, state: "retrying", pending: true, lastPushedSha: null } },
      ],
      [`POST ${API}/sync`]: [409, { code: "PUSH_MIRROR_ENABLED" }],
    });
    expect(await runDryRunCommand(["5"], h.io)).toBe(1);
    expect(h.calls.filter((c) => c.method === "GET")).toHaveLength(MIRROR_TRIES);
  });

  it("step 7: waits for the change, lifts the freeze, waits for the approval and merge", async () => {
    const h = harness(
      {
        [`PUT ${API}/merge-freeze`]: [200, { frozen: false }],
        [`GET ${API}/mirror`]: OK_MIRROR(MERGE),
      },
      { answers: [CHANGE, "", ""] },
    );
    expect(await runDryRunCommand(["7"], h.io), h.out()).toBe(0);
    expect(calls(h)).toEqual([[`PUT ${API}/merge-freeze`, { frozen: false }], `GET ${API}/mirror`]);
    expect(h.prompts).toHaveLength(3);
    expect(h.checks).toEqual([{ point: "step-7", changeId: CHANGE, token: TOKEN }]);
    expect(h.out()).toContain('"$PROJECT"');
    expect(h.out()).toMatch(/browser/);
  });

  it("step 7: --change skips the paste, and a bad paste is not echoed", async () => {
    const withFlag = harness(
      {
        [`PUT ${API}/merge-freeze`]: [200, { frozen: false }],
        [`GET ${API}/mirror`]: OK_MIRROR(MERGE),
      },
      { answers: ["", "", ""] },
    );
    await runDryRunCommand(["7", "--change", CHANGE], withFlag.io);
    expect(withFlag.checks[0]?.changeId).toBe(CHANGE);

    const pasted = "not-a-change-id-maybe-a-secret";
    const bad = harness(
      {
        [`PUT ${API}/merge-freeze`]: [200, { frozen: false }],
        [`GET ${API}/mirror`]: OK_MIRROR(MERGE),
      },
      { answers: [pasted, "", ""] },
    );
    await runDryRunCommand(["7"], bad.io);
    expect(bad.checks[0]?.changeId).toBeUndefined();
    expect(bad.out()).not.toContain(pasted);
  });

  it("rollback-5: freezes, disables the mirror once it is ok, syncs, and lifts the freeze last", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [
        [200, { frozen: true }],
        [200, { frozen: false }],
      ],
      [`GET ${API}/mirror`]: OK_MIRROR(MAIN),
      [`GET ${API}/branches`]: BRANCHES(MAIN),
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false, state: "ok" } }],
      [`POST ${API}/sync`]: [200, { hasUpdates: false, lastSyncedCommit: MAIN }],
      [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
    });
    expect(await runDryRunCommand(["rollback-5"], h.io), h.out()).toBe(0);
    expect(calls(h)).toEqual([
      [`PUT ${API}/merge-freeze`, { frozen: true, reason: "Rolling back the forge mode cutover" }],
      `GET ${API}/mirror`,
      `GET ${API}/branches`,
      [`PUT ${API}/mirror`, { repo: REPO, enabled: false }],
      `POST ${API}/sync`,
      `GET ${API}/branches`,
      `GET ${API}/changes?status=external`,
      [`PUT ${API}/merge-freeze`, { frozen: false }],
    ]);
    // Step 4's and step 1's GitHub rollbacks wait for the person, before the freeze lifts.
    expect(h.prompts).toHaveLength(2);
    // It ends with the check that the rollback is complete (SI-446), not the preflight.
    expect(h.checks.map((c) => c.point)).toEqual(["rolled-back"]);
  });

  it("rollback-7: the sync's once-true answer after Stratum merges is expected (gap 16)", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [
        [200, { frozen: true }],
        [200, { frozen: false }],
      ],
      [`GET ${API}/mirror`]: OK_MIRROR(MERGE),
      [`GET ${API}/branches`]: BRANCHES(MERGE),
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
      [`POST ${API}/sync`]: [
        [200, { hasUpdates: true, status: "queued", commitsBehind: 1, latestCommit: MERGE }],
        [200, { hasUpdates: false, lastSyncedCommit: MERGE }],
      ],
      [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
    });
    expect(await runDryRunCommand(["rollback-7"], h.io), h.out()).toBe(0);
    expect(h.calls.filter((c) => c.url === `${API}/sync`)).toHaveLength(2);
    expect(h.checks.map((c) => c.point)).toEqual(["rolled-back"]);
  });

  it.each(["rollback-5", "rollback-7"])(
    "%s: hands the rolled-back check step 1's saved files, and plans it (SI-446)",
    async (step) => {
      const merged = step === "rollback-7" ? MERGE : MAIN;
      const h = harness({
        [`PUT ${API}/merge-freeze`]: [
          [200, { frozen: true }],
          [200, { frozen: false }],
        ],
        [`GET ${API}/mirror`]: OK_MIRROR(merged),
        [`GET ${API}/branches`]: BRANCHES(merged),
        [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
        [`POST ${API}/sync`]: [200, { hasUpdates: false, lastSyncedCommit: merged }],
        [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
      });
      const asked: string[] = [];
      h.io.readSavedFile = (name) => {
        asked.push(name);
        return "saved";
      };
      h.io.savedDir = "/home/operator/cutover";
      let seen: CheckDeps | undefined;
      const fake = h.io.runCheck;
      h.io.runCheck = async (point, target, deps) => {
        seen = deps;
        return (fake as NonNullable<typeof fake>)(point, target, deps);
      };
      expect(await runDryRunCommand([step], h.io), h.out()).toBe(0);
      expect(h.checks.map((c) => c.point)).toEqual(["rolled-back"]);
      expect(seen?.savedDir).toBe("/home/operator/cutover");
      expect(seen?.readSavedFile?.("protect-main-before.json")).toBe("saved");
      expect(asked).toEqual(["protect-main-before.json"]);
      const plan = harness({}, { env: {} });
      await runDryRunCommand([step, "--plan"], plan.io);
      expect(plan.out()).toContain("npm run cutover:check -- rolled-back");
    },
  );

  it("rollback-5: a true answer fails, since nothing merged in Stratum", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [
        [200, { frozen: true }],
        [200, { frozen: false }],
      ],
      [`GET ${API}/mirror`]: OK_MIRROR(MAIN),
      [`GET ${API}/branches`]: BRANCHES(MAIN),
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
      [`POST ${API}/sync`]: [
        [200, { hasUpdates: true, status: "queued", commitsBehind: 1, latestCommit: MAIN }],
        [200, { hasUpdates: false, lastSyncedCommit: MAIN }],
      ],
      [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
    });
    expect(await runDryRunCommand(["rollback-5"], h.io)).toBe(1);
    expect(h.out()).toMatch(/rollback-7/);
  });

  it("rollback-7: a second true answer, or one for another commit, fails", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [
        [200, { frozen: true }],
        [200, { frozen: false }],
      ],
      [`GET ${API}/mirror`]: OK_MIRROR(MERGE),
      [`GET ${API}/branches`]: BRANCHES(MERGE),
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
      [`POST ${API}/sync`]: [
        [200, { hasUpdates: true, commitsBehind: 2, latestCommit: "e".repeat(40) }],
        [200, { hasUpdates: false, lastSyncedCommit: MERGE }],
      ],
      [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
    });
    expect(await runDryRunCommand(["rollback-7"], h.io)).toBe(1);
  });

  it.each(["rollback-5", "rollback-7"])(
    "%s: a mirror that is not ok is not disabled, and the step stops",
    async (step) => {
      const h = harness({
        [`PUT ${API}/merge-freeze`]: [200, { frozen: true }],
        [`GET ${API}/mirror`]: [
          200,
          {
            mirror: {
              enabled: true,
              state: "failed",
              pending: true,
              lastPushedSha: MAIN,
              lastError: "push refused",
            },
          },
        ],
        [`GET ${API}/branches`]: BRANCHES(MERGE),
      });
      expect(await runDryRunCommand([step], h.io)).toBe(1);
      expect(h.calls.some((c) => c.method === "PUT" && c.url === `${API}/mirror`)).toBe(false);
      expect(h.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
      expect(h.out()).toMatch(/mirror\/resume/);
      expect(h.checks).toEqual([]);
    },
  );

  it.each(["rollback-5", "rollback-7"])(
    "%s: Stratum main moving during the rollback sync stops the step before the freeze lifts",
    async (step) => {
      const before = step === "rollback-7" ? MERGE : MAIN;
      const h = harness({
        [`PUT ${API}/merge-freeze`]: [
          [200, { frozen: true }],
          [200, { frozen: false }],
        ],
        [`GET ${API}/mirror`]: OK_MIRROR(before),
        [`GET ${API}/branches`]: [BRANCHES(before), BRANCHES("e".repeat(40))],
        [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
        [`POST ${API}/sync`]: [200, { hasUpdates: false, lastSyncedCommit: before }],
        [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
      });
      expect(await runDryRunCommand([step], h.io)).toBe(1);
      // The freeze is never lifted and no GitHub rollback is asked for.
      expect(
        h.calls.filter((c) => c.method === "PUT" && c.url === `${API}/merge-freeze`),
      ).toHaveLength(1);
      expect(h.calls.some((c) => c.url === `${API}/changes?status=external`)).toBe(false);
      expect(h.prompts).toHaveLength(0);
      expect(h.out()).toMatch(/Stratum main unchanged/);
    },
  );

  it("rollback: an unreadable branch list after the sync stops the step too", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [
        [200, { frozen: true }],
        [200, { frozen: false }],
      ],
      [`GET ${API}/mirror`]: OK_MIRROR(MAIN),
      [`GET ${API}/branches`]: [BRANCHES(MAIN), [503, { error: "unavailable" }]],
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
      [`POST ${API}/sync`]: [200, { hasUpdates: false, lastSyncedCommit: MAIN }],
      [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
    });
    expect(await runDryRunCommand(["rollback-5"], h.io)).toBe(1);
    expect(
      h.calls.filter((c) => c.method === "PUT" && c.url === `${API}/merge-freeze`),
    ).toHaveLength(1);
    expect(h.prompts).toHaveLength(0);
  });

  it("rollback: a mirror behind Stratum's main is not disabled either", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [200, { frozen: true }],
      [`GET ${API}/mirror`]: OK_MIRROR(MAIN),
      [`GET ${API}/branches`]: BRANCHES(MERGE),
    });
    expect(await runDryRunCommand(["rollback-7"], h.io)).toBe(1);
    expect(h.calls.some((c) => c.method === "PUT" && c.url === `${API}/mirror`)).toBe(false);
  });

  it("q at a prompt stops the step without making the next call", async () => {
    const h = harness(
      { [`GET ${API}/changes?status=promoted`]: [200, { changes: [] }] },
      { answers: ["", "q"] },
    );
    expect(await runDryRunCommand(["1"], h.io)).toBe(1);
    expect(h.calls.map((c) => c.method)).toEqual(["GET"]);
    const eof = harness({}, { answers: [null] });
    expect(await runDryRunCommand(["1"], eof.io)).toBe(1);
    expect(eof.calls).toEqual([]);
  });

  it("a failing check fails the step", async () => {
    const h = harness({}, { env: {}, checkStatus: "fail" });
    expect(await runDryRunCommand(["4"], h.io)).toBe(1);
    expect(h.out()).toMatch(/Step 4: fail/);
  });

  it("runs the real cutover:check for the step, with the same token and gh", async () => {
    const h = harness(
      {
        [`GET ${API}/content?path=.stratum/policy.yaml`]: [200, { value: "merge:\n" }],
        [`GET ${API}/content?path=.stratum/ci.yaml`]: [404, {}],
      },
      { realCheck: true },
    );
    await runDryRunCommand(["3"], h.io);
    expect(h.out()).toMatch(/Cutover check step-3: staging dry run/);
    expect(h.out()).toMatch(/stratum policy check @scratch\/stratum-dry-run/);
    // The check only reads.
    expect(new Set(h.calls.map((c) => c.method))).toEqual(new Set(["GET"]));
  });
});

// ---------------------------------------------------------------------------
// Staging only
// ---------------------------------------------------------------------------

describe("staging only", () => {
  const refusedConfigs: Array<[string, string | undefined]> = [
    ["production URL", config({ stratumUrl: "https://app.usestratum.dev" })],
    ["production URL, trailing slash", config({ stratumUrl: "https://app.usestratum.dev/" })],
    ["production URL, other case", config({ stratumUrl: "HTTPS://APP.USESTRATUM.DEV" })],
    ["production URL with a path", config({ stratumUrl: "https://app.usestratum.dev/api" })],
    ["www production", config({ stratumUrl: "https://www.app.usestratum.dev" })],
    [
      "staging as user info in front of production",
      config({ stratumUrl: "https://staging.app.usestratum.dev@app.usestratum.dev" }),
    ],
    ["staging over http", config({ stratumUrl: "http://staging.app.usestratum.dev" })],
    ["staging on another port", config({ stratumUrl: "https://staging.app.usestratum.dev:8443" })],
    ["another host", config({ stratumUrl: "https://staging.app.usestratum.dev.evil.example" })],
    ["production project", config({ project: "@stratum/stratum" })],
    ["production project, other case", config({ project: "@Stratum/Stratum" })],
    ["production repository", config({ repo: "stratum-eng/stratum" })],
    ["production repository, other case", config({ repo: "Stratum-Eng/Stratum" })],
    ["placeholders", config({ project: "@staging-namespace/scratch-project" })],
    ["placeholder repository", config({ repo: "owner/scratch-repository" })],
    ["a token in the file", config({ token: "abc" })],
    ["an unknown key", config({ extra: "x" })],
    ["not JSON", "{"],
    ["no file", undefined],
  ];

  it.each(refusedConfigs)("refuses %s before any call", async (_name, text) => {
    const h = harness({}, { configText: text });
    const code = await runDryRunCommand(["1"], h.io);
    expect(code, h.out()).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.gh).toEqual([]);
    expect(h.prompts).toEqual([]);
    expect(h.checks).toEqual([]);
  });

  it("refuses it with --plan too", async () => {
    const h = harness({}, { configText: config({ project: "@stratum/stratum" }) });
    expect(await runDryRunCommand(["1", "--plan"], h.io)).toBe(2);
    expect(h.out()).not.toMatch(/PUT/);
  });

  it.each([
    [["1", "--production"]],
    [["1", "--project", "@scratch/other"]],
    [["1", "--repo", "acme/other"]],
    [["1", "--stratum-url", STAGING_URL]],
    [["1", "--token", "abc"]],
    [["8"]],
    [[]],
    [["1", "2"]],
    [["7", "--change", "nope"]],
  ])("refuses the arguments %j before any call", async (argv) => {
    const h = harness();
    expect(await runDryRunCommand(argv, h.io)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.gh).toEqual([]);
  });

  it("never echoes a refused argument's value", async () => {
    const h = harness();
    await runDryRunCommand(["1", `--token=${TOKEN}`], h.io);
    expect(h.out()).not.toContain(TOKEN);
  });

  it("needs a token for a step that calls Stratum, and refuses a readable token file", async () => {
    const none = harness({}, { env: {} });
    expect(await runDryRunCommand(["1"], none.io)).toBe(2);
    expect(none.calls).toEqual([]);
    const loose = harness();
    loose.io.tokenFs = { stat: () => ({ mode: 0o100644, isFile: () => true }), read: () => TOKEN };
    expect(await runDryRunCommand(["1", "--token-file", "/tmp/auth"], loose.io)).toBe(2);
    expect(loose.calls).toEqual([]);
  });

  it("reads the local names file in place of the committed one when it exists (SI-444)", async () => {
    const local = "@scratch/local-project";
    const localRepo = "acme-scratch/local-copy";
    const h = harness(
      {},
      {
        // The committed file still holds the placeholders, which alone would be refused.
        configText: config({
          project: "@staging-namespace/scratch-project",
          repo: "owner/scratch-repository",
        }),
        localText: config({ project: local, repo: localRepo }),
        env: {},
      },
    );
    const code = await runDryRunCommand(["1", "--plan"], h.io);
    expect(code, h.out()).toBe(0);
    expect(h.out()).toContain(`on ${local} and ${localRepo}`);
    expect(h.out()).toContain(`${STAGING_URL}/api/projects/${local}/merge-freeze`);
    expect(h.out()).not.toContain(PROJECT);
  });

  it("uses the committed file when there is no local one", async () => {
    const h = harness({}, { env: {} });
    expect(await runDryRunCommand(["1", "--plan"], h.io)).toBe(0);
    expect(h.out()).toContain(`on ${PROJECT} and ${REPO}`);
  });

  const refusedLocal: Array<[string, string, RegExp]> = [
    [
      "a placeholder project",
      config({ project: "@staging-namespace/scratch-project" }),
      /placeholder/,
    ],
    ["a placeholder repository", config({ repo: "owner/scratch-repository" }), /placeholder/],
    ["production's project", config({ project: "@stratum/stratum" }), /production/],
    ["production's repository", config({ repo: "Stratum-Eng/Stratum" }), /production/],
    ["production's URL", config({ stratumUrl: "https://app.usestratum.dev" }), /staging only/],
    ["a token-like key", config({ apiToken: "abc" }), /names only/],
    ["a key named secret", config({ secret: "abc" }), /names only/],
    ["an unknown key", config({ extra: "x" }), /unknown key/],
    ["not JSON", "{", /not valid JSON/],
  ];
  it.each(refusedLocal)(
    "refuses a local names file with %s, naming it, before any call",
    async (_name, text, message) => {
      const h = harness({}, { localText: text });
      const code = await runDryRunCommand(["1"], h.io);
      expect(code, h.out()).toBe(2);
      expect(h.out()).toMatch(message);
      expect(h.out()).toContain(LOCAL_CONFIG_PATH);
      expect(h.out()).not.toContain("abc");
      expect(h.calls).toEqual([]);
      expect(h.gh).toEqual([]);
      expect(h.prompts).toEqual([]);
    },
  );

  it("reads the checked-in file, which holds only the URL, project and repository", () => {
    const text = readFileSync(join(ROOT, CONFIG_PATH), "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["note", "project", "repo", "stratumUrl"]);
    expect(parsed.stratumUrl).toBe(STAGING_URL);
    expect(text).not.toMatch(/stratum_(user|agent)_|Bearer/i);
    // Until someone records the real names, the file holds the runbook's placeholders.
    const config = parseStagingConfig(text);
    expect(config.ok || /placeholder/.test(config.ok ? "" : config.message)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// --plan
// ---------------------------------------------------------------------------

describe("--plan", () => {
  it.each(DRY_RUN_STEPS)("step %s: prints the calls and makes none", async (step) => {
    const h = harness({}, { env: {} });
    const code = await runDryRunCommand([step, "--plan"], h.io);
    expect(code, h.out()).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.gh).toEqual([]);
    expect(h.prompts).toEqual([]);
    expect(h.checks).toEqual([]);
    expect(h.results()).toBeUndefined();
    expect(h.out()).toMatch(/cutover:check|step-\d|preflight/);
  });

  it("lists each call with its URL and body", async () => {
    const h = harness({}, { env: {} });
    await runDryRunCommand(["5", "--plan"], h.io);
    const out = h.out();
    expect(out).toContain(`PUT ${API}/mirror`);
    expect(out).toContain(JSON.stringify(mirrorOnBody(REPO)));
    expect(out).toContain(`GET ${API}/mirror`);
    expect(out).toContain(`POST ${API}/sync`);
  });

  it("lists the same calls, in the same order, as a run makes", async () => {
    const h = harness({
      [`PUT ${API}/merge-freeze`]: [
        [200, { frozen: true }],
        [200, { frozen: false }],
      ],
      [`GET ${API}/mirror`]: OK_MIRROR(MAIN),
      [`GET ${API}/branches`]: BRANCHES(MAIN),
      [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: false } }],
      [`POST ${API}/sync`]: [200, { hasUpdates: false, lastSyncedCommit: MAIN }],
      [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
    });
    await runDryRunCommand(["rollback-5"], h.io);
    const plan = harness({}, { env: {} });
    await runDryRunCommand(["rollback-5", "--plan"], plan.io);
    const planned = [...plan.out().matchAll(/^\s*(GET|PUT|POST) (https:\/\/\S+)/gm)].map(
      (m) => `${m[1]} ${m[2]}`,
    );
    expect(planned).toEqual(h.calls.map((c) => `${c.method} ${c.url}`));
  });
});

// ---------------------------------------------------------------------------
// Tokens and the log row
// ---------------------------------------------------------------------------

describe("output", () => {
  it("never prints the token, even when Stratum echoes it", async () => {
    const h = harness({
      [`GET ${API}/changes?status=promoted`]: [200, { changes: [] }],
      [`PUT ${API}/merge-freeze`]: [403, { error: `token ${TOKEN} may not freeze` }],
    });
    await runDryRunCommand(["1"], h.io);
    expect(h.out()).not.toContain(TOKEN);
    expect(h.results() ?? "").not.toContain(TOKEN);
  });

  it("never prints the token from the real check either", async () => {
    const h = harness(
      {
        [`GET ${API}/content?path=.stratum/policy.yaml`]: [500, { error: `bad ${TOKEN}` }],
        [`GET ${API}/content?path=.stratum/ci.yaml`]: [500, { error: `bad ${TOKEN}` }],
      },
      { realCheck: true },
    );
    await runDryRunCommand(["3"], h.io);
    expect(h.out()).not.toContain(TOKEN);
    expect(h.out()).toContain("[redacted]");
  });

  it("prints a log row with the cutover log's columns and each step's result", async () => {
    const h = harness({}, { env: {} });
    await runDryRunCommand(["4"], h.io);
    // The results file carries across runs: step 6 adds to step 4's.
    const next = harness({}, { env: {}, results: h.results(), checkStatus: "fail" });
    await runDryRunCommand(["6"], next.io);
    const row = next
      .out()
      .split("\n")
      .find((line) => line.startsWith("| 2026-12-23 |"));
    expect(row, next.out()).toBeDefined();
    const start = RUNBOOK.indexOf("\n## Cutover log");
    const header = RUNBOOK.slice(start)
      .split("\n")
      .find((line) => line.startsWith("| Date"));
    const doc = ["## Cutover log", "", header, "| --- | --- | --- | --- | --- | --- |", row].join(
      "\n",
    );
    const [parsed] = cutoverLogRows(`\n${doc}\n`);
    expect(Object.keys(parsed ?? {})).toEqual([
      "Date",
      "Run",
      "Operator",
      "Staging project and scratch repository",
      "Result",
      "Notes / issue",
    ]);
    expect(parsed).toMatchObject({
      Date: "2026-12-23",
      Run: "Dry run",
      Operator: "jordan-dry-run",
      "Staging project and scratch repository": `${PROJECT}, ${REPO}`,
      Result: "Fail",
    });
    expect(parsed?.["Notes / issue"]).toMatch(/4 pass/);
    expect(parsed?.["Notes / issue"]).toMatch(/6 fail/);
    expect(parsed?.["Notes / issue"]).toMatch(/1 not run/);
  });

  it("calls the run a pass only when every step passed", async () => {
    let results: string | undefined;
    const steps: DryRunStep[] = [...DRY_RUN_STEPS];
    for (const step of steps) {
      const h = harness(
        {
          [`GET ${API}/changes?status=promoted`]: [200, { changes: [] }],
          [`PUT ${API}/merge-freeze`]: [
            // Step 7 lifts the freeze; step 1 and the rollbacks set it first.
            [200, step === "7" ? { frozen: false } : FROZEN_ANSWER[1]],
            [200, { frozen: false }],
          ],
          [`POST ${API}/sync`]:
            step === "5" ? [409, { code: "PUSH_MIRROR_ENABLED" }] : [200, { hasUpdates: false }],
          [`GET ${API}/content?path=.stratum/policy.yaml`]: [200, { value: "merge:\n" }],
          [`GET ${API}/content?path=.stratum/ci.yaml`]: [404, {}],
          [`PUT ${API}/mirror`]: [200, { mirror: { repo: REPO, enabled: step === "5" } }],
          [`GET ${API}/mirror`]: OK_MIRROR(MAIN),
          [`GET ${API}/branches`]: BRANCHES(MAIN),
          [`GET ${API}/changes?status=external`]: [200, { changes: [] }],
        },
        { results, answers: step === "7" ? [CHANGE, "", ""] : [] },
      );
      expect(await runDryRunCommand([step], h.io), `${step}\n${h.out()}`).toBe(0);
      results = h.results();
    }
    const h = harness({}, { env: {}, results });
    expect(await runDryRunCommand(["log"], h.io)).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.out()).toMatch(/\| Dry run \| jordan-dry-run \| .* \| Pass \|/);
    expect(h.out()).toContain(CHANGE);
  });

  it("starts the results afresh for another project or repository", async () => {
    const old = JSON.stringify({
      version: 1,
      project: "@scratch/other",
      repo: REPO,
      steps: { "1": { result: "pass", at: "2026-12-20T00:00:00.000Z" } },
    });
    const h = harness({}, { env: {}, results: old });
    await runDryRunCommand(["4"], h.io);
    expect(h.out()).toMatch(/1 not run/);
  });
});

// ---------------------------------------------------------------------------
// The runbook
// ---------------------------------------------------------------------------

describe("the runbook", () => {
  const runbookLines = new Set(RUNBOOK.split("\n").map((line) => line.trim()));

  it("holds every command the driver prints for a person, as written", () => {
    for (const step of DRY_RUN_STEPS) {
      for (const command of personCommands(step)) {
        for (const line of command.split("\n")) {
          expect(runbookLines.has(line.trim()), `step ${step}: ${line}`).toBe(true);
        }
      }
    }
  });

  it("sends the bodies the runbook gives", () => {
    const bodies = [...RUNBOOK.matchAll(/-d '(\{[^']*\})'/g)].map((m) =>
      JSON.parse(m[1] as string),
    );
    expect(bodies).toContainEqual(FREEZE_BODY);
    expect(bodies).toContainEqual(ROLLBACK_FREEZE_BODY);
    expect(bodies).toContainEqual(UNFREEZE_BODY);
    const mirrorBodies = [...RUNBOOK.matchAll(/-d "(\{\\"repo\\"[^\n]*\})"/g)].map((m) =>
      JSON.parse((m[1] as string).replaceAll('\\"', '"').replace("$REPO", REPO)),
    );
    expect(mirrorBodies).toContainEqual(mirrorOnBody(REPO));
    expect(mirrorBodies).toContainEqual(mirrorOffBody(REPO));
  });

  it("uses the driver in its dry run section", () => {
    const section = RUNBOOK.slice(RUNBOOK.indexOf("\n## Dry run on staging"));
    expect(section).toContain("npm run cutover:dry-run -- ");
    expect(section).toContain(CONFIG_PATH);
  });
});
