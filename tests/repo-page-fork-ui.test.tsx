import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { RepoPage } from "../src/ui/pages/repo";

const baseProject = {
  name: "my-repo",
  namespace: "@alice",
  slug: "my-repo",
  remote: "git@stratum:alice/my-repo.git",
  createdAt: "2024-01-01T00:00:00Z",
};

const baseProps = {
  files: [],
  log: [],
  readme: null,
  user: null,
  importProgress: null,
  syncStatus: null,
  canSync: false,
  nonce: "test-nonce",
};

/** The sync line's words with the markup stripped, so a link doesn't split them. */
const syncLine = (html: string) =>
  (html.match(/<div class="repo-sync-line[^"]*">([\s\S]*?)<\/div>/)?.[1] ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("RepoPage — sync line (SI-16)", () => {
  it("(a) shows 'Forked from owner/repo' when both sourceOwner and sourceRepo are present", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          sourceOwner: "acme",
          sourceRepo: "api",
        }}
      />,
    );
    expect(syncLine(html)).toContain("Forked from acme/api");
    // One line under the header, not the old card with its labelled rows.
    expect(html).not.toContain("sync-status-card");
    expect(html).not.toContain("Last checked");
  });

  it("(b) names the source URL when sourceOwner or sourceRepo is absent", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          // sourceOwner and sourceRepo omitted
        }}
      />,
    );
    expect(syncLine(html)).toContain("Synced from github.com/acme/api");
    expect(html).not.toContain("Forked from");
  });

  it("(g) says where the sync stands in the shared words and colours", () => {
    const at = new Date(Date.now() - 4 * 3600_000).toISOString();
    const html = renderToString(
      <RepoPage
        {...baseProps}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          lastSyncStatus: "success",
          lastSyncedAt: at,
          lastSyncedCommit: "abcdef1234567",
          autoSyncEnabled: true,
        }}
        syncStatus={{ hasUpdates: false, commitsBehind: 0 }}
      />,
    );
    expect(html).toContain('<span class="badge badge-success">Up to date</span>');
    expect(syncLine(html)).toContain("Up to date synced 4h ago at abcdef1 · auto-sync on");
  });

  it("(i) keeps 'Updates available' beside a failed sync", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          lastSyncStatus: "failed",
        }}
        syncStatus={{ hasUpdates: true, commitsBehind: 3 }}
      />,
    );
    expect(html).toContain('<span class="badge badge-error">Sync failed</span>');
    expect(html).toContain('<span class="badge badge-warning">Updates available</span>');
  });

  it("(h) shows a failed sync and its error on the line", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          lastSyncStatus: "failed",
          lastSyncError: "upstream unreachable",
        }}
      />,
    );
    expect(html).toContain('<span class="badge badge-error">Sync failed</span>');
    expect(html).not.toContain("Updates available");
    expect(html).toContain("repo-sync-failed");
    expect(html).toContain("upstream unreachable");
  });
});

describe("RepoPage — 'Prepare a pull request' card (GitHub)", () => {
  it("(c) renders the GitHub PR card for a GitHub fork when canSync=true", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        files={["README.md"]}
        canSync={true}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          sourceOwner: "acme",
          sourceRepo: "api",
        }}
      />,
    );
    expect(html).toContain("Prepare a pull request");
    expect(html).toContain("Open changes");
    expect(html).toContain("/@alice/my-repo/changes");
    expect(html).toContain("as a pull request");
  });

  it("(c2) hides the PR card while the repo has no content (import not done)", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        canSync={true}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          sourceOwner: "acme",
          sourceRepo: "api",
        }}
      />,
    );
    expect(html).not.toContain("Prepare a pull request");
  });

  it("(d) hides the GitHub PR card when canSync=false (non-owner)", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        canSync={false}
        project={{
          ...baseProject,
          sourceUrl: "https://github.com/acme/api",
          sourceProvider: "github",
          sourceOwner: "acme",
          sourceRepo: "api",
        }}
      />,
    );
    expect(html).not.toContain("Prepare a pull request");
  });
});

describe("RepoPage — 'Review your changes' card (non-GitHub)", () => {
  it("(e) renders 'Review your changes' card for GitLab fork when canSync=true", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        files={["README.md"]}
        canSync={true}
        project={{
          ...baseProject,
          sourceUrl: "https://gitlab.com/acme/api",
          sourceProvider: "gitlab",
          sourceOwner: "acme",
          sourceRepo: "api",
        }}
      />,
    );
    expect(html).toContain("Review your changes");
    expect(html).toContain("Open changes");
    expect(html).toContain("/@alice/my-repo/changes");
    expect(html).not.toContain("Prepare a pull request");
  });
});

describe("RepoPage — scratch project (no sourceUrl)", () => {
  it("(f) renders neither card for a project with no sourceUrl", () => {
    const html = renderToString(
      <RepoPage {...baseProps} canSync={true} project={{ ...baseProject }} />,
    );
    expect(html).not.toContain("Prepare a pull request");
    expect(html).not.toContain("Review your changes");
    // sync card itself should also be absent
    expect(html).not.toContain("sync-status-card");
  });
});
