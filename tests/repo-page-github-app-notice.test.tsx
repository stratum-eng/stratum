import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { RepoPage } from "../src/ui/pages/repo";

const baseProps = {
  files: ["README.md"],
  log: [],
  readme: null,
  user: null,
  importProgress: null,
  syncStatus: null,
  canSync: true,
  canWrite: true,
  nonce: "n",
};

const blank = {
  name: "api",
  namespace: "@ada",
  slug: "api",
  remote: "https://artifacts.test/api.git",
  createdAt: "2026-12-01T00:00:00Z",
};

const fromGitHub = {
  ...blank,
  sourceUrl: "https://github.com/acme/api",
  sourceProvider: "github" as const,
  sourceOwner: "acme",
  sourceRepo: "api",
};

const NOTICE = "Connect GitHub so Stratum can open pull requests";

describe("Project page: GitHub App notice (SI-227)", () => {
  it("shows for a GitHub-imported project no installation covers, linking the setup page", () => {
    const html = renderToString(<RepoPage {...baseProps} project={fromGitHub} githubAppMissing />);
    expect(html).toContain(NOTICE);
    expect(html).toContain("acme/api");
    expect(html).toContain('href="/github/app/setup"');
  });

  it("is gone once an installation covers the repository", () => {
    const html = renderToString(
      <RepoPage {...baseProps} project={fromGitHub} githubAppMissing={false} />,
    );
    expect(html).not.toContain(NOTICE);
    expect(renderToString(<RepoPage {...baseProps} project={fromGitHub} />)).not.toContain(NOTICE);
  });

  it("never shows for a blank project", () => {
    const html = renderToString(<RepoPage {...baseProps} project={blank} githubAppMissing />);
    expect(html).not.toContain(NOTICE);
  });
});
