/**
 * The in-sandbox checkout (SI-139): the command and credentials file the
 * Worker hands a sandbox, so the sandbox evaluator and the post-merge check
 * check the pinned commit out themselves instead of the Worker cloning it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CHECKOUT_CREDENTIALS_PATH,
  checkoutCommandFor,
  checkoutInSandbox,
  credentialsFileFor,
} from "../src/evaluation/sandbox-checkout";
import type { SandboxInstance } from "../src/types";

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/ws.git";
const COMMIT = "a".repeat(40);
const TOKEN = "art_v1/sec+ret=";

describe("checkoutCommandFor", () => {
  it("never carries a token, and pins the commit it checks out", () => {
    const command = checkoutCommandFor(REMOTE, COMMIT);
    expect(command).toContain(`'${REMOTE}'`);
    expect(command).toContain(`checkout -q --detach ${COMMIT}`);
    expect(command).toContain(`test "$(git rev-parse HEAD)" = ${COMMIT}`);
    expect(command).toContain(`rm -f ${CHECKOUT_CREDENTIALS_PATH}`);
    expect(command).toContain("credential.helper= ");
    expect(command).toContain("-c http.followRedirects=false fetch");
  });

  it.each([
    ["http://acct.artifacts.cloudflare.net/ws.git", "https"],
    ["https://user:pw@acct.artifacts.cloudflare.net/ws.git", "credentials"],
    ["https://acct.artifacts.cloudflare.net/ws.git?x=1", "query"],
    ["https://acct.artifacts.cloudflare.net/it's.git", "quote"],
    ["not a url", "valid URL"],
    ["https://127.0.0.1/ws.git", "Stratum git remote"],
    ["https://169.254.169.254/latest", "Stratum git remote"],
    ["https://[::1]/ws.git", "Stratum git remote"],
    ["https://localhost/ws.git", "Stratum git remote"],
    ["https://evil.example/git/ns/ws.git", "Stratum git remote"],
    ["https://acct.artifacts.cloudflare.net.evil.example/ws.git", "Stratum git remote"],
    ["https://artifacts.cloudflare.net/ws.git", "Stratum git remote"],
  ])("refuses the remote %s", (remote, why) => {
    expect(() => checkoutCommandFor(remote, COMMIT)).toThrow(why);
  });

  it.each(["main", "abc123", `${COMMIT}; rm -rf /`, "A".repeat(40)])(
    "refuses %s as a commit",
    (commit) => {
      expect(() => checkoutCommandFor(REMOTE, commit)).toThrow("full commit id");
    },
  );
});

describe("credentialsFileFor", () => {
  it("names only the host, with the token URL-encoded", () => {
    expect(credentialsFileFor(REMOTE, TOKEN)).toBe(
      `https://x:${encodeURIComponent(TOKEN)}@acct.artifacts.cloudflare.net\n`,
    );
  });
});

describe("checkoutInSandbox", () => {
  function sandbox(result: { exitCode: number; stdout: string; stderr: string }) {
    const instance: SandboxInstance = {
      writeFile: vi.fn().mockResolvedValue(undefined),
      run: vi.fn().mockResolvedValue(result),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    return instance;
  }

  it("stages the token in the credentials file, runs one command, and reports the probes", async () => {
    const instance = sandbox({
      exitCode: 0,
      stdout: "stratum-present:package.json\nstratum-present:package-lock.json\n",
      stderr: "",
    });
    const result = await checkoutInSandbox(
      instance,
      { remote: REMOTE, token: TOKEN, commit: COMMIT },
      { timeout: 5_000 },
    );
    expect(instance.writeFile).toHaveBeenCalledWith(
      CHECKOUT_CREDENTIALS_PATH,
      credentialsFileFor(REMOTE, TOKEN),
    );
    const [command, opts] = vi.mocked(instance.run).mock.calls[0] ?? [];
    expect(command).not.toContain(TOKEN);
    expect(command).not.toContain(encodeURIComponent(TOKEN));
    expect(opts).toEqual({ timeout: 5_000 });
    expect(result).toEqual({
      exitCode: 0,
      output: "",
      present: new Set(["package.json", "package-lock.json"]),
    });
  });

  it("reports no files for a checkout that failed, and redacts the token from its output", async () => {
    const instance = sandbox({
      exitCode: 128,
      stdout: "stratum-present:package.json",
      stderr: `fatal: could not read ${TOKEN}`,
    });
    const result = await checkoutInSandbox(
      instance,
      { remote: REMOTE, token: TOKEN, commit: COMMIT },
      { timeout: 5_000 },
    );
    expect(result.exitCode).toBe(128);
    expect(result.present.size).toBe(0);
    expect(result.output).toBe("fatal: could not read [redacted]");
  });

  it("refuses unusable inputs before anything reaches the sandbox", async () => {
    const instance = sandbox({ exitCode: 0, stdout: "", stderr: "" });
    await expect(
      checkoutInSandbox(
        instance,
        { remote: REMOTE, token: TOKEN, commit: "main" },
        { timeout: 5_000 },
      ),
    ).rejects.toThrow("full commit id");
    expect(instance.writeFile).not.toHaveBeenCalled();
    expect(instance.run).not.toHaveBeenCalled();
  });
});

const hasGit = spawnSync("git", ["--version"]).status === 0;

// The command's shell, run for real against a local repository, so its exit
// status, its pin and its clean-up are what the sandbox would see. Only the
// remote is swapped for a local path: the https and credential handling are
// git's own.
describe.skipIf(!hasGit)("the checkout command, run by a shell", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();

  function repo(): { bare: string; first: string } {
    const root = mkdtempSync(join(tmpdir(), "si139-"));
    const src = join(root, "src");
    mkdirSync(src);
    git(src, "init", "-q", "-b", "main");
    writeFileSync(join(src, "package.json"), "{}");
    git(src, "add", ".");
    git(src, "commit", "-qm", "one");
    const first = git(src, "rev-parse", "HEAD");
    writeFileSync(join(src, "later.txt"), "x");
    git(src, "add", ".");
    git(src, "commit", "-qm", "two");
    const bare = join(root, "bare.git");
    git(root, "clone", "-q", "--bare", src, bare);
    return { bare, first };
  }

  function run(bare: string, commit: string) {
    const work = mkdtempSync(join(tmpdir(), "si139-work-"));
    writeFileSync(
      join(work, CHECKOUT_CREDENTIALS_PATH),
      "https://x:tok@acct.artifacts.cloudflare.net\n",
    );
    const command = checkoutCommandFor(REMOTE, commit).replace(`'${REMOTE}'`, `'${bare}'`);
    const result = spawnSync("sh", ["-c", command], { cwd: work, encoding: "utf8" });
    return { work, ...result };
  }

  it("checks out the pinned commit, not the branch tip, and deletes the credentials", () => {
    const { bare, first } = repo();
    const { work, status, stdout } = run(bare, first);
    expect(status).toBe(0);
    expect(stdout).toContain("stratum-present:package.json");
    expect(git(work, "rev-parse", "HEAD")).toBe(first);
    expect(existsSync(join(work, "later.txt"))).toBe(false);
    expect(existsSync(join(work, CHECKOUT_CREDENTIALS_PATH))).toBe(false);
  });

  it("fails, and still deletes the credentials, for a commit the remote does not have", () => {
    const { bare } = repo();
    const { work, status } = run(bare, "b".repeat(40));
    expect(status).not.toBe(0);
    expect(existsSync(join(work, CHECKOUT_CREDENTIALS_PATH))).toBe(false);
  });
});
