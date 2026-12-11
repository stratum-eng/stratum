/**
 * SI-23: a person following a link or submitting a form never lands on a raw
 * JSON body or an unstyled page. Each describe walks one failure path the
 * issue found, through the real routers: the SSO button and its fallback page,
 * `/auth/sessions` in a browser, the new-project form's refusals, the
 * branded 500 for a UI form post, and the page-navigation net in
 * `htmlErrorPagesMiddleware`. API callers keep their JSON in every case.
 */
import { Hono } from "hono";
import { renderToString } from "hono/jsx/dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/storage/git-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage/git-ops")>()),
  initAndPush: vi.fn(async () => ({ success: true, data: "c0ffee" })),
}));

import { htmlErrorPagesMiddleware } from "../src/middleware/html-errors";
import { NEW_PROJECT_FORM_PATHS, newProjectFormFallback } from "../src/routes/form-pages";
import { loginRouter } from "../src/routes/login";
import { projectsRouter } from "../src/routes/projects";
import { securitySettingsRouter } from "../src/routes/security-settings";
import { prefersHtml, sessionRouter } from "../src/routes/sessions";
import { ssoRouter } from "../src/routes/sso";
import { uiRouter } from "../src/routes/ui";
import { createSession } from "../src/storage/sessions";
import type { Env, ProjectEntry } from "../src/types";
import { serverErrorResponse } from "../src/ui/pages/error";
import { SecurityPage } from "../src/ui/pages/security";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const BASE = "https://stratum.test";
const HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const user = { id: "usr_1", email: "alice@example.com", username: "alice" };

