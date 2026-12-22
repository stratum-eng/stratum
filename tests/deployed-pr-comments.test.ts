/**
 * The "deployed to production in run N" comments (SI-81): which deployment
 * came before, which pull requests a deploy carried, the comment itself, and
 * that the production job runs it after checking the deployed commit.
 */
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import ciWorkflow from "../.github/workflows/ci.yml?raw";
import {
  COMMENTS_PER_PAGE,
  commentBody,
  commentOnDeployedPrs,
  hasDeployedMarker,
  MARKER,
  MAX_COMMENT_PAGES,
  MAX_PRS,
  mergedPrNumbers,
  previousDeploySha,
  // @ts-expect-error - plain .mjs script run by actions/github-script; no types,
  // as with scripts/deploy-guard.mjs in tests/deploy-race.test.ts.
} from "../scripts/deployed-pr-comments.mjs";

const NEW = "3883462800000000000000000000000000000000";
const OLD = "41ee650a2417892ab9ae2331cb7bc1b36158a81b";
const OLDER = "90a7721784653a6dac6e6d68476e7ac09a448b19";

const pull = (number: number, merged = true, base = "main") => ({
  number,
  merged_at: merged ? "2026-12-06T18:00:00Z" : null,
  base: { ref: base },
});

describe("previousDeploySha", () => {
  it("takes the newest successful deployment of another commit", () => {
    expect(
      previousDeploySha(
        [
          { sha: NEW, succeeded: true },
          { sha: OLD, succeeded: false },
          { sha: OLDER, succeeded: true },
        ],
        NEW,
      ),
    ).toBe(OLDER);
  });

  it("is null when nothing earlier succeeded", () => {
    expect(previousDeploySha([{ sha: OLD, succeeded: false }], NEW)).toBeNull();
    expect(previousDeploySha([], NEW)).toBeNull();
  });
});

describe("mergedPrNumbers", () => {
  it("keeps pull requests merged into main, once each, in order", () => {
    expect(
      mergedPrNumbers([
        [pull(571)],
        [pull(570), pull(571)],
        [pull(9, false), pull(8, true, "release")],
      ]),
    ).toEqual([571, 570]);
  });

  it("caps a backlog", () => {
    const many = Array.from({ length: MAX_PRS + 5 }, (_, i) => [pull(i + 1)]);
    expect(mergedPrNumbers(many)).toHaveLength(MAX_PRS);
  });
});

describe("commentBody", () => {
  it("names the run and the short commit, behind the marker", () => {
    const body = commentBody({ runNumber: 812, runUrl: "https://x/runs/1", sha: NEW });
    expect(body.startsWith(MARKER)).toBe(true);
    expect(body).toContain(
      "Deployed to production in [run 812](https://x/runs/1) (commit `3883462`).",
    );
  });
});

function fakeGithub(existing: Record<number, string[]> = {}) {
  const created: Array<{ issue_number: number; body: string }> = [];
  const github = {
    rest: {
      repos: {
        listDeployments: vi.fn(async () => ({
          data: [
            { id: 3, sha: NEW },
            { id: 2, sha: OLD },
          ],
        })),
        listDeploymentStatuses: vi.fn(async () => ({ data: [{ state: "success" }] })),
        compareCommits: vi.fn(async () => ({ data: { commits: [{ sha: "a" }, { sha: "b" }] } })),
        listPullRequestsAssociatedWithCommit: vi.fn(
          async ({ commit_sha }: { commit_sha: string }) => ({
            data: commit_sha === "a" ? [pull(570)] : [pull(571)],
          }),
        ),
      },
      issues: {
        listComments: vi.fn(
          async ({
            issue_number,
            per_page,
            page = 1,
          }: {
            issue_number: number;
            per_page: number;
            page?: number;
          }) => ({
            data: (existing[issue_number] ?? [])
              .slice((page - 1) * per_page, page * per_page)
              .map((body) => ({ body })),
          }),
        ),
        createComment: vi.fn(async (args: { issue_number: number; body: string }) => {
          created.push(args);
          return { data: {} };
        }),
      },
    },
  };
  return { github, created };
}

const context = {
  repo: { owner: "stratum-eng", repo: "stratum" },
  sha: NEW,
  runId: 99,
  runNumber: 812,
  serverUrl: "https://github.com",
};
const core = () => ({ info: vi.fn(), notice: vi.fn(), warning: vi.fn() });

