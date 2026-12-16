import { renderToString } from "hono/jsx/dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeDetailPage, splitEvalRounds } from "../src/ui/pages/change-detail";
import { CSS } from "../src/ui/styles";

const baseChange = {
  id: "chg_test123",
  project: "my-project",
  workspace: "fix-bug",
  createdAt: "2026-01-01T02:00:00.000Z",
};

function render(status: string, canReview = true): string {
  return renderToString(
    <ChangeDetailPage
      change={{ ...baseChange, status }}
      evalRuns={[]}
      provenance={null}
      canReview={canReview}
      user={null}
    />,
  );
}

describe("ChangeDetailPage provenance and merge metadata", () => {
  it("renders the provenance card when provenance is provided", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "merged", mergedAt: "2026-01-03T10:00:00.000Z" }}
        evalRuns={[]}
        provenance={{
          commitSha: "deadbeefcafe1234",
          workspace: "fix-bug",
          agentId: "agent_gpt",
          evalScore: 0.92,
          mergedAt: "2026-01-03T10:00:00.000Z",
        }}
        actors={{ users: {}, agents: { agent_gpt: "GPT builder" } }}
        user={null}
      />,
    );
    expect(html).toContain("Provenance");
    expect(html).toContain("deadbeefcafe1234");
    expect(html).toContain("GPT builder");
    expect(html).not.toContain("agent_gpt");
    expect(html).toContain("<dt>Merged</dt>");
    expect(html).toContain(
      '<time datetime="2026-01-03T10:00:00.000Z" title="Jan 3, 2026, 10:00 UTC">Jan 3, 2026</time>',
    );
  });

  it("omits the provenance card and merged row when absent", () => {
    const html = render("open");
    expect(html).not.toContain("Provenance");
    expect(html).not.toContain("<dt>Merged</dt>");
  });

  it("renders the Open GitHub PR action from githubPrUrl", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{
          ...baseChange,
          status: "promoted",
          githubPrUrl: "https://github.com/acme/api/pull/42",
        }}
        evalRuns={[]}
        provenance={null}
        user={null}
      />,
    );
    expect(html).toContain("Open GitHub PR");
    expect(html).toContain("https://github.com/acme/api/pull/42");
  });

  it("renders evaluator issues inside the evidence table", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "needs_changes" }}
        evalRuns={[
          {
            id: "evl_001",
            evaluatorType: "secret_scan",
            score: 0,
            passed: false,
            reason: "Secrets detected",
            issues: ["AWS key found in config.ts"],
            ranAt: "2026-01-02T01:00:00.000Z",
          },
        ]}
        provenance={null}
        user={null}
      />,
    );
    expect(html).toContain('<td class="cell-primary">Secret scan</td>');
    expect(html).not.toContain("secret_scan");
    expect(html).toContain("AWS key found in config.ts");
    expect(html).toContain("issue-list");
  });
});

describe("ChangeDetailPage actions", () => {
  it("offers reject and re-evaluation on an open change", () => {
    const html = render("open");
    expect(html).toContain("Reject change");
    expect(html).toContain("Run evaluations again");
    expect(html).not.toContain("Merge change");
  });

  it("offers merge to reviewers on an approved change", () => {
    const html = render("approved");
    expect(html).toContain("Merge change");
    expect(html).toContain("Reject change");
  });

  it("hides merge from non-reviewers", () => {
    const html = render("approved", false);
    expect(html).not.toContain("Merge change");
  });

  it("offers no actions on a merged change", () => {
    const html = render("merged");
    expect(html).not.toContain("Reject change");
    expect(html).not.toContain("Merge change");
    expect(html).not.toContain("<h2>Actions</h2>");
  });

  it("offers no actions on a rejected change", () => {
    const html = render("rejected");
    expect(html).not.toContain("Reject change");
    expect(html).not.toContain("<h2>Actions</h2>");
  });
});

describe("ChangeDetailPage while evaluation is pending (#412)", () => {
  const signedIn = { id: "user_test", email: "t@x.io", username: "test" };

  function renderAs(status: string, user: typeof signedIn | null): string {
    return renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status }}
        evalRuns={[]}
        provenance={null}
        canReview={user !== null}
        user={user}
      />,
    );
  }

  it("does not offer Approve while evaluating, but keeps request-changes and comment", () => {
    const html = renderAs("evaluating", signedIn);
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('value="request_changes"');
    expect(html).toContain('value="comment"');
    expect(html).toContain("Approval opens once evaluation has finished");
  });

  it("offers Approve once the verdict is in", () => {
    expect(renderAs("accepted", signedIn)).toContain('value="approve"');
  });

  it("never auto-refreshes a page a signed-in viewer can type into, and links a refresh instead", () => {
    for (const status of ["evaluating", "open"]) {
      const html = renderAs(status, signedIn);
      expect(html).not.toContain('http-equiv="refresh"');
      expect(html).toContain(`href="/changes/${baseChange.id}">Refresh</a>`);
    }
  });

  it("auto-refreshes for a signed-out viewer, who has no form to lose", () => {
    const html = renderAs("evaluating", null);
    expect(html).toContain('http-equiv="refresh"');
    expect(html).not.toContain(">Refresh</a>");
  });

  it("neither refreshes nor links a refresh once the verdict is in", () => {
    const html = renderAs("accepted", signedIn);
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toContain(">Refresh</a>");
  });
});

