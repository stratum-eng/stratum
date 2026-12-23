/**
 * The rules behind `npm run cutover:dry-run-prepare` (SI-444): one command that
 * prepares the forge mode cutover's dry run on staging
 * (docs/developer/forge-mode-cutover.md, "Dry run on staging") and names its
 * scratch repository and staging project, so nobody edits the placeholders by
 * hand.
 *
 * 1. With the person's own `gh` sign-in: creates the scratch repository,
 *    private, when it is missing, and pushes a copy of production's `main` to
 *    it (a fast-forward, never forced; production is only read). An existing
 *    repository whose `main` is neither production's `main` nor an ancestor of
 *    it stops the command, unless it is the setup's own policy commit on top of
 *    one (an earlier run).
 * 2. Checks that the staging App is installed on it, with `cutover:check`
 *    preflight's own installation check (`checkAppInstalled`). If not, it
 *    prints the step and waits for Enter, then checks again.
 * 3. Runs `cutover:dry-run-setup`'s apply path in-process (`runSetup`).
 * 4. Sends the staging import with the person's Stratum token and waits for it
 *    to finish, printing its status; a failed import stops it.
 * 5. Writes the names to `ops/cutover-staging.local.json` (gitignored), which
 *    the dry run reads in place of `ops/cutover-staging.json`, under the same
 *    rules (`parseStagingConfig`, `resolveStagingTarget`).
 * 6. Prints the one-line change to the committed file (runbook gap 13).
 *
 * `--plan` prints every call and GitHub action and makes none. Before any
 * call it refuses `stratum-eng/stratum`, production's URL and project, and the
 * placeholders; production's App id is known only from production's Protect
 * Main, so it is refused after that read and before anything else.
 *
 * The token comes from `--token-file` or `STRATUM_TOKEN` (`readToken`), goes in
 * the Authorization header only, never follows a redirect, and is redacted from
 * everything printed. `gh` and `git` are spawned by the runner with argument
 * arrays, no shell; `git` signs in through `gh auth git-credential`.
 *
 * No I/O of its own, so tests/cutover-dry-run-prepare.test.ts drives it with
 * fakes. The runner is scripts/cutover-dry-run-prepare-run.ts.
 */
import {
  type CheckDeps,
  type CheckResult,
  checkAppInstalled,
  describeFailure,
  type GhRun,
  ghGet,
  type Parsed,
  PRODUCTION_REPO,
  PRODUCTION_URL,
  projectPath,
  type Reply,
  readToken,
  redact,
  replyFromResponse,
  STAGING_URL,
  sameName,
  type Target,
  TOKEN_OPTIONS,
  type TokenFileSystem,
} from "./cutover-check";
import {
  CONFIG_PATH,
  LOCAL_CONFIG_PATH,
  parseStagingConfig,
  resolveStagingTarget,
} from "./cutover-dry-run";
import {
  POLICY_COMMIT_MESSAGE,
  readProductionAppId,
  resolveSetupTarget,
  runSetup,
  type SetupDeps,
  type SetupReport,
  type SetupTarget,
  setupExitCode,
} from "./cutover-dry-run-setup";

export const PREPARE_USAGE = `usage: npm run cutover:dry-run-prepare -- --scratch-repo OWNER/NAME --project @namespace/slug --staging-app-id N [--plan] [--token-file PATH]

Makes the scratch repository (private) with a copy of production's main, checks
the staging App is installed on it, runs cutover:dry-run-setup's apply path,
imports it into staging as the project and writes both names to
${LOCAL_CONFIG_PATH}. GitHub is written with your own gh sign-in; the Stratum
token is read from --token-file PATH or STRATUM_TOKEN, never from an argument.
--plan prints every call and GitHub action and makes none.`;

