/**
 * Which pull requests are dependency updates Stratum may import by itself
 * (SI-120): the fixed checks, against a stand-in for GitHub's API.
 */
import { describe, expect, it } from "vitest";
import type { GitHubClient, GitHubPageResult } from "../src/github/client";
import {
  DEPENDENCY_FILE_NAMES,
  checkAuthorAndBranch,
  isDependencyBot,
  isDependencyFile,
  verifyDependencyUpdate,
} from "../src/github/dependency-updates";

const MIRROR = { owner: "acme-gh", repo: "app-mirror" };
const HEAD = "a".repeat(40);

const pull = (over: Record<string, unknown> = {}) => ({
  state: "open",
  user: { login: "dependabot[bot]", type: "Bot" },
  head: {
    sha: HEAD,
    ref: "dependabot/npm_and_yarn/left-pad-1.3.1",
    repo: { full_name: "Acme-GH/App-Mirror" },
  },
  base: { ref: "main", repo: { full_name: "acme-gh/app-mirror" } },
  ...over,
});

const commit = (over: Record<string, unknown> = {}) => ({
  sha: HEAD,
  author: { login: "dependabot[bot]" },
  committer: { login: "web-flow" },
  commit: { verification: { verified: true } },
  ...over,
});

const file = (filename: string, over: Record<string, unknown> = {}) => ({
  filename,
  status: "modified",
  ...over,
});

const page = (items: unknown[]): GitHubPageResult => ({ success: true, items });
const failed: GitHubPageResult = { success: false, error: "no", status: 502, rateLimited: false };

/** A client whose three reads answer what the test says. */
function client(answers: {
  pr?: { success: true; data: unknown } | { success: false; error: string; status: number };
  commits?: GitHubPageResult;
  files?: GitHubPageResult;
}): GitHubClient {
  return {
    getPullRequest: async () => answers.pr ?? { success: true, data: pull() },
    listPullRequestCommitsPage: async () => answers.commits ?? page([commit()]),
    listPullRequestFilesPage: async () =>
      answers.files ?? page([file("package.json"), file("package-lock.json")]),
  } as unknown as GitHubClient;
}

const verify = (answers: Parameters<typeof client>[0]) =>
  verifyDependencyUpdate(client(answers), MIRROR, 21, { headSha: HEAD, baseRef: "main" });

const many = <T>(n: number, make: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => make(i));

describe("the bots", () => {
  it("are exactly Dependabot's and Renovate's App accounts", () => {
    expect(isDependencyBot("dependabot[bot]")).toBe(true);
    expect(isDependencyBot("renovate[bot]")).toBe(true);
    for (const login of ["dependabot", "Dependabot[bot]", "renovate", "evil[bot]", 7, null]) {
      expect(isDependencyBot(login)).toBe(false);
    }
  });
});

describe("the author and the branch", () => {
  it("accepts each bot on its own branch prefix on the mirror", () => {
    expect(checkAuthorAndBranch(pull(), MIRROR)).toEqual({
      qualifies: true,
      bot: "dependabot[bot]",
    });
    expect(
      checkAuthorAndBranch(
        pull({
          user: { login: "renovate[bot]", type: "Bot" },
          head: { ref: "renovate/x", repo: { full_name: "acme-gh/app-mirror" } },
        }),
        MIRROR,
      ),
    ).toEqual({ qualifies: true, bot: "renovate[bot]" });
  });

  it("refuses anything else", () => {
    const refused = [
      null,
      "not an object",
      pull({ user: { login: "casey", type: "User" } }),
      pull({ user: { login: "dependabot[bot]", type: "User" } }),
      pull({ user: null }),
      pull({ head: { ref: "dependabot/x", repo: { full_name: "casey/app-mirror" } } }),
      pull({ head: { ref: "dependabot/x", repo: null } }),
      pull({ head: { ref: "renovate/x", repo: { full_name: "acme-gh/app-mirror" } } }),
      pull({ head: { ref: 7, repo: { full_name: "acme-gh/app-mirror" } } }),
      pull({
        head: { ref: `dependabot/${"x".repeat(260)}`, repo: { full_name: "acme-gh/app-mirror" } },
      }),
    ];
    for (const pr of refused) expect(checkAuthorAndBranch(pr, MIRROR).qualifies).toBe(false);
  });
});

describe("the files", () => {
  it("accepts manifests and lockfiles by exact name, at any depth", () => {
    for (const name of DEPENDENCY_FILE_NAMES) {
      expect(isDependencyFile(file(name))).toBe(true);
      expect(isDependencyFile(file(`packages/web/${name}`))).toBe(true);
    }
    expect(isDependencyFile(file("package.json", { status: "added" }))).toBe(true);
    expect(isDependencyFile(file("go.sum", { previous_filename: "go.sum" }))).toBe(true);
  });

  it("refuses everything else", () => {
    const refused = [
      null,
      { status: "modified" },
      file(""),
      file(`${"a/".repeat(2100)}package.json`),
      file("src/index.ts"),
      file("Package.json"),
      file("requirements-dev.txt"),
      file("package.json.bak"),
      file("/package.json"),
      file("../package.json"),
      file("a/../package.json"),
      file("a\\package.json"),
      file(".github/workflows/ci.yml"),
      file(".github/package.json"),
      file(".GITHUB/dependabot/package.json"),
      file(".stratum/package.json"),
      file("package.json", { status: "renamed", previous_filename: "old/package.json" }),
      file("package.json", { status: "renamed" }),
      file("package.json", { previous_filename: "other.json" }),
    ];
    for (const entry of refused) expect(isDependencyFile(entry)).toBe(false);
  });
});

