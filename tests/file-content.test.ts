import { describe, expect, it, vi } from "vitest";
import { getFileContent, isValidFilePath } from "../src/ui/file-content";
import { defaultLogger } from "../src/utils/logger";

vi.mock("../src/storage/git-ops", () => ({
  readFileFromRepo: vi.fn(),
}));

vi.mock("../src/storage/artifacts-reads", () => ({
  FILE_TOO_LARGE: "ARTIFACTS_FILE_TOO_LARGE",
  readFileBytesNative: vi.fn(),
}));

import { readFileBytesNative } from "../src/storage/artifacts-reads";
import { readFileFromRepo } from "../src/storage/git-ops";
import type { ArtifactsNamespace } from "../src/types";
import { MAX_RAW_FILE_BYTES } from "../src/ui/raw-file";

describe("isValidFilePath", () => {
  it("accepts a simple root-level filename", () => {
    expect(isValidFilePath("README.md")).toBe(true);
  });

  it("accepts a nested path", () => {
    expect(isValidFilePath("src/utils/helpers.ts")).toBe(true);
  });

  it("rejects empty string", () => {
    expect(isValidFilePath("")).toBe(false);
  });

  it("rejects .. segment", () => {
    expect(isValidFilePath("../etc/passwd")).toBe(false);
  });

  it("rejects .. in middle of path", () => {
    expect(isValidFilePath("src/../secret")).toBe(false);
  });

  it("rejects . segment", () => {
    expect(isValidFilePath("./file.ts")).toBe(false);
  });

  it("rejects absolute path", () => {
    expect(isValidFilePath("/etc/passwd")).toBe(false);
  });

  it("rejects path containing null byte", () => {
    expect(isValidFilePath("src/\0file.ts")).toBe(false);
  });

  it("rejects path longer than 4096 characters", () => {
    expect(isValidFilePath("a".repeat(4097))).toBe(false);
  });

  it("accepts path of exactly 4096 characters", () => {
    expect(isValidFilePath("a".repeat(4096))).toBe(true);
  });
});

describe("getFileContent", () => {
  it("returns content for a normal file", async () => {
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({
      success: true,
      data: "export const x = 1;",
    });
    const result = await getFileContent("remote", "token", "src/index.ts", defaultLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ kind: "content", value: "export const x = 1;" });
    }
  });

  it("returns binary for content containing null byte", async () => {
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({ success: true, data: "PNG\0binary" });
    const result = await getFileContent("remote", "token", "image.png", defaultLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ kind: "binary" });
    }
  });

  it("returns oversize for content exceeding 512 KB", async () => {
    const bigContent = "x".repeat(513 * 1024);
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({ success: true, data: bigContent });
    const result = await getFileContent("remote", "token", "big.txt", defaultLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ kind: "oversize" });
    }
  });

  it("returns content for file exactly at the 512 KB limit", async () => {
    const exactContent = "x".repeat(512 * 1024);
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({ success: true, data: exactContent });
    const result = await getFileContent("remote", "token", "exact.txt", defaultLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ kind: "content", value: exactContent });
    }
  });

  it("returns not-found for FS_ERROR", async () => {
    const { AppError } = await import("../src/utils/errors");
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({
      success: false,
      error: new AppError("not found", "FS_ERROR", 500),
    });
    const result = await getFileContent("remote", "token", "missing.ts", defaultLogger);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ kind: "not-found" });
    }
  });

  it("propagates non-FS errors as failure", async () => {
    const { AppError } = await import("../src/utils/errors");
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({
      success: false,
      error: new AppError("network error", "NETWORK_ERROR", 502),
    });
    const result = await getFileContent("remote", "token", "file.ts", defaultLogger);
    expect(result.success).toBe(false);
  });
});

describe("getFileContent, read natively (SI-127)", () => {
  const artifacts = {} as ArtifactsNamespace;
  const read = (path: string) =>
    getFileContent("remote", "token", path, defaultLogger, "main", artifacts);

  it("reports a binary file with its size, and reads text as before", async () => {
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "bytes", data: new Uint8Array([0x89, 0x50, 0, 1]) },
    });
    expect(await read("a.png")).toEqual({ success: true, data: { kind: "binary", bytes: 4 } });

    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "bytes", data: new TextEncoder().encode("héllo") },
    });
    expect(await read("a.txt")).toEqual({
      success: true,
      data: { kind: "content", value: "héllo" },
    });
    expect(vi.mocked(readFileBytesNative)).toHaveBeenLastCalledWith(
      artifacts,
      "remote",
      "a.txt",
      defaultLogger,
      "main",
      MAX_RAW_FILE_BYTES,
    );
  });

  it("reports a file over the raw limit with its size, never reading it", async () => {
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "oversize", size: 20_000_000 },
    });
    expect(await read("big.png")).toEqual({
      success: true,
      data: { kind: "oversize", bytes: 20_000_000 },
    });
  });

  it("reports text over 512 KB as oversize, with its size", async () => {
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "bytes", data: new Uint8Array(512 * 1024 + 1).fill(0x61) },
    });
    expect(await read("big.txt")).toEqual({
      success: true,
      data: { kind: "oversize", bytes: 512 * 1024 + 1 },
    });
  });

  it("is not-found for a missing file, and falls back to a clone when the native read fails", async () => {
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "not-found" },
    });
    expect(await read("nope.ts")).toEqual({ success: true, data: { kind: "not-found" } });

    const { AppError } = await import("../src/utils/errors");
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: false,
      error: new AppError("down", "EXTERNAL_SERVICE_ERROR", 502),
    });
    vi.mocked(readFileFromRepo).mockResolvedValueOnce({ success: true, data: "cloned" });
    expect(await read("a.ts")).toEqual({
      success: true,
      data: { kind: "content", value: "cloned" },
    });
  });
});

describe("getFileContent over storage's memory limit (SI-68)", () => {
  it("shows a file storage refuses to read as too large, and does not clone for it", async () => {
    const { AppError } = await import("../src/utils/errors");
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: false,
      error: new AppError(
        "Too large for Stratum's storage to read",
        "ARTIFACTS_FILE_TOO_LARGE",
        413,
      ),
    });
    vi.mocked(readFileFromRepo).mockClear();

    const result = await getFileContent(
      "remote",
      "token",
      "data/huge.bin",
      defaultLogger,
      "main",
      {} as ArtifactsNamespace,
    );

    expect(result).toEqual({ success: true, data: { kind: "oversize" } });
    expect(vi.mocked(readFileFromRepo)).not.toHaveBeenCalled();
  });
});
