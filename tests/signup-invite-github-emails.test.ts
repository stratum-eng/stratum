/**
 * SI-276: a GitHub sign-up is matched against the invite list on every
 * verified email of the GitHub account, not only the primary one. An invite to
 * a secondary verified address admits the sign-up and the account gets that
 * address; an unverified one never counts; signing in to an existing account
 * is unchanged.
 *
 * The whole Worker against a real SQLite D1 and a fake KV, with sign-up
 * invite-only, from the GitHub callback through the username form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { createOrgInvite } from "../src/storage/org-invites";
import { createSignupInvite, findSignupInvite } from "../src/storage/signup-invites";
import type { Env } from "../src/types";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ORIGIN = "https://stratum.test";
const GITHUB_ID = 4242;

type GitHubEmail = { email: string; primary: boolean; verified: boolean };

let env: Env;
let kv: ReturnType<typeof makeFakeKV>;
let raw: ReturnType<typeof makeSqliteD1>["raw"];
let background: Promise<unknown>[];
let github: { id: number; login: string; emails: GitHubEmail[] };

const ctx = {
  waitUntil: (promise: Promise<unknown>) => {
    background.push(promise);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

beforeEach(() => {
  const sqlite = makeSqliteD1();
  raw = sqlite.raw;
  kv = makeFakeKV();
  background = [];
  env = {
    DB: sqlite.db,
    STATE: kv,
    SIGNUP_MODE: "invite-only",
    APP_URL: ORIGIN,
    GITHUB_CLIENT_ID: "gh-client",
    // Made per run, so the file carries no secret-shaped literal.
    GITHUB_CLIENT_SECRET: crypto.randomUUID(),
    OAUTH_REDIRECT_URI: `${ORIGIN}/auth/github/callback`,
  } as unknown as Env;
  github = { id: GITHUB_ID, login: "ada-gh", emails: [] };
  const accessToken = crypto.randomUUID();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://github.com/login/oauth/access_token")) {
        return Response.json({ access_token: accessToken });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({ id: github.id, login: github.login });
      }
      if (url === "https://api.github.com/user/emails") return Response.json(github.emails);
      return new Response("unexpected", { status: 599 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
  await Promise.all(background.splice(0));
  return res;
}

function cookieValue(res: Response, name: string): string | undefined {
  for (const line of (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) {
    const [pair] = line.split(";");
    const [key, value] = (pair ?? "").split("=");
    if (key === name && value) return value;
  }
  return undefined;
}

/** The GitHub callback, as GitHub sends the browser back to it. */
async function githubCallback(): Promise<Response> {
  const state = crypto.randomUUID().replace(/-/g, "");
  await kv.put(`oauth_state:${state}`, "1");
  return call(`/auth/github/callback?code=${crypto.randomUUID()}&state=${state}`, {
    headers: { Cookie: `stratum_oauth_state=${state}` },
  });
}

/** Callback, then the username form's page: the pending cookie and the page's text. */
async function startSignup(): Promise<{ pending: string; text: string }> {
  const res = await githubCallback();
  expect(res.status).toBe(302);
  expect(res.headers.get("Location")).toBe("/auth/signup/complete");
  const pending = cookieValue(res, "stratum_pending_signup");
  if (!pending) throw new Error("no pending sign-up cookie");
  const page = await call("/auth/signup/complete", {
    headers: { Cookie: `stratum_pending_signup=${pending}`, Accept: "text/html" },
  });
  expect(page.status).toBe(200);
  return { pending, text: textOf(await page.text()) };
}

async function submitUsername(pending: string, username: string): Promise<Response> {
  return call("/auth/signup/complete", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: ORIGIN,
      Cookie: `stratum_pending_signup=${pending}`,
    },
    body: new URLSearchParams({ username }).toString(),
  });
}

/** The page's text: tags dropped until none is left, then the one entity it uses. */
function textOf(html: string): string {
  let text = html;
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== previous);
  return text.replace(/&#39;/g, "'").replace(/\s+/g, " ");
}

interface UserRow {
  id: string;
  email: string;
  username: string;
  github_id: string | null;
}

function users(): UserRow[] {
  return raw
    .prepare("SELECT id, email, username, github_id FROM users ORDER BY created_at")
    .all() as unknown as UserRow[];
}

function inviteRow(id: string): { accepted_at: string | null; accepted_user_id: string | null } {
  return raw
    .prepare("SELECT accepted_at, accepted_user_id FROM signup_invites WHERE id = ?")
    .get(id) as { accepted_at: string | null; accepted_user_id: string | null };
}

