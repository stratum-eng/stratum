import { describe, expect, it, vi } from "vitest";
import { eraseCommitAuthorEmail } from "../src/storage/external-pull-requests";
import type { Logger } from "../src/utils/logger";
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

function insert(
  raw: ReturnType<typeof makeSqliteD1>["raw"],
  prNumber: number,
  authors: string | null,
): void {
  raw
    .prepare(
      `INSERT INTO external_pull_requests
         (project_id, pr_number, change_id, repo_owner, repo_name, author_login, title,
          head_sha, commit_authors, created_at, updated_at)
       VALUES ('proj_1', ?, ?, 'o', 'r', 'someone', 't', 'abc', ?, '2026-01-01', '2026-01-01')`,
    )
    .run(prNumber, `chg_${prNumber}`, authors);
}

function authorsOf(raw: ReturnType<typeof makeSqliteD1>["raw"], prNumber: number): unknown {
  const row = raw
    .prepare("SELECT commit_authors FROM external_pull_requests WHERE pr_number = ?")
    .get(prNumber) as { commit_authors: string | null };
  return row.commit_authors === null ? null : JSON.parse(row.commit_authors);
}

describe("eraseCommitAuthorEmail (SI-184)", () => {
  it("drops the erased email's entries, case-insensitively, and keeps everyone else", async () => {
    const { db, raw } = makeSqliteD1();
    insert(
      raw,
      1,
      JSON.stringify([
        { name: "Jane", email: "Jane@Example.com" },
        { name: "Bob", email: "bob@example.com" },
      ]),
    );
    insert(raw, 2, JSON.stringify([{ name: "Jane again", email: "jane@example.com" }]));
    insert(raw, 3, JSON.stringify([{ name: "Bob", email: "bob@example.com" }]));
    insert(raw, 4, null);

    const result = await eraseCommitAuthorEmail(db, logger, " jane@example.com ");

    expect(result).toEqual({ success: true, data: 2 });
    expect(authorsOf(raw, 1)).toEqual([{ name: "Bob", email: "bob@example.com" }]);
    expect(authorsOf(raw, 2)).toEqual([]);
    expect(authorsOf(raw, 3)).toEqual([{ name: "Bob", email: "bob@example.com" }]);
    expect(authorsOf(raw, 4)).toBeNull();
  });

  it("leaves an address that only contains the erased one", async () => {
    const { db, raw } = makeSqliteD1();
    const stored = [{ name: "Other", email: "xjane@example.com.evil" }];
    insert(raw, 1, JSON.stringify(stored));

    const result = await eraseCommitAuthorEmail(db, logger, "jane@example.com");

    expect(result).toEqual({ success: true, data: 0 });
    expect(authorsOf(raw, 1)).toEqual(stored);
  });

  it("is a no-op for an empty email and on a re-run", async () => {
    const { db, raw } = makeSqliteD1();
    insert(raw, 1, JSON.stringify([{ name: "Jane", email: "jane@example.com" }]));

    expect(await eraseCommitAuthorEmail(db, logger, "  ")).toEqual({ success: true, data: 0 });
    expect(await eraseCommitAuthorEmail(db, logger, "jane@example.com")).toEqual({
      success: true,
      data: 1,
    });
    expect(await eraseCommitAuthorEmail(db, logger, "jane@example.com")).toEqual({
      success: true,
      data: 0,
    });
  });

  it("reads a row again when an import changed it after the read, keeping the new author", async () => {
    const { db, raw } = makeSqliteD1();
    insert(raw, 1, JSON.stringify([{ name: "Jane", email: "jane@example.com" }]));
    const changed = JSON.stringify([
      { name: "Jane", email: "jane@example.com" },
      { name: "New", email: "new@example.com" },
    ]);
    // An import lands right after the first SELECT, so the first UPDATE misses.
    let first = true;
    const racing = {
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.includes("instr(")) return stmt;
        return {
          bind: (...args: unknown[]) => ({
            all: async <T>() => {
              const rows = await stmt.bind(...args).all<T>();
              if (first) {
                first = false;
                raw
                  .prepare(
                    "UPDATE external_pull_requests SET commit_authors = ? WHERE pr_number = 1",
                  )
                  .run(changed);
              }
              return rows;
            },
          }),
        };
      },
    } as unknown as D1Database;

    const result = await eraseCommitAuthorEmail(racing, logger, "jane@example.com");

    expect(result).toEqual({ success: true, data: 1 });
    expect(authorsOf(raw, 1)).toEqual([{ name: "New", email: "new@example.com" }]);
  });

  it("fails, so the cascade keeps a residual, when a row keeps changing", async () => {
    const { db, raw } = makeSqliteD1();
    insert(raw, 1, JSON.stringify([{ name: "Jane", email: "jane@example.com" }]));
    let n = 0;
    // Every UPDATE finds the row changed: something rewrites it each time.
    const busy = {
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.startsWith("UPDATE")) return stmt;
        return {
          bind: (...args: unknown[]) => ({
            run: async () => {
              n += 1;
              raw
                .prepare("UPDATE external_pull_requests SET commit_authors = ? WHERE pr_number = 1")
                .run(JSON.stringify([{ name: `Jane ${n}`, email: "jane@example.com" }]));
              return stmt.bind(...args).run();
            },
          }),
        };
      },
    } as unknown as D1Database;

    const result = await eraseCommitAuthorEmail(busy, logger, "jane@example.com");

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("CONFLICT");
    expect(n).toBe(3);
  });
});