describe("ChangeDetailPage: what the change is", () => {
  const run = (id: string, type: string, passed: boolean, ranAt: string, roundId: string) => ({
    id,
    evaluatorType: type,
    score: passed ? 1 : 0,
    passed,
    reason: `${type} ${passed ? "ok" : "broke"}`,
    ranAt,
    roundId,
  });
  const first = "2026-11-10T01:33:59.008Z";
  const second = "2026-11-10T02:46:24.166Z";
  const twoRounds = [
    run("e1", "secret_scan", true, first, "r1"),
    run("e2", "llm", false, first, "r1"),
    run("e3", "secret_scan", true, second, "r2"),
    run("e4", "llm", true, second, "r2"),
  ];
  const diff = [
    { path: "docs/log.md", additions: 34, deletions: 0, lines: [] },
    { path: "README.md", additions: 2, deletions: 1, lines: [] },
  ];
  const commits = [
    { oid: "b".repeat(40), subject: "Fix a typo", authorName: "Ada", authoredAt: second },
    {
      oid: "a".repeat(40),
      subject: "Start the friction log",
      authorName: "Ada",
      authoredAt: first,
    },
  ];

  function page(props: Partial<Parameters<typeof ChangeDetailPage>[0]> = {}): string {
    return renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "accepted" }}
        evalRuns={[]}
        provenance={null}
        user={null}
        {...props}
      />,
    );
  }

  it("heads the page with the change's first commit, and keeps the id beneath it", () => {
    const html = page({
      diff,
      diffContext: { commits, behindBy: 0, forkPoint: "f".repeat(40), branch: "main" },
    });
    expect(html).toMatch(/<h1>Start the friction log /);
    expect(html).toContain("chg_test123");
  });

  it("prefers the change's own title to the commit subject, and shows its description", () => {
    const html = page({
      change: {
        ...baseChange,
        status: "accepted",
        title: "Keep a friction log",
        description: "Why we are doing this.\n\n- one\n- two",
      },
      diff,
      diffContext: { commits, behindBy: 0, forkPoint: "f".repeat(40), branch: "main" },
    });
    expect(html).toMatch(/<h1>Keep a friction log /);
    expect(html).toContain("<h2>Description</h2>");
    expect(html).toContain("Why we are doing this.");
  });

  it("has no description card for a change without one", () => {
    expect(page()).not.toContain("<h2>Description</h2>");
  });

  it("falls back to naming the workspace when the commits are not known", () => {
    expect(page()).toMatch(/<h1>Change from workspace fix-bug /);
  });

  it("says who opened the change and which agent wrote it", () => {
    const html = page({
      change: {
        ...baseChange,
        status: "accepted",
        openedBy: "ada",
        agentId: "agt_1",
        agentModel: "claude-fable-5-2",
      },
    });
    expect(html).toContain("opened by @ada");
    expect(html).toContain("unknown agent");
    expect(html).not.toContain("agt_1");
    expect(html).toContain("claude-fable-5-2");
  });

  it("totals the diff and lists the commits", () => {
    const html = page({
      diff,
      diffContext: { commits, behindBy: 0, forkPoint: "f".repeat(40), branch: "main" },
    });
    expect(html).toContain("2 files changed, +36 −1, in 2 commits");
    expect(html).toContain("Fix a typo");
    expect(html).toContain("aaaaaaaaaaaa");
    expect(html).not.toContain("behind main");
  });

  it("says when the workspace is behind and what the diff is taken from", () => {
    const html = page({
      diff,
      diffContext: {
        commits,
        behindBy: 3,
        forkPoint: "5604f6456e6f".padEnd(40, "0"),
        branch: "main",
      },
    });
    expect(html).toContain("The workspace is 3 commits behind main");
    expect(html).toContain("5604f6456e6f");
  });

  it("shows the latest evaluation on its own and folds earlier ones away", () => {
    const html = page({
      change: { ...baseChange, status: "accepted", evaluatedSha: "afc6556feaf2c8b8673e" },
      evalRuns: twoRounds,
    });
    const [latest, earlier] = html.split("earlier-runs");
    expect(latest).toContain("llm ok");
    expect(latest).not.toContain("llm broke");
    expect(latest).toContain("of revision");
    expect(latest).toContain("afc6556feaf2");
    expect(earlier).toContain("1 earlier evaluation, replaced by the one above");
    expect(earlier).toContain("llm broke");
  });

  it("keeps showing an earlier result the latest evaluation did not repeat", () => {
    // The merge gate takes each evaluator's newest result, so a failure from
    // an evaluator the latest round skipped still blocks the change.
    const runs = [
      run("old-scan", "secret_scan", false, first, `${first}#evr_a`),
      run("old-llm", "llm", false, first, `${first}#evr_a`),
      run("new-llm", "llm", true, second, `${second}#evr_b`),
    ];
    const split = splitEvalRounds(runs);
    expect(split.latest.map((r) => r.id)).toEqual(["new-llm"]);
    expect(split.stillCounted.map((r) => r.id)).toEqual(["old-scan"]);

    const html = page({ evalRuns: runs });
    const [shown, folded] = html.split("earlier-runs");
    expect(shown).toContain("Still counted from an earlier evaluation");
    expect(shown).toContain("secret_scan broke");
    expect(shown).not.toContain("llm broke");
    expect(folded).toContain("replaced except for the results shown above");
    expect(folded).toContain("llm broke");
  });

  it("counts nothing from earlier evaluations when the latest ran every evaluator", () => {
    expect(splitEvalRounds(twoRounds).stillCounted).toEqual([]);
    expect(page({ evalRuns: twoRounds })).not.toContain("Still counted");
  });

  it("has no earlier-evaluations fold for a change evaluated once", () => {
    expect(page({ evalRuns: twoRounds.slice(2) })).not.toContain("earlier-runs");
  });

  it("groups rows without a round id by when they ran", () => {
    const legacy = twoRounds.map(({ roundId: _roundId, ...rest }) => rest);
    const { latest, earlier } = splitEvalRounds(legacy);
    expect(latest.map((r) => r.id)).toEqual(["e3", "e4"]);
    expect(earlier.map((round) => round.map((r) => r.id))).toEqual([["e1", "e2"]]);
  });

  it("tells a reader of a promoted change where review and merging happen", () => {
    const html = page({
      change: {
        ...baseChange,
        status: "promoted",
        githubPrUrl: "https://github.com/acme/api/pull/42",
        githubPrNumber: 42,
      },
    });
    expect(html).toContain("promoted to GitHub");
    expect(html).toContain("pull request #");
    expect(html).toContain("Review and merging happen there");
  });

  describe("marking the pull request ready", () => {
    const promoted = {
      ...baseChange,
      status: "promoted",
      githubPrUrl: "https://github.com/acme/api/pull/42",
      githubPrNumber: 42,
      githubPrState: "open",
    };
    const readyAction = "/api/changes/chg_test123/github-pr/ready";

    it("offers it while the pull request is a draft, and says it is one", () => {
      const html = page({ change: { ...promoted, githubPrDraft: true }, canReview: true });
      expect(html).toContain(readyAction);
      expect(html).toContain("Mark ready for review");
      expect(html).toContain("still as a draft");
    });

    it("shows one button at a time, and links to the pull request in the text either way", () => {
      const draft = page({ change: { ...promoted, githubPrDraft: true }, canReview: true });
      expect(draft).not.toContain("Open GitHub PR");
      expect(draft).toContain('href="https://github.com/acme/api/pull/42"');

      const ready = page({ change: { ...promoted, githubPrDraft: false }, canReview: true });
      expect(ready).toContain("Open GitHub PR");
      expect(ready).not.toContain("Mark ready for review");
      expect(ready).toContain('href="https://github.com/acme/api/pull/42"');
    });

    it("offers it when the draft state was never recorded", () => {
      expect(page({ change: promoted, canReview: true })).toContain(readyAction);
    });

    it("stops offering it once the pull request is ready or closed", () => {
      expect(
        page({ change: { ...promoted, githubPrDraft: false }, canReview: true }),
      ).not.toContain(readyAction);
      expect(
        page({ change: { ...promoted, githubPrState: "closed" }, canReview: true }),
      ).not.toContain(readyAction);
    });

    it("does not offer it to someone who cannot write to the project", () => {
      expect(
        page({ change: { ...promoted, githubPrDraft: true }, canReview: false }),
      ).not.toContain(readyAction);
    });
  });

  describe("follow-up commits to a promoted change (issue #2)", () => {
    const withPr = {
      ...baseChange,
      githubPrUrl: "https://github.com/acme/api/pull/42",
      githubPrNumber: 42,
      githubPrState: "open",
    };
    const evaluateAction = "/api/changes/chg_test123/evaluate";
    const promoteAction = 'action="/api/changes/chg_test123/github-pr"';

    it("offers re-evaluation on a promoted change", () => {
      const html = page({ change: { ...withPr, status: "promoted" }, canReview: true });
      expect(html).toContain(evaluateAction);
      expect(html).not.toContain(promoteAction);
    });

    it("offers to push an accepted follow-up to the same pull request", () => {
      const html = page({
        change: { ...withPr, status: "accepted", evaluatedSha: "a".repeat(40) },
        canReview: true,
      });
      expect(html).toContain(promoteAction);
      expect(html).toContain("Push to the pull request");
      expect(html).toContain("Open GitHub PR");
    });

    it("offers re-evaluation on an accepted change too", () => {
      const html = page({ change: { ...withPr, status: "accepted" }, canReview: true });
      expect(html).toContain(evaluateAction);
    });

    it("does not offer to push an old revision when the workspace has moved on", () => {
      const commit = (oid: string) => ({
        oid,
        subject: oid,
        authorName: "a",
        authoredAt: "2026-01-01T00:00:00.000Z",
      });
      const diffContext = {
        commits: [commit("newer"), commit("evaluated")],
        behindBy: 0,
        forkPoint: "base",
        branch: "main",
      };
      const accepted = { ...withPr, status: "accepted", evaluatedSha: "evaluated" };
      const ahead = page({ change: accepted, canReview: true, diffContext });
      expect(ahead).not.toContain(promoteAction);
      expect(ahead).toContain(evaluateAction);
      expect(ahead).toContain("newer than the evaluated revision");

      const current = page({
        change: accepted,
        canReview: true,
        diffContext: { ...diffContext, commits: [commit("evaluated")] },
      });
      expect(current).toContain(promoteAction);
      expect(current).not.toContain("newer than the evaluated revision");
      expect(current).not.toContain("could not read the workspace");
    });

    it("says when it cannot tell whether the workspace has moved on", () => {
      const accepted = { ...withPr, status: "accepted", evaluatedSha: "evaluated" };
      const noDiff = page({ change: accepted, canReview: true, diffContext: null });
      expect(noDiff).toContain("could not read the workspace");
      expect(noDiff).not.toContain("The workspace has commits newer");
      // Still offered: the server refuses a stale workspace itself.
      expect(noDiff).toContain(promoteAction);

      const unrelated = page({
        change: accepted,
        canReview: true,
        diffContext: { commits: [], behindBy: 0, forkPoint: "base", branch: "main" },
      });
      expect(unrelated).toContain("could not read the workspace");
    });

    it("withholds the push when no evaluated revision is recorded", () => {
      // A legacy change: a push would send the live workspace tip, which
      // nothing says was evaluated.
      const legacy = page({
        change: { ...withPr, status: "accepted", evaluatedSha: undefined },
        canReview: true,
        diffContext: null,
      });
      expect(legacy).toContain("No evaluated revision is recorded");
      expect(legacy).not.toContain(promoteAction);
      expect(legacy).not.toContain("Push to the pull request");
      expect(legacy).not.toContain("could not read the workspace");
      expect(legacy).not.toContain("Pushing sends only the evaluated");
    });

    it("offers neither to someone who cannot write to the project", () => {
      for (const status of ["promoted", "accepted"]) {
        const html = page({ change: { ...withPr, status }, canReview: false });
        expect(html).not.toContain(evaluateAction);
        expect(html).not.toContain(promoteAction);
      }
    });
  });

  it("offers one merge button, and only to someone who can merge", () => {
    expect(page({ canReview: false })).not.toContain("/merge");
    expect(page({ canReview: true }).split("/merge").length - 1).toBe(1);
  });

  it("offers no merge into Stratum once the change has a pull request", () => {
    const html = page({
      canReview: true,
      change: {
        ...baseChange,
        status: "promoted",
        githubPrUrl: "https://github.com/acme/api/pull/42",
        githubPrNumber: 42,
      },
    });
    expect(html).not.toContain("/merge");
  });

  it("takes the latest round by round id when two rounds ran in the same millisecond", () => {
    const ranAt = "2026-01-01T03:00:00.000Z";
    const run = (id: string, roundId: string) => ({
      id,
      roundId,
      ranAt,
      evaluatorType: "llm",
      passed: true,
      score: 1,
      reason: id,
    });
    const { latest, earlier } = splitEvalRounds([
      run("second", `${ranAt}#evr_b`),
      run("first", `${ranAt}#evr_a`),
    ]);
    expect(latest.map((r) => r.id)).toEqual(["second"]);
    expect(earlier.map((round) => round.map((r) => r.id))).toEqual([["first"]]);
    const reversed = splitEvalRounds([
      run("first", `${ranAt}#evr_a`),
      run("second", `${ranAt}#evr_b`),
    ]);
    expect(reversed.latest.map((r) => r.id)).toEqual(["second"]);
  });
});