const SOURCE = "Dry run on staging";
export const IMPORT_TRIES = 90;
export const IMPORT_WAIT_MS = 10_000;
/** The ref the production copy is fetched into, in a temporary bare repository. */
const COPY_REF = "refs/heads/production-main";
/** git signs in to github.com with the person's gh sign-in, and nothing else. */
const GIT_CREDENTIAL = [
  "-c",
  "credential.helper=",
  "-c",
  "credential.helper=!gh auth git-credential",
];
const SHA_RE = /^[0-9a-f]{40}$/;

// ---------------------------------------------------------------------------
// Arguments and the target
// ---------------------------------------------------------------------------

export interface PrepareOptions {
  scratchRepo: string;
  project: string;
  stagingAppId: number;
  stratumUrl: string;
  plan: boolean;
  tokenFile?: string;
}

const VALUE_OPTIONS = new Set([
  "scratch-repo",
  "project",
  "staging-app-id",
  "stratum-url",
  "token-file",
]);
const APP_ID_RE = /^[1-9][0-9]{0,11}$/;

/** Parse the command line. Never echoes a value it refuses, in case it is a token. */
export function parsePrepareArgs(argv: readonly string[]): Parsed<PrepareOptions> {
  const values = new Map<string, string>();
  let plan = false;
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) return { ok: false, message: "unexpected argument" };
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (TOKEN_OPTIONS.has(name)) {
      return {
        ok: false,
        message: `--${name} is not accepted: a token never goes on the command line. Use --token-file PATH or the STRATUM_TOKEN environment variable.`,
      };
    }
    if (name === "production") {
      return { ok: false, message: "--production is not accepted: the dry run is staging only" };
    }
    if (name === "plan") {
      if (eq !== -1) return { ok: false, message: "--plan takes no value" };
      plan = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(name)) return { ok: false, message: `unknown option --${name}` };
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value === "" || value.startsWith("--")) {
      return { ok: false, message: `--${name} needs a value` };
    }
    if (values.has(name)) return { ok: false, message: `--${name} given twice` };
    values.set(name, value);
  }
  const scratchRepo = values.get("scratch-repo");
  const project = values.get("project");
  const appId = values.get("staging-app-id");
  if (scratchRepo === undefined || project === undefined || appId === undefined) {
    return {
      ok: false,
      message: "--scratch-repo, --project and --staging-app-id are all required",
    };
  }
  const stagingAppId = Number(appId);
  if (!APP_ID_RE.test(appId) || !Number.isSafeInteger(stagingAppId)) {
    return { ok: false, message: "--staging-app-id must be the App's numeric id" };
  }
  const options: PrepareOptions = {
    scratchRepo,
    project,
    stagingAppId,
    stratumUrl: values.get("stratum-url") ?? STAGING_URL,
    plan,
  };
  const tokenFile = values.get("token-file");
  if (tokenFile !== undefined) options.tokenFile = tokenFile;
  return { ok: true, value: options };
}

export interface PrepareTarget {
  /** For the setup's apply path. */
  setup: SetupTarget & { project: string };
  /** For the installation check and the Stratum calls. */
  check: Target;
}

/**
 * The guards that need no call: the setup's (never production's repository,
 * URL or project, never a placeholder, staging's URL only), then the dry run's
 * own staging guard on the names it will write.
 */
export function resolvePrepareTarget(options: PrepareOptions): Parsed<PrepareTarget> {
  const stratumUrl = options.stratumUrl.replace(/\/+$/, "");
  if (sameName(stratumUrl, PRODUCTION_URL)) {
    return {
      ok: false,
      message: `${PRODUCTION_URL} is production. The dry run imports into staging, ${STAGING_URL}.`,
    };
  }
  const setup = resolveSetupTarget({
    scratchRepo: options.scratchRepo,
    project: options.project,
    stagingAppId: options.stagingAppId,
    stratumUrl,
    apply: true,
  });
  if (!setup.ok) return setup;
  const project = setup.value.project;
  if (project === undefined) return { ok: false, message: "--project is required" };
  const check = resolveStagingTarget(
    { stratumUrl: setup.value.stratumUrl, project, repo: setup.value.repo },
    "--stratum-url, --project and --scratch-repo",
  );
  if (!check.ok) return check;
  return { ok: true, value: { setup: { ...setup.value, project }, check: check.value } };
}

