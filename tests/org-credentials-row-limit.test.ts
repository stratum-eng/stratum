/**
 * The org credentials list's row cap counts credentials that reach the org
 * (SI-442): tokens bound elsewhere and expired tokens or grants never fill it,
 * so a credential that does reach the org is still listed, and `truncated`
 * means more reachable credentials exist than were listed.
 */
import { describe, expect, it, vi } from "vitest";
import { readOrgCredentials } from "../src/storage/org-credentials";
import type { Logger } from "../src/utils/logger";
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

const ORG = "org_acme";
const PROJECT = "prj_acme_api";
const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2099-01-01T00:00:00.000Z";

function setup() {
  const { db, raw } = makeSqliteD1();
  raw
    .prepare("INSERT INTO users (id, username, email, token_hash) VALUES (?, ?, ?, ?)")
    .run("usr_bob", "bob", "bob@example.test", "h_bob");
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run(ORG, "Acme", "acme", "usr_bob");
  let n = 0;
  const token = (opts: {
    createdAt: string;
    expiresAt?: string | null;
    binding?: [string, string];
  }): string => {
    n += 1;
    const id = `tok_${String(n).padStart(4, "0")}`;
    raw
      .prepare(
        `INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scope, created_at,
                                 expires_at, binding_kind, binding_id, purpose)
         VALUES (?, 'usr_bob', ?, ?, 'stm_', 'read_write', ?, ?, ?, ?, 'api')`,
      )
      .run(
        id,
        id,
        `hash_${id}`,
        opts.createdAt,
        opts.expiresAt ?? null,
        opts.binding?.[0] ?? null,
        opts.binding?.[1] ?? null,
      );
    return id;
  };
  raw
    .prepare(
      `INSERT INTO oauth_clients (id, client_name, redirect_uris, scope, token_endpoint_auth_method, created_at)
       VALUES ('cli_1', 'Editor', '[]', 'mcp:read', 'none', ?)`,
    )
    .run(PAST);
  let g = 0;
  const grant = (opts: { createdAt: string; expiresAt: string }): string => {
    g += 1;
    const id = `grt_${String(g).padStart(4, "0")}`;
    raw
      .prepare(
        `INSERT INTO oauth_tokens (id, access_token_hash, client_id, user_id, scope,
                                   access_expires_at, refresh_expires_at, created_at)
         VALUES (?, ?, 'cli_1', 'usr_bob', 'mcp:read', ?, ?, ?)`,
      )
      .run(id, `ah_${id}`, opts.expiresAt, opts.expiresAt, opts.createdAt);
    return id;
  };
  return { db, token, grant };
}

/** The API tokens listed: the owner's legacy key is listed too, and is not under test here. */
const tokensOf = (credentials: { kind: string; id: string }[]) =>
  credentials.filter((c) => c.kind === "api_token").map((c) => c.id);

/** Day `d` of December 2026, so a higher `d` is newer and listed first. */
const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T00:00:00.000Z`;

describe("the org credentials row cap (SI-442)", () => {
  it("lists a token that reaches the org behind more than the cap of tokens bound elsewhere", async () => {
    const { db, token } = setup();
    const reaching = token({ createdAt: day(1), binding: ["project", PROJECT] });
    for (let i = 0; i < 4; i++) token({ createdAt: day(10 + i), binding: ["org", "org_other"] });
    for (let i = 0; i < 4; i++) token({ createdAt: day(20 + i), binding: ["project", "prj_else"] });

    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 3);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(tokensOf(result.data.credentials)).toEqual([reaching]);
    expect(result.data.truncated).toBeUndefined();
  });

  it("lists a live token behind more than the cap of expired ones", async () => {
    const { db, token } = setup();
    const live = token({ createdAt: day(1), expiresAt: FUTURE });
    for (let i = 0; i < 7; i++) token({ createdAt: day(10 + i), expiresAt: PAST });

    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 3);
    expect(result.success && tokensOf(result.data.credentials)).toEqual([live]);
    expect(result.success && result.data.truncated).toBeUndefined();
  });

  it("lists a live grant behind more than the cap of expired ones", async () => {
    const { db, grant } = setup();
    const live = grant({ createdAt: day(1), expiresAt: FUTURE });
    for (let i = 0; i < 7; i++) grant({ createdAt: day(10 + i), expiresAt: PAST });

    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 3);
    expect(
      result.success &&
        result.data.credentials.filter((c) => c.kind === "oauth_grant").map((c) => c.id),
    ).toEqual([live]);
    expect(result.success && result.data.truncated).toBeUndefined();
  });

  it("reports truncated only when more reachable credentials exist than the cap", async () => {
    const { db, token } = setup();
    const ids = [1, 2, 3, 4].map((d) => token({ createdAt: day(d), binding: ["org", ORG] }));
    for (let i = 0; i < 5; i++) token({ createdAt: day(10 + i), expiresAt: PAST });

    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 3);
    expect(result.success).toBe(true);
    if (!result.success) return;
    // Newest first: the three newest of the four reachable tokens.
    expect(tokensOf(result.data.credentials)).toEqual([ids[3], ids[2], ids[1]]);
    expect(result.data.truncated).toBe(true);
  });

  it("reports truncated, not a complete list, when it stops reading before the end", async () => {
    const { db, token } = setup();
    // Cap 1 reads pages of 2 rows, ten pages at most: 25 expired tokens fill
    // every page, so the live one behind them is not reached.
    token({ createdAt: day(1), expiresAt: FUTURE });
    for (let i = 0; i < 25; i++) {
      token({ createdAt: `2026-12-02T00:00:${String(i).padStart(2, "0")}.000Z`, expiresAt: PAST });
    }
    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 1);
    expect(result.success && tokensOf(result.data.credentials)).toEqual([]);
    expect(result.success && result.data.truncated).toBe(true);
  });

  it("does not report truncated when the page limit ends exactly at the last row", async () => {
    const { db, token } = setup();
    // Cap 1 reads pages of 2 rows, ten pages at most: exactly 20 expired
    // tokens fill all ten pages and nothing is left after them.
    for (let i = 0; i < 20; i++) {
      token({ createdAt: `2026-12-02T00:00:${String(i).padStart(2, "0")}.000Z`, expiresAt: PAST });
    }
    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 1);
    expect(result.success && tokensOf(result.data.credentials)).toEqual([]);
    expect(result.success && result.data.truncated).toBeUndefined();
  });

  it("does not report truncated when exactly the cap of reachable credentials exist", async () => {
    const { db, token } = setup();
    for (const d of [1, 2, 3]) token({ createdAt: day(d) });
    const result = await readOrgCredentials(db, logger, ORG, new Set([PROJECT]), undefined, 3);
    expect(result.success && tokensOf(result.data.credentials)).toHaveLength(3);
    expect(result.success && result.data.truncated).toBeUndefined();
  });
});