describe("ChangeDetailPage: names, Markdown and phone layout (SI-24)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const userId = "usr_12972b35ff2445d28f2f31974d4f3520";
  const agentId = "agt_demo1";
  const actors = { users: { [userId]: "jo" }, agents: { [agentId]: "Demo builder" } };
  const reviews = [
    {
      id: "rv_1",
      changeId: "chg_test123",
      reviewerId: userId,
      verdict: "request_changes" as const,
      comment: "Please add **a test**.",
      createdAt: "2026-12-05T14:30:00.000Z",
    },
  ];
  const comments = [
    {
      id: "cm_1",
      changeId: "chg_test123",
      authorType: "agent" as const,
      authorId: agentId,
      body: "## Done\n\nAdded `the test`.\n\n<script>alert(1)</script>",
      createdAt: "2026-12-05T15:00:00.000Z",
      resolved: false,
    },
    {
      id: "cm_2",
      changeId: "chg_test123",
      authorType: "user" as const,
      authorId: userId,
      body: "Thanks",
      createdAt: "2026-12-05T15:10:00.000Z",
      resolved: false,
    },
    {
      id: "cm_3",
      changeId: "chg_test123",
      authorType: "user" as const,
      authorId: userId,
      body: "On this line",
      createdAt: "2026-12-05T15:20:00.000Z",
      file: "src/a.ts",
      line: 3,
      side: "new" as const,
      resolved: false,
    },
  ];

  function page(
    change: Partial<Parameters<typeof ChangeDetailPage>[0]["change"]> = {},
    props: Partial<Parameters<typeof ChangeDetailPage>[0]> = {},
  ): string {
    return renderToString(
      <ChangeDetailPage
        change={{
          ...baseChange,
          status: "needs_changes",
          openedBy: "designer",
          agentId,
          description: "## Why\n\nA reviewer who **requested changes** must approve.\n\n- one",
          ...change,
        }}
        evalRuns={[]}
        provenance={null}
        reviews={reviews}
        comments={comments}
        diff={[]}
        actors={actors}
        canReview
        user={{ id: userId, email: "jo@example.com", username: "jo" }}
        {...props}
      />,
    );
  }

  it("names people by @handle and agents by name with an agent tag, never by id", () => {
    const html = page();
    expect(html).not.toMatch(/usr_[0-9a-f]/);
    expect(html).not.toContain("agt_");
    expect(html).toContain("opened by @designer");
    expect(html).toContain("@jo");
    expect(html).toContain(
      '<span class="actor-name-text">Demo builder</span> <span class="activity-actor activity-actor-agent">agent</span>',
    );
  });

  it("says unknown rather than printing an id it could not resolve", () => {
    const html = page({}, { actors: { users: {}, agents: {} } });
    expect(html).not.toMatch(/usr_[0-9a-f]/);
    expect(html).not.toContain("agt_");
    expect(html).toContain("unknown user");
    expect(html).toContain("unknown agent");
  });

  it("renders the description, reviews and comments as sanitized Markdown", () => {
    const html = page();
    expect(html).not.toContain('<pre class="comment-body">');
    expect(html).toContain("<strong>requested changes</strong>");
    expect(html).toContain("<li>one</li>");
    expect(html).toContain("<strong>a test</strong>");
    expect(html).toContain("<code>the test</code>");
    expect(html).not.toContain("<script>");
    // Headings sit below the card's own h2, so the page keeps one h1.
    expect(html).toContain("<h4>Why</h4>");
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  });

  it("dates reviews and comments with the shared formatter inside <time>", () => {
    vi.useFakeTimers({ now: new Date("2027-01-20T00:00:00.000Z") });
    const html = page();
    expect(html).toContain('<time datetime="2026-12-05T14:30:00.000Z"');
    expect(html).toContain(
      'datetime="2026-12-05T14:30:00.000Z" title="Dec 5, 2026, 14:30 UTC" class="review-time">Dec 5, 2026</time>',
    );
  });

  it("marks the rows that must wrap on a phone", () => {
    const html = page();
    expect(html).toContain('class="text-muted change-meta"');
    expect(html).toContain('class="comment-meta"');
    expect(html).toContain("markdown-body");
    expect(CSS).toMatch(/\.comment-meta, \.review-actions \{ flex-wrap: wrap; \}/);
    expect(CSS).toMatch(/\.review-actions \.review-comment-form \{ flex-basis: 100%;/);
    expect(CSS).toMatch(/\.markdown-body \{ overflow-wrap: anywhere;/);
  });

  it("says a change from a GitHub pull request was imported, not promoted", () => {
    const html = page({
      status: "external",
      githubPrUrl: "https://github.com/acme/api/pull/512",
      githubPrNumber: 512,
    });
    expect(html).toContain("Imported from");
    expect(html).toContain("pull request #512");
    expect(html).toContain("on GitHub.");
    expect(html).not.toContain("promoted to GitHub");
  });

  it("still says a promoted change was promoted", () => {
    const html = page({
      status: "promoted",
      githubPrUrl: "https://github.com/acme/api/pull/42",
      githubPrNumber: 42,
    });
    expect(html).toContain("promoted to GitHub");
    expect(html).not.toContain("Imported from");
  });
});

describe("ChangeDetailPage: one status vocabulary and one date format (SI-16)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function badge(
    change: Partial<{ status: string; githubPrDraft: boolean; githubPrState: string }>,
    layerMode?: boolean,
  ): string {
    return renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "open", ...change }}
        evalRuns={[]}
        provenance={null}
        user={null}
        {...(layerMode !== undefined ? { layerMode } : {})}
      />,
    );
  }

  it("labels the status badge in words, never the stored value", () => {
    const needs = badge({ status: "needs_changes" });
    expect(needs).toContain(">Needs changes</span>");
    expect(needs).not.toContain(">needs_changes<");
    expect(badge({ status: "evaluating" })).toContain(">Checking</span>");
    expect(badge({ status: "open" })).toContain(">Not evaluated</span>");
  });

  it("says Ready to promote for a project linked to GitHub, Ready to merge otherwise", () => {
    expect(badge({ status: "accepted" }, true)).toContain(">Ready to promote</span>");
    expect(badge({ status: "accepted" }, false)).toContain(">Ready to merge</span>");
  });

  it("follows the pull request for a promoted change, as the Changes list does", () => {
    expect(badge({ status: "promoted", githubPrDraft: true })).toContain(">Draft PR</span>");
    expect(badge({ status: "promoted", githubPrDraft: false })).toContain(">In review</span>");
    expect(badge({ status: "promoted", githubPrState: "merged" })).toContain(">Merged</span>");
  });

  it("labels check runs in words", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "accepted" }}
        evalRuns={[]}
        checks={[
          {
            id: "chk_1",
            changeId: "chg_test123",
            revision: "abc123",
            name: "lint",
            attempt: 1,
            status: "errored",
            createdAt: "2026-01-01T02:00:00.000Z",
            deadlineAt: "2026-01-01T03:00:00.000Z",
          },
        ]}
        provenance={null}
        canReview={true}
        user={null}
      />,
    );
    expect(html).toContain(">Errored</span>");
    expect(html).not.toContain(">errored</span>");
  });

  it("dates recent events relatively, with the UTC time on hover", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T05:00:00.000Z") });
    const html = render("open");
    expect(html).toContain(
      '<time datetime="2026-01-01T02:00:00.000Z" title="Jan 1, 2026, 02:00 UTC">3h ago</time>',
    );
  });
});

