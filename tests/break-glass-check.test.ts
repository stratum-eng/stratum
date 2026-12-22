import { describe, expect, it, vi } from "vitest";
import {
  type BreakGlassDeps,
  type BreakGlassIo,
  type GitRun,
  githubRepoFromRemote,
  lockfileMismatches,
  parseBreakGlassArgs,
  RESYNC_DRY_RUN_BODY,
  runBreakGlassCommand,
  TEAM_PLACEHOLDER,
} from "../scripts/break-glass-check";
import {
  FORCE_PUSH_RULESET,
  type GhRun,
  PRODUCTION_PROJECT,
  PRODUCTION_REPO,
  PRODUCTION_URL,
  STAGING_URL,
} from "../scripts/cutover-check";
import { fakeCredential } from "./helpers/fake-credential";

const TOKEN = fakeCredential("stratum_user_", "7".repeat(32));
const CF_TOKEN = fakeCredential("cfut_", "Q".repeat(36));
const HEAD = "c".repeat(40);
const PROJECT = "@staging-team/break-glass-drill";
const REPO = "drill-owner/drill-mirror";
const TEAM = "break-glass";
const CWD = "/work/drill-mirror";
const FORCE_ID = 777;
const PROTECT_ID = 555;
const ARGV = [
  "--",
  "--project",
  PROJECT,
  "--repo",
  REPO,
  "--stratum-url",
  STAGING_URL,
  "--team",
  TEAM,
];

const LOCK = JSON.stringify({
  name: "stratum",
  lockfileVersion: 3,
  packages: {
    "": { name: "stratum", dependencies: { yaml: "^2" } },
    "node_modules/yaml": { version: "2.8.0" },
    "node_modules/@esbuild/win32-x64": { version: "0.25.0", optional: true, os: ["win32"] },
  },
});
const HIDDEN = JSON.stringify({
  name: "stratum",
  lockfileVersion: 3,
  packages: { "node_modules/yaml": { version: "2.8.0" } },
});

interface World {
  mirror: { status: number; body: unknown };
  resync: { status: number; body: unknown };
  gh: Record<string, { status: number; body: unknown }>;
  git: Record<string, GitRun>;
  files: Record<string, string>;
  dirs: Set<string>;
  verify: Record<string, { status: number; body: unknown }>;
  env: Record<string, string | undefined>;
  fetchThrows?: string;
}

function ok(stdout: string): GitRun {
  return { status: 0, stdout, stderr: "" };
}

