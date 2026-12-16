import type { KVNamespace } from "@cloudflare/workers-types";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/utils/logger";

vi.mock("../src/github/repo-authorization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/github/repo-authorization")>();
  return { ...actual, authorizeForRepo: vi.fn(), allowlistAdmits: vi.fn() };
});

import { appCoverage, getAppInstallUrl } from "../src/github/app-auth";
import { allowlistAdmits, authorizeForRepo } from "../src/github/repo-authorization";
import { GitHubAppSetupPage } from "../src/ui/pages/github-app-setup";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

function kv(initial: Record<string, string> = {}): KVNamespace {
  const store = new Map(Object.entries(initial));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async () => {}),
  } as unknown as KVNamespace;
}

const pageProps = {
  user: { id: "usr_1", email: "ada@example.com", username: "ada" },
  hasGitHubIdentity: false,
  linkingConfigured: true,
  installations: [],
  linkTargets: [],
  returnPath: "/github/app/setup",
};

/** Step titles in order, with their numbers. */
const steps = (html: string) =>
  [...html.matchAll(/setup-step-num"[^>]*>(\d+)<\/span>[\s\S]*?setup-step-title">([^<]+)/g)].map(
    (m) => `${m[1]} ${m[2]?.trim()}`,
  );

describe("GitHub App setup page: install link (SI-227)", () => {
  it("puts an install step first, linking GitHub's install page for the App", () => {
    const html = renderToString(
      <GitHubAppSetupPage
        {...pageProps}
        installUrl="https://github.com/apps/stratum-eng/installations/new"
      />,
    );
    expect(html).toContain('href="https://github.com/apps/stratum-eng/installations/new"');
    expect(html).toContain("Install on GitHub");
    expect(steps(html)).toEqual([
      "1 Install the Stratum GitHub App",
      "2 Connect your GitHub account",
      "3 Confirm what you manage on GitHub",
      "4 Link an installation",
    ]);
    expect(html).toContain("once GitHub confirms them in step 3");
  });

  it("hides the install step when no install link is known", () => {
    const html = renderToString(<GitHubAppSetupPage {...pageProps} />);
    expect(html).not.toContain("Install on GitHub");
    expect(html).not.toContain("github.com/apps/");
    expect(steps(html)).toEqual([
      "1 Connect your GitHub account",
      "2 Confirm what you manage on GitHub",
      "3 Link an installation",
    ]);
    expect(html).toContain("once GitHub confirms them in step 2");
  });
});

describe("getAppInstallUrl", () => {
  it("builds the link from GITHUB_APP_SLUG", async () => {
    const env = { STATE: kv(), GITHUB_APP_SLUG: "stratum-eng" };
    expect(await getAppInstallUrl(env, logger)).toBe(
      "https://github.com/apps/stratum-eng/installations/new",
    );
    expect(env.STATE.get).not.toHaveBeenCalled();
  });

  it("ignores a GITHUB_APP_SLUG that isn't a slug, rather than putting it in a link", async () => {
    for (const bad of ["evil.com/x", "a b", "-lead", "../../x", "x?y=1"]) {
      expect(await getAppInstallUrl({ STATE: kv(), GITHUB_APP_SLUG: bad }, logger)).toBeUndefined();
    }
  });

  it("is undefined with no slug and no App credentials", async () => {
    expect(await getAppInstallUrl({ STATE: kv() }, logger)).toBeUndefined();
  });

  it("falls back to the App's own login when the var is unset", async () => {
    const env = {
      STATE: kv({ "github-app:bot-login": "stratum-staging[bot]" }),
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "unused: the login is cached",
    };
    expect(await getAppInstallUrl(env, logger)).toBe(
      "https://github.com/apps/stratum-staging/installations/new",
    );
  });
});

describe("appCoverage", () => {
  const app = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "unused: installs are cached" };
  const principal = { type: "user" as const, id: "usr_1" };
  const db = {} as never;

  beforeEach(() => {
    vi.mocked(authorizeForRepo).mockReset();
    vi.mocked(allowlistAdmits).mockReset().mockResolvedValue(false);
  });

  it("is unknown when the App isn't configured", async () => {
    expect(await appCoverage({ STATE: kv(), DB: db }, "acme", "api", principal, logger)).toBe(
      "unknown",
    );
  });

  it("is covered when an installation on the repo is linked to the owner", async () => {
    vi.mocked(authorizeForRepo).mockResolvedValue({ allowed: true, reason: "linked" } as never);
    const env = { ...app, DB: db, STATE: kv({ "github_installation:acme/api": "42" }) };
    expect(await appCoverage(env, "acme", "api", principal, logger)).toBe("covered");
    expect(authorizeForRepo).toHaveBeenCalledWith(env, "acme", principal, 42, logger);
  });

  it("is not covered when the installation isn't linked to the owner", async () => {
    vi.mocked(authorizeForRepo).mockResolvedValue({
      allowed: false,
      reason: "not_linked",
    } as never);
    const env = { ...app, DB: db, STATE: kv({ "github_installation:acme/api": "42" }) };
    expect(await appCoverage(env, "acme", "api", principal, logger)).toBe("not_covered");
  });

  it("is not covered when the App isn't installed on the repo", async () => {
    const env = { ...app, DB: db, STATE: kv({ "github_installation:acme/api": "none" }) };
    expect(await appCoverage(env, "acme", "api", principal, logger)).toBe("not_covered");
    expect(authorizeForRepo).not.toHaveBeenCalled();
  });

  it("is covered by an operator binding when the PAT is set", async () => {
    vi.mocked(allowlistAdmits).mockResolvedValue(true);
    const env = {
      ...app,
      DB: db,
      GITHUB_TOKEN: "pat",
      STATE: kv({ "github_installation:acme/api": "none" }),
    };
    expect(await appCoverage(env, "acme", "api", principal, logger)).toBe("covered");
  });
});
