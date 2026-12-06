/** @jsxImportSource hono/jsx */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import type { Issue } from "../src/storage/issues";
import { IssueDetailPage, IssuesPage } from "../src/ui/pages/issues";
import { issueStatusLabel, syncStateLabel, syncStateLabels } from "../src/ui/status-labels";
import * as cssModule from "../src/ui/styles";

// SI-16: activity, issues and the repo sync line speak the same status
// vocabulary as the change page.

const project = { name: "web", namespace: "@acme", slug: "web" };

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "iss_1",
    project: "web",
    number: 1,
    title: "Dark mode",
    status: "open",
    authorType: "user",
    authorId: "usr_1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as Issue;
}

function list(filter: "open" | "closed" | "all", issues: Issue[], titles = {}) {
  return renderToString(
    <IssuesPage
      project={project}
      issues={issues}
      labels={{}}
      authors={{}}
      filter={filter}
      page={0}
      hasNext={false}
      canWrite={false}
      changeTitles={titles}
    />,
  );
}

describe("shared status labels", () => {
  it("colours issue states by meaning", () => {
    expect(issueStatusLabel("open")).toEqual({ label: "Open", tone: "info" });
    expect(issueStatusLabel("closed")).toEqual({ label: "Closed", tone: "neutral" });
  });

  it("reads a sync state in order: syncing, failed, behind, up to date", () => {
    expect(syncStateLabel({ lastSyncStatus: "in_progress", hasUpdates: true }).label).toBe(
      "Syncing",
    );
    expect(syncStateLabel({ lastSyncStatus: "failed" }).label).toBe("Sync failed");
    expect(syncStateLabel({ lastSyncStatus: "success", hasUpdates: true })).toEqual({
      label: "Updates available",
      tone: "attention",
    });
    expect(syncStateLabel({ lastSyncStatus: "success", hasUpdates: false })).toEqual({
      label: "Up to date",
      tone: "success",
    });
    expect(syncStateLabel({})).toEqual({ label: "Not synced", tone: "neutral" });
  });

  it("keeps the update count's warning beside a failed sync", () => {
    expect(
      syncStateLabels({ lastSyncStatus: "failed", hasUpdates: true }).map((l) => l.label),
    ).toEqual(["Sync failed", "Updates available"]);
  });

  it("claims no more than it knows about a synced project", () => {
    // Synced, but no upstream check on record: not "Up to date".
    expect(syncStateLabel({ lastSyncStatus: "success" })).toEqual({
      label: "Synced",
      tone: "neutral",
    });
    // An interrupted sync reset the status to idle after an earlier sync landed.
    expect(
      syncStateLabel({ lastSyncStatus: "idle", lastSyncedAt: "2026-12-06T10:00:00Z" }).label,
    ).toBe("Synced");
    expect(
      syncStateLabel({
        lastSyncStatus: "idle",
        lastSyncedAt: "2026-12-06T10:00:00Z",
        hasUpdates: false,
      }).label,
    ).toBe("Up to date");
  });
});

describe("issues list", () => {
  it("shows no state badge on a filtered tab, where every row has the same state", () => {
    const html = list("open", [issue()]);
    expect(html).not.toMatch(/<span class="badge[^"]*">Open<\/span>/);
  });

  it("shows the state badge in the All view, in the shared colours", () => {
    const html = list("all", [issue(), issue({ id: "iss_2", number: 2, status: "closed" })]);
    expect(html).toContain('<span class="badge badge-info">Open</span>');
    expect(html).toContain('<span class="badge">Closed</span>');
  });

  it("names a linked change by its title", () => {
    const html = list("open", [issue({ linkedChangeId: "chg_9" })], { chg_9: "Add dark mode" });
    expect(html).toContain(
      '<a href="/changes/chg_9" class="issues-linked-change">Add dark mode</a>',
    );
  });

  it("lets a long unbroken change title wrap instead of widening the page", () => {
    const { CSS } = cssModule;
    expect(CSS).toMatch(/\.issues-linked-change \{[^}]*overflow-wrap: anywhere/);
    expect(CSS).toMatch(/\.issue-linked-change \{[^}]*overflow-wrap: anywhere/);
  });

  it("falls back to the change id when the title is unknown", () => {
    const html = list("open", [issue({ linkedChangeId: "chg_9" })]);
    expect(html).toContain(">chg_9</a>");
  });
});

describe("issue page", () => {
  it("names the linked change by its title and uses the shared badge", () => {
    const html = renderToString(
      <IssueDetailPage
        project={project}
        issue={issue({ linkedChangeId: "chg_9" })}
        labels={[]}
        comments={[]}
        commentPage={0}
        commentsHasNext={false}
        authors={{}}
        canWrite={false}
        linkedChangeTitle="Add dark mode"
      />,
    );
    expect(html).toContain('<a href="/changes/chg_9">Add dark mode</a>');
    expect(html).toContain('<span class="badge badge-info">Open</span>');
  });
});