function readyWorld(): World {
  return {
    mirror: {
      status: 200,
      body: {
        mirror: {
          repo: REPO,
          enabled: true,
          state: "ok",
          pending: false,
          lastPushedSha: HEAD,
          lastError: null,
        },
      },
    },
    resync: {
      status: 200,
      body: {
        dryRun: true,
        status: "up-to-date",
        branch: "main",
        projectSha: HEAD,
        upstreamSha: HEAD,
        commits: [],
        commitCount: 0,
      },
    },
    gh: {
      [`repos/${REPO}/rulesets?per_page=100`]: {
        status: 200,
        body: [
          { id: PROTECT_ID, name: "Protect Main" },
          { id: FORCE_ID, name: FORCE_PUSH_RULESET },
        ],
      },
      [`repos/${REPO}/rulesets/${FORCE_ID}`]: {
        status: 200,
        body: {
          id: FORCE_ID,
          name: FORCE_PUSH_RULESET,
          target: "branch",
          enforcement: "active",
          bypass_actors: [],
          conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
          rules: [{ type: "non_fast_forward" }],
        },
      },
      [`repos/${REPO}/rules/branches/main`]: {
        status: 200,
        body: [
          { type: "deletion", ruleset_id: PROTECT_ID },
          { type: "update", ruleset_id: PROTECT_ID },
          { type: "non_fast_forward", ruleset_id: FORCE_ID },
        ],
      },
      [`orgs/drill-owner/teams/${TEAM}`]: {
        status: 200,
        body: { id: 9001, slug: TEAM, members_count: 1 },
      },
    },
    git: {
      "rev-parse --show-toplevel": ok(`${CWD}\n`),
      "remote get-url origin": ok(`git@github.com:${REPO}.git\n`),
      "symbolic-ref --quiet --short HEAD": ok("main\n"),
      "status --porcelain": ok(""),
      "rev-parse HEAD": ok(`${HEAD}\n`),
    },
    files: {
      [`${CWD}/package-lock.json`]: LOCK,
      [`${CWD}/node_modules/.package-lock.json`]: HIDDEN,
    },
    dirs: new Set([`${CWD}/node_modules`]),
    verify: {
      "https://api.cloudflare.com/client/v4/user/tokens/verify": {
        status: 200,
        body: {
          success: true,
          errors: [],
          result: { id: "abc", status: "active", expires_on: "2027-03-01T00:00:00Z" },
        },
      },
    },
    env: { STRATUM_TOKEN: TOKEN, CLOUDFLARE_API_TOKEN: CF_TOKEN },
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function harness(world: World) {
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const ghCalls: string[][] = [];
  const gitCalls: string[][] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    fetchCalls.push({ url, init });
    if (world.fetchThrows !== undefined) throw new Error(world.fetchThrows);
    if (url === `${STAGING_URL}/api/projects/${PROJECT}/mirror`) {
      return json(world.mirror.status, world.mirror.body);
    }
    if (url === `${STAGING_URL}/api/projects/${PROJECT}/resync`) {
      return json(world.resync.status, world.resync.body);
    }
    const verify = world.verify[url];
    if (verify) return json(verify.status, verify.body);
    return json(404, { error: "not found" });
  });
  const gh = vi.fn((args: readonly string[]): GhRun => {
    ghCalls.push([...args]);
    const path = args[args.length - 1] as string;
    const reply = world.gh[path] ?? { status: 404, body: { message: "Not Found" } };
    return {
      stdout: `HTTP/2.0 ${reply.status} X\nContent-Type: application/json\n\n${JSON.stringify(reply.body)}`,
      stderr: "",
    };
  });
  const git = vi.fn((args: readonly string[]): GitRun => {
    gitCalls.push([...args]);
    return world.git[args.join(" ")] ?? { status: 128, stdout: "", stderr: "fatal" };
  });
  const depsFactory = vi.fn(
    (): Omit<BreakGlassDeps, "token" | "cloudflareToken" | "cloudflareAccountId"> => ({
      gh,
      fetch,
      git,
      exists: (path) => world.dirs.has(path) || path in world.files,
      readFile: (path) => world.files[path],
      cwd: CWD,
      now: () => new Date("2026-12-22T00:00:00Z"),
    }),
  );
  const stat = vi.fn(() => ({ mode: 0o100600, isFile: () => true }));
  const read = vi.fn(() => TOKEN);
  const io: BreakGlassIo = { env: world.env, tokenFs: { stat, read }, deps: depsFactory };
  return { io, fetch, gh, git, depsFactory, stat, read, fetchCalls, ghCalls, gitCalls };
}

async function run(world: World, argv: readonly string[] = ARGV) {
  const h = harness(world);
  const outcome = await runBreakGlassCommand(argv, h.io);
  const lines = outcome.output.split("\n");
  const line = (item: string) => lines.find((l) => l.includes(`] ${item}:`)) ?? "";
  const failing = lines.filter((l) => l.startsWith("[fail]"));
  return { ...h, outcome, lines, line, failing };
}

const ITEMS = [
  "Push mirror",
  "Resync dry run",
  `${FORCE_PUSH_RULESET} ruleset`,
  "Maintainer team",
  "Local clone",
  "Deploy token",
];