/** The opening tag of the element with `id`. */
function tagWithId(html: string, id: string): string {
  const match = html.match(new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`));
  expect(match, `no element with id="${id}"`).not.toBeNull();
  return match?.[0] ?? "";
}

function expectPage(res: Response): void {
  expect(res.headers.get("Content-Type")).toContain("text/html");
}

describe("sign-in page: single sign-on", () => {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", htmlErrorPagesMiddleware);
  app.route("/auth/login", loginRouter);
  app.route("/auth/sso", ssoRouter);

  const env = (ssoSecret?: string) =>
    ({
      DB: {} as D1Database,
      STATE: makeFakeKV(),
      ...(ssoSecret !== undefined ? { SSO_ENCRYPTION_SECRET: ssoSecret } : {}),
    }) as unknown as Env;

  it("hides the SSO button when the server has no SSO secret", async () => {
    const res = await app.fetch(new Request(`${BASE}/auth/login`), env());
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('href="/auth/sso"');
    expect(html).not.toContain("Single sign-on");
    // The other ways in are still offered.
    expect(html).toContain('href="/auth/github"');
  });

  it("shows the SSO button once SSO is configured", async () => {
    const res = await app.fetch(new Request(`${BASE}/auth/login`), env("secret"));
    const html = await res.text();
    expect(html).toContain('href="/auth/sso"');
    expect(html).toContain("Single sign-on (SSO)");
  });

  it("answers a browser that reaches /auth/sso anyway with a page, not JSON", async () => {
    for (const path of ["/auth/sso", "/auth/sso/acme/start", "/auth/sso/callback?code=x&state=y"]) {
      const res = await app.fetch(
        new Request(`${BASE}${path}`, { headers: { Accept: HTML_ACCEPT } }),
        env(),
      );
      expect(res.status, path).toBe(501);
      expectPage(res);
      const html = await res.text();
      expect(html, path).toContain("Not set up");
      expect(html, path).toContain("SSO is not configured on this server");
      expect(html, path).toContain('href="/auth/login"');
    }
  });

  it("keeps the JSON 501 for clients that do not ask for HTML", async () => {
    const res = await app.fetch(new Request(`${BASE}/auth/sso`), env());
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "SSO is not configured on this server" });
  });
});

describe("/auth/sessions in a browser", () => {
  const app = new Hono<{ Bindings: Env }>();
  app.route("/auth/sessions", sessionRouter);
  const env = { DB: {} as D1Database, STATE: makeFakeKV() } as unknown as Env;

  it("sends a browser to the Security page's Sessions card", async () => {
    const res = await app.fetch(
      new Request(`${BASE}/auth/sessions`, { headers: { Accept: HTML_ACCEPT } }),
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/settings/security#sessions");
  });

  it("keeps JSON for API clients", async () => {
    for (const accept of [undefined, "application/json", "application/json, text/html"]) {
      const res = await app.fetch(
        new Request(`${BASE}/auth/sessions`, accept ? { headers: { Accept: accept } } : {}),
        env,
      );
      expect(res.status, String(accept)).toBe(401);
      expect(res.headers.get("Content-Type"), String(accept)).toContain("application/json");
    }
  });

  it("reads Accept the way a browser and fetch send it", () => {
    expect(prefersHtml(HTML_ACCEPT)).toBe(true);
    expect(prefersHtml("text/html, application/json")).toBe(true);
    expect(prefersHtml("application/json, text/html")).toBe(false);
    expect(prefersHtml("*/*")).toBe(false);
    expect(prefersHtml(undefined)).toBe(false);
  });

  it("weighs text/html and application/json by their q-values", () => {
    expect(prefersHtml("text/html;q=0.1, application/json")).toBe(false);
    expect(prefersHtml("application/json;q=0.5, text/html")).toBe(true);
    expect(prefersHtml("text/html;q=0")).toBe(false);
    expect(prefersHtml("text/html;q=0, application/json")).toBe(false);
    // Equal q: the first named wins, as before.
    expect(prefersHtml("application/json;q=0.8, text/html;q=0.8")).toBe(false);
    expect(prefersHtml("TEXT/HTML ; Q=0.9, application/json;q=0.5")).toBe(true);
    // A malformed q is not guessed at: that range is ignored.
    expect(prefersHtml("text/html;q=2")).toBe(false);
    expect(prefersHtml("text/html;q=abc, application/json;q=0.1")).toBe(false);
    // A prefix of text/html is not text/html.
    expect(prefersHtml("text/htmlx")).toBe(false);
    // A quoted parameter value may hold "," or ";" without starting a range.
    expect(prefersHtml('text/html;foo="a,b";q=0, application/json')).toBe(false);
    expect(prefersHtml('text/html;foo="x;q=0", application/json;q=0.5')).toBe(true);
    expect(prefersHtml('text/html;foo="a\\",b";q=0, application/json')).toBe(false);
    // Only the first q is the weight: a later one cannot revive q=0.
    expect(prefersHtml("text/html;q=0;q=1")).toBe(false);
    expect(prefersHtml("text/html;q=0.9;q=0, application/json;q=0.5")).toBe(true);
    expect(prefersHtml("text/html;q, application/json;q=0.5")).toBe(false);
  });
});

describe("Security page Sessions card", () => {
  const render = (sessions?: { current: boolean; expiresAt: string }[]) =>
    renderToString(
      <SecurityPage
        user={{ ...user, createdAt: "2026-01-01T00:00:00.000Z" }}
        passkeys={[]}
        recoveryCodesRemaining={0}
        requiringOrgs={[]}
        canChange
        nonce="n0nce"
        {...(sessions !== undefined ? { sessions } : {})}
      />,
    );

  it("lists each session with this browser marked and a dated expiry", () => {
    const html = render([
      { current: true, expiresAt: "2027-01-05T00:00:00.000Z" },
      { current: false, expiresAt: "2026-12-20T00:00:00.000Z" },
    ]);
    expect(tagWithId(html, "sessions")).toContain('class="card"');
    expect(html).toContain("This browser");
    expect(html).toContain("Another browser");
    expect(html).toContain('<time datetime="2027-01-05T00:00:00.000Z">Jan 5, 2027</time>');
    expect(html).toContain('<th scope="col">Expires</th>');
  });

  it("says so when the sessions could not be read", () => {
    expect(render()).toContain("Your sessions could not be loaded.");
  });
});

describe("GET /settings/security lists the sessions", () => {
  const quiet = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => quiet),
  } as unknown as Logger;

  it("marks this browser's session among the account's others", async () => {
    const { db, raw } = makeSqliteD1();
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(user.id, user.email, user.username, "hash");
    const mine = await createSession(db, user.id, quiet);
    const other = await createSession(db, user.id, quiet);
    if (!mine.success || !other.success) throw new Error("session seed failed");

    const app = new Hono<{ Bindings: Env }>();
    app.use("*", async (c, next) => {
      c.set("userId", user.id);
      c.set("authVia", "session");
      await next();
    });
    app.route("/settings/security", securitySettingsRouter);
    const res = await app.fetch(
      new Request(`${BASE}/settings/security`, {
        headers: { Cookie: `stratum_session=${mine.data.id}`, Accept: HTML_ACCEPT },
      }),
      { DB: db, STATE: makeFakeKV() } as unknown as Env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="sessions"');
    expect(html.match(/<td>This browser<\/td>/g)).toHaveLength(1);
    expect(html.match(/<td>Another browser<\/td>/g)).toHaveLength(1);
  });
});

describe("the branches page fails on the branded error page", () => {
  const project: ProjectEntry = {
    id: "prj_2",
    name: "repo",
    slug: "repo",
    namespace: "@alice",
    ownerId: user.id,
    ownerType: "user",
    remote: "https://artifacts.invalid/git/stratum/alice-repo.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "public",
  };

  function app(): Hono<{ Bindings: Env }> {
    const a = new Hono<{ Bindings: Env }>();
    a.route("/", uiRouter);
    return a;
  }

  it("answers a failed listing with the layout's 500 page, like /tags and /blob", async () => {
    const kv = makeFakeKV();
    kv.store.set("project:@alice:repo", JSON.stringify(project));
    const env = {
      DB: makeSqliteD1().db,
      STATE: kv,
      ARTIFACTS: {
        get: vi.fn(async () => {
          throw new Error("artifacts unavailable");
        }),
      },
    } as unknown as Env;
    const res = await app().fetch(
      new Request(`${BASE}/@alice/repo/branches`, { headers: { Accept: HTML_ACCEPT } }),
      env,
    );
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('class="error-page"');
    expect(html).toContain("Something went wrong");
    expect(html).toContain("Error loading branches");
    // A signed-out visitor to a public project: sign in, or back to the home page.
    expect(html).toContain("Go to home page");
  });

  it("answers an invalid project path with the branded 400", async () => {
    const res = await app().fetch(
      new Request(`${BASE}/@bad__ns!/repo/branches`, { headers: { Accept: HTML_ACCEPT } }),
      { DB: {} as D1Database, STATE: makeFakeKV() } as unknown as Env,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('class="error-page"');
  });
});

describe("the new-project form's routes never answer it in JSON", () => {
  const existing: ProjectEntry = {
    id: "prj_1",
    name: "taken",
    slug: "taken",
    namespace: "@alice",
    ownerId: "usr_1",
    ownerType: "user",
    remote: "https://example.invalid/taken.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    visibility: "public",
  };

  let env: Env;
  let artifactsCreate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const { db, raw } = makeSqliteD1();
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run(user.id, user.email, user.username, "hash");
    const kv = makeFakeKV();
    kv.store.set("project:@alice:taken", JSON.stringify(existing));
    artifactsCreate = vi.fn(async (name: string) => ({
      remote: `https://artifacts.invalid/${name}.git`,
      token: "t",
    }));
    env = {
      DB: db,
      STATE: kv,
      ARTIFACTS: { create: artifactsCreate, delete: vi.fn() },
    } as unknown as Env;
  });

  function app(signedIn = true): Hono<{ Bindings: Env }> {
    const a = new Hono<{ Bindings: Env }>();
    a.use("*", async (c, next) => {
      if (signedIn) {
        c.set("userId", user.id);
        c.set("username", user.username);
      }
      await next();
    });
    for (const path of NEW_PROJECT_FORM_PATHS) a.use(path, newProjectFormFallback);
    a.route("/", uiRouter);
    a.route("/api/projects", projectsRouter);
    return a;
  }

  function post(
    path: string,
    fields: Record<string, string>,
    opts: { signedIn?: boolean; json?: boolean } = {},
  ): Promise<Response> {
    return Promise.resolve(
      app(opts.signedIn ?? true).fetch(
        new Request(`${BASE}${path}`, {
          method: "POST",
          ...(opts.json
            ? {
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify(fields),
              }
            : { headers: { Accept: HTML_ACCEPT }, body: new URLSearchParams(fields) }),
        }),
        env,
      ),
    );
  }

  it("is where the form posts", async () => {
    const res = await app().fetch(new Request(`${BASE}/new`), env);
    const html = await res.text();
    expect(tagWithId(html, "new-project-form")).toContain('action="/api/projects"');
  });

  it("redirects to the new project on success", async () => {
    const res = await post("/api/projects", { name: "fresh", visibility: "public", seed: "true" });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/@alice/fresh");
    expect(artifactsCreate).toHaveBeenCalledOnce();
  });

  it("re-renders the form, refilled, for a name already taken", async () => {
    const res = await post("/api/projects", { name: "taken", visibility: "public" });
    expect(res.status).toBe(409);
    expectPage(res);
    const html = await res.text();
    expect(tagWithId(html, "np-name")).toContain('value="taken"');
    expect(html).toContain('id="np-name-error">You already have a project');
  });

  it("puts a refusal the route answers in JSON above the form instead", async () => {
    const res = await post("/api/projects", { name: "fresh", visibility: "secret" });
    expect(res.status).toBe(400);
    expectPage(res);
    const html = await res.text();
    expect(html).toMatch(/<div class="error-message" role="alert"[^>]*>visibility must be/);
    expect(tagWithId(html, "np-name")).toContain('value="fresh"');
  });

  it("shows fixed copy, not the internal message, when creating the repository fails", async () => {
    artifactsCreate.mockRejectedValueOnce(new Error("artifacts binding exploded: sql=…"));
    const res = await post("/api/projects", { name: "fresh", visibility: "public" });
    expect(res.status).toBe(500);
    expectPage(res);
    const html = await res.text();
    expect(html).toContain("The project could not be created because of a problem on our side.");
    expect(html).not.toContain("exploded");
    expect(tagWithId(html, "np-name")).toContain('value="fresh"');
  });

  it("re-renders the form when the route throws", async () => {
    env = {
      ...env,
      STATE: { get: vi.fn().mockRejectedValue(new Error("kv down")) },
    } as unknown as Env;
    const res = await post("/api/projects", { name: "fresh", visibility: "public" });
    expect(res.status).toBe(500);
    expectPage(res);
    expect(await res.text()).toContain("The project could not be created");
  });

  it("sends a signed-out person to sign in", async () => {
    const res = await post(
      "/api/projects",
      { name: "fresh", visibility: "public" },
      { signedIn: false },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/auth/login");
  });

  it("brings an import refused by the route's middleware back to the form in import mode", async () => {
    // `@acme` is no namespace alice may write to: `requireImportTargetOwner`
    // refuses before the handler runs, and used to answer in JSON.
    const res = await post("/api/projects/@acme/repo/import", {
      mode: "import",
      name: "repo",
      url: "https://github.com/acme/repo",
      visibility: "public",
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expectPage(res);
    const html = await res.text();
    expect(html).toMatch(/value="import" checked/);
    expect(tagWithId(html, "np-url")).toContain('value="https://github.com/acme/repo"');
    expect(html).toContain('class="error-message" role="alert"');
  });

  it("leaves API callers' JSON alone", async () => {
    const created = await post(
      "/api/projects",
      { name: "fresh", visibility: "secret" },
      { json: true },
    );
    expect(created.status).toBe(400);
    expect(created.headers.get("Content-Type")).toContain("application/json");

    const imported = await post(
      "/api/projects/@acme/repo/import",
      { url: "https://github.com/acme/repo" },
      { json: true },
    );
    expect(imported.status).toBeGreaterThanOrEqual(400);
    expect(imported.headers.get("Content-Type")).toContain("application/json");
  });
});

describe("the branded 500 for a page's form post", () => {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/settings/boom", () => {
    throw new Error("boom");
  });
  app.post("/api/boom", () => {
    throw new Error("boom");
  });
  app.onError((_err, c) => serverErrorResponse(c));

  it("renders the error page for a browser's POST outside /api", async () => {
    const res = await app.fetch(
      new Request(`${BASE}/settings/boom`, { method: "POST", headers: { Accept: HTML_ACCEPT } }),
      {} as Env,
    );
    expect(res.status).toBe(500);
    expectPage(res);
    const html = await res.text();
    expect(html).toContain('class="error-page"');
    expect(html).toContain("Something went wrong");
  });

  it("keeps JSON on /api and for clients that do not ask for HTML", async () => {
    for (const req of [
      new Request(`${BASE}/api/boom`, { method: "POST", headers: { Accept: HTML_ACCEPT } }),
      new Request(`${BASE}/settings/boom`, { method: "POST" }),
    ]) {
      const res = await app.fetch(req, {} as Env);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Internal server error" });
    }
  });
});

