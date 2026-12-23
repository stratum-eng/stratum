/**
 * The rules behind `npm run cutover:check` (SI-318): the read-only checks the
 * forge mode cutover runbook (docs/developer/forge-mode-cutover.md) lists for
 * "Before you start" and for each step's **Check** block, run against one
 * Stratum instance, one project and one GitHub repository.
 *
 * Read-only by construction. The Stratum API is only ever sent GET, through
 * the injected `fetch`. GitHub is only read with `gh api -i <path>`, through
 * the injected `gh`: no `-X`, `-f`, `-F` or `--input`, so `gh` sends GET, and
 * the runner pins it to github.com (see `ghEnvironment`).
 * Every path is built from the validated `--project`, `--repo` and `--change`
 * parts, ids GitHub gave as numbers, and fixed text (production's repository,
 * read with gh alone in a dry run). A check that needs a person to look, or that would write (a
 * POST that is expected to be refused, say), is printed as "by hand".
 *
 * No I/O of its own, so tests/cutover-check.test.ts drives it with stubs. The
 * runner is scripts/cutover-check-run.ts.
 */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const PRODUCTION_URL = "https://app.usestratum.dev";
export const STAGING_URL = "https://staging.app.usestratum.dev";
export const PRODUCTION_PROJECT = "@stratum/stratum";
export const PRODUCTION_REPO = "stratum-eng/stratum";
/** The runbook's own placeholders in "Set up the shell". */
export const PLACEHOLDER_PROJECT = "@staging-namespace/scratch-project";
export const PLACEHOLDER_REPO = "owner/scratch-repository";

/** The four jobs `merge.requiredChecks` must list (step 3's table). */
export const REQUIRED_CHECKS = ["Lint", "Type Check", "Unit Tests", "Integration Tests"] as const;
/** The six jobs the `github_checks` entry must name (step 3). */
export const GITHUB_CHECK_JOBS = [...REQUIRED_CHECKS, "Dependency audit", "Secret scan"] as const;
/** The only workflow files the `github_checks` entry may read (step 3). */
export const GITHUB_CHECK_WORKFLOWS = [
  ".github/workflows/pr-checks.yml",
  ".github/workflows/security.yml",
] as const;

/**
 * The ruleset that blocks force pushes to `main` after step 4, on its own with
 * an empty bypass list. A bypass covers every rule of its ruleset, so the
 * block must not share Protect Main, whose bypass list holds the App from
 * step 4 and a maintainer's team during a break-glass incident.
 */
export const FORCE_PUSH_RULESET = "Block force pushes on main";

/** The body step 4, item 2 creates `FORCE_PUSH_RULESET` with. */
export function forcePushRuleset(): Record<string, unknown> {
  return {
    name: FORCE_PUSH_RULESET,
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [{ type: "non_fast_forward" }],
  };
}

/** Where step 4's force-push layout is written down, for the check's messages. */
const STEP_4_DOC = "docs/developer/forge-mode-cutover.md, step 4";

export const POINTS = [
  "preflight",
  "step-0",
  "step-1",
  "step-2",
  "step-3",
  "step-4",
  "step-5",
  "step-6",
  "step-7",
  "rolled-back",
] as const;
export type Point = (typeof POINTS)[number];

/** Points whose checks read the Stratum API, and so need the token. */
const POINTS_USING_STRATUM: ReadonlySet<Point> = new Set([
  "preflight",
  "step-1",
  "step-2",
  "step-3",
  "step-5",
  "step-7",
  "rolled-back",
]);

export function needsToken(point: Point): boolean {
  return POINTS_USING_STRATUM.has(point);
}

export const USAGE = `usage: npm run cutover:check -- <preflight|step-0..step-7|rolled-back> --project @namespace/slug --repo owner/name --stratum-url URL [--production] [--token-file PATH] [--change chg_ID] [--saved-dir PATH] [--window START/HOURS]

preflight lists the scheduled jobs that fire in --window START/HOURS (an ISO
time with its zone, or now; default now/4).

rolled-back reads step 1's protect-main-before.json and repo-variables-before.txt
from --saved-dir, or else the directory npm run was started in.

The Stratum token is read from --token-file PATH (a file only you can read, such
as the runbook's $STRATUM_AUTH) or the STRATUM_TOKEN environment variable,
never from an argument.`;

// ---------------------------------------------------------------------------
// Arguments and the target
// ---------------------------------------------------------------------------

export interface Options {
  point: Point;
  project: string;
  repo: string;
  stratumUrl: string;
  production: boolean;
  tokenFile?: string;
  changeId?: string;
  /** Where step 1's saved files are, for `rolled-back` (SI-446). */
  savedDir?: string;
  /** `--window <start>/<hours>` as typed, for `preflight` (SI-447); `parseWindow` reads it. */
  window?: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

const VALUE_OPTIONS = new Set([
  "project",
  "repo",
  "stratum-url",
  "token-file",
  "change",
  "saved-dir",
  "window",
]);
/** Options that would put a token on the command line: refused by name. */
export const TOKEN_OPTIONS: ReadonlySet<string> = new Set([
  "token",
  "stratum-token",
  "auth",
  "bearer",
]);

/** What `parseFlags` found on a command line. */
export interface Flags {
  values: Map<string, string>;
  positional: string[];
  production: boolean;
}

/**
 * The flags of a command line: `--name value` or `--name=value` for the names
 * in `valueOptions`, the bare `--production` switch, and positional words. A
 * name in `tokenOptions` is refused by name, with `tokenHint` saying where the
 * token goes instead. Never echoes a value it refuses, in case it is a token.
 */
export function parseFlags(
  argv: readonly string[],
  valueOptions: ReadonlySet<string>,
  tokenOptions: ReadonlySet<string>,
  tokenHint: string,
): Parsed<Flags> {
  const values = new Map<string, string>();
  const positional: string[] = [];
  let production = false;
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (tokenOptions.has(name)) {
      return {
        ok: false,
        message: `--${name} is not accepted: a token on the command line shows in the process list and shell history. ${tokenHint}`,
      };
    }
    if (name === "production") {
      if (eq !== -1) return { ok: false, message: "--production takes no value" };
      production = true;
      continue;
    }
    if (!valueOptions.has(name)) return { ok: false, message: `unknown option --${name}` };
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value === "" || value.startsWith("--")) {
      return { ok: false, message: `--${name} needs a value` };
    }
    if (values.has(name)) return { ok: false, message: `--${name} given twice` };
    values.set(name, value);
  }
  return { ok: true, value: { values, positional, production } };
}

/** Parse the command line. Never echoes a value it refuses, in case it is a token. */
export function parseArgs(argv: readonly string[]): Parsed<Options> {
  const flags = parseFlags(
    argv,
    VALUE_OPTIONS,
    TOKEN_OPTIONS,
    "Use --token-file PATH or the STRATUM_TOKEN environment variable.",
  );
  if (!flags.ok) return flags;
  const { values, positional, production } = flags.value;
  if (positional.length !== 1) {
    return { ok: false, message: `give exactly one of: ${POINTS.join(", ")}` };
  }
  const point = positional[0] as string;
  if (!(POINTS as readonly string[]).includes(point)) {
    return { ok: false, message: `unknown checkpoint; use one of: ${POINTS.join(", ")}` };
  }
  const project = values.get("project");
  const repo = values.get("repo");
  const stratumUrl = values.get("stratum-url");
  if (project === undefined || repo === undefined || stratumUrl === undefined) {
    return { ok: false, message: "--project, --repo and --stratum-url are all required" };
  }
  const changeId = values.get("change");
  if (changeId !== undefined && !CHANGE_ID_RE.test(changeId)) {
    return { ok: false, message: "--change must be a change id like chg_0123abcd" };
  }
  const savedDir = values.get("saved-dir");
  if (savedDir !== undefined && point !== "rolled-back") {
    return { ok: false, message: "--saved-dir is only for rolled-back" };
  }
  const window = values.get("window");
  if (window !== undefined) {
    if (point !== "preflight") return { ok: false, message: "--window is only for preflight" };
    const read = parseWindow(window, 0);
    if (!read.ok) return read;
  }
  const options: Options = { point: point as Point, project, repo, stratumUrl, production };
  const tokenFile = values.get("token-file");
  if (tokenFile !== undefined) options.tokenFile = tokenFile;
  if (changeId !== undefined) options.changeId = changeId;
  if (savedDir !== undefined) options.savedDir = savedDir;
  if (window !== undefined) options.window = window;
  return { ok: true, value: options };
}

// The namespace and slug rules of src/utils/validation.ts; GitHub's owner and
// repository name rules. Every API path is built from these parts only.
export const PROJECT_RE = /^(@[a-z0-9](?:[-a-z0-9]{0,62}[a-z0-9])?)\/([\w-]{1,64})$/;
export const REPO_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;
const CHANGE_ID_RE = /^chg_[A-Za-z0-9]{6,64}$/;

export interface Target {
  stratumUrl: string;
  project: string;
  namespace: string;
  slug: string;
  repo: string;
  owner: string;
  name: string;
  production: boolean;
}

/**
 * The runbook's "Set up the shell" guard, plus the `--production` switch:
 * production is exactly production's instance, project and repository, and
 * only with `--production`; staging is staging's instance with neither of
 * production's names. Anything else is refused.
 */
/** The parts of the options that name the target; another command's options can carry more. */
export type TargetOptions = Pick<Options, "project" | "repo" | "stratumUrl" | "production"> &
  Partial<Options>;

export function resolveTarget(options: TargetOptions): Parsed<Target> {
  const stratumUrl = options.stratumUrl.replace(/\/+$/, "");
  // GitHub owner and repository names ignore case, so `Stratum-Eng/Stratum`
  // is production's repository too; project names are compared the same way.
  const isProductionProject = sameName(options.project, PRODUCTION_PROJECT);
  const isProductionRepo = sameName(options.repo, PRODUCTION_REPO);
  if (sameName(options.project, PLACEHOLDER_PROJECT) || sameName(options.repo, PLACEHOLDER_REPO)) {
    return {
      ok: false,
      message:
        "the project or repository is still the runbook's placeholder. Use the staging project and scratch repository recorded in the cutover log.",
    };
  }
  const project = PROJECT_RE.exec(options.project);
  if (!project) return { ok: false, message: "--project must look like @namespace/slug" };
  const repo = REPO_RE.exec(options.repo);
  if (!repo || repo[2] === "." || repo[2] === "..") {
    return { ok: false, message: "--repo must look like owner/name" };
  }
  if (stratumUrl !== PRODUCTION_URL && stratumUrl !== STAGING_URL) {
    return {
      ok: false,
      message: `--stratum-url must be ${PRODUCTION_URL} or ${STAGING_URL}`,
    };
  }
  const usesProductionName = isProductionProject || isProductionRepo;
  if (options.production) {
    if (stratumUrl !== PRODUCTION_URL) {
      return {
        ok: false,
        message: `--production with ${stratumUrl}: production is ${PRODUCTION_URL}. Drop --production for the staging dry run.`,
      };
    }
    if (!isProductionProject || !isProductionRepo) {
      return {
        ok: false,
        message: `--production is only for ${PRODUCTION_PROJECT} and ${PRODUCTION_REPO}: instance, project and repository don't match`,
      };
    }
  } else {
    if (stratumUrl === PRODUCTION_URL) {
      return {
        ok: false,
        message: `${PRODUCTION_URL} is production: pass --production, with ${PRODUCTION_PROJECT} and ${PRODUCTION_REPO}, or use ${STAGING_URL} for the dry run`,
      };
    }
    if (usesProductionName) {
      return {
        ok: false,
        message: `the dry run must not use production's project or repository (${PRODUCTION_PROJECT}, ${PRODUCTION_REPO}). Use the staging project and scratch repository, or pass --production with ${PRODUCTION_URL}.`,
      };
    }
  }
  if (options.production) {
    // Production's names in their own spelling, whatever case was typed.
    const [namespace, slug] = PRODUCTION_PROJECT.split("/") as [string, string];
    const [owner, name] = PRODUCTION_REPO.split("/") as [string, string];
    return {
      ok: true,
      value: {
        stratumUrl,
        project: PRODUCTION_PROJECT,
        namespace,
        slug,
        repo: PRODUCTION_REPO,
        owner,
        name,
        production: true,
      },
    };
  }
  return {
    ok: true,
    value: {
      stratumUrl,
      project: options.project,
      namespace: project[1] as string,
      slug: project[2] as string,
      repo: options.repo,
      owner: repo[1] as string,
      name: repo[2] as string,
      production: false,
    },
  };
}

/** Two project or repository names, compared as GitHub compares them: ignoring case. */
export function sameName(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/**
 * The environment `gh` runs with: the caller's, with `GH_HOST` pinned to
 * github.com, so an operator signed in to GitHub Enterprise never has the
 * relative `gh api` paths read from another host. Adds nothing else.
 */
export function ghEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return { ...env, GH_HOST: "github.com" };
}

// ---------------------------------------------------------------------------
// The token
// ---------------------------------------------------------------------------

export interface TokenFileSystem {
  stat: (path: string) => { mode: number; isFile: () => boolean };
  read: (path: string) => string;
}

/** The runbook's `$STRATUM_AUTH` file: a curl config line holding the header. */
const CURL_HEADER_RE = /^header\s*=\s*"Authorization: Bearer ([^"\s]+)"$/i;
const TOKEN_RE = /^[\x21-\x7e]{8,4096}$/;

/**
 * The token, from `--token-file` or else `STRATUM_TOKEN`. The file may hold
 * the bare token or the runbook's curl header line. A file that group or
 * others can read is refused: the token is a read_write credential.
 */
export function readToken(
  tokenFile: string | undefined,
  env: Record<string, string | undefined>,
  fs: TokenFileSystem,
): Parsed<string> {
  let raw: string;
  if (tokenFile !== undefined) {
    let info: { mode: number; isFile: () => boolean };
    try {
      info = fs.stat(tokenFile);
    } catch {
      return { ok: false, message: `cannot read the token file ${tokenFile}` };
    }
    if (!info.isFile()) return { ok: false, message: `the token file ${tokenFile} is not a file` };
    if ((info.mode & 0o077) !== 0) {
      const mode = (info.mode & 0o777).toString(8).padStart(3, "0");
      return {
        ok: false,
        message: `the token file ${tokenFile} has mode ${mode}, so other accounts on this machine can read the token. Run chmod 600 on it first.`,
      };
    }
    try {
      raw = fs.read(tokenFile);
    } catch {
      return { ok: false, message: `cannot read the token file ${tokenFile}` };
    }
  } else {
    const fromEnv = env.STRATUM_TOKEN;
    if (fromEnv === undefined || fromEnv === "") {
      return {
        ok: false,
        message: "no token: give --token-file PATH or set STRATUM_TOKEN in the environment",
      };
    }
    raw = fromEnv;
  }
  const text = raw.trim();
  const header = CURL_HEADER_RE.exec(text);
  const token = header ? (header[1] as string) : text;
  if (!TOKEN_RE.test(token)) {
    return {
      ok: false,
      message:
        "the token is not one line of printable characters (expected the bare token, or the runbook's header line)",
    };
  }
  return { ok: true, value: token };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** `warn` is for a person to weigh before going on (SI-447); only `fail` exits 1. */
export type Status = "pass" | "fail" | "to do" | "by hand" | "warn";

export interface CheckResult {
  status: Status;
  check: string;
  detail: string;
  /** The runbook section the check comes from. */
  source: string;
}

export interface CheckReport {
  results: CheckResult[];
  /** Extra text printed after the results, such as the scratch project's policy entries. */
  notes: string[];
}

export function exitCodeFor(results: readonly CheckResult[]): 0 | 1 {
  return results.some((result) => result.status === "fail") ? 1 : 0;
}

/** Replace every copy of the token in `text`, belt and braces: nothing should hold it. */
export function redact(text: string, token: string | undefined): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}

export function formatReport(
  target: Target,
  point: Point,
  report: CheckReport,
  token: string | undefined,
): string {
  const where = target.production ? "PRODUCTION cutover" : "staging dry run";
  const lines = [
    `Cutover check ${point}: ${where} on ${target.project} and ${target.repo} at ${target.stratumUrl}`,
    "",
  ];
  for (const result of report.results) {
    lines.push(
      `${`[${result.status}]`.padEnd(10)}${result.check}: ${result.detail} (runbook: ${result.source})`,
    );
  }
  const count = (status: Status) => report.results.filter((r) => r.status === status).length;
  const warned = count("warn");
  lines.push(
    "",
    `${count("pass")} pass, ${count("fail")} fail, ${count("to do")} to do, ${count("by hand")} by hand${warned > 0 ? `, ${warned} warn` : ""}`,
  );
  for (const note of report.notes) lines.push("", note);
  return redact(lines.join("\n"), token);
}

// ---------------------------------------------------------------------------
// Reading Stratum and GitHub
// ---------------------------------------------------------------------------

export interface GhRun {
  stdout: string;
  stderr: string;
}

export interface CheckDeps {
  /** Runs `gh` with these arguments, no shell; returns its output even when it exits non-zero. */
  gh: (args: readonly string[]) => GhRun;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** A file of this working tree, by repository-relative path, or undefined if absent. */
  readWorkingFile: (path: string) => string | undefined;
  /** `.github/workflows/*.yml` and `*.yaml` of this working tree, repository-relative. */
  listWorkflowFiles: () => string[];
  token?: string;
  changeId?: string;
  /** The clock, in milliseconds since the epoch; `Date.now` when absent. */
  now?: () => number;
  /**
   * One of step 1's saved files (`SAVED_FILES`), by name, or undefined if it
   * isn't there. Only `rolled-back` reads them (SI-446).
   */
  readSavedFile?: (name: SavedFile) => string | undefined;
  /** Where `readSavedFile` looks, for the messages. */
  savedDir?: string;
  /** The planned cutover window, for `preflight` (SI-447); now and 4 hours when absent. */
  window?: CutoverWindow;
  /** The operator's IANA time zone, for local times; the system's when absent. */
  timeZone?: string;
}

