import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { RepoPage } from "../src/ui/pages/repo";

const project = {
  name: "monorepo",
  namespace: "@ada",
  slug: "monorepo",
  remote: "https://artifacts.test/monorepo.git",
  createdAt: "2026-12-01T00:00:00Z",
};

const baseProps = {
  project,
  files: [] as string[],
  log: [],
  readme: null,
  user: null,
  importProgress: null,
  syncStatus: null,
  nonce: "n",
};

const CLONE = "git clone https://app.test/@ada/monorepo.git";

describe("Project page: repository too large to list (SI-358)", () => {
  it("says so plainly and offers the clone command", () => {
    const html = renderToString(
      <RepoPage
        {...baseProps}
        filesUnavailable
        treeTooLarge
        cloneUrl="https://app.test/@ada/monorepo.git"
      />,
    );
    expect(html).toContain("more files than Stratum lists in the browser (over 200,000)");
    expect(html).toContain("Changes, reviews and merges still work");
    expect(html).toContain(CLONE);
    expect(html).not.toContain("No commits yet");
    expect(html).not.toContain("<h2>Files</h2>");
  });

  it("shows nothing about it for a repository that listed fine", () => {
    const html = renderToString(
      <RepoPage {...baseProps} files={["README.md"]} cloneUrl="https://app.test/x.git" />,
    );
    expect(html).not.toContain("over 200,000");
    expect(html).not.toContain("git clone");
    expect(html).toContain("<h2>Files</h2>");
  });

  it("shows nothing about it when the listing failed for another reason", () => {
    const html = renderToString(<RepoPage {...baseProps} filesUnavailable />);
    expect(html).not.toContain("over 200,000");
  });
});
