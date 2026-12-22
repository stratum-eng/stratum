/**
 * Repository import from GitHub, GitLab and Bitbucket URLs (SI-365): URL
 * parsing per provider, the auth each provider sends, and the plain errors its
 * metadata calls give for the failures an import can meet. Every provider call
 * goes through a stubbed `fetch`; nothing here touches the network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const resolveGitHubToken = vi.hoisted(() => vi.fn());
vi.mock("../src/github/app-auth", () => ({ resolveGitHubToken }));

import { BitbucketProvider } from "../src/storage/git-providers/bitbucket";
import { GitHubProvider } from "../src/storage/git-providers/github";
import { GitLabProvider } from "../src/storage/git-providers/gitlab";
import {
  bitbucketProvider,
  buildAuthConfig,
  detectProvider,
  FALLBACK_DEFAULT_BRANCH,
  type GitProviderClient,
  getProvider,
  getProviderFromUrl,
  getSupportedProviders,
  githubProvider,
  gitlabProvider,
  isValidRepoUrl,
  type ProviderAuthConfig,
  parseRepoUrl,
  resolveAuthConfig,
  resolveDefaultBranch,
} from "../src/storage/git-providers/index";
import type { GitProvider } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";

// ============================================================================
// Helpers
// ============================================================================

const TOKEN = fakeCredential("tok-", "Zq81-provider-credential");
const APP_PASSWORD = fakeCredential("app-pw-", "Lk22-credential");

type LoggerSpy = Logger & { [K in keyof Logger]: ReturnType<typeof vi.fn> };

function makeLogger(): LoggerSpy {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  } as unknown as LoggerSpy;
  logger.child.mockReturnValue(logger);
  return logger;
}

/** Everything the logger was given, errors included, as one string. */
function loggedText(logger: LoggerSpy): string {
  const calls = (["trace", "debug", "info", "warn", "error", "fatal"] as const).flatMap(
    (level) => logger[level].mock.calls,
  );
  return JSON.stringify(calls, (_key, value: unknown) =>
    value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack }
      : value,
  );
}

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

function stubFetch(handler: FetchHandler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init ?? {}),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function headersOf(fetchMock: ReturnType<typeof stubFetch>, call = 0): Record<string, string> {
  return (fetchMock.mock.calls[call]?.[1]?.headers ?? {}) as Record<string, string>;
}

/** A fetch that never answers until its signal aborts, as a hung provider API does. */
function hangUntilAborted(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init.signal;
    if (!signal) return;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resolveGitHubToken.mockReset();
});

const githubMetadata = {
  name: "widgets",
  full_name: "acme/widgets",
  description: "Widget factory",
  private: false,
  default_branch: "trunk",
  clone_url: "https://github.com/acme/widgets.git",
  ssh_url: "git@github.com:acme/widgets.git",
  html_url: "https://github.com/acme/widgets",
  stargazers_count: 12,
  forks_count: 3,
  updated_at: "2026-12-01T00:00:00Z",
  size: 2048,
};

const gitlabMetadata = {
  name: "widgets",
  path_with_namespace: "acme/tools/widgets",
  description: null,
  visibility: "private",
  default_branch: "develop",
  http_url_to_repo: "https://gitlab.com/acme/tools/widgets.git",
  ssh_url_to_repo: "git@gitlab.com:acme/tools/widgets.git",
  web_url: "https://gitlab.com/acme/tools/widgets",
  star_count: 4,
  forks_count: 1,
  last_activity_at: "2026-12-02T00:00:00Z",
  statistics: { repository_size: 4096 * 1024 },
};

const bitbucketMetadata = {
  name: "widgets",
  full_name: "acme-ws/widgets",
  description: "Bitbucket widgets",
  is_private: true,
  mainbranch: { name: "master" },
  links: {
    clone: [
      { name: "https", href: "https://bitbucket.org/acme-ws/widgets.git" },
      { name: "ssh", href: "git@bitbucket.org:acme-ws/widgets.git" },
    ],
    html: { href: "https://bitbucket.org/acme-ws/widgets" },
  },
  forks_count: 2,
  updated_on: "2026-12-03T00:00:00Z",
};

// ============================================================================
// URL parsing
// ============================================================================

describe("GitHub URL parsing", () => {
  const github = new GitHubProvider();

  it.each([
    ["https://github.com/acme/widgets", undefined],
    ["https://github.com/acme/widgets.git", undefined],
    ["https://github.com/acme/widgets/", undefined],
    ["https://github.com/acme/widgets.git/", undefined],
    ["HTTPS://GITHUB.COM/acme/widgets", undefined],
    ["https://GitHub.com/acme/widgets.GIT", undefined],
    ["https://github.com/acme/widgets/tree/release", "release"],
    ["https://github.com/acme/widgets/tree/release/", "release"],
  ])("parses %s", (url, branch) => {
    expect(github.parseUrl(url)).toEqual({
      owner: "acme",
      repo: "widgets",
      url: "https://github.com/acme/widgets",
      branch,
    });
  });

  it.each([
    "git@github.com:acme/widgets.git",
    "git@github.com:acme/widgets",
    "git@GITHUB.COM:acme/widgets",
  ])("parses the ssh form %s", (url) => {
    expect(github.parseUrl(url)).toEqual({
      owner: "acme",
      repo: "widgets",
      url: "https://github.com/acme/widgets",
    });
  });

  it("keeps a dotted repository name that is not a .git suffix", () => {
    expect(github.parseUrl("https://github.com/acme/widgets.js")?.repo).toBe("widgets.js");
  });

  it.each([
    "https://github.com/acme",
    "https://github.com/acme/widgets//",
    "https://github.com/acme/widgets/blob/main/README.md",
    "https://github.com:443/acme/widgets",
    "git@github.com:widgets.git",
    "github.com/acme/widgets",
    "",
  ])("rejects %s", (url) => {
    expect(github.parseUrl(url)).toBeNull();
    expect(github.isValidUrl(url)).toBe(false);
  });
});

