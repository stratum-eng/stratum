import { describe, expect, it, vi } from "vitest";
import { nativeReviewFiles } from "../src/storage/native-reads";
import type { ArtifactsNamespace } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/ws-repo.git";

/** An Artifacts binding over one repository's files at one commit. */
function fakeArtifacts(files: Record<string, string>, opts: { failGet?: boolean } = {}) {
  const reads: { ref: string; path: string }[] = [];
  const artifacts = {
    get: vi.fn(async () => {
      if (opts.failGet) throw new Error("binding down");
      return {
        info: async () => ({ name: "ws-repo", remote: REMOTE, defaultBranch: "main" }),
        readFile: async (args: { ref: string; path: string }) => {
          reads.push(args);
          if (args.path === "boom.ts") throw new Error("read failed");
          const text = files[args.path];
          return text === undefined ? null : new Blob([text]);
        },
      };
    }),
  } as unknown as ArtifactsNamespace;
  return { artifacts, reads };
}

describe("nativeReviewFiles", () => {
  it("reads each path at the given commit; a missing path is null", async () => {
    const { artifacts, reads } = fakeArtifacts({ "src/a.ts": "export const a = 1;\n" });
    const source = nativeReviewFiles(artifacts, REMOTE, "abc123", logger);
    const files = await source.readFiles(["src/a.ts", "src/missing.ts"]);
    expect(files.get("src/a.ts")).toBe("export const a = 1;\n");
    expect(files.get("src/missing.ts")).toBeNull();
    expect(reads.every((r) => r.ref === "abc123")).toBe(true);
  });

  it("rejects when one read throws, rather than returning context without that file", async () => {
    const { artifacts } = fakeArtifacts({ "src/a.ts": "a" });
    await expect(
      nativeReviewFiles(artifacts, REMOTE, "abc", logger).readFiles(["src/a.ts", "boom.ts"]),
    ).rejects.toThrow(/read failed/);
  });

  it("reads in batches and skips a file too large to be context", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`f${i}.ts`, `// ${i}\n`]),
    );
    const { artifacts } = fakeArtifacts({ ...many, "big.ts": "x".repeat(300 * 1024) });
    const files = await nativeReviewFiles(artifacts, REMOTE, "abc", logger).readFiles([
      ...Object.keys(many),
      "big.ts",
    ]);
    expect(files.get("f39.ts")).toBe("// 39\n");
    expect(files.get("big.ts")).toBeNull();
  });

  it("rejects when the binding fails, so the review goes on without context", async () => {
    const { artifacts } = fakeArtifacts({}, { failGet: true });
    await expect(
      nativeReviewFiles(artifacts, REMOTE, "abc", logger).readFiles(["src/a.ts"]),
    ).rejects.toThrow(/Native repository read failed/);
  });
});