describe("break-glass:check, all items ready", () => {
  it("passes every item and exits 0", async () => {
    const r = await run(readyWorld());
    expect(r.outcome.code).toBe(0);
    expect(r.outcome.error).toBeUndefined();
    for (const item of ITEMS) expect(r.line(item)).toMatch(/^\[pass\]/);
    expect(r.outcome.output).toContain("6 pass, 0 fail, 0 skipped");
    expect(r.line("Deploy token")).toContain("expires 2027-03-01T00:00:00Z (in 69 days)");
    expect(r.line("Maintainer team")).toContain("id 9001");
    expect(r.line("Local clone")).toContain("node_modules matches package-lock.json");
  });

  it("sends the tokens in headers only, and the resync as a fixed dry-run body", async () => {
    const r = await run(readyWorld());
    for (const call of r.fetchCalls) {
      expect(call.url).not.toContain(TOKEN);
      expect(call.url).not.toContain(CF_TOKEN);
      expect(call.init.redirect).toBe("error");
    }
    const resync = r.fetchCalls.filter((call) => call.url.endsWith("/resync"));
    expect(resync).toHaveLength(1);
    expect(resync[0]?.init.method).toBe("POST");
    expect(resync[0]?.init.body).toBe(RESYNC_DRY_RUN_BODY);
    expect(JSON.parse(RESYNC_DRY_RUN_BODY)).toEqual({ dryRun: true });
    const headers = resync[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    // Every other Stratum and Cloudflare call is a GET.
    for (const call of r.fetchCalls.filter((c) => !c.url.endsWith("/resync"))) {
      expect(call.init.method).toBe("GET");
    }
    const verify = r.fetchCalls.find((call) => call.url.includes("cloudflare"));
    expect(((verify?.init.headers ?? {}) as Record<string, string>).Authorization).toBe(
      `Bearer ${CF_TOKEN}`,
    );
    // gh only ever reads: `gh api -i <path>`.
    for (const args of r.ghCalls) {
      expect(args.slice(0, 2)).toEqual(["api", "-i"]);
      expect(args).toHaveLength(3);
    }
    // git only ever prints.
    for (const args of r.gitCalls) {
      expect(["rev-parse", "remote", "symbolic-ref", "status"]).toContain(args[0]);
    }
  });

  it("skips the deploy token when CLOUDFLARE_API_TOKEN is not set, and still exits 0", async () => {
    const world = readyWorld();
    world.env = { STRATUM_TOKEN: TOKEN };
    const r = await run(world);
    expect(r.outcome.code).toBe(0);
    expect(r.line("Deploy token")).toMatch(/^\[skip\].*CLOUDFLARE_API_TOKEN is not set/);
    expect(r.fetchCalls.some((call) => call.url.includes("cloudflare"))).toBe(false);
  });

  it("verifies an account-owned token at its account when the user endpoint refuses it", async () => {
    const world = readyWorld();
    const account = "0123456789abcdef0123456789abcdef";
    world.env.CLOUDFLARE_ACCOUNT_ID = account;
    const userUrl = "https://api.cloudflare.com/client/v4/user/tokens/verify";
    const accountUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/tokens/verify`;
    world.verify[accountUrl] = world.verify[userUrl] as { status: number; body: unknown };
    world.verify[userUrl] = {
      status: 401,
      body: { success: false, errors: [{ code: 1000, message: "Invalid API Token" }] },
    };
    const r = await run(world);
    expect(r.line("Deploy token")).toMatch(/^\[pass\] Deploy token: active/);
  });
});

describe("break-glass:check, each item failing on its own", () => {
  const cases: Array<[string, string, (world: World) => void, RegExp]> = [
    [
      "mirror not configured",
      "Push mirror",
      (w) => {
        w.mirror.body = { mirror: null };
      },
      /not configured: set up the push mirror/,
    ],
    [
      "mirror diverged",
      "Push mirror",
      (w) => {
        w.mirror.body = {
          mirror: {
            repo: REPO,
            enabled: true,
            state: "diverged",
            pending: false,
            lastError: "tag v1 moved",
          },
        };
      },
      /state "diverged", lastError: tag v1 moved: fix the cause, then choose Resume mirror/,
    ],
    [
      "mirror paused",
      "Push mirror",
      (w) => {
        w.mirror.body = { mirror: { repo: REPO, enabled: false, state: "ok", pending: false } };
      },
      /paused: choose Resume mirror/,
    ],
    [
      "mirror to another repository",
      "Push mirror",
      (w) => {
        w.mirror.body = { mirror: { repo: "someone/else", enabled: true, state: "ok" } };
      },
      /pushes to "someone\/else", not drill-owner\/drill-mirror/,
    ],
    [
      "mirror unreadable",
      "Push mirror",
      (w) => {
        w.mirror = { status: 401, body: { error: "Unauthorized" } };
      },
      /could not read the project's mirror: HTTP 401/,
    ],
    [
      "resync refused for an OAuth grant",
      "Resync dry run",
      (w) => {
        w.resync = {
          status: 403,
          body: { dryRun: true, code: "ADMIN_REQUIRES_DIRECT_CREDENTIAL", error: "Use a token" },
        };
      },
      /refused: HTTP 403 ADMIN_REQUIRES_DIRECT_CREDENTIAL \(Use a token\): an OAuth grant can't run a resync/,
    ],
    [
      "resync refused, App not installed",
      "Resync dry run",
      (w) => {
        w.resync = { status: 409, body: { dryRun: true, code: "GITHUB_APP_NOT_INSTALLED" } };
      },
      /409 GITHUB_APP_NOT_INSTALLED: install Stratum's GitHub App/,
    ],
    [
      "resync would fast-forward",
      "Resync dry run",
      (w) => {
        w.resync.body = {
          dryRun: true,
          status: "would-fast-forward",
          projectSha: HEAD,
          upstreamSha: "d".repeat(40),
          commitCount: 2,
        };
      },
      /would fast-forward 2 commits .*GitHub is ahead of the project/,
    ],
    [
      "resync answer not marked as a dry run",
      "Resync dry run",
      (w) => {
        w.resync.body = { status: "fast-forwarded" };
      },
      /not marked dryRun: true/,
    ],
    [
      "force-push ruleset missing",
      `${FORCE_PUSH_RULESET} ruleset`,
      (w) => {
        w.gh[`repos/${REPO}/rulesets?per_page=100`] = {
          status: 200,
          body: [{ id: PROTECT_ID, name: "Protect Main" }],
        };
      },
      /not found: create "Block force pushes on main" with non_fast_forward only and an empty bypass list/,
    ],
    [
      "force-push ruleset with a bypass",
      `${FORCE_PUSH_RULESET} ruleset`,
      (w) => {
        const rs = w.gh[`repos/${REPO}/rulesets/${FORCE_ID}`]?.body as Record<string, unknown>;
        rs.bypass_actors = [{ actor_id: 1, actor_type: "Team", bypass_mode: "always" }];
      },
      /1 bypass actors: empty its bypass list/,
    ],
    [
      "force-push ruleset whose bypass list GitHub hides",
      `${FORCE_PUSH_RULESET} ruleset`,
      (w) => {
        const rs = w.gh[`repos/${REPO}/rulesets/${FORCE_ID}`]?.body as Record<string, unknown>;
        rs.bypass_actors = undefined;
      },
      /no bypass list.*repository admin/,
    ],
    [
      "force-push ruleset holding other rules",
      `${FORCE_PUSH_RULESET} ruleset`,
      (w) => {
        const rs = w.gh[`repos/${REPO}/rulesets/${FORCE_ID}`]?.body as Record<string, unknown>;
        rs.rules = [{ type: "non_fast_forward" }, { type: "update" }];
      },
      /rules \[non_fast_forward, update\], expected \[non_fast_forward\] only/,
    ],
    [
      "force pushes blocked in Protect Main too",
      `${FORCE_PUSH_RULESET} ruleset`,
      (w) => {
        const rules = w.gh[`repos/${REPO}/rules/branches/main`]?.body as unknown[];
        rules.push({ type: "non_fast_forward", ruleset_id: PROTECT_ID });
      },
      /non_fast_forward also comes from ruleset 555/,
    ],
    [
      "team not given",
      "Maintainer team",
      () => {},
      /no team given.*create the team .* and record its slug and id/,
    ],
    [
      "team still the placeholder",
      "Maintainer team",
      () => {},
      /still the runbook's placeholder <team-slug>: create the team/,
    ],
    [
      "team missing on GitHub",
      "Maintainer team",
      (w) => {
        delete w.gh[`orgs/drill-owner/teams/${TEAM}`];
      },
      /no team break-glass in drill-owner \(HTTP 404.*create the team/,
    ],
    [
      "team with more than the maintainer",
      "Maintainer team",
      (w) => {
        w.gh[`orgs/drill-owner/teams/${TEAM}`] = {
          status: 200,
          body: { id: 9001, members_count: 3 },
        };
      },
      /has 3 members: the break-glass team holds the maintainer only/,
    ],
    [
      "team whose member count GitHub does not give",
      "Maintainer team",
      (w) => {
        w.gh[`orgs/drill-owner/teams/${TEAM}`] = { status: 200, body: { id: 9001 } };
      },
      /exists, but GitHub did not say how many members it has/,
    ],
    [
      "not a clone",
      "Local clone",
      (w) => {
        w.git["rev-parse --show-toplevel"] = { status: 128, stdout: "", stderr: "fatal" };
      },
      /not a git clone: run this from the top of a clone of drill-owner\/drill-mirror/,
    ],
    [
      "a clone of another repository",
      "Local clone",
      (w) => {
        w.git["remote get-url origin"] = ok("https://github.com/someone/fork.git\n");
      },
      /origin is someone\/fork, not drill-owner\/drill-mirror/,
    ],
    [
      "dirty clone",
      "Local clone",
      (w) => {
        w.git["status --porcelain"] = ok(" M src/index.ts\n?? notes.txt\n");
      },
      /not clean, 2 changed or untracked \(src\/index.ts, notes.txt\)/,
    ],
    [
      "clone on another branch",
      "Local clone",
      (w) => {
        w.git["symbolic-ref --quiet --short HEAD"] = ok("fix-it\n");
      },
      /on branch fix-it, not main: git switch main/,
    ],
    [
      "no node_modules",
      "Local clone",
      (w) => {
        w.dirs.clear();
        delete w.files[`${CWD}/node_modules/.package-lock.json`];
      },
      /no node_modules: run npm ci now/,
    ],
    [
      "node_modules out of date",
      "Local clone",
      (w) => {
        w.files[`${CWD}/node_modules/.package-lock.json`] = JSON.stringify({
          packages: { "node_modules/yaml": { version: "2.7.0" } },
        });
      },
      /node_modules does not match package-lock.json \(1: node_modules\/yaml has version 2.7.0, package-lock.json says 2.8.0\): run npm ci/,
    ],
    [
      "deploy token not active",
      "Deploy token",
      (w) => {
        w.verify["https://api.cloudflare.com/client/v4/user/tokens/verify"] = {
          status: 200,
          body: {
            success: true,
            result: { status: "disabled", expires_on: "2027-01-01T00:00:00Z" },
          },
        };
      },
      /the token is "disabled", not active: make a new one/,
    ],
    [
      "deploy token without an expiry",
      "Deploy token",
      (w) => {
        w.verify["https://api.cloudflare.com/client/v4/user/tokens/verify"] = {
          status: 200,
          body: { success: true, result: { status: "active" } },
        };
      },
      /it never expires: the runbook asks for an expiry/,
    ],
    [
      "deploy token refused",
      "Deploy token",
      (w) => {
        w.verify["https://api.cloudflare.com/client/v4/user/tokens/verify"] = {
          status: 401,
          body: { success: false, errors: [{ code: 1000, message: "Invalid API Token" }] },
        };
      },
      /Cloudflare did not verify the token: HTTP 401 \(Invalid API Token\)/,
    ],
  ];

  for (const [name, item, change, message] of cases) {
    it(`fails "${item}" alone: ${name}`, async () => {
      const world = readyWorld();
      change(world);
      let argv: readonly string[] = ARGV;
      if (name === "team not given") argv = ARGV.slice(0, -2);
      if (name === "team still the placeholder") argv = [...ARGV.slice(0, -1), TEAM_PLACEHOLDER];
      const r = await run(world, argv);
      expect(r.outcome.code).toBe(1);
      expect(r.failing).toHaveLength(1);
      expect(r.line(item)).toMatch(/^\[fail\]/);
      expect(r.line(item)).toMatch(message);
      for (const other of ITEMS.filter((i) => i !== item)) {
        expect(r.line(other)).toMatch(/^\[pass\]/);
      }
    });
  }
});

describe("break-glass:check never prints a token", () => {
  it("redacts both tokens wherever a reply, an error or a remote URL carries them", async () => {
    const world = readyWorld();
    world.mirror.body = {
      mirror: {
        repo: REPO,
        enabled: true,
        state: "failed",
        lastError: `push refused for Bearer ${TOKEN}`,
      },
    };
    world.resync = { status: 500, body: { error: `boom ${TOKEN} and ${CF_TOKEN}` } };
    world.verify["https://api.cloudflare.com/client/v4/user/tokens/verify"] = {
      status: 400,
      body: { success: false, errors: [{ message: `bad token ${CF_TOKEN}` }] },
    };
    world.git["remote get-url origin"] = ok(
      `https://x-access-token:${CF_TOKEN}@github.com/${REPO}.git\n`,
    );
    const r = await run(world);
    expect(r.outcome.code).toBe(1);
    expect(r.outcome.output).not.toContain(TOKEN);
    expect(r.outcome.output).not.toContain(CF_TOKEN);
    expect(r.outcome.output).toContain("[redacted]");
    expect(r.line("Local clone")).toMatch(/holds a user name or password, which may be a token/);
  });

  it("redacts a token in a failed request's error text", async () => {
    const world = readyWorld();
    world.fetchThrows = `connect failed with ${TOKEN} / ${CF_TOKEN}`;
    const r = await run(world);
    expect(r.outcome.code).toBe(1);
    expect(r.outcome.output).not.toContain(TOKEN);
    expect(r.outcome.output).not.toContain(CF_TOKEN);
    expect(r.line("Push mirror")).toMatch(/^\[fail\].*request failed/);
    expect(r.line("Deploy token")).toMatch(/^\[fail\].*request failed/);
  });

  it("refuses a token given as an argument, without echoing it", async () => {
    for (const name of ["--token", "--cloudflare-token", "--api-token"]) {
      const r = await run(readyWorld(), [...ARGV, `${name}=${CF_TOKEN}`]);
      expect(r.outcome.code).toBe(2);
      expect(r.outcome.error).toContain("is not accepted");
      expect(r.outcome.error).not.toContain(CF_TOKEN);
      expect(r.depsFactory).not.toHaveBeenCalled();
    }
  });
});

