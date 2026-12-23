import { describe, expect, it, vi } from "vitest";
import { looseObjectBytes } from "../src/backup/repo-restore";
import { getObject, putObject } from "../src/storage/object-store";
import type { Logger } from "../src/utils/logger";

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
} as unknown as Logger;

function spyLogger() {
  return { ...noopLogger, error: vi.fn() } as unknown as Logger & {
    error: ReturnType<typeof vi.fn>;
  };
}

/** An in-memory R2 bucket: `put` keeps a copy of the bytes, `get` hands them back. */
function memoryBucket() {
  const store = new Map<string, Uint8Array>();
  const bucket = {
    put: async (key: string, value: Uint8Array) => {
      store.set(key, new Uint8Array(value));
      return {};
    },
    get: async (key: string) => {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    },
  } as unknown as R2Bucket;
  return { bucket, store };
}

async function sha1(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const encode = (text: string) => new TextEncoder().encode(text);

/** A blob's loose-object bytes, `blob <len>\0<content>`, and the oid they hash to. */
async function wrappedBlob(content: string) {
  const body = encode(content);
  const bytes = new Uint8Array([...encode(`blob ${body.byteLength}\0`), ...body]);
  return { body, bytes, oid: await sha1(bytes) };
}

describe("putObject", () => {
  it("writes under objects/<oid> and returns ok", async () => {
    const writes: string[] = [];
    const bucket = {
      put: async (key: string) => {
        writes.push(key);
      },
    } as unknown as R2Bucket;
    const res = await putObject(bucket, "abc123", new Uint8Array([1]), noopLogger);
    expect(res.success).toBe(true);
    expect(writes).toEqual(["objects/abc123"]);
  });

  it("returns an err Result when R2 put throws", async () => {
    const bucket = {
      put: async () => {
        throw new Error("R2 down");
      },
    } as unknown as R2Bucket;
    const res = await putObject(bucket, "abc", new Uint8Array([1]), noopLogger);
    expect(res.success).toBe(false);
  });

  it("logs the failed write with the oid and answers a storage error", async () => {
    const logger = spyLogger();
    const cause = new Error("R2 down");
    const bucket = {
      put: async () => {
        throw cause;
      },
    } as unknown as R2Bucket;
    const res = await putObject(bucket, "abc", new Uint8Array([1]), logger);
    if (res.success) throw new Error("expected a failure");
    expect(res.error.code).toBe("STORAGE_ERROR");
    expect(res.error.statusCode).toBe(500);
    expect(logger.error).toHaveBeenCalledWith("Failed to write object to R2", cause, {
      oid: "abc",
    });
  });
});

describe("getObject", () => {
  it("answers null for an object that is not stored", async () => {
    const { bucket } = memoryBucket();
    const res = await getObject(bucket, "0".repeat(40), noopLogger);
    expect(res).toEqual({ success: true, data: null });
  });

  it("logs a failed read with the oid and answers a storage error", async () => {
    const logger = spyLogger();
    const cause = new Error("R2 timeout");
    const bucket = {
      get: async () => {
        throw cause;
      },
    } as unknown as R2Bucket;
    const res = await getObject(bucket, "abc", logger);
    if (res.success) throw new Error("expected a failure");
    expect(res.error.code).toBe("STORAGE_ERROR");
    expect(res.error.message).toBe("Failed to read object from object store");
    expect(logger.error).toHaveBeenCalledWith("Failed to read object from R2", cause, {
      oid: "abc",
    });
  });

  it("logs a body that cannot be read and answers a storage error", async () => {
    const logger = spyLogger();
    const cause = new Error("stream cut");
    const bucket = {
      get: async () => ({
        arrayBuffer: async () => {
          throw cause;
        },
      }),
    } as unknown as R2Bucket;
    const res = await getObject(bucket, "abc", logger);
    if (res.success) throw new Error("expected a failure");
    expect(res.error.message).toBe("Failed to decode object from object store");
    expect(logger.error).toHaveBeenCalledWith("Failed to decode object body from R2", cause, {
      oid: "abc",
    });
  });

  it("logs a non-Error failure as an Error carrying its text", async () => {
    // fromPromise turns a thrown non-Error into an Error, so every log line
    // gets an error object.
    const logger = spyLogger();
    const bucket = {
      get: async () => {
        throw "plain string";
      },
      put: async () => {
        throw 42;
      },
    } as unknown as R2Bucket;
    expect((await getObject(bucket, "abc", logger)).success).toBe(false);
    expect((await putObject(bucket, "abc", new Uint8Array([1]), logger)).success).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to read object from R2",
      new Error("plain string"),
      { oid: "abc" },
    );
    expect(logger.error).toHaveBeenCalledWith("Failed to write object to R2", new Error("42"), {
      oid: "abc",
    });
  });
});

