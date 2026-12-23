/**
 * A person's stored GitHub connection (SI-430): every function of
 * src/storage/github-user-connections.ts against a real SQLite D1.
 *
 * Tokens are AES-GCM ciphertext at rest and decrypt only with the secret they
 * were written under; one refresh at a time may spend a refresh token; and a
 * disconnect, or GitHub revoking the authorization, removes the row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimRefresh,
  type DroppedConnection,
  decryptDroppedTokens,
  deleteConnection,
  deleteConnectionsForGitHubUser,
  getConnectionSummary,
  githubUsersWithConnections,
  REFRESH_LEASE_SECONDS,
  readConnection,
  releaseRefresh,
  saveConnection,
  storeRefreshedTokens,
} from "../src/storage/github-user-connections";
import { encryptToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeSparseD1, makeThrowingD1 } from "./helpers/failing-d1";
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

type Raw = ReturnType<typeof makeSqliteD1>["raw"];

/** What each write handed over as removed; revocation itself is tested elsewhere. */
const dropped = vi.fn(async (_rows: DroppedConnection[]) => {});

const SECRET = "a-long-random-secret-for-user-tokens";
const ROTATED = "a-different-secret-after-rotation";
const SALT = "stratum-github-user-connection-salt";
const ALICE = "usr_alice";
const BOB = "usr_bob";
const NOW = 1_800_000_000;

let db: D1Database;
let raw: Raw;

const aliceConnection = {
  userId: ALICE,
  githubUserId: "4242",
  githubLogin: "alice-gh",
  accessToken: "ghu_alice_access",
  refreshToken: "ghr_alice_refresh",
  accessExpiresAt: NOW + 3600,
  refreshExpiresAt: NOW + 86400,
};

async function save(connection: Parameters<typeof saveConnection>[2]): Promise<void> {
  const result = await saveConnection(db, SECRET, connection, logger, dropped);
  if (!result.success) throw result.error;
}

function rowFor(userId: string): Record<string, unknown> | undefined {
  return raw.prepare("SELECT * FROM github_user_connections WHERE user_id = ?").get(userId) as
    | Record<string, unknown>
    | undefined;
}