describe("the check against GitHub's API", () => {
  it("passes a verified, bot-only update of manifests and lockfiles", async () => {
    expect(await verify({})).toEqual({ qualifies: true, bot: "dependabot[bot]" });
    // A commit the bot committed itself is as good as one GitHub committed.
    expect(
      await verify({ commits: page([commit({ committer: { login: "dependabot[bot]" } })]) }),
    ).toEqual({ qualifies: true, bot: "dependabot[bot]" });
    // GitHub's own counts, when they agree.
    expect(
      await verify({ pr: { success: true, data: pull({ commits: 1, changed_files: 2 }) } }),
    ).toEqual({ qualifies: true, bot: "dependabot[bot]" });
  });

  const reasons: Array<[string, Parameters<typeof client>[0], string]> = [
    [
      "GitHub cannot be asked",
      { pr: { success: false, error: "x", status: 404 } },
      "GitHub could not be asked about the pull request (404)",
    ],
    [
      "GitHub's answer names another author",
      { pr: { success: true, data: pull({ user: { login: "casey", type: "User" } }) } },
      "not opened by a dependency bot",
    ],
    [
      "it is closed",
      { pr: { success: true, data: pull({ state: "closed" }) } },
      "pull request is not open",
    ],
    [
      "it targets another branch",
      {
        pr: {
          success: true,
          data: pull({ base: { ref: "dev", repo: { full_name: "acme-gh/app-mirror" } } }),
        },
      },
      "pull request does not target the default branch",
    ],
    [
      "its base is another repository",
      { pr: { success: true, data: pull({ base: { ref: "main", repo: null } }) } },
      "pull request does not target the default branch",
    ],
    [
      "its head moved",
      {
        pr: {
          success: true,
          data: pull({
            head: {
              sha: "b".repeat(40),
              ref: "dependabot/x",
              repo: { full_name: "acme-gh/app-mirror" },
            },
          }),
        },
      },
      "head moved since the event",
    ],
    [
      "GitHub counts too many commits",
      { pr: { success: true, data: pull({ commits: 100 }) } },
      "too many commits to check",
    ],
    [
      "GitHub counts too many files",
      { pr: { success: true, data: pull({ changed_files: 100 }) } },
      "too many files to check",
    ],
    [
      "the commits cannot be listed",
      { commits: failed },
      "GitHub could not list the commits (502)",
    ],
    ["no commits are listed", { commits: page([]) }, "no commits listed"],
    [
      "a full page of commits is listed",
      { commits: page(many(100, () => commit())) },
      "too many commits to check",
    ],
    [
      "the commit list disagrees with GitHub's count",
      { pr: { success: true, data: pull({ commits: 2 }) } },
      "commit list does not match the pull request",
    ],
    ["a commit is unreadable", { commits: page([null]) }, "unreadable commit"],
    [
      "a person authored a commit",
      { commits: page([commit({ author: { login: "casey" } })]) },
      "a commit was not authored by the bot",
    ],
    [
      "a commit has no linked author",
      { commits: page([commit({ author: null })]) },
      "a commit was not authored by the bot",
    ],
    [
      "a person committed a bot-authored commit",
      { commits: page([commit({ committer: { login: "casey" } })]) },
      "a commit was not committed by the bot or GitHub",
    ],
    [
      "a commit is unverified",
      { commits: page([commit({ commit: { verification: { verified: false } } })]) },
      "a commit is not verified",
    ],
    [
      "a commit has no verification",
      { commits: page([commit({ commit: null })]) },
      "a commit is not verified",
    ],
    [
      "the head is not among the commits",
      { commits: page([commit({ sha: "c".repeat(40) })]) },
      "commit list does not include the head",
    ],
    ["the files cannot be listed", { files: failed }, "GitHub could not list the files (502)"],
    ["no files are listed", { files: page([]) }, "no files listed"],
    [
      "a full page of files is listed",
      { files: page(many(100, (i) => file(`p${i}/package.json`))) },
      "too many files to check",
    ],
    [
      "the file list disagrees with GitHub's count",
      { pr: { success: true, data: pull({ changed_files: 3 }) } },
      "file list does not match the pull request",
    ],
    [
      "a file is not a manifest or lockfile",
      { files: page([file("package.json"), file("src/index.ts")]) },
      "a changed file is not a dependency manifest or lockfile",
    ],
  ];
  for (const [what, answers, reason] of reasons) {
    it(`fails when ${what}`, async () => {
      expect(await verify(answers)).toEqual({ qualifies: false, reason });
    });
  }
});
