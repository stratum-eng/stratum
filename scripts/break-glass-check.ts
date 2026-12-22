/**
 * The rules behind `npm run break-glass:check` (SI-401): confirms that each
 * item of the break-glass runbook's "What you need before an incident"
 * (docs/runbooks/break-glass-self-hosting.md) is ready, so a rehearsal or an
 * incident does not find out the hard way. One line per item, pass or fail
 * with what to do; exit 1 on any failure.
 *
 * Read-only, with one stated exception. The Stratum API is sent GET for the
 * mirror and one POST for the resync **dry run** (`{"dryRun": true}`, fixed
 * text), which moves no branch, sends no event or webhook and leaves the
 * mirror as it is; it writes one audit entry, `branch.resync_dry_run`, and
 * nothing else. GitHub is only read with `gh api -i <path>` (a GET), through
 * cutover-check's `ghGet`. Cloudflare is sent one GET to its token-verify
 * endpoint. The local clone is only read: `git` commands that print, and two
 * files.
 *
 * Tokens go in an Authorization header only, never a URL, an argument or the
 * output: every line printed, errors included, passes through `redact` with
 * both the Stratum token and the Cloudflare token. A production URL is
 * refused without `--production`, before any token is read or any call made:
 * rehearsals belong on staging.
 *
 * No I/O of its own: tests/break-glass-check.test.ts drives it with stubs.
 * The runner is scripts/break-glass-check-run.ts.
 */
import { join } from "node:path";
import {
  blocksForcePushes,
  describeFailure,
  FORCE_PUSH_RULESET,
  type GhRun,
  ghGet,
  mirrorFromReply,
  type Parsed,
  parseFlags,
  projectPath,
  type Reply,
  readToken,
  redact,
  replyFromResponse,
  resolveTarget,
  rulesetCoversMain,
  sameName,
  stratumGet,
  type Target,
  TOKEN_OPTIONS,
  type TokenFileSystem,
} from "./cutover-check";

const RUNBOOK = "docs/runbooks/break-glass-self-hosting.md";
const OUR_MIRROR = `${RUNBOOK}, "Our mirror: stratum-eng/stratum"`;
/** The runbook's placeholder for the maintainer's team, until an owner creates it. */
export const TEAM_PLACEHOLDER = "<team-slug>";
/** The default branch the runbook's commands use (`BRANCH=main`). */
export const BRANCH = "main";
export const CLOUDFLARE_VERIFY_URL = "https://api.cloudflare.com/client/v4/user/tokens/verify";
/** The dry run's body: fixed text, so nothing else can reach the resync endpoint. */
export const RESYNC_DRY_RUN_BODY = '{"dryRun":true}';

export const USAGE = `usage: npm run break-glass:check -- --project @namespace/slug --repo owner/name --stratum-url URL --team TEAM_SLUG [--production] [--token-file PATH]

Run it from the top of the clone of the mirror repository that you keep for
incidents. The Stratum token (a project admin's personal read_write token) is
read from --token-file PATH (a file only you can read) or the STRATUM_TOKEN
environment variable, never from an argument. If CLOUDFLARE_API_TOKEN is set,
the deploy token is verified too.`;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export interface BreakGlassOptions {
  project: string;
  repo: string;
  stratumUrl: string;
  production: boolean;
  tokenFile?: string;
  /** The maintainer's team slug, as recorded in the runbook. Checked, not refused, here. */
  team?: string;
}

const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "project",
  "repo",
  "stratum-url",
  "token-file",
  "team",
]);
/** Options that would put either token on the command line: refused by name. */
const BREAK_GLASS_TOKEN_OPTIONS: ReadonlySet<string> = new Set([
  ...TOKEN_OPTIONS,
  "cloudflare-token",
  "cloudflare-api-token",
  "api-token",
]);

