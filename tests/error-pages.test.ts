import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/types";

// The global notFound/onError handlers content-negotiate (#299): browsers get a
// real HTML 404 page, while API paths and non-HTML clients keep the JSON contract.

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

function makeKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function makeEnv(): Env {
  return {
    ARTIFACTS: {} as Env["ARTIFACTS"],
    STATE: makeKV(),
    DB: {} as D1Database,
  } as Env;
}

const HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

describe("global 404 content negotiation", () => {
  it("serves an HTML 404 page to browsers", async () => {
    const res = await app.fetch(
      new Request("http://localhost/definitely/not/a/route", {
        headers: { Accept: HTML_ACCEPT },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Page not found");
    // Signed out: the way on is to sign in (SI-18), and "/" is the home page.
    expect(html).toMatch(/class="btn btn-primary" href="\/auth\/login">\s*Sign in\s*</);
    expect(html).toContain("Go to home page");
  });

  it("keeps JSON for requests without an HTML Accept header", async () => {
    const res = await app.fetch(new Request("http://localhost/definitely/not/a/route"), makeEnv());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("keeps JSON for Accept: application/json", async () => {
    const res = await app.fetch(
      new Request("http://localhost/definitely/not/a/route", {
        headers: { Accept: "application/json" },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("keeps JSON on /api paths even when the client accepts HTML", async () => {
    const res = await app.fetch(
      new Request("http://localhost/api/definitely-not-a-route", {
        headers: { Accept: HTML_ACCEPT },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("keeps JSON for non-GET requests even when the client accepts HTML", async () => {
    const res = await app.fetch(
      new Request("http://localhost/definitely/not/a/route", {
        method: "POST",
        headers: { Accept: HTML_ACCEPT, Origin: "http://localhost" },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("routes a malformed project URL through the negotiated 404", async () => {
    const res = await app.fetch(
      new Request("http://localhost/not-a-namespace/project", {
        headers: { Accept: HTML_ACCEPT },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(await res.text()).toContain("Page not found");
  });
});

describe("page navigations never end on a JSON error (SI-23)", () => {
  it("serves the error page for a sign-in link whose route answers in JSON", async () => {
    // /auth/github answers 501 JSON when GitHub sign-in is not configured.
    const res = await app.fetch(
      new Request("http://localhost/auth/github", { headers: { Accept: HTML_ACCEPT } }),
      makeEnv(),
    );
    expect(res.status).toBe(501);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('class="error-page"');
    expect(html).toContain("GitHub OAuth is not configured");
  });

  it("keeps that route's JSON for clients that do not ask for HTML", async () => {
    const res = await app.fetch(new Request("http://localhost/auth/github"), makeEnv());
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "GitHub OAuth is not configured" });
  });
});

describe("unknown addresses opened by a person get the page, not JSON", () => {
  it("serves the not-found page to a link opener that accepts anything", async () => {
    // Some in-app browsers and link openers send `Accept: */*` on navigation.
    const res = await app.fetch(
      new Request("http://localhost/nope-page", { headers: { Accept: "*/*" } }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(await res.text()).toContain("Page not found");
  });

  it.each(["/api/nope", "/mcp/nope", "/.well-known/nope"])(
    "keeps JSON on the program path %s for a client that accepts anything",
    async (path) => {
      const res = await app.fetch(
        new Request(`http://localhost${path}`, { headers: { Accept: "*/*" } }),
        makeEnv(),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    },
  );

  it("keeps JSON for a client that asks for JSON alongside anything", async () => {
    const res = await app.fetch(
      new Request("http://localhost/nope-page", {
        headers: { Accept: "application/json, */*" },
      }),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it.each([
    ["/dashboard", "/"],
    ["/dashboard/", "/"],
    ["/projects", "/"],
    ["/login", "/auth/login"],
    ["/Login", "/auth/login"],
    ["/signin", "/auth/login"],
    ["/signup", "/auth/signup"],
  ])("sends %s to %s", async (from, to) => {
    const res = await app.fetch(
      new Request(`http://localhost${from}`, { headers: { Accept: HTML_ACCEPT } }),
      makeEnv(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(to);
  });
});

describe("a form submitted from a page never ends on JSON", () => {
  function formPost(path: string, headers: Record<string, string> = {}): Request {
    return new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        Accept: HTML_ACCEPT,
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://localhost",
        Referer: "http://localhost/changes/chg_abc123",
        ...headers,
      },
      body: "",
    });
  }

  it("shows the page with the reason and a way back when a page form's API route refuses", async () => {
    // The change page's Promote button posts here; signed out, the route answers 401 JSON.
    const res = await app.fetch(formPost("/api/changes/chg_abc123/github-pr"), makeEnv());
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('class="error-page"');
    expect(html).toContain("Sign in, then try again.");
    expect(html).toMatch(/class="btn btn-primary" href="\/auth\/login">\s*Sign in\s*</);
    expect(html).toMatch(/class="btn btn-secondary" href="\/changes\/chg_abc123">\s*Go back\s*</);
  });

  it("shows the not-found page for a form posted to an address no route answers", async () => {
    const res = await app.fetch(formPost("/api/changes/chg_abc123/nope"), makeEnv());
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Page not found");
    expect(html).toContain('href="/changes/chg_abc123"');
  });

  it("links back only to a page on this site", async () => {
    const res = await app.fetch(
      formPost("/api/changes/chg_abc123/nope", { Referer: "https://evil.example/changes/x" }),
      makeEnv(),
    );
    const html = await res.text();
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("Go back");
  });

  it("never links back to a protocol-relative path, which would leave the site", async () => {
    const res = await app.fetch(
      formPost("/api/changes/chg_abc123/nope", {
        Referer: "http://localhost//evil.example/changes/x",
      }),
      makeEnv(),
    );
    const html = await res.text();
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("Go back");
  });

  it("keeps JSON for an API caller that posts JSON", async () => {
    const res = await app.fetch(
      formPost("/api/changes/chg_abc123/github-pr", { "Content-Type": "application/json" }),
      makeEnv(),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Authentication required" });
  });

  it("keeps JSON for a form post from a client that does not ask for HTML", async () => {
    const res = await app.fetch(
      formPost("/api/changes/chg_abc123/github-pr", { Accept: "application/json" }),
      makeEnv(),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Authentication required" });
  });
});

describe("a page form whose route throws", () => {
  it("gets the 500 page with a way back, not Sign in", async () => {
    const { Hono } = await import("hono");
    const { serverErrorResponse } = await import("../src/ui/pages/error");
    const mini = new Hono<{ Bindings: Env }>();
    mini.post("/api/act", () => {
      throw new Error("boom");
    });
    mini.onError((_err, c) => serverErrorResponse(c));
    const res = await mini.fetch(
      new Request("http://localhost/api/act", {
        method: "POST",
        headers: {
          Accept: HTML_ACCEPT,
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: "http://localhost/changes/chg_abc123",
        },
        body: "",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain("Something went wrong");
    expect(html).not.toContain("boom");
    expect(html).toMatch(/class="btn btn-primary" href="\/changes\/chg_abc123">\s*Go back\s*</);
    expect(html).not.toContain('href="/auth/login">Sign in</a></div>');
  });
});

describe("what a failed page form shows", () => {
  async function submit(status: number, body: Record<string, unknown>): Promise<string> {
    const { Hono } = await import("hono");
    const { htmlErrorPagesMiddleware } = await import("../src/middleware/html-errors");
    const mini = new Hono<{ Bindings: Env }>();
    mini.use("*", htmlErrorPagesMiddleware);
    // Signed in: the way on is back to the form, not to sign in.
    mini.use("*", async (c, next) => {
      c.set("userId", "usr_1");
      await next();
    });
    mini.post("/api/act", (c) => c.json(body, status as 400));
    const res = await mini.fetch(
      new Request("http://localhost/api/act", {
        method: "POST",
        headers: {
          Accept: HTML_ACCEPT,
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: "http://localhost/changes/chg_abc123",
        },
        body: "",
      }),
      makeEnv(),
    );
    expect(res.status).toBe(status);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    return res.text();
  }

  it("shows a refusal's own reason", async () => {
    const html = await submit(403, {
      error: "Only a person signed in to Stratum can do this",
      code: "PROMOTION_NEEDS_PERSON",
    });
    expect(html).toContain("Only a person signed in to Stratum can do this");
    expect(html).toMatch(/class="btn btn-primary" href="\/changes\/chg_abc123">\s*Go back\s*</);
  });

  it("shows GitHub's refusal when promotion relays it", async () => {
    const html = await submit(502, {
      error: "GitHub PR creation failed (422): Validation Failed",
      code: "GITHUB_ERROR",
    });
    expect(html).toContain("GitHub PR creation failed (422): Validation Failed");
  });

  it("keeps any other server error's message off the page", async () => {
    const html = await submit(502, {
      error: "Git error: something internal",
      code: "EXTERNAL_SERVICE_ERROR",
    });
    expect(html).not.toContain("something internal");
    expect(html).toContain("Something went wrong");
  });
});
