/**
 * SI-18: what a first-time visitor sees. The signed-out home says what Stratum
 * is and links the public project when the instance has it; the error page's
 * action follows who is looking; an empty dashboard offers one next step; the
 * sign-in page draws its "or" rule from the shared stylesheet; and the footer
 * shares the content column's edge.
 */
import { Hono } from "hono";
import type { Child } from "hono/jsx";
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { loginRouter } from "../src/routes/login";
import type { Env } from "../src/types";
import { ErrorPage } from "../src/ui/pages/error";
import { HomePage, PUBLIC_PROJECT } from "../src/ui/pages/home";
import { CSS } from "../src/ui/styles";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

const user = { id: "u1", email: "d@example.com", username: "designer" };
const HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

function render(node: Child): string {
  return renderToString(node);
}

/** The primary buttons on a page, by their label. */
function primaries(html: string): string[] {
  return [...html.matchAll(/class="btn btn-primary[^"]*"[^>]*>\s*([^<]+?)\s*</g)].map(
    (m) => m[1] ?? "",
  );
}

function kvWith(entries: Record<string, unknown>): KVNamespace {
  const store = new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function showcase(visibility: "public" | "private") {
  return {
    id: "p1",
    name: "stratum",
    slug: PUBLIC_PROJECT.slug,
    namespace: PUBLIC_PROJECT.namespace,
    ownerId: "o1",
    ownerType: "org",
    remote: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility,
  };
}

async function home(state: KVNamespace): Promise<string> {
  const env = { ARTIFACTS: {}, STATE: state, DB: {} } as unknown as Env;
  const res = await app.fetch(
    new Request("http://localhost/", { headers: { Accept: HTML_ACCEPT } }),
    env,
  );
  expect(res.status).toBe(200);
  return res.text();
}

describe("the signed-out home (SI-18)", () => {
  it("says what Stratum is and offers sign-in, not an empty dashboard", () => {
    const html = render(<HomePage projects={[]} user={null} />);
    expect(html).toContain("<title>Welcome · Stratum</title>");
    expect(html).toMatch(/<h1[^>]*>\s*Welcome to Stratum\s*<\/h1>/);
    expect(html).toContain("a code forge for teams whose code is written by agents");
    expect(html).not.toContain("Dashboard");
    expect(primaries(html)).toEqual(["Sign in"]);
  });

  it("links the public project when the route passes it", () => {
    const html = render(<HomePage projects={[]} user={null} publicProject={PUBLIC_PROJECT} />);
    expect(html).toMatch(/href="\/@stratum\/stratum"[^>]*>\s*Browse @stratum\/stratum\s*</);
    const without = render(<HomePage projects={[]} user={null} />);
    expect(without).not.toContain('href="/@stratum/stratum"');
  });

  it("passes the public project only when the instance has it and it is public", async () => {
    const key = `project:${PUBLIC_PROJECT.namespace}:${PUBLIC_PROJECT.slug}`;
    const withPublic = await home(kvWith({ [key]: showcase("public") }));
    expect(withPublic).toContain('href="/@stratum/stratum"');
    expect(withPublic).toContain("Welcome to Stratum");

    expect(await home(kvWith({ [key]: showcase("private") }))).not.toContain(
      'href="/@stratum/stratum"',
    );
    const selfHosted = await home(kvWith({}));
    expect(selfHosted).not.toContain('href="/@stratum/stratum"');
    expect(selfHosted).toContain("Welcome to Stratum");
  });
});

describe("the empty dashboard (SI-18)", () => {
  const html = render(<HomePage projects={[]} user={user} />);

  it("says what to do next in one line, with one primary action", () => {
    expect(html).toContain(
      "<p>No projects yet. Import a repository from GitHub or start a blank one.</p>",
    );
    expect(primaries(html)).toEqual(["Create a project"]);
    expect(html).toMatch(/href="\/new" class="btn btn-primary">\s*Create a project\s*</);
  });

  it("keeps the header's New project button once there are projects", () => {
    const listed = render(
      <HomePage
        projects={[
          {
            name: "api",
            namespace: "@designer",
            slug: "api",
            remote: "",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ]}
        user={user}
      />,
    );
    expect(primaries(listed)).toEqual(["New project"]);
  });
});

describe("the empty dashboard's team setup steps (SI-270)", () => {
  /** Each step's title, in order, with whether it says Done. */
  function steps(html: string): Array<[string, boolean]> {
    return [
      ...html.matchAll(/<h3 class="setup-step-title">([^<]*)(<span[^>]*>Done<\/span>)?/g),
    ].map((m) => [(m[1] ?? "").trim(), m[2] !== undefined]);
  }

  it("lists the four steps in order, each with its link", () => {
    const html = render(<HomePage projects={[]} user={user} />);
    expect(html).toMatch(/<h2 id="dashboard-setup-title"[^>]*>\s*Set up your team\s*<\/h2>/);
    expect(steps(html)).toEqual([
      ["Create an organization for your team", false],
      ["Install the Stratum GitHub App", false],
      ["Import a repository", false],
      ["Connect your coding agent", false],
    ]);
    expect(html).toMatch(/href="\/settings#organizations">Create an organization</);
    expect(html).toMatch(/href="\/github\/app\/setup">Set up the GitHub App</);
    expect(html).toMatch(/href="\/new">Import a repository</);
    expect(html).toMatch(/href="\/settings#connect-agent">Connect your agent</);
    expect(html).toContain('href="https://docs.usestratum.dev/guides/quick-start/"');
  });

  it("keeps Create a project as the one primary action", () => {
    expect(primaries(render(<HomePage projects={[]} user={user} />))).toEqual(["Create a project"]);
  });

  const none = {
    inOrg: false,
    hasInstallation: false,
    hasProject: false,
    hasAgentConnection: false,
  };
  it.each([
    ["in an organization", { ...none, inOrg: true }, 0],
    ["with a linked installation", { ...none, hasInstallation: true }, 1],
    ["with a project", { ...none, hasProject: true }, 2],
    ["with an MCP connection or agent token (SI-286)", { ...none, hasAgentConnection: true }, 3],
  ])("marks only the matching step done for a person %s", (_label, setup, doneIndex) => {
    const html = render(<HomePage projects={[]} user={user} setup={setup} />);
    expect(steps(html).map(([, done]) => done)).toEqual([0, 1, 2, 3].map((i) => i === doneIndex));
  });

  it("marks every step done when all four are", () => {
    const html = render(
      <HomePage
        projects={[]}
        user={user}
        setup={{ inOrg: true, hasInstallation: true, hasProject: true, hasAgentConnection: true }}
      />,
    );
    expect(steps(html).every(([, done]) => done)).toBe(true);
  });

  it("is not shown once there are projects, nor to a signed-out visitor", () => {
    const listed = render(
      <HomePage
        projects={[
          { name: "api", namespace: "@designer", slug: "api", remote: "", createdAt: "2026-12-01" },
        ]}
        user={user}
      />,
    );
    expect(listed).not.toContain("Set up your team");
    expect(render(<HomePage projects={[]} user={null} />)).not.toContain("Set up your team");
  });

  it("styles the steps with the shared setup list and tokens only", () => {
    expect(CSS).toContain(".dashboard-setup { max-width: var(--prose-max); margin: 0 auto; }");
    expect(CSS).toContain(".setup-steps {");
  });
});

describe("the error page's action follows who is looking (SI-18)", () => {
  it("offers sign-in first to a signed-out visitor", () => {
    const html = render(<ErrorPage status={404} user={null} />);
    expect(primaries(html)).toEqual(["Sign in"]);
    expect(html).toMatch(/class="btn btn-secondary" href="\/">\s*Go to home page\s*</);
    expect(html).not.toContain("Go to dashboard");
  });

  it("offers the dashboard to a signed-in user, and no sign-in", () => {
    const html = render(<ErrorPage status={404} user={user} />);
    expect(primaries(html)).toEqual(["Go to dashboard"]);
    expect(html).not.toContain('href="/auth/login"');
  });

  it("offers both when it cannot tell (a 500 never looks the user up)", () => {
    const html = render(<ErrorPage status={500} />);
    expect(primaries(html)).toEqual(["Go to dashboard"]);
    expect(html).toMatch(/class="btn btn-secondary" href="\/auth\/login">\s*Sign in\s*</);
  });

  it("serves the signed-out 404 with sign-in as its action", async () => {
    const res = await app.fetch(
      new Request("http://localhost/no/such/page", { headers: { Accept: HTML_ACCEPT } }),
      { ARTIFACTS: {}, STATE: kvWith({}), DB: {} } as unknown as Env,
    );
    expect(res.status).toBe(404);
    expect(primaries(await res.text())).toEqual(["Sign in"]);
  });
});

describe("the sign-in page (SI-18)", () => {
  const router = new Hono<{ Bindings: Env }>();
  router.route("/auth/login", loginRouter);

  it("uses the auth shell and the shared stylesheet, with no page-level <style>", async () => {
    const html = await (await router.request("/auth/login", {}, {} as Env)).text();
    expect(html).toContain('<body class="auth-shell">');
    expect(html).not.toContain("<style");
    expect(html).not.toMatch(/style="/);
    expect(primaries(html)).toEqual(["Sign in"]);
    expect(html).toContain('<p class="auth-shell-divider">or</p>');
  });

  it("draws the divider's rules in the stylesheet, where the quotes survive", () => {
    // In a JSX <style> child, `content: ""` was escaped to `&quot;&quot;`, so
    // the rules never drew and "or" sat at the left of the card.
    expect(CSS).toMatch(
      /\.auth-shell-divider::before,\s*\.auth-shell-divider::after \{ content: ""; flex: 1;/,
    );
  });
});

describe("the footer shares the content column (SI-18)", () => {
  it("uses the main column's width and gutter, so both start on one edge", () => {
    expect(CSS).toMatch(
      /\.main \{\s*max-width: var\(--content-max\);\s*margin: 0 auto;\s*padding: var\(--space-8\) var\(--page-gutter\);/,
    );
    expect(CSS).toContain(
      "width: min(calc(100% - 2 * var(--page-gutter)), calc(var(--content-max) - 2 * var(--page-gutter)));",
    );
  });

  it("narrows the gutter to 16px on phones (SI-74, DESIGN.md › Layout)", () => {
    expect(CSS).toContain("--page-gutter: var(--space-6);");
    expect(CSS).toMatch(
      /@media \(max-width: 640px\) \{\s*\/\*[^*]*\*\/\s*:root \{ --page-gutter: var\(--space-4\); \}/,
    );
  });

  it("keeps the text-wrap rules on headings and paragraphs", () => {
    expect(CSS).toContain("h1, h2, h3, h4 { text-wrap: balance; }");
    expect(CSS).toContain("p, li, dd { text-wrap: pretty; }");
  });
});