function seedUser(id: string, email: string, username: string, githubId: string | null): void {
  raw
    .prepare(
      "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, email, username, `hash_${crypto.randomUUID()}`, githubId);
}

const PRIMARY = { email: "ada@personal.example", primary: true, verified: true };
const NOT_INVITED_LINE =
  "We checked ada@personal.example (from GitHub) and the GitHub account @ada-gh. Neither is on the invite list.";
const HINT = "You can also sign up with the email link sent to the invited address.";

describe("GitHub sign-up matches an invite on any verified email (SI-276)", () => {
  it("admits an invited secondary verified email and creates the account with it", async () => {
    const invite = await createSignupInvite(env.DB, { email: "ada@work.example" });
    github.emails = [PRIMARY, { email: "Ada@Work.example", primary: false, verified: true }];

    const { pending, text } = await startSignup();
    expect(text).toContain("Choose your username");
    // The page names the address the account will get.
    expect(text).toContain("using ada@work.example");

    const res = await submitUsername(pending, "ada");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).not.toContain("error=");
    expect(cookieValue(res, "stratum_session")).toBeDefined();

    const created = users();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      email: "ada@work.example",
      username: "ada",
      github_id: String(GITHUB_ID),
    });
    // Used up, once, by this account.
    expect(inviteRow(invite.id)).toMatchObject({ accepted_user_id: created[0]?.id });
    expect(inviteRow(invite.id).accepted_at).not.toBeNull();
    expect(await findSignupInvite(env.DB, { email: "ada@work.example" })).toBeNull();
  });

  it("keeps the other verified emails in the server-side record only, capped", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      email: `ada+${i}@example.com`,
      primary: false,
      verified: true,
    }));
    github.emails = [
      { email: "unverified@example.com", primary: false, verified: false },
      ...many,
      PRIMARY,
    ];
    const res = await githubCallback();
    const pending = cookieValue(res, "stratum_pending_signup") ?? "";
    expect(pending).toMatch(/^[0-9a-f]{64}$/);
    // The cookie is only the random token; the addresses stay in KV.
    expect(res.headers.get("Location")).toBe("/auth/signup/complete");
    const record = JSON.parse(kv.store.get(`pending_signup:${pending}`) ?? "{}") as {
      email: string;
      otherVerifiedEmails: string[];
    };
    expect(record.email).toBe("ada@personal.example");
    // 20 verified emails at most, the primary among them, in GitHub's order.
    expect(record.otherVerifiedEmails).toHaveLength(19);
    expect(record.otherVerifiedEmails[0]).toBe("ada+0@example.com");
    expect(record.otherVerifiedEmails).not.toContain("unverified@example.com");
    expect(record.otherVerifiedEmails).not.toContain("ada@personal.example");
  });

  it("does not match an invite past the cap", async () => {
    await createSignupInvite(env.DB, { email: "ada+25@example.com" });
    github.emails = [
      PRIMARY,
      ...Array.from({ length: 30 }, (_, i) => ({
        email: `ada+${i}@example.com`,
        primary: false,
        verified: true,
      })),
    ];
    const { text } = await startSignup();
    expect(text).toContain("Invite-only for now");
  });

  it("never counts an unverified email that is invited", async () => {
    const invite = await createSignupInvite(env.DB, { email: "ada@work.example" });
    github.emails = [PRIMARY, { email: "ada@work.example", primary: false, verified: false }];

    const { pending, text } = await startSignup();
    expect(text).toContain("Invite-only for now");
    expect(text).toContain(NOT_INVITED_LINE);

    // The POST checks again and refuses too.
    const res = await submitUsername(pending, "ada");
    expect(res.headers.get("Location")).toContain("error=not_invited");
    expect(users()).toHaveLength(0);
    expect(inviteRow(invite.id).accepted_at).toBeNull();
  });

  it("keeps the refusal, naming what it checked, and points at the email link", async () => {
    github.emails = [PRIMARY, { email: "ada@other.example", primary: false, verified: true }];
    const { text } = await startSignup();
    expect(text).toContain("Invite-only for now");
    expect(text).toContain(`${NOT_INVITED_LINE} ${HINT}`);
  });

  it("prefers the primary email when it and a secondary are both invited", async () => {
    const primaryInvite = await createSignupInvite(env.DB, { email: "ada@personal.example" });
    const secondaryInvite = await createSignupInvite(env.DB, { email: "ada@work.example" });
    github.emails = [{ email: "ada@work.example", primary: false, verified: true }, PRIMARY];

    const { pending } = await startSignup();
    await submitUsername(pending, "ada");
    expect(users()[0]?.email).toBe("ada@personal.example");
    expect(inviteRow(primaryInvite.id).accepted_at).not.toBeNull();
    expect(inviteRow(secondaryInvite.id).accepted_at).toBeNull();
  });

  it("takes the first invited secondary email in GitHub's order", async () => {
    await createSignupInvite(env.DB, { email: "ada@second.example" });
    await createSignupInvite(env.DB, { email: "ada@first.example" });
    github.emails = [
      PRIMARY,
      { email: "ada@first.example", primary: false, verified: true },
      { email: "ada@second.example", primary: false, verified: true },
    ];
    const { pending } = await startSignup();
    await submitUsername(pending, "ada");
    expect(users()[0]?.email).toBe("ada@first.example");
  });

  it("admits an org's invite to a secondary verified email and joins the org", async () => {
    seedUser("usr_owner", "owner@example.com", "owner", null);
    raw
      .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
      .run("org_acme", "Acme", "acme", "usr_owner");
    raw
      .prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)")
      .run("org_acme", "usr_owner", "admin");
    await createOrgInvite(env.DB, {
      orgId: "org_acme",
      role: "member",
      invitedBy: "usr_owner",
      limit: 10,
      email: "ada@work.example",
    });
    github.emails = [PRIMARY, { email: "ada@work.example", primary: false, verified: true }];

    const { pending } = await startSignup();
    await submitUsername(pending, "ada");
    const created = users().find((u) => u.username === "ada");
    expect(created?.email).toBe("ada@work.example");
    const member = raw
      .prepare("SELECT 1 AS ok FROM org_members WHERE org_id = ? AND user_id = ?")
      .get("org_acme", created?.id ?? "");
    expect(member).toBeDefined();
  });

  it("refuses when the invited address already belongs to another account", async () => {
    seedUser("usr_other", "ada@work.example", "someone", null);
    const invite = await createSignupInvite(env.DB, { email: "ada@work.example" });
    github.emails = [PRIMARY, { email: "ada@work.example", primary: false, verified: true }];

    const { pending } = await startSignup();
    const res = await submitUsername(pending, "ada");
    expect(res.headers.get("Location")).toContain("error=email_exists");
    expect(cookieValue(res, "stratum_session")).toBeUndefined();

    // No second account, nothing attached to the existing one, invite unused.
    expect(users()).toEqual([
      { id: "usr_other", email: "ada@work.example", username: "someone", github_id: null },
    ]);
    expect(inviteRow(invite.id).accepted_at).toBeNull();

    const page = await call("/auth/signup/complete?error=email_exists&username=ada", {
      headers: { Cookie: `stratum_pending_signup=${pending}`, Accept: "text/html" },
    });
    expect(textOf(await page.text())).toContain(
      "An account with this email already exists. Please sign in instead.",
    );
  });

  it("uses an invite once: a second GitHub account with the same address is refused", async () => {
    const invite = await createSignupInvite(env.DB, { email: "ada@work.example" });
    github.emails = [PRIMARY, { email: "ada@work.example", primary: false, verified: true }];
    const first = await startSignup();

    // Another GitHub account lists the same verified address, and parks its
    // sign-up while the first is still choosing a name.
    github = {
      id: GITHUB_ID + 1,
      login: "ada-two",
      emails: [
        { email: "two@personal.example", primary: true, verified: true },
        { email: "ada@work.example", primary: false, verified: true },
      ],
    };
    const second = await startSignup();

    await submitUsername(first.pending, "ada");
    const res = await submitUsername(second.pending, "ada-two");
    expect(res.headers.get("Location")).toContain("error=");
    expect(users()).toHaveLength(1);
    expect(inviteRow(invite.id).accepted_user_id).toBe(users()[0]?.id);
  });
});

