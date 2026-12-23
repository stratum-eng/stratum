import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FORCE_PUSH_RULESET,
  forcePushRuleset,
  type GhRun,
  PRODUCTION_REPO,
  policyEntries,
} from "../scripts/cutover-check";
import {
  importCommand,
  POLICY_BRANCH,
  parseSetupArgs,
  patchScratchPolicy,
  policyInPlace,
  resolveSetupTarget,
  rulesetDifferences,
  runSetupCommand,
  type SetupDeps,
  scratchRuleset,
} from "../scripts/cutover-dry-run-setup";
import { fakeCredential } from "./helpers/fake-credential";

const ROOT = fileURLToPath(new URL("../", import.meta.url).href);
const POLICY = readFileSync(join(ROOT, ".stratum/policy.yaml"), "utf8");
const TOKEN = fakeCredential("stratum_user_", "9".repeat(32));

const SCRATCH = "acme-scratch/stratum-copy";
const PROD_APP = 813_577;
const STAGING_APP = 902_461;
const ACTIONS_APP = 15_368;
const PROD_RULESET_ID = 7_654_321;
const PROD_REPO_ID = 6_543_210;
const PROD_TEAM_ID = 5_432_109;

/** An old policy on the scratch copy: no github_checks entry, other requiredChecks. */
const OLD_SCRATCH_POLICY = [
  "# The scratch copy's own policy.",
  "evaluators:",
  "  - type: diff",
  "    maxLines: 5000",
  "merge:",
  "  strategy: squash",
  '  requiredChecks: ["test"]',
  "",
].join("\n");

function productionRuleset(): Record<string, unknown> {
  return {
    id: PROD_RULESET_ID,
    name: "Protect Main",
    target: "branch",
    source_type: "Repository",
    source: PRODUCTION_REPO,
    enforcement: "active",
    node_id: "RRS_lACqUmVwb3NpdG9yec4",
    _links: { self: { href: `https://api.github.com/repos/${PRODUCTION_REPO}/rulesets/1` } },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T00:00:00Z",
    current_user_can_bypass: "never",
    bypass_actors: [{ actor_id: PROD_APP, actor_type: "Integration", bypass_mode: "always" }],
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [
            { context: "stratum/evaluation", integration_id: PROD_APP },
            { context: "Lint", integration_id: ACTIONS_APP },
          ],
        },
      },
      {
        type: "workflows",
        parameters: {
          workflows: [{ repository_id: PROD_REPO_ID, path: ".github/workflows/x.yml" }],
        },
      },
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 0,
          required_reviewers: [{ reviewer: { id: PROD_TEAM_ID, type: "Team" } }],
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// A fake GitHub with state, behind a fake `gh`
// ---------------------------------------------------------------------------

interface Branch {
  sha: string;
  policy: string | undefined;
}

interface Fake {
  branches: Map<string, Branch>;
  rulesets: Array<Record<string, unknown>>;
  production: Record<string, unknown> | undefined;
  repoExists: boolean;
  calls: Array<{ args: string[]; input: string | undefined }>;
}

function fake(overrides: Partial<Fake> = {}): Fake {
  return {
    branches: new Map([["main", { sha: "a".repeat(40), policy: OLD_SCRATCH_POLICY }]]),
    rulesets: [],
    production: productionRuleset(),
    repoExists: true,
    calls: [],
    ...overrides,
  };
}

function encode(text: string): string {
  // Wrapped at 60 characters, as GitHub's contents API sends it.
  return (
    Buffer.from(text, "utf8")
      .toString("base64")
      .match(/.{1,60}/g)
      ?.join("\n") ?? ""
  );
}

let shaCounter = 0;
function nextSha(): string {
  shaCounter += 1;
  return shaCounter.toString(16).padStart(40, "c");
}

function reply(status: number, body: unknown): GhRun {
  return {
    stdout: `HTTP/2.0 ${status} X\nContent-Type: application/json\n\n${JSON.stringify(body)}`,
    stderr: status >= 400 ? `gh: (HTTP ${status})` : "",
  };
}

