import { describe, expect, it } from "vitest";
import type { ChangeListFacts, ChangeListRow } from "../src/storage/change-list";
import {
  changeBlocker,
  changeListHref,
  groupChangeRows,
  parseChangeListFilters,
  toChangeRowView,
} from "../src/ui/change-list-view";
import { changeGroup, changeState, changeStatusLabel } from "../src/ui/change-status";
import { evaluatorLabel, formatAbsoluteUtc, formatRelative } from "../src/ui/format";
import { ChangesPage } from "../src/ui/pages/changes";

/** The Changes list redesign (forge #21): status words, groups, blockers and the page itself. */
const NOW = new Date("2026-12-05T18:00:00.000Z");

function row(
  overrides: Partial<ChangeListRow> & Pick<ChangeListRow, "id" | "status">,
): ChangeListRow {
  return {
    workspace: `ws-${overrides.id}`,
    touchesProtectedConfig: false,
    createdAt: "2026-12-05T12:00:00.000Z",
    updatedAt: "2026-12-05T16:00:00.000Z",
    ...overrides,
  };
}

describe("change status vocabulary", () => {
  it("never shows a raw enum, and says what a promoted change is waiting for", () => {
    expect(changeStatusLabel({ status: "needs_changes" }, true).label).toBe("Needs changes");
    expect(changeStatusLabel({ status: "open" }, true).label).toBe("Not evaluated");
    expect(changeStatusLabel({ status: "accepted" }, true).label).toBe("Ready to promote");
    expect(changeStatusLabel({ status: "accepted" }, false).label).toBe("Ready to merge");
    expect(changeStatusLabel({ status: "promoted", githubPrState: "open" }, true).label).toBe(
      "In review",
    );
    expect(
      changeStatusLabel({ status: "promoted", githubPrState: "open", githubPrDraft: true }, true)
        .label,
    ).toBe("Draft PR");
    expect(changeStatusLabel({ status: "reverted" }, true)).toEqual({
      label: "Reverted",
      tone: "failure",
    });
  });

  it("treats a promoted change as finished once its pull request is merged or closed", () => {
    expect(changeState({ status: "promoted", githubPrState: "merged" })).toBe("merged");
    expect(changeStatusLabel({ status: "promoted", githubPrState: "merged" }, true).label).toBe(
      "Merged",
    );
    expect(changeState({ status: "promoted", githubPrState: "closed" })).toBe("closed");
    expect(changeGroup({ status: "promoted", githubPrState: "closed" })).toBeNull();
    expect(changeGroup({ status: "promoted", githubPrState: "open" })).toBe("in_review");
  });

  it("names evaluators the way people say them", () => {
    expect(evaluatorLabel("llm")).toBe("LLM review");
    expect(evaluatorLabel("secret_scan")).toBe("Secret scan");
    expect(evaluatorLabel("custom_thing")).toBe("Custom thing");
  });
});

describe("changes list filters", () => {
  it("reads the URL, ignoring values it does not recognise", () => {
    expect(parseChangeListFilters({})).toEqual({ state: "open", page: 1 });
    expect(
      parseChangeListFilters({ state: "merged", author: "@ana", q: "  cache ", page: "3" }),
    ).toEqual({ state: "merged", author: { kind: "user", username: "ana" }, q: "cache", page: 3 });
    expect(parseChangeListFilters({ state: "bogus", author: "<script>", page: "-2" })).toEqual({
      state: "open",
      page: 1,
    });
    expect(parseChangeListFilters({ author: "agents" }).author).toEqual({ kind: "agents" });
  });

  it("builds links that keep the other filters and drop defaults", () => {
    const filters = parseChangeListFilters({ author: "@ana", q: "cache" });
    expect(changeListHref("/@a/b/changes", filters, { state: "merged" })).toBe(
      "/@a/b/changes?state=merged&author=%40ana&q=cache",
    );
    expect(changeListHref("/@a/b/changes", filters, { author: undefined })).toBe(
      "/@a/b/changes?q=cache",
    );
    expect(changeListHref("/@a/b/changes", { state: "open", page: 1 })).toBe("/@a/b/changes");
  });
});