describe("break-glass:check refuses production without --production", () => {
  it("refuses a production URL before reading the token or making any call", async () => {
    const argv = [
      "--project",
      PRODUCTION_PROJECT,
      "--repo",
      PRODUCTION_REPO,
      "--stratum-url",
      PRODUCTION_URL,
      "--team",
      TEAM,
      "--token-file",
      "/home/me/.stratum-auth",
    ];
    const r = await run(readyWorld(), argv);
    expect(r.outcome.code).toBe(2);
    expect(r.outcome.error).toContain("is production: pass --production");
    expect(r.outcome.output).toBe("");
    expect(r.depsFactory).not.toHaveBeenCalled();
    expect(r.stat).not.toHaveBeenCalled();
    expect(r.read).not.toHaveBeenCalled();
    expect(r.fetch).not.toHaveBeenCalled();
    expect(r.gh).not.toHaveBeenCalled();
    expect(r.git).not.toHaveBeenCalled();
  });

  it("refuses the staging URL with production's project", async () => {
    const argv = ["--project", PRODUCTION_PROJECT, "--repo", REPO, "--stratum-url", STAGING_URL];
    const r = await run(readyWorld(), argv);
    expect(r.outcome.code).toBe(2);
    expect(r.depsFactory).not.toHaveBeenCalled();
  });

  it("runs against production with --production", async () => {
    const argv = [
      "--project",
      PRODUCTION_PROJECT,
      "--repo",
      PRODUCTION_REPO,
      "--stratum-url",
      PRODUCTION_URL,
      "--production",
    ];
    const r = await run(readyWorld(), argv);
    expect(r.outcome.code).toBe(1);
    expect(r.outcome.output).toContain("Break-glass check (PRODUCTION)");
    expect(r.depsFactory).toHaveBeenCalled();
    expect(r.fetchCalls[0]?.url).toBe(`${PRODUCTION_URL}/api/projects/@stratum/stratum/mirror`);
  });

  it("refuses to run with no Stratum token", async () => {
    const world = readyWorld();
    world.env = {};
    const r = await run(world);
    expect(r.outcome.code).toBe(2);
    expect(r.outcome.error).toContain("no token");
    expect(r.depsFactory).not.toHaveBeenCalled();
  });
});

