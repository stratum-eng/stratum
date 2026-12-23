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
  markGrantRevoking,
  noteConnectionReset,
  readConnectionReset,
  waitForGrantRevoke,
} from "../src/services/github-grant-revoke-guard";
import {
  connectionsForGitHubUser,
  decryptConnectionAccessToken,
  deleteConnectionIfUnchanged,
} from "../src/storage/github-user-connections";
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