describe("existing accounts sign in as before (SI-276)", () => {
  it("signs in an account linked by GitHub id, whatever secondary is invited", async () => {
    seedUser("usr_ada", "ada@personal.example", "ada", String(GITHUB_ID));
    const invite = await createSignupInvite(env.DB, { email: "ada@work.example" });
    github.emails = [PRIMARY, { email: "ada@work.example", primary: false, verified: true }];

    const res = await githubCallback();
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).not.toBe("/auth/signup/complete");
    expect(cookieValue(res, "stratum_session")).toBeDefined();
    expect(cookieValue(res, "stratum_pending_signup")).toBeUndefined();
    expect(users()).toHaveLength(1);
    expect(users()[0]?.email).toBe("ada@personal.example");
    expect(inviteRow(invite.id).accepted_at).toBeNull();
  });

  it("links an account by the primary verified email only, as before", async () => {
    seedUser("usr_ada", "ada@personal.example", "ada", null);
    github.emails = [{ email: "ada@work.example", primary: false, verified: true }, PRIMARY];

    const res = await githubCallback();
    expect(cookieValue(res, "stratum_session")).toBeDefined();
    expect(users()).toEqual([
      {
        id: "usr_ada",
        email: "ada@personal.example",
        username: "ada",
        github_id: String(GITHUB_ID),
      },
    ]);
  });

  it("does not link an account that has only a secondary verified email", async () => {
    seedUser("usr_work", "ada@work.example", "ada-work", null);
    github.emails = [PRIMARY, { email: "ada@work.example", primary: false, verified: true }];

    const res = await githubCallback();
    // A first-time identity, parked for a username; the other account untouched.
    expect(res.headers.get("Location")).toBe("/auth/signup/complete");
    expect(cookieValue(res, "stratum_session")).toBeUndefined();
    expect(users()[0]?.github_id).toBeNull();
  });
});