describe("htmlErrorPagesMiddleware", () => {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", htmlErrorPagesMiddleware);
  app.get("/auth/thing", (c) => c.json({ error: "Thing is not configured" }, 501));
  app.get("/auth/broken", (c) => c.json({ error: "Failed: SELECT * FROM secrets" }, 500));
  app.get("/auth/missing", (c) => c.json({ error: "Missing state parameter" }, 400));
  app.get("/auth/anon", (c) => c.json({ error: "Unauthorized" }, 401));
  app.get("/api/thing", (c) => c.json({ error: "Thing is not configured" }, 501));
  app.get("/ok", (c) => c.json({ ok: true }));
  app.get("/auth/problem", (c) =>
    c.body(JSON.stringify({ error: "Missing state parameter" }), 400, {
      "Content-Type": "application/problem+json",
    }),
  );
  app.get("/auth/charset", (c) =>
    c.body(JSON.stringify({ error: "Missing state parameter" }), 400, {
      "Content-Type": "application/json; charset=utf-8",
    }),
  );
  app.get("/auth/plain", (c) =>
    c.body("application/json+json", 400, { "Content-Type": "text/plain; x=application/json" }),
  );
  const env = { DB: {} as D1Database } as Env;
  const get = (path: string, accept?: string) =>
    app.fetch(new Request(`${BASE}${path}`, accept ? { headers: { Accept: accept } } : {}), env);

  it("turns a page navigation's JSON error into the error page, keeping the status", async () => {
    const res = await get("/auth/missing", HTML_ACCEPT);
    expect(res.status).toBe(400);
    expectPage(res);
    const html = await res.text();
    expect(html).toContain('class="error-page"');
    expect(html).toContain("Missing state parameter");
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src");
  });

  it("shows a 501's reason but never a 500's", async () => {
    const notConfigured = await get("/auth/thing", HTML_ACCEPT);
    expect(notConfigured.status).toBe(501);
    expect(await notConfigured.text()).toContain("Thing is not configured");

    const broken = await get("/auth/broken", HTML_ACCEPT);
    expect(broken.status).toBe(500);
    const html = await broken.text();
    expect(html).toContain("Something went wrong");
    expect(html).not.toContain("SELECT");
  });

  it("asks a signed-out person to sign in on a 401", async () => {
    const res = await get("/auth/anon", HTML_ACCEPT);
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain("Sign in to see this page.");
    expect(html).toContain('href="/auth/login"');
  });

  it("treats application/problem+json and a charset parameter as JSON errors", async () => {
    for (const path of ["/auth/problem", "/auth/charset"]) {
      const res = await get(path, HTML_ACCEPT);
      expect(res.status, path).toBe(400);
      expectPage(res);
      const html = await res.text();
      expect(html, path).toContain('class="error-page"');
      expect(html, path).toContain("Missing state parameter");
    }
    const cli = await get("/auth/problem", "application/json");
    expect(cli.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await cli.json()).toEqual({ error: "Missing state parameter" });
  });

  it("reads only the media type, not a parameter that mentions JSON", async () => {
    const res = await get("/auth/plain", HTML_ACCEPT);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(await res.text()).toBe("application/json+json");
  });

  it("keeps JSON for a client that says HTML is not acceptable", async () => {
    const res = await get("/auth/missing", "text/html;q=0, application/json");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Missing state parameter" });
  });

  it("leaves API paths, non-HTML clients and successes alone", async () => {
    const api = await get("/api/thing", HTML_ACCEPT);
    expect(await api.json()).toEqual({ error: "Thing is not configured" });
    const cli = await get("/auth/thing");
    expect(await cli.json()).toEqual({ error: "Thing is not configured" });
    const ok = await get("/ok", HTML_ACCEPT);
    expect(await ok.json()).toEqual({ ok: true });
  });
});
