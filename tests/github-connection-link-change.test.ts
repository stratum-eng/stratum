/**
 * A stored GitHub connection belongs to the GitHub account the Stratum account
 * is linked to (`users.github_id`), and to no other: it ends when that link
 * changes, and no second Stratum account can hold one for the same GitHub
 * account.
 */
import { describe, expect, it, vi } from "vitest";
import { storeGitHubToken } from "../src/github/client";
import { readConnection, saveConnection } from "../src/storage/github-user-connections";
import { linkGitHub, signInGitHubUser } from "../src/storage/users";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const SECRET = "a-long-random-secret-for-user-tokens";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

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

async function connect(db: D1Database, userId: string, githubUserId: string) {
  return saveConnection(
    db,
    SECRET,
    {
      userId,
      githubUserId,
      githubLogin: `user${githubUserId}`,
      accessToken: `ghu_token_for_${userId}_${githubUserId}`,
      refreshToken: `ghr_refresh_for_${userId}_${githubUserId}`,
      accessExpiresAt: 2_000_000_000,
    },
    logger,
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

    const linked = await linkGitHub(db, "usr_a", "2002", "user2002", logger);
    expect(linked.success).toBe(true);

    expect(connections(raw)).toEqual([]);
    const read = await readConnection(db, SECRET, "usr_a", logger);
    expect(read.success && read.data).toBeNull();
  });

  it("linkGitHub to the same GitHub id keeps the connection", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    expect((await linkGitHub(db, "usr_a", "1001", "renamed-login", logger)).success).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_a", github_user_id: "1001" }]);
  });

  it("leaves both the link and the connection alone when the new link is refused", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "2002");
    expect((await connect(db, "usr_a", "1001")).success).toBe(true);

    // users.github_id is unique: 2002 is already usr_b's.
    const linked = await linkGitHub(db, "usr_a", "2002", "user2002", logger);
    expect(linked.success).toBe(false);

    expect(connections(raw)).toEqual([{ user_id: "usr_a", github_user_id: "1001" }]);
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
    );
    expect(signedIn.success && signedIn.data?.githubId).toBe("2002");

    expect(connections(raw)).toEqual([]);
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
    );
    expect(stored).toBe(true);

    expect(connections(raw)).toEqual([]);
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
      ),
    ).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_a", github_user_id: "1001" }]);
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
  });

  it("lets the account linked to a GitHub id connect over a stale row another account left for it", async () => {
    const { db, raw } = makeSqliteD1();
    seedUser(raw, "usr_a", "1001");
    seedUser(raw, "usr_b", "2002");
    // usr_a once held a connection as 2002 and has since been linked to 1001.
    insertRawConnection(raw, "usr_a", "2002");

    expect((await connect(db, "usr_b", "2002")).success).toBe(true);

    expect(connections(raw)).toEqual([{ user_id: "usr_b", github_user_id: "2002" }]);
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
    );
    expect(again.success).toBe(true);

    const read = await readConnection(db, SECRET, "usr_a", logger);
    expect(read.success && read.data).toMatchObject({ accessToken: "ghu_second" });
    expect(connections(raw)).toHaveLength(1);
  });
});