describe("ChangeDetailPage waiting on a person to promote (SI-54)", () => {
  const waitingPage = (promotionWaiting: Record<string, string>) =>
    renderToString(
      <ChangeDetailPage
        change={{
          ...baseChange,
          status: "accepted",
          evaluatedSha: "sha-1",
          promotionWaiting: promotionWaiting as never,
        }}
        evalRuns={[]}
        provenance={null}
        canReview
        layerMode
        user={null}
      />,
    );

  it("says an agent was refused, why, and who was emailed", () => {
    const html = waitingPage({
      since: "2026-12-06T12:00:00.000Z",
      reason: "github_workflows",
      notifiedUsername: "jordan",
      notifiedAt: "2026-12-06T12:00:01.000Z",
      remindedAt: "2026-12-07T12:00:01.000Z",
    });
    expect(html).toContain('class="callout callout-warning"');
    expect(html).toContain("Waiting on a person to promote");
    expect(html).toContain("tried to promote this change");
    expect(html).toContain("GitHub workflows (.github/)");
    expect(html).toContain("@jordan");
    expect(html).toContain("was emailed");
    expect(html).toContain("and reminded");
    // The promote button is still the way forward.
    expect(html).toContain("Promote to GitHub");
  });

  it("says when no email has gone out", () => {
    const html = waitingPage({ since: "2026-12-06T12:00:00.000Z", reason: "protected_config" });
    expect(html).toContain("merge-protection config");
    expect(html).toContain("No email has gone out about it.");
  });

  it("shows nothing for a change that is not accepted", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{
          ...baseChange,
          status: "promoted",
          promotionWaiting: { since: "2026-12-06T12:00:00.000Z", reason: "github_workflows" },
        }}
        evalRuns={[]}
        provenance={null}
        canReview
        user={null}
      />,
    );
    expect(html).not.toContain("Waiting on a person to promote");
  });
});

