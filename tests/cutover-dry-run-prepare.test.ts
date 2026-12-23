/**
 * `npm run cutover:dry-run-prepare` (SI-444): one command that makes the
 * scratch repository, checks the staging App is on it, runs the setup's apply
 * path, imports it into staging and names both in the gitignored local names
 * file. Everything here runs against a fake `gh`, `git` and Stratum; nothing
 * leaves the process and nothing is written to disk.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type GhRun, PRODUCTION_REPO, STAGING_URL } from "../scripts/cutover-check";
import { LOCAL_CONFIG_PATH, parseStagingConfig } from "../scripts/cutover-dry-run";
import {
  type GitRun,
  IMPORT_TRIES,
  type PrepareIo,
  runPrepareCommand,
} from "../scripts/cutover-dry-run-prepare";
import {
  POLICY_COMMIT_MESSAGE,
  type SetupReport,
  type SetupTarget,
} from "../scripts/cutover-dry-run-setup";
import { fakeCredential } from "./helpers/fake-credential";

const ROOT = fileURLToPath(new URL("../", import.meta.url).href);
const TOKEN = fakeCredential("stratum_user_", "7".repeat(32));
const SCRATCH = "acme-scratch/stratum-copy";
const OWNER = "acme-scratch";
const PROJECT = "@scratch/stratum-dry-run";
const STAGING_APP = 902_461;
const PROD_APP = 813_577;
const PROD_MAIN = "a".repeat(40);
const OLD_MAIN = "b".repeat(40);
const POLICY_COMMIT = "e".repeat(40);
const API = `${STAGING_URL}/api/projects/${PROJECT}`;
const SCRATCH_URL = `https://github.com/${SCRATCH}.git`;
const PROD_URL = `https://github.com/${PRODUCTION_REPO}.git`;
const BASE = [
  "--",
  "--scratch-repo",
  SCRATCH,
  "--project",
  PROJECT,
  "--staging-app-id",
  String(STAGING_APP),
];

// ---------------------------------------------------------------------------
// A fake GitHub behind `gh`, a fake `git`, a fake Stratum
// ---------------------------------------------------------------------------

interface World {
  repoExists: boolean;
  repoPrivate: boolean;
  /** The scratch repository's main: undefined while it is empty. */
  scratchMain?: string;
  scratchMessage?: string;
  scratchParents?: string[];
  /** compare/BASE...production main → its status; absent → 404. */
  compare: Record<string, string>;
  /** How many installation reads list no installation before it appears. */
  missingInstallReads: number;
  pushFails?: string;
  importAnswer: [number, unknown];
  statusAnswers: Array<[number, unknown]>;
  setupFails?: boolean;
}

type Answer = [number, unknown];

function world(overrides: Partial<World> = {}): World {
  return {
    repoExists: false,
    repoPrivate: true,
    compare: {},
    missingInstallReads: 0,
    importAnswer: [201, { status: "queued", source: `https://github.com/${SCRATCH}` }],
    statusAnswers: [
      [200, { status: "cloning", sourceUrl: `https://github.com/${SCRATCH}` }],
      [200, { status: "completed", sourceUrl: `https://github.com/${SCRATCH}` }],
    ],
    ...overrides,
  };
}

function reply(status: number, body: unknown): GhRun {
  return {
    stdout: `HTTP/2.0 ${status} X\nContent-Type: application/json\n\n${JSON.stringify(body)}`,
    stderr: status >= 400 ? `gh: (HTTP ${status})` : "",
  };
}

function productionRuleset(): Record<string, unknown> {
  return {
    id: 1,
    name: "Protect Main",
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [{ context: "stratum/evaluation", integration_id: PROD_APP }],
        },
      },
    ],
  };
}

const INSTALLATION = {
  id: 77,
  app_id: STAGING_APP,
  account: { login: OWNER },
  permissions: {
    contents: "write",
    workflows: "write",
    pull_requests: "write",
    checks: "read",
    actions: "read",
  },
  events: ["check_run", "workflow_run"],
  repository_selection: "all",
};

interface Harness {
  io: PrepareIo;
  w: World;
  gh: string[][];
  git: string[][];
  fetches: Array<{ method: string; url: string; body?: unknown; auth?: string; redirect?: string }>;
  prompts: string[];
  written: string[];
  setups: Array<{ target: SetupTarget; apply: boolean }>;
  removed: string[];
  out: () => string;
}

