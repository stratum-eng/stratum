/**
 * The rules behind `npm run cutover:dry-run-setup` (SI-397): prepare the
 * scratch GitHub repository for the forge mode cutover's dry run on staging
 * (docs/developer/forge-mode-cutover.md, "Dry run on staging").
 *
 * - Plan (the default) prints each step and its exact payload: the Protect
 *   Main ruleset, built from production's with the staging App's id in place
 *   of production's and production's own ids left out; the policy entries
 *   (`scratchPolicyEntries`); and the staging import request. It only reads.
 * - `--apply` makes the GitHub writes with the caller's own `gh` sign-in:
 *   commits the policy entries to a branch of the scratch repository and
 *   fast-forwards its `main` to that commit, then creates the ruleset. It
 *   prints the import command for the person to run with their staging token.
 *   A second `--apply` finds both in place and writes nothing.
 *
 * Production is never written: the only call that names `stratum-eng/stratum`
 * is the GET of its Protect Main ruleset. `stratum-eng/stratum` as the scratch
 * repository, production's URL, and production's App id as the staging App's
 * are refused before any write, and the first two before any call at all.
 * No token is read or printed: `gh` uses its own sign-in, and the import
 * command reads the runbook's `$STRATUM_AUTH` file.
 *
 * No I/O of its own, so tests/cutover-dry-run-setup.test.ts drives it with a
 * fake `gh`. The runner is scripts/cutover-dry-run-setup-run.ts.
 */
import { isMap, isSeq, parseDocument } from "yaml";
import {
  describeFailure,
  evaluationAppId,
  GH_PATH_RE,
  type GhRun,
  ghGet,
  type Parsed,
  PLACEHOLDER_REPO,
  PRODUCTION_REPO,
  PRODUCTION_URL,
  parseGhInclude,
  policyDifferences,
  policyEntries,
  REPO_RE,
  type Reply,
  resolveTarget,
  STAGING_URL,
  sameName,
  scratchPolicyEntries,
  TOKEN_OPTIONS,
} from "./cutover-check";

export const SETUP_USAGE = `usage: npm run cutover:dry-run-setup -- --scratch-repo OWNER/NAME --staging-app-id N [--project @namespace/slug] [--stratum-url ${STAGING_URL}] [--apply]

Without --apply it prints the plan and writes nothing. With --apply it makes the
GitHub changes under your own gh sign-in. It never reads a token: the staging
import is printed for you to run with the runbook's $STRATUM_AUTH file.`;

/** The ruleset step 4 looks for, by name. */
export const RULESET_NAME = "Protect Main";
export const POLICY_PATH = ".stratum/policy.yaml";
/** The scratch repository's branch that carries the policy commit. */
export const POLICY_BRANCH = "cutover-dry-run-policy";
const SOURCE = "Dry run on staging";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export interface SetupOptions {
  scratchRepo: string;
  stagingAppId: number;
  project?: string;
  stratumUrl: string;
  apply: boolean;
}

const VALUE_OPTIONS = new Set(["scratch-repo", "staging-app-id", "project", "stratum-url"]);
const APP_ID_RE = /^[1-9][0-9]{0,11}$/;

/** Parse the command line. Never echoes a value it refuses, in case it is a token. */
export function parseSetupArgs(argv: readonly string[]): Parsed<SetupOptions> {
  const values = new Map<string, string>();
  let apply = false;
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) return { ok: false, message: "unexpected argument" };
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (TOKEN_OPTIONS.has(name) || name === "token-file") {
      return {
        ok: false,
        message: `--${name} is not accepted: this command never reads a token. GitHub is written with your gh sign-in, and the staging import is printed for you to run.`,
      };
    }
    if (name === "apply") {
      if (eq !== -1) return { ok: false, message: "--apply takes no value" };
      apply = true;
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
  const appId = values.get("staging-app-id");
  if (scratchRepo === undefined || appId === undefined) {
    return { ok: false, message: "--scratch-repo and --staging-app-id are both required" };
  }
  const stagingAppId = Number(appId);
  if (!APP_ID_RE.test(appId) || !Number.isSafeInteger(stagingAppId)) {
    return { ok: false, message: "--staging-app-id must be the App's numeric id" };
  }
  const options: SetupOptions = {
    scratchRepo,
    stagingAppId,
    stratumUrl: values.get("stratum-url") ?? STAGING_URL,
    apply,
  };
  const project = values.get("project");
  if (project !== undefined) options.project = project;
  return { ok: true, value: options };
}