function ghFor(state: Fake): SetupDeps["gh"] {
  const scratch = `repos/${SCRATCH}`;
  const prod = `repos/${PRODUCTION_REPO}`;
  return (args, input) => {
    state.calls.push({ args: [...args], input });
    const method = args.includes("-X") ? (args[args.indexOf("-X") + 1] as string) : "GET";
    const path = method === "GET" ? (args[args.length - 1] as string) : (args[4] as string);
    const body = input ? (JSON.parse(input) as Record<string, unknown>) : {};
    if (method === "GET") {
      if (path === `${prod}/rulesets?per_page=100`) {
        return reply(200, state.production ? [{ id: PROD_RULESET_ID, name: "Protect Main" }] : []);
      }
      if (path === `${prod}/rulesets/${PROD_RULESET_ID}` && state.production) {
        return reply(200, state.production);
      }
      if (path === scratch) {
        return state.repoExists ? reply(200, { full_name: SCRATCH }) : reply(404, {});
      }
      if (path === `${scratch}/rulesets?per_page=100`) {
        return reply(
          200,
          state.rulesets.map((r) => ({ id: r.id, name: r.name })),
        );
      }
      const rulesetId = /\/rulesets\/(\d+)$/.exec(path);
      if (rulesetId && path.startsWith(scratch)) {
        const found = state.rulesets.find((r) => r.id === Number(rulesetId[1]));
        return found ? reply(200, found) : reply(404, {});
      }
      const ref = new RegExp(`^${scratch}/git/ref/heads/(.+)$`).exec(path);
      if (ref) {
        const branch = state.branches.get(ref[1] as string);
        return branch ? reply(200, { object: { sha: branch.sha } }) : reply(404, {});
      }
      const content = new RegExp(`^${scratch}/contents/\\.stratum/policy\\.yaml\\?ref=(.+)$`).exec(
        path,
      );
      if (content) {
        const branch = state.branches.get(content[1] as string);
        if (!branch || branch.policy === undefined) return reply(404, {});
        return reply(200, { content: encode(branch.policy), sha: `blob-${branch.sha}` });
      }
      return reply(404, { message: `unexpected GET ${path}` });
    }
    expect(input).toBeDefined();
    if (method === "POST" && path === `${scratch}/git/refs`) {
      const name = String(body.ref).replace("refs/heads/", "");
      if (state.branches.has(name)) return reply(422, { message: "Reference already exists" });
      const from = [...state.branches.values()].find((b) => b.sha === body.sha);
      state.branches.set(name, { sha: String(body.sha), policy: from?.policy });
      return reply(201, { ref: body.ref });
    }
    if (method === "PUT" && path === `${scratch}/contents/.stratum/policy.yaml`) {
      const branch = state.branches.get(String(body.branch));
      if (!branch) return reply(404, {});
      if (branch.policy !== undefined && body.sha !== `blob-${branch.sha}`) {
        return reply(409, { message: "sha does not match" });
      }
      const sha = nextSha();
      state.branches.set(String(body.branch), {
        sha,
        policy: Buffer.from(String(body.content), "base64").toString("utf8"),
      });
      return reply(200, { commit: { sha } });
    }
    if (method === "PATCH" && path === `${scratch}/git/refs/heads/main`) {
      expect(body.force).toBe(false);
      if (state.rulesets.length > 0) return reply(422, { message: "Repository rule violations" });
      const to = [...state.branches.values()].find((b) => b.sha === body.sha);
      if (!to) return reply(422, { message: "Object does not exist" });
      state.branches.set("main", { ...to });
      return reply(200, { object: { sha: body.sha } });
    }
    if (method === "POST" && path === `${scratch}/rulesets`) {
      state.rulesets.push({ ...body, id: 100 + state.rulesets.length });
      return reply(201, { id: 100 });
    }
    return reply(404, { message: `unexpected ${method} ${path}` });
  };
}

function deps(state: Fake): SetupDeps {
  return {
    gh: ghFor(state),
    readWorkingFile: (path) => (path === ".stratum/policy.yaml" ? POLICY : undefined),
  };
}

const BASE = ["--", "--scratch-repo", SCRATCH, "--staging-app-id", String(STAGING_APP)];

function writes(state: Fake): string[] {
  return state.calls
    .filter((call) => call.args.includes("-X"))
    .map((call) => `${call.args[3]} ${call.args[4]}`);
}

function everyCallIsSafe(state: Fake): void {
  for (const { args } of state.calls) {
    expect(args[0]).toBe("api");
    expect(args[1]).toBe("-i");
    // A write names a method and reads its body from stdin; nothing else.
    if (args.includes("-X")) {
      expect(args).toHaveLength(7);
      expect(args.slice(5)).toEqual(["--input", "-"]);
    } else {
      expect(args).toHaveLength(3);
    }
    for (const flag of ["-f", "-F", "--field", "--raw-field"]) expect(args).not.toContain(flag);
    // Production is only ever read.
    if (args.includes("-X")) expect(args.join(" ")).not.toContain(PRODUCTION_REPO);
  }
}

// ---------------------------------------------------------------------------
// Arguments and guards
// ---------------------------------------------------------------------------