export function parseBreakGlassArgs(argv: readonly string[]): Parsed<BreakGlassOptions> {
  const flags = parseFlags(
    argv,
    VALUE_OPTIONS,
    BREAK_GLASS_TOKEN_OPTIONS,
    "Use --token-file PATH or STRATUM_TOKEN for Stratum, and CLOUDFLARE_API_TOKEN in the environment for Cloudflare.",
  );
  if (!flags.ok) return flags;
  const { values, positional, production } = flags.value;
  if (positional.length > 0)
    return { ok: false, message: "this command takes no positional words" };
  const project = values.get("project");
  const repo = values.get("repo");
  const stratumUrl = values.get("stratum-url");
  if (project === undefined || repo === undefined || stratumUrl === undefined) {
    return { ok: false, message: "--project, --repo and --stratum-url are all required" };
  }
  const options: BreakGlassOptions = { project, repo, stratumUrl, production };
  const tokenFile = values.get("token-file");
  if (tokenFile !== undefined) options.tokenFile = tokenFile;
  const team = values.get("team");
  if (team !== undefined) options.team = team;
  return { ok: true, value: options };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type ItemStatus = "pass" | "fail" | "skip";

export interface ItemResult {
  status: ItemStatus;
  item: string;
  detail: string;
}

export interface BreakGlassDeps {
  /** Runs `gh` with these arguments, no shell; returns its output even when it exits non-zero. */
  gh: (args: readonly string[]) => GhRun;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Runs `git` with these arguments in `cwd`, no shell. */
  git: (args: readonly string[]) => GitRun;
  /** Whether a path exists (a directory or a file). */
  exists: (path: string) => boolean;
  /** A file's text, or undefined if it can't be read. */
  readFile: (path: string) => string | undefined;
  /** The directory the command was run from. */
  cwd: string;
  /** The Stratum token. */
  token: string;
  /** CLOUDFLARE_API_TOKEN, when set. */
  cloudflareToken?: string;
  /** CLOUDFLARE_ACCOUNT_ID, when set: verifies an account-owned token. */
  cloudflareAccountId?: string;
  /** Now, for the deploy token's expiry. */
  now: () => Date;
}

export interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

// Small readers for JSON of unknown shape.
function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function field(value: unknown, key: string): unknown {
  return asObject(value)?.[key];
}
function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function short(sha: string | undefined): string {
  return sha ? sha.slice(0, 12) : "?";
}
function clip(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// ---------------------------------------------------------------------------
// Stratum: the mirror and the resync dry run
// ---------------------------------------------------------------------------

async function checkMirror(deps: BreakGlassDeps, target: Target): Promise<ItemResult> {
  const item = "Push mirror";
  const reply = await stratumGet(deps, target, projectPath(target, "/mirror"));
  const { mirror, error } = mirrorFromReply(reply);
  if (mirror === undefined) {
    return { status: "fail", item, detail: error ?? "the mirror could not be read" };
  }
  if (mirror === null) {
    return {
      status: "fail",
      item,
      detail: `not configured: set up the push mirror to ${target.repo} in the project's settings (docs/user-guide/push-mirror.md)`,
    };
  }
  const repo = asString(mirror.repo);
  if (!sameName(repo, target.repo)) {
    return {
      status: "fail",
      item,
      detail: `pushes to ${JSON.stringify(repo ?? null)}, not ${target.repo}: check --repo, or the mirror's repository in the project's settings`,
    };
  }
  if (mirror.enabled !== true) {
    return {
      status: "fail",
      item,
      detail: "paused: choose Resume mirror in the project's settings, then run this again",
    };
  }
  if (mirror.state !== "ok") {
    const lastError = asString(mirror.lastError);
    return {
      status: "fail",
      item,
      detail: `state ${JSON.stringify(mirror.state ?? null)}${lastError ? `, lastError: ${clip(lastError)}` : ""}: fix the cause, then choose Resume mirror or Push now in the project's settings (${RUNBOOK}, step 7)`,
    };
  }
  const pending = mirror.pending === true ? "; a push is pending" : "";
  return {
    status: "pass",
    item,
    detail: `ok, pushing to ${target.repo}, last pushed ${short(asString(mirror.lastPushedSha))}${pending}`,
  };
}

/** What to do about a dry run's refusal, by its code. */
const RESYNC_REFUSAL_HINTS: Readonly<Record<string, string>> = {
  ADMIN_REQUIRES_DIRECT_CREDENTIAL:
    "an OAuth grant can't run a resync: use a project admin's personal read_write API token",
  TOKEN_SCOPE_INSUFFICIENT:
    "the token is read-only: use a personal token with the read_write scope",
  SECOND_FACTOR_REQUIRED:
    "the organization's second-factor policy applies: sign in with a passkey and use a token made after it",
  IP_NOT_ALLOWED:
    "the organization's IP allowlist refused this network: run it from an allowed one",
  GITHUB_APP_NOT_INSTALLED: "install Stratum's GitHub App on the mirror repository",
  GITHUB_APP_NOT_AUTHORIZED: "link the App installation to the project's owner",
  GITHUB_APP_PERMISSION_DENIED: "give the App Contents: read on the mirror repository",
  GITHUB_ACCESS_DENIED: "GitHub refused the App's token for the repository: check the installation",
  GITHUB_APP_NOT_CONFIGURED: "the instance has no GitHub App configured",
  RESYNC_NO_UPSTREAM: "set up the push mirror to the mirror repository",
  RESYNC_DIVERGED: `the project and the mirror have diverged: see "If the resync is refused" in ${RUNBOOK}`,
  RESYNC_UPSTREAM_BRANCH_MISSING:
    "the mirror repository has no branch named as the project's default branch",
  RESYNC_PROJECT_BRANCH_MISSING: "the project has no commits",
};

async function checkResyncDryRun(deps: BreakGlassDeps, target: Target): Promise<ItemResult> {
  const item = "Resync dry run";
  let reply: Reply;
  try {
    // redirect "error": the header never follows a redirect to another host.
    const response = await deps.fetch(`${target.stratumUrl}${projectPath(target, "/resync")}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${deps.token}`,
        "Content-Type": "application/json",
      },
      body: RESYNC_DRY_RUN_BODY,
      redirect: "error",
    });
    reply = await replyFromResponse(response);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    reply = { status: 0, body: null, error: `request failed: ${reason}` };
  }
  const body = asObject(reply.body);
  if (reply.status === 200) {
    if (body?.dryRun !== true) {
      return {
        status: "fail",
        item,
        detail:
          "the answer is not marked dryRun: true. Read the project's default branch and its audit log for branch.resynced now",
      };
    }
    const status = asString(body.status);
    const projectSha = asString(body.projectSha);
    const upstreamSha = asString(body.upstreamSha);
    if (status === "up-to-date") {
      return {
        status: "pass",
        item,
        detail: `up-to-date: the project and GitHub both at ${short(projectSha ?? upstreamSha)}; writes one branch.resync_dry_run audit entry`,
      };
    }
    if (status === "would-fast-forward") {
      const count = typeof body.commitCount === "number" ? body.commitCount : "?";
      return {
        status: "fail",
        item,
        detail: `would fast-forward ${count} commits (${short(projectSha)} to ${short(upstreamSha)}): GitHub is ahead of the project, so someone pushed to the mirror directly. Find out who and what before relying on a resync`,
      };
    }
    return {
      status: "fail",
      item,
      detail: `unexpected dry-run status ${JSON.stringify(body.status ?? null)}`,
    };
  }
  if (reply.status === 0) {
    return { status: "fail", item, detail: describeFailure(reply, "a resync dry run", "run") };
  }
  const code = asString(body?.code);
  const message = asString(body?.error) ?? asString(body?.message);
  const hint =
    (code !== undefined && Object.hasOwn(RESYNC_REFUSAL_HINTS, code)
      ? RESYNC_REFUSAL_HINTS[code]
      : undefined) ??
    (reply.status === 401
      ? "the token was refused: check it is a current personal read_write token"
      : reply.status === 403
        ? "the token's account must be an admin of the project or its organization"
        : reply.status === 404
          ? "no such project, or the token's account can't see it: check --project"
          : `see the table in ${RUNBOOK}, step 6`);
  return {
    status: "fail",
    item,
    detail: `refused: HTTP ${reply.status}${code ? ` ${code}` : ""}${message ? ` (${clip(message)})` : ""}: ${hint}`,
  };
}

