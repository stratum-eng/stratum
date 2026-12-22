/**
 * The review eval runs a ready pull request's own code (`npm ci`, then the
 * suite) with a Cloudflare token in its environment. That token must be its
 * own, able only to run Workers AI models: never the shared
 * `CLOUDFLARE_API_TOKEN`, which other workflows use to deploy (SI-170).
 */
/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// Raw imports rather than node:fs, matching tests/deploy-race.test.ts.
import reviewEvalWorkflow from "../.github/workflows/review-eval.yml?raw";

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  steps: Step[];
  concurrency?: unknown;
}
interface Workflow {
  on: { pull_request?: { types?: string[] } };
  concurrency?: unknown;
  jobs: Record<string, Job>;
}

const workflow = parse(reviewEvalWorkflow) as Workflow;
const steps = workflow.jobs.eval?.steps ?? [];
const oneLine = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ");

describe("the review eval's Cloudflare token", () => {
  it("never reads the shared Cloudflare secrets", () => {
    expect(reviewEvalWorkflow).not.toMatch(/secrets\.CLOUDFLARE_API_TOKEN\b/);
    expect(reviewEvalWorkflow).not.toMatch(/secrets\.CLOUDFLARE_ACCOUNT_ID\b/);
  });

  it("runs the suite with its own token and account", () => {
    const run = steps.find((step) => step.name === "Run the suite");
    expect(run?.env?.CLOUDFLARE_API_TOKEN).toBe("${{ secrets.REVIEW_EVAL_CLOUDFLARE_API_TOKEN }}");
    expect(run?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(
      "${{ secrets.REVIEW_EVAL_CLOUDFLARE_ACCOUNT_ID }}",
    );
  });

  it("checks for that token before any of the pull request's code is checked out", () => {
    expect(steps[0]?.id).toBe("creds");
    const checkout = steps.findIndex((step) => step.uses?.includes("actions/checkout"));
    expect(checkout).toBeGreaterThan(0);
    for (const step of steps.slice(1)) {
      expect(step.if).toContain("steps.creds.outputs.ready == 'true'");
    }
  });
});

describe("when the review eval runs (it calls a paid model)", () => {
  const evalIf = oneLine(workflow.jobs.eval?.if);
  const skippedIf = oneLine(workflow.jobs.skipped?.if);

  it("runs on a pull request only when a person adds the run-review-eval label", () => {
    expect(workflow.on.pull_request?.types).toEqual(["opened", "ready_for_review", "labeled"]);
    expect(evalIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(evalIf).toContain("github.event.action == 'labeled'");
    expect(evalIf).toContain("github.event.label.name == 'run-review-eval'");
    expect(evalIf).toContain("!github.event.pull_request.draft");
    expect(evalIf).toContain("github.event.pull_request.head.repo.full_name == github.repository");
  });

  it("says why in the job summary when a pull request event does not run it", () => {
    expect(skippedIf).toContain("github.event_name == 'pull_request'");
    expect(skippedIf).toContain("github.event.action != 'labeled'");
    const say = workflow.jobs.skipped?.steps.map((step) => step.run ?? "").join("\n") ?? "";
    expect(say).toContain("GITHUB_STEP_SUMMARY");
    expect(say).toContain("run-review-eval");
  });

  it("gives the skip note no secrets and no checkout", () => {
    const skipped = JSON.stringify(workflow.jobs.skipped);
    expect(skipped).not.toMatch(/secrets\./);
    expect(skipped).not.toContain("actions/checkout");
  });

  it("keeps the concurrency group on the eval job, so a skip note never cancels a run", () => {
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.jobs.eval?.concurrency).toBeDefined();
    expect(workflow.jobs.skipped?.concurrency).toBeUndefined();
  });
});
