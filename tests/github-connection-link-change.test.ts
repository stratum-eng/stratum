/**
 * A stored GitHub connection belongs to the GitHub account the Stratum account
 * is linked to (`users.github_id`), and to no other: it ends when that link
 * changes, and no second Stratum account can hold one for the same GitHub
 * account.
 *
 * Every connection a write removes has its token revoked at GitHub once the
 * write commits (SI-441). GitHub is replaced at `globalThis.fetch`, and every
 * revocation it is asked for is recorded with the token it named.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeGitHubToken } from "../src/github/client";
import { revokeDroppedConnections } from "../src/services/github-pr-author";
import {
  type DroppedConnectionsHandler,
  readConnection,
  saveConnection,
} from "../src/storage/github-user-connections";
import { linkGitHub, signInGitHubUser } from "../src/storage/users";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const SECRET = "a-long-random-secret-for-user-tokens";
const CLIENT_ID = "Iv1.linkchange";
const CLIENT_SECRET = "link-change-client-secret";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const ENV = {
  GITHUB_APP_CLIENT_ID: CLIENT_ID,
  GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
  GITHUB_USER_TOKEN_SECRET: SECRET,
} as Pick<Env, "GITHUB_APP_CLIENT_ID" | "GITHUB_APP_CLIENT_SECRET" | "GITHUB_USER_TOKEN_SECRET">;

/** GitHub's token- and grant-revocation endpoints, scripted. */
const github = {
  /** The access token named by each revocation GitHub was asked for, in order. */
  revoked: [] as string[],
  /** Each revocation GitHub was asked for: which endpoint, and the token it named. */
  calls: [] as Array<{ endpoint: "grant" | "token"; token: string }>,
  /** How GitHub answers: an HTTP status, or "network" for a transport failure. */
  answer: 204 as number | "network",
  /** How the grant endpoint answers, when it differs from `answer`. */
  grantAnswer: undefined as number | "network" | undefined,
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  github.revoked = [];
  github.calls = [];
  github.answer = 204;
  github.grantAnswer = undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const endpoint =
      url.pathname === `/applications/${CLIENT_ID}/token`
        ? "token"
        : url.pathname === `/applications/${CLIENT_ID}/grant`
          ? "grant"
          : null;
    if (init?.method !== "DELETE" || url.origin !== "https://api.github.com" || !endpoint) {
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url.href}`);
    }
    expect(new Headers(init.headers).get("Authorization")).toBe(
      `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`,
    );
    const body = JSON.parse(String(init.body)) as { access_token: string };
    github.revoked.push(body.access_token);
    github.calls.push({ endpoint, token: body.access_token });
    const answer =
      endpoint === "grant" && github.grantAnswer !== undefined ? github.grantAnswer : github.answer;
    if (answer === "network") throw new TypeError("network down");
    return new Response(answer === 204 ? null : JSON.stringify({ message: "x" }), {
      status: answer,
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
});

/** The handler production passes: revoke at (the scripted) GitHub, awaited. */
function revokeIn(db: D1Database): DroppedConnectionsHandler {
  return (dropped) => revokeDroppedConnections({ ...ENV, DB: db }, logger)(dropped);
}

/** Every log line written, to look for tokens in. */
function everyLogLine(): string {
  const levels = [logger.trace, logger.debug, logger.info, logger.warn, logger.error];
  return JSON.stringify(levels.map((fn) => vi.mocked(fn).mock.calls));
}

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

function seedUser(raw: Raw, id: string, githubId: string | null): void {
  raw
    .prepare(
      "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, `${id}@example.com`, id.replace(/_/g, "-"), `hash_${id}`, githubId);
}

function connections(raw: Raw): Array<{ user_id: string; github_user_id: string }> {
  return raw
    .prepare("SELECT user_id, github_user_id FROM github_user_connections ORDER BY user_id")
    .all() as Array<{ user_id: string; github_user_id: string }>;
}

async function connect(db: D1Database, userId: string, githubUserId: string, round = "") {
  return saveConnection(
    db,
    SECRET,
    {
      userId,
      githubUserId,
      githubLogin: `user${githubUserId}`,
      accessToken: `ghu_token_for_${userId}_${githubUserId}${round}`,
      refreshToken: `ghr_refresh_for_${userId}_${githubUserId}${round}`,
      accessExpiresAt: 2_000_000_000,
    },
    logger,
    revokeIn(db),
  );
}

/** A row written as the code before this change could leave one: no check at all. */
function insertRawConnection(raw: Raw, userId: string, githubUserId: string): void {
  raw
    .prepare(
      `INSERT INTO github_user_connections (user_id, github_user_id, github_login, access_token)
       VALUES (?, ?, ?, 'ciphertext')`,
    )
    .run(userId, githubUserId, `user${githubUserId}`);
}

describe("changing the GitHub account an account is linked to", () => {
  it("linkGitHub to a different GitHub id removes the connection made as the old one", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    const linked = await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db));
    expect(linked.success).toBe(true);

    expect(connections(raw)).toEqual([]);
    const read = await readConnection(db, SECRET, "usr_a", logger);
    expect(read.success && read.data).toBeNull();
    // Revoked once, after the batch: nothing on record names it any more.
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_1001"]);
  });

  it("linkGitHub to the same GitHub id keeps the connection", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    expect(
      (await linkGitHub(db, "usr_a", "1001", "renamed-login", logger, revokeIn(db))).success,
    ).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_a", github_user_id: "1001" }]);
    expect(github.revoked).toEqual([]);
  });

  it("leaves both the link and the connection alone when the new link is refused", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "2002");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    // users.github_id is unique: 2002 is already usr_b's.
    const linked = await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db));
    expect(linked.success).toBe(false);

    expect(connections(raw)).toEqual([{ user_id: "usr_a", github_user_id: "1001" }]);
    // The batch rolled back, so the token is still stored and still in use.
    expect(github.revoked).toEqual([]);
    const row = raw.prepare("SELECT github_id FROM users WHERE id = 'usr_a'").get() as {
      github_id: string;
    };
    expect(row.github_id).toBe("1001");
  });

  it("a GitHub sign-in matched by email that links a different GitHub id ends the old connection", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    const signedIn = await signInGitHubUser(
      db,
      { githubId: "2002", email: "usr_a@example.com", username: "user2002" },
      logger,
      revokeIn(db),
    );
    expect(signedIn.success && signedIn.data?.githubId).toBe("2002");

    expect(connections(raw)).toEqual([]);
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_1001"]);
  });

  it("storeGitHubToken with a different GitHub id removes the connection made as the old one", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    const stored = await storeGitHubToken(
      db,
      "usr_a",
      { accessToken: "gho_legacy" },
      "2002",
      "user2002",
      SECRET,
      logger,
      revokeIn(db),
    );
    expect(stored).toBe(true);

    expect(connections(raw)).toEqual([]);
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_1001"]);
  });

  it("storeGitHubToken with the same GitHub id keeps the connection", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    expect(
      await storeGitHubToken(
        db,
        "usr_a",
        { accessToken: "gho_legacy" },
        "1001",
        "u",
        SECRET,
        logger,
        revokeIn(db),
      ),
    ).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_a", github_user_id: "1001" }]);
    expect(github.revoked).toEqual([]);
  });
});

describe("saveConnection", () => {
  it("refuses a second Stratum account a connection for a GitHub id held by another account", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "2002");
    expect((await connect(db, "usr_b", "2002")).success).toBe(true);

    const second = await connect(db, "usr_a", "2002");
    expect(second.success).toBe(false);
    if (!second.success) {
      expect(second.error.code).toBe("CONFLICT");
      expect(second.error.statusCode).toBe(409);
      // The error names no token.
      expect(second.error.message).not.toContain("ghu_");
      expect(second.error.message).not.toContain("ghr_");
    }
    expect(connections(raw)).toEqual([{ user_id: "usr_b", github_user_id: "2002" }]);
    // usr_b's connection is untouched, so its token is not revoked.
    expect(github.revoked).toEqual([]);
  });

  it("refuses a connection for a GitHub id the account is not linked to", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_email_only", null);

    const other = await connect(db, "usr_a", "3003");
    expect(other.success).toBe(false);
    const unlinked = await connect(db, "usr_email_only", "3003");
    expect(unlinked.success).toBe(false);

    expect(connections(raw)).toEqual([]);
  });

  it("does not replace an account's working connection when it refuses", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "2002");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    expect((await connect(db, "usr_a", "2002")).success).toBe(false);

    const read = await readConnection(db, SECRET, "usr_a", logger);
    expect(read.success && read.data).toMatchObject({
      githubUserId: "1001",
      accessToken: "ghu_token_for_usr_a_1001",
    });
    expect(github.revoked).toEqual([]);
  });

  it("lets the account linked to a GitHub id connect over a stale row another account left for it", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "2002");
    // usr_a once held a connection as 2002 and has since been linked to 1001.
    insertRawConnection(raw, "usr_a", "2002");

    expect((await connect(db, "usr_b", "2002")).success).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_b", github_user_id: "2002" }]);
    // That row's "token" is not ciphertext under this secret: it is removed
    // all the same, and the log says it could not be revoked.
    expect(github.revoked).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "A removed GitHub connection does not decrypt; its token cannot be revoked",
      { userId: "usr_a" },
    );
  });

  it("still replaces the account's own earlier connection", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    const again = await saveConnection(
      db,
      SECRET,
      {
        userId: "usr_a",
        githubUserId: "1001",
        githubLogin: "user1001",
        accessToken: "ghu_second",
      },
      logger,
      revokeIn(db),
    );
    expect(again.success).toBe(true);

    const read = await readConnection(db, SECRET, "usr_a", logger);
    expect(read.success && read.data).toMatchObject({ accessToken: "ghu_second" });
    expect(connections(raw)).toHaveLength(1);
    // The pair it replaced is on record nowhere, so it is revoked.
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_1001"]);
  });
});

describe("revoking removed connections at GitHub (SI-441)", () => {
  /** usr_a held a connection as 2002, then was relinked to 1001 by an old path. */
  async function staleRowForUsrA(raw: Raw, db: D1Database): Promise<void> {
    seedUser(raw, "usr_a", "2002");
    expect((await connect(db, "usr_a", "2002")).success).toBe(true);
    raw.prepare("UPDATE users SET github_id = '1001' WHERE id = 'usr_a'").run();
  }

  it("saveConnection revokes the stale row another account left for the GitHub account", async () => {
    const { db, raw } = makeSqliteD1();
    await staleRowForUsrA(raw, db);
    seedUser(raw, "usr_b", "2002");

    expect((await connect(db, "usr_b", "2002")).success).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_b", github_user_id: "2002" }]);
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_2002"]);
    // usr_b now holds a connection for the same GitHub account: revoking the
    // whole authorization would end it too, so only the access token goes.
    expect(github.calls).toEqual([{ endpoint: "token", token: "ghu_token_for_usr_a_2002" }]);
  });

  it("saveConnection still revokes a stale row it removes when it refuses the connect itself", async () => {
    const { db, raw } = makeSqliteD1();
    await staleRowForUsrA(raw, db);
    seedUser(raw, "usr_c", "3003");

    // usr_c is not linked to 2002, so its connect is refused; usr_a's stale
    // row for 2002 goes in the same batch regardless.
    expect((await connect(db, "usr_c", "2002")).success).toBe(false);

    expect(connections(raw)).toEqual([]);
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_2002"]);
    // Nobody holds 2002 any more, so its whole authorization goes.
    expect(github.calls).toEqual([{ endpoint: "grant", token: "ghu_token_for_usr_a_2002" }]);
  });

  it("revokes once per removed connection, each with its own token", async () => {
    const { db, raw } = makeSqliteD1();
    await staleRowForUsrA(raw, db);
    seedUser(raw, "usr_b", "2002");
    expect((await connect(db, "usr_b", "2002")).success).toBe(true);
    github.revoked = [];
    github.calls = [];

    // usr_b connects again: its own earlier pair is replaced.
    expect((await connect(db, "usr_b", "2002", "_second")).success).toBe(true);
    expect(github.revoked).toEqual(["ghu_token_for_usr_b_2002"]);
    // The new pair is the same GitHub account's authorization: never the grant.
    expect(github.calls).toEqual([{ endpoint: "token", token: "ghu_token_for_usr_b_2002" }]);
  });

  it("does not revoke a replaced connection when GitHub hands back the same access token", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_b", "2002");
    expect((await connect(db, "usr_b", "2002")).success).toBe(true);
    github.revoked = [];

    expect((await connect(db, "usr_b", "2002")).success).toBe(true);
    expect(github.revoked).toEqual([]);
    expect(connections(raw)).toHaveLength(1);
  });

  it("keeps the removal and logs no token when GitHub fails or cannot be reached", async () => {
    for (const answer of [500, "network"] as const) {
      const { db, raw } = makeSqliteD1();
      seedUser(raw, "usr_a", "1001");
      expect((await connect(db, "usr_a", "1001")).success).toBe(true);
      github.answer = answer;
      vi.mocked(logger.warn).mockClear();

      const linked = await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db));

      expect(linked.success).toBe(true);
      expect(connections(raw)).toEqual([]);
      expect(github.calls.slice(-2)).toEqual([
        { endpoint: "grant", token: "ghu_token_for_usr_a_1001" },
        { endpoint: "token", token: "ghu_token_for_usr_a_1001" },
      ]);
      // The grant revoke failed, and so did the access-token revoke after it.
      expect(logger.warn).toHaveBeenCalledTimes(2);
    }
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not ask GitHub to revoke a user authorization",
      { error: "network down" },
    );
    expect(logger.warn).toHaveBeenCalledWith("Could not ask GitHub to revoke a user token", {
      error: "network down",
    });
    expect(everyLogLine()).not.toContain("ghu_");
    expect(everyLogLine()).not.toContain("ghr_");
  });

  it("counts a 404 or 422 from GitHub as already revoked", async () => {
    for (const answer of [404, 422]) {
      const { db, raw } = makeSqliteD1();
      seedUser(raw, "usr_a", "1001");
      expect((await connect(db, "usr_a", "1001")).success).toBe(true);
      github.answer = answer;

      expect(
        (await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db))).success,
      ).toBe(true);
      expect(logger.info).toHaveBeenCalledWith("GitHub reports a user authorization already gone", {
        status: answer,
      });
    }
    // One grant revoke each, and no access-token revoke after an answer of "gone".
    expect(github.calls).toEqual([
      { endpoint: "grant", token: "ghu_token_for_usr_a_1001" },
      { endpoint: "grant", token: "ghu_token_for_usr_a_1001" },
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("never fails the write when the handler throws", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    const throwing: DroppedConnectionsHandler = async () => {
      throw new Error("ghu_token_for_usr_a_1001 should never be logged");
    };

    expect((await linkGitHub(db, "usr_a", "2002", "user2002", logger, throwing)).success).toBe(
      true,
    );
    expect(connections(raw)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not hand over removed GitHub connections for revocation",
      { removed: 1, error: "Error" },
    );
    expect(everyLogLine()).not.toContain("ghu_");
  });

  it("removes the connection but revokes nothing when the feature is not configured", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    const unconfigured = revokeDroppedConnections(
      { GITHUB_USER_TOKEN_SECRET: SECRET, DB: db } as unknown as typeof ENV & { DB: D1Database },
      logger,
    );

    expect((await linkGitHub(db, "usr_a", "2002", "user2002", logger, unconfigured)).success).toBe(
      true,
    );
    expect(connections(raw)).toEqual([]);
    expect(github.revoked).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Removed GitHub connections cannot be revoked: the feature is not configured",
      { removed: 1 },
    );
  });

  it("hands revocation to waitUntil when there is one, after the write", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    const background: Promise<unknown>[] = [];

    const linked = await linkGitHub(
      db,
      "usr_a",
      "2002",
      "user2002",
      logger,
      revokeDroppedConnections({ ...ENV, DB: db }, logger, (promise) => background.push(promise)),
    );

    expect(linked.success).toBe(true);
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect(github.revoked).toEqual(["ghu_token_for_usr_a_1001"]);
  });

  it("calls no handler when nothing was removed", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    const handler = vi.fn(async () => {});

    expect((await linkGitHub(db, "usr_a", "2002", "user2002", logger, handler)).success).toBe(true);
    expect(
      await storeGitHubToken(
        db,
        "usr_a",
        { accessToken: "gho_x" },
        "2002",
        "u",
        SECRET,
        logger,
        handler,
      ),
    ).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(github.revoked).toEqual([]);
  });
});

describe("revoking a removed connection's whole authorization (SI-443)", () => {
  it("revokes the grant, not just the access token, when nobody holds that GitHub account", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    expect((await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db))).success).toBe(
      true,
    );
    expect(github.calls).toEqual([{ endpoint: "grant", token: "ghu_token_for_usr_a_1001" }]);
  });

  it("revokes only the access token while another connection holds the same GitHub account", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "3003");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    // A row an old path left: usr_b's, made as 1001.
    insertRawConnection(raw, "usr_b", "1001");

    expect((await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db))).success).toBe(
      true,
    );
    expect(connections(raw)).toEqual([{ user_id: "usr_b", github_user_id: "1001" }]);
    expect(github.calls).toEqual([{ endpoint: "token", token: "ghu_token_for_usr_a_1001" }]);
  });

  it("falls back to the access token when GitHub will not revoke the grant", async () => {
    for (const failure of [500, 401, "network"] as const) {
      const { db, raw } = makeSqliteD1();
      seedUser(raw, "usr_a", "1001");
      expect((await connect(db, "usr_a", "1001")).success).toBe(true);
      github.calls = [];
      github.grantAnswer = failure;

      expect(
        (await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(db))).success,
      ).toBe(true);
      expect(github.calls).toEqual([
        { endpoint: "grant", token: "ghu_token_for_usr_a_1001" },
        { endpoint: "token", token: "ghu_token_for_usr_a_1001" },
      ]);
    }
    expect(everyLogLine()).not.toContain("ghu_");
    expect(everyLogLine()).not.toContain(CLIENT_SECRET);
  });

  it("revokes only access tokens when it cannot tell whether another connection holds the account", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    const failingCheck = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          if (sql.includes("SELECT DISTINCT github_user_id")) throw new Error("D1 unavailable");
          return target.prepare(sql);
        };
      },
    }) as D1Database;

    expect(
      (await linkGitHub(db, "usr_a", "2002", "user2002", logger, revokeIn(failingCheck))).success,
    ).toBe(true);
    expect(github.calls).toEqual([{ endpoint: "token", token: "ghu_token_for_usr_a_1001" }]);
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to check for other GitHub connections of the same GitHub accounts",
      undefined,
      { error: "D1 unavailable" },
    );
  });

  it("revokes only access tokens when GitHub sign-in uses the same GitHub App", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);
    const sharedApp = revokeDroppedConnections(
      { ...ENV, DB: db, GITHUB_CLIENT_ID: ` ${CLIENT_ID} ` },
      logger,
    );

    expect((await linkGitHub(db, "usr_a", "2002", "user2002", logger, sharedApp)).success).toBe(
      true,
    );
    expect(github.calls).toEqual([{ endpoint: "token", token: "ghu_token_for_usr_a_1001" }]);
  });
});
