/**
 * Upload parts for large commits (SI-138 part 2): storing, retrying, ownership,
 * expiry, caps, and joining the parts by number.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_OPEN_UPLOADS,
  MAX_UPLOAD_PART_BYTES,
  MAX_UPLOAD_PARTS,
  purgeExpiredUploads,
  putUploadPart,
  takeUpload,
  UPLOAD_TTL_MS,
} from "../src/storage/commit-uploads";
import { createLogger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ requestId: "test" });
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const scope = { owner: "user:u1", projectId: "p1", workspace: "ws" };
const now = new Date("2026-12-12T12:00:00Z");

function part(
  db: D1Database,
  n: number,
  data: string,
  extra: Partial<Parameters<typeof putUploadPart>[1]> = {},
) {
  return putUploadPart(db, {
    ...scope,
    uploadId: null,
    kind: "diff",
    part: n,
    data,
    sha256: sha(data),
    maxTotalBytes: 1024 * 1024 * 25,
    now,
    ...extra,
  });
}

describe("commit upload parts", () => {
  it("joins parts in number order, whatever order they arrived in", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 2, "world\n");
    expect(first.success).toBe(true);
    if (!first.success) return;
    const upload = first.data.upload;
    expect(upload).toMatch(/^upl_[0-9a-f]{32}$/);
    const second = await part(db, 1, "hello ", { uploadId: upload });
    expect(second.success && second.data.received).toEqual([1, 2]);
    const taken = await takeUpload(db, { ...scope, uploadId: upload, parts: 2, now });
    expect(taken.success && taken.data).toEqual({ kind: "diff", text: "hello world\n" });
  });

  it("takes a part sent again with the same sha256, and refuses a different one", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 1, "a");
    if (!first.success) throw first.error;
    const again = await part(db, 1, "a", { uploadId: first.data.upload });
    expect(again.success && again.data.received).toEqual([1]);
    const other = await part(db, 1, "b", { uploadId: first.data.upload });
    expect(other.success).toBe(false);
    if (other.success) return;
    expect(other.error.message).toContain("already arrived with a different sha256");
  });

  it("refuses a part whose sha256 does not match its data", async () => {
    const { db } = makeSqliteD1();
    const result = await part(db, 1, "abc", { sha256: sha("abd") });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain("part 1 arrived changed in transit");
  });

  it("names missing and extra parts when finishing", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 1, "a");
    if (!first.success) throw first.error;
    const upload = first.data.upload;
    await part(db, 3, "c", { uploadId: upload });
    const missing = await takeUpload(db, { ...scope, uploadId: upload, parts: 3, now });
    expect(missing.success).toBe(false);
    if (!missing.success) expect(missing.error.message).toContain("missing part 2 of 3");
    const extra = await takeUpload(db, { ...scope, uploadId: upload, parts: 1, now });
    expect(extra.success).toBe(false);
    if (!extra.success) expect(extra.error.message).toContain("has part 3, past the 1 parts");
  });

  it("treats another caller's or another workspace's upload as missing", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 1, "a");
    if (!first.success) throw first.error;
    const upload = first.data.upload;
    for (const other of [
      { ...scope, owner: "agent:a1" },
      { ...scope, workspace: "other" },
      { ...scope, projectId: "p2" },
    ]) {
      const put = await part(db, 2, "b", { ...other, uploadId: upload });
      expect(put.success).toBe(false);
      if (!put.success) expect(put.error.code).toBe("NOT_FOUND");
      const taken = await takeUpload(db, { ...other, uploadId: upload, parts: 1, now });
      expect(taken.success).toBe(false);
      if (!taken.success) expect(taken.error.code).toBe("NOT_FOUND");
    }
  });

  it("expires an hour after the first part, and the sweep deletes it", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 1, "a");
    if (!first.success) throw first.error;
    const later = new Date(now.getTime() + UPLOAD_TTL_MS + 1000);
    const taken = await takeUpload(db, {
      ...scope,
      uploadId: first.data.upload,
      parts: 1,
      now: later,
    });
    expect(taken.success).toBe(false);
    if (!taken.success) expect(taken.error.code).toBe("NOT_FOUND");
    expect((await purgeExpiredUploads(db, logger, later)).deleted).toBe(1);
  });

  it("caps one part, the number of parts and the upload total", async () => {
    const { db } = makeSqliteD1();
    const big = await part(db, 1, "x".repeat(MAX_UPLOAD_PART_BYTES + 1));
    expect(big.success).toBe(false);
    if (!big.success) expect(big.error.message).toContain("over the");
    const past = await part(db, MAX_UPLOAD_PARTS + 1, "x");
    expect(past.success).toBe(false);
    const first = await part(db, 1, "x".repeat(10), { maxTotalBytes: 15 });
    if (!first.success) throw first.error;
    const over = await part(db, 2, "x".repeat(10), {
      uploadId: first.data.upload,
      maxTotalBytes: 15,
    });
    expect(over.success).toBe(false);
    if (!over.success) expect(over.error.message).toContain("over the 15-byte limit");
  });

  it("caps how many unfinished uploads one caller has at once", async () => {
    const { db } = makeSqliteD1();
    for (let n = 0; n < MAX_OPEN_UPLOADS; n++) {
      const started = await part(db, 1, `p${n}`);
      expect(started.success).toBe(true);
    }
    const one = await part(db, 1, "more");
    expect(one.success).toBe(false);
    if (!one.success) expect(one.error.message).toContain("unfinished uploads");
    const other = await part(db, 1, "more", { owner: "user:u2" });
    expect(other.success).toBe(true);
  });

  it("refuses a part of another kind in the same upload", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 1, "a");
    if (!first.success) throw first.error;
    const bundle = await part(db, 2, "b", { uploadId: first.data.upload, kind: "bundle" });
    expect(bundle.success).toBe(false);
    if (!bundle.success) expect(bundle.error.message).toContain("is a diff upload");
  });

  it("holds the byte cap when parts arrive at the same time", async () => {
    const { db } = makeSqliteD1();
    const first = await part(db, 1, "a".repeat(40), { maxTotalBytes: 100 });
    if (!first.success) throw first.error;
    const upload = first.data.upload;
    // Every request reads the upload before any of them writes.
    const racing = holdWrites(db, 3);
    const results = await Promise.all(
      [2, 3, 4].map((n) =>
        part(racing, n, "b".repeat(40), { uploadId: upload, maxTotalBytes: 100 }),
      ),
    );
    expect(results.filter((r) => r.success)).toHaveLength(1);
    const refused = results.find((r) => !r.success);
    if (refused && !refused.success) expect(refused.error.message).toContain("100-byte limit");
    const stored = await db
      .prepare("SELECT SUM(bytes) AS n FROM commit_upload_parts WHERE upload_id = ?")
      .bind(upload)
      .first<{ n: number }>();
    expect(stored?.n).toBe(80);
  });

  it("holds the open-upload cap when uploads start at the same time", async () => {
    const { db } = makeSqliteD1();
    const count = MAX_OPEN_UPLOADS + 3;
    const racing = holdWrites(db, count);
    const results = await Promise.all(
      Array.from({ length: count }, (_, n) => part(racing, 1, `start ${n}`)),
    );
    expect(results.filter((r) => r.success)).toHaveLength(MAX_OPEN_UPLOADS);
    const refused = results.find((r) => !r.success);
    if (refused && !refused.success) expect(refused.error.message).toContain("unfinished uploads");
  });
});

/** A D1 whose INSERTs wait until `writers` of them are waiting, then all run. */
function holdWrites(db: D1Database, writers: number): D1Database {
  let waiting = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    ...db,
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (!/^\s*INSERT/i.test(sql)) return statement;
      return {
        ...statement,
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async run() {
              waiting += 1;
              if (waiting >= writers) release();
              await gate;
              return bound.run();
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}
