/**
 * Every Artifacts RPC object is released (SI-39), and every policy read goes
 * through the native reads first (SI-40).
 *
 * `ARTIFACTS.get()` answers a disposable RPC stub, and `fork()` and
 * `createToken()` answer RPC results. Left undisposed, the runtime logs "RPC
 * result/stub was not disposed". The guards below read the source, so a new
 * bare `get` or a new clone-only `loadPolicy` call fails here before it ships.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { forkArtifactsRepo } from "../src/storage/rpc-dispose";
import type { ArtifactsNamespace } from "../src/types";

/** Untyped because this repo's `lib` is ES2022. */
const DISPOSE = (Symbol as unknown as { dispose: symbol }).dispose;

describe("forkArtifactsRepo", () => {
  it("answers the fork's remote and releases the repo handle and the fork result", async () => {
    const repoDisposed = vi.fn();
    const forkDisposed = vi.fn();
    const fork = vi.fn(async (name: string) => ({
      name,
      remote: `https://acct.artifacts.cloudflare.net/git/ns/${name}.git`,
      token: "t",
      [DISPOSE]: forkDisposed,
    }));
    const get = vi.fn(async () => ({ fork, [DISPOSE]: repoDisposed }));
    const artifacts = { get } as unknown as ArtifactsNamespace;

    const result = await forkArtifactsRepo(artifacts, "owner__repo", "ws-1");

    expect(result).toEqual({ remote: "https://acct.artifacts.cloudflare.net/git/ns/ws-1.git" });
    expect(get).toHaveBeenCalledWith("owner__repo");
    expect(fork).toHaveBeenCalledWith("ws-1");
    expect(repoDisposed).toHaveBeenCalledTimes(1);
    expect(forkDisposed).toHaveBeenCalledTimes(1);
  });

  it("releases the repo handle when the fork fails, and rethrows", async () => {
    const repoDisposed = vi.fn();
    const artifacts = {
      get: vi.fn(async () => ({
        fork: async () => {
          throw new Error("fork refused");
        },
        [DISPOSE]: repoDisposed,
      })),
    } as unknown as ArtifactsNamespace;

    await expect(forkArtifactsRepo(artifacts, "owner__repo", "ws-1")).rejects.toThrow(
      "fork refused",
    );
    expect(repoDisposed).toHaveBeenCalledTimes(1);
  });

  it("still answers when the objects have nothing to dispose", async () => {
    const artifacts = {
      get: vi.fn(async () => ({ fork: async () => ({ name: "ws", remote: "r", token: "t" }) })),
    } as unknown as ArtifactsNamespace;

    expect(await forkArtifactsRepo(artifacts, "owner__repo", "ws")).toEqual({ remote: "r" });
  });
});

const SRC = new URL("../src/", import.meta.url);

/** Every TypeScript source file under src/, as a forward-slash path relative to it. */
function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true })
    .map((path) => path.split("\\").join("/"))
    .filter((path) => /\.tsx?$/.test(path) && !path.endsWith(".d.ts"));
}

/** Source with comments removed, so prose that mentions `ARTIFACTS.get()` doesn't count. */
function code(rel: string): string {
  return readFileSync(new URL(rel, SRC), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/**
 * The modules allowed to call `get` on the Artifacts binding. Each one
 * releases the stub it gets; anywhere else, use one of their helpers
 * (`withArtifactsRepo`, `withNativeRepo`, `freshRepoToken`, `forkArtifactsRepo`).
 */
const GET_ALLOWED = new Set([
  "storage/artifacts-reads.ts",
  "storage/native-reads.ts",
  "storage/git-ops.ts",
  "storage/rpc-dispose.ts",
  "backup/repo-restore.ts",
  // SI-383: reads the drill fixture's remote and disposes the stub in a finally.
  "backup/drill-fixture.ts",
]);

/** A `get` call on the Artifacts binding, however it is named at the call site. */
const ARTIFACTS_GET = /\b(?:ARTIFACTS|artifacts)\s*\.\s*get\s*\(/;

describe("Artifacts stubs are only fetched where they are released", () => {
  const files = sourceFiles().map((rel) => ({ rel, text: code(rel) }));

  it("finds the source tree", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("calls ARTIFACTS.get only in the modules that dispose what it returns", () => {
    const offenders = files
      .filter((file) => ARTIFACTS_GET.test(file.text) && !GET_ALLOWED.has(file.rel))
      .map((file) => file.rel);
    expect(offenders).toEqual([]);
  });

  it("each allowed module releases RPC objects", () => {
    for (const rel of GET_ALLOWED) {
      const file = files.find((candidate) => candidate.rel === rel);
      expect(file, rel).toBeDefined();
      expect(file?.text, rel).toMatch(/\bdispose(?:Rpc|Stub)\s*\(/);
    }
  });

  it("forks a repo only through forkArtifactsRepo", () => {
    const offenders = files
      .filter((file) => file.rel !== "storage/rpc-dispose.ts" && /\.\s*fork\s*\(/.test(file.text))
      .map((file) => file.rel);
    expect(offenders).toEqual([]);
  });
});

describe("every policy read tries the native reads first", () => {
  it("passes the Artifacts binding to each loadPolicy call", () => {
    const missing: string[] = [];
    for (const rel of sourceFiles()) {
      if (rel === "evaluation/policy-loader.ts") continue;
      const text = code(rel);
      for (const match of text.matchAll(/\bloadPolicy\s*\(/g)) {
        // The call's arguments run to the matching close paren.
        let depth = 0;
        let end = (match.index ?? 0) + match[0].length - 1;
        for (; end < text.length; end++) {
          if (text[end] === "(") depth++;
          else if (text[end] === ")" && --depth === 0) break;
        }
        const args = text.slice(match.index, end + 1);
        if (!/\bartifacts\s*:/.test(args)) missing.push(`${rel}: ${args.split("\n")[0]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
