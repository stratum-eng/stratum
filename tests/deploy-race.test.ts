/**
 * Production must not be left behind `main` when merges land close together
 * (Stratum issue #3).
 *
 * On 2026-11-12 two merges 19 seconds apart each started `CI - Main Branch`.
 * The newer commit's tests finished first, so its run reached the deploy jobs
 * first, and was then cancelled by the older run arriving in the same
 * job-level concurrency group, which deployed. Production ran the older commit,
 * and a migration expected there was missing, with nothing reporting it.
 *
 * Two things together keep that from happening again, and both are pinned here:
 * the workflow is ordered from the moment each run starts (so the newest run is
 * never the one dropped, and no running deploy is cancelled), and each deploy is
 * gated on a guard that skips it when the run's commit is no longer `main`'s head.
 */
/// <reference types="vite/client" />
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// Raw imports rather than node:fs, matching tests/analytics-deploy-config.test.ts.
import ciWorkflow from "../.github/workflows/ci.yml?raw";
import deployProductionWorkflow from "../.github/workflows/deploy-production.yml?raw";
// @ts-expect-error - plain .mjs script run by the workflow itself; no types, as
// with scripts/record-deploy-version.mjs in tests/deploy-pipeline.test.ts.
import { deployDecision, supersededSummary } from "../scripts/deploy-guard.mjs";

const OLDER = "8ad9fcd7a1b2c3d4e5f60718293a4b5c6d7e8f90";
const NEWER = "3c822216f0e1d2c3b4a5968778695a4b3c2d1e0f";

interface Job {
  needs?: string | string[];
  if?: string;
  environment?: unknown;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  outputs?: Record<string, string>;
  steps?: { run?: string }[];
}
interface Workflow {
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  jobs: Record<string, Job>;
}

const ci = parse(ciWorkflow) as Workflow;
const manualDeploy = parse(deployProductionWorkflow) as Workflow;

function needsOf(job: Job): string[] {
  if (job.needs === undefined) return [];
  return Array.isArray(job.needs) ? job.needs : [job.needs];
}

describe("deployDecision", () => {
  it("deploys when this run's commit is main's head", () => {
    expect(deployDecision(NEWER, NEWER)).toEqual({ deploy: true });
  });

  it("skips a run whose commit main has moved past", () => {
    // The 2026-11-12 case from the older run's side: it must not deploy.
    expect(deployDecision(OLDER, NEWER)).toEqual({ deploy: false, reason: "superseded" });
  });

  it("ignores case and the newline git ls-remote output carries", () => {
    expect(deployDecision(NEWER.toUpperCase(), `${NEWER}\n`)).toEqual({ deploy: true });
  });

  it.each([
    ["an empty head", OLDER, ""],
    ["a missing head", OLDER, undefined],
    ["an abbreviated head", OLDER, NEWER.slice(0, 7)],
    ["an empty run SHA", "", NEWER],
    ["a non-hex head", OLDER, "refs/heads/main"],
  ])("refuses to decide on %s rather than deploying blind", (_case, run, head) => {
    expect(deployDecision(run, head)).toHaveProperty("error");
  });

  it("says in the summary which commit was skipped and which deploys instead", () => {
    const summary = supersededSummary("production", OLDER, NEWER);
    expect(summary).toContain("superseded");
    expect(summary).toContain(OLDER.slice(0, 7));
    expect(summary).toContain(NEWER.slice(0, 7));
  });
});

describe("scripts/deploy-guard.mjs as the workflow runs it", () => {
  // A fresh file stands in for the one GitHub names in GITHUB_OUTPUT, read back
  // with `cat` so the line the deploy job's `if:` reads is checked without node:fs.
  function run(args: string[]): { stdout: string; output: string } {
    const outputFile = execFileSync("mktemp", [], { encoding: "utf8" }).trim();
    const summaryFile = execFileSync("mktemp", [], { encoding: "utf8" }).trim();
    const stdout = execFileSync("node", ["scripts/deploy-guard.mjs", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile },
    });
    const output = execFileSync("cat", [outputFile, summaryFile], { encoding: "utf8" });
    execFileSync("rm", ["-f", outputFile, summaryFile], { encoding: "utf8" });
    return { stdout, output };
  }

  it("writes deploy=true for main's head", () => {
    expect(run(["production", NEWER, NEWER]).output).toContain("deploy=true");
  });

  it("writes deploy=false and a notice for a superseded commit", () => {
    const { stdout, output } = run(["production", OLDER, NEWER]);
    expect(output).toContain("deploy=false");
    expect(output).toContain("superseded");
    expect(stdout).toContain("::notice");
  });

  it("fails the job when main's head could not be read", () => {
    expect(() => run(["production", OLDER, ""])).toThrow();
  });
});

describe("ci.yml ordering (Stratum issue #3)", () => {
  it("orders runs from the moment they start, per ref", () => {
    // A workflow-level group: runs enter it when created, in push order, so a
    // waiting run is only ever replaced by a newer one.
    expect(ci.concurrency?.group).toContain("github.ref");
  });

  it("never cancels a run or a deploy that is already in progress", () => {
    expect(ci.concurrency?.["cancel-in-progress"]).toBe(false);
    for (const [name, job] of Object.entries({ ...ci.jobs, ...manualDeploy.jobs })) {
      if (!job.concurrency) continue;
      expect(job.concurrency["cancel-in-progress"], `${name} cancels a running deploy`).toBe(false);
    }
  });
});

describe("ci.yml deploy guards (Stratum issue #3)", () => {
  const deployJobs = Object.entries(ci.jobs).filter(([, job]) => job.environment !== undefined);

  it("has deploy jobs to guard", () => {
    expect(deployJobs.map(([name]) => name).sort()).toEqual([
      "deploy-production",
      "deploy-staging",
    ]);
  });

  it.each(deployJobs)(
    "%s deploys only when its guard says this commit is still main's head",
    (_name, job) => {
      const guards = needsOf(job).filter((need) => ci.jobs[need]?.outputs?.deploy !== undefined);
      expect(guards).toHaveLength(1);
      const guardName = guards[0] as string;
      const guard = ci.jobs[guardName] as Job;

      expect(job.if).toContain(`needs.${guardName}.outputs.deploy == 'true'`);
      const runs = (guard.steps ?? []).map((step) => step.run ?? "").join("\n");
      expect(runs).toContain("git ls-remote origin refs/heads/main");
      expect(runs).toMatch(/node scripts\/deploy-guard\.mjs \w+ "\$GITHUB_SHA" "\$HEAD_SHA"/);

      // The guard waits for everything the deploy waits for, so the head check
      // happens as late as it can: for production, after staging has deployed.
      expect(new Set(needsOf(job))).toEqual(new Set([...needsOf(guard), guardName]));
    },
  );
});
