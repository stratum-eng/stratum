/**
 * The marker a GitHub grant revoke leaves while it runs, and the notice a
 * connection it ended leaves for its person (SI-451). The flows that use them
 * are covered in tests/github-account-connection.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkGitHubUserToken } from "../src/github/user-access";
import {
  clearConnectionReset,
  clearGrantRevoking,
  grantRevokedSince,
  markGrantRevoking,
  noteConnectionReset,
  noteGrantRevoked,
  readConnectionReset,
  waitForGrantRevoke,
} from "../src/services/github-grant-revoke-guard";
import {
  resetIfEndedByGrantRevoke,
  revokeDroppedConnections,
} from "../src/services/github-pr-author";
import {
  connectionsForGitHubUser,
  decryptConnectionAccessToken,
  deleteConnectionIfUnchanged,
  saveConnection,
} from "../src/storage/github-user-connections";
import { encryptToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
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
};

const broken = {
  get: async () => {
    throw new Error("kv down");
  },
  put: async () => {
    throw new Error("kv down");
  },
  delete: async () => {
    throw new Error("kv down");
  },
} as unknown as KVNamespace;

describe("the grant revoke marker", () => {
  it("is set with KV's shortest expiry and cleared", async () => {
    const kv = makeFakeKV();
    const put = vi.spyOn(kv, "put");
    expect(await markGrantRevoking(kv, "4242", logger)).toBe(true);
    expect(put).toHaveBeenCalledWith("github_grant_revoke:4242", "1", { expirationTtl: 60 });
    await clearGrantRevoking(kv, "4242", logger);
    expect(kv.store.size).toBe(0);
  });

  it("reports a marker it could not write, and never throws", async () => {
    expect(await markGrantRevoking(broken, "4242", logger)).toBe(false);
    await expect(clearGrantRevoking(broken, "4242", logger)).resolves.toBeUndefined();
  });

  it("is not waited on when there is none", async () => {
    const sleep = vi.fn(async () => {});
    expect(await waitForGrantRevoke(makeFakeKV(), "4242", logger, { sleep })).toBe("clear");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("is waited on until the revoke clears it", async () => {
    const kv = makeFakeKV();
    await markGrantRevoking(kv, "4242", logger);
    let polls = 0;
    const sleep = vi.fn(async () => {
      polls += 1;
      if (polls === 3) await clearGrantRevoking(kv, "4242", logger);
    });
    expect(await waitForGrantRevoke(kv, "4242", logger, { sleep })).toBe("waited");
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("stops waiting after the timeout and lets the connect go ahead", async () => {
    const kv = makeFakeKV();
    await markGrantRevoking(kv, "4242", logger);
    const sleep = vi.fn(async () => {});
    expect(
      await waitForGrantRevoke(kv, "4242", logger, { sleep, timeoutMs: 2000, pollMs: 500 }),
    ).toBe("timed_out");
    expect(sleep).toHaveBeenCalledTimes(4);
  });

  it("is not waited on when KV can't be read", async () => {
    expect(await waitForGrantRevoke(broken, "4242", logger)).toBe("unknown");
  });

  it("is only for the GitHub user it names", async () => {
    const kv = makeFakeKV();
    await markGrantRevoking(kv, "4242", logger);
    expect(await waitForGrantRevoke(kv, "5151", logger)).toBe("clear");
  });
});

describe("the connection reset notice", () => {
  it("is noted, read and cleared per person", async () => {
    const kv = makeFakeKV();
    expect(await readConnectionReset(kv, "usr_alice", logger)).toBe(false);
    await noteConnectionReset(kv, "usr_alice", logger);
    expect(await readConnectionReset(kv, "usr_alice", logger)).toBe(true);
    expect(await readConnectionReset(kv, "usr_bob", logger)).toBe(false);
    await clearConnectionReset(kv, "usr_alice", logger);
    expect(await readConnectionReset(kv, "usr_alice", logger)).toBe(false);
  });

  it("reads as no notice when KV fails, and never throws", async () => {
    expect(await readConnectionReset(broken, "usr_alice", logger)).toBe(false);
    await expect(noteConnectionReset(broken, "usr_alice", logger)).resolves.toBeUndefined();
    await expect(clearConnectionReset(broken, "usr_alice", logger)).resolves.toBeUndefined();
  });
});

describe("asking GitHub whether a user token still works", () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });
  const answer = (status: number | "network") => {
    globalThis.fetch = (async () => {
      if (status === "network") throw new TypeError("network down");
      return new Response("{}", { status });
    }) as typeof fetch;
  };

  it("is valid on 200, rejected only on 401, and unknown otherwise", async () => {
    answer(200);
    expect(await checkGitHubUserToken("tok", logger)).toBe("valid");
    answer(401);
    expect(await checkGitHubUserToken("tok", logger)).toBe("rejected");
    answer(503);
    expect(await checkGitHubUserToken("tok", logger)).toBe("unknown");
    answer("network");
    expect(await checkGitHubUserToken("tok", logger)).toBe("unknown");
  });
});

describe("a GitHub account's stored connections", () => {
  it("are listed, read, and removed only while unchanged", async () => {
    const { db, raw } = makeSqliteD1();
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_a", "a@example.com", "a", "h");
    raw
      .prepare(
        `INSERT INTO github_user_connections (user_id, github_user_id, github_login, access_token)
         VALUES ('usr_a', '4242', 'user4242', 'ciphertext-1')`,
      )
      .run();
    const listed = await connectionsForGitHubUser(db, "4242", logger);
    expect(listed).toEqual({
      success: true,
      data: [{ userId: "usr_a", encryptedAccessToken: "ciphertext-1" }],
    });
    expect(await connectionsForGitHubUser(db, "5151", logger)).toEqual({ success: true, data: [] });
    // Not something this secret encrypted.
    expect(
      await decryptConnectionAccessToken(
        { userId: "usr_a", encryptedAccessToken: "ciphertext-1" },
        "a-long-random-secret-for-user-tokens",
      ),
    ).toBeNull();
    // Reconnected since: a different token is on record, so nothing goes.
    expect(
      await deleteConnectionIfUnchanged(
        db,
        { userId: "usr_a", encryptedAccessToken: "ciphertext-0" },
        logger,
      ),
    ).toEqual({ success: true, data: false });
    expect(
      await deleteConnectionIfUnchanged(
        db,
        { userId: "usr_a", encryptedAccessToken: "ciphertext-1" },
        logger,
      ),
    ).toEqual({ success: true, data: true });
  });

  it("reports D1 failures, and reads sparse answers as nothing", async () => {
    const failing = makeThrowingD1(new Error("d1 down"));
    expect((await connectionsForGitHubUser(failing, "4242", logger)).success).toBe(false);
    expect(
      (
        await deleteConnectionIfUnchanged(
          failing,
          { userId: "u", encryptedAccessToken: "c" },
          logger,
        )
      ).success,
    ).toBe(false);
    const sparse = makeSparseD1();
    expect(await connectionsForGitHubUser(sparse, "4242", logger)).toEqual({
      success: true,
      data: [],
    });
    expect(
      await deleteConnectionIfUnchanged(sparse, { userId: "u", encryptedAccessToken: "c" }, logger),
    ).toEqual({ success: true, data: false });
  });
});

describe("the record of a finished grant revoke", () => {
  it("is kept for five minutes and compared with when a connect began", async () => {
    const kv = makeFakeKV();
    const put = vi.spyOn(kv, "put");
    expect(await grantRevokedSince(kv, "4242", 1_000_000, logger)).toBe(false);
    await noteGrantRevoked(kv, "4242", 1_000_000, logger);
    expect(put).toHaveBeenCalledWith("github_grant_revoked:4242", "1000000", {
      expirationTtl: 300,
    });
    // Ended after the connect began, or within the clock slack of it.
    expect(await grantRevokedSince(kv, "4242", 999_000, logger)).toBe(true);
    expect(await grantRevokedSince(kv, "4242", 1_001_500, logger)).toBe(true);
    // Ended well before the connect began: its token came after the revoke.
    expect(await grantRevokedSince(kv, "4242", 1_010_000, logger)).toBe(false);
    expect(await grantRevokedSince(kv, "5151", 0, logger)).toBe(false);
  });

  it("counts as recent when it can't be read or makes no sense, and never throws", async () => {
    expect(await grantRevokedSince(broken, "4242", 0, logger)).toBe(true);
    await expect(noteGrantRevoked(broken, "4242", 1, logger)).resolves.toBeUndefined();
    const kv = makeFakeKV();
    kv.store.set("github_grant_revoked:4242", "not-a-time");
    expect(await grantRevokedSince(kv, "4242", 0, logger)).toBe(true);
  });
});

describe("a connection that checks itself after a late grant revoke", () => {
  const SECRET = "a-long-random-secret-for-user-tokens";
  const config = { oauth: { clientId: "id", clientSecret: "secret" }, secret: SECRET };
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });
  const github = (status: number) => {
    const fetch = vi.fn(async () => new Response("{}", { status }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    return fetch;
  };

  async function setup(token = "fresh-token") {
    const { db, raw } = makeSqliteD1();
    raw
      .prepare(
        "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run("usr_a", "a@example.com", "a", "h", "4242");
    const saved = await saveConnection(
      db,
      SECRET,
      { userId: "usr_a", githubUserId: "4242", githubLogin: "user4242", accessToken: token },
      logger,
      async () => {},
    );
    expect(saved).toEqual({ success: true, data: undefined });
    const kv = makeFakeKV();
    const env = { DB: db, STATE: kv, GITHUB_CLIENT_ID: "x" } as unknown as Parameters<
      typeof resetIfEndedByGrantRevoke
    >[0];
    const count = () =>
      (raw.prepare("SELECT COUNT(*) AS n FROM github_user_connections").get() as { n: number }).n;
    return { db, kv, env, count };
  }
  const connection = { userId: "usr_a", githubUserId: "4242", accessToken: "fresh-token" };

  it("is removed with a notice when GitHub rejects its token", async () => {
    const { kv, env, count } = await setup();
    await noteGrantRevoked(kv, "4242", 2_000, logger);
    const fetch = github(401);
    expect(await resetIfEndedByGrantRevoke(env, config, connection, 1_000, logger)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(count()).toBe(0);
    expect(await readConnectionReset(kv, "usr_a", logger)).toBe(true);
  });

  it("is not checked when no revoke ended after it began", async () => {
    const { kv, env, count } = await setup();
    const fetch = github(401);
    expect(await resetIfEndedByGrantRevoke(env, config, connection, 1_000, logger)).toBe(false);
    await noteGrantRevoked(kv, "4242", 1_000, logger);
    expect(await resetIfEndedByGrantRevoke(env, config, connection, 60_000, logger)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(count()).toBe(1);
  });

  it("is kept when GitHub honours its token or can't be asked", async () => {
    const { kv, env, count } = await setup();
    await noteGrantRevoked(kv, "4242", 2_000, logger);
    github(200);
    expect(await resetIfEndedByGrantRevoke(env, config, connection, 1_000, logger)).toBe(false);
    github(503);
    expect(await resetIfEndedByGrantRevoke(env, config, connection, 1_000, logger)).toBe(false);
    expect(count()).toBe(1);
    expect(await readConnectionReset(kv, "usr_a", logger)).toBe(false);
  });

  it("leaves a newer connection alone, and does nothing without KV or with D1 down", async () => {
    const { kv, env, count } = await setup("newer-token");
    // Another account's stale row for the same GitHub user is not this one.
    expect(
      await resetIfEndedByGrantRevoke(
        env,
        config,
        { ...connection, userId: "usr_other" },
        1_000,
        logger,
      ),
    ).toBe(false);
    await noteGrantRevoked(kv, "4242", 2_000, logger);
    github(401);
    // The row on record holds a token made since, not the one checked.
    expect(await resetIfEndedByGrantRevoke(env, config, connection, 1_000, logger)).toBe(false);
    expect(count()).toBe(1);
    const noKv = { ...env, STATE: undefined };
    expect(await resetIfEndedByGrantRevoke(noKv, config, connection, 1_000, logger)).toBe(false);
    const d1Down = { ...env, DB: makeThrowingD1(new Error("d1 down")) };
    expect(await resetIfEndedByGrantRevoke(d1Down, config, connection, 1_000, logger)).toBe(false);
    expect(await readConnectionReset(kv, "usr_a", logger)).toBe(false);
  });

  it("reports no reset when the conditional delete removes nothing", async () => {
    const { db, kv, env } = await setup();
    await noteGrantRevoked(kv, "4242", 2_000, logger);
    github(401);
    // A reconnect replaces the row between the read and the delete.
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) =>
          sql.startsWith("DELETE")
            ? target.prepare("DELETE FROM github_user_connections WHERE 0 = ?1 AND 0 = ?2")
            : target.prepare(sql);
      },
    });
    expect(
      await resetIfEndedByGrantRevoke({ ...env, DB: racing }, config, connection, 1_000, logger),
    ).toBe(false);
    expect(await readConnectionReset(kv, "usr_a", logger)).toBe(false);
  });
});

describe("the check after a grant revoke, on connections stored meanwhile", () => {
  const SECRET = "a-long-random-secret-for-user-tokens";
  const SALT = "stratum-github-user-connection-salt";
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  async function run(options: { kv?: KVNamespace; failRead?: boolean }) {
    const { db, raw } = makeSqliteD1();
    for (const [id, github] of [
      ["usr_a", "4242"],
      ["usr_b", "5151"],
    ] as const) {
      raw
        .prepare(
          "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, `${id}@example.com`, id, `h-${id}`, github);
    }
    const late = await encryptToken("late-token", SECRET, SALT);
    // GitHub revokes the grant; meanwhile two connections were stored: one
    // whose token GitHub ended with it, and one under a rotated secret.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (init?.method === "DELETE" && url.pathname.endsWith("/grant")) {
        raw
          .prepare(
            `INSERT INTO github_user_connections (user_id, github_user_id, github_login, access_token)
             VALUES ('usr_a', '4242', 'u', ?), ('usr_b', '4242', 'u', 'not-ours')`,
          )
          .run(late);
        return new Response(null, { status: 204 });
      }
      return new Response("{}", { status: 401 });
    }) as typeof fetch;
    const reads = options.failRead
      ? new Proxy(db, {
          get(target, prop, receiver) {
            if (prop !== "prepare") return Reflect.get(target, prop, receiver);
            return (sql: string) =>
              sql.startsWith("SELECT user_id, access_token")
                ? makeThrowingD1(new Error("d1 down")).prepare(sql)
                : target.prepare(sql);
          },
        })
      : db;
    const env = {
      DB: reads,
      STATE: options.kv,
      GITHUB_CLIENT_ID: "sign-in-app",
      GITHUB_APP_CLIENT_ID: "connect-app",
      GITHUB_APP_CLIENT_SECRET: "secret",
      GITHUB_USER_TOKEN_SECRET: SECRET,
    } as unknown as Parameters<typeof revokeDroppedConnections>[0];
    await revokeDroppedConnections(
      env,
      logger,
    )([
      {
        userId: "usr_a",
        githubUserId: "4242",
        encryptedAccessToken: await encryptToken("old-token", SECRET, SALT),
        encryptedRefreshToken: null,
        accessExpiresAt: null,
      },
    ]);
    return raw
      .prepare("SELECT user_id FROM github_user_connections ORDER BY user_id")
      .all()
      .map((row) => (row as { user_id: string }).user_id);
  }

  it("removes the one GitHub ended, keeps the one it can't read, and notes nothing without KV", async () => {
    expect(await run({})).toEqual(["usr_b"]);
  });

  it("notes the reset when KV is there", async () => {
    const kv = makeFakeKV();
    expect(await run({ kv })).toEqual(["usr_b"]);
    expect(await readConnectionReset(kv, "usr_a", logger)).toBe(true);
    expect(await grantRevokedSince(kv, "4242", 0, logger)).toBe(true);
  });

  it("leaves everything when the connections can't be read", async () => {
    expect(await run({ failRead: true })).toEqual(["usr_a", "usr_b"]);
  });
});