/** Step 1, item 3's saved Protect Main ruleset: GitHub's whole answer. */
export const PROTECT_MAIN_BEFORE = "protect-main-before.json";
/** Step 1, item 3's saved repository variables: `gh variable list` output. */
export const REPO_VARIABLES_BEFORE = "repo-variables-before.txt";
/** The only files `readSavedFile` is ever asked for. */
export const SAVED_FILES = [PROTECT_MAIN_BEFORE, REPO_VARIABLES_BEFORE] as const;
export type SavedFile = (typeof SAVED_FILES)[number];

export interface Reply {
  status: number;
  body: unknown;
  /** Why there is no HTTP status, when `status` is 0. */
  error?: string;
}

/** `gh api -i` output: the status line and headers, a blank line, then the body. */
export function parseGhInclude(stdout: string): Reply | null {
  const match = /^HTTP\/[\d.]+ (\d{3})/.exec(stdout);
  if (!match) return null;
  const blank = /\r?\n\r?\n/.exec(stdout);
  const raw = blank ? stdout.slice(blank.index + blank[0].length).trim() : "";
  let body: unknown = null;
  if (raw !== "") {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }
  return { status: Number(match[1]), body };
}

/** The only paths handed to `gh api`: no leading "-", no spaces, no shell characters. */
export const GH_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._~/?&=:%-]*$/;

/** `gh api -i <path>`: a GET, always. */
export function ghGet(deps: Pick<CheckDeps, "gh">, path: string): Reply {
  if (!GH_PATH_RE.test(path))
    throw new Error(`refusing to call gh with an unexpected path: ${path}`);
  const run = deps.gh(["api", "-i", path]);
  const parsed = parseGhInclude(run.stdout);
  if (parsed) return parsed;
  const reason = run.stderr.trim().split("\n")[0] || "no output";
  return { status: 0, body: null, error: `gh gave no HTTP answer: ${reason}` };
}

/** A `fetch` answer as a `Reply`: its status, and its body as JSON where it parses. */
export async function replyFromResponse(response: Response): Promise<Reply> {
  const text = await response.text();
  let body: unknown = null;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body };
}

/** A GET of the Stratum API, always: the token, if any, goes in the header only. */
export async function stratumGet(
  deps: Pick<CheckDeps, "fetch" | "token">,
  target: Target,
  path: string,
  options: { auth?: boolean } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.auth !== false) {
    if (!deps.token) throw new Error("no Stratum token");
    headers.Authorization = `Bearer ${deps.token}`;
  }
  let response: Response;
  try {
    // redirect "error": the header never follows a redirect to another host.
    response = await deps.fetch(`${target.stratumUrl}${path}`, {
      method: "GET",
      headers,
      redirect: "error",
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 0, body: null, error: `request failed: ${reason}` };
  }
  return replyFromResponse(response);
}

export function projectPath(target: Target, suffix: string): string {
  return `/api/projects/${target.namespace}/${target.slug}${suffix}`;
}

