/**
 * Pull request previews are off (SI-170). A preview deployed a pull request's
 * own code with a Cloudflare API token, and an agent can open a pull request
 * by promoting a Stratum change, so that code could reach the token.
 *
 * `pr-preview.yml` now only deletes previews made before. These tests keep it
 * from running on pull requests, or running any pull request's code, again.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// Raw imports rather than node:fs, matching tests/deploy-race.test.ts.
import prPreviewWorkflow from "../.github/workflows/pr-preview.yml?raw";

interface Step {
  uses?: string;
  run?: string;
}
interface Job {
  if?: string;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const preview = parse(prPreviewWorkflow) as Workflow;

describe("PR previews are off", () => {
  it("never runs on a pull request event", () => {
    expect(Object.keys(preview.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(prPreviewWorkflow).not.toMatch(/pull_request_target/);
  });

  it("keeps only the jobs that delete previews made before", () => {
    expect(Object.keys(preview.jobs).sort()).toEqual(["cleanup", "sweep"]);
  });

  it("never checks out, installs or deploys code", () => {
    for (const job of Object.values(preview.jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.uses ?? "").not.toMatch(/actions\/checkout/);
        expect(step.run ?? "").not.toMatch(/\bnpm (ci|install)\b|wrangler (deploy|versions)/);
      }
    }
  });

  it("runs the cleanup only when dispatched", () => {
    expect(preview.jobs.cleanup?.if).toBe("github.event_name == 'workflow_dispatch'");
  });
});