describe("commentOnDeployedPrs", () => {
  it("comments on each pull request the deploy carried, compared with the last deploy", async () => {
    const { github, created } = fakeGithub();
    await commentOnDeployedPrs({ github, context, core: core() });
    expect(github.rest.repos.compareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ base: OLD, head: NEW }),
    );
    expect(created.map((c) => c.issue_number)).toEqual([570, 571]);
    expect(created[0]?.body).toContain("https://github.com/stratum-eng/stratum/actions/runs/99");
  });

  it("does not comment twice on a re-run", async () => {
    const { github, created } = fakeGithub({ 570: [`${MARKER}\nDeployed…`] });
    await commentOnDeployedPrs({ github, context, core: core() });
    expect(created.map((c) => c.issue_number)).toEqual([571]);
  });

  it("finds the marker on a later page of a long thread", async () => {
    const chatter = Array.from({ length: COMMENTS_PER_PAGE + 20 }, (_, i) => `comment ${i}`);
    const { github, created } = fakeGithub({
      570: [...chatter, `${MARKER}\nDeployed…`],
      571: chatter,
    });
    const log = core();
    await commentOnDeployedPrs({ github, context, core: log });
    expect(created.map((c) => c.issue_number)).toEqual([571]);
    // 571 has two pages without the marker; both are read before commenting.
    const pages571 = github.rest.issues.listComments.mock.calls
      .map(([args]) => args)
      .filter((args) => args.issue_number === 571)
      .map((args) => args.page);
    expect(pages571).toEqual([1, 2]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("Commented on 1 of 2"));
  });

  it("warns instead of failing the deploy when GitHub refuses", async () => {
    const { github } = fakeGithub();
    github.rest.repos.listDeployments.mockRejectedValueOnce(new Error("Resource not accessible"));
    const log = core();
    await expect(commentOnDeployedPrs({ github, context, core: log })).resolves.toBeUndefined();
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("Resource not accessible"));
  });
});

describe("hasDeployedMarker", () => {
  const listing = (pages: string[][]) => {
    const listComments = vi.fn(async ({ page = 1 }: { page?: number }) => ({
      data: (pages[page - 1] ?? []).map((body) => ({ body })),
    }));
    return { github: { rest: { issues: { listComments } } }, listComments };
  };
  const full = (word: string) => Array.from({ length: COMMENTS_PER_PAGE }, () => word);
  const args = { owner: "stratum-eng", repo: "stratum", issueNumber: 7 };

  it("stops at the page that has the marker", async () => {
    const { github, listComments } = listing([
      full("hi"),
      [...full("hi").slice(1), MARKER],
      full("hi"),
    ]);
    await expect(hasDeployedMarker({ github, ...args })).resolves.toBe(true);
    expect(listComments).toHaveBeenCalledTimes(2);
  });

  it("stops at a short page without it", async () => {
    const { github, listComments } = listing([full("hi"), ["last"]]);
    await expect(hasDeployedMarker({ github, ...args })).resolves.toBe(false);
    expect(listComments).toHaveBeenCalledTimes(2);
  });

  it("treats a thread past the page cap as marked rather than risk a second comment", async () => {
    const { github, listComments } = listing(
      Array.from({ length: MAX_COMMENT_PAGES + 1 }, () => full("hi")),
    );
    await expect(hasDeployedMarker({ github, ...args })).resolves.toBe(true);
    expect(listComments).toHaveBeenCalledTimes(MAX_COMMENT_PAGES);
  });
});

describe("ci.yml production deploy", () => {
  const job = (
    parse(ciWorkflow) as {
      jobs: Record<
        string,
        {
          permissions: Record<string, string>;
          steps: Array<{ name?: string; if?: string; with?: { script?: string } }>;
        }
      >;
    }
  ).jobs["deploy-production"];
  const names = job?.steps.map((step) => step.name) ?? [];

  it("checks the deployed commit, then comments, before any failure notice", () => {
    const check = names.indexOf("Smoke test - Deployed commit");
    const comment = names.indexOf("Comment on deployed pull requests");
    expect(check).toBeGreaterThan(names.indexOf("Deploy to Cloudflare Production"));
    expect(comment).toBeGreaterThan(check);
    expect(job?.steps[comment]?.if).toBe("success()");
    expect(job?.steps[comment]?.with?.script).toContain("scripts/deployed-pr-comments.mjs");
  });

  it("can read deployments and write the pull request comments, and nothing more", () => {
    expect(job?.permissions).toEqual({
      issues: "write",
      contents: "read",
      deployments: "read",
      // Commenting on a pull request needs this, not just `issues: write` (SI-97).
      "pull-requests": "write",
    });
  });
});
