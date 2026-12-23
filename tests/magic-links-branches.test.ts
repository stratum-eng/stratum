/**
 * Sign-in links (SI-420): every branch of src/storage/magic-links.ts against a
 * real SQLite D1, plus the sign-in rules that are decided in the verify route
 * rather than in storage (the address's case, an account SCIM deactivated after
 * the link was sent), run through the whole Worker on the same database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import {
  consumeMagicLink,
  createMagicLink,
  inspectMagicLink,
  MAGIC_LINK_RETENTION_SECONDS,
  type MagicLinkPayload,
  peekMagicLink,
  purgeExpiredMagicLinks,
} from "../src/storage/magic-links";
import { createOrg } from "../src/storage/orgs";
import { deprovisionUser, upsertSsoConnection } from "../src/storage/sso";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const LOGIN: MagicLinkPayload = { email: "ada@example.com", intent: "login" };

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

afterEach(() => {
  vi.clearAllMocks();
});

describe("magic-link storage", () => {
  let db: D1Database;
  let raw: Raw;

  beforeEach(() => {
    ({ db, raw } = makeSqliteD1());
  });

  function rowCount(): number {
    return (raw.prepare("SELECT COUNT(*) AS n FROM magic_links").get() as { n: number }).n;
  }

  it("stores only the token's hash, never the token", async () => {
    expect((await createMagicLink(db, "tok-plain", LOGIN, 900, logger)).success).toBe(true);
    const row = raw.prepare("SELECT token_hash, consumed FROM magic_links").get() as {
      token_hash: string;
      consumed: number;
    };
    expect(row.token_hash).toBe(await hashToken("tok-plain"));
    expect(row.token_hash).not.toContain("tok-plain");
    expect(row.consumed).toBe(0);
  });

  it("hands the payload over once, then refuses the used link", async () => {
    await createMagicLink(db, "tok-once", LOGIN, 900, logger);
    const first = await consumeMagicLink(db, "tok-once", logger);
    expect(first).toEqual({ success: true, data: LOGIN });
    const second = await consumeMagicLink(db, "tok-once", logger);
    expect(second).toEqual({ success: true, data: null });
    expect(await inspectMagicLink(db, "tok-once", logger)).toEqual({
      payload: LOGIN,
      consumed: true,
    });
  });

  it("lets exactly one of several simultaneous uses of a link succeed", async () => {
    await createMagicLink(db, "tok-race", LOGIN, 900, logger);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => consumeMagicLink(db, "tok-race", logger)),
    );
    const winners = results.filter((r) => r.success && r.data !== null);
    expect(winners).toHaveLength(1);
    expect(results.every((r) => r.success)).toBe(true);
  });

  it("refuses an expired link, and one that expires this very second", async () => {
    await createMagicLink(db, "tok-old", LOGIN, -60, logger);
    await createMagicLink(db, "tok-edge", LOGIN, 0, logger);
    expect(await consumeMagicLink(db, "tok-old", logger)).toEqual({ success: true, data: null });
    expect(await consumeMagicLink(db, "tok-edge", logger)).toEqual({ success: true, data: null });
    expect(await peekMagicLink(db, "tok-old", logger)).toEqual({ success: true, data: null });
    // Still on record (unused), so a failed verify can be audited against it.
    expect(await inspectMagicLink(db, "tok-old", logger)).toEqual({
      payload: LOGIN,
      consumed: false,
    });
  });

  it("refuses a token it never issued, and one that differs only in case", async () => {
    await createMagicLink(db, "Tok-Case", LOGIN, 900, logger);
    expect(await consumeMagicLink(db, "nope", logger)).toEqual({ success: true, data: null });
    expect(await consumeMagicLink(db, "tok-case", logger)).toEqual({ success: true, data: null });
    expect(await peekMagicLink(db, "nope", logger)).toEqual({ success: true, data: null });
    expect(await inspectMagicLink(db, "nope", logger)).toBeNull();
    // The real token still works: the wrong-case attempt spent nothing.
    expect((await consumeMagicLink(db, "Tok-Case", logger)).success).toBe(true);
    expect(await inspectMagicLink(db, "Tok-Case", logger)).toMatchObject({ consumed: true });
  });

  it("keeps the payload's address exactly as given: case is settled before the link is made", async () => {
    // The send routes lower-case the address; storage neither normalises nor
    // matches on it, so a link is found by its token alone.
    const mixed: MagicLinkPayload = { email: "Ada@Example.COM", intent: "login" };
    await createMagicLink(db, "tok-mixed", mixed, 900, logger);
    expect(await consumeMagicLink(db, "tok-mixed", logger)).toEqual({ success: true, data: mixed });
  });

  it("peeks at a live link without spending it, and sees nothing once it is used", async () => {
    const signup: MagicLinkPayload = {
      email: "new@example.com",
      intent: "agent-signup",
      agentSignupId: "as_1",
    };
    await createMagicLink(db, "tok-peek", signup, 900, logger);
    expect(await peekMagicLink(db, "tok-peek", logger)).toEqual({ success: true, data: signup });
    expect(await peekMagicLink(db, "tok-peek", logger)).toEqual({ success: true, data: signup });
    expect(await consumeMagicLink(db, "tok-peek", logger)).toEqual({ success: true, data: signup });
    expect(await peekMagicLink(db, "tok-peek", logger)).toEqual({ success: true, data: null });
  });

  it("re-issuing the same token replaces the old row rather than adding one", async () => {
    await createMagicLink(db, "tok-dup", LOGIN, 900, logger);
    await createMagicLink(db, "tok-dup", { ...LOGIN, rememberMe: false }, 900, logger);
    expect(rowCount()).toBe(1);
    expect(await peekMagicLink(db, "tok-dup", logger)).toEqual({
      success: true,
      data: { ...LOGIN, rememberMe: false },
    });
  });

  it("purges links past the retention window, used or not, and keeps the rest", async () => {
    const now = Math.floor(Date.now() / 1000);
    await createMagicLink(db, "tok-live", LOGIN, 900, logger);
    await createMagicLink(db, "tok-just-expired", LOGIN, -60, logger);
    await createMagicLink(
      db,
      "tok-ancient-used",
      LOGIN,
      -(MAGIC_LINK_RETENTION_SECONDS + 120),
      logger,
    );
    await createMagicLink(db, "tok-ancient", LOGIN, -(MAGIC_LINK_RETENTION_SECONDS + 60), logger);
    raw
      .prepare("UPDATE magic_links SET consumed = 1 WHERE token_hash = ?")
      .run(await hashToken("tok-ancient-used"));

    expect(await purgeExpiredMagicLinks(db, logger, now)).toEqual({ success: true, data: 2 });
    expect(logger.info).toHaveBeenCalledWith("Purged expired sign-in links", { purged: 2 });
    expect(rowCount()).toBe(2);
    expect(await inspectMagicLink(db, "tok-ancient", logger)).toBeNull();
    expect(await inspectMagicLink(db, "tok-just-expired", logger)).not.toBeNull();

    vi.mocked(logger.info).mockClear();
    expect(await purgeExpiredMagicLinks(db, logger)).toEqual({ success: true, data: 0 });
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("treats a winning update whose row then vanished as no link", async () => {
    // The row was purged between the UPDATE and the SELECT.
    const db = makeSparseD1({ meta: { changes: 1 } });
    expect(await consumeMagicLink(db, "tok", logger)).toEqual({ success: true, data: null });
  });

  it("reports a purge that returns no meta as nothing purged", async () => {
    expect(await purgeExpiredMagicLinks(makeSparseD1({}), logger)).toEqual({
      success: true,
      data: 0,
    });
  });

  describe("when the database fails", () => {
    for (const [label, thrown] of [
      ["an Error", new Error("D1_ERROR: boom")],
      ["a non-Error value", "boom"],
    ] as const) {
      it(`answers a 500 DATABASE_ERROR, never a payload, on ${label}`, async () => {
        const broken = makeThrowingD1(thrown);
        for (const result of [
          await createMagicLink(broken, "t", LOGIN, 900, logger),
          await consumeMagicLink(broken, "t", logger),
          await peekMagicLink(broken, "t", logger),
          await purgeExpiredMagicLinks(broken, logger),
        ]) {
          expect(result.success).toBe(false);
          if (!result.success) {
            expect(result.error.code).toBe("DATABASE_ERROR");
            expect(result.error.statusCode).toBe(500);
          }
        }
        expect(logger.error).toHaveBeenCalledTimes(4);
        const loggedError = vi.mocked(logger.error).mock.calls[0]?.[1];
        expect(loggedError).toBe(thrown instanceof Error ? thrown : undefined);
      });

      it(`reads an audit lookup that fails on ${label} as no link`, async () => {
        expect(await inspectMagicLink(makeThrowingD1(thrown), "t", logger)).toBeNull();
        expect(logger.warn).toHaveBeenCalledWith("Failed to inspect magic link for audit", {
          error: thrown instanceof Error ? thrown.message : thrown,
        });
      });
    }
  });
});

describe("magic-link sign-in through the Worker (decided in the verify route)", () => {
  const ORIGIN = "https://stratum.test";
  let env: Env;
  let raw: Raw;
  let sent: Array<{ to: string; text: string }>;

  beforeEach(async () => {
    const sqlite = makeSqliteD1();
    raw = sqlite.raw;
    sent = [];
    env = {
      DB: sqlite.db,
      STATE: makeFakeKV(),
      EMAIL: {
        send: vi.fn(async (message: { to: string; text: string }) => {
          sent.push(message);
        }),
      },
      EMAIL_FROM_ADDRESS: "noreply@stratum.test",
    } as unknown as Env;
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_ada", "ada@example.com", "ada", await hashToken("legacy-ada"));
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_olive", "olive@example.com", "olive", await hashToken("legacy-olive"));
  });

  function post(path: string, form: Record<string, string>): Promise<Response> {
    return Promise.resolve(
      app.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: {
            Origin: ORIGIN,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(form).toString(),
        }),
        env,
      ),
    );
  }

  function sessionCookie(res: Response): string | undefined {
    const match = /stratum_session=([^;]+)/.exec(res.headers.get("Set-Cookie") ?? "");
    return match?.[1] ? match[1] : undefined;
  }

  function sessionCount(userId: string): number {
    return (
      raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").get(userId) as {
        n: number;
      }
    ).n;
  }

  /** The token in the last link mailed out. */
  function lastMailedToken(): string {
    const text = sent.at(-1)?.text ?? "";
    const token = /\/auth\/email\/verify\?token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    if (!token) throw new Error("no sign-in link was mailed");
    return token;
  }

  it("mails a link for an address typed in the wrong case to the account, and it signs in", async () => {
    const asked = await post("/auth/email/send-login", { email: "  ADA@Example.COM " });
    expect(asked.status).toBe(302);
    expect(asked.headers.get("Location")).toBe("/auth/login?success=login_link_sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("ada@example.com");

    const verified = await post("/auth/email/verify", { token: lastMailedToken() });
    expect(verified.status).toBe(302);
    expect(verified.headers.get("Location")).toBe("/");
    expect(sessionCookie(verified)).toBeTruthy();
    expect(sessionCount("usr_ada")).toBe(1);
  });

  it("signs in only once when the same link is verified twice at the same time", async () => {
    await post("/auth/email/send-login", { email: "ada@example.com" });
    const token = lastMailedToken();
    const [a, b] = await Promise.all([
      post("/auth/email/verify", { token }),
      post("/auth/email/verify", { token }),
    ]);
    const locations = [a.headers.get("Location"), b.headers.get("Location")].sort();
    expect(locations).toEqual(["/", "/auth/email?error=link_expired"]);
    expect(sessionCount("usr_ada")).toBe(1);
  });

  it("refuses a link sent before SCIM deactivated the account: no session, audited", async () => {
    const org = await createOrg(env.DB, logger, "usr_olive", "Acme", "acme");
    if (!org.success) throw new Error("org setup");
    const connection = await upsertSsoConnection(env.DB, logger, {
      orgId: org.data.id,
      issuer: "https://idp.acme.example",
      clientId: "client",
      clientSecretCiphertext: "ciphertext",
      authorizationEndpoint: "https://idp.acme.example/authorize",
      tokenEndpoint: "https://idp.acme.example/token",
      jwksUri: "https://idp.acme.example/jwks",
      emailDomains: ["acme.example"],
    });
    if (!connection.success) throw new Error("connection setup");

    await post("/auth/email/send-login", { email: "ada@example.com" });
    const token = lastMailedToken();
    const deprovisioned = await deprovisionUser(
      env.DB,
      logger,
      connection.data.connection.id,
      "usr_ada",
    );
    expect(deprovisioned.success).toBe(true);

    const res = await post("/auth/email/verify", { token });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/login?error=account_disabled");
    expect(sessionCookie(res)).toBeUndefined();
    expect(sessionCount("usr_ada")).toBe(0);
    const failure = raw
      .prepare("SELECT detail FROM audit_log WHERE action = 'auth.failed' AND actor_id = 'usr_ada'")
      .get() as { detail: string } | undefined;
    expect(failure && JSON.parse(failure.detail)).toMatchObject({ reason: "account_disabled" });

    // And a fresh request for a link mails nothing (same answer as anyone).
    const before = sent.length;
    const asked = await post("/auth/email/send-login", { email: "ada@example.com" });
    expect(asked.headers.get("Location")).toBe("/auth/login?success=login_link_sent");
    expect(sent).toHaveLength(before);
  });
});