// SI-389: backups keep each object with its git header (`<type> <len>\0`), so
// the bytes hash to the oid they are filed under; older backups kept a packed
// object's bare content, and restore repairs those (`looseObjectBytes`). The
// object plane must carry either form byte for byte.
describe("backup objects through the object store (SI-389)", () => {
  it("writes and reads back an object with its git header, byte for byte", async () => {
    const { bucket, store } = memoryBucket();
    const { bytes, oid } = await wrappedBlob("hello, backup\n");

    expect((await putObject(bucket, oid, bytes, noopLogger)).success).toBe(true);
    expect([...store.keys()]).toEqual([`objects/${oid}`]);

    const read = await getObject(bucket, oid, noopLogger);
    if (!read.success || read.data === null) throw new Error("expected the object back");
    expect(read.data).toEqual(bytes);
    expect(await sha1(read.data)).toBe(oid);
    // Already whole: restore places it as it is.
    expect(await looseObjectBytes(oid, read.data)).toEqual(bytes);
  });

  it("writes the same object twice to the same key, idempotently", async () => {
    const { bucket, store } = memoryBucket();
    const { bytes, oid } = await wrappedBlob("same");
    await putObject(bucket, oid, bytes, noopLogger);
    await putObject(bucket, oid, bytes, noopLogger);
    expect(store.size).toBe(1);
  });

  it("hands back a corrupt header as stored, and restore cannot repair it", async () => {
    const { bucket } = memoryBucket();
    const { body, oid } = await wrappedBlob("payload");
    // The length in the header is wrong, so the bytes hash to nothing.
    const corrupt = new Uint8Array([...encode(`blob ${body.byteLength + 5}\0`), ...body]);

    await putObject(bucket, oid, corrupt, noopLogger);
    const read = await getObject(bucket, oid, noopLogger);
    if (!read.success || read.data === null) throw new Error("expected the object back");
    expect(read.data).toEqual(corrupt);
    expect(await sha1(read.data)).not.toBe(oid);
    // No object type wraps these bytes into the oid: they come back unchanged,
    // so the restore's tip and tag checks still fail on them.
    expect(await looseObjectBytes(oid, read.data)).toEqual(corrupt);
  });

  it("repairs an older backup's bare content into the object's header and content", async () => {
    const { bucket } = memoryBucket();
    const { body, bytes, oid } = await wrappedBlob("written before SI-389\n");

    // The old snapshot filed the bare content under the oid, with no header.
    await putObject(bucket, oid, body, noopLogger);
    const read = await getObject(bucket, oid, noopLogger);
    if (!read.success || read.data === null) throw new Error("expected the object back");
    expect(read.data).toEqual(body);

    const repaired = await looseObjectBytes(oid, read.data);
    expect(repaired).toEqual(bytes);
    expect(await sha1(repaired)).toBe(oid);
  });

  it("repairs a bare tree, not only a blob, by trying each object type", async () => {
    // A one-entry tree: mode, name, NUL, then the entry's 20-byte oid.
    const { oid: blobOid } = await wrappedBlob("x");
    const entryOid = Uint8Array.from(blobOid.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
    const treeBody = new Uint8Array([...encode("100644 x.txt\0"), ...entryOid]);
    const treeBytes = new Uint8Array([...encode(`tree ${treeBody.byteLength}\0`), ...treeBody]);
    const treeOid = await sha1(treeBytes);

    const { bucket } = memoryBucket();
    await putObject(bucket, treeOid, treeBody, noopLogger);
    const read = await getObject(bucket, treeOid, noopLogger);
    if (!read.success || read.data === null) throw new Error("expected the object back");
    expect(await looseObjectBytes(treeOid, read.data)).toEqual(treeBytes);
  });
});
