/**
 * Branch create and delete against a real git server, with nothing mocked but
 * the network hop (SI-45).
 *
 * `createBranchRef` and `deleteBranchRef` push from an empty repository holding
 * only the ref being written. That leans on how isomorphic-git's `push` decides
 * what to send, which `git-branches.test.ts` cannot show, because it mocks
 * `push`. So here `fetch` hands each request to `git http-backend` serving a
 * bare repository, and the tests read the result back with real `git`: the ref
 * landed where it should, the request carried an empty pack, and no clone was
 * fetched along the way.
 */
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBranchRef, deleteBranchRef } from "../src/storage/git-ops";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

/** No user or system git config: a contributor's settings must not decide a test. */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
}

const REMOTE = "https://git.test/repo.git";

interface Seen {
  method: string;
  service: string;
  body: Uint8Array;
}

let root = "";
let bare = "";
let seen: Seen[] = [];
/** Runs once, just before the server answers the push's ref advertisement. */
let beforeReceivePackAdvert: (() => void) | null = null;
/** Runs once, just before the server applies the push itself. */
let beforeReceivePackPost: (() => void) | null = null;
/** When set, a receive-pack POST is answered with this many zero bytes instead. */
let receivePackAnswerBytes: number | null = null;

/** The bytes of a CGI response, split into status, headers and body. */
function parseCgi(out: Uint8Array): Response {
  let split = -1;
  for (let i = 0; i + 3 < out.length; i++) {
    if (out[i] === 13 && out[i + 1] === 10 && out[i + 2] === 13 && out[i + 3] === 10) {
      split = i;
      break;
    }
  }
  if (split < 0) throw new Error("http-backend sent no header block");
  const head = new TextDecoder().decode(out.subarray(0, split));
  const headers = new Headers();
  let status = 200;
  for (const line of head.split("\r\n")) {
    const colon = line.indexOf(":");
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key.toLowerCase() === "status") status = Number.parseInt(value, 10);
    else headers.set(key, value);
  }
  return new Response(out.slice(split + 4), { status, headers });
}

async function serve(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
  const headers = new Headers(init?.headers);
  const service =
    url.searchParams.get("service") ?? url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  if (service === "git-receive-pack" && method === "GET" && beforeReceivePackAdvert) {
    const hook = beforeReceivePackAdvert;
    beforeReceivePackAdvert = null;
    hook();
  }
  if (service === "git-receive-pack" && method === "POST" && beforeReceivePackPost) {
    const hook = beforeReceivePackPost;
    beforeReceivePackPost = null;
    hook();
  }
  seen.push({ method, service, body });
  if (service === "git-receive-pack" && method === "POST" && receivePackAnswerBytes !== null) {
    // A well-formed report-status that says the ref landed, then padding: only
    // a reader that stops at its size limit can tell this answer is wrong.
    const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
    const report = new TextEncoder().encode(
      `${pkt("unpack ok\n")}${pkt("ok refs/heads/from-history\n")}0000`,
    );
    // Padded with flush-pkts, which a report-status reader skips.
    const padding = new TextEncoder().encode("0000".repeat(receivePackAnswerBytes / 4));
    const answer = new Uint8Array(report.byteLength + padding.byteLength);
    answer.set(report, 0);
    answer.set(padding, report.byteLength);
    return new Response(answer, {
      headers: { "content-type": "application/x-git-receive-pack-result" },
    });
  }
  const out = execFileSync("git", ["http-backend"], {
    env: {
      ...GIT_ENV,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      // http-backend serves receive-pack only to an authenticated user.
      REMOTE_USER: "x",
      REQUEST_METHOD: method,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.replace(/^\?/, ""),
      CONTENT_TYPE: headers.get("content-type") ?? "",
      CONTENT_LENGTH: String(body.byteLength),
    },
    input: body,
    maxBuffer: 64 * 1024 * 1024,
  }) as unknown as Uint8Array;
  return parseCgi(out);
}