describe("GitLab URL parsing", () => {
  const gitlab = new GitLabProvider();

  it.each([
    ["https://gitlab.com/acme/widgets", "acme", undefined],
    ["https://gitlab.com/acme/widgets.git", "acme", undefined],
    ["https://gitlab.com/acme/widgets/", "acme", undefined],
    ["HTTPS://GITLAB.COM/acme/widgets", "acme", undefined],
    ["https://gitlab.com/acme/tools/widgets", "acme/tools", undefined],
    ["https://gitlab.com/acme/tools/infra/widgets.git", "acme/tools/infra", undefined],
    ["https://gitlab.com/acme/tools/widgets/-/tree/stable", "acme/tools", "stable"],
  ])("parses %s", (url, owner, branch) => {
    expect(gitlab.parseUrl(url)).toEqual({
      owner,
      repo: "widgets",
      url: `https://gitlab.com/${owner}/widgets`,
      branch,
    });
  });

  it.each([
    ["git@gitlab.com:acme/widgets.git", "acme"],
    ["git@gitlab.com:acme/tools/widgets.git", "acme/tools"],
    ["git@gitlab.com:acme/tools/widgets", "acme/tools"],
  ])("parses the ssh form %s", (url, owner) => {
    expect(gitlab.parseUrl(url)).toEqual({
      owner,
      repo: "widgets",
      url: `https://gitlab.com/${owner}/widgets`,
    });
  });

  it.each([
    "https://gitlab.com/widgets",
    "https://gitlab.com/acme/widgets//",
    "git@gitlab.com:widgets",
  ])("rejects %s", (url) => {
    expect(gitlab.parseUrl(url)).toBeNull();
    expect(gitlab.isValidUrl(url)).toBe(false);
  });
});

describe("Bitbucket URL parsing", () => {
  const bitbucket = new BitbucketProvider();

  it.each([
    ["https://bitbucket.org/acme-ws/widgets", undefined],
    ["https://bitbucket.org/acme-ws/widgets.git", undefined],
    ["https://bitbucket.org/acme-ws/widgets/", undefined],
    ["HTTPS://BITBUCKET.ORG/acme-ws/widgets", undefined],
    ["https://bitbucket.org/acme-ws/widgets/src/develop", "develop"],
  ])("parses %s", (url, branch) => {
    expect(bitbucket.parseUrl(url)).toEqual({
      owner: "acme-ws",
      repo: "widgets",
      url: "https://bitbucket.org/acme-ws/widgets",
      branch,
    });
  });

  it.each(["git@bitbucket.org:acme-ws/widgets.git", "git@bitbucket.org:acme-ws/widgets"])(
    "parses the ssh form %s",
    (url) => {
      expect(bitbucket.parseUrl(url)).toEqual({
        owner: "acme-ws",
        repo: "widgets",
        url: "https://bitbucket.org/acme-ws/widgets",
      });
    },
  );

  it.each([
    "https://bitbucket.org/acme-ws",
    "https://bitbucket.org/acme-ws/team/widgets",
    "git@bitbucket.org:widgets.git",
  ])("rejects %s", (url) => {
    expect(bitbucket.parseUrl(url)).toBeNull();
    expect(bitbucket.isValidUrl(url)).toBe(false);
  });
});

describe("hosts that are not the provider", () => {
  it.each([
    // Look-alike and suffixed hosts.
    "https://github.com.evil.example/acme/widgets",
    "https://gitlab.com.evil.example/acme/widgets",
    "https://bitbucket.org.evil.example/acme/widgets",
    "https://evilgithub.com/acme/widgets",
    "https://api.github.com/acme/widgets",
    "https://www.gitlab.com/acme/widgets",
    "https://github.co/acme/widgets",
    "git@github.com.evil.example:acme/widgets.git",
    // Credentials or other userinfo before the host.
    `https://${TOKEN}@github.com/acme/widgets`,
    `https://oauth2:${TOKEN}@gitlab.com/acme/widgets`,
    `https://user:${APP_PASSWORD}@bitbucket.org/acme-ws/widgets`,
    "https://github.com@evil.example/acme/widgets",
    // Schemes other than https (and the scp-like ssh form).
    "ftp://github.com/acme/widgets",
    "git://github.com/acme/widgets.git",
    "ssh://git@github.com/acme/widgets.git",
    "file:///github.com/acme/widgets",
    "javascript://github.com/acme/widgets",
    // IP literals and private hosts.
    "https://127.0.0.1/acme/widgets",
    "https://10.0.0.8/acme/widgets",
    "https://[::1]/acme/widgets",
    "https://169.254.169.254/acme/widgets",
    "https://localhost/acme/widgets",
    "git@127.0.0.1:acme/widgets.git",
  ])("refuses %s", (url) => {
    expect(detectProvider(url)).toBeNull();
    expect(parseRepoUrl(url)).toBeNull();
    expect(isValidRepoUrl(url)).toBe(false);
    expect(getProviderFromUrl(url)).toBeNull();
  });
});

// ============================================================================
// Registry and URL detection
// ============================================================================

describe("provider registry", () => {
  it("lists the three supported providers", () => {
    expect(getSupportedProviders().sort()).toEqual(["bitbucket", "github", "gitlab"]);
  });

  it("returns each provider's singleton", () => {
    expect(getProvider("github")).toBe(githubProvider);
    expect(getProvider("gitlab")).toBe(gitlabProvider);
    expect(getProvider("bitbucket")).toBe(bitbucketProvider);
  });

  it("throws for a provider it does not know", () => {
    expect(() => getProvider("sourcehut" as GitProvider)).toThrow(
      "Unsupported git provider: sourcehut",
    );
  });

  it.each([
    ["https://github.com/acme/widgets", "github"],
    ["git@gitlab.com:acme/tools/widgets.git", "gitlab"],
    ["https://bitbucket.org/acme-ws/widgets", "bitbucket"],
  ] as const)("detects %s as %s", (url, provider) => {
    expect(detectProvider(url)).toBe(provider);
    expect(isValidRepoUrl(url)).toBe(true);
    expect(parseRepoUrl(url)?.provider).toBe(provider);
    expect(getProviderFromUrl(url)).toBe(getProvider(provider));
  });

  it("returns null when the detected provider then fails to parse the URL", () => {
    vi.spyOn(githubProvider, "parseUrl")
      .mockReturnValueOnce({
        owner: "acme",
        repo: "widgets",
        url: "https://github.com/acme/widgets",
      })
      .mockReturnValueOnce(null);
    expect(parseRepoUrl("https://github.com/acme/widgets")).toBeNull();
  });
});