describe("ChangeDetailPage actions that run in place (SI-87)", () => {
  function page(props: Partial<Parameters<typeof ChangeDetailPage>[0]> = {}): string {
    return renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "accepted" }}
        evalRuns={[]}
        provenance={null}
        user={{ id: "usr_1", email: "a@example.com", username: "ana" }}
        canReview
        layerMode
        nonce="n0nce"
        {...props}
      />,
    );
  }

  /** The opening tag of the form that posts to `action`. */
  function formTag(html: string, action: string): string {
    const at = html.indexOf(`action="${action}"`);
    expect(at).toBeGreaterThan(-1);
    const start = html.lastIndexOf("<form", at);
    return html.slice(start, html.indexOf(">", at) + 1);
  }

  it("runs the script only with the page's nonce, and keeps plain form posts", () => {
    const html = page();
    expect(html).toContain('<script nonce="n0nce">');
    expect(html).toContain('method="post"');
    expect(page({ nonce: undefined })).not.toContain("<script");
    expect(page({ nonce: "" })).not.toContain("<script");
  });

  it("marks Promote with what it shows while running and once done", () => {
    const tag = formTag(page(), "/api/changes/chg_test123/github-pr");
    expect(tag).toContain("data-inline-action");
    expect(tag).toContain('data-done-title="Promoted to GitHub"');
    expect(tag).toContain("In review on GitHub");
    expect(tag).toContain("data-done-link");
    expect(page()).toContain('data-pending="Promoting…"');
  });

  it("runs every action of the page in place, and leaves the comment and import forms alone", () => {
    const html = page({ change: { ...baseChange, status: "open" } });
    for (const action of ["/api/changes/chg_test123/evaluate", "/api/changes/chg_test123/reject"]) {
      expect(formTag(html, action)).toContain("data-inline-action");
    }
    // The three review forms share an action: check each by its verdict.
    for (const verdict of ["approve", "request_changes", "comment"]) {
      const at = html.indexOf(`name="verdict" value="${verdict}"`);
      expect(at).toBeGreaterThan(-1);
      const start = html.lastIndexOf("<form", at);
      expect(html.slice(start, html.indexOf(">", start) + 1)).toContain("data-inline-action");
    }
    expect(formTag(html, "/api/changes/chg_test123/comments")).not.toContain("data-inline-action");
  });

  it("keeps every region in the page, even when it is empty, so a result can replace it", () => {
    for (const status of ["accepted", "merged"]) {
      const html = page({ change: { ...baseChange, status } });
      for (const region of ["header", "actions", "summary", "files", "reviews", "comments"]) {
        expect(html).toContain(`data-change-region="${region}"`);
      }
    }
  });

  it("marks the pull request link the result points to", () => {
    const html = page({
      change: {
        ...baseChange,
        status: "promoted",
        githubPrUrl: "https://github.com/acme/api/pull/42",
        githubPrNumber: 42,
        githubPrState: "open",
      },
    });
    expect(html).toMatch(/href="https:\/\/github.com\/acme\/api\/pull\/42"[^>]*data-pr-link/);
  });
});