export function describeFailure(reply: Reply, what: string, verb = "read"): string {
  if (reply.status === 0) return `could not ${verb} ${what}: ${reply.error ?? "no answer"}`;
  const message = field(reply.body, "message") ?? field(reply.body, "error");
  const code = field(reply.body, "code");
  const said = [typeof code === "string" ? code : "", typeof message === "string" ? message : ""]
    .filter(Boolean)
    .join(" ");
  const hint =
    reply.status === 401 || reply.status === 403
      ? " (is the sign-in or token right, with access to this project or repository?)"
      : "";
  return `could not ${verb} ${what}: HTTP ${reply.status}${said ? ` ${said.slice(0, 160)}` : ""}${hint}`;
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
function sameList(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}
/**
 * Set equality: the same members both ways. A list that names a member twice
 * counts as a difference, so a duplicate can't stand in for a missing name.
 */
export function sameSet(a: readonly unknown[], b: readonly unknown[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  return (
    setA.size === a.length &&
    setB.size === b.length &&
    setA.size === setB.size &&
    [...setA].every((item) => setB.has(item))
  );
}
function short(sha: string | undefined | null): string {
  return sha ? sha.slice(0, 12) : "none";
}

/** Memoised reads shared by the checks of one run. */
class Reader {
  private readonly cache = new Map<string, Promise<Reply>>();
  readonly deps: CheckDeps;
  readonly target: Target;
  // No parameter properties: node's type stripping can't run them.
  constructor(deps: CheckDeps, target: Target) {
    this.deps = deps;
    this.target = target;
  }

  gh(path: string): Promise<Reply> {
    const key = `gh ${path}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = Promise.resolve().then(() => ghGet(this.deps, path));
      this.cache.set(key, hit);
    }
    return hit;
  }

  stratum(suffix: string): Promise<Reply> {
    const path = projectPath(this.target, suffix);
    const key = `stratum ${path}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = stratumGet(this.deps, this.target, path);
      this.cache.set(key, hit);
    }
    return hit;
  }

  repoPath(suffix: string): string {
    return `repos/${this.target.owner}/${this.target.name}${suffix}`;
  }

  async githubMain(): Promise<{ sha?: string; error?: string }> {
    const reply = await this.gh(this.repoPath("/commits/main"));
    const sha = asString(field(reply.body, "sha"));
    if (reply.status === 200 && sha) return { sha };
    return { error: describeFailure(reply, "GitHub main") };
  }

  async stratumMain(): Promise<{ oid?: string; error?: string }> {
    const reply = await this.stratum("/branches");
    if (reply.status !== 200) return { error: describeFailure(reply, "Stratum's branches") };
    const main = asArray(field(reply.body, "branches")).find(
      (branch) => field(branch, "name") === "main",
    );
    const oid = asString(field(main, "oid"));
    return oid ? { oid } : { error: "Stratum's branches list has no main" };
  }

  async protectMain(): Promise<{ ruleset?: Record<string, unknown>; id?: number; error?: string }> {
    const list = await this.gh(this.repoPath("/rulesets?per_page=100"));
    if (list.status !== 200) return { error: describeFailure(list, "the repository's rulesets") };
    const found = asArray(list.body).find((ruleset) => field(ruleset, "name") === "Protect Main");
    const id = field(found, "id");
    if (typeof id !== "number") return { error: "no ruleset named Protect Main" };
    const reply = await this.gh(this.repoPath(`/rulesets/${id}`));
    const ruleset = asObject(reply.body);
    if (reply.status !== 200 || !ruleset) {
      return { id, error: describeFailure(reply, "the Protect Main ruleset") };
    }
    return { ruleset, id };
  }

  /**
   * A ruleset by the id that `rules/branches/main` gives a rule. With
   * `includes_parents`, so a ruleset set on the organization is found too.
   */
  async rulesetById(id: number): Promise<{ ruleset?: Record<string, unknown>; error?: string }> {
    if (!Number.isSafeInteger(id) || id <= 0) return { error: `ruleset id ${id} is not an id` };
    const reply = await this.gh(this.repoPath(`/rulesets/${id}?includes_parents=true`));
    const ruleset = asObject(reply.body);
    if (reply.status !== 200 || !ruleset) {
      return { error: describeFailure(reply, `ruleset ${id}`) };
    }
    return { ruleset };
  }

  async policy(): Promise<{ text?: string; error?: string }> {
    const reply = await this.stratum("/content?path=.stratum/policy.yaml");
    const text = asString(field(reply.body, "value"));
    if (reply.status === 200 && text !== undefined) return { text };
    return { error: describeFailure(reply, "the project's .stratum/policy.yaml") };
  }
}

/** The `stratum/evaluation` check's App id in a Protect Main ruleset (step 4, item 1). */
export function evaluationAppId(ruleset: Record<string, unknown>): number | undefined {
  for (const rule of asArray(ruleset.rules)) {
    if (field(rule, "type") !== "required_status_checks") continue;
    const checks = asArray(field(field(rule, "parameters"), "required_status_checks"));
    for (const check of checks) {
      const id = field(check, "integration_id");
      if (field(check, "context") === "stratum/evaluation" && typeof id === "number") return id;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The policy file
// ---------------------------------------------------------------------------

export interface PolicyEntries {
  githubChecks?: Record<string, unknown>;
  merge?: Record<string, unknown>;
}

export function policyEntries(text: string): PolicyEntries {
  const doc = asObject(parseYaml(text));
  const githubChecks = asArray(doc?.evaluators)
    .map(asObject)
    .find((entry) => entry?.type === "github_checks");
  const merge = asObject(doc?.merge);
  const entries: PolicyEntries = {};
  if (githubChecks) entries.githubChecks = githubChecks;
  if (merge) entries.merge = merge;
  return entries;
}

/**
 * How a project's `github_checks` entry and `merge.requiredChecks` (`theirs`)
 * differ from production's (`ours`), one phrase each; empty when they match.
 */
export function policyDifferences(ours: PolicyEntries, theirs: PolicyEntries): string[] {
  const problems: string[] = [];
  const ourChecks = asArray(ours.githubChecks?.checks);
  const theirChecks = asArray(theirs.githubChecks?.checks);
  if (!theirs.githubChecks) problems.push("it has no github_checks entry");
  else {
    if (!sameSet(ourChecks, theirChecks)) {
      problems.push(`github_checks.checks is [${theirChecks.join(", ")}]`);
    }
    const ourWorkflows = asArray(ours.githubChecks?.workflows);
    const theirWorkflows = asArray(theirs.githubChecks.workflows);
    if (!sameSet(ourWorkflows, theirWorkflows)) {
      problems.push(`github_checks.workflows is [${theirWorkflows.join(", ")}]`);
    }
    // The whole entry, as printed above: equal, or absent from both.
    const ourDeadline = ours.githubChecks?.deadlineMs;
    const theirDeadline = theirs.githubChecks.deadlineMs;
    if (ourDeadline !== theirDeadline) {
      problems.push(
        `github_checks.deadlineMs is ${theirDeadline === undefined ? "absent" : JSON.stringify(theirDeadline)}, expected ${ourDeadline === undefined ? "none" : JSON.stringify(ourDeadline)}`,
      );
    }
  }
  const ourRequired = asArray(ours.merge?.requiredChecks);
  const theirRequired = asArray(theirs.merge?.requiredChecks);
  if (!sameSet(ourRequired, theirRequired)) {
    problems.push(`merge.requiredChecks is [${theirRequired.join(", ")}]`);
  }
  return problems;
}

/**
 * Whether a ruleset `ref_name` entry names `refs/heads/main`: the default
 * branch, every ref, or a name or fnmatch pattern that matches it, as GitHub
 * reads them: `*` and `?` within one path segment, `**` across segments (a
 * `**` then a slash also matches no directory at all, so `refs/**` then
 * `/main` matches), and `[...]` character classes (`[!...]` or `[^...]`
 * negated).
 */
export function refPatternMatchesMain(pattern: unknown): boolean | undefined {
  if (typeof pattern !== "string") return false;
  if (pattern === "~DEFAULT_BRANCH" || pattern === "~ALL") return true;
  // undefined: a pattern this reading can't turn into an expression (a
  // `[z-a]` range, say), so whether it names main is for a person to see.
  return fnmatchRegExp(pattern)?.test("refs/heads/main");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

/**
 * An fnmatch pattern (path mode) as an anchored regular expression, or
 * undefined when the pattern makes no valid one (a `[z-a]` range): never a
 * throw, since the pattern comes from GitHub's reply.
 */
export function fnmatchRegExp(pattern: string): RegExp | undefined {
  let source = "";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      source += ".*";
      i += 2;
      continue;
    }
    const char = pattern[i] as string;
    if (char === "*") {
      source += "[^/]*";
      i += 1;
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      i += 1;
      continue;
    }
    if (char === "[") {
      let j = i + 1;
      const negated = pattern[j] === "!" || pattern[j] === "^";
      if (negated) j += 1;
      // A "]" first in the class is a member, not its end.
      const end = pattern.indexOf("]", pattern[j] === "]" ? j + 1 : j);
      if (end !== -1) {
        const members = pattern.slice(j, end).replace(/[\\\][^]/g, "\\$&");
        // In path mode a class never matches "/".
        source += negated ? `[^/${members}]` : `(?!/)[${members}]`;
        i = end + 1;
        continue;
      }
      // No closing "]": a literal "[".
    }
    source += escapeRegExp(char);
    i += 1;
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return undefined;
  }
}

/**
 * Whether a branch ruleset applies to `main`: some `ref_name` include matches
 * it and no exclude does. A ruleset with the right name but scoped away from
 * `main` protects nothing the cutover relies on. undefined when the answer
 * turns on a pattern that can't be read, which is for a person to check.
 */
export function rulesetCoversMain(ruleset: Record<string, unknown>): boolean | undefined {
  if (ruleset.target !== undefined && ruleset.target !== "branch") return false;
  const refName = asObject(field(ruleset.conditions, "ref_name"));
  const included = asArray(refName?.include).map(refPatternMatchesMain);
  const excluded = asArray(refName?.exclude).map(refPatternMatchesMain);
  if (excluded.includes(true)) return false;
  if (!included.includes(true)) return included.includes(undefined) ? undefined : false;
  return excluded.includes(undefined) ? undefined : true;
}

/**
 * The `.stratum/policy.yaml` entries the dry run's scratch project needs,
 * from production's file (this working tree's), as YAML to paste.
 */
export function scratchPolicyEntries(productionPolicy: string): string {
  const entries = policyEntries(productionPolicy);
  const doc: Record<string, unknown> = {};
  if (entries.githubChecks) doc.evaluators = [entries.githubChecks];
  doc.merge = { requiredChecks: asArray(entries.merge?.requiredChecks) };
  return stringifyYaml(doc).trimEnd();
}

// ---------------------------------------------------------------------------
// Static check of the workflows (Before you start, the pull_request box)
// ---------------------------------------------------------------------------

export interface SecretUse {
  file: string;
  /** Where the secret is read: the workflow's env, a job, or a step. */
  where: string;
  secrets: string[];
  /** The `if` that keeps it off drafts or pull requests, or undefined. */
  guard?: string;
  /** Whose `if` that is. */
  guardIn?: "step" | "job";
}

const SECRET_REF_RE = /\bsecrets\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([^'"]+)['"]\s*\])/g;
/**
 * The clauses that can make an `if` a guard. A `github.ref == 'refs/heads/...'`
 * comparison is not one: under `pull_request_target`, `github.ref` is the base
 * branch, so a draft pull request against `main` satisfies it. The event name
 * is what keeps a secret off pull requests.
 */
const GUARD_RES: readonly RegExp[] = [
  /pull_request\.draft/,
  /github\.event_name\s*==\s*['"](?:push|workflow_dispatch|schedule)['"]/,
];

function secretNames(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(SECRET_REF_RE)) {
      const name = match[1] ?? match[2];
      if (name && name !== "GITHUB_TOKEN") into.add(name);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) secretNames(item, into);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      secretNames(key, into);
      secretNames(item, into);
    }
  }
}

function guardOf(condition: unknown): string | undefined {
  if (condition === undefined || condition === null) return undefined;
  const text = String(condition).replace(/\s+/g, " ").trim();
  return GUARD_RES.some((re) => re.test(text)) ? text : undefined;
}

/** The parts of an `if` that make it a guard, for a person to confirm. */
export function guardClauses(guard: string): string[] {
  return guard
    .split(/&&|\|\|/)
    .map((part) => part.trim().replace(/^\(+/, "").replace(/\)+$/, "").trim())
    .filter((part) => GUARD_RES.some((re) => re.test(part)));
}

function triggersOnPullRequest(on: unknown): boolean {
  const events = ["pull_request", "pull_request_target"];
  if (typeof on === "string") return events.includes(on);
  if (Array.isArray(on)) return on.some((event) => events.includes(String(event)));
  const object = asObject(on);
  return object !== undefined && events.some((event) => event in object);
}

/**
 * Every place a workflow triggered by `pull_request` or `pull_request_target`
 * reads a secret other than GITHUB_TOKEN, or passes `secrets: inherit`, with
 * the `if` that guards it. The workflow's own `env` reaches every job, and a
 * job's `env` (or anything else outside its steps) every step, so those need
 * the job's `if`; a step's own use is guarded by its `if` or its job's.
 */
export function scanWorkflowSecrets(files: ReadonlyArray<{ path: string; text: string }>): {
  uses: SecretUse[];
  errors: string[];
} {
  const uses: SecretUse[] = [];
  const errors: string[] = [];
  for (const file of files) {
    let doc: Record<string, unknown> | undefined;
    try {
      doc = asObject(parseYaml(file.text));
    } catch (error) {
      errors.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!doc || !triggersOnPullRequest(doc.on)) continue;
    const jobs = Object.entries(asObject(doc.jobs) ?? {});
    const workflowSecrets = new Set<string>();
    secretNames(doc.env, workflowSecrets);
    for (const [jobId, jobValue] of jobs) {
      const job = asObject(jobValue) ?? {};
      const jobGuard = guardOf(job.if);
      if (workflowSecrets.size > 0) {
        uses.push({
          file: file.path,
          where: `workflow env, job ${jobId}`,
          secrets: [...workflowSecrets].sort(),
          ...(jobGuard ? { guard: jobGuard, guardIn: "job" as const } : {}),
        });
      }
      const jobLevel = new Set<string>();
      for (const [key, value] of Object.entries(job)) {
        if (key === "steps" || key === "if") continue;
        if (key === "secrets" && value === "inherit") jobLevel.add("secrets: inherit");
        else secretNames(value, jobLevel);
      }
      if (jobLevel.size > 0) {
        uses.push({
          file: file.path,
          where: `job ${jobId}`,
          secrets: [...jobLevel].sort(),
          ...(jobGuard ? { guard: jobGuard, guardIn: "job" as const } : {}),
        });
      }
      asArray(job.steps).forEach((stepValue, index) => {
        const step = asObject(stepValue) ?? {};
        const stepSecrets = new Set<string>();
        for (const [key, value] of Object.entries(step)) {
          if (key !== "if") secretNames(value, stepSecrets);
        }
        if (stepSecrets.size === 0) return;
        const name = asString(step.name) ?? asString(step.id) ?? `#${index + 1}`;
        const stepGuard = guardOf(step.if);
        uses.push({
          file: file.path,
          where: `job ${jobId}, step "${name}"`,
          secrets: [...stepSecrets].sort(),
          ...(stepGuard
            ? { guard: stepGuard, guardIn: "step" as const }
            : jobGuard
              ? { guard: jobGuard, guardIn: "job" as const }
              : {}),
        });
      });
    }
  }
  return { uses, errors };
}

function clip(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

type Emit = (status: Status, check: string, detail: string, source: string) => void;

interface Context {
  read: Reader;
  target: Target;
  deps: CheckDeps;
  emit: Emit;
  notes: string[];
}

const BEFORE = "Before you start";
const DRY_RUN = "Dry run on staging";

async function checkPhaseBoxes(ctx: Context): Promise<void> {
  const { emit } = ctx;
  emit("by hand", "Phase 2 go-ahead", "Jordan has given it", BEFORE);
  emit("by hand", "Own Cloudflare account", "Stratum runs on it (SI-170)", BEFORE);
  emit(
    "by hand",
    "Pinned backup project",
    `${PRODUCTION_PROJECT} is in production's BACKUP_PINNED_PROJECTS (SI-165)`,
    BEFORE,
  );
  await checkRestoreDrill(ctx);
  checkBreakGlassRehearsal(ctx);
  emit("by hand", "Release pipeline", "runs on Stratum (SI-166)", BEFORE);
  emit(
    "by hand",
    "Dependency updates",
    "reach Stratum as mirror pull requests (SI-120); decide the auto-import setting at step 6",
    BEFORE,
  );
  await checkSecondMaintainer(ctx);
}

/** How recent the restore drill's last pass must be for the box (SI-445). */
export const RESTORE_DRILL_MAX_AGE_DAYS = 14;
/** How far ahead of this machine's clock a drill's date may be and still count. */
const DRILL_CLOCK_SKEW_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The restore drill box (SI-165, SI-445): a drill whose status is `passed`
 * in the last `RESTORE_DRILL_MAX_AGE_DAYS` days, read from the instance's
 * `GET /api/admin/restore/drill` (instance admins only). The weekly drill runs
 * on staging only, so production answers `runsHere: false` with no passes:
 * that is for a person, read in the dry run's preflight, never a pass or a
 * fail. In a dry run the box is production's, so the line is a pass or by
 * hand, never a fail, like the deploy box.
 */
async function checkRestoreDrill(ctx: Context): Promise<void> {
  const check = "Restore drill";
  const box = `a restore drill passed in the last ${RESTORE_DRILL_MAX_AGE_DAYS} days (SI-165)`;
  const reply = await stratumGet(ctx.deps, ctx.target, "/api/admin/restore/drill");
  const drill = asObject(field(reply.body, "drill"));
  if (reply.status !== 200 || !drill) {
    ctx.emit(
      "by hand",
      check,
      `${describeFailure(reply, "the restore drill's passes")}; check ${box}`,
      BEFORE,
    );
    return;
  }
  const passes = asArray(drill.passes);
  if (drill.runsHere === false && passes.length === 0) {
    ctx.emit(
      "by hand",
      check,
      `drills run on staging only, and ${ctx.target.stratumUrl} keeps none; the dry run's preflight reads staging's. Check ${box}`,
      BEFORE,
    );
    return;
  }
  const now = (ctx.deps.now ?? Date.now)();
  // Newest first, as the route keeps them; sorted anyway, by time.
  const passed = passes
    .filter((pass) => field(pass, "status") === "passed")
    .map((pass) => ({ pass, time: Date.parse(asString(field(pass, "date")) ?? "") }))
    .filter((entry) => !Number.isNaN(entry.time))
    .sort((a, b) => b.time - a.time)[0];
  // A pass dated after now hasn't happened: only a few minutes of clock skew are allowed.
  const future = passed !== undefined && passed.time > now + DRILL_CLOCK_SKEW_MS;
  const fresh =
    passed !== undefined && !future && now - passed.time <= RESTORE_DRILL_MAX_AGE_DAYS * DAY_MS;
  if (passed !== undefined && fresh) {
    const verified = asArray(field(passed.pass, "repos")).filter(
      (repo) => field(repo, "outcome") === "verified",
    ).length;
    ctx.emit(
      "pass",
      check,
      `passed on ${new Date(passed.time).toISOString().slice(0, 10)} (${verified} ${verified === 1 ? "repository" : "repositories"} restored and verified)`,
      BEFORE,
    );
    return;
  }
  const last = passed ? new Date(passed.time).toISOString().slice(0, 10) : "none";
  const lastNote = future
    ? `the newest pass is dated ${new Date(passed.time).toISOString()}, after now: check the instance's clock`
    : `last pass ${last}`;
  ctx.emit(
    ctx.target.production ? "fail" : "by hand",
    check,
    `no drill passed in the last ${RESTORE_DRILL_MAX_AGE_DAYS} days; ${lastNote}${ctx.target.production ? "" : `. The box counts staging's drill, so tick it once one passes`}`,
    BEFORE,
  );
}

export const BREAK_GLASS_RUNBOOK = "docs/runbooks/break-glass-self-hosting.md";
/** The runbook's line until its first rehearsal is logged. */
const NOT_YET_REHEARSED_RE = /status:\s*not yet rehearsed/i;

/**
 * The break-glass rehearsal box (SI-164, SI-445), from this checkout's
 * runbook: its rehearsal log has a row and its "not yet rehearsed" status
 * line is gone. In a dry run a pass or by hand, never a fail.
 */
function checkBreakGlassRehearsal(ctx: Context): void {
  const check = "Break-glass rehearsal";
  const miss = ctx.target.production ? "fail" : "by hand";
  const runbook = ctx.deps.readWorkingFile(BREAK_GLASS_RUNBOOK);
  if (runbook === undefined) {
    ctx.emit(miss, check, `this checkout has no ${BREAK_GLASS_RUNBOOK}`, BEFORE);
    return;
  }
  const rows = markdownTableRows(runbook, "Rehearsal log").filter((row) =>
    Object.values(row).some((cell) => cell !== ""),
  );
  if (rows.length === 0) {
    ctx.emit(miss, check, `no row in its rehearsal log in ${BREAK_GLASS_RUNBOOK} (SI-164)`, BEFORE);
    return;
  }
  if (NOT_YET_REHEARSED_RE.test(runbook)) {
    ctx.emit(
      miss,
      check,
      `${BREAK_GLASS_RUNBOOK} has a rehearsal row but still says it is not yet rehearsed: take that status line out`,
      BEFORE,
    );
    return;
  }
  const last = rows[rows.length - 1] as Record<string, string>;
  const result = last.Result ? `, ${clip(last.Result, 60)}` : "";
  ctx.emit(
    "pass",
    check,
    `${rows.length} ${rows.length === 1 ? "row" : "rows"} in its rehearsal log, the last on ${clip(last.Date ?? "?", 40)}${result}`,
    BEFORE,
  );
}

/**
 * The second maintainer (SI-445): someone other than the token's own user,
 * a person and not an agent, with write access to the project or more, who
 * meets the org's sign-in rules for the change page today (a second factor
 * where the org requires one, single sign-on where it requires that), so they
 * can approve step 7's change. Read from `GET .../approvers`, which only the
 * project's admins can call. The org's IP allowlist can't be checked from
 * here: the line says so when the org has one.
 */
async function checkSecondMaintainer(ctx: Context): Promise<void> {
  const check = "Second maintainer";
  const source = "Who must be present";
  const reply = await ctx.read.stratum("/approvers");
  const approvers = asObject(field(reply.body, "approvers"));
  if (reply.status !== 200 || !approvers) {
    ctx.emit(
      "fail",
      check,
      `${describeFailure(reply, "the project's maintainers")}. Check that someone other than the author can approve step 7's change`,
      source,
    );
    return;
  }
  const people = asArray(approvers.people).map((person) => ({
    username: asString(field(person, "username")) ?? "?",
    self: field(person, "self") === true,
    person: field(person, "kind") === "person",
    ready: field(person, "meetsSignInRules") === true,
    missing: asArray(field(person, "missing")).filter((m): m is string => typeof m === "string"),
  }));
  const ipNote =
    field(approvers.rules, "ipAllowlist") === true
      ? "; they must also approve from one of the org's allowed networks"
      : "";
  const others = people.filter((p) => !p.self && p.person);
  const ready = others.filter((p) => p.ready);
  if (ready.length > 0) {
    ctx.emit(
      "pass",
      check,
      `${ready.map((p) => `@${p.username}`).join(", ")} can approve step 7's change: write access and the org's sign-in rules met${ipNote}`,
      source,
    );
    return;
  }
  if (approvers.truncated === true) {
    ctx.emit(
      "by hand",
      check,
      `none of the first ${people.length} listed can approve step 7's change, and the list is cut short: check by hand that someone other than the author can${ipNote}`,
      source,
    );
    return;
  }
  const you = people.find((p) => p.self);
  const agents = people.filter((p) => !p.self && !p.person);
  const agentNote =
    agents.length > 0
      ? `; an agent cannot approve: ${agents.map((p) => `@${p.username}`).join(", ")}`
      : "";
  if (others.length === 0) {
    ctx.emit(
      "fail",
      check,
      `no one but you${you ? ` (@${you.username})` : ""} has write access to ${ctx.target.project}${agentNote}. Give a second maintainer write access before step 7`,
      source,
    );
    return;
  }
  const lacking = others.map(
    (p) =>
      `@${p.username} lacks ${p.missing.length > 0 ? p.missing.map((m) => clip(m, 120)).join(" and ") : "something the org's sign-in rules ask for"}`,
  );
  ctx.emit(
    "fail",
    check,
    `no second maintainer can approve step 7's change today: ${lacking.join("; ")}${agentNote}${ipNote}`,
    source,
  );
}

async function checkProtectMainForApp(ctx: Context): Promise<number | undefined> {
  const { ruleset, error } = await ctx.read.protectMain();
  if (!ruleset) {
    ctx.emit("fail", "Protect Main ruleset", error ?? "missing", `${DRY_RUN}; step 4`);
    return undefined;
  }
  const appId = evaluationAppId(ruleset);
  if (appId === undefined) {
    ctx.emit(
      "fail",
      "Protect Main ruleset",
      "its required stratum/evaluation check names no integration_id, so step 4 cannot find the App",
      `${DRY_RUN}; step 4`,
    );
    return undefined;
  }
  ctx.emit(
    "pass",
    "Protect Main ruleset",
    `stratum/evaluation is posted by App ${appId}`,
    `${DRY_RUN}; step 4`,
  );
  return appId;
}

const APP_PERMISSIONS: ReadonlyArray<[string, readonly string[], string]> = [
  ["contents", ["write"], "Contents: read and write"],
  ["workflows", ["write"], "Workflows: read and write"],
  ["pull_requests", ["write"], "Pull requests: read and write"],
  ["checks", ["read", "write"], "Checks: read"],
  ["actions", ["read", "write"], "Actions: read"],
];
const APP_EVENTS: ReadonlyArray<[string, string]> = [
  ["check_run", "Check run"],
  ["workflow_run", "Workflow run"],
];

async function checkAppInstallation(ctx: Context, appId: number | undefined): Promise<void> {
  const check = "GitHub App permissions and events";
  if (appId === undefined) {
    ctx.emit(
      "by hand",
      check,
      "no App id from Protect Main; check on the App's settings page",
      BEFORE,
    );
    return;
  }
  // The organization's list first (an owner's gh sign-in can read it), then
  // the installations this sign-in can reach, for a repository a user owns.
  let installation: unknown;
  const tried: string[] = [];
  for (const path of [
    `orgs/${ctx.target.owner}/installations?per_page=100`,
    "user/installations?per_page=100",
  ]) {
    const reply = await ctx.read.gh(path);
    // user/installations lists every account this sign-in reaches: only the
    // App's installation on the repository's owner counts.
    installation = asArray(field(reply.body, "installations")).find(
      (item) =>
        field(item, "app_id") === appId &&
        sameName(asString(field(field(item, "account"), "login")), ctx.target.owner),
    );
    if (reply.status === 200 && installation) break;
    tried.push(
      reply.status === 200
        ? `${path.split("?")[0]} lists no installation of App ${appId} on ${ctx.target.owner}`
        : describeFailure(reply, path.split("?")[0] as string),
    );
    installation = undefined;
  }
  if (!installation) {
    ctx.emit("by hand", check, `${tried.join("; ")}. Check on the App's settings page`, BEFORE);
    return;
  }
  const missing: string[] = [];
  const permissions = asObject(field(installation, "permissions")) ?? {};
  for (const [key, allowed, label] of APP_PERMISSIONS) {
    if (!allowed.includes(String(permissions[key]))) missing.push(label);
  }
  const events = asArray(field(installation, "events"));
  for (const [event, label] of APP_EVENTS) {
    if (!events.includes(event)) missing.push(`the ${label} event`);
  }
  if (field(installation, "repository_selection") === "selected") {
    const id = field(installation, "id");
    const repos =
      typeof id === "number"
        ? await ctx.read.gh(`user/installations/${id}/repositories?per_page=100`)
        : { status: 0, body: null };
    const listed = asArray(field(repos.body, "repositories")).some((repo) =>
      sameName(asString(field(repo, "full_name")), ctx.target.repo),
    );
    if (!listed) missing.push(`access to ${ctx.target.repo}`);
  }
  if (missing.length > 0) {
    ctx.emit("fail", check, `App ${appId} lacks ${missing.join(", ")}`, BEFORE);
  } else {
    ctx.emit(
      "pass",
      check,
      `App ${appId} has Contents, Workflows and Pull requests read and write, Checks and Actions read, and the Check run and Workflow run events`,
      BEFORE,
    );
  }
}

async function checkPolicyMatchesWorkingTree(ctx: Context): Promise<void> {
  const check = "Project policy github_checks and merge.requiredChecks";
  const source = ctx.target.production ? BEFORE : DRY_RUN;
  const local = ctx.deps.readWorkingFile(".stratum/policy.yaml");
  if (local === undefined) {
    ctx.emit(
      "fail",
      check,
      "this working tree has no .stratum/policy.yaml to compare with",
      source,
    );
    return;
  }
  let ours: PolicyEntries;
  let scratch: string;
  try {
    ours = policyEntries(local);
    scratch = scratchPolicyEntries(local);
  } catch (parseError) {
    const reason = parseError instanceof Error ? parseError.message : String(parseError);
    ctx.emit(
      "fail",
      check,
      `this working tree's .stratum/policy.yaml does not parse: ${clip(reason)}`,
      source,
    );
    return;
  }
  if (!ctx.target.production) {
    ctx.notes.push(
      [
        "Expected in the scratch project's .stratum/policy.yaml, from production's",
        "(this working tree's .stratum/policy.yaml):",
        "",
        scratch,
      ].join("\n"),
    );
  }
  const { text, error } = await ctx.read.policy();
  if (text === undefined) {
    ctx.emit("fail", check, error ?? "no policy", source);
    return;
  }
  let theirs: PolicyEntries;
  try {
    theirs = policyEntries(text);
  } catch (parseError) {
    const reason = parseError instanceof Error ? parseError.message : String(parseError);
    ctx.emit("fail", check, `the project's policy does not parse: ${clip(reason)}`, source);
    return;
  }
  const problems = policyDifferences(ours, theirs);
  const ourChecks = asArray(ours.githubChecks?.checks);
  const ourRequired = asArray(ours.merge?.requiredChecks);
  if (problems.length > 0) {
    ctx.emit(
      "fail",
      check,
      `differs from this working tree's: ${problems.join("; ")}. Expected checks [${ourChecks.join(", ")}], required [${ourRequired.join(", ")}]`,
      source,
    );
  } else {
    ctx.emit(
      "pass",
      check,
      `match this working tree's: ${ourChecks.length} checks, required [${ourRequired.join(", ")}]`,
      source,
    );
  }
}

/** Step 3's table and its `github_checks` sentence, against the project's policy. */
async function checkMergeSettings(ctx: Context, source: string): Promise<void> {
  const { text, error } = await ctx.read.policy();
  if (text === undefined) {
    ctx.emit("fail", "Merge settings", error ?? "no policy", source);
    return;
  }
  let entries: PolicyEntries;
  try {
    entries = policyEntries(text);
  } catch (parseError) {
    const reason = parseError instanceof Error ? parseError.message : String(parseError);
    ctx.emit("fail", "Merge settings", `the policy does not parse: ${clip(reason)}`, source);
    return;
  }
  const merge = entries.merge ?? {};
  const expectations: Array<[string, unknown, (value: unknown) => boolean, string]> = [
    ["requiredApprovals", 1, (v) => v === 1, "1"],
    [
      "requiredEvaluators",
      ["secret_scan"],
      (v) => sameList(asArray(v), ["secret_scan"]),
      '["secret_scan"]',
    ],
    ["allowForce", false, (v) => v === false, "false"],
    ["requireFreshBase", true, (v) => v === true, "true"],
    [
      "requiredChecks",
      REQUIRED_CHECKS,
      (v) => Array.isArray(v) && sameSet(v, REQUIRED_CHECKS),
      `[${REQUIRED_CHECKS.join(", ")}]`,
    ],
  ];
  for (const [key, , ok, expected] of expectations) {
    const value = merge[key];
    const shown = value === undefined ? "missing" : JSON.stringify(value);
    ctx.emit(
      ok(value) ? "pass" : "fail",
      `merge.${key}`,
      ok(value) ? shown : `${shown}, expected ${expected}`,
      source,
    );
  }
  const gh = entries.githubChecks;
  const checks = asArray(gh?.checks);
  const workflows = asArray(gh?.workflows);
  const problems: string[] = [];
  if (!gh) problems.push("no github_checks entry under evaluators");
  else {
    if (!sameSet(checks, GITHUB_CHECK_JOBS)) problems.push(`checks are [${checks.join(", ")}]`);
    if (!sameSet(workflows, GITHUB_CHECK_WORKFLOWS)) {
      problems.push(`workflows are [${workflows.join(", ")}]`);
    }
  }
  ctx.emit(
    problems.length === 0 ? "pass" : "fail",
    "github_checks entry",
    problems.length === 0
      ? "names the six jobs from pr-checks.yml and security.yml only"
      : `${problems.join("; ")}; expected [${GITHUB_CHECK_JOBS.join(", ")}] from ${GITHUB_CHECK_WORKFLOWS.join(" and ")}`,
    source,
  );
}

async function checkCiYamlChange(ctx: Context): Promise<void> {
  const check = "Change removing .stratum/ci.yaml";
  const file = await ctx.read.stratum("/content?path=.stratum/ci.yaml");
  if (file.status === 404) {
    ctx.emit("pass", check, "the project's main has no .stratum/ci.yaml already", BEFORE);
    return;
  }
  if (file.status !== 200) {
    ctx.emit("fail", check, describeFailure(file, "the project's .stratum/ci.yaml"), BEFORE);
    return;
  }
  const reply = await ctx.read.stratum("/changes?status=accepted&limit=500");
  if (reply.status !== 200) {
    ctx.emit("fail", check, describeFailure(reply, "the project's accepted changes"), BEFORE);
    return;
  }
  const found = asArray(field(reply.body, "changes")).filter((change) =>
    /ci\.yaml/i.test(asString(field(change, "title")) ?? ""),
  );
  if (found.length === 0) {
    ctx.emit(
      "fail",
      check,
      "no accepted change whose title names ci.yaml. If it is open under another title, tick this by hand",
      BEFORE,
    );
  } else {
    // A title is only a name: the change itself must delete the file, which
    // this read can't see, so a person confirms it on the change page.
    const ids = found.map((change) => asString(field(change, "id")) ?? "?").join(", ");
    ctx.emit(
      "by hand",
      check,
      `accepted, with ci.yaml in the title: ${ids}. Confirm on its change page that it deletes .stratum/ci.yaml and nothing else`,
      BEFORE,
    );
  }
}

async function checkWorkflowSecrets(ctx: Context): Promise<void> {
  const source = BEFORE;
  const files = ctx.deps
    .listWorkflowFiles()
    .map((path) => ({ path, text: ctx.deps.readWorkingFile(path) ?? "" }));
  const { uses, errors } = scanWorkflowSecrets(files);
  for (const error of errors) {
    ctx.emit("fail", "Workflow file", `does not parse: ${clip(error)}`, source);
  }
  for (const use of uses) {
    const at = `${use.file}, ${use.where}`;
    if (use.guard) {
      // The whole if, not only the clauses that matched: a textual match
      // (`if: github.event.pull_request.draft` runs only on drafts) is for a
      // person to read in full.
      const clauses = guardClauses(use.guard).join(" | ");
      ctx.emit(
        "by hand",
        "Secret on pull_request",
        `${at}: ${use.secrets.join(", ")}; confirm the guard in the ${use.guardIn ?? "job"}'s if: ${use.guard}${clauses ? ` (guarding clauses: ${clauses})` : ""}`,
        source,
      );
    } else {
      ctx.emit(
        "fail",
        "Secret on pull_request",
        `${at}: ${use.secrets.join(", ")} with no if that keeps it off drafts or pull requests`,
        source,
      );
    }
  }
  const unguarded = uses.filter((use) => !use.guard).length;
  ctx.emit(
    unguarded === 0 && errors.length === 0 ? "pass" : "fail",
    "pull_request workflows and deploy secrets",
    unguarded === 0 && errors.length === 0
      ? `${files.length} workflow files read in this working tree; ${uses.length} guarded secret uses listed above`
      : `${unguarded} unguarded secret uses, ${errors.length} unreadable files`,
    source,
  );
}

/** `repos/<production's repository>` plus `suffix`: fixed text, never from the arguments. */
function productionRepoPath(suffix: string): string {
  return `repos/${PRODUCTION_REPO}${suffix}`;
}

/**
 * The latest `ci.yml` run on main: of the target repository, or with
 * `repoPath` of another (production's, in a dry run). Read with gh only.
 */
async function latestMainRun(
  ctx: Context,
  event?: "push",
  repoPath: (suffix: string) => string = (suffix) => ctx.read.repoPath(suffix),
): Promise<{ run?: Record<string, unknown>; error?: string }> {
  const query = `?branch=main${event ? `&event=${event}` : ""}&per_page=1`;
  const reply = await ctx.read.gh(repoPath(`/actions/workflows/ci.yml/runs${query}`));
  if (reply.status !== 200) return { error: describeFailure(reply, "ci.yml's runs") };
  const run = asObject(asArray(field(reply.body, "workflow_runs"))[0]);
  return run ? { run } : { error: "ci.yml has no run on main" };
}

function runConclusion(run: Record<string, unknown>): { ok: boolean; detail: string } {
  const status = asString(run.status);
  const conclusion = asString(run.conclusion);
  const sha = short(asString(run.head_sha));
  if (status !== "completed") {
    return {
      ok: false,
      detail: `the latest run (${sha}) is still ${status ?? "running"}; not a pass yet, run this again when it finishes`,
    };
  }
  return conclusion === "success"
    ? { ok: true, detail: `the latest run (${sha}) concluded success` }
    : { ok: false, detail: `the latest run (${sha}) concluded ${conclusion ?? "nothing"}` };
}

async function runJobs(
  ctx: Context,
  run: Record<string, unknown>,
  repoPath: (suffix: string) => string = (suffix) => ctx.read.repoPath(suffix),
): Promise<Map<string, string>> {
  const jobs = new Map<string, string>();
  const id = run.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return jobs;
  const reply = await ctx.read.gh(repoPath(`/actions/runs/${id}/jobs?per_page=100`));
  for (const job of asArray(field(reply.body, "jobs"))) {
    const name = asString(field(job, "name"));
    if (name)
      jobs.set(
        name,
        asString(field(job, "conclusion")) ?? asString(field(job, "status")) ?? "unknown",
      );
  }
  return jobs;
}

async function checkDeployJobs(
  ctx: Context,
  run: Record<string, unknown>,
  source: string,
): Promise<void> {
  const jobs = await runJobs(ctx, run);
  if (ctx.target.production) {
    for (const name of ["Deploy to Staging", "Deploy to Production"]) {
      const conclusion = jobs.get(name);
      ctx.emit(
        conclusion === "success" ? "pass" : "fail",
        `${name} job`,
        conclusion === undefined ? "not in the run" : `concluded ${conclusion}`,
        source,
      );
    }
  } else {
    const conclusion = jobs.get("Test");
    ctx.emit(
      conclusion === "success" ? "pass" : "fail",
      "Test job",
      `${conclusion === undefined ? "not in the run" : `concluded ${conclusion}`}; the deploy jobs skip outside ${PRODUCTION_REPO}`,
      source,
    );
  }
}

async function workflowStates(
  ctx: Context,
): Promise<{ states?: Map<string, string>; error?: string }> {
  const reply = await ctx.read.gh(ctx.read.repoPath("/actions/workflows?per_page=100"));
  if (reply.status !== 200) return { error: describeFailure(reply, "the repository's workflows") };
  const states = new Map<string, string>();
  for (const workflow of asArray(field(reply.body, "workflows"))) {
    const name = asString(field(workflow, "name"));
    const state = asString(field(workflow, "state"));
    if (name && state) states.set(name, state);
  }
  return { states };
}

async function checkWorkflowState(
  ctx: Context,
  name: string,
  expected: string,
  source: string,
): Promise<void> {
  const { states, error } = await workflowStates(ctx);
  if (!states) {
    ctx.emit("fail", `${name} workflow`, error ?? "unreadable", source);
    return;
  }
  const state = states.get(name);
  ctx.emit(
    state === expected ? "pass" : "fail",
    `${name} workflow`,
    state === undefined
      ? `not found, expected ${expected}`
      : state === expected
        ? state
        : `${state}, expected ${expected}`,
    source,
  );
}

async function checkDeploysStillRun(ctx: Context): Promise<void> {
  await checkWorkflowState(ctx, "CI - Main Branch", "active", BEFORE);
  const { run, error } = await latestMainRun(ctx);
  if (!run) {
    ctx.emit("fail", "CI - Main Branch on main", error ?? "no run", BEFORE);
    return;
  }
  const { ok, detail } = runConclusion(run);
  ctx.emit(ok ? "pass" : "fail", "CI - Main Branch on main", detail, BEFORE);
  if (ok) await checkDeployJobs(ctx, run, BEFORE);
  if (!ctx.target.production) {
    await checkProductionDeploysInDryRun(ctx);
    ctx.emit(
      "by hand",
      "Production deploys",
      `the deploy box counts production's CI - Main Branch on ${PRODUCTION_REPO}, not the scratch repository's; tick it from the line above`,
      BEFORE,
    );
  }
}

/**
 * In a dry run, production's own latest CI - Main Branch run on main, which
 * is the run the deploy box counts. Read with gh only, from a fixed path:
 * no Stratum request, so the token goes nowhere. Never a fail: production's
 * CI doesn't block the dry run, and `--production`'s preflight fails on it.
 */
async function checkProductionDeploysInDryRun(ctx: Context): Promise<void> {
  const check = `Production's CI - Main Branch on main (${PRODUCTION_REPO})`;
  const { run, error } = await latestMainRun(ctx, undefined, productionRepoPath);
  if (!run) {
    ctx.emit("by hand", check, `${error ?? "no run"}; check it on ${PRODUCTION_REPO}`, BEFORE);
    return;
  }
  const { ok, detail } = runConclusion(run);
  if (!ok) {
    ctx.emit("by hand", check, `${detail}; the deploy box is not ticked yet`, BEFORE);
    return;
  }
  const jobs = await runJobs(ctx, run, productionRepoPath);
  const deploys = ["Deploy to Staging", "Deploy to Production"].map(
    (name) => `${name} ${jobs.get(name) ?? "not in the run"}`,
  );
  const deployed = ["Deploy to Staging", "Deploy to Production"].every(
    (name) => jobs.get(name) === "success",
  );
  ctx.emit(
    deployed ? "pass" : "by hand",
    check,
    `${detail}; ${deploys.join(", ")}${deployed ? "" : "; the deploy box is not ticked yet"}`,
    BEFORE,
  );
}

async function readFreeze(
  ctx: Context,
): Promise<{ freeze?: Record<string, unknown>; error?: string }> {
  const reply = await ctx.read.stratum("/merge-freeze");
  const freeze = asObject(reply.body);
  if (reply.status === 200 && freeze && typeof freeze.frozen === "boolean") return { freeze };
  return {
    error: describeFailure(reply, "the merge freeze (it needs write access to the project)"),
  };
}

async function checkFreeze(ctx: Context, expectFrozen: boolean, source: string): Promise<void> {
  const { freeze, error } = await readFreeze(ctx);
  if (!freeze) {
    ctx.emit("fail", "Merge freeze", error ?? "unreadable", source);
    return;
  }
  const frozen = freeze.frozen === true;
  const by = asString(freeze.frozenBy);
  const at = asString(freeze.frozenAt);
  const detail = frozen
    ? `frozen${by ? ` by ${by}` : ""}${at ? ` at ${at}` : ""}`
    : "not frozen, merges are open";
  ctx.emit(
    frozen === expectFrozen ? "pass" : "fail",
    "Merge freeze",
    frozen === expectFrozen ? detail : `${detail}; expected ${expectFrozen ? "frozen" : "open"}`,
    source,
  );
}

async function readMirror(
  ctx: Context,
): Promise<{ mirror?: Record<string, unknown> | null; error?: string }> {
  return mirrorFromReply(await ctx.read.stratum("/mirror"));
}

/**
 * A `GET .../mirror` answer: the mirror object, `null` for no mirror, or why
 * it can't be read. Only `null` or an object with a boolean `enabled` is an
 * answer; anything else is not read as "disabled".
 */
export function mirrorFromReply(reply: Reply): {
  mirror?: Record<string, unknown> | null;
  error?: string;
} {
  if (reply.status !== 200) return { error: describeFailure(reply, "the project's mirror") };
  const body = asObject(reply.body);
  const mirror = body?.mirror;
  if (body && mirror === null) return { mirror: null };
  const object = asObject(mirror);
  if (object && typeof object.enabled === "boolean") return { mirror: object };
  return {
    error: "could not read the mirror state: the reply has no mirror object with a boolean enabled",
  };
}

async function checkLayerMode(ctx: Context): Promise<void> {
  const { mirror, error } = await readMirror(ctx);
  if (mirror === undefined) {
    ctx.emit("fail", "Push mirror", error ?? "unreadable", BEFORE);
    return;
  }
  const enabled = mirror?.enabled === true;
  ctx.emit(
    enabled ? "fail" : "pass",
    "Push mirror",
    enabled
      ? "already enabled: the project is in forge mode before step 5"
      : "not enabled, the project is in layer mode",
    BEFORE,
  );
}

async function checkCutoverLog(ctx: Context): Promise<void> {
  const check = "Dry run in the cutover log";
  if (!ctx.target.production) {
    ctx.emit("to do", check, "record this dry run's row when it is done", DRY_RUN);
    return;
  }
  const runbook = ctx.deps.readWorkingFile("docs/developer/forge-mode-cutover.md");
  const rows = runbook === undefined ? [] : cutoverLogRows(runbook);
  const passed = rows.find(
    (row) => /dry run/i.test(row.Run ?? "") && /^pass/i.test((row.Result ?? "").trim()),
  );
  ctx.emit(
    passed ? "pass" : "fail",
    check,
    passed
      ? `passed on ${passed.Date ?? "?"}${passed["Staging project and scratch repository"] ? ` with ${passed["Staging project and scratch repository"]}` : ""}`
      : "no dry-run row with a pass result in this working tree's runbook",
    BEFORE,
  );
}

/** The rows of the runbook's "Cutover log" table, keyed by column heading. */
export function cutoverLogRows(runbook: string): Array<Record<string, string>> {
  return markdownTableRows(runbook, "Cutover log");
}

/** The table rows under a document's `## heading` (up to the next one), keyed by column heading. */
export function markdownTableRows(runbook: string, heading: string): Array<Record<string, string>> {
  const start = runbook.indexOf(`\n## ${heading}`);
  if (start === -1) return [];
  const section = runbook.slice(start + 1).split("\n## ")[0] ?? "";
  const tableLines = section.split("\n").filter((line) => line.trim().startsWith("|"));
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((cell) => cell.trim());
  const [header, , ...body] = tableLines;
  if (!header) return [];
  const headings = cells(header);
  return body.map((line) => {
    const row: Record<string, string> = {};
    cells(line).forEach((cell, i) => {
      const name = headings[i];
      if (name) row[name] = cell;
    });
    return row;
  });
}

async function preflight(ctx: Context): Promise<void> {
  await checkPhaseBoxes(ctx);
  const appId = await checkProtectMainForApp(ctx);
  await checkAppInstallation(ctx, appId);
  await checkPolicyMatchesWorkingTree(ctx);
  await checkMergeSettings(ctx, "Step 3, merge settings");
  await checkCiYamlChange(ctx);
  await checkWorkflowSecrets(ctx);
  await checkDeploysStillRun(ctx);
  await checkFreeze(ctx, false, BEFORE);
  await checkLayerMode(ctx);
  await checkCutoverWindow(ctx);
  await checkTokens(ctx);
  ctx.emit(
    ctx.target.production ? "by hand" : "to do",
    "End-to-end checks pull request",
    ctx.target.production
      ? "the dry run sent a change through a draft checks pull request"
      : "this dry run's step 7 proves it",
    BEFORE,
  );
  await checkCutoverLog(ctx);
  if (!ctx.target.production) ctx.notes.push(dryRunSetupNote(ctx.target));
}

/**
 * The commands of `npm run cutover:dry-run-setup` (SI-397) for this dry run's
 * scratch repository and project, printed after a staging preflight.
 */
export function dryRunSetupNote(target: Target): string {
  const command = `npm run cutover:dry-run-setup -- --scratch-repo ${target.repo} --staging-app-id <staging App id> --project ${target.project}`;
  return [
    "To give the scratch repository its Protect Main ruleset and policy entries, print the plan,",
    "then run it with --apply (it writes nothing without --apply):",
    "",
    command,
    `${command} --apply`,
  ].join("\n");
}

async function step0(ctx: Context): Promise<void> {
  const source = "Step 0 Check";
  // GitHub answers 404 for a private repository gh can't read, too, so a 404
  // on the file only counts once the repository itself answers.
  const repository = await ctx.read.gh(ctx.read.repoPath(""));
  if (repository.status !== 200) {
    ctx.emit(
      "fail",
      "GitHub main has no .stratum/ci.yaml",
      `can't read the repository, so a missing file proves nothing: ${describeFailure(repository, ctx.target.repo)}`,
      source,
    );
    return;
  }
  const reply = await ctx.read.gh(ctx.read.repoPath("/contents/.stratum/ci.yaml?ref=main"));
  if (reply.status === 404) {
    ctx.emit("pass", "GitHub main has no .stratum/ci.yaml", "404 Not Found", source);
  } else if (reply.status === 200) {
    ctx.emit("fail", "GitHub main has no .stratum/ci.yaml", "200: the file is still there", source);
  } else {
    ctx.emit(
      "fail",
      "GitHub main has no .stratum/ci.yaml",
      `${describeFailure(reply, "the file")}; that says nothing about the file, find out why before going on`,
      source,
    );
  }
}

/** A ruleset's `ref_name` holds a pattern that makes no valid expression. */
const REF_PATTERN_UNREAD =
  "one of its ref_name patterns can't be read (a malformed range such as [z-a]); check on the ruleset's settings page that it applies to main";

/** GitHub leaves `bypass_actors` out of a ruleset its caller can't edit. */
const BYPASS_UNSEEN =
  "GitHub's reply has no bypass_actors list, which it leaves out when your gh sign-in can't edit the ruleset; check the bypass list on the ruleset's settings page";

/** Who may bypass a ruleset that locks `main`: nobody (step 1), or only the App (step 4). */
type BypassRule = { kind: "none" } | { kind: "app"; appId: number | undefined };

/** A ruleset's bypass list against step 1's or step 4's expectation. */
function bypassVerdict(
  ruleset: Record<string, unknown>,
  rule: BypassRule,
): { status: Status; detail: string } {
  if (!Array.isArray(ruleset.bypass_actors)) return { status: "by hand", detail: BYPASS_UNSEEN };
  const bypass = ruleset.bypass_actors as unknown[];
  const canBypass = JSON.stringify(ruleset.current_user_can_bypass ?? null);
  if (rule.kind === "none") {
    const ok = bypass.length === 0 && ruleset.current_user_can_bypass === "never";
    return {
      status: ok ? "pass" : "fail",
      detail: `${bypass.length} bypass actors, current_user_can_bypass ${canBypass}${ok ? "" : '; expected none and "never"'}`,
    };
  }
  const { appId } = rule;
  const only = bypass[0];
  const ok =
    appId !== undefined &&
    bypass.length === 1 &&
    field(only, "actor_id") === appId &&
    field(only, "actor_type") === "Integration" &&
    field(only, "bypass_mode") === "always" &&
    ruleset.current_user_can_bypass === "never";
  return {
    status: ok ? "pass" : "fail",
    detail: ok
      ? `only App ${appId}, always; "never" for you`
      : `${JSON.stringify(bypass).slice(0, 160)}, current_user_can_bypass ${canBypass}; expected only App ${appId ?? "?"} (Integration, always) and "never"`,
  };
}

/**
 * The ids of the rulesets that put the `update` rule on `main`, from
 * `rules/branches/main` (each rule names its `ruleset_id`), and whether some
 * `update` rule named none.
 */
export function updateRulesetIds(rules: unknown): { ids: number[]; unattributed: boolean } {
  const ids: number[] = [];
  let unattributed = false;
  for (const rule of asArray(rules)) {
    if (field(rule, "type") !== "update") continue;
    const id = field(rule, "ruleset_id");
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
      if (!ids.includes(id)) ids.push(id);
    } else unattributed = true;
  }
  return { ids, unattributed };
}

/**
 * Steps 1 and 4 check Protect Main's bypass list, but the `update` lock may
 * come from another ruleset, whose own bypass list decides who can still
 * push. Each such ruleset's list is checked the same way.
 */
async function checkUpdateRulesets(
  ctx: Context,
  rules: unknown,
  protectMainId: number | undefined,
  rule: BypassRule,
  source: string,
): Promise<void> {
  const { ids, unattributed } = updateRulesetIds(rules);
  if (unattributed) {
    ctx.emit(
      "by hand",
      "Bypass on the update ruleset",
      "GitHub's rules for main name no ruleset_id for an update rule; find the ruleset that carries it and check its bypass list on its settings page",
      source,
    );
  }
  for (const id of ids) {
    if (id === protectMainId) continue;
    const { ruleset, error } = await ctx.read.rulesetById(id);
    if (!ruleset) {
      ctx.emit("fail", `Bypass on ruleset ${id}`, `it carries the update rule; ${error}`, source);
      continue;
    }
    const name = JSON.stringify(clip(asString(ruleset.name) ?? "?", 60));
    const { status, detail } = bypassVerdict(ruleset, rule);
    ctx.emit(
      status,
      `Bypass on ruleset ${id} ${name}`,
      `it carries the update rule, not Protect Main: ${detail}`,
      source,
    );
  }
}

async function step1(ctx: Context): Promise<void> {
  const source = "Step 1 Check";
  const rules = await ctx.read.gh(ctx.read.repoPath("/rules/branches/main"));
  const types = asArray(rules.body).map((rule) => field(rule, "type"));
  if (rules.status !== 200)
    ctx.emit("fail", "Rules on main", describeFailure(rules, "main's rules"), source);
  else {
    ctx.emit(
      types.includes("update") ? "pass" : "fail",
      "Rules on main",
      types.includes("update") ? 'include "update"' : `[${types.join(", ")}] has no "update"`,
      source,
    );
  }
  const { ruleset, id, error } = await ctx.read.protectMain();
  if (!ruleset) ctx.emit("fail", "Protect Main bypass", error ?? "missing", source);
  else {
    const { status, detail } = bypassVerdict(ruleset, { kind: "none" });
    ctx.emit(status, "Protect Main bypass", detail, source);
  }
  if (rules.status === 200) {
    await checkUpdateRulesets(ctx, rules.body, id, { kind: "none" }, source);
  }
  const pulls = await ctx.read.gh(ctx.read.repoPath("/pulls?state=open&per_page=100"));
  if (pulls.status !== 200)
    ctx.emit("fail", "Open pull requests", describeFailure(pulls, "open pull requests"), source);
  else {
    const numbers = asArray(pulls.body).map((pull) => `#${String(field(pull, "number"))}`);
    ctx.emit(
      numbers.length === 0 ? "pass" : "by hand",
      "Open pull requests",
      numbers.length === 0
        ? "none"
        : `${numbers.length} open (${numbers.slice(0, 20).join(", ")}); none should need to merge first`,
      source,
    );
  }
  const promoted = await ctx.read.stratum("/changes?status=promoted&limit=500");
  if (promoted.status !== 200) {
    ctx.emit(
      "fail",
      "Promoted changes",
      describeFailure(promoted, "promoted changes"),
      "Step 1, item 2",
    );
  } else {
    const ids = asArray(field(promoted.body, "changes")).map(
      (change) => asString(field(change, "id")) ?? "?",
    );
    ctx.emit(
      ids.length === 0 ? "pass" : "by hand",
      "Promoted changes",
      ids.length === 0
        ? "none"
        : `${ids.length} still promoted (${ids.slice(0, 10).join(", ")}); merge or close each pull request`,
      "Step 1, item 2",
    );
  }
  for (const name of ["RELEASE_AUTOPILOT", "WORKSHOP"]) await checkVariableOff(ctx, name, source);
  await checkFreeze(ctx, true, source);
  ctx.emit(
    "by hand",
    "Saved files",
    "protect-main-before.json and repo-variables-before.txt, kept for the rollbacks",
    "Step 1, item 3",
  );
}

/** A repository variable step 1 turns off, read with `gh`. */
async function checkVariableOff(ctx: Context, name: string, source: string): Promise<void> {
  const reply = await ctx.read.gh(ctx.read.repoPath(`/actions/variables/${name}`));
  const value = asString(field(reply.body, "value"));
  if (reply.status === 404)
    ctx.emit("fail", `Variable ${name}`, "not set; step 1 sets it to off", source);
  else if (reply.status !== 200)
    ctx.emit("fail", `Variable ${name}`, describeFailure(reply, name), source);
  else
    ctx.emit(
      value === "off" ? "pass" : "fail",
      `Variable ${name}`,
      value === "off" ? "off" : `${JSON.stringify(value)}, expected "off"`,
      source,
    );
}

async function step2(ctx: Context): Promise<void> {
  const source = "Step 2 Check";
  const reply = await ctx.read.stratum("/sync/status");
  const status = asObject(reply.body);
  if (reply.status !== 200 || !status) {
    ctx.emit("fail", "Sync status", describeFailure(reply, "the sync status"), source);
  } else {
    const last = status.lastSyncStatus;
    ctx.emit(
      last === "success" ? "pass" : "fail",
      "lastSyncStatus",
      JSON.stringify(last ?? null),
      source,
    );
    ctx.emit(
      status.commitsBehind === 0 ? "pass" : "fail",
      "commitsBehind",
      JSON.stringify(status.commitsBehind ?? null),
      source,
    );
    ctx.emit(
      status.hasUpdates === false ? "pass" : "fail",
      "hasUpdates",
      `${JSON.stringify(status.hasUpdates ?? null)}${status.hasUpdates === false ? "" : "; sync again until false"}`,
      source,
    );
  }
  const github = await ctx.read.githubMain();
  const stratum = await ctx.read.stratumMain();
  const synced = asString(status?.lastSyncedCommit);
  if (!github.sha || !stratum.oid) {
    ctx.emit("fail", "Same main commit", github.error ?? stratum.error ?? "unreadable", source);
    return;
  }
  const same = github.sha === stratum.oid && synced === github.sha;
  ctx.emit(
    same ? "pass" : "fail",
    "Same main commit",
    same
      ? `${github.sha}: write it down, it is the last commit merged on GitHub`
      : `GitHub ${short(github.sha)}, Stratum ${short(stratum.oid)}, lastSyncedCommit ${short(synced)}`,
    source,
  );
}

async function step3(ctx: Context): Promise<void> {
  const source = "Step 3";
  await checkMergeSettings(ctx, source);
  const file = await ctx.read.stratum("/content?path=.stratum/ci.yaml");
  ctx.emit(
    file.status === 404 ? "pass" : "fail",
    "Stratum main has no .stratum/ci.yaml",
    file.status === 404
      ? "404"
      : file.status === 200
        ? "the file is still there: step 0 is not done"
        : describeFailure(file, "the file"),
    source,
  );
  ctx.emit(
    "by hand",
    "stratum policy check",
    `run it from a clean checkout of main at step 2's commit: stratum policy check ${ctx.target.project}`,
    "Step 3 Check",
  );
}

/** Whether a ruleset carries the `non_fast_forward` (block force pushes) rule. */
export function blocksForcePushes(ruleset: Record<string, unknown>): boolean {
  return asArray(ruleset.rules).some((rule) => field(rule, "type") === "non_fast_forward");
}

/**
 * Step 4's force-push layout (SI-400): force pushes are blocked by a ruleset
 * of their own, `FORCE_PUSH_RULESET`, active on main with an empty bypass
 * list, and Protect Main carries no `non_fast_forward` rule, so neither the
 * App's bypass nor a break-glass team's covers a force push.
 */
async function checkForcePushLayout(
  ctx: Context,
  protectMain: Record<string, unknown> | undefined,
): Promise<void> {
  const insideProtectMain = protectMain ? blocksForcePushes(protectMain) : false;
  await checkForcePushRuleset(
    ctx,
    insideProtectMain
      ? `not found: force pushes are blocked only inside Protect Main, where the App's bypass covers them. Create "${FORCE_PUSH_RULESET}" with an empty bypass list and take non_fast_forward out of Protect Main, as ${STEP_4_DOC}, items 2 and 3 say`
      : `not found: nothing outside Protect Main's bypass blocks force pushes. Create it with an empty bypass list, as ${STEP_4_DOC}, item 2 says`,
    "Step 4, item 2",
  );
  if (!protectMain) return;
  ctx.emit(
    insideProtectMain ? "fail" : "pass",
    "Protect Main has no force-push rule",
    insideProtectMain
      ? `Protect Main carries non_fast_forward, and its App bypass covers every rule in it. Take the rule out of Protect Main so only "${FORCE_PUSH_RULESET}" holds it, as ${STEP_4_DOC}, item 3 says`
      : `no non_fast_forward rule, so the App's bypass does not cover force pushes`,
    "Step 4, item 3",
  );
}

/**
 * `FORCE_PUSH_RULESET` itself: active on main, `non_fast_forward`, an empty
 * bypass list. `missing` is the line for a repository without it.
 */
async function checkForcePushRuleset(
  ctx: Context,
  missing: string,
  source: string,
  /** Rollback: the ruleset must hold non_fast_forward and nothing else, as the runbook makes it. */
  onlyForcePush = false,
): Promise<void> {
  const check = `${FORCE_PUSH_RULESET} ruleset`;
  const list = await ctx.read.gh(ctx.read.repoPath("/rulesets?per_page=100"));
  const force = asArray(list.body).find((item) => field(item, "name") === FORCE_PUSH_RULESET);
  const forceId = field(force, "id");
  if (typeof forceId !== "number") {
    ctx.emit(
      "fail",
      check,
      list.status !== 200 ? describeFailure(list, "the rulesets") : missing,
      source,
    );
  } else {
    const reply = await ctx.read.gh(ctx.read.repoPath(`/rulesets/${forceId}`));
    const rs = asObject(reply.body) ?? {};
    const ruleTypes = asArray(rs.rules).map((rule) => field(rule, "type"));
    const coversMain = rulesetCoversMain(rs);
    const bypassSeen = Array.isArray(rs.bypass_actors);
    const bypassCount = asArray(rs.bypass_actors).length;
    const rest =
      reply.status === 200 &&
      rs.enforcement === "active" &&
      ruleTypes.includes("non_fast_forward") &&
      (!onlyForcePush || ruleTypes.every((type) => type === "non_fast_forward")) &&
      coversMain !== false;
    const status: Status =
      !rest || (bypassSeen && bypassCount > 0)
        ? "fail"
        : bypassSeen && coversMain === true
          ? "pass"
          : "by hand";
    const unread = [
      ...(coversMain === undefined ? [REF_PATTERN_UNREAD] : []),
      ...(bypassSeen ? [] : [BYPASS_UNSEEN]),
    ];
    ctx.emit(
      status,
      check,
      status === "pass"
        ? "active on main, non_fast_forward, no bypass"
        : status === "by hand"
          ? `active${coversMain === true ? " on main" : ""}, non_fast_forward; ${unread.join("; ")}`
          : `enforcement ${JSON.stringify(rs.enforcement ?? null)}, rules [${ruleTypes.join(", ")}], ${bypassSeen ? `${bypassCount} bypass actors` : "bypass actors not shown"}, ${coversMain === true ? "applies to main" : coversMain === false ? "does not apply to main" : "a ref pattern can't be read"}`,
      source,
    );
  }
}

async function step4(ctx: Context): Promise<void> {
  const source = "Step 4 Check";
  const rules = await ctx.read.gh(ctx.read.repoPath("/rules/branches/main"));
  const expected = [
    "deletion",
    "non_fast_forward",
    "pull_request",
    "required_status_checks",
    "update",
  ];
  const types = [...new Set(asArray(rules.body).map((rule) => String(field(rule, "type"))))].sort();
  if (rules.status !== 200)
    ctx.emit("fail", "Rules on main", describeFailure(rules, "main's rules"), source);
  else {
    const ok = sameList(types, expected);
    ctx.emit(
      ok ? "pass" : "fail",
      "Rules on main",
      ok ? `[${types.join(", ")}]` : `[${types.join(", ")}], expected [${expected.join(", ")}]`,
      source,
    );
  }
  const { ruleset, id, error } = await ctx.read.protectMain();
  // The App's id comes from Protect Main's stratum/evaluation check (item 1).
  const appId = ruleset ? evaluationAppId(ruleset) : undefined;
  if (!ruleset) ctx.emit("fail", "Protect Main bypass", error ?? "missing", source);
  else {
    const { status, detail } = bypassVerdict(ruleset, { kind: "app", appId });
    ctx.emit(status, "Protect Main bypass", detail, source);
  }
  if (rules.status === 200) {
    await checkUpdateRulesets(ctx, rules.body, id, { kind: "app", appId }, source);
  }
  await checkForcePushLayout(ctx, ruleset);
  ctx.emit(
    "by hand",
    "App id",
    "confirm the id above against the App ID on the App's settings page",
    "Step 4, item 1",
  );
  ctx.emit(
    "by hand",
    "Break-glass runbook",
    'its section "Our mirror: stratum-eng/stratum" still matches these rulesets, ids and team',
    "Step 4, item 4",
  );
  ctx.emit("to do", "The App can push", "proven by the first mirror push, in step 7", source);
}

async function checkMirror(
  ctx: Context,
  source: string,
  compareWith: "both" | "github",
): Promise<void> {
  const { mirror, error } = await readMirror(ctx);
  if (!mirror) {
    ctx.emit(
      "fail",
      "Push mirror",
      mirror === null ? "not configured" : (error ?? "unreadable"),
      source,
    );
    return;
  }
  const github = await ctx.read.githubMain();
  const stratum = compareWith === "both" ? await ctx.read.stratumMain() : {};
  const pushed = asString(mirror.lastPushedSha);
  ctx.emit(
    mirror.enabled === true ? "pass" : "fail",
    "Mirror enabled",
    JSON.stringify(mirror.enabled ?? null),
    source,
  );
  const sameRepo = sameName(asString(mirror.repo), ctx.target.repo);
  ctx.emit(
    sameRepo ? "pass" : "fail",
    "Mirror repository",
    `${JSON.stringify(mirror.repo ?? null)}${sameRepo ? "" : `, expected ${ctx.target.repo}`}`,
    source,
  );
  const lastError = asString(mirror.lastError);
  ctx.emit(
    mirror.state === "ok" ? "pass" : "fail",
    "Mirror state",
    `${JSON.stringify(mirror.state ?? null)}${lastError ? `; lastError: ${clip(lastError)}` : ""}`,
    source,
  );
  ctx.emit(
    mirror.pending === false ? "pass" : "fail",
    "Mirror pending",
    JSON.stringify(mirror.pending ?? null),
    source,
  );
  const targets = [
    github.sha,
    ...(compareWith === "both" ? ["oid" in stratum ? stratum.oid : undefined] : []),
  ];
  const same = pushed !== undefined && targets.every((sha) => sha === pushed);
  ctx.emit(
    same ? "pass" : "fail",
    "lastPushedSha",
    same
      ? `${pushed}, the same as GitHub's main${compareWith === "both" ? " and Stratum's" : ""}`
      : `${short(pushed)}; GitHub main ${github.sha ? short(github.sha) : (github.error ?? "?")}${compareWith === "both" ? `, Stratum main ${"oid" in stratum && stratum.oid ? short(stratum.oid) : "error" in stratum ? stratum.error : "?"}` : ""}`,
    source,
  );
}

async function step5(ctx: Context): Promise<void> {
  const source = "Step 5 Check";
  await checkMirror(ctx, source, "both");
  const { mirror } = await readMirror(ctx);
  if (mirror) {
    for (const key of ["acceptPullRequests", "requireContributorAgreement"]) {
      ctx.emit(
        mirror[key] === true ? "pass" : "fail",
        key,
        JSON.stringify(mirror[key] ?? null),
        "Step 5",
      );
    }
  }
  ctx.emit(
    "by hand",
    "Sync is refused",
    "a POST to the project's sync should answer 409 PUSH_MIRROR_ENABLED; this script sends no POST",
    source,
  );
}

/**
 * Step 6 changes nothing on GitHub: Release Autopilot stays `active`, and its
 * scheduled runs stay off through `RELEASE_AUTOPILOT` from step 1 until step 7
 * (SI-316).
 */
async function step6(ctx: Context): Promise<void> {
  const source = "Step 6 Check";
  await checkWorkflowState(ctx, "CI - Main Branch", "active", source);
  await checkWorkflowState(ctx, "Release Autopilot", "active", source);
  await checkVariableOff(ctx, "RELEASE_AUTOPILOT", "Step 6, Releases");
}

/**
 * The checks branch is deleted once the change merges, not only its pull
 * request closed. 404 is gone, but only while GitHub answers for the
 * repository at all (`repoReadable`): it answers 404 for a private repository
 * gh can't read, too.
 */
async function checkChecksBranchGone(
  ctx: Context,
  changeId: string,
  repoReadable: boolean,
  source: string,
): Promise<void> {
  const check = "Checks branch deleted";
  const branch = `stratum/checks/${changeId}`;
  const reply = await ctx.read.gh(ctx.read.repoPath(`/git/ref/heads/${branch}`));
  if (reply.status === 404 && repoReadable) {
    ctx.emit("pass", check, `${branch} is gone (404)`, source);
  } else if (reply.status === 200) {
    ctx.emit(
      "fail",
      check,
      `${branch} is still on ${ctx.target.repo} (Stratum deletes it with the pull request, within five minutes of the merge)`,
      source,
    );
  } else {
    ctx.emit(
      "by hand",
      check,
      reply.status === 404
        ? `404 for ${branch}, but GitHub's main could not be read either, so a 404 proves nothing; check the branch list`
        : `${describeFailure(reply, branch)}; check the branch list`,
      source,
    );
  }
}

async function step7(ctx: Context): Promise<void> {
  const source = "Step 7 Check";
  await checkFreeze(ctx, false, "Step 7, item 2");
  await checkMirror(ctx, source, "github");
  const github = await ctx.read.githubMain();
  const { run, error } = await latestMainRun(ctx, "push");
  if (!run) ctx.emit("fail", "CI - Main Branch push run", error ?? "no run", source);
  else {
    const sha = asString(run.head_sha);
    const forMain = sha !== undefined && sha === github.sha;
    ctx.emit(
      forMain ? "pass" : "fail",
      "CI - Main Branch push run",
      forMain
        ? `the newest push run is for ${short(sha)}, GitHub's main`
        : `the newest push run is for ${short(sha)}, GitHub's main is ${short(github.sha)}`,
      source,
    );
    const { ok, detail } = runConclusion(run);
    ctx.emit(ok ? "pass" : "fail", "CI - Main Branch result", detail, source);
    if (ok) await checkDeployJobs(ctx, run, source);
  }
  if (ctx.target.production) {
    const health = await stratumGet(ctx.deps, ctx.target, "/api/health/simple", { auth: false });
    const commit = asString(field(field(health.body, "deployed"), "commit"));
    ctx.emit(
      health.status === 200 && commit !== undefined && commit === github.sha ? "pass" : "fail",
      "Production runs the merged commit",
      health.status === 200
        ? `deployed.commit ${short(commit)}, GitHub main ${short(github.sha)}`
        : describeFailure(health, "/api/health/simple"),
      source,
    );
  } else {
    ctx.emit(
      "by hand",
      "Deployed commit",
      "not compared in a dry run: staging reports its own commit",
      source,
    );
  }
  const deployments = await ctx.read.stratum("/deployments?limit=5");
  if (deployments.status !== 200) {
    ctx.emit(
      "fail",
      "Stratum deployments",
      describeFailure(deployments, "the project's deployments"),
      source,
    );
  } else {
    const list = asArray(field(deployments.body, "deployments"));
    const newest = list[0];
    ctx.emit(
      "by hand",
      "Stratum deployments",
      list.length === 0
        ? "none listed"
        : `${list.length} listed, newest ${String(field(newest, "name") ?? "?")} ${String(field(newest, "status") ?? "")} at ${String(field(newest, "createdAt") ?? "?")}; none should be newer than the merge`,
      source,
    );
  }
  const changeId = ctx.deps.changeId;
  if (!changeId) {
    ctx.emit(
      "to do",
      "Checks pull request closed",
      "run again with --change <id> from stratum change create",
      source,
    );
    return;
  }
  // The id goes into GitHub paths: check its shape here too, not only in parseArgs.
  if (!CHANGE_ID_RE.test(changeId)) {
    ctx.emit(
      "fail",
      "Checks pull request closed",
      "the change id is not one like chg_0123abcd",
      source,
    );
    return;
  }
  const head = `${ctx.target.owner}:stratum/checks/${changeId}`;
  const pulls = await ctx.read.gh(ctx.read.repoPath(`/pulls?state=open&head=${head}&per_page=100`));
  if (pulls.status !== 200)
    ctx.emit(
      "fail",
      "Checks pull request closed",
      describeFailure(pulls, "open pull requests"),
      source,
    );
  else {
    const open = asArray(pulls.body).map((pull) => `#${String(field(pull, "number"))}`);
    ctx.emit(
      open.length === 0 ? "pass" : "fail",
      "Checks pull request closed",
      open.length === 0
        ? `no open pull request from stratum/checks/${changeId}`
        : `still open: ${open.join(", ")} (closes within five minutes of the merge)`,
      source,
    );
  }
  await checkChecksBranchGone(ctx, changeId, github.sha !== undefined, source);
  const checks = await stratumGet(ctx.deps, ctx.target, `/api/changes/${changeId}/checks`);
  if (checks.status !== 200) {
    ctx.emit(
      "fail",
      "Required checks on the change",
      describeFailure(checks, "the change's checks"),
      "Step 7, item 3",
    );
    return;
  }
  const byName = new Map<string, string>();
  for (const check of asArray(field(checks.body, "checks"))) {
    const name = asString(field(check, "name"));
    if (name) byName.set(name, asString(field(check, "status")) ?? "unknown");
  }
  for (const name of REQUIRED_CHECKS) {
    const status = byName.get(name);
    ctx.emit(
      status === "passed" ? "pass" : "fail",
      `Check ${name}`,
      status ?? "not on the change",
      "Step 7, item 3",
    );
  }
}

// ---------------------------------------------------------------------------
// The cutover window: scheduled jobs that would push, merge or release (SI-447)
// ---------------------------------------------------------------------------

/** The planned cutover window: when it starts, in ms since the epoch, and how long it lasts. */
export interface CutoverWindow {
  start: number;
  hours: number;
}

export const DEFAULT_WINDOW_HOURS = 4;
/** The longest window `--window` takes: a week, so every weekly job shows. */
export const MAX_WINDOW_HOURS = 168;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** An ISO time with its zone: `Z` or an offset. Without one, the zone would be a guess. */
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * `--window <start>/<hours>`: an ISO time with its zone (`Z` or `-06:00`), or
 * `now`, then the window's length in hours, more than 0 and at most a week.
 */
export function parseWindow(text: string, now: number): Parsed<CutoverWindow> {
  const usage =
    "--window must be <start>/<hours>: an ISO time with its zone, like 2026-12-28T14:00:00Z or 2026-12-28T08:00-06:00, or now, then the hours, like now/4";
  const slash = text.lastIndexOf("/");
  if (slash === -1) return { ok: false, message: usage };
  const startText = text.slice(0, slash);
  const hoursText = text.slice(slash + 1);
  let start: number;
  if (startText === "now") start = now;
  else {
    if (!ISO_TIME_RE.test(startText)) return { ok: false, message: usage };
    start = Date.parse(startText);
    // Date.parse rolls some impossible dates over; the text must round-trip its date.
    if (Number.isNaN(start)) return { ok: false, message: usage };
    const [y, mo, d, h, mi] = startText.split(/[-T:]/).map(Number) as number[];
    if (
      (mo as number) < 1 ||
      (mo as number) > 12 ||
      (d as number) < 1 ||
      (d as number) > 31 ||
      (h as number) > 23 ||
      (mi as number) > 59 ||
      (y as number) < 2000 ||
      // The day must exist in that month: Feb 31 is refused, not read as early March.
      (d as number) > new Date(Date.UTC(y as number, mo as number, 0)).getUTCDate()
    ) {
      return { ok: false, message: usage };
    }
  }
  if (!/^\d+(?:\.\d+)?$/.test(hoursText)) return { ok: false, message: usage };
  const hours = Number(hoursText);
  if (!(hours > 0) || hours > MAX_WINDOW_HOURS) {
    return {
      ok: false,
      message: `--window's hours must be more than 0 and at most ${MAX_WINDOW_HOURS}`,
    };
  }
  return { ok: true, value: { start, hours } };
}

/** The window this run checks: `--window`, or now and `DEFAULT_WINDOW_HOURS`. */
function windowOf(ctx: Context): CutoverWindow {
  return ctx.deps.window ?? { start: (ctx.deps.now ?? Date.now)(), hours: DEFAULT_WINDOW_HOURS };
}

/** A parsed five-field cron: the values each field allows. */
export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** Whether the day-of-month and day-of-week fields were `*`, for POSIX's either-day rule. */
  anyDay: boolean;
  anyWeekday: boolean;
}

/** One cron field: `*`, numbers, `a-b` ranges and `/n` steps, comma-separated. */
function cronField(text: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) return undefined;
    const step = match[4] === undefined ? 1 : Number(match[4]);
    if (step < 1) return undefined;
    let low = min;
    let high = max;
    if (match[1] !== "*") {
      low = Number(match[2]);
      // `5/15` runs from 5 to the field's end; a bare `5` is just 5.
      high = match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : low;
    }
    if (low < min || high > max || low > high) return undefined;
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return values;
}

/**
 * A five-field cron (minute, hour, day of month, month, day of week), as
 * GitHub's `schedule:` and Cloudflare's cron triggers write them: `*`,
 * numbers, lists, ranges and steps. Day of week 7 is Sunday, as 0 is.
 */
export function parseCron(expression: string): Parsed<CronSpec> {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return { ok: false, message: `"${clip(expression, 60)}" is not five cron fields` };
  }
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  const minutes = cronField(m, 0, 59);
  const hours = cronField(h, 0, 23);
  const days = cronField(dom, 1, 31);
  const months = cronField(mon, 1, 12);
  const weekdaysRaw = cronField(dow, 0, 7);
  if (!minutes || !hours || !days || !months || !weekdaysRaw) {
    return { ok: false, message: `"${clip(expression, 60)}" has a field this check can't read` };
  }
  const weekdays = new Set([...weekdaysRaw].map((day) => day % 7));
  return {
    ok: true,
    value: {
      minutes,
      hours,
      days,
      months,
      weekdays,
      anyDay: dom === "*",
      anyWeekday: dow === "*",
    },
  };
}