// ============================================================================
// Auth configuration
// ============================================================================

describe("buildAuthConfig", () => {
  it.each(["github", "gitlab", "bitbucket"] as const)(
    "is undefined for %s with no credential",
    (p) => {
      expect(buildAuthConfig(p, {})).toBeUndefined();
    },
  );

  it("uses each provider's own token", () => {
    const env = { GITHUB_TOKEN: "gh", GITLAB_TOKEN: "gl", BITBUCKET_TOKEN: "bb" };
    expect(buildAuthConfig("github", env)).toEqual({ token: "gh" });
    expect(buildAuthConfig("gitlab", env)).toEqual({ token: "gl" });
    expect(buildAuthConfig("bitbucket", env)).toEqual({ token: "bb" });
  });

  it("does not lend one provider's token to another", () => {
    expect(buildAuthConfig("gitlab", { GITHUB_TOKEN: "gh" })).toBeUndefined();
    expect(
      buildAuthConfig("github", { GITLAB_TOKEN: "gl", BITBUCKET_TOKEN: "bb" }),
    ).toBeUndefined();
  });

  it("falls back to a Bitbucket app password only with both halves", () => {
    expect(
      buildAuthConfig("bitbucket", { BITBUCKET_USERNAME: "me", BITBUCKET_APP_PASSWORD: "pw" }),
    ).toEqual({ username: "me", password: "pw" });
    expect(buildAuthConfig("bitbucket", { BITBUCKET_USERNAME: "me" })).toBeUndefined();
    expect(buildAuthConfig("bitbucket", { BITBUCKET_APP_PASSWORD: "pw" })).toBeUndefined();
    expect(
      buildAuthConfig("bitbucket", {
        BITBUCKET_TOKEN: "bb",
        BITBUCKET_USERNAME: "me",
        BITBUCKET_APP_PASSWORD: "pw",
      }),
    ).toEqual({ token: "bb" });
  });

  it("is undefined for a provider it does not know", () => {
    expect(buildAuthConfig("sourcehut" as GitProvider, { GITHUB_TOKEN: "gh" })).toBeUndefined();
  });
});