export interface SetupTarget {
  repo: string;
  owner: string;
  name: string;
  stagingAppId: number;
  stratumUrl: string;
  /** The staging project to import into, when given. */
  project?: string;
}

/**
 * The guards that need no call: never production's repository, URL or
 * project, never the runbook's placeholders. A project, when given, goes
 * through `cutover:check`'s own staging guard.
 */
export function resolveSetupTarget(options: SetupOptions): Parsed<SetupTarget> {
  const stratumUrl = options.stratumUrl.replace(/\/+$/, "");
  if (sameName(options.scratchRepo, PRODUCTION_REPO)) {
    return {
      ok: false,
      message: `--scratch-repo is ${PRODUCTION_REPO}, production's repository. The dry run uses a scratch copy, never production.`,
    };
  }
  if (sameName(options.scratchRepo, PLACEHOLDER_REPO)) {
    return {
      ok: false,
      message: "--scratch-repo is still the runbook's placeholder. Use your scratch repository.",
    };
  }
  const repo = REPO_RE.exec(options.scratchRepo);
  if (!repo || repo[2] === "." || repo[2] === "..") {
    return { ok: false, message: "--scratch-repo must look like owner/name" };
  }
  if (stratumUrl === PRODUCTION_URL) {
    return {
      ok: false,
      message: `${PRODUCTION_URL} is production. The dry run imports into staging, ${STAGING_URL}.`,
    };
  }
  if (stratumUrl !== STAGING_URL) {
    return { ok: false, message: `--stratum-url must be ${STAGING_URL}` };
  }
  const target: SetupTarget = {
    repo: options.scratchRepo,
    owner: repo[1] as string,
    name: repo[2] as string,
    stagingAppId: options.stagingAppId,
    stratumUrl,
  };
  if (options.project !== undefined) {
    const checked = resolveTarget({
      point: "preflight",
      project: options.project,
      repo: options.scratchRepo,
      stratumUrl,
      production: false,
    });
    if (!checked.ok) return checked;
    target.project = checked.value.project;
  }
  return { ok: true, value: target };
}

// ---------------------------------------------------------------------------
// The ruleset and the policy file
// ---------------------------------------------------------------------------

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Keys in a rule's parameters that name something of production's own. */
function productionIdKeys(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) productionIdKeys(item, into);
    return;
  }
  const object = asObject(value);
  if (!object) return;
  for (const [key, item] of Object.entries(object)) {
    if (key !== "integration_id" && /(?:^|_)ids?$/.test(key)) into.add(key);
    productionIdKeys(item, into);
  }
}

export interface ScratchRuleset {
  /** The body to POST to the scratch repository's rulesets. */
  ruleset: Record<string, unknown>;
  /** What was left out of production's, one phrase each, for the plan. */
  leftOut: string[];
}

/**
 * Production's Protect Main as a new ruleset for the scratch repository: its
 * name, target, enforcement, `ref_name` conditions and rules, with every
 * `integration_id` that was production's App id set to the staging App's.
 * Left out: the ruleset's own id, source and links, its bypass list (whose
 * actor ids are production's; step 1 wants it empty anyway), and any rule
 * whose parameters name another id (a repository's or a team's).
 */
