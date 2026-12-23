/** @jsxImportSource hono/jsx */
import { Hono } from "hono";
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { loginRouter } from "../src/routes/login";
import { signupRouter } from "../src/routes/signup";
import type { Env } from "../src/types";
import { HomePage } from "../src/ui/pages/home";
import { NewIssuePage } from "../src/ui/pages/issues";
import { NewProjectPage } from "../src/ui/pages/new-project";
import { SyncPage } from "../src/ui/pages/sync";
import { CSS } from "../src/ui/styles";

// SI-28: sentence case everywhere, one date format, and a form's Cancel beside
// its submit rather than up in the page header.

const project = { name: "demo-app", namespace: "@alice", slug: "demo-app", visibility: "public" };
const user = { id: "u1", email: "alice@example.com", username: "alice" };

/** A locale date like "12/5/2026" or "12/5/2026, 7:13:42 PM": the format SI-28 removed. */
const LOCALE_DATE = /\b\d{1,2}\/\d{1,2}\/\d{4}\b/;
const SECONDS = /\d{1,2}:\d{2}:\d{2}/;

const syncStatus = {
  namespace: "@alice",
  slug: "demo-app",
  sourceUrl: "https://github.com/acme/demo-app",
  sourceBranch: "main",
  lastSyncedAt: "2026-01-02T03:04:05.000Z",
  lastSyncStatus: "success" as const,
  hasUpdates: false,
  autoSyncEnabled: false,
  lastCheckedAt: "2026-01-03T10:20:30.000Z",
};

function renderSync(overrides: Partial<typeof syncStatus> & Record<string, unknown> = {}): string {
  return renderToString(
    <SyncPage
      project={project}
      canChangeSettings
      syncStatus={{ ...syncStatus, ...overrides }}
      syncHistory={[
        {
          id: 1,
          startedAt: "2026-01-02T03:04:05.000Z",
          completedAt: "2026-01-02T03:04:41.000Z",
          status: "success",
          commitsSynced: 3,
        },
        { id: 2, startedAt: "2026-01-01T00:00:00.000Z", status: "failed", commitsSynced: 0 },
      ]}
      user={user}
      nonce="n"
    />,
  );
}

/** The `<form>` element whose `action` is `action`, with everything inside it. */
function formWithAction(html: string, action: string): string {
  const start = html.indexOf(`action="${action}"`);
  expect(start, `no form posting to ${action}`).toBeGreaterThan(-1);
  const end = html.indexOf("</form>", start);
  return html.slice(start, end);
}

describe("sync page", () => {
  it("uses sentence case for its headings, labels and buttons", () => {
    const html = renderSync();
    for (const copy of [
      "Up to date",
      "Check for updates",
      "Source repository",
      "Latest commit",
      "Last checked",
      "Auto-sync settings",
      "Save settings",
      "Sync history",
    ]) {
      expect(html).toContain(copy);
    }
    for (const old of [
      "Up to Date",
      "Check for Updates",
      "Source Repository",
      "Latest Commit",
      "Auto-Sync Settings",
      "Save Settings",
      "Sync History",
    ]) {
      expect(html).not.toContain(old);
    }
  });

  it("says a missing latest commit is not synced yet, not N/A", () => {
    const html = renderSync();
    expect(html).toContain("Not synced yet");
    expect(html).not.toContain("N/A");
    expect(renderSync({ latestCommit: "0123456789abcdef" })).toContain("<code>0123456</code>");
  });

  it("says an idle project that never synced is not synced yet, once", () => {
    const html = renderSync({ lastSyncedAt: undefined, lastSyncStatus: "idle" } as never);
    expect(html).toContain("<h2>Not synced yet</h2>");
    expect(html).not.toContain("Never synced");
    expect(html).not.toContain("Not Synced");
  });

  it("dates everything in the shared format, never the locale's, never seconds", () => {
    const html = renderSync();
    // Attributes carry the machine-readable time, seconds and all; what is read is the text.
    const text = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]*>/g, " ");
    expect(text).not.toMatch(LOCALE_DATE);
    expect(text).not.toMatch(SECONDS);
    expect(html).toContain(
      '<time datetime="2026-01-02T03:04:05.000Z" title="Jan 2, 2026, 03:04 UTC">Jan 2, 2026</time>',
    );
    expect(html).toContain(
      '<time datetime="2026-01-03T10:20:30.000Z" title="Jan 3, 2026, 10:20 UTC">Jan 3, 2026</time>',
    );
  });

  it("labels each sync run's status in words, not the stored enum", () => {
    const html = renderSync();
    expect(html).toMatch(/badge-success">\s*Succeeded\s*</);
    expect(html).toMatch(/badge-failed">\s*Failed\s*</);
  });

  it("says when syncs run instead of offering a frequency nothing reads (SI-380)", () => {
    const html = renderSync({ autoSyncEnabled: true, syncFrequency: 15 });
    expect(html).toContain(
      "Pushes sync as they happen. Stratum also checks hourly for a missed push, and runs a full sync daily at 06:00 UTC.",
    );
    for (const gone of [
      'id="syncFrequency"',
      'name="syncFrequency"',
      "Sync frequency",
      "Every 5 minutes",
      "Every 15 minutes",
      "Every 30 minutes",
      "Every hour",
      "syncFrequency",
    ]) {
      expect(html).not.toContain(gone);
    }
  });
});