/** The object count a receive-pack request's pack declares, or null with no pack. */
function packObjectCount(body: Uint8Array): number | null {
  const magic = [0x50, 0x41, 0x43, 0x4b]; // "PACK"
  for (let i = 0; i + 12 <= body.length; i++) {
    if (magic.every((b, k) => body[i + k] === b)) {
      return new DataView(body.buffer, body.byteOffset + i + 8, 4).getUint32(0);
    }
  }
  return null;
}

function ref(name: string): string | null {
  try {
    return git(bare, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
  } catch {
    return null;
  }
}

beforeEach(() => {
  seen = [];
  beforeReceivePackAdvert = null;
  beforeReceivePackPost = null;
  receivePackAnswerBytes = null;
  root = execFileSync("mktemp", ["-d"], { encoding: "utf8" }).trim();
  const work = `${root}/work`;
  bare = `${root}/repo.git`;
  execFileSync("mkdir", [work], { encoding: "utf8" });
  git(work, ["init", "--quiet", "--initial-branch=main"]);
  git(work, ["commit", "--quiet", "--allow-empty", "-m", "one"]);
  git(work, ["branch", "release"]);
  git(work, ["commit", "--quiet", "--allow-empty", "-m", "two"]);
  git(work, ["branch", "stale"]);
  git(root, ["clone", "--quiet", "--bare", work, bare]);
  vi.stubGlobal("fetch", serve);
});

afterEach(() => {
  vi.unstubAllGlobals();
  execFileSync("rm", ["-rf", root], { encoding: "utf8" });
});

describe("branch writes on the wire", () => {
  it("creates a branch at the default tip with a ref-only push and no clone", async () => {
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "feature/x",
      defaultBranch: "main",
    });
    expect(result.success).toBe(true);
    expect(ref("feature/x")).toBe(ref("main"));

    // Nothing was fetched: a clone is an upload-pack POST.
    expect(seen.filter((r) => r.service === "git-upload-pack" && r.method === "POST")).toEqual([]);
    const posts = seen.filter((r) => r.service === "git-receive-pack" && r.method === "POST");
    expect(posts).toHaveLength(1);
    expect(packObjectCount((posts[0] as Seen).body)).toBe(0);
  });

  it("creates a branch at another branch's tip, which is not in the default branch's head", async () => {
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "hotfix",
      startPoint: "release",
      defaultBranch: "main",
    });
    expect(result.success).toBe(true);
    expect(ref("hotfix")).toBe(ref("release"));
    expect(seen.filter((r) => r.service === "git-upload-pack" && r.method === "POST")).toEqual([]);
  });

  it("does not move a branch that appeared after the pre-check", async () => {
    // Made at an older commit than the push would send, so a push that went
    // ahead would fast-forward it.
    beforeReceivePackAdvert = () => git(bare, ["branch", "feature/x", "release"]);
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "feature/x",
      defaultBranch: "main",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toEqual({ kind: "exists", name: "feature/x" });
    expect(ref("feature/x")).toBe(ref("release"));
    expect(seen.filter((r) => r.service === "git-receive-pack" && r.method === "POST")).toEqual([]);
  });

  it("reports a branch made after the push's advertisement as existing, and leaves it", async () => {
    // The ref command claims the branch does not exist, so the remote refuses
    // it, and that refusal is the same answer as the pre-check's.
    beforeReceivePackPost = () => git(bare, ["branch", "feature/x", "release"]);
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "feature/x",
      defaultBranch: "main",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toEqual({ kind: "exists", name: "feature/x" });
    expect(ref("feature/x")).toBe(ref("release"));
  });

  it("deletes a branch with no clone", async () => {
    const result = await deleteBranchRef(REMOTE, "tok", logger, {
      name: "stale",
      defaultBranch: "main",
    });
    expect(result.success).toBe(true);
    expect(ref("stale")).toBeNull();
    expect(ref("main")).not.toBeNull();
    expect(seen.filter((r) => r.service === "git-upload-pack" && r.method === "POST")).toEqual([]);
  });

  it("deletes a branch even when the recorded default branch is gone from the remote", async () => {
    const result = await deleteBranchRef(REMOTE, "tok", logger, {
      name: "stale",
      defaultBranch: "trunk",
    });
    expect(result.success).toBe(true);
    expect(ref("stale")).toBeNull();
  });
});