export function scratchRuleset(
  production: Record<string, unknown>,
  productionAppId: number,
  stagingAppId: number,
): ScratchRuleset {
  const leftOut: string[] = [];
  const bypass = asArray(production.bypass_actors);
  if (bypass.length > 0) {
    leftOut.push(`production's ${bypass.length} bypass actor(s): their ids are production's`);
  }
  const rules: unknown[] = [];
  for (const rule of asArray(production.rules)) {
    const object = asObject(rule);
    const type = typeof object?.type === "string" ? object.type : "unknown";
    if (!object) continue;
    const ids = new Set<string>();
    productionIdKeys(object.parameters, ids);
    if (ids.size > 0) {
      leftOut.push(`the ${type} rule: it names production's ${[...ids].sort().join(", ")}`);
      continue;
    }
    // A copy, through JSON: the reply is plain JSON already.
    const copy = JSON.parse(JSON.stringify(object)) as Record<string, unknown>;
    if (type === "required_status_checks") {
      for (const check of asArray(asObject(copy.parameters)?.required_status_checks)) {
        const entry = asObject(check);
        if (entry && entry.integration_id === productionAppId) entry.integration_id = stagingAppId;
      }
    }
    rules.push(copy);
  }
  const refName = asObject(asObject(production.conditions)?.ref_name);
  const ruleset: Record<string, unknown> = {
    name: RULESET_NAME,
    target: typeof production.target === "string" ? production.target : "branch",
    enforcement: typeof production.enforcement === "string" ? production.enforcement : "active",
    bypass_actors: [],
    conditions: {
      ref_name: {
        include: asArray(refName?.include),
        exclude: asArray(refName?.exclude),
      },
    },
    rules,
  };
  return { ruleset, leftOut };
}

/**
 * The scratch repository's policy file with production's `github_checks`
 * entry and `merge.requiredChecks` in place, its other content kept. With no
 * file, just those entries (`scratchPolicyEntries`).
 */
export function patchScratchPolicy(scratch: string | undefined, production: string): string {
  if (scratch === undefined) return `${scratchPolicyEntries(production)}\n`;
  const wanted = policyEntries(production);
  const doc = parseDocument(scratch);
  if (doc.errors.length > 0) throw doc.errors[0];
  if (wanted.githubChecks) {
    const entry = doc.createNode(wanted.githubChecks);
    const evaluators = doc.get("evaluators");
    if (isSeq(evaluators)) {
      const index = evaluators.items.findIndex(
        (item) => isMap(item) && item.get("type") === "github_checks",
      );
      if (index === -1) evaluators.items.push(entry);
      else evaluators.items[index] = entry;
    } else {
      doc.set("evaluators", doc.createNode([wanted.githubChecks]));
    }
  }
  const required = asArray(wanted.merge?.requiredChecks);
  if (isMap(doc.get("merge"))) doc.setIn(["merge", "requiredChecks"], doc.createNode(required));
  else doc.set("merge", doc.createNode({ requiredChecks: required }));
  return doc.toString();
}

/** Whether the scratch file already carries production's entries. */
export function policyInPlace(scratch: string | undefined, production: string): boolean {
  if (scratch === undefined) return false;
  try {
    return policyDifferences(policyEntries(production), policyEntries(scratch)).length === 0;
  } catch {
    return false;
  }
}

