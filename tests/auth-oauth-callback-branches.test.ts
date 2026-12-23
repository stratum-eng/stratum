/**
 * SI-429: the sign-in routes in `src/routes/auth.ts` along the paths the other
 * suites leave out — a state that expired or was stored oddly, a provider that
 * answers with an error or a malformed body, storage that fails part way, and
 * signing out.
 *
 * Driven through the whole Worker (`src/index.ts`) against real SQLite and a
 * fake KV, with GitHub and Google stubbed at `fetch`. Every refusal is checked
 * for what it must NOT leave behind: no session cookie, no session row, and a
 * state that cannot be replayed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createSession } from "../src/storage/sessions";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";
const GOOGLE_ISSUER = "https://accounts.google.com";

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

let env: Env;
let raw: Raw;
let kv: ReturnType<typeof makeFakeKV>;

/** What the stubbed providers answer; reset before each test. */
interface ProviderStub {
  githubToken: Response | (() => Response);
  githubUser: () => Response;
  githubEmails: () => Response;
  googleToken: () => Response;
  googleUser: () => Response;
}
let stub: ProviderStub;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function defaultStub(): ProviderStub {
  return {
    githubToken: () => json({ access_token: "gh-token" }),
    githubUser: () => json({ id: 4242, login: "ada" }),
    githubEmails: () => json([{ email: "ada@example.com", primary: true, verified: true }]),
    googleToken: () => json({ access_token: "google-token" }),
    googleUser: () => json({ sub: "g-ada", email: "ada@example.com", email_verified: true }),
  };
}

let originalFetch: typeof fetch;
beforeAll(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      return typeof stub.githubToken === "function" ? stub.githubToken() : stub.githubToken;
    }
    if (url === "https://api.github.com/user") return stub.githubUser();
    if (url === "https://api.github.com/user/emails") return stub.githubEmails();
    if (url.startsWith("https://oauth2.googleapis.com/token")) return stub.googleToken();
    if (url.startsWith("https://www.googleapis.com/oauth2/v3/userinfo")) return stub.googleUser();
    throw new Error(`unexpected fetch: ${url}`);
  }) as never;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  vi.clearAllMocks();
  stub = defaultStub();
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  kv = makeFakeKV();
  env = {
    DB: sqlite.db,
    STATE: kv,
    GITHUB_CLIENT_ID: "gh-client",
    GITHUB_CLIENT_SECRET: "gh-secret",
    OAUTH_REDIRECT_URI: `${ORIGIN}/auth/github/callback`,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    GOOGLE_REDIRECT_URI: `${ORIGIN}/auth/google/callback`,
  } as unknown as Env;
  // ada has an account; the GitHub and Google identities above are hers.
  await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_ada", "ada@example.com", "ada", await hashToken("unseen"))
    .run();
});

async function call(
  method: string,
  path: string,
  opts: { cookie?: string; origin?: boolean } = {},
): Promise<Response> {
  const headers = new Headers();
  if (opts.cookie !== undefined) headers.set("Cookie", opts.cookie);
  if (opts.origin === true) headers.set("Origin", ORIGIN);
  return await app.fetch(new Request(`${ORIGIN}${path}`, { method, headers }), env);
}

/** Store `record` as an issued state and call the provider's callback with it. */
async function callback(
  provider: "github" | "google",
  opts: { record?: string | null; code?: string | null; extra?: string } = {},
): Promise<{ res: Response; state: string }> {
  const state = `st${crypto.randomUUID().replace(/-/g, "")}`;
  if (opts.record !== null) await kv.put(`oauth_state:${state}`, opts.record ?? "1");
  const code = opts.code === null ? "" : `code=${opts.code ?? "c1"}&`;
  const res = await call(
    "GET",
    `/auth/${provider}/callback?${code}state=${state}${opts.extra ?? ""}`,
    {
      cookie: `stratum_oauth_state=${state}`,
    },
  );
  return { res, state };
}

function sessionCount(userId = "usr_ada"): number {
  return (
    raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").get(userId) as {
      n: number;
    }
  ).n;
}

function setsSession(res: Response): boolean {
  return (
    /stratum_session=[^;]+/.test(res.headers.get("Set-Cookie") ?? "") &&
    !/stratum_session=;/.test(res.headers.get("Set-Cookie") ?? "")
  );
}

/** Make every matching write fail, as a storage error would. */
function failWrites(table: string, when: "INSERT" | "UPDATE", column?: string): void {
  const of = column !== undefined ? ` OF ${column}` : "";
  raw.exec(
    `CREATE TRIGGER fail_${table}_${when.toLowerCase()} BEFORE ${when}${of} ON ${table}
     BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END;`,
  );
}

/** Assert a refusal left nothing behind: no cookie, no session, state spent. */
async function expectNothingLeft(res: Response, state: string): Promise<void> {
  expect(setsSession(res)).toBe(false);
  expect(sessionCount()).toBe(0);
  expect(await kv.get(`oauth_state:${state}`)).toBeNull();
}

// ---------------------------------------------------------------------------
// Starting a sign-in
// ---------------------------------------------------------------------------