describe("parseBreakGlassArgs", () => {
  it("needs the project, repository and URL, and takes no positional words", () => {
    expect(parseBreakGlassArgs(["--project", PROJECT]).ok).toBe(false);
    expect(parseBreakGlassArgs([...ARGV, "extra"]).ok).toBe(false);
    expect(parseBreakGlassArgs([...ARGV, "--change", "chg_x"]).ok).toBe(false);
    const parsed = parseBreakGlassArgs(ARGV);
    expect(parsed).toEqual({
      ok: true,
      value: {
        project: PROJECT,
        repo: REPO,
        stratumUrl: STAGING_URL,
        production: false,
        team: TEAM,
      },
    });
  });
});

describe("githubRepoFromRemote", () => {
  it("reads the usual remote forms", () => {
    expect(githubRepoFromRemote("git@github.com:o/r.git")).toEqual({
      repo: "o/r",
      credentials: false,
    });
    expect(githubRepoFromRemote("https://github.com/o/r")).toEqual({
      repo: "o/r",
      credentials: false,
    });
    expect(githubRepoFromRemote("https://github.com/o/r.git/")).toEqual({
      repo: "o/r",
      credentials: false,
    });
    expect(githubRepoFromRemote("ssh://git@github.com/o/r.git")).toEqual({
      repo: "o/r",
      credentials: false,
    });
  });

  it("flags credentials and other hosts", () => {
    expect(githubRepoFromRemote(`https://${CF_TOKEN}@github.com/o/r.git`)).toEqual({
      repo: "o/r",
      credentials: true,
    });
    expect(githubRepoFromRemote("https://gitlab.com/o/r.git").repo).toBeUndefined();
    expect(githubRepoFromRemote("not a url").repo).toBeUndefined();
  });
});

