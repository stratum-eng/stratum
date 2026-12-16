/**
 * Mirror every repo in one Artifacts namespace into another account (SI-170, plan step E3).
 *
 * Run locally, never in CI and never from the Worker:
 *
 *   node scripts/cf-migration/artifacts-mirror.mjs [--dry-run | --verify] [--repo <name>]
 *
 * Environment (tokens are read here and nowhere else):
 *   SOURCE_ACCOUNT_ID, SOURCE_CF_API_TOKEN   token with Artifacts Read and Edit
 *     (Edit only to mint short-lived read-scoped git tokens; nothing in the
 *     source is changed)
 *   TARGET_ACCOUNT_ID, TARGET_CF_API_TOKEN   token with Artifacts Read and Edit
 *   ARTIFACTS_NAMESPACE                      e.g. stratum-prod or stratum-staging
 *   TARGET_ARTIFACTS_NAMESPACE               optional, defaults to ARTIFACTS_NAMESPACE
 *
 * Create the target namespace before the first run (plan 4c step 4): a namespace
 * created implicitly by the first repo has no jurisdiction set.
 *
 * For each source repo:
 *   1. Create the repo in the target namespace if it is missing, with the same
 *      name, description and default branch.
 *   2. Mint a read token on the source repo and a write token on the target
 *      repo, each valid for 15 minutes.
 *   3. `git clone --mirror` from the source, `git push --mirror` to the target.
 *   4. Compare `git ls-remote` output on both sides.
 *
 * Git gets the token through a credential helper that reads it from the child
 * process environment, never from a URL or an argument, and redirects are not
 * followed. Remotes must be plain https under *.artifacts.cloudflare.net. Each
 * clone lives in a private temporary directory that is deleted after the repo.
 *
 * Output is repo names and ref counts. Tokens and file contents are never printed.
 *
 * Modes:
 *   --dry-run  lists source repos and whether each exists in the target; changes nothing.
 *   --verify   compares refs for every repo; changes nothing.
 *   --repo <name>  only that repo.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cfClient, checkedAccountId, makePacer, requireEnv } from "./cf-api.mjs";

const ARTIFACTS_HOST_SUFFIX = ".artifacts.cloudflare.net";
/** Repo and namespace names as Artifacts accepts them; also keeps them safe in a path. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TOKEN_TTL_SECONDS = 900;

/**
 * The remote as git should be given it, or an error. Only plain https remotes on
 * the Artifacts git host, with no credentials, query or fragment, are accepted,
 * so a token can only go to Cloudflare's git host.
 * @param {string} remote
 * @returns {string}
 */
export function checkedRemote(remote) {
  let url;
  try {
    url = new URL(remote);
  } catch {
    throw new Error("Repo remote is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("Repo remote must use https");
  if (url.username !== "" || url.password !== "")
    throw new Error("Repo remote carries credentials");
  if (url.search !== "" || url.hash !== "") throw new Error("Repo remote has a query or fragment");
  if (
    !url.hostname.endsWith(ARTIFACTS_HOST_SUFFIX) ||
    url.hostname === ARTIFACTS_HOST_SUFFIX.slice(1)
  ) {
    throw new Error("Repo remote is not under *.artifacts.cloudflare.net");
  }
  return url.href;
}

/** @param {string} value @param {string} what */
export function checkedName(value, what) {
  if (!NAME.test(value)) throw new Error(`${what} has characters this script does not accept`);
  return value;
}

/**
 * Environment for a git child process that authenticates with `token`.
 *
 * Config comes through GIT_CONFIG_* variables so nothing secret is on the
 * command line. The first helper entry clears any helper configured on the
 * machine; the second answers with username `x` (as the Worker does, see
 * makeAuth in src/storage/git-ops.ts) and the token from STRATUM_MIGRATION_GIT_TOKEN.
 *
 * @param {Record<string, string | undefined>} base
 * @param {string} token
 */
export function gitEnv(base, token) {
  const config = [
    ["credential.helper", ""],
    [
      "credential.helper",
      '!f() { test "$1" = get || exit 0; echo username=x; printf "password=%s\\n" "$STRATUM_MIGRATION_GIT_TOKEN"; }; f',
    ],
    ["http.followRedirects", "false"],
    ["core.askPass", ""],
  ];
  const { GIT_ASKPASS: _askPass, SSH_ASKPASS: _sshAskPass, ...rest } = base;
  const env = {
    ...rest,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    // Ignore the operator's own config too: an insteadOf rule there could send the
    // token to another host.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: String(config.length),
    STRATUM_MIGRATION_GIT_TOKEN: token,
  };
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * `git ls-remote` output reduced to sorted "<oid> <ref>" lines.
 * @param {string} output
 */
export function normalizeRefs(output) {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.split(/\s+/).slice(0, 2).join(" "))
    .sort();
}

/**
 * @param {string[]} a
 * @param {string[]} b
 */
export function sameRefs(a, b) {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/** A process environment with every token variable this script reads removed. */
function scrubbedEnv(env) {
  const {
    SOURCE_CF_API_TOKEN: _source,
    TARGET_CF_API_TOKEN: _target,
    CLOUDFLARE_API_TOKEN: _cloudflare,
    ...rest
  } = env;
  return rest;
}

/**
 * Run git without a shell. Output is captured and returned, never printed, and
 * on failure only the exit code is reported (git can echo a remote URL).
 */
function git(args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", () => {});
    child.on("error", () => reject(new Error(`git ${args[0]} could not start`)));
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`git ${args[0]} exited with code ${code}`));
    });
  });
}

