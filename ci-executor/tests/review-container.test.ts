/**
 * The review job's in-container scripts, run for real (SI-105): `review.sh`
 * under this machine's bash and git, with a stand-in for the Codex CLI that
 * records how it was called and answers like Codex does, and `repo-notes.mjs`
 * against a fixture repository.
 *
 * Not covered: the real Codex binary, its TLS through the interception CA and
 * its sandbox inside a Cloudflare container. See the README.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REVIEW = fileURLToPath(new URL("../container/review.sh", import.meta.url));
const NOTES = fileURLToPath(new URL("../container/repo-notes.mjs", import.meta.url));

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "stratum-review-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

/** A checkout as prepare.sh leaves it: base under refs/stratum/base, the change committed on top. */
function checkout(): string {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV } });
  git("init", "--quiet", ".");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "AGENTS.md"), "# Rules\n");
  writeFileSync(join(dir, "package-lock.json"), '{"lockfileVersion":3}\n');
  writeFileSync(
    join(dir, "src/a.ts"),
    "/** Adds numbers. */\nexport const add = (a: number, b: number) => a + b;\n",
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  git("update-ref", "refs/stratum/base", "HEAD");
  writeFileSync(
    join(dir, "src/a.ts"),
    "/** Adds numbers. */\nexport const add = (a: number, b: number) => a - b;\n",
  );
  git("commit", "--quiet", "-am", "Change under test");
  return dir;
}

/**
 * A stand-in for `codex`: records its argv, environment and stdin, copies the
 * config it was given, then writes the answer the test chose to `-o`.
 */
function fakeCodex(answer: string | null, exitCode = 0): { bin: string; record: string } {
  const dir = tempDir();
  const record = join(dir, "record");
  const bin = join(dir, "codex");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
{ printf 'ARGS %s\\n' "$*"; printf 'KEY %s\\n' "$STRATUM_REVIEW_API_KEY"; } > "${record}"
cat "$CODEX_HOME/config.toml" > "${record}.config"
cat > "${record}.stdin"
${answer === null ? "" : `printf '%s' '${answer}' > "$out"`}
echo '{"type":"turn.completed","usage":{"input_tokens":1}}'
exit ${exitCode}
`,
    { mode: 0o755 },
  );
  return { bin, record };
}

function runReview(work: string, codex: string, extra: Record<string, string> = {}) {
  const job = tempDir();
  mkdirSync(join(job, "review"));
  writeFileSync(join(job, "review/brief.md"), "Review the change in diff.patch strictly.\n");
  writeFileSync(join(job, "review/pr.md"), "# Make add subtract\n");
  const warm = tempDir();
  const result = spawnSync("bash", [REVIEW], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: job,
      STRATUM_WORKSPACE: work,
      STRATUM_REVIEW_DIR: join(job, "review"),
      STRATUM_REVIEW_OUTPUT: join(job, "out/review.json"),
      STRATUM_REVIEW_MODEL: "gpt-6.1-terra",
      STRATUM_REVIEW_EFFORT: "medium",
      STRATUM_REVIEW_SANDBOX: "read-only",
      STRATUM_REVIEW_NOTES: "1",
      STRATUM_REVIEW_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai",
      STRATUM_REVIEW_API_KEY: "attached-by-the-stratum-executor",
      STRATUM_WARM_DIR: warm,
      STRATUM_CODEX_BIN: codex,
      STRATUM_NOTES_SCRIPT: NOTES,
      ...extra,
    },
  });
  return { result, job, warm };
}

describe("review.sh", () => {
  it("runs Codex on the gateway route with the brief, the diff and a map, and keeps its answer", () => {
    const work = checkout();
    const codex = fakeCodex('{"findings":[]}');
    const { result, job } = runReview(work, codex.bin);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(job, "out/review.json"), "utf8")).toBe('{"findings":[]}');

    const args = readFileSync(codex.record, "utf8");
    expect(args).toContain("exec --json --ephemeral --skip-git-repo-check --sandbox read-only");
    expect(args).toContain("KEY attached-by-the-stratum-executor");
    const config = readFileSync(`${codex.record}.config`, "utf8");
    expect(config).toContain('model = "gpt-6.1-terra"');
    expect(config).toContain('model_reasoning_effort = "medium"');
    expect(config).toContain('base_url = "https://gateway.ai.cloudflare.com/v1/acct/gw/openai"');
    expect(config).toContain('env_key = "STRATUM_REVIEW_API_KEY"');

    // The map comes first, so reviews of one base share a cacheable prefix.
    const prompt = readFileSync(`${codex.record}.stdin`, "utf8");
    expect(prompt.indexOf("# Repository map")).toBeLessThan(prompt.indexOf("Review the change"));
    expect(prompt).toContain("src/a.ts: Adds numbers.");
    expect(readFileSync(join(job, "review/diff.patch"), "utf8")).toContain(
      "+export const add = (a: number, b: number) => a - b;",
    );
  });

  it("fails when Codex leaves no usable answer", () => {
    const work = checkout();
    expect(runReview(work, fakeCodex(null, 1).bin).result.status).toBe(1);
    expect(runReview(checkout(), fakeCodex("not json").bin).result.status).toBe(1);
  });

  it("links the image's dependencies only when the lockfile matches", () => {
    const work = checkout();
    const codex = fakeCodex('{"findings":[]}');
    const job = tempDir();
    const warm = tempDir();
    mkdirSync(join(warm, "node_modules"));
    writeFileSync(join(warm, "package-lock.json"), '{"lockfileVersion":3}\n');
    mkdirSync(join(job, "review"));
    writeFileSync(join(job, "review/brief.md"), "Review.\n");
    const run = (lock: string) => {
      writeFileSync(join(warm, "package-lock.json"), lock);
      return spawnSync("bash", [REVIEW], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          STRATUM_WORKSPACE: work,
          STRATUM_REVIEW_DIR: join(job, "review"),
          STRATUM_REVIEW_OUTPUT: join(job, "out/review.json"),
          STRATUM_REVIEW_MODEL: "gpt-6.1-terra",
          STRATUM_REVIEW_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai",
          STRATUM_REVIEW_API_KEY: "placeholder",
          STRATUM_WARM_DIR: warm,
          STRATUM_CODEX_BIN: codex.bin,
        },
      });
    };
    expect(run('{"lockfileVersion":2}\n').stdout).toContain("reviewing without node_modules");
    expect(run('{"lockfileVersion":3}\n').stdout).toContain(
      "using the image's installed dependencies",
    );
  });

  it("refuses to run without a brief", () => {
    const work = checkout();
    const job = tempDir();
    const result = spawnSync("bash", [REVIEW], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        STRATUM_WORKSPACE: work,
        STRATUM_REVIEW_DIR: job,
        STRATUM_REVIEW_MODEL: "m",
        STRATUM_REVIEW_BASE_URL: "https://x",
        STRATUM_REVIEW_API_KEY: "k",
      },
    });
    expect(result.status).toBe(2);
  });
});

describe("repo-notes.mjs", () => {
  it("maps the base tree the same way every time", () => {
    const work = checkout();
    const once = execFileSync("node", [NOTES, "refs/stratum/base"], {
      cwd: work,
      encoding: "utf8",
    });
    const twice = execFileSync("node", [NOTES, "refs/stratum/base"], {
      cwd: work,
      encoding: "utf8",
    });
    expect(once).toBe(twice);
    expect(once).toContain("- AGENTS.md");
    expect(once).toContain("- src/a.ts: Adds numbers.");
  });
});
