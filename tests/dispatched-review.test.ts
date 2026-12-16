/**
 * The dispatched Claude Code review (SI-235): the workshop's merge pass starts
 * `review_dispatched` in `.github/workflows/claude-review.yml`, and
 * `post_dispatched_review` posts its findings with scripts/dispatched-review.mjs.
 * This repository keeps that review; the workshop that dispatches it lives in
 * stratum-eng/workshop.
 */
/// <reference types="vite/client" />
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import claudeReviewWorkflow from "../.github/workflows/claude-review.yml?raw";
import prPreviewWorkflow from "../.github/workflows/pr-preview.yml?raw";
import {
  CREDENTIAL_PATTERN,
  postDispatchedReview,
  redactForPosting,
  reviewPayload,
  reviewRunName,
  // @ts-expect-error - plain .mjs script the workflow runs with node; no types.
} from "../scripts/dispatched-review.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";

interface Step {
  name?: string;
  id?: string;
  "continue-on-error"?: boolean;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  strategy?: { "max-parallel"?: number };
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

/** A job of the workflow, failing the test if it is missing. */
function job(workflow: Workflow, name: string): Job {
  const found = workflow.jobs[name];
  if (!found) throw new Error(`no job ${name}`);
  return found;
}

/** Whether a job runs Claude Code. */
const usesClaude = (j: Job) =>
  j.steps.some((step) => step.uses?.startsWith("anthropics/claude-code-action"));

describe("the dispatched Claude Code review", () => {
  it("fails the run when the review returned nothing readable", async () => {
    vi.stubEnv("REVIEW", "not json");
    vi.stubEnv("PR_NUMBER", "612");
    vi.stubEnv("HEAD_SHA", SHA);
    const github = {
      rest: { issues: { createComment: vi.fn() }, pulls: { createReview: vi.fn() } },
    };
    try {
      await expect(
        postDispatchedReview({
          github,
          context: { repo: { owner: "o", repo: "r" } },
          core: { warning: vi.fn() },
        }),
      ).rejects.toThrow(/no readable findings/);
      vi.stubEnv("REVIEW", '{"summary":"no findings key"}');
      await expect(
        postDispatchedReview({
          github,
          context: { repo: { owner: "o", repo: "r" } },
          core: { warning: vi.fn() },
        }),
      ).rejects.toThrow(/no readable findings/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it("fails the run, posting nothing, when a finding has no text", async () => {
    for (const finding of [{}, { path: "src/a.ts", line: 3, body: "  " }]) {
      vi.stubEnv("REVIEW", JSON.stringify({ reviewed: true, findings: [finding] }));
      vi.stubEnv("PR_NUMBER", "612");
      vi.stubEnv("HEAD_SHA", SHA);
      const github = {
        rest: { issues: { createComment: vi.fn() }, pulls: { createReview: vi.fn() } },
      };
      try {
        await expect(
          postDispatchedReview({ github, context: { repo: { owner: "o", repo: "r" } }, core: {} }),
        ).rejects.toThrow(/finding with no text/);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(github.rest.issues.createComment).not.toHaveBeenCalled();
      expect(github.rest.pulls.createReview).not.toHaveBeenCalled();
    }
  });

  it("fails the run, posting nothing, when the review says it didn't review", async () => {
    vi.stubEnv(
      "REVIEW",
      JSON.stringify({ reviewed: false, skip_reason: "already reviewed", findings: [] }),
    );
    vi.stubEnv("PR_NUMBER", "612");
    vi.stubEnv("HEAD_SHA", SHA);
    const github = {
      rest: { issues: { createComment: vi.fn() }, pulls: { createReview: vi.fn() } },
    };
    try {
      await expect(
        postDispatchedReview({ github, context: { repo: { owner: "o", repo: "r" } }, core: {} }),
      ).rejects.toThrow(/didn't review/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
    expect(github.rest.pulls.createReview).not.toHaveBeenCalled();
  });

  it("fails the run when a finding can't be an inline thread, after posting it", async () => {
    vi.stubEnv(
      "REVIEW",
      JSON.stringify({
        reviewed: true,
        findings: [{ path: "", line: 0, body: "Something is off somewhere." }],
      }),
    );
    vi.stubEnv("PR_NUMBER", "612");
    vi.stubEnv("HEAD_SHA", SHA);
    const github = {
      rest: { issues: { createComment: vi.fn() }, pulls: { createReview: vi.fn() } },
    };
    try {
      await expect(
        postDispatchedReview({
          github,
          context: { repo: { owner: "o", repo: "r" } },
          core: { warning: vi.fn() },
        }),
      ).rejects.toThrow(/couldn't be placed on a line/);
    } finally {
      vi.unstubAllEnvs();
    }
    // Still posted, so nobody loses the finding.
    expect(github.rest.pulls.createReview).toHaveBeenCalled();
  });

  it("fails the dispatched run when no review was posted", () => {
    const review = parse(claudeReviewWorkflow) as Workflow;
    const last = job(review, "post_dispatched_review").steps.at(-1);
    expect(last?.name).toBe("Fail when no review was posted");
    expect(last?.if).toContain("steps.post.outcome != 'success'");
  });

  it("names its run so the merge pass can find it", () => {
    expect(reviewRunName(612, SHA)).toBe(`Claude Code review PR #612 @ ${SHA}`);
    const workflow = parse(claudeReviewWorkflow) as { "run-name": string };
    expect(workflow["run-name"]).toContain(
      "format('Claude Code review PR #{0} @ {1}', inputs.pr_number, inputs.head_sha)",
    );
  });

  it("turns findings into inline comments, and lists the ones without a line", () => {
    const payload = reviewPayload(
      [
        { path: "src/a.ts", line: 12, start_line: 10, body: "Off by one." },
        { path: "src/b.ts", line: 0, body: "No line for this one." },
        { path: "src/c.ts", line: 3, body: "   " },
      ],
      SHA,
    );
    expect(payload.count).toBe(2);
    expect(payload.comments).toEqual([
      {
        path: "src/a.ts",
        line: 12,
        side: "RIGHT",
        body: "Off by one.",
        start_line: 10,
        start_side: "RIGHT",
      },
    ]);
    expect(payload.body).toContain("Found 2 issue(s) on 0123456.");
    expect(payload.body).toContain("- No line for this one.");
  });

  it("says so when there is nothing", () => {
    const payload = reviewPayload([], SHA);
    expect(payload.count).toBe(0);
    expect(payload.body).toContain("No issues found.");
  });
});

describe("the Claude review's daily cap", () => {
  /** One attempt of a run: whether its review step ran, and whether the cap let it through. */
  type Attempt = {
    /** The "Claude Code review" step: done, still running, skipped by the cap, or not reached yet. */
    review?: "done" | "running" | "skipped" | "pending";
    /** Whether its "Under the daily cap" step ran. */
    passed?: boolean;
    /** When its review step started; today by default. */
    startedAt?: string;
  };
  type Run = {
    id: number;
    event: "pull_request" | "workflow_dispatch";
    status: string;
    /** Every attempt, oldest first; the last is the run's latest. */
    attempts: Attempt[];
    /** When the run last changed; now by default. */
    updatedAt?: string;
  };

  const now = () => new Date().toISOString();
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

  /** The jobs API's answer for a run, every attempt's jobs (filter=all). */
  function jobsOf(run: Run) {
    const step = (name: string, state: string | undefined, startedAt?: string) => {
      switch (state) {
        case "done":
          return {
            name,
            status: "completed",
            conclusion: "success",
            started_at: startedAt ?? now(),
          };
        case "running":
          return { name, status: "in_progress", conclusion: null, started_at: startedAt ?? now() };
        case "skipped":
          return { name, status: "completed", conclusion: "skipped", started_at: null };
        default:
          return { name, status: "queued", conclusion: null, started_at: null };
      }
    };
    return {
      jobs: run.attempts.map((a, i) => ({
        name: "review",
        run_attempt: i + 1,
        steps: [
          step("Daily review cap", "done"),
          step(
            "Under the daily cap",
            a.passed ? "done" : a.review === "skipped" ? "skipped" : undefined,
          ),
          step("Claude Code review", a.review, a.startedAt),
        ],
      })),
    };
  }

  /**
   * Runs a job's real "Daily review cap" script with a stand-in `gh` that
   * answers from `runs` through the script's own jq filters: the runs list, and
   * each run's jobs. The jobs answer is given only for a filter=all read, so a
   * script that asks for the latest attempt's jobs alone fails closed.
   */
  function runCap(
    jobName: "review" | "review_cap" | "review_dispatched",
    runs: Run[],
    opts: { failList?: boolean; attempt?: number; env?: Record<string, string> } = {},
  ) {
    const workflow = parse(claudeReviewWorkflow);
    const step = workflow.jobs[jobName].steps.find(
      (s: { name?: string }) => s.name === "Daily review cap",
    );
    // Expressions GitHub would fill in are left out; opts.env stands in for them.
    const stepEnv = Object.fromEntries(
      Object.entries((step?.env ?? {}) as Record<string, string>).filter(
        ([, value]) => !String(value).includes("${{"),
      ),
    );
    const dir = mkdtempSync(join(tmpdir(), "review-cap-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(dir, "runs.json"),
        JSON.stringify({
          workflow_runs: runs.map((r) => ({
            id: r.id,
            run_attempt: r.attempts.length,
            event: r.event,
            status: r.status,
            updated_at: r.updatedAt ?? now(),
          })),
        }),
      );
      for (const r of runs)
        writeFileSync(join(dir, `jobs-${r.id}.json`), JSON.stringify(jobsOf(r)));
      writeFileSync(
        join(bin, "gh"),
        [
          "#!/usr/bin/env bash",
          'url="$2"',
          'echo "$url" >> "$FAKE/calls"',
          'filter=""',
          'while [ $# -gt 0 ]; do [ "$1" = --jq ] && filter="$2"; shift; done',
          'case "$url" in',
          "  */workflows/claude-review.yml/runs*)",
          '    [ -n "$FAIL_LIST" ] && exit 1',
          '    case "$url" in *page=1) jq -r "$filter" "$FAKE/runs.json" ;; esac ;;',
          "  */actions/runs/*/jobs*)",
          '    case "$url" in *filter=all*) ;; *) exit 1 ;; esac',
          "    id=${url#*/actions/runs/}; id=${id%%/*}",
          '    jq -r "$filter" "$FAKE/jobs-$id.json" ;;',
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const output = join(dir, "output");
      writeFileSync(output, "");
      writeFileSync(join(dir, "calls"), "");
      let code = 0;
      try {
        execFileSync("bash", ["-e", "-c", String(step?.run)], {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            FAKE: dir,
            GITHUB_REPOSITORY: "stratum-eng/stratum",
            GITHUB_RUN_ID: "999",
            GITHUB_RUN_ATTEMPT: String(opts.attempt ?? 1),
            GITHUB_OUTPUT: output,
            ...(opts.failList ? { FAIL_LIST: "1" } : {}),
            ...stepEnv,
            ...opts.env,
          },
          stdio: "pipe",
        });
      } catch (error) {
        code = (error as { status?: number }).status ?? 1;
      }
      const underCap = readFileSync(output, "utf8").match(/under_cap=(true|false)/)?.[1];
      const calls = readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
      return { code, underCap, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const reviewed = (n: number, from = 1, event: Run["event"] = "pull_request"): Run[] =>
    Array.from({ length: n }, (_, i) => ({
      id: from + i,
      event,
      status: "completed",
      attempts: [{ review: "done", passed: true }],
    }));

  it("leaves 5 of the 20 daily reviews for the workshop's dispatched reviews", () => {
    expect(runCap("review_cap", reviewed(14)).underCap).toBe("true");
    expect(runCap("review_cap", reviewed(15)).underCap).toBe("false");
    // The same day, a dispatched review still has room.
    expect(runCap("review_dispatched", reviewed(15)).underCap).toBe("true");
    const dispatched = reviewed(5, 100, "workflow_dispatch");
    expect(runCap("review_dispatched", [...reviewed(15), ...dispatched]).underCap).toBe("false");
    expect(runCap("review_dispatched", [...reviewed(15), ...dispatched.slice(1)]).underCap).toBe(
      "true",
    );
  });

  it("doesn't count runs the cap stopped, and leaves this attempt out", () => {
    const capped: Run[] = reviewed(30).map((r) => ({ ...r, attempts: [{ review: "skipped" }] }));
    expect(runCap("review_cap", capped).underCap).toBe("true");
    const self: Run = {
      id: 999,
      event: "pull_request",
      status: "in_progress",
      attempts: [{ review: "pending", passed: true }],
    };
    expect(runCap("review_cap", [...reviewed(14), self]).underCap).toBe("true");
  });

  it("counts runs still going once the cap let them through, not those waiting their turn", () => {
    const through: Run[] = [
      { id: 50, event: "pull_request", status: "in_progress", attempts: [{ passed: true }] },
      {
        id: 51,
        event: "pull_request",
        status: "in_progress",
        attempts: [{ review: "running", passed: true }],
      },
    ];
    expect(runCap("review_cap", [...reviewed(13), ...through]).underCap).toBe("false");
    // Runs queued behind this one at the cap: each counts itself in turn.
    const waiting: Run[] = [50, 51, 52].map((id) => ({
      id,
      event: "pull_request",
      status: id === 52 ? "queued" : "in_progress",
      attempts: [{}],
    }));
    expect(runCap("review_cap", [...reviewed(14), ...waiting]).underCap).toBe("true");
    // A dispatched review waiting its turn doesn't take the room of the one ahead of it.
    const queued: Run = { id: 60, event: "workflow_dispatch", status: "queued", attempts: [{}] };
    expect(runCap("review_dispatched", [...reviewed(19), queued]).underCap).toBe("true");
  });

  it("counts every attempt by (run_id, run_attempt), this run's earlier ones too", () => {
    // This run is a re-run (attempt 2) of a run whose first attempt reviewed.
    const self: Run = {
      id: 999,
      event: "pull_request",
      status: "in_progress",
      attempts: [{ review: "done", passed: true }, {}],
    };
    expect(runCap("review", [...reviewed(14), self], { attempt: 2 }).underCap).toBe("false");
    expect(runCap("review", [...reviewed(13), self], { attempt: 2 }).underCap).toBe("true");
    // Another run that reviewed twice counts twice; an attempt the cap stopped, not at all.
    const twice: Run = {
      id: 70,
      event: "pull_request",
      status: "completed",
      attempts: [{ review: "done", passed: true }, { review: "skipped" }, { review: "done" }],
    };
    expect(runCap("review_cap", [...reviewed(12), twice]).underCap).toBe("true");
    expect(runCap("review_cap", [...reviewed(13), twice]).underCap).toBe("false");
    // Every attempt's jobs are read (the stand-in answers only filter=all).
    const { calls } = runCap("review_cap", [twice]);
    expect(calls.filter((url) => url.includes("/jobs"))).toEqual([
      "repos/stratum-eng/stratum/actions/runs/70/jobs?filter=all&per_page=100",
    ]);
  });

  it("counts a review on the day it ran", () => {
    // Started yesterday, re-run today: only today's attempt counts today.
    const rerun: Run = {
      id: 80,
      event: "pull_request",
      status: "completed",
      attempts: [{ review: "done", startedAt: daysAgo(1) }, { review: "done" }],
    };
    expect(runCap("review_cap", [...reviewed(13), rerun]).underCap).toBe("true");
    expect(runCap("review_cap", [...reviewed(14), rerun]).underCap).toBe("false");
    // A run that last changed before today isn't read at all.
    const old: Run = { ...rerun, id: 81, updatedAt: daysAgo(1) };
    const { underCap, calls } = runCap("review_cap", [...reviewed(14), old]);
    expect(underCap).toBe("true");
    expect(calls.some((url) => url.includes("/runs/81/"))).toBe(false);
  });

  it("fails closed when today's runs can't be read (SI-136)", () => {
    for (const name of ["review_cap", "review"] as const) {
      const pr = runCap(name, [], { failList: true });
      expect(pr.code, name).not.toBe(0);
      // Not "under_cap=false": the report job would call that "daily cap reached"
      // and leave it out of its failure streak.
      expect(pr.underCap, name).toBeUndefined();
    }
    const dispatched = runCap("review_dispatched", [], { failList: true });
    expect(dispatched.code).not.toBe(0);
    expect(dispatched.underCap).toBe("false");
  });

  it("has the review job take review_cap's answer for its attempt, and count again on a re-run", () => {
    const checked = (result: string, underCap: string, attempt = "1") => ({
      CHECKED_RESULT: result,
      CHECKED_ATTEMPT: attempt,
      CHECKED_UNDER_CAP: underCap,
    });
    // Same attempt: no count of its own, so no wait-free second read.
    const same = runCap("review", reviewed(30), { env: checked("success", "true") });
    expect(same.underCap).toBe("true");
    expect(same.calls).toEqual([]);
    expect(runCap("review", [], { env: checked("success", "false") }).underCap).toBe("false");
    // review_cap couldn't count: fail without reviewing, and without "under_cap".
    const failed = runCap("review", [], { env: checked("failure", "") });
    expect(failed.code).not.toBe(0);
    expect(failed.underCap).toBeUndefined();
    // The job re-run alone, so review_cap's answer is attempt 1's: count again.
    const rerun = runCap("review", reviewed(15), { attempt: 2, env: checked("success", "true") });
    expect(rerun.underCap).toBe("false");
    expect(rerun.calls.length).toBeGreaterThan(0);
  });

  it("checks one pull request's cap at a time, queuing the rest, apart from the workshop's", () => {
    const workflow = parse(claudeReviewWorkflow);
    const { review_cap: cap, review, review_dispatched: dispatched } = workflow.jobs;
    // Every waiting check stays in line: without queue: max, GitHub keeps one
    // waiting run per group and cancels the one before it.
    expect(cap.concurrency).toEqual({
      group: "claude-review-pull-request-cap",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(dispatched.concurrency).toEqual({
      group: "claude-review-dispatched",
      "cancel-in-progress": false,
      queue: "max",
    });
    // Only the short cap check waits; reviews run side by side.
    expect(review.concurrency).toBeUndefined();
    expect(review.needs).toBe("review_cap");
    expect(cap["timeout-minutes"]).toBeLessThanOrEqual(5);
    // It reads runs and nothing else.
    expect(cap.permissions).toEqual({ actions: "read" });
    // A failed cap check still reaches the review job, which fails and is reported.
    expect(review.if).toContain("needs.review_cap.result != 'skipped'");
    expect(review.if).toContain("!cancelled()");
    // review_cap runs for exactly the pull requests the review is for.
    const conditions = (s: string) => s.slice(s.indexOf("github.repository"));
    expect(conditions(review.if)).toBe(conditions(cap.if));
    // One script for both, so a re-run of the review job alone is capped the same way.
    const capStep = (j: { steps: Step[] }) => j.steps.find((s) => s.name === "Daily review cap");
    expect(capStep(review)?.run).toBe(capStep(cap)?.run);
    expect(capStep(review)?.env?.CHECKED_ATTEMPT).toBe("${{ needs.review_cap.outputs.attempt }}");
    expect(cap.outputs.attempt).toBe("${{ github.run_attempt }}");
  });

  it("marks each attempt the cap let through with the step the count reads", () => {
    const workflow = parse(claudeReviewWorkflow);
    for (const name of ["review_cap", "review", "review_dispatched"]) {
      const steps: Step[] = workflow.jobs[name].steps;
      const names = steps.map((s) => s.name);
      const mark = steps.find((s) => s.name === "Under the daily cap");
      expect(mark?.if, name).toBe("steps.cap.outputs.under_cap == 'true'");
      expect(names.indexOf("Under the daily cap"), name).toBe(
        names.indexOf("Daily review cap") + 1,
      );
      const run = String(steps.find((s) => s.name === "Daily review cap")?.run);
      expect(run, name).toContain('.name == "Under the daily cap"');
      expect(run, name).toContain("jobs?filter=all");
      expect(run, name).toContain(".run_attempt");
    }
  });
});

describe("the PR preview", () => {
  it("won't deploy a PR the workshop marked ready, since no person approved its code", () => {
    const preview = parse(prPreviewWorkflow) as Workflow;
    const guard = job(preview, "preview_guard");
    expect(guard.permissions).toEqual({ "pull-requests": "read", issues: "read" });
    expect(guard.steps[0]?.run).toContain('select(.event == "ready_for_review")');
    // Only a person counts: any app (the workshop's github-actions[bot] among
    // them) is a Bot.
    expect(guard.steps[0]?.run).toContain(".actor.type");
    expect(guard.steps[0]?.run).toContain('[ "$last" != "User" ]');
    const deploy = job(preview, "deploy");
    expect(deploy.needs).toBe("preview_guard");
    expect(deploy.if).toContain("needs.preview_guard.outputs.allowed == 'true'");
  });
});

describe("the review the workshop dispatches", () => {
  it("lets the merge pass start the review it waits for", () => {
    const review = parse(claudeReviewWorkflow) as Workflow;
    expect(review.on).toHaveProperty("workflow_dispatch");
    expect(job(review, "review").if).toContain("github.event_name == 'pull_request'");
    expect(job(review, "review_dispatched").if).toContain(
      "github.event_name == 'workflow_dispatch'",
    );
    const post = job(review, "post_dispatched_review").steps.find((s) =>
      s.with?.script?.includes("postDispatchedReview"),
    );
    // The posting code runs with a write token, so it comes from main, never the PR.
    expect(post?.with?.script).toContain("/_main/scripts/dispatched-review.mjs");
  });

  it("keeps the write token out of the job that runs a model over the pull request", () => {
    const review = parse(claudeReviewWorkflow) as Workflow;
    const reading = job(review, "review_dispatched");
    const writing = job(review, "post_dispatched_review");
    // Every scope read-only, and no id-token, which the action would trade for
    // the Claude app's token (one that can write).
    for (const [scope, level] of Object.entries(reading.permissions ?? {})) {
      expect(level, scope).toBe("read");
    }
    expect(reading.permissions).not.toHaveProperty("id-token");
    const claude = reading.steps.find((s) => s.uses?.startsWith("anthropics/claude-code-action"));
    expect(claude?.with?.github_token).toBe("${{ github.token }}");
    expect(reading.if).toContain("github.ref == 'refs/heads/main'");
    // The PR's own agent settings are replaced with main's before the model runs.
    const names = reading.steps.map((s) => s.name);
    const settings = reading.steps.find((s) => s.name === "Use main's agent settings");
    // Agent settings are removed in every folder, not just the root.
    expect(settings?.run).toContain("-name CLAUDE.md");
    expect(settings?.run).toContain("-name .mcp.json");
    expect(settings?.run).toContain("-type d -name .claude");
    expect(settings?.run).toContain("AGENTS.md?ref=main");
    expect(names.indexOf("Use main's agent settings")).toBeLessThan(
      names.indexOf("Claude Code review"),
    );
    expect(usesClaude(writing)).toBe(false);
    for (const step of writing.steps) {
      if (step.uses?.startsWith("actions/checkout")) expect(step.with?.ref).toBe("main");
    }
  });
});

describe("the dispatched review's own guardrails", () => {
  it("limits outbound traffic and sandboxes the review's commands", () => {
    const review = parse(claudeReviewWorkflow) as Workflow;
    const j = job(review, "review_dispatched");
    const first = j.steps[0];
    expect(first?.uses).toMatch(/^step-security\/harden-runner@[0-9a-f]{40}$/);
    expect(first?.with?.["egress-policy"]).toBe("block");
    const hosts = String(first?.with?.["allowed-endpoints"] ?? "")
      .split(/\s+/)
      .filter(Boolean);
    expect(hosts).toContain("api.anthropic.com:443");
    for (const host of hosts) expect(host).not.toContain("*");
    for (const host of ["azure.archive.ubuntu.com", "archive.ubuntu.com", "security.ubuntu.com"]) {
      expect(hosts).toContain(`${host}:80`);
      expect(hosts).toContain(`${host}:443`);
    }
    const env = (j as Job & { env?: Record<string, string> }).env ?? {};
    expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    const names = j.steps.map((step) => step.name);
    const sandbox = names.indexOf("Sandbox for the agent's commands");
    const drop = names.indexOf("Drop root for the agent");
    expect(sandbox).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(sandbox);
    const claude = j.steps.findIndex((step) =>
      step.uses?.startsWith("anthropics/claude-code-action"),
    );
    expect(drop).toBeLessThan(claude);
    const args = String(j.steps[claude]?.with?.claude_args ?? "");
    for (const rule of [
      "Read(//proc/**)",
      "Grep(//proc/**)",
      "Glob(//proc/**)",
      "Read(//sys/**)",
    ]) {
      expect(args, rule).toContain(`"${rule}"`);
    }
    // A review that skipped, or a run for a commit the PR moved past, fails.
    expect(args).toContain('"required":["reviewed","findings"]');
    const check = j.steps.find((step) => String(step.run ?? "").includes("HEAD_SHA"));
    expect(String(check?.run)).not.toContain("review=false");
  });

  it("redacts credential shapes from findings before posting them", () => {
    const token = `ghp_${"a".repeat(36)}`;
    expect(new RegExp(CREDENTIAL_PATTERN.source).test(token)).toBe(true);
    expect(redactForPosting(`leaked ${token} here`)).toBe("leaked [redacted] here");
  });

  it("redacts a credential shape in a finding's path, inline and in the fallback comment", async () => {
    const token = `ghp_${"b".repeat(36)}`;
    vi.stubEnv(
      "REVIEW",
      JSON.stringify({
        reviewed: true,
        findings: [{ path: `src/${token}.ts`, line: 4, body: "Look here." }],
      }),
    );
    vi.stubEnv("PR_NUMBER", "612");
    vi.stubEnv("HEAD_SHA", SHA);
    const createReview = vi.fn().mockRejectedValue(new Error("line not in diff"));
    const createComment = vi.fn();
    const github = { rest: { issues: { createComment }, pulls: { createReview } } };
    try {
      await expect(
        postDispatchedReview({
          github,
          context: { repo: { owner: "o", repo: "r" } },
          core: { warning: vi.fn() },
        }),
      ).rejects.toThrow(/couldn't be placed on a line/);
    } finally {
      vi.unstubAllEnvs();
    }
    const sent = JSON.stringify([createReview.mock.calls, createComment.mock.calls]);
    expect(sent).not.toContain(token);
    expect(sent).toContain("src/[redacted].ts");
  });

  it("still sees a token with a hidden character inside it", () => {
    for (const point of [0x00ad, 0x180e, 0x200b, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0xfeff]) {
      const token = `ghp_${"a".repeat(18)}${String.fromCodePoint(point)}${"a".repeat(18)}`;
      expect(redactForPosting(`leaked ${token}`), point.toString(16)).toMatch(/^\[withheld/);
    }
  });
});