describe("blocker line", () => {
  it("names the failing gates in words", () => {
    const blocker = changeBlocker(
      row({ id: "a", status: "needs_changes" }),
      { passed: 1, total: 3, failing: ["llm", "secret_scan"] },
      undefined,
      NOW,
      true,
    );
    expect(blocker).toEqual({
      text: "2 of 3 gates failed: LLM review and Secret scan",
      level: "warn",
    });
  });

  it("says who asked for changes", () => {
    expect(
      changeBlocker(
        row({ id: "a", status: "accepted" }),
        undefined,
        { approvals: 0, changesRequestedBy: ["bo"] },
        NOW,
        true,
      ),
    ).toEqual({ text: "Changes requested by @bo", level: "warn" });
  });

  it("flags an evaluation that never finished, and a change that went quiet", () => {
    expect(
      changeBlocker(
        row({ id: "a", status: "evaluating", evalRequestedAt: "2026-12-05T16:00:00.000Z" }),
        undefined,
        undefined,
        NOW,
        true,
      )?.text,
    ).toBe("Evaluation didn't finish · run gates again");
    expect(
      changeBlocker(
        row({ id: "a", status: "accepted", updatedAt: "2026-11-12T18:00:00.000Z" }),
        undefined,
        undefined,
        NOW,
        true,
      )?.text,
    ).toBe("No activity for 23 days");
  });

  it("says when only a person can promote", () => {
    expect(
      changeBlocker(
        row({ id: "a", status: "accepted", touchesProtectedConfig: true }),
        undefined,
        undefined,
        NOW,
        true,
      )?.text,
    ).toBe("Edits merge protection config · only a person can promote");
  });

  it("flags a change that edits .github/ before any promote is refused (SI-310)", () => {
    const github = row({ id: "a", status: "accepted", touchesGitHubConfig: true });
    expect(changeBlocker(github, undefined, undefined, NOW, true)?.text).toBe(
      "Edits GitHub workflows · only a person can promote",
    );
    expect(changeBlocker(github, undefined, undefined, NOW, false)?.text).toBe(
      "Edits GitHub workflows · needs a person's approval",
    );
    // A refused promote says more, and wins.
    expect(
      changeBlocker(
        { ...github, promotionWaitingReason: "github_workflows" },
        undefined,
        undefined,
        NOW,
        true,
      )?.text,
    ).toBe("Edits GitHub workflows · an agent can't promote it, a person has to");
  });

  it("says an agent was refused and a person has to promote it (SI-54)", () => {
    expect(
      changeBlocker(
        row({ id: "a", status: "accepted", promotionWaitingReason: "github_workflows" }),
        undefined,
        undefined,
        NOW,
        true,
      ),
    ).toEqual({
      text: "Edits GitHub workflows · an agent can't promote it, a person has to",
      level: "warn",
    });
    expect(
      changeBlocker(
        row({
          id: "a",
          status: "accepted",
          touchesProtectedConfig: true,
          promotionWaitingReason: "protected_config",
        }),
        undefined,
        undefined,
        NOW,
        true,
      )?.text,
    ).toBe("Edits merge protection config · an agent can't promote it, a person has to");
  });

  it("stays silent when nothing needs attention", () => {
    expect(
      changeBlocker(row({ id: "a", status: "accepted" }), undefined, undefined, NOW, true),
    ).toBeUndefined();
  });
});

describe("relative dates", () => {
  it("uses one short form under a week and the written date after", () => {
    expect(formatRelative("2026-12-05T17:59:30.000Z", NOW)).toBe("just now");
    expect(formatRelative("2026-12-05T17:15:00.000Z", NOW)).toBe("45m ago");
    expect(formatRelative("2026-12-05T13:00:00.000Z", NOW)).toBe("5h ago");
    expect(formatRelative("2026-12-02T18:00:00.000Z", NOW)).toBe("3d ago");
    expect(formatRelative("2026-11-20T18:00:00.000Z", NOW)).toBe("Nov 20, 2026");
    expect(formatAbsoluteUtc("2026-12-05T08:04:00.000Z")).toBe("Dec 5, 2026, 08:04 UTC");
  });
});