describe("cutover:dry-run-setup arguments", () => {
  it("needs the scratch repository and a numeric App id", () => {
    expect(parseSetupArgs(["--scratch-repo", SCRATCH]).ok).toBe(false);
    for (const id of ["0", "-1", "12a", "1e3", " 5"]) {
      const parsed = parseSetupArgs(["--scratch-repo", SCRATCH, "--staging-app-id", id]);
      expect(parsed.ok).toBe(false);
    }
    const parsed = parseSetupArgs([...BASE, "--apply"]);
    expect(parsed.ok && parsed.value).toEqual({
      scratchRepo: SCRATCH,
      stagingAppId: STAGING_APP,
      stratumUrl: "https://staging.app.usestratum.dev",
      apply: true,
    });
    expect(parseSetupArgs([...BASE, "--apply=yes"]).ok).toBe(false);
    expect(parseSetupArgs([...BASE, "extra"]).ok).toBe(false);
  });

  const refusals: Array<[string, string[], RegExp]> = [
    ["production's repository", ["--scratch-repo", PRODUCTION_REPO], /production's repository/],
    [
      "production's repository in other case",
      ["--scratch-repo", "Stratum-Eng/STRATUM"],
      /never production/,
    ],
    ["a production URL", ["--stratum-url", "https://app.usestratum.dev/"], /is production/],
    ["another instance", ["--stratum-url", "https://example.com"], /must be https:\/\/staging/],
    ["the runbook's placeholder", ["--scratch-repo", "owner/scratch-repository"], /placeholder/],
    ["production's project", ["--project", "@stratum/stratum"], /production's project/],
    ["a malformed repository", ["--scratch-repo", "acme;rm -rf/x"], /owner\/name/],
  ];
  for (const [what, extra, message] of refusals) {
    it(`refuses ${what} before any call`, () => {
      const state = fake();
      const args = [...BASE];
      // A later --scratch-repo would be "given twice": replace the first.
      if (extra[0] === "--scratch-repo") args.splice(1, 2);
      const outcome = runSetupCommand([...args, ...extra, "--apply"], deps(state));
      expect(outcome.code).toBe(2);
      expect(outcome.error).toMatch(message);
      expect(state.calls).toEqual([]);
    });
  }

  it("refuses a token argument without echoing it, before any call", () => {
    for (const args of [
      [...BASE, `--token=${TOKEN}`],
      [...BASE, "--auth", TOKEN],
      [...BASE, "--token-file", "/tmp/auth"],
    ]) {
      const state = fake();
      const outcome = runSetupCommand(args, deps(state));
      expect(outcome.code).toBe(2);
      expect(outcome.error).toMatch(/never reads a token/);
      expect(outcome.error).not.toContain(TOKEN);
      expect(state.calls).toEqual([]);
    }
  });

  it("refuses production's App id as the staging App's before any write or scratch read", () => {
    const state = fake();
    const outcome = runSetupCommand(
      ["--scratch-repo", SCRATCH, "--staging-app-id", String(PROD_APP), "--apply"],
      deps(state),
    );
    expect(outcome.code).toBe(1);
    expect(outcome.output).toMatch(/\[fail\] {5}Staging App id: 813577 is production's App id/);
    expect(writes(state)).toEqual([]);
    // Only production's ruleset was read; the scratch repository was not touched.
    for (const { args } of state.calls) expect(args[2]).toMatch(/^repos\/stratum-eng\/stratum\//);
    expect(outcome.output).not.toMatch(/curl/);
  });

  describe("names from the staging names file (SI-444)", () => {
    const LOCAL = "ops/cutover-staging.local.json";
    const COMMITTED = "ops/cutover-staging.json";
    const names = (repo: string, project = "@scratch/stratum-dry-run") =>
      JSON.stringify({ stratumUrl: "https://staging.app.usestratum.dev", project, repo });
    const placeholders = names("owner/scratch-repository", "@staging-namespace/scratch-project");
    function depsWith(state: Fake, files: Record<string, string>): SetupDeps {
      return {
        gh: ghFor(state),
        readWorkingFile: (path) =>
          path === ".stratum/policy.yaml" ? POLICY : (files[path] ?? undefined),
      };
    }

    it("takes the scratch repository and project from the local file when --scratch-repo is left out", () => {
      const state = fake();
      const outcome = runSetupCommand(
        ["--staging-app-id", String(STAGING_APP)],
        depsWith(state, { [LOCAL]: names(SCRATCH), [COMMITTED]: placeholders }),
      );
      expect(outcome.code, outcome.error ?? outcome.output).toBe(0);
      expect(outcome.output).toContain(`for ${SCRATCH}, staging App ${STAGING_APP}`);
      expect(outcome.output).toContain("/api/projects/@scratch/stratum-dry-run/import");
      expect(writes(state)).toEqual([]);
    });

    it("keeps an explicit --scratch-repo over the file", () => {
      const state = fake();
      const outcome = runSetupCommand(
        BASE,
        depsWith(state, { [LOCAL]: names("acme-scratch/other-copy") }),
      );
      expect(outcome.output).toContain(`for ${SCRATCH},`);
    });

    const refused: Array<[string, Record<string, string>, RegExp]> = [
      [
        "the committed placeholders and no local file",
        { [COMMITTED]: placeholders },
        /placeholder/,
      ],
      [
        "a local file naming production's repository",
        { [LOCAL]: names(PRODUCTION_REPO), [COMMITTED]: placeholders },
        /production/,
      ],
      [
        "a local file with a token-like key",
        {
          [LOCAL]: JSON.stringify({ ...JSON.parse(names(SCRATCH)), token: TOKEN }),
          [COMMITTED]: placeholders,
        },
        /names only/,
      ],
      ["no file at all", {}, /--scratch-repo/],
    ];
    it.each(refused)("refuses %s before any call", (_name, files, message) => {
      const state = fake();
      const outcome = runSetupCommand(
        ["--staging-app-id", String(STAGING_APP)],
        depsWith(state, files),
      );
      expect(outcome.code).toBe(2);
      expect(outcome.error).toMatch(message);
      expect(outcome.error).not.toContain(TOKEN);
      expect(state.calls).toEqual([]);
    });
  });

  it("keeps a valid staging project", () => {
    const parsed = parseSetupArgs([...BASE, "--project", "@scratch/stratum-dry-run"]);
    if (!parsed.ok) throw new Error(parsed.message);
    const target = resolveSetupTarget(parsed.value);
    expect(target.ok && target.value).toMatchObject({
      owner: "acme-scratch",
      name: "stratum-copy",
      project: "@scratch/stratum-dry-run",
    });
  });
});

// ---------------------------------------------------------------------------
// The ruleset and the policy
// ---------------------------------------------------------------------------

describe("the scratch ruleset", () => {
  it("carries the staging App id and none of production's ids", () => {
    const { ruleset, leftOut } = scratchRuleset(productionRuleset(), PROD_APP, STAGING_APP);
    const text = JSON.stringify(ruleset);
    expect(Object.keys(ruleset).sort()).toEqual(
      ["bypass_actors", "conditions", "enforcement", "name", "rules", "target"].sort(),
    );
    expect(ruleset.name).toBe("Protect Main");
    expect(ruleset.bypass_actors).toEqual([]);
    expect(ruleset.conditions).toEqual({
      ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] },
    });
    for (const id of [PROD_APP, PROD_RULESET_ID, PROD_REPO_ID, PROD_TEAM_ID]) {
      expect(text).not.toContain(String(id));
    }
    expect(text).not.toContain(PRODUCTION_REPO);
    expect(text).not.toContain("node_id");
    const checks = (ruleset.rules as Array<Record<string, unknown>>).find(
      (rule) => rule.type === "required_status_checks",
    );
    expect(checks?.parameters).toEqual({
      strict_required_status_checks_policy: false,
      required_status_checks: [
        { context: "stratum/evaluation", integration_id: STAGING_APP },
        { context: "Lint", integration_id: ACTIONS_APP },
      ],
    });
    expect((ruleset.rules as Array<{ type: string }>).map((rule) => rule.type)).toEqual([
      "deletion",
      "non_fast_forward",
      "required_status_checks",
    ]);
    expect(leftOut).toEqual([
      "production's 1 bypass actor(s): their ids are production's",
      "the workflows rule: it names production's repository_id",
      "the pull_request rule: it names production's id",
    ]);
    // Production's own reply is untouched.
    expect(JSON.stringify(productionRuleset())).toContain(String(PROD_APP));
  });
});

describe("the scratch policy", () => {
  it("adds production's entries and keeps the rest of the file", () => {
    const patched = patchScratchPolicy(OLD_SCRATCH_POLICY, POLICY);
    expect(policyInPlace(OLD_SCRATCH_POLICY, POLICY)).toBe(false);
    expect(policyInPlace(patched, POLICY)).toBe(true);
    expect(patched).toContain("# The scratch copy's own policy.");
    expect(patched).toContain("type: diff");
    expect(patched).toContain("strategy: squash");
    expect(policyEntries(patched).merge?.requiredChecks).toEqual(
      policyEntries(POLICY).merge?.requiredChecks,
    );
    // Patching again changes nothing.
    expect(patchScratchPolicy(patched, POLICY)).toBe(patched);
  });

  it("replaces a github_checks entry that differs, and writes the entries alone when there is no file", () => {
    const stale = "evaluators:\n  - type: github_checks\n    checks: [Lint]\n";
    const patched = patchScratchPolicy(stale, POLICY);
    expect(policyInPlace(patched, POLICY)).toBe(true);
    expect(patched.match(/type: github_checks/g)).toHaveLength(1);
    expect(policyInPlace(patchScratchPolicy(undefined, POLICY), POLICY)).toBe(true);
    expect(policyInPlace(undefined, POLICY)).toBe(false);
    expect(policyInPlace("evaluators: [", POLICY)).toBe(false);
  });

  it("prints the import request for the staging project", () => {
    const parsed = parseSetupArgs([...BASE, "--project", "@scratch/stratum-dry-run"]);
    if (!parsed.ok) throw new Error(parsed.message);
    const target = resolveSetupTarget(parsed.value);
    if (!target.ok) throw new Error(target.message);
    expect(importCommand(target.value)).toBe(
      [
        'curl -s -X POST "https://staging.app.usestratum.dev/api/projects/@scratch/stratum-dry-run/import" \\',
        '  -K "$STRATUM_AUTH" -H "Content-Type: application/json" \\',
        `  -d '{"url":"https://github.com/${SCRATCH}","branch":"main"}'`,
      ].join("\n"),
    );
    const { project: _, ...withoutProject } = target.value;
    expect(importCommand(withoutProject)).toContain("/api/projects/$PROJECT/import");
  });
});

// ---------------------------------------------------------------------------
// Plan and apply
// ---------------------------------------------------------------------------

describe("plan mode", () => {
  it("prints every step and payload and makes no write", () => {
    const state = fake();
    const outcome = runSetupCommand(BASE, deps(state));
    expect(outcome.code).toBe(0);
    expect(writes(state)).toEqual([]);
    everyCallIsSafe(state);
    const text = outcome.output;
    expect(text).toMatch(/plan: nothing is written/);
    expect(text).toMatch(/^\[by hand\] {2}Scratch repository: /m);
    expect(text).toMatch(
      new RegExp(
        `^\\[plan\\] {5}Policy entries in ${SCRATCH}'s \\.stratum/policy\\.yaml: commit these entries to a new branch ${POLICY_BRANCH}`,
        "m",
      ),
    );
    expect(text).toContain("type: github_checks");
    expect(text).toMatch(/requiredChecks:\n\s+- Lint/);
    expect(text).toMatch(/^\[plan\] {5}Protect Main ruleset on /m);
    expect(text).toContain(`"integration_id": ${STAGING_APP}`);
    expect(text).not.toContain(String(PROD_APP));
    expect(text).toMatch(/^\[plan\] {5}Block force pushes on main ruleset on /m);
    expect(text).toContain(JSON.stringify(forcePushRuleset(), null, 2));
    expect(text).toContain("/api/projects/$PROJECT/import");
    expect(text).toContain("Run this again with --apply");
    expect(text).not.toContain(TOKEN);
  });

  it("stops when the scratch repository can't be read", () => {
    const state = fake({ repoExists: false });
    const outcome = runSetupCommand(BASE, deps(state));
    expect(outcome.code).toBe(1);
    expect(outcome.output).toMatch(/\[fail\] {5}Scratch repository: could not read/);
    expect(writes(state)).toEqual([]);
  });

  it("stops when production has no Protect Main to copy", () => {
    const state = fake({ production: undefined });
    const outcome = runSetupCommand(BASE, deps(state));
    expect(outcome.code).toBe(1);
    expect(outcome.output).toMatch(
      /Production's Protect Main: stratum-eng\/stratum has no ruleset/,
    );
    expect(writes(state)).toEqual([]);
  });
});

describe("--apply", () => {
  const APPLY = [...BASE, "--project", "@scratch/stratum-dry-run", "--apply"];

  it("commits the policy through a branch, then creates the ruleset; a second run changes nothing", () => {
    const state = fake();
    const first = runSetupCommand(APPLY, deps(state));
    expect(first.code).toBe(0);
    everyCallIsSafe(state);
    expect(writes(state)).toEqual([
      `POST repos/${SCRATCH}/git/refs`,
      `PUT repos/${SCRATCH}/contents/.stratum/policy.yaml`,
      `PATCH repos/${SCRATCH}/git/refs/heads/main`,
      `POST repos/${SCRATCH}/rulesets`,
      `POST repos/${SCRATCH}/rulesets`,
    ]);
    expect(first.output).toMatch(/^\[done\] {5}Policy entries in .*fast-forwarded main/m);
    expect(first.output).toMatch(
      /^\[done\] {5}Protect Main ruleset on .*: created, with App 902461/m,
    );
    expect(first.output).toMatch(
      /^\[done\] {5}Block force pushes on main ruleset on .*: created: non_fast_forward on main, no bypass/m,
    );
    expect(first.output).toContain("/api/projects/@scratch/stratum-dry-run/import");
    expect(first.output).not.toContain("Run this again with --apply");

    // The branch, the commit on it, then main moved to it.
    const branch = JSON.parse(
      state.calls.find((c) => c.args[4]?.endsWith("/git/refs"))?.input ?? "{}",
    );
    expect(branch).toEqual({ ref: `refs/heads/${POLICY_BRANCH}`, sha: "a".repeat(40) });
    const main = state.branches.get("main");
    expect(main?.sha).toBe(state.branches.get(POLICY_BRANCH)?.sha);
    expect(policyInPlace(main?.policy, POLICY)).toBe(true);
    expect(main?.policy).toContain("strategy: squash");
    expect(state.rulesets).toHaveLength(2);
    expect(JSON.stringify(state.rulesets[0])).toContain(`"integration_id":${STAGING_APP}`);
    expect(JSON.stringify(state.rulesets[0])).not.toContain(String(PROD_APP));
    // The force-push block in a ruleset of its own, which nobody may bypass.
    const { id: _forceId, ...force } = state.rulesets[1] as Record<string, unknown>;
    expect(force).toEqual(forcePushRuleset());

    state.calls = [];
    const second = runSetupCommand(APPLY, deps(state));
    expect(second.code).toBe(0);
    expect(writes(state)).toEqual([]);
    expect(second.output).toMatch(/^\[in place\] Policy entries in /m);
    expect(second.output).toMatch(
      /^\[in place\] Protect Main ruleset on .*: matches the plan, and stratum\/evaluation is posted by App 902461/m,
    );
    expect(second.output).toMatch(
      /^\[in place\] Block force pushes on main ruleset on .*: matches the plan/m,
    );
    expect(state.rulesets).toHaveLength(2);
    for (const text of [first.output, second.output]) expect(text).not.toContain(TOKEN);
  });

  it("finishes a run that stopped after the branch: moves main and creates the ruleset only", () => {
    const state = fake();
    const patched = patchScratchPolicy(OLD_SCRATCH_POLICY, POLICY);
    state.branches.set(POLICY_BRANCH, { sha: "d".repeat(40), policy: patched });
    const outcome = runSetupCommand(APPLY, deps(state));
    expect(outcome.code).toBe(0);
    expect(writes(state)).toEqual([
      `PATCH repos/${SCRATCH}/git/refs/heads/main`,
      `POST repos/${SCRATCH}/rulesets`,
      `POST repos/${SCRATCH}/rulesets`,
    ]);
    expect(state.branches.get("main")?.sha).toBe("d".repeat(40));
  });

  it("leaves a stray policy branch alone and creates no ruleset", () => {
    const state = fake();
    state.branches.set(POLICY_BRANCH, { sha: "e".repeat(40), policy: OLD_SCRATCH_POLICY });
    const outcome = runSetupCommand(APPLY, deps(state));
    expect(outcome.code).toBe(1);
    expect(writes(state)).toEqual([]);
    expect(outcome.output).toMatch(/branch cutover-dry-run-policy is already there without/);
    expect(outcome.output).toMatch(
      /Protect Main ruleset on .*: not created: the policy entries are not on main/,
    );
    expect(outcome.output).toMatch(
      /Block force pushes on main ruleset on .*: not created: the policy entries are not on main/,
    );
  });

  it("writes the file when the scratch copy has none", () => {
    const state = fake();
    state.branches.set("main", { sha: "a".repeat(40), policy: undefined });
    const outcome = runSetupCommand(APPLY, deps(state));
    expect(outcome.code).toBe(0);
    const put = JSON.parse(state.calls.find((c) => c.args[3] === "PUT")?.input ?? "{}") as Record<
      string,
      unknown
    >;
    expect(put.sha).toBeUndefined();
    expect(put.branch).toBe(POLICY_BRANCH);
    expect(policyInPlace(state.branches.get("main")?.policy, POLICY)).toBe(true);
  });

  it("does not touch a Protect Main ruleset that names another App", () => {
    const state = fake();
    state.rulesets.push({
      id: 55,
      name: "Protect Main",
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [{ context: "stratum/evaluation", integration_id: 1234 }],
          },
        },
      ],
    });
    state.branches.set("main", {
      sha: "a".repeat(40),
      policy: patchScratchPolicy(OLD_SCRATCH_POLICY, POLICY),
    });
    const outcome = runSetupCommand(APPLY, deps(state));
    expect(outcome.code).toBe(1);
    expect(writes(state)).toEqual([]);
    expect(outcome.output).toMatch(
      /already there and differs from the plan: .*stratum\/evaluation is posted by App 1234, planned App 902461/,
    );
    expect(outcome.output).toMatch(
      /Block force pushes on main ruleset on .*: not created: a step above failed/,
    );
    expect(outcome.output).not.toMatch(/curl/);
  });

  it("reports a refused fast-forward and creates no ruleset", () => {
    const state = fake();
    const gh = ghFor(state);
    const outcome = runSetupCommand(APPLY, {
      ...deps(state),
      gh: (args, input) =>
        args.includes("PATCH")
          ? reply(422, { message: "Update is not a fast forward" })
          : gh(args, input),
    });
    expect(outcome.code).toBe(1);
    expect(outcome.output).toMatch(
      /main did not move to it: could not fast-forward main: HTTP 422 Update is not a fast forward/,
    );
    expect(state.rulesets).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A Protect Main already on the scratch repository
// ---------------------------------------------------------------------------

describe("an existing scratch Protect Main", () => {
  const APPLY = [...BASE, "--project", "@scratch/stratum-dry-run", "--apply"];
  const planned = () => scratchRuleset(productionRuleset(), PROD_APP, STAGING_APP).ruleset;

  /** The planned ruleset as GitHub would send it back: its own fields added, lists reordered. */
  function asGitHubSends(ruleset: Record<string, unknown>): Record<string, unknown> {
    const copy = JSON.parse(JSON.stringify(ruleset)) as Record<string, unknown>;
    const rules = (copy.rules as Array<Record<string, unknown>>).reverse();
    for (const rule of rules) {
      const checks = (rule.parameters as Record<string, unknown> | undefined)
        ?.required_status_checks as unknown[] | undefined;
      checks?.reverse();
    }
    return {
      ...copy,
      id: 77,
      node_id: "RRS_scratch",
      source_type: "Repository",
      source: SCRATCH,
      _links: { self: { href: `https://api.github.com/repos/${SCRATCH}/rulesets/77` } },
      created_at: "2026-12-22T00:00:00Z",
      updated_at: "2026-12-22T00:00:00Z",
      current_user_can_bypass: "never",
    };
  }

  /** Main already carries the entries, so only the ruleset step is in question. */
  function withRuleset(ruleset: Record<string, unknown>): Fake {
    const state = fake();
    state.branches.set("main", {
      sha: "a".repeat(40),
      policy: patchScratchPolicy(OLD_SCRATCH_POLICY, POLICY),
    });
    state.rulesets.push({ ...ruleset, id: 77 });
    state.rulesets.push({ ...forcePushRuleset(), id: 78, current_user_can_bypass: "never" });
    return state;
  }

  function checksOf(ruleset: Record<string, unknown>): Array<Record<string, unknown>> {
    const rule = (ruleset.rules as Array<Record<string, unknown>>).find(
      (r) => r.type === "required_status_checks",
    );
    const parameters = rule?.parameters as Record<string, unknown>;
    return parameters.required_status_checks as Array<Record<string, unknown>>;
  }

  function expectFail(state: Fake, message: RegExp): void {
    for (const args of [APPLY, BASE]) {
      state.calls = [];
      const outcome = runSetupCommand(args, deps(state));
      expect(outcome.code).toBe(1);
      expect(writes(state)).toEqual([]);
      everyCallIsSafe(state);
      expect(outcome.output).toMatch(
        /^\[fail\] {5}Protect Main ruleset on .*: a Protect Main ruleset is already there and differs from the plan: /m,
      );
      expect(outcome.output).toMatch(message);
      expect(outcome.output).toMatch(/Make it match the payload below on its settings page/);
      expect(outcome.output).toContain(`"integration_id": ${STAGING_APP}`);
      // No import offered while the ruleset is wrong.
      expect(outcome.output).not.toMatch(/curl/);
    }
    expect(state.rulesets).toHaveLength(2);
  }

  it("counts an identical ruleset as in place, whatever GitHub adds or reorders", () => {
    expect(rulesetDifferences(asGitHubSends(planned()), planned())).toEqual([]);
    const state = withRuleset(asGitHubSends(planned()));
    for (const args of [APPLY, BASE]) {
      state.calls = [];
      const outcome = runSetupCommand(args, deps(state));
      expect(outcome.code).toBe(0);
      expect(writes(state)).toEqual([]);
      expect(outcome.output).toMatch(/^\[in place\] Protect Main ruleset on .*: matches the plan/m);
      expect(outcome.output).toMatch(/\/api\/projects\/\S+\/import/);
    }
  });

  it("fails on another enforcement and names it", () => {
    const ruleset = { ...asGitHubSends(planned()), enforcement: "evaluate" };
    expect(rulesetDifferences(ruleset, planned())).toEqual([
      'enforcement is "evaluate", planned "active"',
    ]);
    expectFail(withRuleset(ruleset), /enforcement is "evaluate", planned "active"/);
  });

  it("fails on another target, other refs, an extra condition or a bypass actor", () => {
    const ruleset = {
      ...asGitHubSends(planned()),
      target: "tag",
      conditions: {
        ref_name: { include: ["refs/heads/main"], exclude: [] },
        repository_name: { include: ["x"] },
      },
      bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
    };
    expect(rulesetDifferences(ruleset, planned())).toEqual([
      'target is "tag", planned "branch"',
      'ref_name include is ["refs/heads/main"], planned ["~DEFAULT_BRANCH"]',
      "extra condition repository_name",
      "1 bypass actor(s) the plan doesn't have (planned none)",
    ]);
    const { bypass_actors: _, ...unseen } = asGitHubSends(planned());
    expect(rulesetDifferences(unseen, planned())).toEqual([
      "GitHub's reply has no bypass list (your gh sign-in can't edit this ruleset)",
    ]);
  });

  it("fails on a missing rule, an extra rule, or a changed parameter", () => {
    const ruleset = asGitHubSends(planned());
    ruleset.rules = (ruleset.rules as Array<Record<string, unknown>>).filter(
      (rule) => rule.type !== "non_fast_forward",
    );
    expect(rulesetDifferences(ruleset, planned())).toEqual(["missing rule non_fast_forward"]);
    expectFail(withRuleset(ruleset), /missing rule non_fast_forward/);

    const extra = asGitHubSends(planned());
    (extra.rules as unknown[]).push({ type: "required_linear_history" });
    expect(rulesetDifferences(extra, planned())).toEqual(["extra rule required_linear_history"]);

    const strict = asGitHubSends(planned());
    const rule = (strict.rules as Array<Record<string, unknown>>).find(
      (r) => r.type === "required_status_checks",
    ) as Record<string, unknown>;
    (rule.parameters as Record<string, unknown>).strict_required_status_checks_policy = true;
    expect(rulesetDifferences(strict, planned())).toEqual([
      "rule required_status_checks: strict_required_status_checks_policy is true, planned false",
    ]);
  });

  it("fails on an extra status check, a missing one, or a wrong integration id", () => {
    const extra = asGitHubSends(planned());
    checksOf(extra).push({ context: "Unit Tests", integration_id: ACTIONS_APP });
    expect(rulesetDifferences(extra, planned())).toEqual(["extra status check Unit Tests"]);
    expectFail(withRuleset(extra), /extra status check Unit Tests/);

    const wrong = asGitHubSends(planned());
    for (const check of checksOf(wrong)) {
      if (check.context === "Lint") check.integration_id = 999;
    }
    expect(rulesetDifferences(wrong, planned())).toEqual([
      `status check Lint has integration_id 999, planned ${ACTIONS_APP}`,
    ]);
    expectFail(withRuleset(wrong), /status check Lint has integration_id 999, planned 15368/);

    const missing = asGitHubSends(planned());
    const rule = (missing.rules as Array<Record<string, unknown>>).find(
      (r) => r.type === "required_status_checks",
    ) as Record<string, unknown>;
    (rule.parameters as Record<string, unknown>).required_status_checks = checksOf(missing).filter(
      (check) => check.context !== "stratum/evaluation",
    );
    expect(rulesetDifferences(missing, planned())).toEqual([
      "missing status check stratum/evaluation",
    ]);

    const app = asGitHubSends(planned());
    const appChecks = checksOf(app);
    const evaluation = appChecks.findIndex((check) => check.context === "stratum/evaluation");
    appChecks[evaluation] = { context: "stratum/evaluation" };
    expect(rulesetDifferences(app, planned())).toEqual([
      `stratum/evaluation is posted by no App, planned App ${STAGING_APP}`,
    ]);
  });

  it("reads the full ruleset by id, since the list leaves the rules out", () => {
    const state = withRuleset(asGitHubSends(planned()));
    const outcome = runSetupCommand(BASE, deps(state));
    expect(outcome.code).toBe(0);
    const reads = state.calls.map((call) => call.args[2]);
    // The list gives names and ids only (the fake sends no rules in it).
    expect(reads).toContain(`repos/${SCRATCH}/rulesets?per_page=100`);
    expect(reads).toContain(`repos/${SCRATCH}/rulesets/77`);
    expect(outcome.output).toMatch(/^\[in place\] Protect Main ruleset on /m);
  });

  it("fails when the ruleset can't be read by id, or comes back without rules", () => {
    const state = withRuleset(asGitHubSends(planned()));
    const gh = ghFor(state);
    for (const args of [APPLY, BASE]) {
      const outcome = runSetupCommand(args, {
        ...deps(state),
        gh: (ghArgs, input) =>
          ghArgs[2] === `repos/${SCRATCH}/rulesets/77`
            ? reply(500, { message: "Server Error" })
            : gh(ghArgs, input),
      });
      expect(outcome.code).toBe(1);
      expect(outcome.output).toMatch(
        /^\[fail\] {5}Protect Main ruleset on .*: could not read .*Protect Main ruleset/m,
      );
      expect(outcome.output).not.toMatch(/curl/);
    }
    expect(writes(state)).toEqual([]);

    const { rules: _, ...bare } = asGitHubSends(planned());
    expect(rulesetDifferences(bare, planned())).toEqual(["GitHub's reply has no rules list"]);
    expectFail(withRuleset(bare), /GitHub's reply has no rules list/);
  });
});

// ---------------------------------------------------------------------------
// The force-push ruleset (SI-400)
// ---------------------------------------------------------------------------

describe("the scratch force-push ruleset", () => {
  const APPLY = [...BASE, "--project", "@scratch/stratum-dry-run", "--apply"];

  function ready(): Fake {
    const state = fake();
    state.branches.set("main", {
      sha: "a".repeat(40),
      policy: patchScratchPolicy(OLD_SCRATCH_POLICY, POLICY),
    });
    state.rulesets.push({
      ...scratchRuleset(productionRuleset(), PROD_APP, STAGING_APP).ruleset,
      id: 77,
    });
    return state;
  }

  it("is created alone when Protect Main is already in place", () => {
    const state = ready();
    const outcome = runSetupCommand(APPLY, deps(state));
    expect(outcome.code).toBe(0);
    everyCallIsSafe(state);
    expect(writes(state)).toEqual([`POST repos/${SCRATCH}/rulesets`]);
    const body = JSON.parse(state.calls.find((c) => c.args.includes("POST"))?.input ?? "{}");
    expect(body).toEqual(forcePushRuleset());
    expect(body.name).toBe(FORCE_PUSH_RULESET);
    expect(body.bypass_actors).toEqual([]);
  });

  it("fails, with no import and no write, when one is there with a bypass actor or other rules", () => {
    for (const change of [
      {
        bypass_actors: [
          { actor_id: STAGING_APP, actor_type: "Integration", bypass_mode: "always" },
        ],
      },
      { rules: [{ type: "non_fast_forward" }, { type: "update" }] },
    ]) {
      const state = ready();
      state.rulesets.push({ ...forcePushRuleset(), ...change, id: 78 });
      for (const args of [APPLY, BASE]) {
        state.calls = [];
        const outcome = runSetupCommand(args, deps(state));
        expect(outcome.code).toBe(1);
        expect(writes(state)).toEqual([]);
        expect(outcome.output).toMatch(
          /^\[fail\] {5}Block force pushes on main ruleset on .*: a Block force pushes on main ruleset is already there and differs from the plan: /m,
        );
        expect(outcome.output).not.toMatch(/curl/);
      }
    }
  });
});