/** Whether a cron fires at this minute, read in UTC as GitHub and Cloudflare do. */
export function cronMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.minutes.has(date.getUTCMinutes())) return false;
  if (!spec.hours.has(date.getUTCHours())) return false;
  if (!spec.months.has(date.getUTCMonth() + 1)) return false;
  const day = spec.days.has(date.getUTCDate());
  const weekday = spec.weekdays.has(date.getUTCDay());
  // POSIX: with both day fields restricted, either may match; otherwise both must.
  if (!spec.anyDay && !spec.anyWeekday) return day || weekday;
  return day && weekday;
}

/** Each whole minute in [start, end) that matches `matches`, in ms since the epoch. */
function minutesIn(start: number, end: number, matches: (date: Date) => boolean): number[] {
  const times: number[] = [];
  for (let t = Math.ceil(start / MINUTE_MS) * MINUTE_MS; t < end; t += MINUTE_MS) {
    if (matches(new Date(t))) times.push(t);
  }
  return times;
}

/** When a cron fires in [start, end), each whole minute, in ms since the epoch. */
export function cronTimesIn(spec: CronSpec, start: number, end: number): number[] {
  return minutesIn(start, end, (date) => cronMatches(spec, date));
}

/**
 * The Worker's cron triggers for one environment in `wrangler.toml`: its
 * `[env.<name>.triggers]` table's `crons`, or the top-level `[triggers]`
 * table's when the environment has none. Read with a few line rules, not a
 * TOML parser: table headers, and one `crons = [ "..." ]` array of strings.
 */