/** The names file the command writes: names only, as the dry run reads it. */
export function localConfigText(target: PrepareTarget): string {
  return `${JSON.stringify(
    {
      note: `Written by npm run cutover:dry-run-prepare (SI-444). Read by npm run cutover:dry-run, cutover:dry-run-setup and the dry run's checks in place of ${CONFIG_PATH}. Names only: never put a token here. Kept out of git.`,
      stratumUrl: target.check.stratumUrl,
      project: target.check.project,
      repo: target.check.repo,
    },
    null,
    2,
  )}\n`;
}

// ---------------------------------------------------------------------------
// I/O, injected
// ---------------------------------------------------------------------------

export interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

export interface PrepareIo {
  env: Readonly<Record<string, string | undefined>>;
  tokenFs: TokenFileSystem;
  /** A file of this working tree, by repository-relative path, or undefined if absent. */
  readWorkingFile: (path: string) => string | undefined;
  listWorkflowFiles: () => string[];
  /** Writes `ops/cutover-staging.local.json`. */
  writeLocalConfig: (text: string) => void;
  /** Runs `gh` with these arguments, no shell, `input` on its stdin. */
  gh: (args: readonly string[], input?: string) => GhRun;
  /** Runs `git` with these arguments, no shell. */
  git: (args: readonly string[]) => GitRun;
  makeTempDir: () => string;
  removeTempDir: (dir: string) => void;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Prints the question and resolves with the line typed, or null at end of input. */
  prompt: (question: string) => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  print: (text: string) => void;
  error: (text: string) => void;
  /** The setup's run; `runSetup` unless a test stands in for it. */
  runSetup?: (target: SetupTarget, deps: SetupDeps, apply: boolean) => SetupReport;
}

interface Ctx {
  io: PrepareIo;
  target: PrepareTarget;
  token: string;
  out: (text: string) => void;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function line(status: string, step: string, detail: string): string {
  return `${`[${status}]`.padEnd(11)}${step}: ${detail} (runbook: ${SOURCE})`;
}

function firstLines(text: string, count = 3): string {
  return (
    text
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .slice(0, count)
      .join(" / ") || "no output"
  );
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

function planLines(target: PrepareTarget): string[] {
  const { setup, check } = target;
  const repo = setup.repo;
  const scratchUrl = `https://github.com/${repo}.git`;
  const prodUrl = `https://github.com/${PRODUCTION_REPO}.git`;
  const api = `${check.stratumUrl}${projectPath(check, "")}`;
  return [
    `Cutover dry-run prepare (plan: nothing is sent) for ${repo} and ${check.project} at ${check.stratumUrl}, staging App ${setup.stagingAppId}`,
    "",
    "1. Scratch repository, with your gh sign-in (production is only read):",
    `  gh api -i repos/${PRODUCTION_REPO}/rulesets?per_page=100, then its Protect Main: production's App id, which ${setup.stagingAppId} must not be`,
    `  gh api -i repos/${PRODUCTION_REPO}/commits/main`,
    `  gh api -i repos/${repo}`,
    `  if it is missing: gh repo create ${repo} --private`,
    `  gh api -i repos/${repo}/commits/main; unless main is production's, compare it: gh api -i repos/${PRODUCTION_REPO}/compare/<scratch main>...<production main>`,
    "  a main that is neither production's nor an ancestor of it stops here",
    "  if main is empty or behind, in a temporary bare repository (git signs in with gh auth git-credential):",
    `    git fetch --no-tags ${prodUrl} +refs/heads/main:${COPY_REF}`,
    `    git push ${scratchUrl} <production main>:refs/heads/main   (a fast-forward, never forced)`,
    "2. Staging App:",
    `  gh api -i orgs/${setup.owner}/installations?per_page=100, then user/installations?per_page=100: App ${setup.stagingAppId} on ${setup.owner} with the permissions and events in "Before you start"`,
    "  if it is not installed: prints the step and waits for Enter, then checks again",
    "3. Rulesets and policy entries, in-process:",
    `  npm run cutover:dry-run-setup -- --scratch-repo ${repo} --staging-app-id ${setup.stagingAppId} --project ${check.project} --apply`,
    "4. Staging import, with your Stratum token in the Authorization header only:",
    `  POST ${api}/import`,
    "      Content-Type: application/json",
    `      body: ${JSON.stringify({ url: `https://github.com/${repo}`, branch: "main" })}`,
    `  GET ${api}/import/status`,
    `      repeated ${IMPORT_WAIT_MS / 1000} s apart until "completed", at most ${IMPORT_TRIES} reads; "failed" or "cancelled" stops`,
    `5. Writes ${LOCAL_CONFIG_PATH} (gitignored, names only):`,
    ...localConfigText(target)
      .trimEnd()
      .split("\n")
      .map((l) => `    ${l}`),
    `6. Prints the change to ${CONFIG_PATH} for whoever records the names (gap 13).`,
  ];
}