describe("resolveAuthConfig", () => {
  const repo = { owner: "acme", repo: "widgets" };
  const appEnv = {
    GITHUB_TOKEN: "pat",
    STATE: {} as KVNamespace,
    DB: {} as D1Database,
  };

  it("uses the static config for providers other than GitHub", async () => {
    const logger = makeLogger();
    await expect(
      resolveAuthConfig("gitlab", repo, null, { ...appEnv, GITLAB_TOKEN: "gl" }, logger),
    ).resolves.toEqual({ token: "gl" });
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("uses GITHUB_TOKEN when the App path has no state or database", async () => {
    const logger = makeLogger();
    await expect(
      resolveAuthConfig("github", repo, null, { GITHUB_TOKEN: "pat" }, logger),
    ).resolves.toEqual({ token: "pat" });
    expect(resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("uses the resolved installation token for GitHub", async () => {
    resolveGitHubToken.mockResolvedValue({ success: true, data: { token: TOKEN } });
    const logger = makeLogger();
    const principal = { type: "user" as const, id: "usr_1" };
    await expect(resolveAuthConfig("github", repo, principal, appEnv, logger)).resolves.toEqual({
      token: TOKEN,
    });
    expect(resolveGitHubToken).toHaveBeenCalledWith(
      expect.objectContaining({ STATE: appEnv.STATE, DB: appEnv.DB }),
      { owner: "acme", repo: "widgets", principal },
      logger,
    );
  });

  it("calls GitHub unauthenticated when no credential resolves", async () => {
    resolveGitHubToken.mockResolvedValue({ success: false, error: new Error("no install") });
    const logger = makeLogger();
    await expect(resolveAuthConfig("github", repo, null, appEnv, logger)).resolves.toBeUndefined();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("unauthenticated"),
      expect.objectContaining({ owner: "acme", repo: "widgets" }),
    );
  });
});

// ============================================================================
// Per-provider API behaviour
// ============================================================================

interface ProviderCase {
  name: string;
  client: GitProviderClient;
  owner: string;
  label: string;
  auth: ProviderAuthConfig;
  metadata: unknown;
  metadataUrl: string;
}

const cases: ProviderCase[] = [
  {
    name: "github",
    client: new GitHubProvider(),
    owner: "acme",
    label: "GitHub",
    auth: { token: TOKEN },
    metadata: githubMetadata,
    metadataUrl: "https://api.github.com/repos/acme/widgets",
  },
  {
    name: "gitlab",
    client: new GitLabProvider(),
    owner: "acme/tools",
    label: "GitLab",
    auth: { token: TOKEN },
    metadata: gitlabMetadata,
    metadataUrl: "https://gitlab.com/api/v4/projects/acme%2Ftools%2Fwidgets",
  },
  {
    name: "bitbucket",
    client: new BitbucketProvider(),
    owner: "acme-ws",
    label: "Bitbucket",
    auth: { username: "builder", password: APP_PASSWORD },
    metadata: bitbucketMetadata,
    metadataUrl: "https://api.bitbucket.org/2.0/repositories/acme-ws/widgets",
  },
];

describe.each(cases)("$name metadata errors", ({ client, owner, label, auth, metadataUrl }) => {
  it.each([
    [404, '{"message":"Not Found"}'],
    [401, '{"message":"Bad credentials"}'],
    [403, '{"message":"Forbidden"}'],
    [429, '{"message":"API rate limit exceeded"}'],
    [500, "upstream unavailable"],
  ])("gives a plain error for HTTP %i", async (status, body) => {
    const fetchMock = stubFetch(() => new Response(body, { status }));
    const logger = makeLogger();
    const result = await client.getRepoMetadata(owner, "widgets", auth, logger);
    expect(result).toEqual({
      success: false,
      error: `${label} API error: ${status} - ${body}`,
      statusCode: status,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(metadataUrl);
    expect(result.error).not.toContain(TOKEN);
    expect(result.error).not.toContain(APP_PASSWORD);
    expect(loggedText(logger)).not.toContain(TOKEN);
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
  });

  it("gives the abort reason when the request times out", async () => {
    stubFetch(hangUntilAborted);
    const logger = makeLogger();
    const result = await client.getRepoMetadata(
      owner,
      "widgets",
      auth,
      logger,
      AbortSignal.timeout(5),
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/timeout|aborted/i);
    expect(result.statusCode).toBeUndefined();
    expect(loggedText(logger)).not.toContain(TOKEN);
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
  });

  it("passes no signal when the caller gives none", async () => {
    const fetchMock = stubFetch(() => new Response("{}", { status: 404 }));
    await client.getRepoMetadata(owner, "widgets", auth, makeLogger());
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty("signal");
  });

  it("gives a parse error for a malformed JSON body", async () => {
    stubFetch(
      () =>
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const logger = makeLogger();
    const result = await client.getRepoMetadata(owner, "widgets", auth, logger);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/JSON/);
    expect(logger.error).toHaveBeenCalled();
    expect(loggedText(logger)).not.toContain(TOKEN);
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
  });

  it("gives the network error when fetch rejects", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const logger = makeLogger();
    const result = await client.getRepoMetadata(owner, "widgets", auth, logger);
    expect(result).toEqual({ success: false, error: "fetch failed" });
    expect(loggedText(logger)).not.toContain(TOKEN);
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
  });

  it("gives 'Unknown error' when something other than an Error is thrown", async () => {
    stubFetch(() => {
      throw "socket closed";
    });
    const result = await client.getRepoMetadata(owner, "widgets", auth, makeLogger());
    expect(result).toEqual({ success: false, error: "Unknown error" });
  });

  it("carries the metadata error through getDefaultBranch", async () => {
    stubFetch(() => new Response("missing", { status: 404 }));
    const result = await client.getDefaultBranch(owner, "widgets", auth, makeLogger());
    expect(result).toEqual({ success: false, error: `${label} API error: 404 - missing` });
  });

  it("says metadata failed when the failure carries no message", async () => {
    vi.spyOn(client, "getRepoMetadata").mockResolvedValue({ success: false });
    const result = await client.getDefaultBranch(owner, "widgets", auth, makeLogger());
    expect(result).toEqual({ success: false, error: "Failed to get repository metadata" });
  });

  it("keeps the credential out of latest-commit errors and logs", async () => {
    stubFetch(() => new Response('{"message":"Bad credentials"}', { status: 401 }));
    const logger = makeLogger();
    const result = await client.getLatestCommit(owner, "widgets", "main", auth, logger);
    expect(result).toMatchObject({ success: false, statusCode: 401 });
    expect(result.error).toBe(`${label} API error: 401 - {"message":"Bad credentials"}`);
    expect(logger.error).toHaveBeenCalledWith(
      `${label} API error`,
      undefined,
      expect.objectContaining({ status: 401 }),
    );
    expect(loggedText(logger)).not.toContain(TOKEN);
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
  });

  it("gives the network error from getLatestCommit", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const logger = makeLogger();
    const result = await client.getLatestCommit(owner, "widgets", "main", auth, logger);
    expect(result).toEqual({ success: false, error: "fetch failed" });
    expect(logger.error).toHaveBeenCalled();
    expect(loggedText(logger)).not.toContain(TOKEN);
  });

  it("gives 'Unknown error' from getLatestCommit for a non-Error throw", async () => {
    stubFetch(() => {
      throw 42;
    });
    const result = await client.getLatestCommit(owner, "widgets", "main", auth, makeLogger());
    expect(result).toEqual({ success: false, error: "Unknown error" });
  });
});

describe.each(cases)("$name update checks", ({ client, owner }) => {
  const latest = {
    success: true as const,
    data: { sha: "bbb", message: "m", author: "a", timestamp: "t" },
  };

  it("reports the latest-commit error", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue({ success: false, error: "nope" });
    await expect(
      client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, makeLogger()),
    ).resolves.toEqual({ hasUpdates: false, error: "nope" });
  });

  it("says the latest commit failed when the failure carries no message", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue({ success: false });
    await expect(
      client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, makeLogger()),
    ).resolves.toEqual({ hasUpdates: false, error: "Failed to get latest commit" });
  });

  it("needs a sync when nothing has been synced yet", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue(latest);
    const fetchMock = stubFetch(() => json({}));
    await expect(
      client.checkForUpdates(owner, "widgets", undefined, "main", undefined, makeLogger()),
    ).resolves.toEqual({
      hasUpdates: true,
      currentCommit: undefined,
      latestCommit: "bbb",
      commitsBehind: undefined,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is up to date when the commits match", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue(latest);
    await expect(
      client.checkForUpdates(owner, "widgets", "bbb", "main", undefined, makeLogger()),
    ).resolves.toEqual({
      hasUpdates: false,
      currentCommit: "bbb",
      latestCommit: "bbb",
      commitsBehind: 0,
    });
  });

  it("falls back to an uncounted update when the comparison is refused", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue(latest);
    stubFetch(() => new Response("no", { status: 404 }));
    await expect(
      client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, makeLogger()),
    ).resolves.toEqual({
      hasUpdates: true,
      currentCommit: "aaa",
      latestCommit: "bbb",
      commitsBehind: undefined,
    });
  });

  it("falls back to an uncounted update when the comparison throws", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue(latest);
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const logger = makeLogger();
    const result = await client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, logger);
    expect(result).toMatchObject({ hasUpdates: true, commitsBehind: undefined });
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("using basic check"), {
      error: "fetch failed",
    });
  });

  it("logs a non-Error comparison failure as a string", async () => {
    vi.spyOn(client, "getLatestCommit").mockResolvedValue(latest);
    stubFetch(() => {
      throw "reset";
    });
    const logger = makeLogger();
    await client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, logger);
    expect(logger.debug).toHaveBeenCalledWith(expect.any(String), { error: "reset" });
  });

  it("reports an unexpected throw from the latest-commit lookup", async () => {
    vi.spyOn(client, "getLatestCommit").mockRejectedValue(new Error("exploded"));
    const logger = makeLogger();
    await expect(
      client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, logger),
    ).resolves.toEqual({ hasUpdates: false, error: "exploded" });
    expect(logger.error).toHaveBeenCalled();
  });

  it("reports 'Unknown error' for a non-Error throw", async () => {
    vi.spyOn(client, "getLatestCommit").mockRejectedValue("exploded");
    await expect(
      client.checkForUpdates(owner, "widgets", "aaa", "main", undefined, makeLogger()),
    ).resolves.toEqual({ hasUpdates: false, error: "Unknown error" });
  });
});

