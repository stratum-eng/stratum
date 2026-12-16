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
  type Run = {
    id: number;
    event: "pull_request" | "workflow_dispatch";
    status: string;
    reviewed?: boolean;
  };

  /**
   * Runs a job's real "Daily review cap" script with a stand-in `gh` that
   * answers from `runs`: the runs list for today, and for each finished run
   * whether its "Claude Code review" step ran.
   */
  function runCap(
    jobName: "review" | "review_dispatched",
    runs: Run[],
    opts: { failList?: boolean } = {},
  ) {
    const workflow = parse(claudeReviewWorkflow);
    const step = workflow.jobs[jobName].steps.find(
      (s: { name?: string }) => s.name === "Daily review cap",
    );
    const dir = mkdtempSync(join(tmpdir(), "review-cap-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(dir, "runs.txt"),
        runs.map((r) => `${r.id} ${r.event} ${r.status}`).join("\n") + (runs.length ? "\n" : ""),
      );
      for (const r of runs) writeFileSync(join(dir, `jobs-${r.id}`), r.reviewed ? "1" : "0");
      writeFileSync(
        join(bin, "gh"),
        [
          "#!/usr/bin/env bash",
          'url="$2"',
          'case "$url" in',
          "  */workflows/claude-review.yml/runs*)",
          '    [ -n "$FAIL_LIST" ] && exit 1',
          '    case "$url" in *page=1) cat "$FAKE/runs.txt" ;; esac ;;',
          "  */actions/runs/*/jobs*)",
          "    id=${url#*/actions/runs/}; id=${id%%/*}",
          '    cat "$FAKE/jobs-$id" ;;',
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const output = join(dir, "output");
      writeFileSync(output, "");
      let code = 0;
      try {
        execFileSync("bash", ["-e", "-c", String(step?.run)], {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            FAKE: dir,
            GITHUB_REPOSITORY: "stratum-eng/stratum",
            GITHUB_RUN_ID: "999",
            GITHUB_OUTPUT: output,
            ...(opts.failList ? { FAIL_LIST: "1" } : {}),
            ...step?.env,
          },
          stdio: "pipe",
        });
      } catch (error) {
        code = (error as { status?: number }).status ?? 1;
      }
      const underCap = readFileSync(output, "utf8").match(/under_cap=(true|false)/)?.[1];
      return { code, underCap };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const prRuns = (n: number, from = 1): Run[] =>
    Array.from({ length: n }, (_, i) => ({
      id: from + i,
      event: "pull_request" as const,
      status: "completed",
      reviewed: true,
    }));

  it("leaves 5 of the 20 daily reviews for the workshop's dispatched reviews", () => {
    expect(runCap("review", prRuns(14)).underCap).toBe("true");
    expect(runCap("review", prRuns(15)).underCap).toBe("false");
    // The same day, a dispatched review still has room.
    expect(runCap("review_dispatched", prRuns(15)).underCap).toBe("true");
    const dispatched: Run[] = Array.from({ length: 5 }, (_, i) => ({
      id: 100 + i,
      event: "workflow_dispatch",
      status: "completed",
      reviewed: true,
    }));
    expect(runCap("review_dispatched", [...prRuns(15), ...dispatched]).underCap).toBe("false");
    expect(runCap("review_dispatched", [...prRuns(15), ...dispatched.slice(1)]).underCap).toBe(
      "true",
    );
  });

  it("doesn't count runs the cap stopped, and leaves this run out", () => {
    const capped = prRuns(30).map((r) => ({ ...r, reviewed: false }));
    expect(runCap("review", capped).underCap).toBe("true");
    const withSelf = [
      ...prRuns(14),
      { id: 999, event: "pull_request" as const, status: "in_progress" },
    ];
    expect(runCap("review", withSelf).underCap).toBe("true");
  });

  it("counts runs still queued or in_progress", () => {
    const going: Run[] = [
      { id: 50, event: "pull_request", status: "queued" },
      { id: 51, event: "pull_request", status: "in_progress" },
    ];
    expect(runCap("review", [...prRuns(13), ...going]).underCap).toBe("false");
  });

  it("fails closed when today's runs can't be read (SI-136)", () => {
    const pr = runCap("review", [], { failList: true });
    expect(pr.code).not.toBe(0);
    // Not "under_cap=false": the report job would call that "daily cap reached"
    // and leave it out of its failure streak.
    expect(pr.underCap).toBeUndefined();
    const dispatched = runCap("review_dispatched", [], { failList: true });
    expect(dispatched.code).not.toBe(0);
    expect(dispatched.underCap).toBe("false");
  });

  it("keeps one dispatched review at a time, so two can't both read room under the cap", () => {
    const workflow = parse(claudeReviewWorkflow);
    expect(workflow.jobs.review_dispatched.concurrency).toEqual({
      group: "claude-review-dispatched",
      "cancel-in-progress": false,
    });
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