// ---------------------------------------------------------------------------
// GitHub: the force-push ruleset and the maintainer's team
// ---------------------------------------------------------------------------

function repoPath(target: Target, suffix: string): string {
  return `repos/${target.owner}/${target.name}${suffix}`;
}

const STEP_4 = "docs/developer/forge-mode-cutover.md, step 4";

/**
 * The force-push block is a ruleset of its own, `FORCE_PUSH_RULESET`: active
 * on main, `non_fast_forward` its only rule, an empty bypass list, and no
 * other ruleset puts `non_fast_forward` on main. A team added to another
 * ruleset's bypass list in step 2 then never covers a force push.
 */
async function checkForcePushRuleset(deps: BreakGlassDeps, target: Target): Promise<ItemResult> {
  const item = `${FORCE_PUSH_RULESET} ruleset`;
  const fail = (detail: string): ItemResult => ({ status: "fail", item, detail });
  const list = ghGet(deps, repoPath(target, "/rulesets?per_page=100"));
  if (list.status !== 200) return fail(describeFailure(list, "the repository's rulesets"));
  const found = asArray(list.body).find((ruleset) => field(ruleset, "name") === FORCE_PUSH_RULESET);
  const id = field(found, "id");
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return fail(
      `not found: create "${FORCE_PUSH_RULESET}" with non_fast_forward only and an empty bypass list, as ${STEP_4}, item 2 says`,
    );
  }
  const reply = ghGet(deps, repoPath(target, `/rulesets/${id}`));
  const ruleset = asObject(reply.body);
  if (reply.status !== 200 || !ruleset) return fail(describeFailure(reply, `ruleset ${id}`));
  const types = asArray(ruleset.rules).map((rule) => String(field(rule, "type")));
  const problems: string[] = [];
  if (ruleset.enforcement !== "active") {
    problems.push(`enforcement ${JSON.stringify(ruleset.enforcement ?? null)}, not active`);
  }
  if (!blocksForcePushes(ruleset) || types.length !== 1) {
    problems.push(`rules [${types.join(", ")}], expected [non_fast_forward] only`);
  }
  const covers = rulesetCoversMain(ruleset);
  if (covers !== true) {
    problems.push(
      covers === false
        ? "does not apply to main"
        : "a ref_name pattern can't be read: check on its settings page that it applies to main",
    );
  }
  if (!Array.isArray(ruleset.bypass_actors)) {
    problems.push(
      "GitHub's reply has no bypass list, which it leaves out when your gh sign-in can't edit the ruleset: run this signed in to gh as a repository admin",
    );
  } else if (ruleset.bypass_actors.length > 0) {
    problems.push(
      `${ruleset.bypass_actors.length} bypass actors: empty its bypass list (a bypass there covers force pushes)`,
    );
  }
  const rules = ghGet(deps, repoPath(target, `/rules/branches/${BRANCH}`));
  if (rules.status !== 200) {
    problems.push(describeFailure(rules, "main's rules"));
  } else {
    const others = [
      ...new Set(
        asArray(rules.body)
          .filter((rule) => field(rule, "type") === "non_fast_forward")
          .map((rule) => field(rule, "ruleset_id"))
          .filter((rulesetId) => rulesetId !== id),
      ),
    ];
    if (others.length > 0) {
      problems.push(
        `non_fast_forward also comes from ruleset ${others.map(String).join(", ")}, whose bypass list would cover force pushes: take it out there, as ${STEP_4}, item 3 says`,
      );
    }
  }
  if (problems.length > 0) return fail(`id ${id}: ${problems.join("; ")}`);
  return {
    status: "pass",
    item,
    detail: `id ${id}, active on main, non_fast_forward only, empty bypass list, the only source of non_fast_forward on main`,
  };
}