describe("ChangeDetailPage review actions in layer mode (SI-86)", () => {
  function page(props: Partial<Parameters<typeof ChangeDetailPage>[0]> = {}): string {
    return renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "accepted" }}
        evalRuns={[]}
        provenance={null}
        user={{ id: "usr_1", email: "a@example.com", username: "ana" }}
        canReview
        {...props}
      />,
    );
  }
  const approveButton = (html: string) => {
    const at = html.indexOf('value="approve"');
    return html.slice(html.indexOf("<button", at), html.indexOf(">", html.indexOf("<button", at)));
  };

  it("makes Promote the next step and says what Approve does", () => {
    const html = page({ layerMode: true });
    expect(approveButton(html)).toContain('class="btn"');
    expect(approveButton(html)).not.toContain("btn-primary");
    expect(html).toContain("Approve records your review here, and nothing more.");
    expect(html).toContain("Promote opens the GitHub pull");
  });

  it("makes Promote the one primary action of an accepted change", () => {
    const actions = (html: string) =>
      html.slice(
        html.indexOf('data-change-region="actions"'),
        html.indexOf('data-change-region="summary"'),
      );
    /** The label of the one primary button in the Actions card. */
    const primary = (html: string) => {
      const region = actions(html);
      expect(region.match(/btn btn-primary/g)).toHaveLength(1);
      const at = region.indexOf("btn btn-primary");
      return region.slice(region.indexOf(">", at) + 1, region.indexOf("</button>", at)).trim();
    };
    const layer = page({ layerMode: true });
    expect(primary(layer)).toBe("Promote to GitHub");
    expect(actions(layer).indexOf("Promote to GitHub")).toBeLessThan(
      actions(layer).indexOf("Merge change"),
    );
    expect(primary(page({ layerMode: false }))).toBe("Merge change");
  });

  it("still offers Promote once the change is approved, but not over failing gates", () => {
    const promote = 'action="/api/changes/chg_test123/github-pr"';
    const approved = (evalPassed: boolean) =>
      page({ layerMode: true, change: { ...baseChange, status: "approved", evalPassed } });
    expect(approved(true)).toContain(promote);
    expect(approved(false)).not.toContain(promote);
  });

  it("keeps Approve primary when the project merges in Stratum", () => {
    const html = page({ layerMode: false });
    expect(approveButton(html)).toContain("btn btn-primary");
    expect(html).not.toContain("Promote opens the GitHub pull");
  });

  it("tells the change's author their approval doesn't count", () => {
    const note = "count toward required approvals";
    expect(page({ viewerIsAuthor: true })).toContain(note);
    expect(page({ viewerIsAuthor: false })).not.toContain(note);
  });
});

describe("the in-place script", () => {
  it("is valid script that does nothing where the browser lacks what it needs", async () => {
    const { INLINE_ACTIONS_SCRIPT } = await import("../src/ui/components/inline-actions");
    // Parsing it is the check that matters: a syntax error would disable every action's
    // enhancement silently. Run with no fetch, it returns before touching anything.
    const run = new Function("window", "Element", "document", INLINE_ACTIONS_SCRIPT);
    const document = { addEventListener: vi.fn() };
    run({}, { prototype: { closest: () => null } }, document);
    expect(document.addEventListener).not.toHaveBeenCalled();
    expect(INLINE_ACTIONS_SCRIPT).not.toContain("${");
  });
});