// ---------------------------------------------------------------------------
// 1. The scratch repository
// ---------------------------------------------------------------------------

function isAncestor(io: PrepareIo, sha: string, productionMain: string): boolean {
  if (!SHA_RE.test(sha)) return false;
  const reply = ghGet(io, `repos/${PRODUCTION_REPO}/compare/${sha}...${productionMain}`);
  const status = field(reply.body, "status");
  return reply.status === 200 && (status === "ahead" || status === "identical");
}

function pushProductionMain(ctx: Ctx): boolean {
  const { io, out } = ctx;
  const repo = ctx.target.setup.repo;
  const step = `Copy of production's main on ${repo}`;
  // The only push: to the scratch repository, never production's.
  if (sameName(repo, PRODUCTION_REPO)) throw new Error("refusing to push to production");
  const dir = io.makeTempDir();
  try {
    const run = (args: string[], what: string): GitRun | undefined => {
      const result = io.git(args);
      if (result.status === 0) return result;
      const reason = firstLines(result.stderr || result.stdout);
      const hint = /workflow/i.test(reason)
        ? "; your gh sign-in needs the workflow scope to push .github/workflows: run gh auth refresh -s workflow, then this again"
        : "";
      out(line("fail", step, `${what} failed: ${reason}${hint}`));
      return undefined;
    };
    if (!run(["init", "--bare", "--quiet", dir], "git init")) return false;
    const fetch = [
      "-C",
      dir,
      ...GIT_CREDENTIAL,
      "fetch",
      "--quiet",
      "--no-tags",
      `https://github.com/${PRODUCTION_REPO}.git`,
      `+refs/heads/main:${COPY_REF}`,
    ];
    if (!run(fetch, "fetching production's main")) return false;
    const parsed = run(["-C", dir, "rev-parse", "--verify", COPY_REF], "git rev-parse");
    const sha = parsed?.stdout.trim() ?? "";
    if (!parsed) return false;
    if (!SHA_RE.test(sha)) {
      out(line("fail", step, "could not read the fetched commit"));
      return false;
    }
    const push = [
      "-C",
      dir,
      ...GIT_CREDENTIAL,
      "push",
      "--quiet",
      `https://github.com/${repo}.git`,
      `${sha}:refs/heads/main`,
    ];
    if (!run(push, `pushing to ${repo}`)) return false;
    out(line("done", step, `pushed production's main, ${sha.slice(0, 12)}, as ${repo}'s main`));
    return true;
  } finally {
    io.removeTempDir(dir);
  }
}