/** A GitHub team slug: what GitHub derives from a team's name. */
const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

/** The maintainer's team, named by `--team`, exists in the mirror's organization. */
function checkTeam(deps: BreakGlassDeps, target: Target, team: string | undefined): ItemResult {
  const item = "Maintainer team";
  const record = `create the team (the maintainer its only member) and record its slug and id in ${OUR_MIRROR}, then pass --team SLUG`;
  if (team === undefined || team.trim() === "" || team === TEAM_PLACEHOLDER) {
    return {
      status: "fail",
      item,
      detail: `no team given, or still the runbook's placeholder ${TEAM_PLACEHOLDER}: ${record}`,
    };
  }
  if (!TEAM_SLUG_RE.test(team)) {
    return {
      status: "fail",
      item,
      detail: `--team is not a team slug (letters, digits, "-" and "_"): ${record}`,
    };
  }
  const reply = ghGet(deps, `orgs/${target.owner}/teams/${team}`);
  if (reply.status === 404) {
    return {
      status: "fail",
      item,
      detail: `no team ${team} in ${target.owner} (HTTP 404, or your gh sign-in can't see it): ${record}`,
    };
  }
  if (reply.status !== 200) {
    return { status: "fail", item, detail: describeFailure(reply, `the team ${team}`) };
  }
  const id = field(reply.body, "id");
  const members = field(reply.body, "members_count");
  if (typeof members !== "number") {
    // The team's bypass lets every member push, so a count we can't read is
    // not a pass.
    return {
      status: "fail",
      item,
      detail: `${target.owner}/${team} (id ${String(id)}) exists, but GitHub did not say how many members it has: run this signed in to gh as an organization member who can see the team, and check it holds the maintainer only`,
    };
  }
  if (members !== 1) {
    return {
      status: "fail",
      item,
      detail: `${target.owner}/${team} (id ${String(id)}) has ${members} members: the break-glass team holds the maintainer only, since its bypass lets every member push`,
    };
  }
  return {
    status: "pass",
    item,
    detail: `${target.owner}/${team} exists, id ${String(id)}, 1 member: check that id against the runbook`,
  };
}