export function workerCrons(toml: string, environment: "production" | "staging"): Parsed<string[]> {
  const found = new Map<string, string[]>();
  let table = "";
  let collecting: string[] | undefined;
  let buffer = "";
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").replace(/^#.*$/, "");
    if (collecting) {
      buffer += line;
      if (line.includes("]")) {
        for (const match of buffer.matchAll(/"([^"]*)"/g)) collecting.push(match[1] as string);
        collecting = undefined;
        buffer = "";
      }
      continue;
    }
    const header = /^\s*(\[\[?)\s*([A-Za-z0-9_.-]+)\s*\]\]?\s*$/.exec(line);
    if (header) {
      // An array of tables (`[[...]]`) is never the triggers table itself.
      table = header[1] === "[[" ? `${header[2]}[]` : (header[2] as string);
      continue;
    }
    const crons = /^\s*crons\s*=\s*\[(.*)$/.exec(line);
    if (crons && (table === "triggers" || table === `env.${environment}.triggers`)) {
      const list: string[] = [];
      found.set(table, list);
      buffer = crons[1] as string;
      if (buffer.includes("]")) {
        for (const match of buffer.matchAll(/"([^"]*)"/g)) list.push(match[1] as string);
        buffer = "";
      } else collecting = list;
    }
  }
  const crons = found.get(`env.${environment}.triggers`) ?? found.get("triggers");
  if (!crons) {
    return {
      ok: false,
      message: `wrangler.toml has no crons in [env.${environment}.triggers] or [triggers]`,
    };
  }
  return { ok: true, value: crons };
}