describe("ChangesPage", () => {
  const project = { name: "web", namespace: "@acme", slug: "web" };
  const facts: ChangeListFacts = {
    gates: new Map([
      ["accepted", { passed: 3, total: 3, failing: [] }],
      ["needs", { passed: 2, total: 3, failing: ["llm"] }],
    ]),
    reviews: new Map(),
  };
  const rows = [
    row({ id: "accepted", status: "accepted", title: "Cache the diff", authorUsername: "ana" }),
    row({
      id: "needs",
      status: "needs_changes",
      authorUsername: "bo",
      agentId: "agt",
      agentName: "fixer",
    }),
    row({
      id: "review",
      status: "promoted",
      githubPrState: "open",
      githubPrNumber: 495,
      githubPrUrl: "https://github.com/acme/web/pull/495",
    }),
  ];
  const views = rows.map((r) => ({
    row: r,
    view: toChangeRowView(r, facts, { now: NOW, layerMode: true }),
  }));

  const render = (props: Partial<Parameters<typeof ChangesPage>[0]> = {}) =>
    String(
      <ChangesPage
        project={project}
        canWrite={true}
        filters={{ state: "open", page: 1 }}
        counts={{ open: 3, merged: 9, closed: 0, all: 12 }}
        groups={groupChangeRows(views, { viewerCanWrite: true, layerMode: true })}
        rows={[]}
        hasOlder={false}
        authors={["ana", "bo"]}
        now={NOW}
        {...props}
      />,
    );

  it("groups open changes by who they wait on, in order, with counts on the tabs", () => {
    const html = render();
    const order = ["Waiting on you", "Waiting on the author", "In review on GitHub"].map((title) =>
      html.indexOf(`>${title}</h2>`),
    );
    expect(order.every((index) => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain(">Checking</h2>");
    expect(html).toContain('aria-current="page">Open <span class="changes-state-count">3</span>');
    expect(html).toContain('Merged <span class="changes-state-count">9</span>');
  });

  it("shows each row's status, title, workspace, author, gates, PR and time", () => {
    const html = render();
    expect(html).toContain('<span class="badge badge-success">Ready to promote</span>');
    expect(html).toContain("Cache the diff");
    expect(html).toContain(
      'class="change-row-mi change-row-ws" title="ws-accepted">ws-accepted</span>',
    );
    expect(html).toContain("@ana");
    expect(html).toContain(
      'class="change-agent-tag" title="Opened by the agent fixer">agent</span>',
    );
    expect(html).toContain("3/3 gates");
    expect(html).toContain("1 of 3 gates failed: LLM review");
    expect(html).toContain('href="https://github.com/acme/web/pull/495"');
    expect(html).toContain(
      '<time datetime="2026-12-05T16:00:00.000Z" title="Dec 5, 2026, 16:00 UTC">2h ago</time>',
    );
    // Nothing is shown as a raw status value.
    expect(html).not.toMatch(/>(needs_changes|accepted|promoted)</);
  });

  it("says a maintainer, not you, to a reader who cannot act", () => {
    const html = render({
      canWrite: false,
      groups: groupChangeRows(views, { viewerCanWrite: false, layerMode: true }),
    });
    expect(html).toContain(">Waiting on a maintainer</h2>");
  });

  it("offers every author filter as a link, marking the current one", () => {
    const html = render({
      filters: { state: "open", page: 1, author: { kind: "user", username: "bo" } },
    });
    expect(html).toContain("Author: @bo");
    expect(html).toContain('href="/@acme/web/changes?author=%40bo" aria-current="true">@bo</a>');
    expect(html).toContain('href="/@acme/web/changes?author=agents"');
    expect(html).toContain("Clear filters");
  });

  it("explains an empty project, an empty tab and a filter with no matches", () => {
    expect(render({ counts: { open: 0, merged: 0, closed: 0, all: 0 }, groups: [] })).toContain(
      "stratum workspace create @acme/web",
    );
    const emptyOpen = render({ counts: { open: 0, merged: 4, closed: 0, all: 4 }, groups: [] });
    expect(emptyOpen).toContain("No open changes.");
    expect(emptyOpen).toContain("See merged changes");
    expect(render({ filters: { state: "open", page: 1, q: "nope" }, groups: [] })).toContain(
      "No changes match these filters.",
    );
  });

  it("pages the Merged tab with Newer and Older links", () => {
    const html = render({
      filters: { state: "merged", page: 2 },
      groups: [],
      rows: views.map(({ view }) => view),
      hasOlder: true,
    });
    expect(html).toContain('href="/@acme/web/changes?state=merged">Newer</a>');
    expect(html).toContain('href="/@acme/web/changes?state=merged&amp;page=3">Older</a>');
    expect(html).toContain("<title>Merged changes · web · Stratum</title>");
  });
});

describe("the Waiting on you hint in layer mode (SI-86)", () => {
  it("says an agent can promote, except a change a person has to promote", async () => {
    const { changeGroupHint } = await import("../src/ui/change-status");
    const hint = changeGroupHint("waiting_on_you", true);
    expect(hint).not.toContain("agents can't");
    expect(hint).toContain("An agent can promote too");
    expect(hint).toContain("GitHub workflows or merge protection config");
  });
});
