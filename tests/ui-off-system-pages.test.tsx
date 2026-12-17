/**
 * SI-27: the pages that looked like a different product, brought onto the
 * design system. The email sign-in pages share the sign-in page's shell; the
 * GitHub App setup page is three numbered steps; project settings shows words,
 * not enums, and no inline styles; the settings section tabs fold into "More"
 * instead of scrolling out of sight; the workspaces empty state shows its whole
 * command.
 */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { emailAuthRouter } from "../src/routes/email-auth";
import type { PushMirrorView } from "../src/routes/mirror";
import type { Env } from "../src/types";
import { SectionTabs } from "../src/ui/components/section-tabs";
import { GitHubAppSetupPage } from "../src/ui/pages/github-app-setup";
import { ProjectSettingsPage } from "../src/ui/pages/project-settings";
import { WorkspacesPage } from "../src/ui/pages/workspaces";
import { CSS } from "../src/ui/styles";

const user = { id: "u1", email: "d@example.com", username: "designer" };
const project = {
  name: "demo-app",
  namespace: "@designer",
  slug: "demo-app",
  createdAt: "2026-09-02T10:00:00.000Z",
};

/** A D1 stand-in whose one query (the magic-link peek) answers `payload`. */
function peekDb(payload: object | null) {
  return {
    prepare: () => ({
      bind: () => ({
        first: async () => (payload ? { payload: JSON.stringify(payload) } : null),
      }),
    }),
  };
}

async function page(path: string, env: Partial<Record<keyof Env, unknown>> = {}) {
  const res = await emailAuthRouter.request(path, {}, env as unknown as Env);
  expect(res.status).toBe(200);
  return res.text();
}

/** What every page in the shared auth shell carries. */
function expectAuthShell(html: string): void {
  expect(html).toContain('<body class="auth-shell">');
  expect(html).toMatch(/<link rel="stylesheet" href="\/ui\.css\?v=[0-9a-f]+"/);
  expect(html).toContain('class="auth-shell-card"');
  expect(html).toContain('class="nav-brand"');
  // The AGPL source offer, in the shared footer rather than an inline copy.
  expect(html).toContain('<footer class="site-footer">');
  expect(html).not.toContain("style=");
  expect(html).not.toContain("<style");
}