// ============================================================================
// GitHub specifics
// ============================================================================

describe("GitHub API calls", () => {
  const github = new GitHubProvider();

  it("sends a bearer token, an oauth token, or no Authorization at all", async () => {
    const fetchMock = stubFetch(() => json(githubMetadata));
    await github.getRepoMetadata("acme", "widgets", { token: TOKEN }, makeLogger());
    await github.getRepoMetadata("acme", "widgets", { oauthToken: "oauth-1" }, makeLogger());
    await github.getRepoMetadata("acme", "widgets", undefined, makeLogger());
    expect(headersOf(fetchMock, 0).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headersOf(fetchMock, 1).Authorization).toBe("token oauth-1");
    expect(headersOf(fetchMock, 2)).not.toHaveProperty("Authorization");
    expect(headersOf(fetchMock, 2).Accept).toBe("application/vnd.github.v3+json");
  });

  it("maps repository metadata", async () => {
    const signal = new AbortController().signal;
    const fetchMock = stubFetch(() => json(githubMetadata));
    const result = await github.getRepoMetadata("acme", "widgets", undefined, makeLogger(), signal);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
    expect(result).toEqual({
      success: true,
      data: {
        name: "widgets",
        fullName: "acme/widgets",
        description: "Widget factory",
        isPrivate: false,
        defaultBranch: "trunk",
        cloneUrl: "https://github.com/acme/widgets.git",
        sshUrl: "git@github.com:acme/widgets.git",
        webUrl: "https://github.com/acme/widgets",
        stars: 12,
        forks: 3,
        updatedAt: "2026-12-01T00:00:00Z",
        size: 2048,
      },
    });
  });

  it("drops an empty description and resolves the default branch", async () => {
    stubFetch(() => json({ ...githubMetadata, description: null }));
    const meta = await github.getRepoMetadata("acme", "widgets", undefined, makeLogger());
    expect(meta.data?.description).toBeUndefined();
    await expect(
      github.getDefaultBranch("acme", "widgets", undefined, makeLogger()),
    ).resolves.toEqual({ success: true, data: "trunk" });
  });

  it("maps the latest commit", async () => {
    const fetchMock = stubFetch(() =>
      json({
        sha: "abc123",
        commit: { message: "Fix", author: { name: "Ada", email: "ada@example.com", date: "d" } },
        html_url: "https://github.com/acme/widgets/commit/abc123",
      }),
    );
    const result = await github.getLatestCommit("acme", "widgets", "main", undefined, makeLogger());
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/acme/widgets/commits/main",
    );
    expect(result).toEqual({
      success: true,
      data: {
        sha: "abc123",
        message: "Fix",
        author: "Ada",
        authorEmail: "ada@example.com",
        timestamp: "d",
        url: "https://github.com/acme/widgets/commit/abc123",
      },
    });
  });

  it("counts commits behind from the compare API", async () => {
    vi.spyOn(github, "getLatestCommit").mockResolvedValue({
      success: true,
      data: { sha: "bbb", message: "m", author: "a", timestamp: "t" },
    });
    const fetchMock = stubFetch(() => json({ ahead_by: 5 }));
    const result = await github.checkForUpdates(
      "acme",
      "widgets",
      "aaa",
      "main",
      undefined,
      makeLogger(),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/acme/widgets/compare/aaa...bbb",
    );
    expect(result).toEqual({
      hasUpdates: true,
      currentCommit: "aaa",
      latestCommit: "bbb",
      commitsBehind: 5,
    });
  });

  it("builds clone and commit URLs", () => {
    expect(github.buildCloneUrl("acme", "widgets")).toBe("https://github.com/acme/widgets.git");
    expect(github.buildCloneUrl("acme", "widgets", { token: "t" })).toBe(
      "https://t@github.com/acme/widgets.git",
    );
    expect(github.getCommitUrl("acme", "widgets", "abc")).toBe(
      "https://github.com/acme/widgets/commit/abc",
    );
  });

  describe("getTreeSizes", () => {
    it("sums blobs, keeps the large ones largest first, and skips everything else", async () => {
      const signal = new AbortController().signal;
      const fetchMock = stubFetch(() =>
        json({
          truncated: false,
          tree: [
            { type: "blob", path: "small.txt", size: 10 },
            { type: "blob", path: "big.bin", size: 500 },
            { type: "blob", path: "bigger.bin", size: 900 },
            { type: "tree", path: "src", size: 0 },
            { type: "commit", path: "vendor/lib" },
            { type: "blob", path: 7, size: 1 },
            { type: "blob", path: "nosize" },
            null,
            "junk",
          ],
        }),
      );
      const result = await github.getTreeSizes(
        "acme",
        "widgets",
        "feature/x",
        500,
        undefined,
        makeLogger(),
        signal,
      );
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "https://api.github.com/repos/acme/widgets/git/trees/feature%2Fx?recursive=1",
      );
      expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
      expect(result).toEqual({
        success: true,
        data: {
          totalBytes: 1410,
          fileCount: 3,
          truncated: false,
          largeFiles: [
            { path: "bigger.bin", bytes: 900 },
            { path: "big.bin", bytes: 500 },
          ],
        },
      });
    });

    it("reports a truncated listing", async () => {
      const fetchMock = stubFetch(() => json({ truncated: true, tree: [] }));
      const result = await github.getTreeSizes(
        "acme",
        "widgets",
        "main",
        1,
        undefined,
        makeLogger(),
      );
      expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty("signal");
      expect(result.data?.truncated).toBe(true);
    });

    it("gives the status alone for an HTTP error, without the body", async () => {
      stubFetch(() => new Response("secret-ish body", { status: 403 }));
      const result = await github.getTreeSizes(
        "acme",
        "widgets",
        "main",
        1,
        { token: TOKEN },
        makeLogger(),
      );
      expect(result).toEqual({ success: false, error: "GitHub API error: 403", statusCode: 403 });
    });

    it.each([[null], [[]], [{ tree: "nope" }], ["text"]])(
      "refuses a tree in an unexpected shape (%j)",
      async (body) => {
        stubFetch(() => json(body));
        const result = await github.getTreeSizes(
          "acme",
          "widgets",
          "main",
          1,
          undefined,
          makeLogger(),
        );
        expect(result).toEqual({
          success: false,
          error: "GitHub returned a tree in an unexpected shape",
        });
      },
    );

    it("gives the error for a thrown request or a non-Error throw", async () => {
      stubFetch(() => {
        throw new TypeError("fetch failed");
      });
      await expect(
        github.getTreeSizes("acme", "widgets", "main", 1, undefined, makeLogger()),
      ).resolves.toEqual({ success: false, error: "fetch failed" });
      stubFetch(() => {
        throw null;
      });
      await expect(
        github.getTreeSizes("acme", "widgets", "main", 1, undefined, makeLogger()),
      ).resolves.toEqual({ success: false, error: "Unknown error" });
    });
  });
});