/** A Stratum account linked to a GitHub account, as signing in with GitHub leaves it. */
function seedUser(id: string, githubId: string | null): void {
  raw
    .prepare(
      "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, `${id}@example.com`, id.replace(/_/g, "-"), `hash_${id}`, githubId);
}

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
  // Each person connects as the GitHub account their Stratum account is linked to.
  seedUser(ALICE, aliceConnection.githubUserId);
  seedUser(BOB, "5151");
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("connecting", () => {
  it("stores both tokens encrypted and reads them back decrypted", async () => {
    await save(aliceConnection);
    const row = rowFor(ALICE);
    expect(row?.access_token).not.toContain("ghu_alice_access");
    expect(row?.refresh_token).not.toContain("ghr_alice_refresh");
    expect(JSON.stringify(row)).not.toContain("ghu_");

    const read = await readConnection(db, SECRET, ALICE, logger);
    expect(read).toEqual({
      success: true,
      data: {
        githubUserId: "4242",
        githubLogin: "alice-gh",
        connectedAt: expect.any(String),
        accessToken: "ghu_alice_access",
        refreshToken: "ghr_alice_refresh",
        accessExpiresAt: NOW + 3600,
        refreshExpiresAt: NOW + 86400,
      },
    });
  });

  it("stores a token that does not expire, with no refresh token", async () => {
    await save({
      userId: ALICE,
      githubUserId: "4242",
      githubLogin: "alice-gh",
      accessToken: "ghu_forever",
    });
    expect(rowFor(ALICE)?.refresh_token).toBeNull();
    const read = await readConnection(db, SECRET, ALICE, logger);
    expect(read.success && read.data).toEqual({
      githubUserId: "4242",
      githubLogin: "alice-gh",
      connectedAt: expect.any(String),
      accessToken: "ghu_forever",
    });
  });

  it("summarises a connection without any token", async () => {
    await save(aliceConnection);
    const summary = await getConnectionSummary(db, ALICE, logger);
    expect(summary).toEqual({
      success: true,
      data: { githubUserId: "4242", githubLogin: "alice-gh", connectedAt: expect.any(String) },
    });
  });

  it("answers null for a person who never connected", async () => {
    expect(await getConnectionSummary(db, BOB, logger)).toEqual({ success: true, data: null });
    expect(await readConnection(db, SECRET, BOB, logger)).toEqual({ success: true, data: null });
  });

  it("replaces a person's earlier connection and frees its refresh lease", async () => {
    await save(aliceConnection);
    raw
      .prepare("UPDATE github_user_connections SET refresh_lease_until = ? WHERE user_id = ?")
      .run(NOW + 100, ALICE);
    await save({ ...aliceConnection, accessToken: "ghu_second", refreshToken: undefined });
    const read = await readConnection(db, SECRET, ALICE, logger);
    expect(read.success && read.data?.accessToken).toBe("ghu_second");
    expect(read.success && read.data?.refreshToken).toBeUndefined();
    expect(rowFor(ALICE)?.refresh_lease_until).toBeNull();
    const count = raw.prepare("SELECT COUNT(*) AS n FROM github_user_connections").get() as {
      n: number;
    };
    expect(count.n).toBe(1);
  });

  it("hands over the replaced connection's token for revocation", async () => {
    await save(aliceConnection);
    dropped.mockClear();
    await save({ ...aliceConnection, accessToken: "ghu_second" });
    expect(dropped).toHaveBeenCalledTimes(1);
    const [rows] = dropped.mock.calls[0] as [DroppedConnection[]];
    expect(rows.map((row) => row.userId)).toEqual([ALICE]);
  });

  it("does not hand over a replaced connection holding the same access token it stores", async () => {
    await save(aliceConnection);
    dropped.mockClear();
    await save({ ...aliceConnection, refreshToken: "ghr_new_refresh" });
    expect(dropped).not.toHaveBeenCalled();
    const read = await readConnection(db, SECRET, ALICE, logger);
    expect(read.success && read.data?.accessToken).toBe(aliceConnection.accessToken);
  });

  // users.github_id is UNIQUE, and storage stores a connection only for the
  // account linked to that GitHub id, so a second account cannot hold one.
  it("refuses a GitHub account already connected to another Stratum account", async () => {
    await save(aliceConnection);
    const second = await saveConnection(
      db,
      SECRET,
      { ...aliceConnection, userId: BOB, accessToken: "ghu_bob_access" },
      logger,
      dropped,
    );
    expect(second.success).toBe(false);
    if (second.success) return;
    expect(second.error.code).toBe("CONFLICT");
    expect(rowFor(BOB)).toBeUndefined();
    const rows = raw
      .prepare("SELECT user_id FROM github_user_connections WHERE github_user_id = ?")
      .all("4242");
    expect(rows).toEqual([{ user_id: ALICE }]);
  });

  it("keeps two people's connections to different GitHub accounts apart", async () => {
    await save(aliceConnection);
    await save({
      userId: BOB,
      githubUserId: "5151",
      githubLogin: "bob-gh",
      accessToken: "ghu_bob_access",
    });
    const alice = await readConnection(db, SECRET, ALICE, logger);
    const bob = await readConnection(db, SECRET, BOB, logger);
    expect(alice.success && alice.data?.accessToken).toBe("ghu_alice_access");
    expect(bob.success && bob.data?.accessToken).toBe("ghu_bob_access");
  });
});

describe("a stored connection that no longer decrypts", () => {
  it("is an error, not 'not connected', after the secret is rotated", async () => {
    await save(aliceConnection);
    const read = await readConnection(db, ROTATED, ALICE, logger);
    expect(read.success).toBe(false);
    if (read.success) return;
    expect(read.error.code).toBe("STORAGE_ERROR");
    expect(read.error.message).toBe("The stored GitHub connection could not be read");
    // The summary reads no token, so it still shows who they are connected as.
    const summary = await getConnectionSummary(db, ALICE, logger);
    expect(summary.success && summary.data?.githubLogin).toBe("alice-gh");
  });

  it("is an error when only the refresh token fails to decrypt", async () => {
    await save(aliceConnection);
    raw
      .prepare("UPDATE github_user_connections SET refresh_token = ? WHERE user_id = ?")
      .run(await encryptToken("ghr_other", ROTATED, SALT), ALICE);
    const read = await readConnection(db, SECRET, ALICE, logger);
    expect(read.success).toBe(false);
  });

  it("does not decrypt under another feature's salt", async () => {
    await save(aliceConnection);
    raw
      .prepare("UPDATE github_user_connections SET access_token = ? WHERE user_id = ?")
      .run(await encryptToken("ghu_reused", SECRET), ALICE);
    expect((await readConnection(db, SECRET, ALICE, logger)).success).toBe(false);
  });
});

describe("refreshing", () => {
  const expiry = aliceConnection.accessExpiresAt;

  beforeEach(async () => {
    await save(aliceConnection);
  });

  async function claim(nowSeconds: number, readExpiry = expiry): Promise<boolean> {
    const result = await claimRefresh(db, ALICE, nowSeconds, readExpiry, logger);
    if (!result.success) throw result.error;
    return result.data;
  }

  it("gives the lease to one caller at a time, until it lapses", async () => {
    expect(await claim(NOW)).toBe(true);
    expect(rowFor(ALICE)?.refresh_lease_until).toBe(NOW + REFRESH_LEASE_SECONDS);
    expect(await claim(NOW + 1)).toBe(false);
    expect(await claim(NOW + REFRESH_LEASE_SECONDS)).toBe(true);
  });

  it("refuses a caller that read tokens another refresh has since replaced", async () => {
    expect(await claim(NOW)).toBe(true);
    const stored = await storeRefreshedTokens(
      db,
      SECRET,
      ALICE,
      {
        accessToken: "ghu_refreshed",
        refreshToken: "ghr_refreshed",
        accessExpiresAt: expiry + 3600,
        refreshExpiresAt: NOW + 2 * 86400,
      },
      logger,
    );
    expect(stored.success).toBe(true);
    expect(rowFor(ALICE)?.refresh_lease_until).toBeNull();
    // The lease is free again, but this caller holds the retired pair.
    expect(await claim(NOW + 1, expiry)).toBe(false);
    expect(await claim(NOW + 1, expiry + 3600)).toBe(true);

    const read = await readConnection(db, SECRET, ALICE, logger);
    expect(read.success && read.data).toMatchObject({
      accessToken: "ghu_refreshed",
      refreshToken: "ghr_refreshed",
      accessExpiresAt: expiry + 3600,
    });
  });

  it("stores a refresh that returned a non-expiring token", async () => {
    await storeRefreshedTokens(db, SECRET, ALICE, { accessToken: "ghu_plain" }, logger);
    const row = rowFor(ALICE);
    expect(row?.refresh_token).toBeNull();
    expect(row?.access_expires_at).toBeNull();
    expect(row?.refresh_expires_at).toBeNull();
  });

  it("gives the lease back without new tokens", async () => {
    expect(await claim(NOW)).toBe(true);
    await releaseRefresh(db, ALICE, logger);
    expect(rowFor(ALICE)?.refresh_lease_until).toBeNull();
    expect(await claim(NOW + 1)).toBe(true);
  });

  it("claims nothing for a person with no connection", async () => {
    const result = await claimRefresh(db, BOB, NOW, expiry, logger);
    expect(result).toEqual({ success: true, data: false });
  });
});

describe("disconnecting", () => {
  it("removes the person's connection once, and only theirs", async () => {
    await save(aliceConnection);
    await save({ userId: BOB, githubUserId: "5151", githubLogin: "bob-gh", accessToken: "ghu_b" });
    expect(await deleteConnection(db, ALICE, logger, dropped)).toEqual({
      success: true,
      data: true,
    });
    expect(await deleteConnection(db, ALICE, logger, dropped)).toEqual({
      success: true,
      data: false,
    });
    expect(await getConnectionSummary(db, ALICE, logger)).toEqual({ success: true, data: null });
    expect(await readConnection(db, SECRET, ALICE, logger)).toEqual({ success: true, data: null });
    const bob = await getConnectionSummary(db, BOB, logger);
    expect(bob.success && bob.data?.githubLogin).toBe("bob-gh");
  });

  it("removes a GitHub account's connection when GitHub reports the authorization revoked", async () => {
    await save(aliceConnection);
    await save({ userId: BOB, githubUserId: "5151", githubLogin: "bob-gh", accessToken: "ghu_b" });
    expect(await deleteConnectionsForGitHubUser(db, "4242", logger)).toEqual({
      success: true,
      data: 1,
    });
    expect(rowFor(ALICE)).toBeUndefined();
    expect(rowFor(BOB)).toBeDefined();
    expect(await deleteConnectionsForGitHubUser(db, "4242", logger)).toEqual({
      success: true,
      data: 0,
    });
  });
});

describe("what a removal hands over for revocation (SI-443)", () => {
  it("names the GitHub account, the refresh token and the access token's expiry", async () => {
    await save(aliceConnection);
    await deleteConnection(db, ALICE, logger, dropped);
    const [rows] = dropped.mock.calls[0] as [DroppedConnection[]];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: ALICE,
      githubUserId: "4242",
      accessExpiresAt: NOW + 3600,
    });
    // Still ciphertext: only decryptDroppedTokens reads a token.
    expect(rows[0]?.encryptedAccessToken).not.toContain("ghu_");
    expect(rows[0]?.encryptedRefreshToken).not.toContain("ghr_");

    expect(await decryptDroppedTokens(rows, SECRET, logger)).toEqual([
      {
        githubUserId: "4242",
        accessToken: "ghu_alice_access",
        refreshToken: "ghr_alice_refresh",
        accessExpiresAt: NOW + 3600,
      },
    ]);
  });

  it("hands over a connection with no refresh token or expiry without them", async () => {
    await save({ userId: BOB, githubUserId: "5151", githubLogin: "bob-gh", accessToken: "ghu_b" });
    await deleteConnection(db, BOB, logger, dropped);
    const [rows] = dropped.mock.calls[0] as [DroppedConnection[]];
    expect(await decryptDroppedTokens(rows, SECRET, logger)).toEqual([
      { githubUserId: "5151", accessToken: "ghu_b" },
    ]);
  });

  it("leaves out a connection whose access token no longer decrypts", async () => {
    await save(aliceConnection);
    await deleteConnection(db, ALICE, logger, dropped);
    const [rows] = dropped.mock.calls[0] as [DroppedConnection[]];
    expect(await decryptDroppedTokens(rows, ROTATED, logger)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "A removed GitHub connection does not decrypt; its token cannot be revoked",
      { userId: ALICE },
    );
  });
});