describe("email sign-in pages in the auth shell", () => {
  it("renders reconnect on the system, with the state first", async () => {
    const html = await page("/reconnect?signed=up");
    expectAuthShell(html);
    expect(html).toContain("<title>Reconnect your editor · Stratum</title>");
    expect(html).toContain('<p class="auth-shell-status">You&#39;re signed up.</p>');
    expect(html).toContain('<h1 class="auth-shell-title">Reconnect your editor</h1>');
    expect(html).toContain('href="/"');
  });

  it("says signed in, not signed up, for a returning account", async () => {
    const html = await page("/reconnect");
    expect(html).toContain("You&#39;re signed in.");
    expect(html).not.toContain("signed up");
  });

  it("renders the sign-in confirmation on the system, posting the same token", async () => {
    const html = await page("/verify?token=abc123", { DB: peekDb(null) });
    expectAuthShell(html);
    expect(html).toContain("Complete your sign-in");
    expect(html).toContain('action="/auth/email/verify"');
    expect(html).toContain('<input type="hidden" name="token" value="abc123"/>');
    expect(html).toContain('class="btn btn-primary auth-shell-submit"');
  });

  it("escapes the token it echoes into the form", async () => {
    const html = await page(`/verify?token=${encodeURIComponent('"><script>x</script>')}`, {
      DB: peekDb(null),
    });
    expect(html).not.toContain("<script>x");
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("renders the agent-signup approval on the system, with its code field and consent box", async () => {
    const html = await page("/verify?token=abc123&error=wrong_code", {
      DB: peekDb({ intent: "agent-signup", email: "a@example.com" }),
      TELEMETRY_CONSENT_AT_SIGNUP: "true",
    });
    expectAuthShell(html);
    expect(html).toContain("Approve your new Stratum account");
    expect(html).toContain('name="userCode"');
    expect(html).toContain('<label for="userCode">Code from your agent</label>');
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/<input[^>]*name="telemetryConsent"[^>]*>/);
    expect(html).toContain('name="token" value="abc123"');
    // No letter-spaced code field (DESIGN.md: no letter-spacing).
    expect(html).not.toContain("letter-spacing");
  });
});

describe("GitHub App setup", () => {
  const base = {
    user,
    hasGitHubIdentity: true,
    linkingConfigured: true,
    linkTargets: [{ value: "", label: "@designer (personal)" }],
    returnPath: "/github/app/setup",
  };

  it("is three numbered steps with a Learn more link to the docs", () => {
    const html = renderToString(<GitHubAppSetupPage {...base} installations={[]} />);
    expect(html.split('<li class="setup-step">').length - 1).toBe(3);
    expect(html).toContain(
      'href="https://docs.usestratum.dev/reference/endpoints/#github-app-installations"',
    );
    expect(html).toContain(">Learn more<");
    // The long explanation is still there, folded away.
    expect(html).toContain("<summary>How linking is checked</summary>");
    expect(html).not.toContain("style=");
  });

  it("marks a connected GitHub account done, and asks for one otherwise", () => {
    expect(renderToString(<GitHubAppSetupPage {...base} installations={[]} />)).toContain(">Done<");
    const signedOut = renderToString(
      <GitHubAppSetupPage {...base} hasGitHubIdentity={false} installations={[]} />,
    );
    expect(signedOut).not.toContain(">Done<");
    expect(signedOut).toContain("/auth/github?next=%2Fgithub%2Fapp%2Fsetup");
    expect(signedOut).not.toContain('action="/github/app/authorize"');
  });

  it("names account types in words and labels its picker visibly", () => {
    const html = renderToString(
      <GitHubAppSetupPage
        {...base}
        installations={[
          {
            installationId: 5,
            accountLogin: "designer",
            accountType: "User",
            suspended: true,
            canLink: true,
            canUnlink: false,
          },
        ]}
      />,
    );
    expect(html).toContain("Personal account");
    expect(html).toContain("suspended on GitHub");
    expect(html).not.toMatch(/>\s*\(?User\)?\s*</);
    expect(html).toContain('<label for="link-target-5">Link to</label>');
    expect(html).toContain('id="link-target-5"');
  });
});

describe("project settings", () => {
  const mirror = (over: Partial<PushMirrorView> = {}): PushMirrorView => ({
    repo: "designer/demo-app",
    url: "https://github.com/designer/demo-app",
    enabled: true,
    state: "retrying",
    pending: true,
    lastPushedSha: "8c1f4e2a77b04c1e9a550d1e2f3a4b5c6d7e8f90",
    lastPushedAt: "2026-12-01T10:00:00.000Z",
    lastAttemptAt: "2026-12-01T11:00:00.000Z",
    lastError: "GitHub answered 403",
    nextAttemptAt: "2026-12-01T11:10:00.000Z",
    attempts: 2,
    acceptPullRequests: true,
    requireContributorAgreement: false,
    autoImportDependencyUpdates: false,
    ...over,
  });

  const render = (current: PushMirrorView | null) =>
    renderToString(
      <ProjectSettingsPage
        project={project}
        isOwner={true}
        user={user}
        canManageSecrets={true}
        secrets={[
          {
            name: "VERCEL_TOKEN",
            createdBy: "u1",
            updatedBy: "u1",
            createdAt: "2026-09-01T10:00:00.000Z",
            updatedAt: "2026-09-02T10:00:00.000Z",
          },
        ]}
        mirror={{ current, defaultBranch: "main" }}
        resync={{ source: { kind: "mirror", repo: "designer/demo-app" }, defaultBranch: "main" }}
      />,
    );

  it("has no inline styles", () => {
    expect(render(mirror())).not.toContain("style=");
  });

  it("shows no raw enum: the webhook event, the mirror state and the visibility are words", () => {
    const html = render(mirror());
    expect(html).not.toContain("pull_request");
    expect(html).toContain("Pull request webhook event");
    expect(html).toContain('<span class="badge badge-warning">Retrying</span>');
    expect(html).not.toMatch(/>retrying</);
    expect(html).toContain("<dd>Private</dd>");
  });

  it("names every mirror state, and a disabled mirror as disabled", () => {
    const states: Array<[PushMirrorView["state"], string]> = [
      ["idle", "Idle"],
      ["pushing", "Pushing"],
      ["ok", "Up to date"],
      ["retrying", "Retrying"],
      ["failed", "Failed"],
      ["diverged", "Diverged"],
    ];
    for (const [state, label] of states) {
      expect(render(mirror({ state }))).toContain(`>${label}</span>`);
    }
    expect(render(mirror({ enabled: false, state: "ok" }))).toContain(">Disabled</span>");
  });

  it("formats every date with the shared formatter, inside <time>", () => {
    const html = render(mirror());
    expect(html).toContain('<time datetime="2026-09-02T10:00:00.000Z"');
    expect(html).toContain(">Sep 2, 2026</time>");
    expect(html).toContain(
      '<time datetime="2026-12-01T11:10:00.000Z">Dec 1, 2026, 11:10 UTC</time>',
    );
    // No locale-dependent "12/1/2026, 11:10:00 AM".
    expect(html).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}/);
  });

  it("labels each mirror and resync field with a visible label tied to its control", () => {
    const html = render(null);
    expect(html).toContain('<label for="mirror-repo">GitHub repository</label>');
    expect(html).toContain('<label for="resync-confirm">Confirm repository</label>');
    expect(html).toContain("Set up mirror");
  });

  it("offers automatic import of dependency updates as a plain checkbox, ticked when on", () => {
    const off = render(mirror());
    expect(off).toContain('name="autoImportDependencyUpdates"');
    expect(off).toContain("Import dependency updates automatically");
    expect(off).not.toMatch(/name="autoImportDependencyUpdates"[^>]*checked/);
    const on = render(mirror({ autoImportDependencyUpdates: true }));
    expect(on).toMatch(/name="autoImportDependencyUpdates"[^>]*checked/);
  });
});