function prepareRepository(ctx: Ctx): boolean {
  const { io, out } = ctx;
  const repo = ctx.target.setup.repo;
  const step = `Scratch repository ${repo}`;
  const prod = ghGet(io, `repos/${PRODUCTION_REPO}/commits/main`);
  const productionMain = field(prod.body, "sha");
  if (prod.status !== 200 || typeof productionMain !== "string" || !SHA_RE.test(productionMain)) {
    out(line("fail", step, describeFailure(prod, "production's main")));
    return false;
  }

  let existing = ghGet(io, `repos/${repo}`);
  let created = false;
  if (existing.status === 404) {
    const run = io.gh(["repo", "create", repo, "--private"]);
    existing = ghGet(io, `repos/${repo}`);
    if (existing.status !== 200) {
      out(line("fail", step, `gh repo create did not make it: ${firstLines(run.stderr)}`));
      return false;
    }
    created = true;
    out(line("done", step, "created, private"));
  } else if (existing.status !== 200) {
    out(line("fail", step, describeFailure(existing, repo)));
    return false;
  }
  if (field(existing.body, "private") !== true) {
    out(
      line(
        "fail",
        step,
        `${created ? "was created but is" : "is"} not private: the copy of production's main goes only into a private repository. Make it private on its settings page, or use another name.`,
      ),
    );
    return false;
  }

  const scratch = ghGet(io, `repos/${repo}/commits/main`);
  if (scratch.status === 409 || scratch.status === 404) {
    out(line("by hand", step, "main is empty; pushing production's main"));
    return pushProductionMain(ctx);
  }
  const scratchMain = field(scratch.body, "sha");
  if (scratch.status !== 200 || typeof scratchMain !== "string" || !SHA_RE.test(scratchMain)) {
    out(line("fail", step, describeFailure(scratch, `${repo}'s main`)));
    return false;
  }
  if (scratchMain === productionMain) {
    out(line("in place", step, `already holds production's main, ${productionMain.slice(0, 12)}`));
    return true;
  }
  if (isAncestor(io, scratchMain, productionMain)) {
    out(
      line(
        "by hand",
        step,
        `main ${scratchMain.slice(0, 12)} is behind production's; fast-forwarding`,
      ),
    );
    return pushProductionMain(ctx);
  }
  // An earlier run: the setup's policy commit on top of production's main.
  const message = String(field(field(scratch.body, "commit"), "message") ?? "").split("\n")[0];
  const parents = field(scratch.body, "parents");
  const parent =
    Array.isArray(parents) && parents.length === 1 ? field(parents[0], "sha") : undefined;
  if (
    message === POLICY_COMMIT_MESSAGE &&
    typeof parent === "string" &&
    (parent === productionMain || isAncestor(io, parent, productionMain))
  ) {
    out(
      line(
        "in place",
        step,
        `main is the setup's policy commit on production's main ${parent.slice(0, 12)}; left as it is`,
      ),
    );
    return true;
  }
  out(
    line(
      "fail",
      step,
      `main ${scratchMain.slice(0, 12)} is not production's main or an ancestor of it: the scratch repository has diverged. Nothing was pushed. Use another scratch repository, or reset its main to a commit of production's main yourself.`,
    ),
  );
  return false;
}

// ---------------------------------------------------------------------------
// 2. The staging App
// ---------------------------------------------------------------------------