// ---------------------------------------------------------------------------
// The local clone
// ---------------------------------------------------------------------------

/**
 * The GitHub repository a remote URL points at, as `owner/name`, and whether
 * the URL carries credentials. The URL itself is never printed: an https
 * remote may hold a token in its user part.
 */
export function githubRepoFromRemote(url: string): { repo?: string; credentials: boolean } {
  const text = url.trim();
  const scp = /^(?:[A-Za-z0-9._-]+@)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text);
  if (scp) return { repo: `${scp[1]}/${scp[2]}`, credentials: false };
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { credentials: false };
  }
  const web = parsed.protocol === "https:" || parsed.protocol === "http:";
  // ssh://git@github.com/... names a user, not a secret; on https any user part may be a token.
  const credentials = parsed.password !== "" || (web && parsed.username !== "");
  if (parsed.hostname.toLowerCase() !== "github.com") return { credentials };
  if (!web && parsed.protocol !== "ssh:" && parsed.protocol !== "git:") return { credentials };
  const path = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
  if (!path) return { credentials };
  return { repo: `${path[1]}/${path[2]}`, credentials };
}

interface LockEntry {
  version?: unknown;
  resolved?: unknown;
  integrity?: unknown;
  optional?: unknown;
}

/** The fields that say which artifact was installed: version, source, hash. */
const LOCK_FIELDS = ["version", "resolved", "integrity"] as const;

/**
 * Whether `node_modules` holds what package-lock.json says, read offline from
 * npm's hidden lockfile, `node_modules/.package-lock.json`, which `npm ci`
 * writes as it installs. The rule:
 *
 * - every package in the hidden lockfile is in package-lock.json with the same
 *   version, and the same `resolved` source and `integrity` hash wherever both
 *   files record them (nothing extra or different was installed), and
 * - every package in package-lock.json is in the hidden lockfile, except
 *   optional ones, which npm skips on a platform they are not for (the other
 *   systems' builds of esbuild, workerd and Biome).
 *
 * Deterministic and offline: no `npm ls` against a registry, no install. It
 * can't tell that an optional package for this very platform is missing; a
 * fresh `npm ci` covers that.
 */