describe("githubUsersWithConnections (SI-443)", () => {
  it("names the GitHub accounts that still have a stored connection", async () => {
    await save(aliceConnection);
    await save({ userId: BOB, githubUserId: "5151", githubLogin: "bob-gh", accessToken: "ghu_b" });
    const held = await githubUsersWithConnections(db, ["4242", "9999", "4242"], logger);
    expect(held.success && [...held.data]).toEqual(["4242"]);

    await deleteConnection(db, ALICE, logger, dropped);
    const after = await githubUsersWithConnections(db, ["4242", "5151"], logger);
    expect(after.success && [...after.data]).toEqual(["5151"]);
  });

  it("asks nothing for no accounts, and checks a long list in pieces", async () => {
    expect(
      await githubUsersWithConnections(makeThrowingD1(new Error("unused")), [], logger),
    ).toEqual({ success: true, data: new Set() });
    await save(aliceConnection);
    const many = Array.from({ length: 120 }, (_, i) => String(10_000 + i));
    const held = await githubUsersWithConnections(db, [...many, "4242"], logger);
    expect(held.success && [...held.data]).toEqual(["4242"]);
  });

  it("is an error, never an empty answer, when D1 fails", async () => {
    const held = await githubUsersWithConnections(
      makeThrowingD1(new Error("D1 down")),
      ["1"],
      logger,
    );
    expect(held.success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to check for other GitHub connections of the same GitHub accounts",
      undefined,
      { error: "D1 down" },
    );
  });
});