/** The staging import request, as a command for the person to run. */
export function importCommand(target: SetupTarget): string {
  const project = target.project ?? "$PROJECT";
  const body = JSON.stringify({ url: `https://github.com/${target.repo}`, branch: "main" });
  return [
    `curl -s -X POST "${target.stratumUrl}/api/projects/${project}/import" \\`,
    `  -K "$STRATUM_AUTH" -H "Content-Type: application/json" \\`,
    `  -d '${body}'`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export interface SetupDeps {
  /**
   * Runs `gh` with these arguments, no shell, `input` on its stdin; returns
   * its output even when it exits non-zero.
   */
  gh: (args: readonly string[], input?: string) => GhRun;
  /** A file of this working tree, by repository-relative path, or undefined if absent. */
  readWorkingFile: (path: string) => string | undefined;
}

/** `gh api -i -X <method> <path> --input -`, the JSON body on stdin. */
function ghSend(
  deps: SetupDeps,
  method: "POST" | "PUT" | "PATCH",
  path: string,
  body: unknown,
): Reply {
  if (!GH_PATH_RE.test(path))
    throw new Error(`refusing to call gh with an unexpected path: ${path}`);
  const run = deps.gh(["api", "-i", "-X", method, path, "--input", "-"], JSON.stringify(body));
  const parsed = parseGhInclude(run.stdout);
  if (parsed) return parsed;
  const reason = run.stderr.trim().split("\n")[0] || "no output";
  return { status: 0, body: null, error: `gh gave no HTTP answer: ${reason}` };
}

function toBase64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function fromBase64(encoded: string): string {
  const binary = atob(encoded.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

/** A ruleset named Protect Main on a repository, with its rules, or why not. */
function readProtectMain(
  deps: SetupDeps,
  repo: string,
): { ruleset?: Record<string, unknown>; missing?: true; error?: string } {
  const list = ghGet(deps, `repos/${repo}/rulesets?per_page=100`);
  if (list.status !== 200) return { error: describeFailure(list, `${repo}'s rulesets`) };
  const found = asArray(list.body).find((item) => asObject(item)?.name === RULESET_NAME);
  const id = asObject(found)?.id;
  if (typeof id !== "number") return { missing: true };
  const reply = ghGet(deps, `repos/${repo}/rulesets/${id}`);
  const ruleset = asObject(reply.body);
  if (reply.status !== 200 || !ruleset) {
    return { error: describeFailure(reply, `${repo}'s ${RULESET_NAME} ruleset`) };
  }
  return { ruleset };
}

/** A file on a branch: its text and blob sha, `missing` on a 404. */
function readFile(
  deps: SetupDeps,
  repo: string,
  branch: string,
): { text?: string; sha?: string; missing?: true; error?: string } {
  const reply = ghGet(deps, `repos/${repo}/contents/${POLICY_PATH}?ref=${branch}`);
  if (reply.status === 404) return { missing: true };
  const content = asObject(reply.body)?.content;
  const sha = asObject(reply.body)?.sha;
  if (reply.status !== 200 || typeof content !== "string" || typeof sha !== "string") {
    return { error: describeFailure(reply, `${POLICY_PATH} on ${branch}`) };
  }
  return { text: fromBase64(content), sha };
}

function refSha(reply: Reply): string | undefined {
  const sha = asObject(asObject(reply.body)?.object)?.sha;
  return typeof sha === "string" ? sha : undefined;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export type StepStatus = "plan" | "done" | "in place" | "fail" | "by hand";

export interface SetupStep {
  status: StepStatus;
  step: string;
  detail: string;
  /** Exact text to print under the step: a payload or a command. */
  payload?: string;
}

export interface SetupReport {
  steps: SetupStep[];
  /** The staging import command, for the person to run; absent when the run stopped. */
  importCommand?: string;
}

export function setupExitCode(report: SetupReport): 0 | 1 {
  return report.steps.some((step) => step.status === "fail") ? 1 : 0;
}

/**
 * Plan or apply the dry run's GitHub setup. Calls `gh` only after the guards
 * of `resolveSetupTarget` have passed, which the caller runs first.
 */
export function runSetup(target: SetupTarget, deps: SetupDeps, apply: boolean): SetupReport {
  const steps: SetupStep[] = [];
  const add = (status: StepStatus, step: string, detail: string, payload?: string) => {
    steps.push(
      payload === undefined ? { status, step, detail } : { status, step, detail, payload },
    );
  };
  const repo = target.repo;

  add(
    "by hand",
    "Scratch repository",
    `${repo} holds a copy of production's main, and the staging GitHub App (id ${target.stagingAppId}) is installed on it with the permissions and events in "Before you start"`,
  );

  // Production's policy, from this working tree.
  const production = deps.readWorkingFile(POLICY_PATH);
  if (production === undefined) {
    add("fail", "Policy entries", `this working tree has no ${POLICY_PATH} to copy from`);
    return { steps };
  }
  let entries: string;
  try {
    entries = scratchPolicyEntries(production);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    add("fail", "Policy entries", `this working tree's ${POLICY_PATH} does not parse: ${reason}`);
    return { steps };
  }

  // Production's ruleset: the one read of production, a GET.
  const prod = readProtectMain(deps, PRODUCTION_REPO);
  if (!prod.ruleset) {
    add(
      "fail",
      "Production's Protect Main",
      prod.error ?? `${PRODUCTION_REPO} has no ruleset named ${RULESET_NAME}`,
    );
    return { steps };
  }
  const productionAppId = evaluationAppId(prod.ruleset);
  if (productionAppId === undefined) {
    add(
      "fail",
      "Production's Protect Main",
      "its required stratum/evaluation check names no integration_id to swap",
    );
    return { steps };
  }
  if (productionAppId === target.stagingAppId) {
    add(
      "fail",
      "Staging App id",
      `${target.stagingAppId} is production's App id. Give the staging App's id, from its settings page, so step 4 finds the staging App.`,
    );
    return { steps };
  }

  // The scratch repository as it stands.
  const repository = ghGet(deps, `repos/${repo}`);
  if (repository.status !== 200) {
    add("fail", "Scratch repository", describeFailure(repository, repo));
    return { steps };
  }
  const mainRef = ghGet(deps, `repos/${repo}/git/ref/heads/main`);
  const mainSha = refSha(mainRef);
  if (mainRef.status !== 200 || !mainSha) {
    add("fail", "Scratch repository", describeFailure(mainRef, `${repo}'s main`));
    return { steps };
  }
  const onMain = readFile(deps, repo, "main");
  if (onMain.error) {
    add("fail", "Policy entries", onMain.error);
    return { steps };
  }

  // 1. The policy entries, on main through a branch.
  const policyStep = `Policy entries in ${repo}'s ${POLICY_PATH}`;
  let policyReady = policyInPlace(onMain.text, production);
  if (policyReady) {
    add("in place", policyStep, "main already has production's github_checks and requiredChecks");
  } else if (!apply) {
    add(
      "plan",
      policyStep,
      `commit these entries to a new branch ${POLICY_BRANCH} from main, then fast-forward main to that commit`,
      entries,
    );
  } else {
    policyReady = applyPolicy(deps, target, production, onMain, mainSha, add, policyStep);
  }

  // 2. The ruleset, after the policy: once it is on, main takes no direct update.
  const rulesetStep = `${RULESET_NAME} ruleset on ${repo}`;
  const { ruleset, leftOut } = scratchRuleset(prod.ruleset, productionAppId, target.stagingAppId);
  const payload = JSON.stringify(ruleset, null, 2);
  const leftOutText = leftOut.length > 0 ? `; left out ${leftOut.join("; ")}` : "";
  const scratch = readProtectMain(deps, repo);
  if (scratch.error) {
    add("fail", rulesetStep, scratch.error);
  } else if (scratch.ruleset) {
    const appId = evaluationAppId(scratch.ruleset);
    if (appId === target.stagingAppId) {
      add("in place", rulesetStep, `stratum/evaluation is posted by App ${appId}`);
    } else {
      add(
        "fail",
        rulesetStep,
        `a ${RULESET_NAME} ruleset is already there with ${appId === undefined ? "no App" : `App ${appId}`} on stratum/evaluation. Change it to ${target.stagingAppId} on its settings page, or delete it and run this again.`,
        payload,
      );
    }
  } else if (!apply) {
    add(
      "plan",
      rulesetStep,
      `create it from production's, with App ${target.stagingAppId} for stratum/evaluation${leftOutText}`,
      payload,
    );
  } else if (!policyReady) {
    add("fail", rulesetStep, "not created: the policy entries are not on main yet");
  } else {
    const created = ghSend(deps, "POST", `repos/${repo}/rulesets`, ruleset);
    if (created.status === 201 || created.status === 200) {
      add("done", rulesetStep, `created, with App ${target.stagingAppId} for stratum/evaluation`);
    } else {
      add("fail", rulesetStep, describeFailure(created, "the ruleset", "create"), payload);
    }
  }

  return { steps, importCommand: importCommand(target) };
}

function applyPolicy(
  deps: SetupDeps,
  target: SetupTarget,
  production: string,
  onMain: { text?: string; sha?: string },
  mainSha: string,
  add: (status: StepStatus, step: string, detail: string, payload?: string) => void,
  step: string,
): boolean {
  const repo = target.repo;
  const branchRef = ghGet(deps, `repos/${repo}/git/ref/heads/${POLICY_BRANCH}`);
  let commitSha: string | undefined;
  if (branchRef.status === 200) {
    // A branch from an earlier run that stopped before main moved.
    const onBranch = readFile(deps, repo, POLICY_BRANCH);
    commitSha = refSha(branchRef);
    if (!commitSha || !policyInPlace(onBranch.text, production)) {
      add(
        "fail",
        step,
        `branch ${POLICY_BRANCH} is already there without production's entries. Delete it and run this again.`,
      );
      return false;
    }
  } else if (branchRef.status === 404) {
    let patched: string;
    try {
      patched = patchScratchPolicy(onMain.text, production);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      add("fail", step, `${repo}'s ${POLICY_PATH} does not parse: ${reason}`);
      return false;
    }
    const branch = ghSend(deps, "POST", `repos/${repo}/git/refs`, {
      ref: `refs/heads/${POLICY_BRANCH}`,
      sha: mainSha,
    });
    if (branch.status !== 201) {
      add("fail", step, describeFailure(branch, `branch ${POLICY_BRANCH}`, "create"));
      return false;
    }
    const body: Record<string, unknown> = {
      message: "Copy production's github_checks and merge.requiredChecks for the cutover dry run",
      content: toBase64(patched),
      branch: POLICY_BRANCH,
    };
    if (onMain.sha) body.sha = onMain.sha;
    const commit = ghSend(deps, "PUT", `repos/${repo}/contents/${POLICY_PATH}`, body);
    const sha = asObject(asObject(commit.body)?.commit)?.sha;
    if ((commit.status !== 200 && commit.status !== 201) || typeof sha !== "string") {
      add("fail", step, describeFailure(commit, `${POLICY_PATH} on ${POLICY_BRANCH}`, "commit"));
      return false;
    }
    commitSha = sha;
  } else {
    add("fail", step, describeFailure(branchRef, `branch ${POLICY_BRANCH}`));
    return false;
  }
  // force: false, so GitHub refuses anything but a fast-forward.
  const moved = ghSend(deps, "PATCH", `repos/${repo}/git/refs/heads/main`, {
    sha: commitSha,
    force: false,
  });
  if (moved.status !== 200) {
    add(
      "fail",
      step,
      `the entries are on ${POLICY_BRANCH}, but main did not move to it: ${describeFailure(moved, "main", "fast-forward")}`,
    );
    return false;
  }
  add(
    "done",
    step,
    `committed on ${POLICY_BRANCH} and fast-forwarded main to ${commitSha.slice(0, 12)}`,
  );
  return true;
}

export function formatSetupReport(
  target: SetupTarget,
  apply: boolean,
  report: SetupReport,
): string {
  const lines = [
    `Cutover dry-run setup (${apply ? "apply" : "plan: nothing is written"}) for ${target.repo}, staging App ${target.stagingAppId}`,
    "",
  ];
  for (const step of report.steps) {
    lines.push(`${`[${step.status}]`.padEnd(11)}${step.step}: ${step.detail} (runbook: ${SOURCE})`);
    if (step.payload !== undefined) lines.push("", step.payload, "");
  }
  if (report.importCommand !== undefined) {
    lines.push(
      "",
      `Then import ${target.repo} into staging${target.project ? ` as ${target.project}` : " (set $PROJECT to the staging project first)"}, in the shell from "Set up the shell" with your staging token in $STRATUM_AUTH:`,
      "",
      report.importCommand,
    );
    if (!apply) lines.push("", "Run this again with --apply to make the GitHub changes above.");
  }
  return lines.join("\n");
}

export interface SetupOutcome {
  /** 0 done, 1 a step failed, 2 refused before any call. */
  code: 0 | 1 | 2;
  /** For stdout. */
  output: string;
  /** For stderr, when refused. */
  error?: string;
}

/** The whole command: arguments, guards, then the run. The runner only does I/O. */
export function runSetupCommand(argv: readonly string[], deps: SetupDeps): SetupOutcome {
  const parsed = parseSetupArgs(argv);
  if (!parsed.ok) {
    return {
      code: 2,
      output: "",
      error: `cutover:dry-run-setup: ${parsed.message}\n\n${SETUP_USAGE}`,
    };
  }
  const target = resolveSetupTarget(parsed.value);
  if (!target.ok) {
    return {
      code: 2,
      output: "",
      error: `cutover:dry-run-setup: ${target.message}\n\n${SETUP_USAGE}`,
    };
  }
  const report = runSetup(target.value, deps, parsed.value.apply);
  return {
    code: setupExitCode(report),
    output: formatSetupReport(target.value, parsed.value.apply, report),
  };
}