// ============================================================================
// GitLab specifics
// ============================================================================

describe("GitLab API calls", () => {
  const gitlab = new GitLabProvider();

  it("sends a Private-Token, an oauth bearer, or no credential at all", async () => {
    const fetchMock = stubFetch(() => json(gitlabMetadata));
    await gitlab.getRepoMetadata("acme/tools", "widgets", { token: TOKEN }, makeLogger());
    await gitlab.getRepoMetadata("acme/tools", "widgets", { oauthToken: "oauth-1" }, makeLogger());
    await gitlab.getRepoMetadata("acme/tools", "widgets", undefined, makeLogger());
    expect(headersOf(fetchMock, 0)["Private-Token"]).toBe(TOKEN);
    expect(headersOf(fetchMock, 0)).not.toHaveProperty("Authorization");
    expect(headersOf(fetchMock, 1).Authorization).toBe("Bearer oauth-1");
    expect(headersOf(fetchMock, 2)).not.toHaveProperty("Authorization");
    expect(headersOf(fetchMock, 2)).not.toHaveProperty("Private-Token");
  });

  it("maps project metadata for a nested group", async () => {
    const signal = new AbortController().signal;
    const fetchMock = stubFetch(() => json(gitlabMetadata));
    const result = await gitlab.getRepoMetadata(
      "acme/tools",
      "widgets",
      undefined,
      makeLogger(),
      signal,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://gitlab.com/api/v4/projects/acme%2Ftools%2Fwidgets",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
    expect(result).toEqual({
      success: true,
      data: {
        name: "widgets",
        fullName: "acme/tools/widgets",
        description: undefined,
        isPrivate: true,
        defaultBranch: "develop",
        cloneUrl: "https://gitlab.com/acme/tools/widgets.git",
        sshUrl: "git@gitlab.com:acme/tools/widgets.git",
        webUrl: "https://gitlab.com/acme/tools/widgets",
        stars: 4,
        forks: 1,
        updatedAt: "2026-12-02T00:00:00Z",
        size: 4096,
      },
    });
  });

  it("leaves size unset without statistics and reads public visibility", async () => {
    const { statistics: _omit, ...rest } = gitlabMetadata;
    stubFetch(() => json({ ...rest, visibility: "public", description: "d" }));
    const result = await gitlab.getRepoMetadata("acme", "widgets", undefined, makeLogger());
    expect(result.data).toMatchObject({ isPrivate: false, description: "d", size: undefined });
    await expect(
      gitlab.getDefaultBranch("acme", "widgets", undefined, makeLogger()),
    ).resolves.toEqual({ success: true, data: "develop" });
  });

  it("maps the latest commit for a branch", async () => {
    const fetchMock = stubFetch(() =>
      json([
        {
          id: "abc123",
          short_id: "abc",
          title: "Fix",
          message: "Fix\n\nbody",
          author_name: "Ada",
          author_email: "ada@example.com",
          created_at: "d",
          web_url: "https://gitlab.com/acme/tools/widgets/-/commit/abc123",
        },
      ]),
    );
    const result = await gitlab.getLatestCommit(
      "acme/tools",
      "widgets",
      "feature/x",
      undefined,
      makeLogger(),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://gitlab.com/api/v4/projects/acme%2Ftools%2Fwidgets/repository/commits?ref_name=feature%2Fx&per_page=1",
    );
    expect(result).toEqual({
      success: true,
      data: {
        sha: "abc123",
        message: "Fix",
        author: "Ada",
        authorEmail: "ada@example.com",
        timestamp: "d",
        url: "https://gitlab.com/acme/tools/widgets/-/commit/abc123",
      },
    });
  });

  it("says no commits were found for an empty branch", async () => {
    stubFetch(() => json([]));
    await expect(
      gitlab.getLatestCommit("acme", "widgets", "main", undefined, makeLogger()),
    ).resolves.toEqual({ success: false, error: "No commits found" });
  });

  it("counts commits behind from the compare API", async () => {
    vi.spyOn(gitlab, "getLatestCommit").mockResolvedValue({
      success: true,
      data: { sha: "bbb", message: "m", author: "a", timestamp: "t" },
    });
    const fetchMock = stubFetch(() => json({ commits: [{}, {}, {}] }));
    const result = await gitlab.checkForUpdates(
      "acme/tools",
      "widgets",
      "aaa",
      "main",
      undefined,
      makeLogger(),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://gitlab.com/api/v4/projects/acme%2Ftools%2Fwidgets/repository/compare?from=aaa&to=bbb",
    );
    expect(result.commitsBehind).toBe(3);
  });

  it("builds clone and commit URLs", () => {
    expect(gitlab.buildCloneUrl("acme/tools", "widgets")).toBe(
      "https://gitlab.com/acme/tools/widgets.git",
    );
    expect(gitlab.buildCloneUrl("acme", "widgets", { token: "t" })).toBe(
      "https://oauth2:t@gitlab.com/acme/widgets.git",
    );
    expect(gitlab.getCommitUrl("acme", "widgets", "abc")).toBe(
      "https://gitlab.com/acme/widgets/-/commit/abc",
    );
  });
});

// ============================================================================
// Bitbucket specifics
// ============================================================================

describe("Bitbucket API calls", () => {
  const bitbucket = new BitbucketProvider();

  it("sends a bearer token, basic app-password auth, or no credential at all", async () => {
    const fetchMock = stubFetch(() => json(bitbucketMetadata));
    await bitbucket.getRepoMetadata("acme-ws", "widgets", { token: TOKEN }, makeLogger());
    await bitbucket.getRepoMetadata(
      "acme-ws",
      "widgets",
      { username: "builder", password: APP_PASSWORD },
      makeLogger(),
    );
    await bitbucket.getRepoMetadata("acme-ws", "widgets", { username: "builder" }, makeLogger());
    await bitbucket.getRepoMetadata("acme-ws", "widgets", undefined, makeLogger());
    expect(headersOf(fetchMock, 0).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headersOf(fetchMock, 1).Authorization).toBe(`Basic ${btoa(`builder:${APP_PASSWORD}`)}`);
    expect(headersOf(fetchMock, 2)).not.toHaveProperty("Authorization");
    expect(headersOf(fetchMock, 3)).not.toHaveProperty("Authorization");
  });

  it("maps repository metadata for a workspace", async () => {
    const signal = new AbortController().signal;
    const fetchMock = stubFetch(() => json(bitbucketMetadata));
    const result = await bitbucket.getRepoMetadata(
      "acme-ws",
      "widgets",
      undefined,
      makeLogger(),
      signal,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
    expect(result).toEqual({
      success: true,
      data: {
        name: "widgets",
        fullName: "acme-ws/widgets",
        description: "Bitbucket widgets",
        isPrivate: true,
        defaultBranch: "master",
        cloneUrl: "https://bitbucket.org/acme-ws/widgets.git",
        sshUrl: "git@bitbucket.org:acme-ws/widgets.git",
        webUrl: "https://bitbucket.org/acme-ws/widgets",
        stars: undefined,
        forks: 2,
        updatedAt: "2026-12-03T00:00:00Z",
        size: undefined,
      },
    });
  });

  it("falls back to main and a built clone URL when the API leaves them out", async () => {
    stubFetch(() =>
      json({
        ...bitbucketMetadata,
        description: null,
        mainbranch: undefined,
        links: { clone: [], html: { href: "https://bitbucket.org/acme-ws/widgets" } },
      }),
    );
    const result = await bitbucket.getRepoMetadata("acme-ws", "widgets", undefined, makeLogger());
    expect(result.data).toMatchObject({
      description: undefined,
      defaultBranch: "main",
      cloneUrl: "https://bitbucket.org/acme-ws/widgets.git",
      sshUrl: undefined,
    });
    await expect(
      bitbucket.getDefaultBranch("acme-ws", "widgets", undefined, makeLogger()),
    ).resolves.toEqual({ success: true, data: "main" });
  });

  function commitPage(author: Record<string, unknown>) {
    return json({
      values: [
        {
          hash: "abc123",
          message: "Fix",
          author,
          date: "d",
          links: { html: { href: "https://bitbucket.org/acme-ws/widgets/commits/abc123" } },
        },
      ],
    });
  }

  it.each([
    [{ user: { display_name: "Ada" }, raw: "Ada <ada@example.com>" }, "Ada"],
    [{ raw: "Ada <ada@example.com>" }, "Ada <ada@example.com>"],
    [{}, "Unknown"],
  ])("maps the latest commit author %j to %s", async (author, expected) => {
    const fetchMock = stubFetch(() => commitPage(author));
    const result = await bitbucket.getLatestCommit(
      "acme-ws",
      "widgets",
      "main",
      undefined,
      makeLogger(),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme-ws/widgets/commits/main?limit=1",
    );
    expect(result).toEqual({
      success: true,
      data: {
        sha: "abc123",
        message: "Fix",
        author: expected,
        timestamp: "d",
        url: "https://bitbucket.org/acme-ws/widgets/commits/abc123",
      },
    });
  });

  it.each([[{ values: [] }], [{}]])("says no commits were found for %j", async (body) => {
    stubFetch(() => json(body));
    await expect(
      bitbucket.getLatestCommit("acme-ws", "widgets", "main", undefined, makeLogger()),
    ).resolves.toEqual({ success: false, error: "No commits found" });
  });

  it("counts commits behind by excluding the synced commit", async () => {
    vi.spyOn(bitbucket, "getLatestCommit").mockResolvedValue({
      success: true,
      data: { sha: "bbb", message: "m", author: "a", timestamp: "t" },
    });
    const fetchMock = stubFetch(() => json({ values: [{}, {}] }));
    const result = await bitbucket.checkForUpdates(
      "acme-ws",
      "widgets",
      "aaa",
      "main",
      undefined,
      makeLogger(),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.bitbucket.org/2.0/repositories/acme-ws/widgets/commits/main?exclude=aaa",
    );
    expect(result.commitsBehind).toBe(2);
  });

  it("clones with an access token as x-token-auth, ahead of an app password (SI-373)", () => {
    const url = new URL(
      bitbucket.buildCloneUrl("acme-ws", "widgets", {
        token: TOKEN,
        username: "builder",
        password: APP_PASSWORD,
      }),
    );
    expect(url.host).toBe("bitbucket.org");
    expect(url.pathname).toBe("/acme-ws/widgets.git");
    expect(url.username).toBe("x-token-auth");
    expect(decodeURIComponent(url.password)).toBe(TOKEN);
    expect(bitbucket.buildCloneUrl("acme-ws", "widgets", { token: TOKEN })).toBe(url.toString());
  });

  it("builds clone and commit URLs", () => {
    expect(bitbucket.buildCloneUrl("acme-ws", "widgets")).toBe(
      "https://bitbucket.org/acme-ws/widgets.git",
    );
    expect(bitbucket.buildCloneUrl("acme-ws", "widgets", { username: "u", password: "p" })).toBe(
      "https://u:p@bitbucket.org/acme-ws/widgets.git",
    );
    expect(bitbucket.buildCloneUrl("acme-ws", "widgets", { username: "u" })).toBe(
      "https://bitbucket.org/acme-ws/widgets.git",
    );
    expect(bitbucket.getCommitUrl("acme-ws", "widgets", "abc")).toBe(
      "https://bitbucket.org/acme-ws/widgets/commits/abc",
    );
  });
});

// ============================================================================
// Clone URLs with reserved characters in the credentials (SI-373)
// ============================================================================

describe("clone URL credentials", () => {
  // Every character that would end the userinfo early or move the host if left raw.
  const RESERVED = fakeCredential("p@ss:w/rd", "?#%[] +&=");

  it.each([
    [
      "GitHub",
      () => new GitHubProvider().buildCloneUrl("acme", "widgets", { token: RESERVED }),
      "github.com",
      "/acme/widgets.git",
      RESERVED,
      "",
    ],
    [
      "GitLab",
      () => new GitLabProvider().buildCloneUrl("acme/tools", "widgets", { token: RESERVED }),
      "gitlab.com",
      "/acme/tools/widgets.git",
      "oauth2",
      RESERVED,
    ],
    [
      "Bitbucket (access token)",
      () => new BitbucketProvider().buildCloneUrl("acme-ws", "widgets", { token: RESERVED }),
      "bitbucket.org",
      "/acme-ws/widgets.git",
      "x-token-auth",
      RESERVED,
    ],
    [
      "Bitbucket (app password)",
      () =>
        new BitbucketProvider().buildCloneUrl("acme-ws", "widgets", {
          username: "build@er:x/y",
          password: RESERVED,
        }),
      "bitbucket.org",
      "/acme-ws/widgets.git",
      "build@er:x/y",
      RESERVED,
    ],
  ])(
    "%s keeps the host and path and round-trips the credentials",
    (_name, build, host, path, user, password) => {
      const url = new URL(build());
      expect(url.protocol).toBe("https:");
      expect(url.host).toBe(host);
      expect(url.pathname).toBe(path);
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
      expect(decodeURIComponent(url.username)).toBe(user);
      expect(decodeURIComponent(url.password)).toBe(password);
    },
  );
});

// ============================================================================
// resolveDefaultBranch across providers
// ============================================================================

describe("resolveDefaultBranch", () => {
  it.each([
    ["https://gitlab.com/acme/tools/widgets", { GITLAB_TOKEN: TOKEN }, gitlabMetadata, "develop"],
    [
      "https://bitbucket.org/acme-ws/widgets",
      { BITBUCKET_USERNAME: "builder", BITBUCKET_APP_PASSWORD: APP_PASSWORD },
      bitbucketMetadata,
      "master",
    ],
    ["https://github.com/acme/widgets", { GITHUB_TOKEN: TOKEN }, githubMetadata, "trunk"],
  ])("reads %s's default branch", async (url, env, metadata, branch) => {
    const fetchMock = stubFetch(() => json(metadata));
    const logger = makeLogger();
    await expect(resolveDefaultBranch(url, env, logger)).resolves.toBe(branch);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(loggedText(logger)).not.toContain(TOKEN);
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
  });

  it.each([401, 403, 404, 429])(
    "falls back to main on HTTP %i without logging the credential",
    async (status) => {
      stubFetch(() => new Response('{"message":"nope"}', { status }));
      const logger = makeLogger();
      await expect(
        resolveDefaultBranch("https://gitlab.com/acme/widgets", { GITLAB_TOKEN: TOKEN }, logger),
      ).resolves.toBe(FALLBACK_DEFAULT_BRANCH);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("provider lookup failed"),
        expect.objectContaining({
          provider: "gitlab",
          error: `GitLab API error: ${status} - {"message":"nope"}`,
        }),
      );
      expect(loggedText(logger)).not.toContain(TOKEN);
    },
  );

  it("falls back to main on malformed JSON", async () => {
    stubFetch(() => new Response("{not json", { status: 200 }));
    const logger = makeLogger();
    await expect(
      resolveDefaultBranch(
        "https://bitbucket.org/acme-ws/widgets",
        { BITBUCKET_TOKEN: TOKEN },
        logger,
      ),
    ).resolves.toBe("main");
    expect(loggedText(logger)).not.toContain(TOKEN);
  });

  it("falls back to main when a lookup throws, logging only the message", async () => {
    vi.spyOn(gitlabProvider, "getDefaultBranch").mockRejectedValue(new Error("boom"));
    const logger = makeLogger();
    await expect(
      resolveDefaultBranch("https://gitlab.com/acme/widgets", { GITLAB_TOKEN: TOKEN }, logger),
    ).resolves.toBe("main");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("threw"), {
      url: "https://gitlab.com/acme/widgets",
      provider: "gitlab",
      error: "boom",
    });
  });

  it("logs a non-Error throw as a string", async () => {
    vi.spyOn(bitbucketProvider, "getDefaultBranch").mockRejectedValue("boom");
    const logger = makeLogger();
    await resolveDefaultBranch("https://bitbucket.org/acme-ws/widgets", {}, logger);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: "boom" }),
    );
  });

  it("falls back to main when the provider answers with an empty branch", async () => {
    vi.spyOn(githubProvider, "getDefaultBranch").mockResolvedValue({ success: true, data: "" });
    await expect(
      resolveDefaultBranch("https://github.com/acme/widgets", {}, makeLogger()),
    ).resolves.toBe("main");
  });

  it("falls back to main for an unrecognised URL without a request", async () => {
    const fetchMock = stubFetch(() => json(githubMetadata));
    const logger = makeLogger();
    await expect(
      resolveDefaultBranch("https://example.com/acme/widgets", {}, logger),
    ).resolves.toBe("main");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("unrecognized"), {
      host: "example.com",
    });
  });

  it("logs only the host of an unrecognised URL, never its userinfo (SI-373)", async () => {
    stubFetch(() => json(githubMetadata));
    const logger = makeLogger();
    await expect(
      resolveDefaultBranch(
        `https://builder:${APP_PASSWORD}@git.example.com:8443/acme/widgets?x=1`,
        {},
        logger,
      ),
    ).resolves.toBe("main");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("unrecognized"), {
      host: "git.example.com:8443",
    });
    expect(loggedText(logger)).not.toContain(APP_PASSWORD);
    expect(loggedText(logger)).not.toContain("builder");
  });

  it("logs no host for a URL that doesn't parse", async () => {
    const logger = makeLogger();
    await resolveDefaultBranch(`${TOKEN}@not a url`, {}, logger);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("unrecognized"), {
      host: undefined,
    });
    expect(loggedText(logger)).not.toContain(TOKEN);
  });
});