describe("when D1 fails", () => {
  for (const thrown of [new Error("D1 down"), "plain string failure"]) {
    const label = thrown instanceof Error ? "an Error" : "a non-Error";

    it(`returns a storage error that carries no token, for ${label}`, async () => {
      const failing = makeThrowingD1(thrown);
      const results = [
        await saveConnection(failing, SECRET, aliceConnection, logger, dropped),
        await getConnectionSummary(failing, ALICE, logger),
        await readConnection(failing, SECRET, ALICE, logger),
        await claimRefresh(failing, ALICE, NOW, NOW, logger),
        await storeRefreshedTokens(failing, SECRET, ALICE, { accessToken: "ghu_x" }, logger),
        await deleteConnection(failing, ALICE, logger, dropped),
        await deleteConnectionsForGitHubUser(failing, "4242", logger),
      ];
      for (const result of results) {
        expect(result.success).toBe(false);
        if (result.success) continue;
        expect(result.error.code).toBe("STORAGE_ERROR");
        expect(result.error.statusCode).toBe(500);
        expect(result.error.message).not.toContain("ghu_");
      }
      expect(logger.error).toHaveBeenCalledTimes(results.length);
      for (const call of vi.mocked(logger.error).mock.calls) {
        expect(JSON.stringify(call)).not.toContain("ghu_");
        expect(JSON.stringify(call)).not.toContain("ghr_");
      }
    });

    it(`releases a lease best-effort, warning on ${label}`, async () => {
      await expect(releaseRefresh(makeThrowingD1(thrown), ALICE, logger)).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        "Could not release a GitHub token refresh lease",
        expect.objectContaining({ userId: ALICE }),
      );
    });
  }

  it("reads a write with no change count as nothing changed", async () => {
    const sparse = makeSparseD1({ meta: {} });
    expect(await claimRefresh(sparse, ALICE, NOW, NOW, logger)).toEqual({
      success: true,
      data: false,
    });
    expect(await deleteConnection(sparse, ALICE, logger, dropped)).toEqual({
      success: true,
      data: false,
    });
    expect(await deleteConnectionsForGitHubUser(sparse, "4242", logger)).toEqual({
      success: true,
      data: 0,
    });
  });
});