type JobEffectKind = "merge" | "push" | "release" | "file issues" | "nothing that touches main";
type JobSwitch = "RELEASE_AUTOPILOT" | "WORKSHOP" | "auto-import";

/** What a scheduled job can do, and the switch that stops it. */
interface JobEffect {
  effect: JobEffectKind;
  what: string;
  switch?: JobSwitch;
  /** Its jobs run only in production's repository, so a dry run's copy does nothing. */
  productionRepoOnly?: boolean;
}

/** Each scheduled workflow this repository has, by file. A new one is "unknown effect" until listed. */
const WORKFLOW_EFFECTS: Readonly<Record<string, JobEffect>> = {
  ".github/workflows/release-autopilot.yml": {
    effect: "release",
    what: "cuts, merges and publishes a release (weekly from Monday, other days only for a Security entry)",
    switch: "RELEASE_AUTOPILOT",
    productionRepoOnly: true,
  },
  ".github/workflows/cve-scan.yml": {
    effect: "file issues",
    what: "files and closes CVE issues (its own switch is CVE_SCAN)",
  },
  ".github/workflows/codeql.yml": {
    effect: "nothing that touches main",
    what: "the weekly code scan",
  },
  ".github/workflows/security.yml": {
    effect: "nothing that touches main",
    what: "the weekly dependency audit and secret scan",
  },
  ".github/workflows/pr-preview.yml": {
    effect: "nothing that touches main",
    what: "deletes previews of closed pull requests",
  },
};

/** The Worker's crons (src/scheduled.ts, `jobsForCron`), by environment. */
const WORKER_CRON_EFFECTS: Readonly<Record<string, { production: JobEffect; staging: JobEffect }>> =
  {
    "*/5 * * * *": {
      production: {
        effect: "nothing that touches main",
        what: "the sweeps; the mirror sweep pushes only an enabled push mirror, which step 5 turns on",
      },
      staging: {
        effect: "nothing that touches main",
        what: "the sweeps; the mirror sweep pushes only an enabled push mirror, which step 5 turns on",
      },
    },
    "30 * * * *": {
      production: {
        effect: "merge",
        what: "starts the Workshop (8 AM to 8 PM Central), which merges pull requests",
        switch: "WORKSHOP",
      },
      staging: {
        effect: "nothing that touches main",
        what: "the hourly checks; staging starts no Workshop (workshop-dispatch is off there)",
      },
    },
    "0 4 * * *": {
      production: { effect: "nothing that touches main", what: "the daily backup" },
      staging: {
        effect: "nothing that touches main",
        what: "the daily backup, with the restore drill on Mondays",
      },
    },
    "0 6 * * *": {
      production: {
        effect: "nothing that touches main",
        what: "housekeeping; its auto-sync brings GitHub's main into Stratum, which step 1's lock keeps still",
      },
      staging: {
        effect: "nothing that touches main",
        what: "housekeeping; its auto-sync brings GitHub's main into Stratum, which step 1's lock keeps still",
      },
    },
  };

const DEPENDABOT_EFFECT: JobEffect = {
  effect: "nothing that touches main",
  what: "opens update pull requests on GitHub; with the mirror's auto-import setting on, they come into Stratum as changes",
  switch: "auto-import",
};