async function listRepos(client, namespace) {
  const repos = [];
  let cursor = "";
  for (;;) {
    const qs = new URLSearchParams({ limit: "200", sort: "name", direction: "asc" });
    if (cursor) qs.set("cursor", cursor);
    const page = await client.request("GET", `/artifacts/namespaces/${namespace}/repos?${qs}`);
    const result = page.result ?? [];
    repos.push(...result);
    const next = page.result_info?.cursor ?? "";
    if (!next || result.length === 0 || next === cursor) break;
    cursor = next;
  }
  return repos;
}

async function getRepo(client, namespace, name) {
  const res = await client.request("GET", `/artifacts/namespaces/${namespace}/repos/${name}`, {
    allow404: true,
  });
  return res?.result ?? null;
}

async function mintToken(client, namespace, repo, scope) {
  const res = await client.request("POST", `/artifacts/namespaces/${namespace}/tokens`, {
    json: { repo, scope, ttl: TOKEN_TTL_SECONDS },
  });
  const token = res.result?.plaintext;
  if (typeof token !== "string" || token === "") throw new Error(`No ${scope} token returned`);
  return token;
}

async function lsRemote(remote, token, env) {
  return normalizeRefs(
    await git(["ls-remote", remote], { cwd: tmpdir(), env: gitEnv(env, token) }),
  );
}

function readConfig(env) {
  const source = {
    accountId: checkedAccountId(requireEnv(env, "SOURCE_ACCOUNT_ID"), "SOURCE_ACCOUNT_ID"),
    token: requireEnv(env, "SOURCE_CF_API_TOKEN"),
  };
  const target = {
    accountId: checkedAccountId(requireEnv(env, "TARGET_ACCOUNT_ID"), "TARGET_ACCOUNT_ID"),
    token: requireEnv(env, "TARGET_CF_API_TOKEN"),
  };
  const sourceNamespace = checkedName(
    requireEnv(env, "ARTIFACTS_NAMESPACE"),
    "ARTIFACTS_NAMESPACE",
  );
  const targetNamespace = checkedName(
    env.TARGET_ARTIFACTS_NAMESPACE?.trim() || sourceNamespace,
    "TARGET_ARTIFACTS_NAMESPACE",
  );
  if (source.accountId === target.accountId && sourceNamespace === targetNamespace) {
    throw new Error("Source and target are the same namespace");
  }
  return { source, target, sourceNamespace, targetNamespace };
}