describe("lockfileMismatches", () => {
  it("accepts an install that skipped optional packages for other platforms", () => {
    expect(lockfileMismatches(LOCK, HIDDEN)).toEqual([]);
  });

  it("names a missing required package and an extra one", () => {
    const hidden = JSON.stringify({ packages: { "node_modules/left-pad": { version: "1.0.0" } } });
    expect(lockfileMismatches(LOCK, hidden)).toEqual([
      "node_modules/left-pad is installed but not in package-lock.json",
      "node_modules/yaml is missing",
    ]);
  });

  it("names a package installed from another source or with another hash", () => {
    const lock = JSON.stringify({
      packages: {
        "node_modules/yaml": {
          version: "2.8.0",
          resolved: "https://registry.npmjs.org/yaml/-/yaml-2.8.0.tgz",
          integrity: "sha512-good",
        },
        "node_modules/ms": { version: "2.1.3", integrity: "sha512-ms" },
      },
    });
    const hidden = JSON.stringify({
      packages: {
        "node_modules/yaml": {
          version: "2.8.0",
          resolved: "https://example.com/yaml-2.8.0.tgz",
          integrity: "sha512-good",
        },
        "node_modules/ms": { version: "2.1.3", integrity: "sha512-other" },
      },
    });
    expect(lockfileMismatches(lock, hidden)).toEqual([
      "node_modules/yaml has resolved https://example.com/yaml-2.8.0.tgz, package-lock.json says https://registry.npmjs.org/yaml/-/yaml-2.8.0.tgz",
      "node_modules/ms has integrity sha512-other, package-lock.json says sha512-ms",
    ]);
  });

  it("compares only the fields both files record, beyond the version", () => {
    const lock = JSON.stringify({
      packages: { "node_modules/yaml": { version: "2.8.0", integrity: "sha512-good" } },
    });
    const hidden = JSON.stringify({ packages: { "node_modules/yaml": { version: "2.8.0" } } });
    expect(lockfileMismatches(lock, hidden)).toEqual([]);
  });

  it("refuses a lockfile that is not JSON", () => {
    expect(lockfileMismatches("{", HIDDEN)).toEqual(["a lockfile is not valid JSON"]);
  });
});