async function waitForApp(ctx: Ctx): Promise<boolean> {
  const { io, out } = ctx;
  const { repo, owner, stagingAppId } = ctx.target.setup;
  const deps: CheckDeps = {
    gh: io.gh,
    fetch: io.fetch,
    readWorkingFile: io.readWorkingFile,
    listWorkflowFiles: io.listWorkflowFiles,
  };
  while (true) {
    const results: CheckResult[] = await checkAppInstalled(ctx.target.check, deps, stagingAppId);
    const result = results[0];
    if (result?.status === "pass") {
      out(line("pass", result.check, result.detail));
      return true;
    }
    out(
      line(result?.status ?? "fail", result?.check ?? "GitHub App", result?.detail ?? "no answer"),
    );
    out(
      `Install the staging App (id ${stagingAppId}) on ${repo}: on the App's settings page on GitHub choose Install App, pick ${owner} and give it ${repo}, with the permissions and events in "Before you start".`,
    );
    const answer = await io.prompt("Press Enter to check again, or q to stop: ");
    if (answer === null || /^q(uit)?$/i.test(answer.trim())) {
      out(line("fail", "Staging App", "stopped before it was installed"));
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// 3. The setup
// ---------------------------------------------------------------------------

function applySetup(ctx: Ctx): boolean {
  const { io, out } = ctx;
  const report = (io.runSetup ?? runSetup)(
    ctx.target.setup,
    { gh: io.gh, readWorkingFile: io.readWorkingFile },
    true,
  );
  for (const step of report.steps) {
    out(line(step.status, step.step, step.detail));
    if (step.status === "fail" && step.payload !== undefined) out(`\n${step.payload}\n`);
  }
  return setupExitCode(report) === 0;
}

// ---------------------------------------------------------------------------
// 4. The import
// ---------------------------------------------------------------------------

async function stratumCall(
  ctx: Ctx,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<Reply> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${ctx.token}`,
  };
  if (method !== "GET") headers["Content-Type"] = "application/json";
  const init: RequestInit = { method, headers, redirect: "error" };
  if (body !== undefined) init.body = JSON.stringify(body);
  try {
    return await replyFromResponse(
      await ctx.io.fetch(`${ctx.target.check.stratumUrl}${path}`, init),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 0, body: null, error: `request failed: ${reason}` };
  }
}

function sameSource(a: string, b: string): boolean {
  const bare = (url: string) =>
    url
      .trim()
      .toLowerCase()
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  return bare(a) === bare(b);
}

async function importIntoStaging(ctx: Ctx): Promise<boolean> {
  const { io, out } = ctx;
  const { check, setup } = ctx.target;
  const step = `Staging import of ${setup.repo} as ${check.project}`;
  const source = `https://github.com/${setup.repo}`;
  const sent = await stratumCall(ctx, "POST", projectPath(check, "/import"), {
    url: source,
    branch: "main",
  });
  if (sent.status !== 201 && sent.status !== 200) {
    out(line("fail", step, describeFailure(sent, "the staging import", "send")));
    return false;
  }
  const answered = field(sent.body, "source");
  if (typeof answered === "string" && !sameSource(answered, source)) {
    out(
      line(
        "fail",
        step,
        `${check.project} already exists and imports ${answered}, not ${source}. Use another project name.`,
      ),
    );
    return false;
  }
  out(
    sent.status === 201
      ? "  import: queued"
      : `  import: ${check.project} exists; following its import`,
  );

  for (let attempt = 1; attempt <= IMPORT_TRIES; attempt++) {
    if (attempt > 1) await io.sleep(IMPORT_WAIT_MS);
    const reply = await stratumCall(ctx, "GET", projectPath(check, "/import/status"));
    if (reply.status === 404) {
      out(`  import: not visible yet (${attempt})`);
      continue;
    }
    const status = field(reply.body, "status");
    if (reply.status !== 200 || typeof status !== "string") {
      out(line("fail", step, describeFailure(reply, "the import's status")));
      return false;
    }
    const sourceUrl = field(reply.body, "sourceUrl");
    if (typeof sourceUrl === "string" && !sameSource(sourceUrl, source)) {
      out(line("fail", step, `the project's import is of ${sourceUrl}, not ${source}`));
      return false;
    }
    const progress = field(reply.body, "progress");
    const processed = field(progress, "processedFiles");
    const total = field(progress, "totalFiles");
    out(
      `  import: ${status}${typeof processed === "number" ? `, ${processed}${typeof total === "number" ? ` of ${total}` : ""} files` : ""}`,
    );
    if (status === "completed") {
      out(line("done", step, "completed"));
      return true;
    }
    if (status === "failed" || status === "cancelled") {
      const errors = field(reply.body, "errors");
      const first = Array.isArray(errors) ? field(errors[0], "error") : undefined;
      const reason = typeof first === "string" ? `: ${firstLines(first, 1).slice(0, 200)}` : "";
      out(
        line(
          "fail",
          step,
          `the import ${status}${reason}. Read it on the project page, fix it and run this again.`,
        ),
      );
      return false;
    }
  }
  out(
    line("fail", step, `not finished after ${IMPORT_TRIES} reads; follow it on the project page`),
  );
  return false;
}

// ---------------------------------------------------------------------------
// 5 and 6. The names
// ---------------------------------------------------------------------------

function writeNames(ctx: Ctx): boolean {
  const { io, out, target } = ctx;
  const text = localConfigText(target);
  // The file must read back as the dry run reads it, or it is not written.
  const parsed = parseStagingConfig(text, LOCAL_CONFIG_PATH);
  const resolved = parsed.ok ? resolveStagingTarget(parsed.value, LOCAL_CONFIG_PATH) : parsed;
  if (!resolved.ok) {
    out(line("fail", LOCAL_CONFIG_PATH, resolved.message));
    return false;
  }
  io.writeLocalConfig(text);
  out(
    line(
      "done",
      LOCAL_CONFIG_PATH,
      `${LOCAL_CONFIG_PATH} now names ${target.check.project} and ${target.check.repo}; npm run cutover:dry-run and cutover:dry-run-setup read it in place of ${CONFIG_PATH}`,
    ),
  );
  out("");
  out(
    `To record the names for everyone (runbook gap 13), change ${CONFIG_PATH}: "project": "${target.check.project}", "repo": "${target.check.repo}"`,
  );
  return true;
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** Run `npm run cutover:dry-run-prepare` with these arguments; returns the exit code. */
export async function runPrepareCommand(argv: readonly string[], io: PrepareIo): Promise<number> {
  let token: string | undefined;
  const out = (text: string) => io.print(redact(text, token));
  const refuse = (message: string): number => {
    io.error(redact(`cutover:dry-run-prepare: ${message}\n\n${PREPARE_USAGE}`, token));
    return 2;
  };
  const parsed = parsePrepareArgs(argv);
  if (!parsed.ok) return refuse(parsed.message);
  const resolved = resolvePrepareTarget(parsed.value);
  if (!resolved.ok) return refuse(resolved.message);
  const target = resolved.value;

  if (parsed.value.plan) {
    for (const text of planLines(target)) out(text);
    return 0;
  }

  const read = readToken(parsed.value.tokenFile, { ...io.env }, io.tokenFs);
  if (!read.ok) return refuse(read.message);
  token = read.value;
  const ctx: Ctx = { io, target, token, out };

  try {
    out(
      `Cutover dry-run prepare for ${target.setup.repo} and ${target.check.project} at ${target.check.stratumUrl}, staging App ${target.setup.stagingAppId}`,
    );
    // Production's App id is recorded nowhere but production's Protect Main:
    // read it first, and refuse it before anything else is touched.
    const production = readProductionAppId(io);
    if (production.appId === undefined) {
      out(line("fail", "Production's Protect Main", production.error ?? "unreadable"));
      return 1;
    }
    if (production.appId === target.setup.stagingAppId) {
      return refuse(
        `--staging-app-id ${target.setup.stagingAppId} is production's App id. Give the staging App's id, from its settings page.`,
      );
    }
    if (!prepareRepository(ctx)) return 1;
    if (!(await waitForApp(ctx))) return 1;
    if (!applySetup(ctx)) return 1;
    if (!(await importIntoStaging(ctx))) return 1;
    if (!writeNames(ctx)) return 1;
    out("");
    out(
      "Next: npm run cutover:check -- preflight with these names, then npm run cutover:dry-run -- 1 --plan.",
    );
    return 0;
  } catch (error) {
    out(`stopped early: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
