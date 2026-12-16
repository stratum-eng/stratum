/**
 * Every job that changes the production or staging Worker or database reads
 * its Cloudflare credentials from the matching GitHub environment, never from
 * repository-level secrets.
 *
 * Repository-level secrets are also read by workflows that need far less
 * (docs builds, review evaluations), so they are meant to hold a narrower
 * token. A manual redeploy or migration that fell back to them would either
 * fail or force that narrow token to carry production rights.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// Raw imports rather than node:fs, matching tests/deploy-race.test.ts.
import ciWorkflow from "../.github/workflows/ci.yml?raw";
import d1MigrateWorkflow from "../.github/workflows/d1-migrate.yml?raw";
import deployProductionWorkflow from "../.github/workflows/deploy-production.yml?raw";

interface Job {
  environment?: string | { name?: string };
  steps?: { env?: Record<string, string> }[];
}
interface Workflow {
  on?: { workflow_dispatch?: { inputs?: Record<string, { options?: string[] }> } };
  jobs: Record<string, Job>;
}

function jobOf(workflow: Workflow, name: string): Job {
  const job = workflow.jobs[name];
  if (!job) throw new Error(`no job ${name}`);
  return job;
}

function environmentName(job: Job): string | undefined {
  if (typeof job.environment === "string") return job.environment;
  return job.environment?.name;
}

function readsCloudflareToken(job: Job): boolean {
  return (job.steps ?? []).some((step) =>
    Object.values(step.env ?? {}).some((value) => value.includes("secrets.CLOUDFLARE_API_TOKEN")),
  );
}

const ci = parse(ciWorkflow) as Workflow;
const manualDeploy = parse(deployProductionWorkflow) as Workflow;
const d1Migrate = parse(d1MigrateWorkflow) as Workflow;

describe("Cloudflare credentials for deploys and migrations", () => {
  it("runs the manual production redeploy in the production environment", () => {
    const job = jobOf(manualDeploy, "deploy");
    expect(readsCloudflareToken(job)).toBe(true);
    expect(environmentName(job)).toBe("production");
  });

  it("runs ci.yml's deploys in the environment they deploy to", () => {
    expect(environmentName(jobOf(ci, "deploy-staging"))).toBe("staging");
    expect(environmentName(jobOf(ci, "deploy-production"))).toBe("production");
  });

  it("runs a manual D1 migration in the environment it migrates", () => {
    const job = jobOf(d1Migrate, "migrate");
    expect(readsCloudflareToken(job)).toBe(true);
    expect(environmentName(job)).toBe("${{ github.event.inputs.environment }}");
  });

  it("only offers environments that exist for the deploys", () => {
    const options = d1Migrate.on?.workflow_dispatch?.inputs?.environment?.options;
    expect(options).toEqual(["staging", "production"]);
  });
});