export function lockfileMismatches(lockText: string, hiddenText: string): string[] {
  let lock: Record<string, LockEntry>;
  let hidden: Record<string, LockEntry>;
  try {
    lock = (asObject(field(JSON.parse(lockText), "packages")) ?? {}) as Record<string, LockEntry>;
    hidden = (asObject(field(JSON.parse(hiddenText), "packages")) ?? {}) as Record<
      string,
      LockEntry
    >;
  } catch {
    return ["a lockfile is not valid JSON"];
  }
  const problems: string[] = [];
  for (const [path, entry] of Object.entries(hidden)) {
    const wanted = lock[path];
    if (wanted === undefined) {
      problems.push(`${path} is installed but not in package-lock.json`);
      continue;
    }
    for (const key of LOCK_FIELDS) {
      // A field one file leaves out (a linked workspace package has no
      // `resolved` hash, for example) is not compared; the version always is.
      if (key !== "version" && (wanted[key] === undefined || entry[key] === undefined)) continue;
      if (wanted[key] !== entry[key]) {
        problems.push(
          `${path} has ${key} ${String(entry[key])}, package-lock.json says ${String(wanted[key])}`,
        );
        break;
      }
    }
  }
  for (const [path, entry] of Object.entries(lock)) {
    if (path === "" || !path.startsWith("node_modules/")) continue;
    if (hidden[path] === undefined && entry.optional !== true) problems.push(`${path} is missing`);
  }
  return problems;
}