describe("settings section tabs", () => {
  const tabs = [
    ["account", "Account"],
    ["privacy", "Privacy"],
    ["tokens", "API tokens"],
    ["connections", "Connected apps"],
    ["agents", "Agents"],
  ].map(([key, label]) => ({ key: key as string, label: label as string, href: `#${key}` }));

  it("renders every tab in the row and again in a More menu, with no script", () => {
    const html = renderToString(<SectionTabs label="Settings sections" tabs={tabs} />);
    expect(html).toContain('<nav class="section-tabs" aria-label="Settings sections">');
    for (const tab of tabs) {
      expect(html.split(`href="${tab.href}"`).length - 1).toBe(2);
    }
    expect(html).toMatch(/<details class="section-tabs-more"><summary class="section-tab">More/);
    expect(html).not.toContain("<script");
  });

  it("folds the overflow into More on phones instead of an invisible scroller", () => {
    expect(CSS).toContain(".section-tabs-row > li:nth-child(n + 5) { display: none; }");
    expect(CSS).toContain(".section-tabs-panel > li:nth-child(-n + 4) { display: none; }");
    const rule = CSS.slice(CSS.indexOf(".section-tabs {"));
    expect(rule.slice(0, rule.indexOf("}"))).not.toContain("overflow");
    expect(CSS).not.toContain(".section-nav");
  });
});

describe("workspaces", () => {
  it("shows the whole CLI command in its own box, selectable in one click", () => {
    const html = renderToString(
      <WorkspacesPage project={project} workspaces={[]} canWrite={true} user={user} />,
    );
    expect(html).toContain(
      '<pre class="cli-command">stratum workspace create @designer/demo-app</pre>',
    );
    const rule = CSS.slice(CSS.indexOf(".cli-command {"));
    const body = rule.slice(0, rule.indexOf("}"));
    expect(body).toContain("user-select: all");
    expect(body).toContain("white-space: pre-wrap");
    expect(html).toContain('href="https://docs.usestratum.dev/guides/cli/"');
  });

  it("dates each workspace with the shared formatter", () => {
    const html = renderToString(
      <WorkspacesPage
        project={project}
        workspaces={[{ name: "fix-footer", createdAt: "2026-01-05T09:00:00.000Z" }]}
        canWrite={true}
        user={user}
      />,
    );
    expect(html).toContain('<time datetime="2026-01-05T09:00:00.000Z"');
    expect(html).toContain(">Jan 5, 2026</time>");
  });
});
