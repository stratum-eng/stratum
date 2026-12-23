/**
 * Passkey and recovery-code storage (SI-420): every branch of
 * src/storage/webauthn.ts against a real SQLite D1. The sign-in decisions built
 * on it (an unknown credential, another user's credential, a counter that goes
 * backwards, removing the last passkey) are also run through the real routes in
 * tests/passkeys.test.ts; here each storage guard is pinned on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advancePasskeyCounter,
  consumeRecoveryCode,
  countPasskeys,
  countUnusedRecoveryCodes,
  deletePasskey,
  deleteRecoveryCodes,
  deleteSecondFactorDataForUser,
  getPasskeyByCredentialId,
  insertPasskey,
  listPasskeys,
  type NewPasskey,
  type PasskeyRecord,
  renamePasskey,
  replaceRecoveryCodes,
  toPasskeySummary,
} from "../src/storage/webauthn";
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

const ALICE = "usr_alice";
const BOB = "usr_bob";

function newPasskey(overrides: Partial<NewPasskey> = {}): NewPasskey {
  return {
    userId: ALICE,
    credentialId: "cred-alice-1",
    publicKey: "pk-alice-1",
    counter: 5,
    transports: ["usb", "nfc"],
    name: "YubiKey",
    ...overrides,
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("passkey storage", () => {
  let db: D1Database;
  let raw: ReturnType<typeof makeSqliteD1>["raw"];

  beforeEach(() => {
    ({ db, raw } = makeSqliteD1());
    for (const [id, email] of [
      [ALICE, "alice@example.com"],
      [BOB, "bob@example.com"],
    ] as const) {
      raw
        .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
        .run(id, email, id.slice(4), `hash-${id}`);
    }
  });

  async function insert(overrides: Partial<NewPasskey> = {}): Promise<PasskeyRecord> {
    const saved = await insertPasskey(db, logger, newPasskey(overrides));
    if (!saved.success) throw saved.error;
    return saved.data;
  }

  it("saves a passkey and reads it back by its credential id", async () => {
    const saved = await insert();
    expect(saved).toMatchObject({ userId: ALICE, counter: 5, transports: ["usb", "nfc"] });
    expect(saved.id).toMatch(/^pk/);
    const read = await getPasskeyByCredentialId(db, logger, ALICE, "cred-alice-1");
    expect(read).toEqual({ success: true, data: saved });
    expect(toPasskeySummary(saved)).toEqual({
      id: saved.id,
      name: "YubiKey",
      createdAt: saved.createdAt,
      lastUsedAt: null,
    });
  });

  it("answers not found for a credential id nobody registered", async () => {
    await insert();
    const read = await getPasskeyByCredentialId(db, logger, ALICE, "cred-unknown");
    expect(read.success).toBe(false);
    if (!read.success) expect(read.error.statusCode).toBe(404);
  });

  it("never resolves another user's passkey, even by its exact credential id", async () => {
    await insert({ userId: BOB, credentialId: "cred-bob", publicKey: "pk-bob" });
    const asAlice = await getPasskeyByCredentialId(db, logger, ALICE, "cred-bob");
    expect(asAlice.success).toBe(false);
    if (!asAlice.success) expect(asAlice.error.statusCode).toBe(404);
    // Bob's own lookup still works.
    expect((await getPasskeyByCredentialId(db, logger, BOB, "cred-bob")).success).toBe(true);
  });

  it("refuses the same authenticator registered twice, even by another user, with a 409", async () => {
    await insert();
    const again = await insertPasskey(db, logger, newPasskey({ userId: BOB }));
    expect(again.success).toBe(false);
    if (!again.success) {
      expect(again.error.code).toBe("PASSKEY_EXISTS");
      expect(again.error.statusCode).toBe(409);
    }
    expect(await countPasskeys(db, logger, BOB)).toEqual({ success: true, data: 0 });
  });

  it("stores no transports as NULL and reads unreadable transports as none", async () => {
    const bare = await insert({ credentialId: "cred-bare", transports: [] });
    expect(
      raw.prepare("SELECT transports FROM webauthn_credentials WHERE id = ?").get(bare.id),
    ).toEqual({ transports: null });

    for (const [credentialId, stored] of [
      ["cred-garbled", "{not json"],
      ["cred-object", '{"usb":true}'],
      ["cred-mixed", '["usb", 7, null, "ble"]'],
    ] as const) {
      raw
        .prepare(
          "INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, 'pk', 0, ?, 'k', '2026-01-01')",
        )
        .run(`pk_${credentialId}`, ALICE, credentialId, stored);
    }
    const byCred = new Map(
      ((await listPasskeys(db, logger, ALICE)) as { data: PasskeyRecord[] }).data.map((p) => [
        p.credentialId,
        p.transports,
      ]),
    );
    expect(byCred.get("cred-bare")).toEqual([]);
    expect(byCred.get("cred-garbled")).toEqual([]);
    expect(byCred.get("cred-object")).toEqual([]);
    expect(byCred.get("cred-mixed")).toEqual(["usb", "ble"]);
  });

  it("lists and counts only the caller's own passkeys", async () => {
    await insert();
    await insert({ credentialId: "cred-alice-2", publicKey: "pk2", name: "Phone" });
    await insert({ userId: BOB, credentialId: "cred-bob", publicKey: "pk-bob" });
    const listed = await listPasskeys(db, logger, ALICE);
    // Same-millisecond rows order by id, which is random: compare as a set.
    expect(listed.success && listed.data.map((p) => p.name).sort()).toEqual(["Phone", "YubiKey"]);
    expect(await countPasskeys(db, logger, ALICE)).toEqual({ success: true, data: 2 });
    expect(await countPasskeys(db, logger, "usr_nobody")).toEqual({ success: true, data: 0 });
  });

  it("renames and deletes only the caller's own passkey", async () => {
    const bobs = await insert({ userId: BOB, credentialId: "cred-bob", publicKey: "pk-bob" });
    expect(await renamePasskey(db, logger, ALICE, bobs.id, "mine now")).toEqual({
      success: true,
      data: false,
    });
    expect(await deletePasskey(db, logger, ALICE, bobs.id)).toEqual({ success: true, data: false });
    expect(await countPasskeys(db, logger, BOB)).toEqual({ success: true, data: 1 });

    expect(await renamePasskey(db, logger, BOB, bobs.id, "Bob's key")).toEqual({
      success: true,
      data: true,
    });
    expect(await deletePasskey(db, logger, BOB, bobs.id)).toEqual({ success: true, data: true });
    expect(await deletePasskey(db, logger, BOB, bobs.id)).toEqual({ success: true, data: false });
  });

  it("deletes the last passkey like any other: the guard on that lives in the service", async () => {
    // removeUserPasskey decides what removing the last one means (recovery
    // codes go too); storage just reports the row went.
    const only = await insert();
    expect(await deletePasskey(db, logger, ALICE, only.id)).toEqual({ success: true, data: true });
    expect(await countPasskeys(db, logger, ALICE)).toEqual({ success: true, data: 0 });
  });

  it("advances the counter only from the value the assertion was checked against", async () => {
    const record = await insert({ counter: 10 });
    expect(await advancePasskeyCounter(db, logger, record, 11)).toEqual({
      success: true,
      data: true,
    });
    const after = await getPasskeyByCredentialId(db, logger, ALICE, record.credentialId);
    expect(after.success && after.data.counter).toBe(11);
    expect(after.success && after.data.lastUsedAt).toBeTruthy();

    // A replay (or clone) verified against the old counter loses the swap,
    // whichever way its counter points.
    expect(await advancePasskeyCounter(db, logger, record, 12)).toEqual({
      success: true,
      data: false,
    });
    expect(await advancePasskeyCounter(db, logger, record, 3)).toEqual({
      success: true,
      data: false,
    });
    const still = await getPasskeyByCredentialId(db, logger, ALICE, record.credentialId);
    expect(still.success && still.data.counter).toBe(11);
  });

  it("lets only one of two simultaneous counter advances win", async () => {
    const record = await insert({ counter: 1 });
    const results = await Promise.all([
      advancePasskeyCounter(db, logger, record, 2),
      advancePasskeyCounter(db, logger, record, 2),
    ]);
    expect(results.filter((r) => r.success && r.data)).toHaveLength(1);
  });

  it("cannot advance another user's passkey from a stale or forged record", async () => {
    const bobs = await insert({ userId: BOB, credentialId: "cred-bob", publicKey: "pk-bob" });
    const forged: PasskeyRecord = { ...bobs, userId: ALICE, counter: 99 };
    expect(await advancePasskeyCounter(db, logger, forged, 100)).toEqual({
      success: true,
      data: false,
    });
  });

  describe("recovery codes", () => {
    it("spends each code once, only for its own user", async () => {
      await replaceRecoveryCodes(db, logger, ALICE, ["h1", "h2", "h3"]);
      await replaceRecoveryCodes(db, logger, BOB, ["hb"]);
      expect(await countUnusedRecoveryCodes(db, logger, ALICE)).toEqual({
        success: true,
        data: 3,
      });
      expect(await consumeRecoveryCode(db, logger, ALICE, ["hb"])).toEqual({
        success: true,
        data: false,
      });
      expect(await consumeRecoveryCode(db, logger, ALICE, ["nope", "h2"])).toEqual({
        success: true,
        data: true,
      });
      expect(await consumeRecoveryCode(db, logger, ALICE, ["h2"])).toEqual({
        success: true,
        data: false,
      });
      expect(await countUnusedRecoveryCodes(db, logger, ALICE)).toEqual({
        success: true,
        data: 2,
      });
    });

    it("refuses an empty candidate list without asking the database", async () => {
      expect(await consumeRecoveryCode(makeThrowingD1(new Error("x")), logger, ALICE, [])).toEqual({
        success: true,
        data: false,
      });
    });

    it("replaces the whole set, and deletes it", async () => {
      await replaceRecoveryCodes(db, logger, ALICE, ["old1", "old2"]);
      await replaceRecoveryCodes(db, logger, ALICE, ["new1"]);
      expect(await consumeRecoveryCode(db, logger, ALICE, ["old1"])).toEqual({
        success: true,
        data: false,
      });
      expect(await countUnusedRecoveryCodes(db, logger, ALICE)).toEqual({
        success: true,
        data: 1,
      });
      expect(await deleteRecoveryCodes(db, logger, ALICE)).toEqual({
        success: true,
        data: undefined,
      });
      expect(await countUnusedRecoveryCodes(db, logger, ALICE)).toEqual({
        success: true,
        data: 0,
      });
    });

    it("erases every passkey and code of one user, and nobody else's", async () => {
      await insert();
      await insert({ userId: BOB, credentialId: "cred-bob", publicKey: "pk-bob" });
      await replaceRecoveryCodes(db, logger, ALICE, ["a"]);
      await replaceRecoveryCodes(db, logger, BOB, ["b"]);
      await deleteSecondFactorDataForUser(db, ALICE);
      expect(await countPasskeys(db, logger, ALICE)).toEqual({ success: true, data: 0 });
      expect(await countUnusedRecoveryCodes(db, logger, ALICE)).toEqual({
        success: true,
        data: 0,
      });
      expect(await countPasskeys(db, logger, BOB)).toEqual({ success: true, data: 1 });
      expect(await countUnusedRecoveryCodes(db, logger, BOB)).toEqual({ success: true, data: 1 });
    });
  });

  describe("sparse database answers", () => {
    it("reads a missing count row, missing meta and missing results as zero", async () => {
      const sparse = makeSparseD1({}, undefined);
      expect(await countPasskeys(sparse, logger, ALICE)).toEqual({ success: true, data: 0 });
      expect(await countUnusedRecoveryCodes(sparse, logger, ALICE)).toEqual({
        success: true,
        data: 0,
      });
      expect(await listPasskeys(sparse, logger, ALICE)).toEqual({ success: true, data: [] });
      expect(await renamePasskey(sparse, logger, ALICE, "pk_1", "n")).toEqual({
        success: true,
        data: false,
      });
      expect(await deletePasskey(sparse, logger, ALICE, "pk_1")).toEqual({
        success: true,
        data: false,
      });
      expect(await consumeRecoveryCode(sparse, logger, ALICE, ["h"])).toEqual({
        success: true,
        data: false,
      });
      const record = await insert();
      expect(await advancePasskeyCounter(sparse, logger, record, 6)).toEqual({
        success: true,
        data: false,
      });
    });
  });

  describe("when the database fails", () => {
    for (const [label, thrown] of [
      ["an Error", new Error("D1_ERROR: boom")],
      ["a non-Error value", "boom"],
    ] as const) {
      it(`answers a 500 STORAGE_ERROR on ${label}`, async () => {
        const broken = makeThrowingD1(thrown);
        const record: PasskeyRecord = {
          id: "pk_1",
          userId: ALICE,
          credentialId: "c",
          publicKey: "p",
          counter: 0,
          transports: [],
          name: "n",
          createdAt: "",
          lastUsedAt: null,
        };
        const results = [
          await listPasskeys(broken, logger, ALICE),
          await countPasskeys(broken, logger, ALICE),
          await getPasskeyByCredentialId(broken, logger, ALICE, "c"),
          await insertPasskey(broken, logger, newPasskey()),
          await renamePasskey(broken, logger, ALICE, "pk_1", "n"),
          await deletePasskey(broken, logger, ALICE, "pk_1"),
          await advancePasskeyCounter(broken, logger, record, 1),
          await replaceRecoveryCodes(broken, logger, ALICE, ["h"]),
          await consumeRecoveryCode(broken, logger, ALICE, ["h"]),
          await countUnusedRecoveryCodes(broken, logger, ALICE),
          await deleteRecoveryCodes(broken, logger, ALICE),
        ];
        for (const result of results) {
          expect(result.success).toBe(false);
          if (!result.success) {
            expect(result.error.code).toBe("STORAGE_ERROR");
            expect(result.error.statusCode).toBe(500);
          }
        }
        expect(logger.error).toHaveBeenCalledTimes(results.length);
        expect(vi.mocked(logger.error).mock.calls[0]?.[1]).toBe(
          thrown instanceof Error ? thrown : undefined,
        );
      });
    }

    it("lets an erasure failure propagate to the deletion job", async () => {
      await expect(
        deleteSecondFactorDataForUser(makeThrowingD1(new Error("down")), ALICE),
      ).rejects.toThrow("down");
    });
  });
});