describe("new issue page", () => {
  const html = renderToString(<NewIssuePage project={project} user={user} />);
  const form = formWithAction(html, "/api/projects/@alice/demo-app/issues");

  it("puts Cancel in the form's action row, beside Open issue", () => {
    expect(form).toContain('class="form-actions"');
    expect(form).toMatch(/Open issue[\s\S]*href="\/@alice\/demo-app\/issues"[^>]*>\s*Cancel/);
  });

  it("no longer puts Cancel in the project header", () => {
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).not.toContain("Cancel");
    expect(html.match(/>\s*Cancel\s*</g)).toHaveLength(1);
  });

  it("keeps one primary button, with Cancel as the secondary", () => {
    expect(form.match(/btn-primary/g)).toHaveLength(1);
    expect(form).toMatch(/class="btn btn-secondary"[^>]*>\s*Cancel/);
  });
});

describe("new project page", () => {
  const html = renderToString(<NewProjectPage user={user} nonce="n" />);

  it("titles the page in sentence case", () => {
    expect(html).toContain("<title>New project · Stratum</title>");
    expect(html).not.toContain("New Project");
  });

  it("puts Cancel beside Create project, not in the page header", () => {
    const form = formWithAction(html, "/api/projects");
    expect(form).toMatch(/form-actions[\s\S]*Create project[\s\S]*href="\/"[^>]*>\s*Cancel/);
    const header = html.slice(html.indexOf('class="page-header"'), html.indexOf("</h1>") + 20);
    expect(header).not.toContain("Cancel");
  });
});

describe("dashboard", () => {
  const html = renderToString(
    <HomePage
      projects={[
        {
          name: "demo-app",
          namespace: "@alice",
          slug: "demo-app",
          remote: "",
          createdAt: "2026-01-02T03:04:05.000Z",
          visibility: "public",
        },
      ]}
      user={user}
    />,
  );

  it("labels the new-project button in sentence case", () => {
    expect(html).toMatch(/btn-primary" href="\/new">\s*New project\s*</);
    expect(html).not.toContain("New Project");
  });

  it("dates each project in the shared format", () => {
    expect(html).toContain(
      'Created <time datetime="2026-01-02T03:04:05.000Z" title="Jan 2, 2026, 03:04 UTC">Jan 2, 2026</time>',
    );
    expect(html).not.toMatch(LOCALE_DATE);
  });

  it("writes the visibility badge in sentence case", () => {
    expect(html).toContain('<span class="badge badge-public">Public</span>');
  });

  it("writes the nav in sentence case; only the wordmark is lowercase", () => {
    expect(html).toMatch(/data-ph="nav-new-project"[^>]*>\s*New project\s*</);
    expect(html).toMatch(/data-ph="nav-logout">\s*Log out\s*</);
    expect(html).toContain('<span class="nav-menu-open">Menu</span>');
    expect(html).toMatch(/class="nav-brand"[^>]*>\s*stratum\s*</);
  });
});

describe("sign-in and sign-up pages", () => {
  const app = new Hono<{ Bindings: Env }>();
  app.route("/auth/login", loginRouter);
  app.route("/auth/signup", signupRouter);
  const env = {} as Env;

  it("title and label the sign-in page in sentence case", async () => {
    const html = await (await app.request("/auth/login", {}, env)).text();
    expect(html).toContain("<title>Sign in · Stratum</title>");
    expect(html).toMatch(/type="submit" class="btn btn-primary auth-shell-submit">\s*Sign in\s*</);
    expect(html).not.toContain("Sign In");
    const sent = await (await app.request("/auth/login?success=login_link_sent", {}, env)).text();
    expect(sent).toMatch(/>\s*Back to home\s*</);
  });

  it("title and label the sign-up page in sentence case, without exclamation marks", async () => {
    const html = await (await app.request("/auth/signup", {}, env)).text();
    expect(html).toContain("<title>Create account · Stratum</title>");
    expect(html).toMatch(/id="submitBtn">\s*Create account\s*</);
    expect(html).not.toContain("Create Account");
    const sent = await (await app.request("/auth/signup?success=email_sent", {}, env)).text();
    expect(sent).toContain('<h1 class="auth-shell-title">Check your email</h1>');
    expect(sent).not.toContain("Almost there");
    expect(sent).not.toMatch(/class="auth-shell-(title|lead)">[^<]*!/);
  });
});

describe("stylesheet", () => {
  it("sets meta labels in sentence case: no uppercase transform, no letter-spacing", () => {
    const rule = CSS.slice(CSS.indexOf(".info-item label {"));
    const body = rule.slice(0, rule.indexOf("}"));
    expect(body).not.toContain("text-transform");
    expect(body).not.toContain("letter-spacing");
  });
});