// SI-271: a promotion refused because the GitHub App isn't installed or linked
// says so in plain words and carries `setupUrl`. Pressing Promote on the change
// page shows that message with a link to the setup page. The script is run
// against a small stand-in for the page, since the test environment has no DOM.
describe("ChangeDetailPage when Promote needs the GitHub App set up (SI-271)", () => {
  interface FakeNode {
    tagName: string;
    textContent: string;
    href?: string;
    className?: string;
    parentNode: FakeNode | null;
    children: FakeNode[];
    attrs: Record<string, string>;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    removeAttribute(name: string): void;
    appendChild(child: FakeNode): FakeNode;
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode;
    querySelector(selector: string): FakeNode | null;
    querySelectorAll(selector: string): FakeNode[];
    closest(selector: string): FakeNode | null;
    readonly firstChild: FakeNode | null;
    readonly nextSibling: FakeNode | null;
  }

  function node(tagName: string): FakeNode {
    const el: FakeNode = {
      tagName: tagName.toUpperCase(),
      textContent: "",
      parentNode: null,
      children: [],
      attrs: {},
      setAttribute(name, value) {
        el.attrs[name] = value;
      },
      getAttribute(name) {
        return el.attrs[name] ?? null;
      },
      hasAttribute(name) {
        return name in el.attrs;
      },
      removeAttribute(name) {
        delete el.attrs[name];
      },
      appendChild(child) {
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = el;
        const at = ref ? el.children.indexOf(ref) : -1;
        if (at === -1) el.children.push(child);
        else el.children.splice(at, 0, child);
        return child;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      get firstChild() {
        return el.children[0] ?? null;
      },
      get nextSibling() {
        const siblings = el.parentNode?.children ?? [];
        return siblings[siblings.indexOf(el) + 1] ?? null;
      },
    };
    return el;
  }

  function all(root: FakeNode): FakeNode[] {
    return [root, ...root.children.flatMap(all)];
  }

  /** Press Promote with the script running, GitHub refusing with `body`. */
  async function pressPromote(status: number, body: unknown): Promise<FakeNode> {
    const { INLINE_ACTIONS_SCRIPT } = await import("../src/ui/components/inline-actions");
    const card = node("section");
    const heading = node("h2");
    heading.textContent = "Actions";
    card.appendChild(heading);
    card.querySelector = (selector) => (selector === "h2" ? heading : null);
    const form = node("form");
    form.setAttribute("data-inline-action", "");
    form.setAttribute("action", "/api/changes/chg_test123/github-pr");
    (form as unknown as { action: string }).action = "/api/changes/chg_test123/github-pr";
    form.closest = (selector) => (selector === ".card" ? card : null);
    card.appendChild(form);
    const button = node("button");
    button.setAttribute("data-pending", "Promoting…");
    form.appendChild(button);
    (button as unknown as { innerHTML: string }).innerHTML = "Promote to GitHub";

    let onSubmit: ((event: unknown) => void) | undefined;
    const document = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "submit") onSubmit = fn;
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: node,
    };
    const fetch = vi.fn(async () => ({
      ok: false,
      status,
      redirected: false,
      url: "",
      headers: { get: () => "application/json" },
      json: async () => body,
    }));
    class FakeFormData {}
    class FakeParams {
      toString() {
        return "";
      }
    }
    const window = {
      fetch,
      DOMParser: class {},
      FormData: FakeFormData,
      URLSearchParams: FakeParams,
    };
    const run = new Function(
      "window",
      "Element",
      "document",
      "fetch",
      "FormData",
      "URLSearchParams",
      INLINE_ACTIONS_SCRIPT,
    );
    run(window, { prototype: { closest: () => null } }, document, fetch, FakeFormData, FakeParams);
    expect(onSubmit).toBeDefined();
    onSubmit?.({ target: form, submitter: button, defaultPrevented: false, preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetch).toHaveBeenCalledTimes(1);
    const result = card.children.find((child) => child.hasAttribute("data-action-result"));
    expect(result).toBeDefined();
    return result as FakeNode;
  }

  const message =
    "Stratum can't open a pull request on acme/widgets yet. Install the Stratum GitHub App on that repository and link it to @acme.";

  it("shows the plain message and links to the setup page", async () => {
    const result = await pressPromote(403, {
      error: message,
      code: "GITHUB_APP_NOT_AUTHORIZED",
      setupUrl: "/github/app/setup",
    });
    expect(result.getAttribute("role")).toBe("alert");
    const nodes = all(result);
    expect(nodes.some((n) => n.tagName === "P" && n.textContent === message)).toBe(true);
    const links = nodes.filter((n) => n.tagName === "A");
    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe("/github/app/setup");
    expect(links[0]?.textContent).toBe("Set up the GitHub App");
  });

  it("links only to the setup page itself, whatever else an answer names", async () => {
    for (const setupUrl of ["https://evil.example/github/app/setup", "javascript:alert(1)", 42]) {
      const result = await pressPromote(403, { error: message, code: "X", setupUrl });
      expect(all(result).filter((n) => n.tagName === "A")).toHaveLength(0);
    }
    const plain = await pressPromote(403, { error: "Change must be accepted before promotion" });
    expect(all(plain).filter((n) => n.tagName === "A")).toHaveLength(0);
  });

  it("serves the script that does this on the change page", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "accepted" }}
        evalRuns={[]}
        provenance={null}
        user={{ id: "usr_1", email: "a@example.com", username: "ana" }}
        canReview
        layerMode
        nonce="n0nce"
      />,
    );
    expect(html).toContain('action="/api/changes/chg_test123/github-pr"');
    expect(html).toContain('var SETUP_PATH = "/github/app/setup";');
  });
});

describe("ChangeDetailPage while a blocking AI review runs as a job (SI-33)", () => {
  it("says the AI review is in progress, and since when", () => {
    const html = renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "evaluating" }}
        evalRuns={[]}
        provenance={null}
        user={null}
        reviewInProgressSince="2026-01-03T10:00:00.000Z"
      />,
    );
    expect(html).toContain("The other gates have run; the AI review has been in progress since");
    expect(html).toContain('<time datetime="2026-01-03T10:00:00.000Z"');
    expect(html).toContain("the change cannot be merged until the result is recorded");
  });

  it("says only that evaluation is in progress otherwise", () => {
    const html = render("evaluating");
    expect(html).toContain("Evaluation in progress.");
    expect(html).not.toContain("AI review has been in progress");
  });
});