describe("branch create from a raw commit sha (SI-211)", () => {
  /** A commit on main's history that no ref points at any more. */
  function historicalCommit(): string {
    const work = `${root}/work`;
    git(work, ["commit", "--quiet", "--allow-empty", "-m", "three"]);
    const three = git(work, ["rev-parse", "HEAD"]);
    git(work, ["commit", "--quiet", "--allow-empty", "-m", "four"]);
    git(work, ["push", "--quiet", bare, "main"]);
    return three;
  }

  it("with a native read that finds it, pushes the ref with an empty pack and clones nothing", async () => {
    const three = historicalCommit();
    const asked: string[] = [];
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "from-history",
      startPoint: three,
      defaultBranch: "main",
      startPointInHistory: async (sha) => {
        asked.push(sha);
        return "found";
      },
    });
    expect(result).toEqual({ success: true, data: { name: "from-history", oid: three } });
    expect(asked).toEqual([three]);
    expect(ref("from-history")).toBe(three);
    expect(seen.filter((r) => r.service === "git-upload-pack" && r.method === "POST")).toEqual([]);
    const posts = seen.filter((r) => r.service === "git-receive-pack" && r.method === "POST");
    expect(posts).toHaveLength(1);
    expect(packObjectCount((posts[0] as Seen).body)).toBe(0);
  });

  it("refuses a sha the native read says the repository does not hold, without a clone", async () => {
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "nowhere",
      startPoint: "f".repeat(40),
      defaultBranch: "main",
      startPointInHistory: async () => "missing",
    });
    expect(result).toEqual({
      success: false,
      error: { kind: "bad-start-point", startPoint: "f".repeat(40) },
    });
    expect(ref("nowhere")).toBeNull();
    expect(seen.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("clones to check it when the native read cannot settle it", async () => {
    const three = historicalCommit();
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "from-history",
      startPoint: three,
      defaultBranch: "main",
      startPointInHistory: async () => "unknown",
    });
    expect(result.success).toBe(true);
    expect(ref("from-history")).toBe(three);
    expect(
      seen.filter((r) => r.service === "git-upload-pack" && r.method === "POST").length,
    ).toBeGreaterThan(0);
  });

  it("reports a refusal for any other reason as an error, not as an existing branch", async () => {
    const three = historicalCommit();
    execFileSync(
      "sh",
      ["-c", `printf '#!/bin/sh\\nexit 1\\n' > hooks/pre-receive && chmod +x hooks/pre-receive`],
      {
        cwd: bare,
      },
    );
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "from-history",
      startPoint: three,
      defaultBranch: "main",
      startPointInHistory: async () => "found",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect("kind" in result.error).toBe(false);
    expect(ref("from-history")).toBeNull();
  });

  it("stops reading a receive-pack answer far larger than a report-status, and fails", async () => {
    // The answer below claims success; without the limit it would be believed.
    const three = historicalCommit();
    receivePackAnswerBytes = 1024 * 1024;
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "from-history",
      startPoint: three,
      defaultBranch: "main",
      startPointInHistory: async () => "found",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect("kind" in result.error).toBe(false);
  });

  it("reports a branch made after the pre-check as existing, and leaves it", async () => {
    const three = historicalCommit();
    beforeReceivePackPost = () => git(bare, ["branch", "from-history", "release"]);
    const result = await createBranchRef(REMOTE, "tok", logger, {
      name: "from-history",
      startPoint: three,
      defaultBranch: "main",
      startPointInHistory: async () => "found",
    });
    expect(result).toEqual({ success: false, error: { kind: "exists", name: "from-history" } });
    expect(ref("from-history")).toBe(ref("release"));
  });
});