describe("starting a GitHub sign-in", () => {
  it("stores a same-origin next with the state and binds the state to the browser", async () => {
    const res = await call("GET", `/auth/github?next=${encodeURIComponent("/settings?tab=x#t")}`);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    const state = location.searchParams.get("state") ?? "";
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/github/callback`);
    expect(JSON.parse((await kv.get(`oauth_state:${state}`)) ?? "{}")).toEqual({
      next: "/settings?tab=x#t",
    });
    expect(res.headers.get("Set-Cookie")).toContain(`stratum_oauth_state=${state}`);
  });

  it("never stores an off-site next", async () => {
    const res = await call(
      "GET",
      `/auth/github?next=${encodeURIComponent("https://evil.example/")}`,
    );
    const state = new URL(res.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    expect(await kv.get(`oauth_state:${state}`)).toBe("1");
  });

  it("sends an empty redirect_uri when none is configured, rather than failing", async () => {
    env = { ...env, OAUTH_REDIRECT_URI: undefined } as unknown as Env;
    const res = await call("GET", "/auth/github");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.searchParams.get("redirect_uri")).toBe("");
  });
});

// ---------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------

describe("the OAuth state on the callback", () => {
  it.each(["github", "google"] as const)(
    "refuses a %s state whose cookie matches but whose record expired",
    async (provider) => {
      const { res } = await callback(provider, { record: null });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid or expired state" });
      expect(setsSession(res)).toBe(false);
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    },
  );

  it("cannot be replayed: the same state a second time is refused", async () => {
    const state = "replayedstate";
    await kv.put(`oauth_state:${state}`, "1");
    const cookie = `stratum_oauth_state=${state}`;
    const first = await call("GET", `/auth/github/callback?code=c1&state=${state}`, { cookie });
    expect(first.status).toBe(302);
    const second = await call("GET", `/auth/github/callback?code=c1&state=${state}`, { cookie });
    expect(second.status).toBe(400);
  });

  it("signs in to the default destination when the stored record is not valid JSON", async () => {
    const { res } = await callback("github", { record: "{not json" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(setsSession(res)).toBe(true);
  });

  it("ignores a stored next that is not a string", async () => {
    const { res } = await callback("github", { record: JSON.stringify({ next: 42 }) });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
  });

  it("follows a next stored with the state", async () => {
    const { res } = await callback("github", { record: JSON.stringify({ next: "/settings" }) });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/settings");
  });

  it.each(["github", "google"] as const)(
    "refuses a %s callback with no state",
    async (provider) => {
      const res = await call("GET", `/auth/${provider}/callback?code=c1`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Missing state parameter" });
    },
  );

  it.each(["github", "google"] as const)(
    "refuses a %s callback with no code, and spends the state",
    async (provider) => {
      const { res, state } = await callback(provider, { code: null });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Missing code parameter" });
      await expectNothingLeft(res, state);
    },
  );
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

describe("an unconfigured provider", () => {
  it("answers 501 on the GitHub callback", async () => {
    env = { ...env, GITHUB_CLIENT_SECRET: undefined } as unknown as Env;
    const { res } = await callback("github");
    expect(res.status).toBe(501);
    expect(setsSession(res)).toBe(false);
  });

  it.each(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"] as const)(
    "answers 501 on the Google callback without %s",
    async (key) => {
      env = { ...env, [key]: undefined } as unknown as Env;
      const { res } = await callback("google");
      expect(res.status).toBe(501);
      expect(setsSession(res)).toBe(false);
    },
  );
});

// ---------------------------------------------------------------------------
// The provider answering badly
// ---------------------------------------------------------------------------

describe("GitHub answering badly", () => {
  it.each([
    [
      "the code exchange fails",
      { githubToken: () => json({}, 500) },
      "Failed to exchange code for token",
    ],
    [
      "no access token comes back",
      { githubToken: () => json({ error: "bad_verification_code" }) },
      "GitHub OAuth error",
    ],
    [
      "the user lookup fails",
      { githubUser: () => json({}, 503) },
      "Failed to fetch GitHub user data",
    ],
    [
      "the email lookup fails",
      { githubEmails: () => json({}, 403) },
      "Failed to fetch GitHub user data",
    ],
  ] as const)("answers 502 when %s, signing nobody in", async (_label, override, error) => {
    stub = { ...stub, ...override };
    const { res, state } = await callback("github");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error });
    await expectNothingLeft(res, state);
  });

  it("treats a non-array email list as no verified email, refusing an unlinked account", async () => {
    stub.githubEmails = () => json({ message: "proxy error page" });
    const { res, state } = await callback("github");
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "No verified email found on GitHub account" });
    await expectNothingLeft(res, state);
  });

  it("still signs in an already-linked account when the email list is not an array", async () => {
    raw.prepare("UPDATE users SET github_id = '4242' WHERE id = 'usr_ada'").run();
    stub.githubEmails = () => json({ message: "proxy error page" });
    const { res } = await callback("github");
    expect(res.status).toBe(302);
    expect(setsSession(res)).toBe(true);
    expect(sessionCount()).toBe(1);
  });

  it("does not identify an account by an unverified address", async () => {
    stub.githubEmails = () => json([{ email: "ada@example.com", primary: true, verified: false }]);
    const { res } = await callback("github");
    expect(res.status).toBe(422);
    expect(sessionCount()).toBe(0);
    expect(raw.prepare("SELECT github_id FROM users WHERE id = 'usr_ada'").get()).toEqual({
      github_id: null,
    });
  });
});

describe("Google answering badly", () => {
  it.each([
    [
      "the code exchange fails",
      { googleToken: () => json({}, 400) },
      "Failed to exchange code for token",
    ],
    [
      "no access token comes back",
      { googleToken: () => json({ error: "invalid_grant" }) },
      "Google OAuth error",
    ],
    [
      "the userinfo lookup fails",
      { googleUser: () => json({}, 500) },
      "Failed to fetch Google user data",
    ],
    [
      "the userinfo has no subject",
      { googleUser: () => json({ email: "ada@example.com", email_verified: true }) },
      "Failed to fetch Google user data",
    ],
  ] as const)("answers 502 when %s, signing nobody in", async (_label, override, error) => {
    stub = { ...stub, ...override };
    const { res, state } = await callback("google");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error });
    await expectNothingLeft(res, state);
  });
});

// ---------------------------------------------------------------------------
// Storage failing part way
// ---------------------------------------------------------------------------

describe("storage failing part way through a sign-in", () => {
  it("answers 500 when the GitHub id cannot be linked, and issues no session", async () => {
    failWrites("users", "UPDATE", "github_id");
    const { res, state } = await callback("github");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to sign in" });
    await expectNothingLeft(res, state);
  });

  it("answers 500 when the GitHub session cannot be created", async () => {
    failWrites("sessions", "INSERT");
    const { res, state } = await callback("github");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to create session" });
    await expectNothingLeft(res, state);
  });

  it("answers 500 when the Google session cannot be created", async () => {
    failWrites("sessions", "INSERT");
    const { res, state } = await callback("google");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to create session" });
    await expectNothingLeft(res, state);
  });

  it("refuses a Google identity that points at an account that no longer exists", async () => {
    // A dangling row, as a half-finished erasure could leave: it must not be
    // treated as a new person (which would start a duplicate sign-up).
    raw.exec("PRAGMA foreign_keys = OFF");
    raw
      .prepare(
        "INSERT INTO identities (id, user_id, provider, issuer, subject, email) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("idn_gone", "usr_gone", "google", GOOGLE_ISSUER, "g-ada", "ada@example.com");
    raw.exec("PRAGMA foreign_keys = ON");
    const { res, state } = await callback("google");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to sign in" });
    await expectNothingLeft(res, state);
    expect(res.headers.get("Set-Cookie") ?? "").not.toContain("stratum_pending_signup");
  });

  it("signs a returning Google user in by the stored identity", async () => {
    raw
      .prepare(
        "INSERT INTO identities (id, user_id, provider, issuer, subject, email) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("idn_ada", "usr_ada", "google", GOOGLE_ISSUER, "g-ada", "ada@example.com");
    const { res } = await callback("google");
    expect(res.status).toBe(302);
    expect(setsSession(res)).toBe(true);
    expect(sessionCount()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Signing out
// ---------------------------------------------------------------------------

describe("signing out", () => {
  async function newSession(): Promise<{ id: string; cookie: string }> {
    const session = await createSession(env.DB, "usr_ada", logger);
    if (!session.success) throw session.error;
    return { id: session.data.id, cookie: `stratum_session=${session.data.id}` };
  }

  async function whoami(cookie: string): Promise<number> {
    return (await call("GET", "/api/users/me", { cookie })).status;
  }

  it("ends the session: the row is gone, the cookie cleared, and it stops working", async () => {
    const { cookie } = await newSession();
    const other = await newSession();
    expect(await whoami(cookie)).toBe(200);

    const res = await call("POST", "/auth/logout", { cookie, origin: true });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
    expect(res.headers.get("Set-Cookie")).toMatch(/stratum_session=;/);

    expect(await whoami(cookie)).toBe(401);
    // Only this session ends; another of the same user's sessions carries on.
    expect(sessionCount()).toBe(1);
    expect(await whoami(other.cookie)).toBe(200);
  });

  it("clears the cookie and goes home for a session that does not exist", async () => {
    await newSession();
    const res = await call("POST", "/auth/logout", {
      cookie: "stratum_session=sess_nonexistent",
      origin: true,
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Set-Cookie")).toMatch(/stratum_session=;/);
    expect(sessionCount()).toBe(1);
  });

  it("goes home without a session cookie at all", async () => {
    const res = await call("POST", "/auth/logout", { origin: true });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
  });

  it("does not end the session on a GET", async () => {
    const { cookie } = await newSession();
    const res = await call("GET", "/auth/logout", { cookie });
    expect(res.status).toBe(302);
    expect(await whoami(cookie)).toBe(200);
  });
});