function checkLocalClone(deps: BreakGlassDeps, target: Target): ItemResult {
  const item = "Local clone";
  const fail = (detail: string): ItemResult => ({ status: "fail", item, detail });
  const cloneHint = `run this from the top of a clone of ${target.repo} (git clone https://github.com/${target.repo}.git, then npm ci)`;
  const top = deps.git(["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return fail(`not a git clone: ${cloneHint}`);
  const root = top.stdout.trim();
  if (root !== deps.cwd) return fail(`not at the top of the clone (${root}): ${cloneHint}`);
  const problems: string[] = [];
  const remote = deps.git(["remote", "get-url", "origin"]);
  if (remote.status !== 0) problems.push(`no remote named origin: ${cloneHint}`);
  else {
    const { repo, credentials } = githubRepoFromRemote(remote.stdout);
    if (credentials) {
      problems.push(
        `origin's URL holds a user name or password, which may be a token: git remote set-url origin https://github.com/${target.repo}.git`,
      );
    }
    if (!sameName(repo, target.repo)) {
      problems.push(
        `origin is ${repo ?? "not a github.com repository"}${repo ? `, not ${target.repo}` : ""}: ${cloneHint}`,
      );
    }
  }
  const branch = deps.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const onBranch = branch.status === 0 ? branch.stdout.trim() : undefined;
  if (onBranch !== BRANCH) {
    problems.push(
      `on ${onBranch === undefined ? "a detached HEAD" : `branch ${onBranch}`}, not ${BRANCH}: git switch ${BRANCH}`,
    );
  }
  const status = deps.git(["status", "--porcelain"]);
  if (status.status !== 0) problems.push("git status failed");
  else {
    const changed = status.stdout.split("\n").filter((line) => line.trim() !== "");
    if (changed.length > 0) {
      const names = changed.slice(0, 3).map((line) => line.slice(3));
      problems.push(
        `not clean, ${changed.length} changed or untracked (${names.join(", ")}${changed.length > 3 ? ", …" : ""}): commit nothing here; clean it or take a fresh clone`,
      );
    }
  }
  let packages = 0;
  if (!deps.exists(join(root, "node_modules"))) {
    problems.push("no node_modules: run npm ci now, while the registry is up");
  } else {
    const lockText = deps.readFile(join(root, "package-lock.json"));
    const hiddenText = deps.readFile(join(root, "node_modules", ".package-lock.json"));
    if (lockText === undefined) problems.push("no package-lock.json");
    else if (hiddenText === undefined) {
      problems.push(
        "node_modules has no .package-lock.json, so npm ci never finished here: run npm ci",
      );
    } else {
      const mismatches = lockfileMismatches(lockText, hiddenText);
      if (mismatches.length > 0) {
        problems.push(
          `node_modules does not match package-lock.json (${mismatches.length}: ${mismatches.slice(0, 3).join("; ")}${mismatches.length > 3 ? "; …" : ""}): run npm ci`,
        );
      }
      packages = Object.keys(asObject(field(safeJson(hiddenText), "packages")) ?? {}).length;
    }
  }
  if (problems.length > 0) return fail(problems.join("; "));
  const head = deps.git(["rev-parse", "HEAD"]);
  return {
    status: "pass",
    item,
    detail: `${root}: ${target.repo} on ${BRANCH} at ${short(head.status === 0 ? head.stdout.trim() : undefined)}, clean, node_modules matches package-lock.json (${packages} packages)`,
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The deploy token
// ---------------------------------------------------------------------------

const PRINTABLE_TOKEN_RE = /^[\x21-\x7e]{8,4096}$/;
const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i;

async function verifyAt(deps: BreakGlassDeps, url: string, token: string): Promise<Reply> {
  try {
    // The token in the header only; redirect "error" so it never follows one.
    const response = await deps.fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      redirect: "error",
    });
    return await replyFromResponse(response);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 0, body: null, error: `request failed: ${reason}` };
  }
}

/**
 * Cloudflare's token-verify endpoint says the deploy token is active, and its
 * expiry is printed. A user's token verifies at `/user/tokens/verify`; an
 * account-owned one only at its account's, tried when CLOUDFLARE_ACCOUNT_ID
 * is set and the user endpoint refuses it.
 */
async function checkDeployToken(deps: BreakGlassDeps): Promise<ItemResult> {
  const item = "Deploy token";
  const token = deps.cloudflareToken;
  if (token === undefined || token === "") {
    return {
      status: "skip",
      item,
      detail:
        "CLOUDFLARE_API_TOKEN is not set. To verify it, read it into the environment for this run only (see the runbook) and run this again",
    };
  }
  if (!PRINTABLE_TOKEN_RE.test(token)) {
    return {
      status: "fail",
      item,
      detail: "CLOUDFLARE_API_TOKEN is not one line of printable characters: read it again",
    };
  }
  let reply = await verifyAt(deps, CLOUDFLARE_VERIFY_URL, token);
  const accountId = deps.cloudflareAccountId;
  if (reply.status !== 200 && accountId !== undefined && ACCOUNT_ID_RE.test(accountId)) {
    reply = await verifyAt(
      deps,
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/verify`,
      token,
    );
  }
  if (reply.status !== 200 || field(reply.body, "success") !== true) {
    const errors = asArray(field(reply.body, "errors"))
      .map((error) => asString(field(error, "message")))
      .filter((message): message is string => message !== undefined);
    const why =
      reply.status === 0
        ? (reply.error ?? "no answer")
        : `HTTP ${reply.status}${errors.length > 0 ? ` (${clip(errors.join("; "))})` : ""}`;
    return {
      status: "fail",
      item,
      detail: `Cloudflare did not verify the token: ${why}. Make a new one as the runbook's table says (set CLOUDFLARE_ACCOUNT_ID too for an account-owned token)`,
    };
  }
  const result = field(reply.body, "result");
  const status = asString(field(result, "status"));
  const expiresOn = asString(field(result, "expires_on"));
  if (status !== "active") {
    return {
      status: "fail",
      item,
      detail: `the token is ${JSON.stringify(status ?? null)}, not active: make a new one as the runbook's table says`,
    };
  }
  if (expiresOn === undefined) {
    return {
      status: "fail",
      item,
      detail:
        "active, but it never expires: the runbook asks for an expiry. Make a new one with an expiry",
    };
  }
  const expires = Date.parse(expiresOn);
  const days = Number.isNaN(expires)
    ? undefined
    : Math.floor((expires - deps.now().getTime()) / 86_400_000);
  return {
    status: "pass",
    item,
    detail: `active, expires ${clip(expiresOn, 40)}${days === undefined ? "" : ` (in ${days} days)`}`,
  };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** Every item, in the order of the runbook's table where it can be. */
export async function runBreakGlassChecks(
  target: Target,
  team: string | undefined,
  deps: BreakGlassDeps,
): Promise<ItemResult[]> {
  const results: ItemResult[] = [];
  const steps: Array<[string, () => ItemResult | Promise<ItemResult>]> = [
    ["Push mirror", () => checkMirror(deps, target)],
    ["Resync dry run", () => checkResyncDryRun(deps, target)],
    [`${FORCE_PUSH_RULESET} ruleset`, () => checkForcePushRuleset(deps, target)],
    ["Maintainer team", () => checkTeam(deps, target, team)],
    ["Local clone", () => checkLocalClone(deps, target)],
    ["Deploy token", () => checkDeployToken(deps)],
  ];
  for (const [item, step] of steps) {
    try {
      results.push(await step());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      results.push({ status: "fail", item, detail: `the check stopped: ${clip(reason)}` });
    }
  }
  return results;
}

/** Replace every copy of each token in `text`. */
export function redactAll(text: string, tokens: ReadonlyArray<string | undefined>): string {
  return tokens.reduce<string>((out, token) => redact(out, token), text);
}

export function formatBreakGlassReport(
  target: Target,
  results: readonly ItemResult[],
  tokens: ReadonlyArray<string | undefined>,
): string {
  const where = target.production ? "PRODUCTION" : "staging rehearsal";
  const lines = [
    `Break-glass check (${where}): ${target.project} and ${target.repo} at ${target.stratumUrl}`,
    "",
    ...results.map((result) => `${`[${result.status}]`.padEnd(7)}${result.item}: ${result.detail}`),
    "",
  ];
  const count = (status: ItemStatus) => results.filter((r) => r.status === status).length;
  lines.push(`${count("pass")} pass, ${count("fail")} fail, ${count("skip")} skipped`);
  return redactAll(lines.join("\n"), tokens);
}

export interface BreakGlassIo {
  env: Readonly<Record<string, string | undefined>>;
  tokenFs: TokenFileSystem;
  /** The run's I/O. Called only once the target is accepted and the token read. */
  deps: () => Omit<BreakGlassDeps, "token" | "cloudflareToken" | "cloudflareAccountId">;
}

export interface BreakGlassOutcome {
  code: 0 | 1 | 2;
  output: string;
  error?: string;
}

/**
 * The whole command: arguments, the target (production refused without
 * `--production`, before anything is read or called), the token, the checks
 * and the report. Exit 2 on bad arguments or a refused target, 1 when an item
 * fails, 0 otherwise.
 */
export async function runBreakGlassCommand(
  argv: readonly string[],
  io: BreakGlassIo,
): Promise<BreakGlassOutcome> {
  const refuse = (message: string): BreakGlassOutcome => ({
    code: 2,
    output: "",
    error: `break-glass:check: ${redactAll(message, [io.env.STRATUM_TOKEN, io.env.CLOUDFLARE_API_TOKEN])}\n\n${USAGE}`,
  });
  const parsed = parseBreakGlassArgs(argv);
  if (!parsed.ok) return refuse(parsed.message);
  const options = parsed.value;
  const target = resolveTarget(options);
  if (!target.ok) return refuse(target.message);
  const read = readToken(options.tokenFile, { ...io.env }, io.tokenFs);
  if (!read.ok) return refuse(read.message);
  const token = read.value;
  const deps: BreakGlassDeps = { ...io.deps(), token };
  const cloudflareToken = io.env.CLOUDFLARE_API_TOKEN;
  if (cloudflareToken !== undefined && cloudflareToken !== "")
    deps.cloudflareToken = cloudflareToken;
  const accountId = io.env.CLOUDFLARE_ACCOUNT_ID;
  if (accountId !== undefined && accountId !== "") deps.cloudflareAccountId = accountId;
  const tokens = [token, deps.cloudflareToken];
  try {
    const results = await runBreakGlassChecks(target.value, options.team, deps);
    return {
      code: results.some((result) => result.status === "fail") ? 1 : 0,
      output: formatBreakGlassReport(target.value, results, tokens),
    };
  } catch (error) {
    return { code: 1, output: "", error: redactAll(`break-glass:check: ${String(error)}`, tokens) };
  }
}