function harness(
  w: World = world(),
  options: { answers?: Array<string | null>; env?: Record<string, string | undefined> } = {},
): Harness {
  const gh: string[][] = [];
  const git: string[][] = [];
  const fetches: Harness["fetches"] = [];
  const prompts: string[] = [];
  const written: string[] = [];
  const setups: Harness["setups"] = [];
  const removed: string[] = [];
  const printed: string[] = [];
  const answers = [...(options.answers ?? [])];
  let installReads = 0;
  let statusReads = 0;
  const prod = `repos/${PRODUCTION_REPO}`;
  const scratch = `repos/${SCRATCH}`;

  const io: PrepareIo = {
    env: options.env ?? { STRATUM_TOKEN: TOKEN },
    tokenFs: { stat: () => ({ mode: 0o100600, isFile: () => true }), read: () => TOKEN },
    readWorkingFile: () => undefined,
    listWorkflowFiles: () => [],
    writeLocalConfig: (text) => written.push(text),
    gh: (args): GhRun => {
      gh.push([...args]);
      if (args[0] === "repo" && args[1] === "create") {
        w.repoExists = true;
        w.repoPrivate = args.includes("--private");
        w.scratchMain = undefined;
        return { stdout: `https://github.com/${SCRATCH}\n`, stderr: "" };
      }
      if (args[0] !== "api" || args.includes("-X")) return reply(404, { message: "unexpected" });
      const path = args[args.length - 1] as string;
      if (path === `${prod}/rulesets?per_page=100`) {
        return reply(200, [{ id: 1, name: "Protect Main" }]);
      }
      if (path === `${prod}/rulesets/1`) return reply(200, productionRuleset());
      if (path === scratch) {
        return w.repoExists
          ? reply(200, { full_name: SCRATCH, private: w.repoPrivate })
          : reply(404, { message: "Not Found" });
      }
      if (path === `${prod}/commits/main`) return reply(200, { sha: PROD_MAIN });
      if (path === `${scratch}/commits/main`) {
        if (w.scratchMain === undefined) return reply(409, { message: "Git Repository is empty." });
        return reply(200, {
          sha: w.scratchMain,
          commit: { message: w.scratchMessage ?? "Some commit" },
          parents: (w.scratchParents ?? []).map((sha) => ({ sha })),
        });
      }
      const compare = new RegExp(`^${prod}/compare/([0-9a-f]{40})\\.\\.\\.([0-9a-f]{40})$`).exec(
        path,
      );
      if (compare) {
        const status = w.compare[compare[1] as string];
        return status ? reply(200, { status }) : reply(404, { message: "Not Found" });
      }
      if (path === `orgs/${OWNER}/installations?per_page=100`) {
        installReads++;
        return reply(200, {
          installations: installReads > w.missingInstallReads ? [INSTALLATION] : [],
        });
      }
      if (path === "user/installations?per_page=100") return reply(200, { installations: [] });
      return reply(404, { message: `unexpected GET ${path}` });
    },
    git: (args): GitRun => {
      git.push([...args]);
      if (args.includes("rev-parse")) return { status: 0, stdout: `${PROD_MAIN}\n`, stderr: "" };
      if (args.includes("push")) {
        if (w.pushFails) return { status: 1, stdout: "", stderr: w.pushFails };
        w.scratchMain = PROD_MAIN;
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    makeTempDir: () => "/tmp/prepare-test-dir",
    removeTempDir: (dir) => removed.push(dir),
    fetch: async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const entry: Harness["fetches"][number] = { method: init.method ?? "GET", url };
      if (typeof init.body === "string") entry.body = JSON.parse(init.body);
      if (headers.Authorization) entry.auth = headers.Authorization;
      if (init.redirect) entry.redirect = init.redirect;
      fetches.push(entry);
      let answer: Answer;
      if (entry.method === "POST" && url === `${API}/import`) answer = w.importAnswer;
      else if (entry.method === "GET" && url === `${API}/import/status`) {
        answer = w.statusAnswers[Math.min(statusReads, w.statusAnswers.length - 1)] as Answer;
        statusReads++;
      } else answer = [599, { error: "unscripted" }];
      return new Response(JSON.stringify(answer[1]), { status: answer[0] });
    },
    prompt: async (question) => {
      prompts.push(question);
      if (answers.length === 0) return null;
      return answers.shift() ?? null;
    },
    sleep: async () => {},
    print: (text) => printed.push(text),
    error: (text) => printed.push(text),
    runSetup: (target, _deps, apply): SetupReport => {
      setups.push({ target, apply });
      return {
        steps: [
          w.setupFails
            ? { status: "fail", step: "Protect Main ruleset", detail: "differs from the plan" }
            : { status: "done", step: "Protect Main ruleset", detail: "created" },
        ],
      };
    },
  };
  return {
    io,
    w,
    gh,
    git,
    fetches,
    prompts,
    written,
    setups,
    removed,
    out: () => printed.join("\n"),
  };
}

function nothingCalled(h: Harness): void {
  expect(h.gh).toEqual([]);
  expect(h.git).toEqual([]);
  expect(h.fetches).toEqual([]);
  expect(h.prompts).toEqual([]);
  expect(h.written).toEqual([]);
  expect(h.setups).toEqual([]);
}

const pushes = (h: Harness) => h.git.filter((args) => args.includes("push"));
const creates = (h: Harness) => h.gh.filter((args) => args[0] === "repo");

// ---------------------------------------------------------------------------
// The scratch repository
// ---------------------------------------------------------------------------

describe("the scratch repository", () => {
  it("creates it, private, when it is missing, and pushes production's main to it", async () => {
    const h = harness();
    const code = await runPrepareCommand(BASE, h.io);
    expect(code, h.out()).toBe(0);
    expect(creates(h)).toEqual([["repo", "create", SCRATCH, "--private"]]);
    const push = pushes(h);
    expect(push).toHaveLength(1);
    const args = push[0] as string[];
    expect(args).toContain(SCRATCH_URL);
    expect(args).toContain(`${PROD_MAIN}:refs/heads/main`);
    expect(args.join(" ")).not.toContain(PRODUCTION_REPO);
    for (const flag of ["--force", "-f", "--mirror", "--all", "--delete"]) {
      expect(args).not.toContain(flag);
    }
    // Production is only fetched from.
    const fetch = h.git.find((a) => a.includes("fetch")) as string[];
    expect(fetch).toContain(PROD_URL);
    for (const call of h.git) {
      if (call.includes(PROD_URL)) expect(call).toContain("fetch");
    }
    expect(h.removed).toEqual(["/tmp/prepare-test-dir"]);
  });

  it("does not create it when it exists, and pushes nothing when its main is production's", async () => {
    const h = harness(world({ repoExists: true, scratchMain: PROD_MAIN }));
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    expect(creates(h)).toEqual([]);
    expect(pushes(h)).toEqual([]);
    expect(h.out()).toMatch(/already holds production's main/);
  });

  it("fast-forwards a main that is behind production's", async () => {
    const h = harness(
      world({ repoExists: true, scratchMain: OLD_MAIN, compare: { [OLD_MAIN]: "ahead" } }),
    );
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    expect(creates(h)).toEqual([]);
    expect(pushes(h)).toHaveLength(1);
  });

  it("pushes to an existing empty repository", async () => {
    const h = harness(world({ repoExists: true }));
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    expect(creates(h)).toEqual([]);
    expect(pushes(h)).toHaveLength(1);
  });

  it.each([
    ["diverged", { [OLD_MAIN]: "diverged" }],
    ["ahead of production", { [OLD_MAIN]: "behind" }],
    ["not in production's history", {}],
  ])("stops when the scratch main has %s, before any write", async (_name, compare) => {
    const h = harness(world({ repoExists: true, scratchMain: OLD_MAIN, compare }));
    const code = await runPrepareCommand(BASE, h.io);
    expect(code, h.out()).toBe(1);
    expect(h.out()).toMatch(/not production's main or an ancestor of it/);
    expect(pushes(h)).toEqual([]);
    expect(h.setups).toEqual([]);
    expect(h.fetches).toEqual([]);
    expect(h.written).toEqual([]);
  });

  it("takes the setup's own policy commit on production's main as prepared earlier", async () => {
    const h = harness(
      world({
        repoExists: true,
        scratchMain: POLICY_COMMIT,
        scratchMessage: POLICY_COMMIT_MESSAGE,
        scratchParents: [PROD_MAIN],
      }),
    );
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    expect(pushes(h)).toEqual([]);
    expect(h.out()).toMatch(/policy commit/);
  });

  it("stops when a created repository is not private", async () => {
    const h = harness();
    const gh = h.io.gh;
    h.io.gh = (args) => {
      const run = gh(args);
      if (args[0] === "repo") h.w.repoPrivate = false;
      return run;
    };
    expect(await runPrepareCommand(BASE, h.io)).toBe(1);
    expect(h.out()).toMatch(/not private/);
    expect(pushes(h)).toEqual([]);
  });

  it("stops when the push is refused, and says how to fix a missing workflow scope", async () => {
    const h = harness(
      world({
        pushFails:
          "refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope",
      }),
    );
    expect(await runPrepareCommand(BASE, h.io)).toBe(1);
    expect(h.out()).toMatch(/gh auth refresh -s workflow/);
    expect(h.setups).toEqual([]);
    expect(h.removed).toEqual(["/tmp/prepare-test-dir"]);
  });
});

// ---------------------------------------------------------------------------
// The staging App
// ---------------------------------------------------------------------------

describe("the staging App", () => {
  it("waits for Enter and checks again when the App is not installed", async () => {
    const h = harness(world({ missingInstallReads: 1 }), { answers: [""] });
    const code = await runPrepareCommand(BASE, h.io);
    expect(code, h.out()).toBe(0);
    expect(h.prompts).toHaveLength(1);
    expect(h.out()).toMatch(
      new RegExp(`install the staging App \\(id ${STAGING_APP}\\) on ${SCRATCH}`, "i"),
    );
    const reads = h.gh.filter((a) => a[2] === `orgs/${OWNER}/installations?per_page=100`);
    expect(reads).toHaveLength(2);
    expect(h.setups).toHaveLength(1);
  });

  it("stops at q, or at the end of input, before the setup", async () => {
    for (const answer of ["q", null]) {
      const h = harness(world({ missingInstallReads: 5 }), { answers: [answer] });
      expect(await runPrepareCommand(BASE, h.io)).toBe(1);
      expect(h.setups).toEqual([]);
      expect(h.fetches).toEqual([]);
      expect(h.written).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// The setup and the import
// ---------------------------------------------------------------------------

describe("the setup and the import", () => {
  it("runs the setup's apply path for the scratch repository, App and project", async () => {
    const h = harness();
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    expect(h.setups).toEqual([
      {
        apply: true,
        target: {
          repo: SCRATCH,
          owner: OWNER,
          name: "stratum-copy",
          stagingAppId: STAGING_APP,
          stratumUrl: STAGING_URL,
          project: PROJECT,
        },
      },
    ]);
  });

  it("a failed setup stops before the import", async () => {
    const h = harness(world({ setupFails: true }));
    expect(await runPrepareCommand(BASE, h.io)).toBe(1);
    expect(h.fetches).toEqual([]);
    expect(h.written).toEqual([]);
  });

  it("sends the import with the token in the header only, and waits for it", async () => {
    const h = harness();
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    const [post, ...polls] = h.fetches;
    expect(post).toEqual({
      method: "POST",
      url: `${API}/import`,
      body: { url: `https://github.com/${SCRATCH}`, branch: "main" },
      auth: `Bearer ${TOKEN}`,
      redirect: "error",
    });
    expect(polls.map((p) => `${p.method} ${p.url}`)).toEqual([
      `GET ${API}/import/status`,
      `GET ${API}/import/status`,
    ]);
    expect(h.out()).toMatch(/import: cloning/);
    expect(h.out()).toMatch(/import: completed/);
  });

  it.each([
    [
      "a failed import",
      world({ statusAnswers: [[200, { status: "failed", errors: [{ error: "clone failed" }] }]] }),
    ],
    ["a cancelled import", world({ statusAnswers: [[200, { status: "cancelled" }]] })],
    ["a refused import", world({ importAnswer: [403, { error: "Forbidden" }] })],
    [
      "an existing project that imports another repository",
      world({ importAnswer: [200, { source: "https://github.com/acme/other" }] }),
    ],
    ["an import that never finishes", world({ statusAnswers: [[200, { status: "processing" }]] })],
  ])("%s stops before the local file is written", async (_name, w) => {
    const h = harness(w);
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(1);
    expect(h.written).toEqual([]);
    expect(h.out()).not.toMatch(/cutover-staging\.local\.json now names/);
  });

  it("stops waiting after a set number of status reads", async () => {
    const h = harness(world({ statusAnswers: [[200, { status: "processing" }]] }));
    await runPrepareCommand(BASE, h.io);
    expect(h.fetches.filter((f) => f.method === "GET")).toHaveLength(IMPORT_TRIES);
  });
});

// ---------------------------------------------------------------------------
// The local names file
// ---------------------------------------------------------------------------

describe("the local names file", () => {
  it("holds the names only, and reads back as the driver reads it", async () => {
    const h = harness();
    expect(await runPrepareCommand(BASE, h.io), h.out()).toBe(0);
    expect(h.written).toHaveLength(1);
    const text = h.written[0] as string;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["note", "project", "repo", "stratumUrl"]);
    expect(parsed).toMatchObject({ stratumUrl: STAGING_URL, project: PROJECT, repo: SCRATCH });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toMatch(/stratum_(user|agent)_|Bearer/i);
    const config = parseStagingConfig(text, LOCAL_CONFIG_PATH);
    expect(config.ok).toBe(true);
  });

  it("prints the one-line change to the committed file for whoever records the names", async () => {
    const h = harness();
    await runPrepareCommand(BASE, h.io);
    expect(h.out()).toContain(
      `ops/cutover-staging.json: "project": "${PROJECT}", "repo": "${SCRATCH}"`,
    );
    expect(h.out()).toMatch(/gap 13/);
  });
});

// ---------------------------------------------------------------------------
// Refusals, --plan and output
// ---------------------------------------------------------------------------

describe("refusals", () => {
  const swap = (option: string, value: string): string[] => {
    const args = [...BASE];
    const at = args.indexOf(option);
    if (at === -1) return [...args, option, value];
    args[at + 1] = value;
    return args;
  };
  const refused: Array<[string, string[], RegExp]> = [
    ["production's repository", swap("--scratch-repo", PRODUCTION_REPO), /production/],
    [
      "production's repository, other case",
      swap("--scratch-repo", "Stratum-Eng/STRATUM"),
      /production/,
    ],
    [
      "the placeholder repository",
      swap("--scratch-repo", "owner/scratch-repository"),
      /placeholder/,
    ],
    ["production's project", swap("--project", "@stratum/stratum"), /production/],
    ["production's project, other case", swap("--project", "@Stratum/Stratum"), /production/],
    [
      "the placeholder project",
      swap("--project", "@staging-namespace/scratch-project"),
      /placeholder/,
    ],
    ["production's URL", [...BASE, "--stratum-url", "https://app.usestratum.dev/"], /production/],
    ["another URL", [...BASE, "--stratum-url", "https://example.com"], /staging/],
    ["a malformed repository", swap("--scratch-repo", "acme;rm -rf/x"), /owner\/name/],
    ["a malformed project", swap("--project", "scratch"), /project/],
    ["a malformed App id", swap("--staging-app-id", "12a"), /numeric/],
    ["--production", [...BASE, "--production"], /staging only/],
    ["a token argument", [...BASE, `--token=${TOKEN}`], /token/],
    ["an unknown option", [...BASE, "--force"], /unknown option/],
    ["a missing project", BASE.slice(0, 3).concat(BASE.slice(5)), /required/],
  ];
  it.each(refused)("refuses %s before any call", async (_name, argv, message) => {
    const h = harness();
    const code = await runPrepareCommand(argv, h.io);
    expect(code).toBe(2);
    expect(h.out()).toMatch(message);
    expect(h.out()).not.toContain(TOKEN);
    nothingCalled(h);
  });

  it("refuses them with --plan too", async () => {
    const h = harness();
    expect(
      await runPrepareCommand([...swap("--scratch-repo", PRODUCTION_REPO), "--plan"], h.io),
    ).toBe(2);
    nothingCalled(h);
  });

  it("needs a token before any call, and refuses a token file others can read", async () => {
    const none = harness(world(), { env: {} });
    expect(await runPrepareCommand(BASE, none.io)).toBe(2);
    nothingCalled(none);
    const loose = harness();
    loose.io.tokenFs = { stat: () => ({ mode: 0o100644, isFile: () => true }), read: () => TOKEN };
    expect(await runPrepareCommand([...BASE, "--token-file", "/tmp/auth"], loose.io)).toBe(2);
    nothingCalled(loose);
  });

  it("refuses production's App id after only reading production's ruleset", async () => {
    const h = harness();
    const code = await runPrepareCommand(swap("--staging-app-id", String(PROD_APP)), h.io);
    expect(code).toBe(2);
    expect(h.out()).toMatch(/production's App id/);
    for (const args of h.gh) {
      expect(args.slice(0, 2)).toEqual(["api", "-i"]);
      expect(args).toHaveLength(3);
      expect(args[2]).toMatch(/^repos\/stratum-eng\/stratum\/rulesets/);
    }
    expect(h.git).toEqual([]);
    expect(h.fetches).toEqual([]);
    expect(h.written).toEqual([]);
  });
});

describe("--plan", () => {
  it("prints every call and GitHub action and makes none, without a token", async () => {
    const h = harness(world(), { env: {} });
    const code = await runPrepareCommand([...BASE, "--plan"], h.io);
    expect(code, h.out()).toBe(0);
    nothingCalled(h);
    const out = h.out();
    expect(out).toContain(`gh repo create ${SCRATCH} --private`);
    expect(out).toContain("git fetch");
    expect(out).toContain(PROD_URL);
    expect(out).toContain(`git push ${SCRATCH_URL}`);
    expect(out).toContain(`orgs/${OWNER}/installations`);
    expect(out).toMatch(/cutover:dry-run-setup.*--apply/);
    expect(out).toContain(`POST ${API}/import`);
    expect(out).toContain(`GET ${API}/import/status`);
    expect(out).toContain(LOCAL_CONFIG_PATH);
  });
});

describe("output", () => {
  it("never prints the token, even when Stratum or git echo it", async () => {
    const h = harness(
      world({
        statusAnswers: [[200, { status: "failed", errors: [{ error: `bad ${TOKEN}` }] }]],
      }),
    );
    await runPrepareCommand(BASE, h.io);
    expect(h.out()).toContain("failed");
    expect(h.out()).not.toContain(TOKEN);
    const g = harness(world({ pushFails: `remote: ${TOKEN}` }));
    await runPrepareCommand(BASE, g.io);
    expect(g.out()).not.toContain(TOKEN);
  });

  it("spawns gh and git with argument arrays only, the token in none of them", async () => {
    const h = harness();
    await runPrepareCommand(BASE, h.io);
    for (const args of [...h.gh, ...h.git]) {
      expect(args.join(" ")).not.toContain(TOKEN);
      expect(Array.isArray(args)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// The runbook, the ignore file, the script
// ---------------------------------------------------------------------------

describe("the runbook and the repository", () => {
  const runbook = readFileSync(join(ROOT, "docs/developer/forge-mode-cutover.md"), "utf8");
  it("starts its dry run section with this command", () => {
    const section = runbook.slice(runbook.indexOf("\n## Dry run on staging"));
    const firstBlock = /```bash\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
    expect(firstBlock).toContain("npm run cutover:dry-run-prepare -- --scratch-repo");
    expect(firstBlock).toContain("--staging-app-id");
    // The manual steps stay as the reference.
    expect(section).toContain("npm run cutover:dry-run-setup -- --scratch-repo");
  });

  it("names the local file in gap 13", () => {
    const gap = runbook.slice(runbook.indexOf("\n13. "), runbook.indexOf("\n14. "));
    expect(gap).toContain(LOCAL_CONFIG_PATH);
    expect(gap).toContain("cutover:dry-run-prepare");
  });

  it("keeps the local file out of git", () => {
    const ignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
    expect(ignore.split("\n")).toContain(LOCAL_CONFIG_PATH);
  });

  it("has an npm script", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["cutover:dry-run-prepare"]).toContain(
      "scripts/cutover-dry-run-prepare-run.ts",
    );
  });
});