function parseArgs(argv) {
  const opts = { dryRun: false, verify: false, repo: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--verify") opts.verify = true;
    else if (arg === "--repo") opts.repo = checkedName(argv[++i] ?? "", "--repo");
    else throw new Error(`Unknown option ${arg}`);
  }
  if (opts.dryRun && opts.verify) throw new Error("Use --dry-run or --verify, not both");
  return opts;
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @param {{ fetchImpl?: typeof fetch, minIntervalMs?: number }} [deps] For tests.
 */
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const opts = parseArgs(argv);
  const cfg = readConfig(env);
  const childEnv = scrubbedEnv(env);
  // One pacer for both: the API's rate limit is per user, and both tokens may be one user's.
  const pacer = makePacer(deps.minIntervalMs);
  const fetchImpl = deps.fetchImpl;
  const source = cfClient({ ...cfg.source, label: "source", pacer, fetchImpl });
  const target = cfClient({ ...cfg.target, label: "target", pacer, fetchImpl });

  let repos = await listRepos(source, cfg.sourceNamespace);
  if (opts.repo) repos = repos.filter((r) => r.name === opts.repo);
  console.log(`Source repos in ${cfg.sourceNamespace}: ${repos.length}`);

  let failures = 0;
  let created = 0;
  let readOnly = 0;
  for (const repo of repos) {
    const name = checkedName(String(repo.name ?? ""), "Source repo name");
    try {
      const sourceRemote = checkedRemote(String(repo.remote ?? ""));
      if (repo.read_only) readOnly++;
      let targetRepo = await getRepo(target, cfg.targetNamespace, name);

      if (opts.dryRun) {
        console.log(`  ${name}: ${targetRepo ? "exists in target" : "would be created"}`);
        continue;
      }
      if (opts.verify) {
        if (!targetRepo) {
          console.log(`  ${name}: MISSING in target`);
          failures++;
          continue;
        }
        const [a, b] = await Promise.all([
          lsRemote(
            sourceRemote,
            await mintToken(source, cfg.sourceNamespace, name, "read"),
            childEnv,
          ),
          lsRemote(
            checkedRemote(String(targetRepo.remote ?? "")),
            await mintToken(target, cfg.targetNamespace, name, "read"),
            childEnv,
          ),
        ]);
        const ok = sameRefs(a, b);
        if (!ok) failures++;
        console.log(`  ${name}: ${a.length} refs -> ${b.length} refs ${ok ? "ok" : "DIFFERENT"}`);
        continue;
      }

      if (!targetRepo) {
        const res = await target.request(
          "POST",
          `/artifacts/namespaces/${cfg.targetNamespace}/repos`,
          {
            json: {
              name,
              ...(typeof repo.description === "string" ? { description: repo.description } : {}),
              ...(typeof repo.default_branch === "string"
                ? { default_branch: repo.default_branch }
                : {}),
              read_only: false,
            },
          },
        );
        // The create answer carries a token; it is dropped unread.
        targetRepo = { remote: res.result?.remote };
        created++;
      }
      const targetRemote = checkedRemote(String(targetRepo.remote ?? ""));

      const workdir = await mkdtemp(join(tmpdir(), "stratum-mirror-"));
      try {
        const mirror = join(workdir, "repo.git");
        const readToken = await mintToken(source, cfg.sourceNamespace, name, "read");
        await git(["clone", "--mirror", "--quiet", sourceRemote, mirror], {
          cwd: workdir,
          env: gitEnv(childEnv, readToken),
        });
        const writeToken = await mintToken(target, cfg.targetNamespace, name, "write");
        await git(["push", "--mirror", "--quiet", targetRemote], {
          cwd: mirror,
          env: gitEnv(childEnv, writeToken),
        });
        const [a, b] = await Promise.all([
          lsRemote(sourceRemote, readToken, childEnv),
          lsRemote(targetRemote, writeToken, childEnv),
        ]);
        const ok = sameRefs(a, b);
        if (!ok) failures++;
        console.log(`  ${name}: ${a.length} refs -> ${b.length} refs ${ok ? "ok" : "DIFFERENT"}`);
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    } catch (error) {
      failures++;
      console.log(`  ${name}: FAILED (${error instanceof Error ? error.message : "error"})`);
    }
  }

  if (!opts.dryRun && !opts.verify) console.log(`Created in target: ${created}`);
  if (readOnly > 0) {
    console.log(
      `Read-only in source: ${readOnly} (created writable in target; set read-only by hand)`,
    );
  }
  console.log(failures === 0 ? "Result: PASS" : `Result: FAIL (${failures} repos)`);
  return failures === 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (ok) => process.exit(ok ? 0 : 1),
    (error) => {
      console.error(error instanceof Error ? error.message : "artifacts-mirror failed");
      process.exit(1);
    },
  );
}
