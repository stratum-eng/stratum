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
interface Workflow {
  jobs: Record<string, { steps: Step[] }>;
}

const steps = (parse(reviewEvalWorkflow) as Workflow).jobs.eval?.steps ?? [];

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