const WINDOW_SOURCE = `${BEFORE}, the cutover window`;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** `2026-12-28 14:17 UTC`. */
function utcTime(t: number): string {
  return `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The parts of a time in a zone: its date, hour, minute, weekday and the zone's short name. */
function zoneParts(t: number, timeZone: string): Record<string, string> {
  let format = ZONE_FORMATS.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "long",
      hourCycle: "h23",
      timeZoneName: "short",
    });
    ZONE_FORMATS.set(timeZone, format);
  }
  return Object.fromEntries(
    format.formatToParts(new Date(t)).map((part) => [part.type, part.value]),
  );
}
/** One formatter per zone: building one is far slower than using it. */
const ZONE_FORMATS = new Map<string, Intl.DateTimeFormat>();

/** `2026-12-28 08:17 CST`, in the operator's zone. */
function localTime(t: number, timeZone: string): string {
  const p = zoneParts(t, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

function operatorZone(ctx: Context): string {
  const zone = ctx.deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

/** A scheduled job found in this checkout. */
interface ScheduledJob {
  check: string;
  times: number[];
  effect: JobEffect | undefined;
  /** Why its times couldn't be read, when they couldn't. */
  unread?: string;
}

/** The `schedule:` crons of every workflow in this checkout, by file. */
function workflowSchedules(ctx: Context): Array<{ path: string; name: string; crons: string[] }> {
  const found: Array<{ path: string; name: string; crons: string[] }> = [];
  for (const path of ctx.deps.listWorkflowFiles()) {
    const text = ctx.deps.readWorkingFile(path);
    // Only a file with a `schedule` key can have one; parsing YAML is the slow part.
    if (text === undefined || !/^\s*["']?schedule["']?\s*:/m.test(text)) continue;
    let doc: Record<string, unknown> | undefined;
    try {
      doc = asObject(parseYaml(text));
    } catch {
      continue; // The workflow secrets check already fails a file that doesn't parse.
    }
    const schedule = asArray(field(asObject(doc?.on), "schedule"));
    const crons = schedule
      .map((entry) => asString(field(entry, "cron")))
      .filter((cron): cron is string => cron !== undefined);
    if (crons.length === 0) continue;
    found.push({ path, name: asString(doc?.name) ?? path.split("/").pop() ?? path, crons });
  }
  return found;
}

/**
 * Dependabot's runs from `.github/dependabot.yml`: each update's `interval`
 * (daily on weekdays, weekly on its `day`, monthly on the 1st) at its `time`
 * in its `timezone`. An update without a time runs when GitHub picks, so it
 * is listed with no times.
 */
function dependabotJobs(ctx: Context, start: number, end: number): ScheduledJob[] {
  const text = ctx.deps.readWorkingFile(".github/dependabot.yml");
  if (text === undefined) return [];
  let doc: Record<string, unknown> | undefined;
  try {
    doc = asObject(parseYaml(text));
  } catch {
    return [];
  }
  const jobs: ScheduledJob[] = [];
  for (const update of asArray(doc?.updates)) {
    const ecosystem = asString(field(update, "package-ecosystem")) ?? "?";
    const schedule = asObject(field(update, "schedule")) ?? {};
    const interval = asString(schedule.interval);
    const time = asString(schedule.time);
    const zone = asString(schedule.timezone) ?? "UTC";
    const day = (asString(schedule.day) ?? "monday").toLowerCase();
    const check = `Scheduled: Dependabot ${ecosystem} updates`;
    const hm = time === undefined ? undefined : /^(\d{2}):(\d{2})$/.exec(time);
    let valid = true;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
    } catch {
      valid = false;
    }
    if (!hm || !valid || !interval || !["daily", "weekly", "monthly"].includes(interval)) {
      jobs.push({
        check,
        times: [],
        effect: DEPENDABOT_EFFECT,
        unread: `its schedule (${clip(JSON.stringify(schedule), 80)}) gives no time this check can read`,
      });
      continue;
    }
    const times = minutesIn(start, end, (date) => {
      const p = zoneParts(date.getTime(), zone);
      if (`${p.hour}:${p.minute}` !== `${hm[1]}:${hm[2]}`) return false;
      const weekday = (p.weekday ?? "").toLowerCase();
      if (interval === "daily") return weekday !== "saturday" && weekday !== "sunday";
      if (interval === "weekly") return weekday === day;
      return p.day === "01";
    });
    jobs.push({ check, times, effect: DEPENDABOT_EFFECT });
  }
  return jobs;
}

/** The off switches, read once: `on`, `off` or why it couldn't be read. */
async function readSwitch(ctx: Context, name: JobSwitch): Promise<{ on?: boolean; text: string }> {
  if (name === "auto-import") {
    const { mirror, error } = await readMirror(ctx);
    if (mirror === undefined) return { text: `auto-import unknown: ${error ?? "unreadable"}` };
    if (mirror === null) return { on: false, text: "auto-import: no mirror" };
    const on = mirror.autoImportDependencyUpdates === true;
    return { on, text: `auto-import is ${on ? "on" : "off"}` };
  }
  const reply = await ctx.read.gh(ctx.read.repoPath(`/actions/variables/${name}`));
  if (reply.status === 404) return { on: true, text: `${name} is not set, so it is on` };
  const value = asString(field(reply.body, "value"));
  if (reply.status !== 200 || value === undefined) {
    return { text: `${name} unknown: ${describeFailure(reply, name)}` };
  }
  return value === "off"
    ? { on: false, text: `${name} is off` }
    : { on: true, text: `${name} is ${value === "on" ? "on" : JSON.stringify(value)}` };
}

/**
 * The cutover window (SI-447): every scheduled job that fires inside it, from
 * this checkout's workflows, the Worker's crons for the target's environment
 * in `wrangler.toml` and Dependabot's schedule, each with its first time in
 * UTC and the operator's zone, what it can do (`WORKFLOW_EFFECTS`,
 * `WORKER_CRON_EFFECTS`) and its off switch. A job that can merge, push or
 * release with its switch on (or unread), or one this script doesn't know,
 * is a warn. Release Autopilot's Monday run, which cuts the weekly release,
 * gets a line of its own.
 */
async function checkCutoverWindow(ctx: Context): Promise<void> {
  const window = windowOf(ctx);
  const start = window.start;
  const end = start + window.hours * HOUR_MS;
  const zone = operatorZone(ctx);
  const hours = `${window.hours} ${window.hours === 1 ? "hour" : "hours"}`;
  const jobs: ScheduledJob[] = [];
  const workflows = workflowSchedules(ctx);

  for (const workflow of workflows) {
    const file = workflow.path.split("/").pop() ?? workflow.path;
    const check = `Scheduled: ${clip(workflow.name, 60)} (${file})`;
    const times = new Set<number>();
    const unread: string[] = [];
    for (const cron of workflow.crons) {
      const spec = parseCron(cron);
      if (!spec.ok) unread.push(spec.message);
      else for (const t of cronTimesIn(spec.value, start, end)) times.add(t);
    }
    jobs.push({
      check,
      times: [...times].sort((a, b) => a - b),
      effect: WORKFLOW_EFFECTS[workflow.path],
      ...(unread.length > 0 ? { unread: unread.join("; ") } : {}),
    });
  }

  const environment = ctx.target.production ? "production" : "staging";
  const toml = ctx.deps.readWorkingFile("wrangler.toml");
  const crons = toml === undefined ? undefined : workerCrons(toml, environment);
  if (!crons?.ok) {
    ctx.emit(
      "by hand",
      "Worker crons",
      `${crons ? crons.message : "this checkout has no wrangler.toml"}: check the ${environment} Worker's cron triggers for the window by hand`,
      WINDOW_SOURCE,
    );
  } else {
    for (const cron of crons.value) {
      const spec = parseCron(cron);
      const effect = WORKER_CRON_EFFECTS[cron]?.[environment];
      jobs.push({
        check: `Scheduled: Worker cron ${cron}`,
        times: spec.ok ? cronTimesIn(spec.value, start, end) : [],
        effect,
        ...(spec.ok ? {} : { unread: spec.message }),
      });
    }
  }
  jobs.push(...dependabotJobs(ctx, start, end));

  const listed = jobs.filter((job) => job.times.length > 0 || job.unread !== undefined);
  ctx.emit(
    "pass",
    "Cutover window",
    `${utcTime(start)} to ${utcTime(end)} (${hours}; ${localTime(start, zone)} to ${localTime(end, zone)} for you, ${zone}); ${listed.length} scheduled ${listed.length === 1 ? "job fires" : "jobs fire"} in it`,
    WINDOW_SOURCE,
  );

  const switches = new Map<JobSwitch, { on?: boolean; text: string }>();
  const switchState = async (name: JobSwitch) => {
    let state = switches.get(name);
    if (!state) {
      state = await readSwitch(ctx, name);
      switches.set(name, state);
    }
    return state;
  };

  for (const job of listed) {
    const first = job.times[0];
    const when =
      first === undefined
        ? (job.unread ?? "no time")
        : `${utcTime(first)} (${localTime(first, zone)}), ${job.times.length === 1 ? "once" : `${job.times.length} times`} in the window`;
    const effect = job.effect;
    if (!effect) {
      ctx.emit(
        "warn",
        job.check,
        `${when}: unknown effect: this script's table doesn't say what it does. Read it, and turn it off for the window if it can push, merge or release`,
        WINDOW_SOURCE,
      );
      continue;
    }
    const touchesMain = ["merge", "push", "release"].includes(effect.effect);
    const parts = [`${when}: ${effect.effect}: ${effect.what}`];
    let status: Status = "pass";
    if (effect.productionRepoOnly && !ctx.target.production) {
      parts.push(
        `its jobs run only in ${PRODUCTION_REPO}, so the scratch repository's copy does nothing`,
      );
    } else if (effect.switch) {
      const state = await switchState(effect.switch);
      parts.push(state.text);
      if (touchesMain && state.on !== false) {
        status = "warn";
        parts.push(
          effect.switch === "auto-import"
            ? "turn it off for the window"
            : "set it to off for the window (step 1 does)",
        );
      }
    } else if (touchesMain) {
      status = "warn";
      parts.push("it has no off switch: plan the window around it");
    }
    if (job.unread && first !== undefined) parts.push(job.unread);
    ctx.emit(status, job.check, parts.join("; "), WINDOW_SOURCE);
  }

  // The weekly release: Release Autopilot's first run of the week, on Monday.
  const autopilot = workflows.find(
    (workflow) => workflow.path === ".github/workflows/release-autopilot.yml",
  );
  if (autopilot) {
    const specs = autopilot.crons
      .map((cron) => parseCron(cron))
      .filter((spec): spec is { ok: true; value: CronSpec } => spec.ok)
      .map((spec) => spec.value);
    const runs = (from: number, to: number) =>
      minutesIn(from, to, (date) => specs.some((spec) => cronMatches(spec, date)));
    const monday = runs(start, end).find((t) => new Date(t).getUTCDay() === 1);
    if (monday === undefined) {
      const next = runs(end, end + 8 * 24 * HOUR_MS).find((t) => new Date(t).getUTCDay() === 1);
      ctx.emit(
        "pass",
        "Weekly release day",
        `no Monday run of Release Autopilot in the window${next === undefined ? "" : `; the next is ${utcTime(next)} (${localTime(next, zone)})`}`,
        WINDOW_SOURCE,
      );
    } else {
      const when = `${WEEKDAYS[new Date(monday).getUTCDay()]} ${utcTime(monday)} (${localTime(monday, zone)})`;
      if (!ctx.target.production) {
        ctx.emit(
          "pass",
          "Weekly release day",
          `${when} is in the window, the run that cuts the weekly release; it runs only in ${PRODUCTION_REPO}`,
          WINDOW_SOURCE,
        );
      } else {
        const state = await switchState("RELEASE_AUTOPILOT");
        ctx.emit(
          state.on === false ? "pass" : "warn",
          "Weekly release day",
          `${when} is in the window, the run that cuts the weekly release; ${state.text}${state.on === false ? "" : ": set it to off for the window (step 1 does), or move the window"}`,
          WINDOW_SOURCE,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The operator's token and the release token's lifetime (SI-448)
// ---------------------------------------------------------------------------

/** How long after the window's end the operator's token must still work. */
export const OPERATOR_TOKEN_MARGIN_HOURS = 24;
/** The days after step 7 that every merge goes through Stratum (SI-167). */
export const AFTER_SWITCH_DAYS = 30;

function dateOnly(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * The operator's token (SI-448), from `GET /api/users/me`'s `credential`
 * (the calling credential's kind, scope and expiry, never its secret) and
 * the project's approvers route, which only the project's admins can read: a
 * person's API token or legacy key, `read_write`, admin on the project, and
 * good for `OPERATOR_TOKEN_MARGIN_HOURS` past the window's end.
 */
async function checkOperatorToken(ctx: Context, me: Reply): Promise<void> {
  const check = "Operator token";
  const source = "Set up the shell";
  const body = asObject(me.body);
  if (me.status !== 200 || !body) {
    ctx.emit("fail", check, describeFailure(me, "the token's own details"), source);
    return;
  }
  const window = windowOf(ctx);
  const windowEnd = window.start + window.hours * HOUR_MS;
  const missing: string[] = [];
  const unknown: string[] = [];
  const credential = asObject(body.credential);
  const username = asString(body.username);
  if (body.actingAs !== "user") {
    const agent = asString(field(body.agent, "name"));
    missing.push(
      `it is an agent's credential${agent ? ` (${clip(agent, 40)})` : ""}, not a person's: use your own API token`,
    );
  } else if (!credential) {
    unknown.push(
      "the instance doesn't report the token's kind, scope or expiry (GET /api/users/me has no credential, so it predates SI-448): check them on the token's settings page",
    );
  } else if (credential.kind === "oauth_grant" || credential.kind === "session") {
    missing.push(
      `it is ${credential.kind === "oauth_grant" ? "an OAuth grant" : "a browser session"}, not a personal API token: the merge freeze takes a personal token`,
    );
  } else if (credential.kind !== "api_token" && credential.kind !== "legacy_key") {
    missing.push(
      `it is a ${clip(String(credential.kind), 30)} credential, not a personal API token`,
    );
  }
  if (credential && credential.scope !== "read_write" && body.actingAs === "user") {
    missing.push(
      `scope ${clip(String(credential.scope ?? "unknown"), 20)}, not read_write: steps 1, 2, 5 and 7 write`,
    );
  }
  const approvers = await ctx.read.stratum("/approvers");
  if (approvers.status === 403 || approvers.status === 404) {
    missing.push(`no admin on ${ctx.target.project}: steps 1, 5 and 7 need a project admin`);
  } else if (approvers.status === 401) {
    missing.push(
      `no admin on ${ctx.target.project}: the instance answers 401 for its admins' route`,
    );
  } else if (approvers.status !== 200) {
    unknown.push(`${describeFailure(approvers, "whether it is an admin of the project")}`);
  }
  let expiry = "";
  if (credential && body.actingAs === "user") {
    const expiresAt = credential.expiresAt;
    if (expiresAt === null) expiry = "never expires";
    else if (typeof expiresAt === "string" && !Number.isNaN(Date.parse(expiresAt))) {
      const at = Date.parse(expiresAt);
      if (at <= windowEnd) {
        missing.push(
          `expires ${utcTime(at)}, before the window ends at ${utcTime(windowEnd)}: make a new one`,
        );
      } else if (at - windowEnd <= OPERATOR_TOKEN_MARGIN_HOURS * HOUR_MS) {
        missing.push(
          `expires ${utcTime(at)}, not more than ${OPERATOR_TOKEN_MARGIN_HOURS} hours after the window ends at ${utcTime(windowEnd)}: make one that lasts past the day`,
        );
      } else {
        const days = Math.floor((at - windowEnd) / (24 * HOUR_MS));
        expiry = `expires ${utcTime(at)}, ${days} ${days === 1 ? "day" : "days"} after the window ends`;
      }
    } else if (credential.kind !== "oauth_grant") {
      unknown.push(
        "the instance doesn't say when it expires: check it on the token's settings page",
      );
    }
  }
  if (missing.length > 0) {
    ctx.emit("fail", check, missing.join("; "), source);
    return;
  }
  if (unknown.length > 0) {
    ctx.emit("by hand", check, unknown.join("; "), source);
    return;
  }
  const kind = credential?.kind === "legacy_key" ? "legacy account key" : "personal API token";
  ctx.emit(
    "pass",
    check,
    `${username ? `@${clip(username, 40)}'s ` : ""}${kind}, read_write, admin on ${ctx.target.project}, ${expiry}`,
    source,
  );
}

/**
 * The release token's lifetime (SI-448): the maximum token lifetime of the
 * org that owns the project (SI-403), from `GET /api/orgs/:slug/security`.
 * Under `AFTER_SWITCH_DAYS`, a `STRATUM_API_TOKEN` made on cutover day expires
 * inside the 30 days and releases stop, so this warns with the date to renew
 * it by. A personal project has no org, so no limit.
 */
async function checkReleaseTokenLifetime(ctx: Context, me: Reply): Promise<void> {
  const check = "Release token lifetime";
  const source = "Releases";
  const slug = ctx.target.namespace.slice(1);
  const username = asString(field(me.body, "username"));
  const orgs = asArray(field(me.body, "orgs")).map((org) => asString(field(org, "slug")));
  if (username !== undefined && username.toLowerCase() === slug && !orgs.includes(slug)) {
    ctx.emit(
      "pass",
      check,
      `${ctx.target.project} is a personal project: no org's maximum token lifetime applies to STRATUM_API_TOKEN`,
      source,
    );
    return;
  }
  const reply = await stratumGet(ctx.deps, ctx.target, `/api/orgs/${slug}/security`);
  const policy = asObject(reply.body);
  if (reply.status !== 200 || !policy || !("maxTokenLifetimeDays" in policy)) {
    ctx.emit(
      "by hand",
      check,
      `${describeFailure(reply, `@${slug}'s security settings`)}; check the org's maximum token lifetime on its security settings page: under ${AFTER_SWITCH_DAYS} days, STRATUM_API_TOKEN expires inside the ${AFTER_SWITCH_DAYS} days after step 7`,
      source,
    );
    return;
  }
  const days = policy.maxTokenLifetimeDays;
  if (days === null) {
    ctx.emit(
      "pass",
      check,
      `@${slug} sets no maximum token lifetime: STRATUM_API_TOKEN can outlast the ${AFTER_SWITCH_DAYS} days after step 7`,
      source,
    );
    return;
  }
  if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) {
    ctx.emit(
      "by hand",
      check,
      `@${slug}'s maximum token lifetime reads ${clip(JSON.stringify(days), 40)}; check it on its security settings page`,
      source,
    );
    return;
  }
  if (days >= AFTER_SWITCH_DAYS) {
    ctx.emit(
      "pass",
      check,
      `@${slug}'s maximum token lifetime is ${days} days: a STRATUM_API_TOKEN made on cutover day lasts the ${AFTER_SWITCH_DAYS} days after step 7`,
      source,
    );
    return;
  }
  const cutoverDay = windowOf(ctx).start;
  const renewBy = dateOnly(cutoverDay + days * 24 * HOUR_MS);
  ctx.emit(
    "warn",
    check,
    `@${slug}'s maximum token lifetime is ${days} days: a STRATUM_API_TOKEN made on cutover day (${dateOnly(cutoverDay)}) expires by ${renewBy}, inside the ${AFTER_SWITCH_DAYS} days after step 7. Renew it by ${renewBy}, and every ${days} days after, and add the date to SI-167's tracking: see the runbook's Releases section`,
    source,
  );
}

/** The two token lines, from one read of the token's own details. */
async function checkTokens(ctx: Context): Promise<void> {
  const me = await stratumGet(ctx.deps, ctx.target, "/api/users/me");
  await checkOperatorToken(ctx, me);
  await checkReleaseTokenLifetime(ctx, me);
}

// ---------------------------------------------------------------------------
// rolled-back: the whole cutover's rollback is complete (SI-446)
// ---------------------------------------------------------------------------

const ROLLBACK = "Rolling back the whole cutover";

/** Where step 1 saves each file, as the runbook writes the command. */
const SAVED_BY: Record<SavedFile, string> = {
  [PROTECT_MAIN_BEFORE]: `gh api "repos/$REPO/rulesets/$RULESET_ID" > ${PROTECT_MAIN_BEFORE}`,
  [REPO_VARIABLES_BEFORE]: `gh variable list -R "$REPO" > ${REPO_VARIABLES_BEFORE}`,
};

/** One of step 1's saved files, or the line saying it isn't there and where it comes from. */
function savedFile(ctx: Context, name: SavedFile): { text?: string; missing?: string } {
  const text = ctx.deps.readSavedFile?.(name);
  if (text !== undefined) return { text };
  return {
    missing: `${name} is not in ${ctx.deps.savedDir ?? "the current directory"}. Step 1, item 3 saves it in the directory it ran in (${SAVED_BY[name]}): run this from there, or pass --saved-dir`,
  };
}

/** JSON with every object's keys sorted, so two equal values print the same. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    const object = asObject(v);
    if (!object) return v === undefined ? null : v;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, sort(object[key])]),
    );
  };
  return JSON.stringify(sort(value)) ?? "null";
}

/** The ruleset fields step 1's rollback puts back from `PROTECT_MAIN_BEFORE`. */
const RULESET_FIELDS = ["name", "target", "enforcement", "conditions", "rules", "bypass_actors"];

/**
 * How a ruleset on GitHub differs from the saved one, field by field, in the
 * fields step 1's rollback sends back. Rules compare as a set, by their whole
 * JSON. `unseen` names a bypass list either side lacks: GitHub leaves it out
 * of a ruleset the caller can't edit.
 */
export function rulesetDifferences(
  saved: Record<string, unknown>,
  live: Record<string, unknown>,
): { differences: string[]; unseen: string[] } {
  const differences: string[] = [];
  const unseen: string[] = [];
  for (const key of RULESET_FIELDS) {
    if (key === "bypass_actors" && (!Array.isArray(saved[key]) || !Array.isArray(live[key]))) {
      unseen.push(
        `${Array.isArray(saved[key]) ? "GitHub's reply" : `${PROTECT_MAIN_BEFORE}`} has no bypass_actors list, which GitHub leaves out when the gh sign-in can't edit the ruleset; compare the bypass list on the ruleset's settings page`,
      );
      continue;
    }
    if (key === "rules") {
      const savedRules = asArray(saved.rules).map(canonical);
      const liveRules = asArray(live.rules).map(canonical);
      const type = (rule: string) => String(field(JSON.parse(rule), "type") ?? "?");
      const added = liveRules.filter((rule) => !savedRules.includes(rule)).map(type);
      const gone = savedRules.filter((rule) => !liveRules.includes(rule)).map(type);
      const parts = [
        ...(added.length > 0 ? [`on GitHub but not saved: ${added.join(", ")}`] : []),
        ...(gone.length > 0 ? [`saved but not on GitHub: ${gone.join(", ")}`] : []),
      ];
      if (parts.length > 0) differences.push(`rules: ${parts.join("; ")}`);
      continue;
    }
    const before = canonical(saved[key]);
    const now = canonical(live[key]);
    if (before !== now) {
      differences.push(`${key}: saved ${clip(before, 200)}, on GitHub ${clip(now, 200)}`);
    }
  }
  return { differences, unseen };
}

/** A GitHub variable name; GitHub keeps them upper case and compares them so. */
const VARIABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `gh variable list -R "$REPO" > repo-variables-before.txt`: written to a
 * file, gh prints one variable a line, name, value and update time separated
 * by tabs. `unreadable` holds the line numbers that aren't that (the table gh
 * prints to a terminal, say), so they fail rather than read as "not set".
 */
export function parseVariableList(text: string): {
  variables: Map<string, string>;
  unreadable: number[];
} {
  const variables = new Map<string, string>();
  const unreadable: number[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") return;
    const cells = line.split("\t");
    const name = cells[0]?.trim() ?? "";
    if (cells.length < 2 || !VARIABLE_NAME_RE.test(name)) {
      unreadable.push(index + 1);
      return;
    }
    variables.set(name.toUpperCase(), cells[1] as string);
  });
  return { variables, unreadable };
}

async function checkMirrorRolledBack(ctx: Context): Promise<void> {
  const { mirror, error } = await readMirror(ctx);
  if (mirror === undefined) {
    ctx.emit("fail", "Push mirror disabled", error ?? "unreadable", "Step 5 Rollback");
    return;
  }
  if (mirror === null) {
    ctx.emit("pass", "Push mirror disabled", "no mirror configured: layer mode", "Step 5 Rollback");
    ctx.emit(
      "by hand",
      "Mirror's last push",
      "no mirror, so no last push to compare: check that GitHub's main has every merge made in Stratum",
      "Step 5 Rollback",
    );
    return;
  }
  ctx.emit(
    mirror.enabled === true ? "fail" : "pass",
    "Push mirror disabled",
    mirror.enabled === true
      ? "still enabled, so the project is still in forge mode: step 5's rollback disables it"
      : "disabled, the project is back in layer mode",
    "Step 5 Rollback",
  );
  const stratum = await ctx.read.stratumMain();
  const pushed = asString(mirror.lastPushedSha);
  if (!stratum.oid) {
    ctx.emit("fail", "Mirror's last push", stratum.error ?? "unreadable", "Step 5 Rollback");
    return;
  }
  if (pushed === stratum.oid) {
    ctx.emit(
      "pass",
      "Mirror's last push",
      `${pushed}, Stratum's main: every merge made in Stratum reached GitHub`,
      "Step 5 Rollback",
    );
    return;
  }
  // GitHub can merge again once rolled back, and its merges sync into Stratum's
  // main while the disabled mirror's last push stays put. What matters is that
  // GitHub's main holds every commit on Stratum's main.
  const reply = await ctx.read.gh(ctx.read.repoPath(`/compare/${stratum.oid}...main`));
  const status = asString(field(reply.body, "status"));
  if (reply.status === 200 && (status === "identical" || status === "ahead")) {
    ctx.emit(
      "pass",
      "Mirror's last push",
      `GitHub's main contains Stratum's main ${short(stratum.oid)} (lastPushedSha ${short(pushed)}, from before GitHub merged again)`,
      "Step 5 Rollback",
    );
  } else if (reply.status === 200 || reply.status === 404) {
    ctx.emit(
      "fail",
      "Mirror's last push",
      `GitHub's main lacks commits on Stratum's main ${short(stratum.oid)}${status ? ` (${status})` : ""}: push them before GitHub merges again`,
      "Step 5 Rollback",
    );
  } else {
    ctx.emit(
      "by hand",
      "Mirror's last push",
      `lastPushedSha ${short(pushed)}, Stratum main ${short(stratum.oid)}, and ${describeFailure(reply, "the comparison with GitHub's main")}: check that GitHub's main has every merge made in Stratum`,
      "Step 5 Rollback",
    );
  }
}

async function checkProtectMainRolledBack(ctx: Context): Promise<void> {
  const check = `Protect Main matches ${PROTECT_MAIN_BEFORE}`;
  const source = "Step 1 Rollback";
  const { text, missing } = savedFile(ctx, PROTECT_MAIN_BEFORE);
  if (text === undefined) {
    ctx.emit("fail", check, missing ?? "missing", source);
    return;
  }
  let saved: Record<string, unknown> | undefined;
  try {
    saved = asObject(JSON.parse(text));
  } catch {
    saved = undefined;
  }
  if (!saved || !Array.isArray(saved.rules)) {
    ctx.emit(
      "fail",
      check,
      `${PROTECT_MAIN_BEFORE} is not a ruleset in JSON (GitHub's answer for Protect Main, with its rules): save it again only from a ruleset you know is the one before the cutover`,
      source,
    );
    return;
  }
  const { ruleset, id, error } = await ctx.read.protectMain();
  if (!ruleset) {
    ctx.emit("fail", check, error ?? "missing", source);
    return;
  }
  const { differences, unseen } = rulesetDifferences(saved, ruleset);
  const savedId = saved.id;
  const idNote =
    typeof savedId === "number" && savedId !== id
      ? `; the saved ruleset was id ${savedId}, GitHub's Protect Main is id ${id}`
      : "";
  if (differences.length > 0) {
    ctx.emit("fail", check, `${differences.join("; ")}${idNote}`, source);
  } else if (unseen.length > 0) {
    ctx.emit("by hand", check, `the rest matches; ${unseen.join("; ")}${idNote}`, source);
  } else {
    ctx.emit(
      "pass",
      check,
      `name, target, enforcement, conditions, rules and bypass list as saved${idNote}`,
      source,
    );
  }
}

const VARIABLE_PAGES = 17;

/** Every repository variable, name (upper case) to value, read page by page. */
async function readVariables(
  ctx: Context,
): Promise<{ variables?: Map<string, string>; error?: string }> {
  const variables = new Map<string, string>();
  // GitHub lists at most 30 a page, and a repository holds at most 500: 17 pages.
  let complete = false;
  for (let page = 1; page <= VARIABLE_PAGES; page++) {
    const reply = await ctx.read.gh(
      ctx.read.repoPath(`/actions/variables?per_page=30&page=${page}`),
    );
    if (reply.status !== 200) {
      return { error: describeFailure(reply, "the repository's variables") };
    }
    const list = asArray(field(reply.body, "variables"));
    for (const variable of list) {
      const name = asString(field(variable, "name"));
      const value = asString(field(variable, "value"));
      if (name !== undefined && value !== undefined) variables.set(name.toUpperCase(), value);
    }
    const total = field(reply.body, "total_count");
    if (list.length < 30 || (typeof total === "number" && variables.size >= total)) {
      complete = true;
      break;
    }
  }
  if (!complete) {
    return {
      error: `GitHub still had variables after ${VARIABLE_PAGES} pages of 30, more than a repository can hold: compare them by hand`,
    };
  }
  return { variables };
}

/** One variable, now and as saved, in words. */
function variableDifference(
  name: string,
  now: string | undefined,
  before: string | undefined,
): string | undefined {
  if (now === before) return undefined;
  if (now === undefined) return `${name} not set, saved ${JSON.stringify(before)}`;
  if (before === undefined) return `${name} ${JSON.stringify(now)}, not set before`;
  return `${name} ${JSON.stringify(now)}, saved ${JSON.stringify(before)}`;
}

async function checkVariablesRolledBack(ctx: Context): Promise<void> {
  const source = "Step 1 Rollback";
  const { text, missing } = savedFile(ctx, REPO_VARIABLES_BEFORE);
  if (text === undefined) {
    ctx.emit("fail", "Repository variables", missing ?? "missing", source);
    return;
  }
  const saved = parseVariableList(text);
  if (saved.unreadable.length > 0) {
    ctx.emit(
      "fail",
      "Repository variables",
      `${REPO_VARIABLES_BEFORE} ${saved.unreadable.length === 1 ? "line" : "lines"} ${saved.unreadable.slice(0, 5).join(", ")} ${saved.unreadable.length === 1 ? "has" : "have"} no tab between name and value, so it is not what ${SAVED_BY[REPO_VARIABLES_BEFORE]} writes: read the values from it by hand`,
      source,
    );
    return;
  }
  const { variables, error } = await readVariables(ctx);
  if (!variables) {
    ctx.emit("fail", "Repository variables", error ?? "unreadable", source);
    return;
  }
  const named = ["RELEASE_AUTOPILOT", "WORKSHOP"];
  for (const name of named) {
    const now = variables.get(name);
    const before = saved.variables.get(name);
    const check = `Variable ${name}`;
    if (now === before) {
      ctx.emit(
        "pass",
        check,
        now === undefined ? "not set, as before" : `${JSON.stringify(now)}, as saved`,
        source,
      );
    } else if (before === undefined) {
      ctx.emit(
        "fail",
        check,
        `${JSON.stringify(now)}, not set before: gh variable delete ${name} -R "$REPO"`,
        source,
      );
    } else {
      ctx.emit(
        "fail",
        check,
        `${now === undefined ? "not set" : JSON.stringify(now)}, saved ${JSON.stringify(before)}: gh variable set ${name} --body VALUE -R "$REPO" with the saved value`,
        source,
      );
    }
  }
  const others = [...new Set([...variables.keys(), ...saved.variables.keys()])]
    .filter((name) => !named.includes(name))
    .sort();
  const differ = others
    .map((name) => variableDifference(name, variables.get(name), saved.variables.get(name)))
    .filter((line): line is string => line !== undefined);
  ctx.emit(
    differ.length === 0 ? "pass" : "fail",
    "Other repository variables",
    differ.length === 0
      ? `${others.length} more, each as saved`
      : differ.map((line) => clip(line, 120)).join("; "),
    source,
  );
}

async function checkSyncRolledBack(ctx: Context): Promise<void> {
  const source = "Step 5 Rollback";
  const reply = await ctx.read.stratum("/sync/status");
  const status = asObject(reply.body);
  if (reply.status !== 200 || !status) {
    ctx.emit("fail", "Sync hasUpdates", describeFailure(reply, "the sync status"), source);
    return;
  }
  if (status.hasUpdates === false) {
    ctx.emit("pass", "Sync hasUpdates", "false: GitHub has nothing Stratum lacks", source);
    return;
  }
  const latest = asString(status.latestCommit);
  if (status.hasUpdates === true && status.commitsBehind === 1 && latest !== undefined) {
    const stratum = await ctx.read.stratumMain();
    if (stratum.oid === latest) {
      ctx.emit(
        "to do",
        "Sync hasUpdates",
        `true once, for Stratum's own main ${short(latest)}, as expected after merges in Stratum (gap 16): sync again, with step 2's command, until it answers false, then run this again`,
        source,
      );
      return;
    }
  }
  const behind =
    typeof status.commitsBehind === "number" ? `, ${status.commitsBehind} commits behind` : "";
  ctx.emit(
    "fail",
    "Sync hasUpdates",
    status.hasUpdates === true
      ? `true${behind}, latest ${short(latest)}; GitHub has commits Stratum lacks: sync until it answers false and find out where they came from`
      : `${JSON.stringify(status.hasUpdates ?? null)}: no sync answer yet; sync with step 2's command until it answers false`,
    source,
  );
}

async function checkExternalChanges(ctx: Context): Promise<void> {
  const source = "Step 5 Rollback";
  const reply = await ctx.read.stratum("/changes?status=external&limit=500");
  const changes = field(reply.body, "changes");
  if (reply.status !== 200 || !Array.isArray(changes)) {
    ctx.emit("fail", "External changes", describeFailure(reply, "external changes"), source);
    return;
  }
  const ids = changes.map((change) => asString(field(change, "id")) ?? "?");
  ctx.emit(
    ids.length === 0 ? "pass" : "fail",
    "External changes",
    ids.length === 0
      ? "none open"
      : `${ids.slice(0, 20).join(", ")} still open: reject each on its change page (its pull request stays open on GitHub)`,
    source,
  );
}

/**
 * `rolled-back` (SI-446): the end of "Rolling back the whole cutover". The
 * project is back in layer mode and GitHub can merge again: the mirror is off
 * after pushing Stratum's main, the freeze is lifted, Protect Main and the
 * repository variables are as step 1 saved them, the force-push ruleset is as
 * step 4's rollback leaves it, the workflows are active, the sync finds
 * nothing new and no external change is left open.
 */
async function rolledBack(ctx: Context): Promise<void> {
  await checkMirrorRolledBack(ctx);
  await checkFreeze(ctx, false, "Step 1 Rollback");
  await checkProtectMainRolledBack(ctx);
  await checkForcePushRuleset(
    ctx,
    `not found: step 4's rollback leaves it in place. Create it with an empty bypass list, as ${STEP_4_DOC}, item 2 says`,
    "Step 4 Rollback",
    true,
  );
  await checkVariablesRolledBack(ctx);
  await checkWorkflowState(ctx, "CI - Main Branch", "active", ROLLBACK);
  await checkWorkflowState(ctx, "Release Autopilot", "active", ROLLBACK);
  await checkSyncRolledBack(ctx);
  await checkExternalChanges(ctx);
}

const STEPS: Record<Point, (ctx: Context) => Promise<void>> = {
  preflight,
  "step-0": step0,
  "step-1": step1,
  "step-2": step2,
  "step-3": step3,
  "step-4": step4,
  "step-5": step5,
  "step-6": step6,
  "step-7": step7,
  "rolled-back": rolledBack,
};

/** Run the read-only checks for one point of the runbook. */
export async function runChecks(
  point: Point,
  target: Target,
  deps: CheckDeps,
): Promise<CheckReport> {
  const results: CheckResult[] = [];
  const notes: string[] = [];
  const emit: Emit = (status, check, detail, source) => {
    results.push({ status, check, detail, source });
  };
  const ctx: Context = { read: new Reader(deps, target), target, deps, emit, notes };
  try {
    await STEPS[point](ctx);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    emit("fail", "Check run", `stopped early: ${clip(reason)}`, point);
  }
  return { results, notes };
}

/**
 * The preflight's GitHub App installation check alone (`checkAppInstallation`),
 * for `cutover:dry-run-prepare` (SI-444): the same reads and the same verdict,
 * `pass` once App `appId` is installed on the target's repository with the
 * permissions and events the runbook asks for. Read-only.
 */
export async function checkAppInstalled(
  target: Target,
  deps: CheckDeps,
  appId: number,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const emit: Emit = (status, check, detail, source) => {
    results.push({ status, check, detail, source });
  };
  const ctx: Context = { read: new Reader(deps, target), target, deps, emit, notes: [] };
  await checkAppInstallation(ctx, appId);
  return results;
}