describe("who a promoted pull request was opened as (SI-50)", () => {
  function page(props: Partial<Parameters<typeof ChangeDetailPage>[0]> = {}): string {
    return renderToString(
      <ChangeDetailPage
        change={{ ...baseChange, status: "accepted" }}
        evalRuns={[]}
        provenance={null}
        user={{ id: "usr_1", email: "a@example.com", username: "ana" }}
        canReview
        layerMode
        nonce="n0nce"
        {...props}
      />,
    );
  }
  const promoted = {
    ...baseChange,
    status: "promoted",
    githubPrUrl: "https://github.com/acme/api/pull/42",
    githubPrNumber: 42,
    githubPrState: "open",
  };
  const openerLine = (html: string) => {
    const at = html.indexOf("data-pr-opener");
    if (at === -1) return null;
    const end = html.indexOf("</p>", at);
    return html.slice(html.indexOf(">", at) + 1, end).trim();
  };

  it("names the person's GitHub handle", () => {
    const html = page({
      change: { ...promoted, githubPrOpenedAs: "user", githubPrAuthor: "tess" },
    });
    expect(openerLine(html)).toBe("Opened as @tess.");
  });

  it("says it was the Stratum app, and why, when it fell back", () => {
    const html = page({
      change: {
        ...promoted,
        githubPrOpenedAs: "app",
        githubPrAuthor: "stratum-eng[bot]",
        githubPrOpenedAsAppBecause: "connection_expired",
      },
    });
    expect(openerLine(html)).toBe(
      "Opened as the Stratum app, because the promoter&#39;s GitHub connection had expired.",
    );
    // The bot's login is not shown as if it were a person.
    expect(html).not.toContain("@stratum-eng[bot]");
  });

  it("gives no reason when the deployment cannot open pull requests as people", () => {
    const html = page({ change: { ...promoted, githubPrOpenedAs: "app" } });
    expect(openerLine(html)).toBe("Opened as the Stratum app.");
  });

  it("says nothing for a change promoted before this was recorded", () => {
    expect(openerLine(page({ change: promoted }))).toBeNull();
  });

  it("says nothing for a change imported from a pull request", () => {
    const html = page({
      change: { ...promoted, status: "external", githubPrOpenedAs: "user", githubPrAuthor: "tess" },
    });
    expect(openerLine(html)).toBeNull();
  });
});

describe("ChangeDetailPage design audit fixes (SI-15)", () => {
  function page(props: Partial<Parameters<typeof ChangeDetailPage>[0]> = {}): string {
    return renderToString(
      <ChangeDetailPage
        change={{
          ...baseChange,
          project: "@acme/api",
          title: "Fix the login form",
          status: "open",
        }}
        evalRuns={[]}
        provenance={null}
        user={null}
        projectRef={{ name: "api", namespace: "@acme", slug: "api" }}
        canReview
        {...props}
      />,
    );
  }

  it("names the tab after the change and its project, not its id", () => {
    const html = page();
    expect(html).toContain("<title>Fix the login form · @acme/api · Stratum</title>");
    expect(html).not.toContain("<title>Change chg_test123");
  });

  it("links the project to its own page, not the deprecated /p/ route", () => {
    const html = page();
    expect(html).toContain('<a href="/@acme/api">@acme/api</a>');
    expect(html).not.toContain('href="/p/');
  });

  it("labels the overall result as the verdict, not 'Passed: passed'", () => {
    const html = page({
      change: { ...baseChange, project: "@acme/api", status: "accepted", evalPassed: true },
    });
    expect(html).toContain("<dt>Verdict</dt>");
    expect(html).not.toContain("<dt>Passed</dt>");
  });

  it("puts Reject after a divider, apart from the next step", () => {
    const html = page({ change: { ...baseChange, project: "@acme/api", status: "approved" } });
    const rejectAt = html.indexOf("Reject change");
    const apartAt = html.lastIndexOf('class="action-row action-row-apart"', rejectAt);
    expect(apartAt).toBeGreaterThan(-1);
    // Merge, the next step, is in the row before the divider, not beside Reject.
    expect(html.indexOf("Merge change")).toBeLessThan(apartAt);
    expect(CSS).toContain(".action-row-apart {");
  });

  it("shows no actions to a reader who can't take them", () => {
    const html = page({ canReview: false, change: { ...baseChange, status: "approved" } });
    expect(html).not.toContain("Reject change");
    expect(html).not.toContain("<h2>Actions</h2>");
  });

  it("shows a passing run's notes muted, and a failing run's issues in the error tone", () => {
    const run = (passed: boolean) => ({
      id: passed ? "evl_pass" : "evl_fail",
      evaluatorType: "diff",
      score: passed ? 1 : 0,
      passed,
      reason: passed ? "Diff passed all checks." : "Diff blocked.",
      issues: [passed ? "Diff truncated for review" : "Touches a protected path"],
      ranAt: "2026-01-02T01:00:00.000Z",
    });
    const passing = page({ evalRuns: [run(true)] });
    expect(passing).toContain(
      '<ul class="issue-list issue-list-note"><li>Diff truncated for review',
    );
    const failing = page({ evalRuns: [run(false)] });
    expect(failing).toContain('<ul class="issue-list"><li>Touches a protected path');
  });

  it("offers split view only where two columns of code fit", () => {
    expect(CSS).toMatch(/@media \(max-width: 960px\) \{\s*\.diff-split-label \{ display: none; \}/);
    expect(CSS).toMatch(
      /@media \(min-width: 961px\) \{\s*\.diff-split-toggle:checked ~ \.diff-file \.diff-file-body/,
    );
  });
});
