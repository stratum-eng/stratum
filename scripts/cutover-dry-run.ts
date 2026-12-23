/**
 * The rules behind `npm run cutover:dry-run -- <step>` (SI-437): the forge
 * mode cutover's dry run on staging (docs/developer/forge-mode-cutover.md,
 * "Dry run on staging"), one command per step.
 *
 * - Steps 1, 2, 3, 5 and 7 and the two whole-cutover rollbacks (`rollback-5`
 *   from the state after step 5, `rollback-7` from the state after step 7) send
 *   the runbook's Stratum calls for that step, with the runbook's bodies. The
 *   GitHub items (step 1's lock, steps 4 and 6, the rollbacks' rulesets) and
 *   the browser ones (step 7's approval) are printed for the person to do, and
 *   the step waits for Enter. Then it runs that step's `cutover:check`
 *   (`runChecks`, in-process) and prints pass or fail. The rollbacks end with
 *   `rolled-back` (SI-446), which compares GitHub with step 1's saved files.
 * - Step 2 repeats the sync until `hasUpdates: false`, at most `SYNC_TRIES`
 *   times. After step 7 the rollback's first sync may answer `true` once, for
 *   Stratum's own `main` (runbook gap 16); `rollback-5` expects no such answer.
 * - Staging only. The URL, project and repository come from
 *   `ops/cutover-staging.local.json` when it exists (written by
 *   `cutover:dry-run-prepare`, SI-444, and gitignored), otherwise from
 *   `ops/cutover-staging.json` (names only, runbook gap 13), and production's
 *   URL, project or repository is refused before any call, `--plan` included.
 * - Each step's result is kept in a results file in the current directory, and
 *   every run ends with the cutover log row to paste.
 * - `--plan` prints every call a step would make and makes none.
 *
 * The token comes from `--token-file` or `STRATUM_TOKEN` (`readToken`), goes in
 * the Authorization header only, never follows a redirect, and is redacted
 * from everything printed or kept. `gh` is only used by the checks, and for the
 * operator's login in the log row, through the runner's no-shell `gh`.
 *
 * No I/O of its own, so tests/cutover-dry-run.test.ts drives it with fakes.
 * The runner is scripts/cutover-dry-run-run.ts.
 */
import {
  type CheckDeps,
  type CheckReport,
  type CheckResult,
  describeFailure,
  formatReport,
  type GhRun,
  ghGet,
  mirrorFromReply,
  needsToken,
  type Parsed,
  PLACEHOLDER_PROJECT,
  PLACEHOLDER_REPO,
  type Point,
  PRODUCTION_PROJECT,
  PRODUCTION_REPO,
  parseFlags,
  projectPath,
  type Reply,
  readToken,
  redact,
  replyFromResponse,
  resolveTarget,
  runChecks,
  STAGING_URL,
  type Status,
  sameName,
  type Target,
  TOKEN_OPTIONS,
  type TokenFileSystem,
} from "./cutover-check";

export const DRY_RUN_STEPS = [
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "rollback-5",
  "rollback-7",
] as const;
export type DryRunStep = (typeof DRY_RUN_STEPS)[number];

/** The staging project and scratch repository, named once (runbook gap 13). */
export const CONFIG_PATH = "ops/cutover-staging.json";
/**
 * The same names, kept out of git: read in place of `CONFIG_PATH` when it
 * exists, so a dry run needs no change to the committed file (SI-444).
 */
export const LOCAL_CONFIG_PATH = "ops/cutover-staging.local.json";
/** Each step's last result, in the directory the command runs in. */
export const RESULTS_FILE = "cutover-dry-run-results.json";
const RUNBOOK = "docs/developer/forge-mode-cutover.md";

export const SYNC_TRIES = 12;
export const SYNC_WAIT_MS = 10_000;
export const MIRROR_TRIES = 12;
export const MIRROR_WAIT_MS = 10_000;

/** The runbook's bodies, as written there. */
export const FREEZE_BODY = { frozen: true, reason: "Forge mode cutover (SI-292)" } as const;
export const ROLLBACK_FREEZE_BODY = {
  frozen: true,
  reason: "Rolling back the forge mode cutover",
} as const;
export const UNFREEZE_BODY = { frozen: false } as const;
export function mirrorOnBody(repo: string): Record<string, unknown> {
  return { repo, enabled: true, acceptPullRequests: true, requireContributorAgreement: true };
}
export function mirrorOffBody(repo: string): Record<string, unknown> {
  return { repo, enabled: false };
}

export const DRY_RUN_USAGE = `usage: npm run cutover:dry-run -- <${DRY_RUN_STEPS.join("|")}|log> [--plan] [--token-file PATH] [--change chg_ID]

Staging only: the Stratum URL, staging project and scratch repository come from
${LOCAL_CONFIG_PATH} when it exists, otherwise ${CONFIG_PATH}. The Stratum token is read from --token-file PATH (such as the
runbook's $STRATUM_AUTH) or the STRATUM_TOKEN environment variable, never from
an argument. --plan prints every call a step would make and makes none. "log"
prints the cutover log row from the steps run so far.`;

// ---------------------------------------------------------------------------
// Arguments and the staging target
// ---------------------------------------------------------------------------

export interface DryRunOptions {
  step: DryRunStep | "log";
  plan: boolean;
  tokenFile?: string;
  changeId?: string;
}

const CHANGE_ID_RE = /^chg_[A-Za-z0-9]{6,64}$/;
const TARGET_OPTIONS = new Set(["project", "repo", "stratum-url"]);

/** Parse the command line. Never echoes a value it refuses, in case it is a token. */
export function parseDryRunArgs(argv: readonly string[]): Parsed<DryRunOptions> {
  const args = argv.filter((arg) => arg !== "--");
  const plan = args.includes("--plan");
  const rest = args.filter((arg) => arg !== "--plan");
  for (const arg of rest) {
    const name = arg.startsWith("--") ? arg.slice(2).split("=")[0] : undefined;
    if (name !== undefined && TARGET_OPTIONS.has(name)) {
      return {
        ok: false,
        message: `--${name} is not accepted: the dry run reads the Stratum URL, staging project and scratch repository from ${CONFIG_PATH}`,
      };
    }
  }
  const flags = parseFlags(
    rest,
    new Set(["token-file", "change"]),
    TOKEN_OPTIONS,
    "Use --token-file PATH or the STRATUM_TOKEN environment variable.",
  );
  if (!flags.ok) return flags;
  const { values, positional, production } = flags.value;
  if (production) {
    return { ok: false, message: "--production is not accepted: the dry run is staging only" };
  }
  const steps: readonly string[] = [...DRY_RUN_STEPS, "log"];
  if (positional.length !== 1 || !steps.includes(positional[0] as string)) {
    return { ok: false, message: `give exactly one of: ${steps.join(", ")}` };
  }
  const options: DryRunOptions = { step: positional[0] as DryRunStep | "log", plan };
  const tokenFile = values.get("token-file");
  if (tokenFile !== undefined) options.tokenFile = tokenFile;
  const changeId = values.get("change");
  if (changeId !== undefined) {
    if (!CHANGE_ID_RE.test(changeId)) {
      return { ok: false, message: "--change must be a change id like chg_0123abcd" };
    }
    options.changeId = changeId;
  }
  return { ok: true, value: options };
}

export interface StagingConfig {
  stratumUrl: string;
  project: string;
  repo: string;
}

export const CONFIG_KEYS: ReadonlySet<string> = new Set(["note", "stratumUrl", "project", "repo"]);
const SECRET_KEY_RE = /token|secret|auth|password|bearer|key|credential/i;

/**
 * `ops/cutover-staging.json`, or the local file in its place (`path`): the
 * staging URL, project and repository, and an optional note. Any other key is
 * refused, a token-like one by name, and its value is never echoed.
 */
export function parseStagingConfig(
  text: string | undefined,
  path: string = CONFIG_PATH,
): Parsed<StagingConfig> {
  if (text === undefined) {
    return { ok: false, message: `${path} is missing: it names the staging project` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: `${path} is not valid JSON` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, message: `${path} must hold one JSON object` };
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (CONFIG_KEYS.has(key)) continue;
    if (SECRET_KEY_RE.test(key)) {
      return {
        ok: false,
        message: `${path} has a key "${key}": the file holds names only, never a token. Remove it and use --token-file.`,
      };
    }
    return { ok: false, message: `${path} has an unknown key "${key}"` };
  }
  const { stratumUrl, project, repo } = object;
  if (typeof stratumUrl !== "string" || typeof project !== "string" || typeof repo !== "string") {
    return {
      ok: false,
      message: `${path} needs "stratumUrl", "project" and "repo", each a string`,
    };
  }
  if (sameName(project, PLACEHOLDER_PROJECT) || sameName(repo, PLACEHOLDER_REPO)) {
    return {
      ok: false,
      message: `${path} still holds the runbook's placeholder. Put the staging project and scratch repository's names in it, or run npm run cutover:dry-run-prepare.`,
    };
  }
  return { ok: true, value: { stratumUrl, project, repo } };
}

/**
 * The staging names and the file they came from: the local file when this
 * working tree has one, the committed file otherwise. The local file is never
 * merged with the committed one: it stands on its own, under the same rules.
 */
export function readStagingConfig(readWorkingFile: (path: string) => string | undefined): {
  path: string;
  config: Parsed<StagingConfig>;
} {
  const local = readWorkingFile(LOCAL_CONFIG_PATH);
  const path = local === undefined ? CONFIG_PATH : LOCAL_CONFIG_PATH;
  const text = local ?? readWorkingFile(CONFIG_PATH);
  return { path, config: parseStagingConfig(text, path) };
}

/**
 * The staging target, or why not. Production's project or repository, in any
 * case, is refused by name; the URL must be exactly staging's origin: https, no
 * user, port, path, query or fragment, whatever its case or trailing slash.
 * Then `resolveTarget` applies `cutover:check`'s own guard without
 * `--production`, which refuses production's names and URL again.
 */
export function resolveStagingTarget(
  config: StagingConfig,
  path: string = CONFIG_PATH,
): Parsed<Target> {
  if (sameName(config.project.trim(), PRODUCTION_PROJECT)) {
    return {
      ok: false,
      message: `${path}: ${PRODUCTION_PROJECT} is production: the dry run is staging only`,
    };
  }
  if (sameName(config.repo.trim(), PRODUCTION_REPO)) {
    return {
      ok: false,
      message: `${path}: ${PRODUCTION_REPO} is production: the dry run is staging only`,
    };
  }
  let url: URL;
  try {
    url = new URL(config.stratumUrl);
  } catch {
    return { ok: false, message: `${path}: stratumUrl must be ${STAGING_URL}` };
  }
  const bare =
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    (url.pathname === "/" || url.pathname === "") &&
    url.search === "" &&
    url.hash === "";
  if (!bare || url.origin !== STAGING_URL) {
    return {
      ok: false,
      message: `${path}: stratumUrl must be ${STAGING_URL}, the dry run is staging only`,
    };
  }
  return resolveTarget({
    project: config.project,
    repo: config.repo,
    stratumUrl: STAGING_URL,
    production: false,
  });
}

// ---------------------------------------------------------------------------
// The steps, as data: `--plan` describes them, a run carries them out
// ---------------------------------------------------------------------------

interface Verdict {
  status: Status;
  check: string;
  detail: string;
  /** Text printed under the verdict, such as the policy file's merge block. */
  note?: string;
  /** End the step here, without its check. */
  stop?: boolean;
}

/** What one step's actions learn, for the ones after. */
interface StepState {
  /** Stratum's `main`, written down before the rollback's syncs. */
  mainBefore?: string;
  mirror?: Record<string, unknown>;
  changeId?: string;
}

type Method = "GET" | "PUT" | "POST";

type Action =
  | {
      kind: "person";
      source: string;
      what: string;
      commands: string[];
      /** Step 7, item 1: ask for the change id `stratum change create` printed. */
      askChange?: boolean;
    }
  | {
      kind: "call";
      source: string;
      method: Method;
      path: string;
      body?: Record<string, unknown>;
      judge: (reply: Reply, state: StepState) => Verdict[];
    }
  | { kind: "sync"; source: string; mode: "final" | "rollback-5" | "rollback-7" }
  | { kind: "mirror-wait"; source: string }
  | { kind: "note"; text: string };

interface StepDefinition {
  title: string;
  actions: Action[];
  check: Point;
}

// The runbook's GitHub commands, as written there (tests check each line is).
const STEP_1_ITEMS_1_2 = ['gh pr list -R "$REPO" --state open'];
const STEP_1_ITEMS_3_5 = [
  `RULESET_ID=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Protect Main") | .id')`,
  'gh api "repos/$REPO/rulesets/$RULESET_ID" > protect-main-before.json',
  'gh variable list -R "$REPO" > repo-variables-before.txt',
  [
    "jq '{name, target, enforcement, conditions, bypass_actors: [],",
    '     rules: (.rules + [{"type": "update", "parameters": {"update_allows_fetch_and_merge": false}}])}\' \\',
    "  protect-main-before.json \\",
    '  | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -',
  ].join("\n"),
  'gh variable set RELEASE_AUTOPILOT --body off -R "$REPO"',
  'gh variable set WORKSHOP --body off -R "$REPO"',
];
const STEP_4_ITEMS = [
  [
    'APP_ID=$(gh api "repos/$REPO/rulesets/$RULESET_ID" \\',
    '  --jq \'.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[] | select(.context == "stratum/evaluation") | .integration_id\')',
    'echo "$APP_ID"',
  ].join("\n"),
  [
    `FORCE_ID=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Block force pushes on main") | .id')`,
    'if [ -z "$FORCE_ID" ]; then',
    `  gh api -X POST "repos/$REPO/rulesets" --input - <<'EOF'`,
    "{",
    '  "name": "Block force pushes on main",',
    '  "target": "branch",',
    '  "enforcement": "active",',
    '  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },',
    '  "rules": [ { "type": "non_fast_forward" } ],',
    '  "bypass_actors": []',
    "}",
    "EOF",
    `  FORCE_ID=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "Block force pushes on main") | .id')`,
    "fi",
    `gh api "repos/$REPO/rulesets/$FORCE_ID" --jq '{enforcement, rules: [.rules[].type], bypass_actors}'`,
  ].join("\n"),
  [
    'gh api "repos/$REPO/rulesets/$RULESET_ID" > protect-main-frozen.json',
    `jq --argjson app "$APP_ID" '{name, target, enforcement, conditions,`,
    '     rules: [.rules[] | select(.type != "non_fast_forward")],',
    '     bypass_actors: [{"actor_id": $app, "actor_type": "Integration", "bypass_mode": "always"}]}\' \\',
    "  protect-main-frozen.json \\",
    '  | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -',
  ].join("\n"),
];
const STEP_6_CHECK = [
  [
    'gh workflow list -R "$REPO" --all --json name,state \\',
    `  --jq '.[] | select(.name == "CI - Main Branch" or .name == "Release Autopilot" or .name == "Release") | "\\(.name): \\(.state)"'`,
  ].join("\n"),
];
const STEP_7_ITEM_1 = [
  [
    'git clone --depth 1 "https://github.com/$REPO.git" cutover && cd cutover',
    "git add docs/developer/forge-mode-cutover.md",
    'stratum workspace create "$PROJECT" --name cutover-log',
    'stratum commit --project "$PROJECT" --workspace cutover-log -m "Record the forge mode cutover"',
    'stratum change create --project "$PROJECT" --workspace cutover-log --wait',
  ].join("\n"),
];
const STEP_7_ITEM_6 = ['gh variable set RELEASE_AUTOPILOT --body on -R "$REPO"'];
const ROLLBACK_STEP_4 = [
  [
    "jq '{name, target, enforcement, conditions, rules, bypass_actors}' protect-main-frozen.json \\",
    '  | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -',
  ].join("\n"),
];
const ROLLBACK_STEP_1 = [
  [
    "jq '{name, target, enforcement, conditions, rules, bypass_actors}' protect-main-before.json \\",
    '  | gh api -X PUT "repos/$REPO/rulesets/$RULESET_ID" --input -',
  ].join("\n"),
];

const MIRROR_NOT_READY =
  "don't disable the mirror yet: Stratum's main may hold merges GitHub doesn't have. Keep the merge freeze, read lastError and fix its cause, queue the push again (curl -s -X POST \"$STRATUM_URL/api/projects/$PROJECT/mirror/resume\" -K \"$STRATUM_AUTH\"), wait for ok with pending false and lastPushedSha equal to Stratum's main, then run this rollback again";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
function short(sha: unknown): string {
  return typeof sha === "string" && sha !== "" ? sha.slice(0, 12) : "none";
}
function mainOid(reply: Reply): string | undefined {
  const branches = field(reply.body, "branches");
  if (reply.status !== 200 || !Array.isArray(branches)) return undefined;
  const oid = field(
    branches.find((branch) => field(branch, "name") === "main"),
    "oid",
  );
  return typeof oid === "string" ? oid : undefined;
}

/** The merge freeze answer, set (`expect` true) or lifted. */
function judgeFreeze(expect: boolean, check: string) {
  return (reply: Reply): Verdict[] => {
    if (reply.status !== 200 || field(reply.body, "frozen") !== expect) {
      return [
        {
          status: "fail",
          check,
          detail:
            reply.status === 200
              ? `answered "frozen": ${JSON.stringify(field(reply.body, "frozen") ?? null)}, expected ${expect}`
              : describeFailure(reply, "the merge freeze", "set"),
          stop: true,
        },
      ];
    }
    const verdicts: Verdict[] = [
      { status: "pass", check, detail: expect ? "merges are frozen" : "merges are open" },
    ];
    const settled = field(reply.body, "settled");
    if (expect && settled === false) {
      verdicts.push({
        status: "by hand",
        check: "Freeze settled",
        detail:
          '"settled": false: read Stratum\'s main now, wait a minute, and read it again; no merge should have landed',
      });
    }
    const landed = field(reply.body, "landedWhileFreezing");
    if (expect && Array.isArray(landed) && landed.length > 0) {
      const truncated = field(reply.body, "landedTruncated") === true;
      verdicts.push({
        status: "by hand",
        check: "Landed while freezing",
        detail: `${landed.map(String).join(", ")}${truncated ? " and more" : ""}: look at them and decide what to do before step 2`,
      });
    }
    return verdicts;
  };
}

function mirrorState(mirror: Record<string, unknown> | null | undefined): {
  ready: boolean;
  detail: string;
} {
  if (!mirror) return { ready: false, detail: "no mirror configured" };
  const ready = mirror.state === "ok" && mirror.pending === false;
  const lastError = typeof mirror.lastError === "string" ? `; lastError: ${mirror.lastError}` : "";
  return {
    ready,
    detail: `state ${JSON.stringify(mirror.state ?? null)}, pending ${JSON.stringify(mirror.pending ?? null)}, lastPushedSha ${short(mirror.lastPushedSha)}${lastError}`,
  };
}

/** The runbook's "Rolling back the whole cutover", from after step 5 or step 7. */
function rollbackActions(target: Target, mode: "rollback-5" | "rollback-7"): Action[] {
  return [
    {
      kind: "call",
      source: "Rolling back, item 1",
      method: "PUT",
      path: projectPath(target, "/merge-freeze"),
      body: { ...ROLLBACK_FREEZE_BODY },
      judge: judgeFreeze(true, "Merge freeze set again"),
    },
    { kind: "note", text: "Step 6's rollback: nothing to undo." },
    {
      kind: "call",
      source: "Step 5 Rollback",
      method: "GET",
      path: projectPath(target, "/mirror"),
      judge: (reply, state) => {
        const read = mirrorFromReply(reply);
        if (read.mirror === undefined) {
          return [
            { status: "fail", check: "Mirror", detail: read.error ?? "unreadable", stop: true },
          ];
        }
        const { ready, detail } = mirrorState(read.mirror);
        if (!ready || !read.mirror) {
          return [
            {
              status: "fail",
              check: "Mirror ok",
              detail: `${detail}: ${MIRROR_NOT_READY}`,
              stop: true,
            },
          ];
        }
        state.mirror = read.mirror;
        return [{ status: "pass", check: "Mirror ok", detail }];
      },
    },
    {
      kind: "call",
      source: "Step 5 Rollback",
      method: "GET",
      path: projectPath(target, "/branches"),
      judge: (reply, state) => {
        const oid = mainOid(reply);
        if (!oid) {
          return [
            {
              status: "fail",
              check: "Stratum main",
              detail: describeFailure(reply, "Stratum's branches"),
              stop: true,
            },
          ];
        }
        state.mainBefore = oid;
        const pushed = state.mirror?.lastPushedSha;
        if (pushed !== oid) {
          return [
            {
              status: "fail",
              check: "Mirror pushed Stratum's main",
              detail: `lastPushedSha ${short(pushed)}, Stratum main ${short(oid)}: ${MIRROR_NOT_READY}`,
              stop: true,
            },
          ];
        }
        return [
          {
            status: "pass",
            check: "Mirror pushed Stratum's main",
            detail: `${oid}: written down, the syncs below must leave it there`,
          },
        ];
      },
    },
    {
      kind: "call",
      source: "Step 5 Rollback",
      method: "PUT",
      path: projectPath(target, "/mirror"),
      body: mirrorOffBody(target.repo),
      judge: (reply) => {
        const read = mirrorFromReply(reply);
        const off = read.mirror && read.mirror.enabled === false;
        return [
          off
            ? { status: "pass", check: "Mirror disabled", detail: "back in layer mode" }
            : {
                status: "fail",
                check: "Mirror disabled",
                detail: read.error ?? describeFailure(reply, "the mirror", "disable"),
                stop: true,
              },
        ];
      },
    },
    { kind: "sync", source: "Step 5 Rollback", mode },
    {
      kind: "call",
      source: "Step 5 Rollback",
      method: "GET",
      path: projectPath(target, "/branches"),
      judge: (reply, state) => {
        const oid = mainOid(reply);
        const same = oid !== undefined && oid === state.mainBefore;
        // A main that moved, or can't be read, stops the rollback here: the
        // freeze stays on and nothing on GitHub is undone until a person has
        // looked at what changed.
        return [
          {
            status: same ? "pass" : "fail",
            check: "Stratum main unchanged",
            detail: oid
              ? same
                ? `${oid}, as written down`
                : `${short(oid)}, written down ${short(state.mainBefore)}; the freeze stays on until someone has looked`
              : describeFailure(reply, "Stratum's branches"),
            ...(same ? {} : { stop: true }),
          },
        ];
      },
    },
    {
      kind: "call",
      source: "Step 5 Rollback",
      method: "GET",
      path: projectPath(target, "/changes?status=external"),
      judge: (reply) => {
        const changes = field(reply.body, "changes");
        if (reply.status !== 200 || !Array.isArray(changes)) {
          return [
            {
              status: "fail",
              check: "External changes",
              detail: describeFailure(reply, "external changes"),
            },
          ];
        }
        const ids = changes.map((change) => String(field(change, "id") ?? "?"));
        return [
          ids.length === 0
            ? { status: "pass", check: "External changes", detail: "none" }
            : {
                status: "by hand",
                check: "External changes",
                detail: `${ids.join(", ")}: reject each on its change page (its pull request stays open on GitHub)`,
              },
        ];
      },
    },
    {
      kind: "person",
      source: "Step 4 Rollback",
      what: "Undo step 4: put back the frozen Protect Main ruleset, which leaves main locked for everyone. Leave Block force pushes on main in place.",
      commands: ROLLBACK_STEP_4,
    },
    {
      kind: "person",
      source: "Step 1 Rollback",
      what: 'Undo step 1 on GitHub: put the saved Protect Main ruleset back, and RELEASE_AUTOPILOT and WORKSHOP to the values in repo-variables-before.txt (gh variable set NAME --body VALUE -R "$REPO", or gh variable delete NAME -R "$REPO" for one that was not set before). The freeze in Stratum is lifted next, then announce that merging is open again.',
      commands: ROLLBACK_STEP_1,
    },
    {
      kind: "call",
      source: "Step 1 Rollback",
      method: "PUT",
      path: projectPath(target, "/merge-freeze"),
      body: { ...UNFREEZE_BODY },
      judge: judgeFreeze(false, "Merge freeze lifted"),
    },
  ];
}

export function stepDefinition(step: DryRunStep, target: Target): StepDefinition {
  switch (step) {
    case "1":
      return {
        title: "Freeze merges on GitHub and in Stratum",
        check: "step-1",
        actions: [
          {
            kind: "person",
            source: "Step 1, items 1 and 2",
            what: "Announce the freeze to everyone who merges and to every agent operator. Bring open pull requests to zero: merge each one that is ready, close the rest.",
            commands: STEP_1_ITEMS_1_2,
          },
          {
            kind: "call",
            source: "Step 1, item 2",
            method: "GET",
            path: projectPath(target, "/changes?status=promoted"),
            judge: (reply) => {
              const changes = field(reply.body, "changes");
              if (reply.status !== 200 || !Array.isArray(changes)) {
                return [
                  {
                    status: "fail",
                    check: "Promoted changes",
                    detail: describeFailure(reply, "promoted changes"),
                  },
                ];
              }
              return [
                changes.length === 0
                  ? { status: "pass", check: "Promoted changes", detail: "0" }
                  : {
                      status: "by hand",
                      check: "Promoted changes",
                      detail: `${changes.length} still promoted: merge or close each pull request`,
                    },
              ];
            },
          },
          {
            kind: "person",
            source: "Step 1, items 3 to 5",
            what: "Save the ruleset and repository variables, lock main for everyone, and stop the automation that merges or releases on GitHub. Keep the saved files until the 30 days are over.",
            commands: STEP_1_ITEMS_3_5,
          },
          {
            kind: "call",
            source: "Step 1, item 6",
            method: "PUT",
            path: projectPath(target, "/merge-freeze"),
            body: { ...FREEZE_BODY },
            judge: judgeFreeze(true, "Merge freeze"),
          },
        ],
      };
    case "2":
      return {
        title: "Final sync",
        check: "step-2",
        actions: [{ kind: "sync", source: "Step 2", mode: "final" }],
      };
    case "3":
      return {
        title: "Check the merge settings",
        check: "step-3",
        actions: [
          {
            kind: "call",
            source: "Step 3",
            method: "GET",
            path: projectPath(target, "/content?path=.stratum/policy.yaml"),
            judge: (reply) => {
              const value = field(reply.body, "value");
              if (reply.status !== 200 || typeof value !== "string") {
                return [
                  {
                    status: "fail",
                    check: ".stratum/policy.yaml",
                    detail: describeFailure(reply, "the policy file"),
                  },
                ];
              }
              return [
                {
                  status: "pass",
                  check: ".stratum/policy.yaml",
                  detail: "read; its github_checks entry and merge block are below",
                  note: policyExcerpt(value),
                },
              ];
            },
          },
          {
            kind: "call",
            source: "Step 3",
            method: "GET",
            path: projectPath(target, "/content?path=.stratum/ci.yaml"),
            judge: (reply) => [
              reply.status === 404
                ? { status: "pass", check: ".stratum/ci.yaml", detail: "404: the file is gone" }
                : {
                    status: "fail",
                    check: ".stratum/ci.yaml",
                    detail:
                      reply.status === 200
                        ? "still on Stratum's main: step 0 is not done"
                        : describeFailure(reply, "the file"),
                  },
            ],
          },
        ],
      };
    case "4":
      return {
        title: "Lock GitHub main to the mirror's App",
        check: "step-4",
        actions: [
          {
            kind: "person",
            source: "Step 4",
            what: "GitHub only. Find the App's id and confirm it on the staging App's settings page, make sure Block force pushes on main is in place, then make the App the only bypass actor on Protect Main. Check that the break-glass runbook's section for our mirror still matches.",
            commands: STEP_4_ITEMS,
          },
        ],
      };
    case "5":
      return {
        title: "Turn on the push mirror",
        check: "step-5",
        actions: [
          {
            kind: "call",
            source: "Step 5",
            method: "PUT",
            path: projectPath(target, "/mirror"),
            body: mirrorOnBody(target.repo),
            judge: (reply) => {
              const read = mirrorFromReply(reply);
              const on = read.mirror && read.mirror.enabled === true;
              return [
                on
                  ? { status: "pass", check: "Mirror set up", detail: `enabled for ${target.repo}` }
                  : {
                      status: "fail",
                      check: "Mirror set up",
                      detail: `${describeFailure(reply, "the mirror", "set up")} (a refusal names what is missing: not-installed, not-authorized, no-permission, taken)`,
                      stop: true,
                    },
              ];
            },
          },
          { kind: "mirror-wait", source: "Step 5 Check" },
          {
            kind: "call",
            source: "Step 5 Check",
            method: "POST",
            path: projectPath(target, "/sync"),
            judge: (reply) => {
              const refused =
                reply.status === 409 && field(reply.body, "code") === "PUSH_MIRROR_ENABLED";
              return [
                {
                  status: refused ? "pass" : "fail",
                  check: "Sync is refused",
                  detail: refused
                    ? "409 PUSH_MIRROR_ENABLED"
                    : `expected 409 PUSH_MIRROR_ENABLED; ${reply.status === 200 ? "answered 200" : describeFailure(reply, "the sync", "send")}`,
                },
              ];
            },
          },
        ],
      };
    case "6":
      return {
        title: "Keep deploys and releases on GitHub Actions",
        check: "step-6",
        actions: [
          {
            kind: "person",
            source: "Step 6",
            what: "Nothing changes on GitHub for this step: leave the deploy and release workflows as they are. Their states are read by the check below; the command is the same read.",
            commands: STEP_6_CHECK,
          },
        ],
      };
    case "7":
      return {
        title: "Merge the first change through Stratum",
        check: "step-7",
        actions: [
          {
            kind: "person",
            source: "Step 7, item 1",
            what: `Make a small change in a workspace of ${target.project} and open it as a change: add today's row to the cutover log, stage it, then run the stratum commands (signed in to staging).`,
            commands: STEP_7_ITEM_1,
            askChange: true,
          },
          {
            kind: "call",
            source: "Step 7, item 2",
            method: "PUT",
            path: projectPath(target, "/merge-freeze"),
            body: { ...UNFREEZE_BODY },
            judge: judgeFreeze(false, "Merge freeze lifted"),
          },
          {
            kind: "person",
            source: "Step 7, items 3 to 5",
            what: "Wait for the change's GitHub checks (Lint, Type Check, Unit Tests, Integration Tests) to pass on its draft checks pull request. The second maintainer approves it on its change page, signed in to Stratum in the browser (an API token's approval is refused with 403 SESSION_REQUIRED), then merges it. Announce that merging is open, in Stratum only.",
            commands: [],
          },
          {
            kind: "person",
            source: "Step 7, item 6",
            what: "Turn Release Autopilot's scheduled runs back on (the Workshop stays off).",
            commands: STEP_7_ITEM_6,
          },
          { kind: "mirror-wait", source: "Step 7 Check" },
        ],
      };
    case "rollback-5":
      return {
        title: "Roll back the whole cutover, from the state after step 5",
        check: "rolled-back",
        actions: rollbackActions(target, "rollback-5"),
      };
    case "rollback-7":
      return {
        title: "Roll back the whole cutover, from the state after step 7",
        check: "rolled-back",
        actions: rollbackActions(target, "rollback-7"),
      };
  }
}

/** The commands a step prints for a person, as the runbook writes them. */
export function personCommands(step: DryRunStep): string[] {
  const target: Target = {
    stratumUrl: STAGING_URL,
    project: "@scratch/example",
    namespace: "@scratch",
    slug: "example",
    repo: "owner/example",
    owner: "owner",
    name: "example",
    production: false,
  };
  return stepDefinition(step, target).actions.flatMap((action) =>
    action.kind === "person" ? action.commands : [],
  );
}

/** The runbook's `sed -n '/type: github_checks/,/^[a-z]/p;/^merge:/,$p'`. */
export function policyExcerpt(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inChecks = false;
  let inMerge = false;
  for (const line of lines) {
    if (inMerge) {
      out.push(line);
      continue;
    }
    if (/^merge:/.test(line)) {
      inMerge = true;
      inChecks = false;
      out.push(line);
      continue;
    }
    if (inChecks) {
      out.push(line);
      if (/^[a-z]/.test(line)) inChecks = false;
      continue;
    }
    if (line.includes("type: github_checks")) {
      inChecks = true;
      out.push(line);
    }
  }
  return out.join("\n").trimEnd();
}

// ---------------------------------------------------------------------------
// Results and the cutover log row
// ---------------------------------------------------------------------------

export type StepResult = "pass" | "fail" | "stopped";

interface StoredStep {
  result: StepResult;
  at: string;
  change?: string;
}

interface StoredResults {
  version: 1;
  project: string;
  repo: string;
  steps: Partial<Record<DryRunStep, StoredStep>>;
}

const RESULT_VALUES: ReadonlySet<string> = new Set(["pass", "fail", "stopped"]);

/** The results file for this target; another target's, or an unreadable one, starts afresh. */
export function readResults(text: string | undefined, target: Target): StoredResults {
  const fresh: StoredResults = {
    version: 1,
    project: target.project,
    repo: target.repo,
    steps: {},
  };
  if (text === undefined) return fresh;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fresh;
  }
  if (
    field(value, "version") !== 1 ||
    !sameName(String(field(value, "project")), target.project) ||
    !sameName(String(field(value, "repo")), target.repo)
  ) {
    return fresh;
  }
  const steps = field(value, "steps");
  for (const step of DRY_RUN_STEPS) {
    const entry = field(steps, step);
    const result = field(entry, "result");
    const at = field(entry, "at");
    if (typeof result !== "string" || !RESULT_VALUES.has(result) || typeof at !== "string")
      continue;
    const stored: StoredStep = { result: result as StepResult, at };
    const change = field(entry, "change");
    if (typeof change === "string" && CHANGE_ID_RE.test(change)) stored.change = change;
    fresh.steps[step] = stored;
  }
  return fresh;
}

function cell(text: string): string {
  return text.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The row for the runbook's cutover log: Date, Run, Operator, Staging project
 * and scratch repository, Result, Notes / issue. The result is `Pass` only when
 * every step passed, which is what the production preflight looks for.
 */
export function logRow(results: StoredResults, operator: string, today: Date): string {
  const parts = DRY_RUN_STEPS.map((step) => {
    const entry = results.steps[step];
    if (!entry) return `${step} not run`;
    return `${step} ${entry.result}${entry.change ? ` (${entry.change})` : ""}`;
  });
  const entries = DRY_RUN_STEPS.map((step) => results.steps[step]);
  const result = entries.some((entry) => entry && entry.result !== "pass")
    ? "Fail"
    : entries.every((entry) => entry?.result === "pass")
      ? "Pass"
      : "Incomplete";
  const cells = [
    localDate(today),
    "Dry run",
    operator,
    `${results.project}, ${results.repo}`,
    result,
    `${parts.join(", ")}; npm run cutover:dry-run`,
  ];
  return `| ${cells.map(cell).join(" | ")} |`;
}

// ---------------------------------------------------------------------------
// Running a step
// ---------------------------------------------------------------------------

export interface DryRunIo {
  env: Readonly<Record<string, string | undefined>>;
  tokenFs: TokenFileSystem;
  /** A file of this working tree, by repository-relative path, or undefined if absent. */
  readWorkingFile: (path: string) => string | undefined;
  listWorkflowFiles: () => string[];
  /** Runs `gh` with these arguments, no shell. */
  gh: (args: readonly string[]) => GhRun;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Prints the question and resolves with the line typed, or null at end of input. */
  prompt: (question: string) => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  print: (text: string) => void;
  error: (text: string) => void;
  now: () => Date;
  readResults: () => string | undefined;
  writeResults: (text: string) => void;
  /** The checks; `runChecks` unless a test stands in for it. */
  runCheck?: (point: Point, target: Target, deps: CheckDeps) => Promise<CheckReport>;
  /** Step 1's saved files, for the rollbacks' `rolled-back` check (SI-446). */
  readSavedFile?: CheckDeps["readSavedFile"];
  /** Where `readSavedFile` looks, for that check's messages. */
  savedDir?: string;
}

/** A Stratum call with the token in the header only, following no redirect. */
async function stratumCall(
  io: DryRunIo,
  target: Target,
  token: string,
  method: Method,
  path: string,
  body?: Record<string, unknown>,
): Promise<Reply> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };
  // The runbook sends the JSON content type on every write: without it the
  // sync route takes the request for the settings form (gap 14).
  if (method !== "GET") headers["Content-Type"] = "application/json";
  const init: RequestInit = { method, headers, redirect: "error" };
  if (body !== undefined) init.body = JSON.stringify(body);
  try {
    return await replyFromResponse(await io.fetch(`${target.stratumUrl}${path}`, init));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 0, body: null, error: `request failed: ${reason}` };
  }
}

function line(verdict: Verdict, source: string): string {
  return `${`[${verdict.status}]`.padEnd(10)}${verdict.check}: ${verdict.detail} (runbook: ${source})`;
}

function describeAction(action: Action, target: Target): string[] {
  const url = (path: string) => `${target.stratumUrl}${path}`;
  switch (action.kind) {
    case "person":
      return [
        `You (${action.source}): ${action.what}`,
        ...action.commands.flatMap((command) => command.split("\n").map((l) => `    ${l}`)),
        action.askChange
          ? "  then paste the change id that stratum change create printed and press Enter"
          : "  then press Enter",
      ];
    case "call": {
      const lines = [`  ${action.method} ${url(action.path)}`];
      if (action.method !== "GET") lines.push("      Content-Type: application/json");
      if (action.body !== undefined) lines.push(`      body: ${JSON.stringify(action.body)}`);
      lines.push(`      (runbook: ${action.source})`);
      return lines;
    }
    case "sync":
      return [
        `  POST ${url(projectPath(target, "/sync"))}`,
        "      Content-Type: application/json",
        `      repeated ${SYNC_WAIT_MS / 1000} s apart until "hasUpdates": false, at most ${SYNC_TRIES} tries${
          action.mode === "rollback-7"
            ? `; one "hasUpdates": true for Stratum's own main is expected (gap 16)`
            : action.mode === "rollback-5"
              ? '; any "hasUpdates": true fails, since nothing merged in Stratum'
              : ""
        }`,
        `      (runbook: ${action.source})`,
      ];
    case "mirror-wait":
      return [
        `  GET ${url(projectPath(target, "/mirror"))}`,
        `      repeated ${MIRROR_WAIT_MS / 1000} s apart until "state": "ok" and "pending": false, at most ${MIRROR_TRIES} tries`,
        `      (runbook: ${action.source})`,
      ];
    case "note":
      return [`  ${action.text}`];
  }
}

interface RunContext {
  io: DryRunIo;
  target: Target;
  token: string;
  options: DryRunOptions;
  out: (text: string) => void;
  verdicts: Verdict[];
  state: StepState;
}

function record(ctx: RunContext, verdicts: Verdict[], source: string): boolean {
  let stop = false;
  for (const verdict of verdicts) {
    ctx.verdicts.push(verdict);
    ctx.out(line(verdict, source));
    if (verdict.note) ctx.out(verdict.note.replace(/^/gm, "    "));
    if (verdict.stop) stop = true;
  }
  return stop;
}

/** Carries out one action; true when the step must stop. */
async function runAction(ctx: RunContext, action: Action): Promise<boolean> {
  const { io, target, token, out } = ctx;
  switch (action.kind) {
    case "note":
      out(action.text);
      return false;
    case "person": {
      out("");
      for (const text of describeAction(action, target).slice(0, -1)) out(text);
      if (action.askChange && ctx.options.changeId === undefined) {
        const answer = await io.prompt(
          "Paste the change id that stratum change create printed (chg_...) and press Enter, or press Enter to go on without it; q stops: ",
        );
        if (answer === null || /^q(uit)?$/i.test(answer.trim())) {
          return record(
            ctx,
            [{ status: "fail", check: "Stopped", detail: "no confirmation", stop: true }],
            action.source,
          );
        }
        const pasted = answer.trim();
        if (CHANGE_ID_RE.test(pasted)) ctx.state.changeId = pasted;
        // Never echo what was typed: it could be anything, a token included.
        else if (pasted !== "")
          out("That is not a change id like chg_0123abcd; going on without one.");
        return false;
      }
      if (action.askChange) ctx.state.changeId = ctx.options.changeId;
      const answer = await io.prompt("Press Enter when done, or q to stop: ");
      if (answer === null || /^q(uit)?$/i.test(answer.trim())) {
        return record(
          ctx,
          [{ status: "fail", check: "Stopped", detail: "no confirmation", stop: true }],
          action.source,
        );
      }
      return false;
    }
    case "call": {
      const reply = await stratumCall(io, target, token, action.method, action.path, action.body);
      return record(ctx, action.judge(reply, ctx.state), action.source);
    }
    case "sync":
      return syncUntilCurrent(ctx, action.mode, action.source);
    case "mirror-wait":
      return waitForMirror(ctx, action.source);
  }
}

/** Step 2's "Repeat until the answer has "hasUpdates": false". */
async function syncUntilCurrent(
  ctx: RunContext,
  mode: "final" | "rollback-5" | "rollback-7",
  source: string,
): Promise<boolean> {
  const { io, target, token, out } = ctx;
  let trues = 0;
  for (let attempt = 1; attempt <= SYNC_TRIES; attempt++) {
    if (attempt > 1) await io.sleep(SYNC_WAIT_MS);
    const reply = await stratumCall(io, target, token, "POST", projectPath(target, "/sync"));
    const hasUpdates = field(reply.body, "hasUpdates");
    if (reply.status === 200 && hasUpdates === false) {
      const synced = field(reply.body, "lastSyncedCommit");
      return record(
        ctx,
        [
          {
            status: "pass",
            check: "Sync",
            detail: `"hasUpdates": false after ${attempt} ${attempt === 1 ? "try" : "tries"}${
              typeof synced === "string" ? `; lastSyncedCommit ${synced}` : ""
            }`,
          },
        ],
        source,
      );
    }
    if (reply.status === 200 && hasUpdates === true) {
      trues++;
      const latest = field(reply.body, "latestCommit");
      const behind = JSON.stringify(field(reply.body, "commitsBehind") ?? null);
      const what = `"hasUpdates": true, commitsBehind ${behind}, latestCommit ${short(latest)}`;
      if (mode === "rollback-5") {
        record(
          ctx,
          [
            {
              status: "fail",
              check: "Sync found nothing new",
              detail: `${what}: nothing merged in Stratum since step 2, so GitHub should not look new. If a change merged in Stratum, this is rollback-7.`,
            },
          ],
          source,
        );
      } else if (mode === "rollback-7" && (trues > 1 || latest !== ctx.state.mainBefore)) {
        record(
          ctx,
          [
            {
              status: "fail",
              check: "Sync found nothing new",
              detail: `${what}: only one true answer, for Stratum's own main ${short(ctx.state.mainBefore)}, is expected (gap 16)`,
            },
          ],
          source,
        );
      } else {
        out(`  sync ${attempt}: ${what}; queued, waiting`);
      }
      continue;
    }
    const message = JSON.stringify(reply.body ?? "");
    if (reply.status === 400 && /already in progress/i.test(message)) {
      out(`  sync ${attempt}: a sync is already in progress; waiting`);
      continue;
    }
    return record(
      ctx,
      [{ status: "fail", check: "Sync", detail: describeFailure(reply, "the sync", "send") }],
      source,
    );
  }
  return record(
    ctx,
    [
      {
        status: "fail",
        check: "Sync",
        detail: `still not "hasUpdates": false after ${SYNC_TRIES} tries; find out why before going on`,
      },
    ],
    source,
  );
}

/** "Within a minute or two the mirror is ok." */
async function waitForMirror(ctx: RunContext, source: string): Promise<boolean> {
  const { io, target, token, out } = ctx;
  let last = "unread";
  for (let attempt = 1; attempt <= MIRROR_TRIES; attempt++) {
    if (attempt > 1) await io.sleep(MIRROR_WAIT_MS);
    const read = mirrorFromReply(
      await stratumCall(io, target, token, "GET", projectPath(target, "/mirror")),
    );
    if (read.mirror === undefined) {
      return record(
        ctx,
        [{ status: "fail", check: "Mirror ok", detail: read.error ?? "unreadable" }],
        source,
      );
    }
    const { ready, detail } = mirrorState(read.mirror);
    last = detail;
    if (ready) return record(ctx, [{ status: "pass", check: "Mirror ok", detail }], source);
    const state = read.mirror?.state;
    if (state === "diverged" || state === "failed") {
      return record(
        ctx,
        [
          {
            status: "fail",
            check: "Mirror ok",
            detail: `${detail}: read lastError${state === "diverged" ? "; GitHub moved, roll back" : ""}`,
          },
        ],
        source,
      );
    }
    out(`  mirror ${attempt}: ${detail}; waiting`);
  }
  return record(
    ctx,
    [{ status: "fail", check: "Mirror ok", detail: `not ok after ${MIRROR_TRIES} tries: ${last}` }],
    source,
  );
}

function operatorLogin(io: DryRunIo): string {
  try {
    const reply = ghGet(io, "user");
    const login = field(reply.body, "login");
    if (reply.status === 200 && typeof login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(login)) {
      return login;
    }
  } catch {
    // The row still prints, with a placeholder.
  }
  return "<operator>";
}

function printRow(io: DryRunIo, out: (text: string) => void, results: StoredResults): void {
  out("");
  out(`Cutover log row (paste it into ${RUNBOOK}, "Cutover log", once every step has run):`);
  out(logRow(results, operatorLogin(io), io.now()));
}

/** Run `npm run cutover:dry-run` with these arguments; returns the exit code. */
export async function runDryRunCommand(argv: readonly string[], io: DryRunIo): Promise<number> {
  let token: string | undefined;
  const out = (text: string) => io.print(redact(text, token));
  const refuse = (message: string): number => {
    io.error(redact(`cutover:dry-run: ${message}\n\n${DRY_RUN_USAGE}`, token));
    return 2;
  };
  const parsed = parseDryRunArgs(argv);
  if (!parsed.ok) return refuse(parsed.message);
  const options = parsed.value;
  const { path, config } = readStagingConfig(io.readWorkingFile);
  if (!config.ok) return refuse(config.message);
  const resolved = resolveStagingTarget(config.value, path);
  if (!resolved.ok) return refuse(resolved.message);
  const target = resolved.value;

  if (options.step === "log") {
    printRow(io, out, readResults(io.readResults(), target));
    return 0;
  }
  const step = options.step;
  const definition = stepDefinition(step, target);
  const header = `Cutover dry run, step ${step}: ${definition.title}, on ${target.project} and ${target.repo} at ${target.stratumUrl}`;

  if (options.plan) {
    out(`${header}\nPlan only: nothing is sent.\n`);
    for (const action of definition.actions)
      for (const text of describeAction(action, target)) out(text);
    out("");
    out(
      `Then the ${definition.check} checks of npm run cutover:check (read-only): npm run cutover:check -- ${definition.check} --project ${target.project} --repo ${target.repo} --stratum-url ${target.stratumUrl}`,
    );
    return 0;
  }

  const usesStratum =
    definition.actions.some((action) => action.kind !== "person" && action.kind !== "note") ||
    needsToken(definition.check);
  if (usesStratum || options.tokenFile !== undefined) {
    const read = readToken(options.tokenFile, { ...io.env }, io.tokenFs);
    if (!read.ok) return refuse(read.message);
    token = read.value;
  }

  const ctx: RunContext = {
    io,
    target,
    token: token ?? "",
    options,
    out,
    verdicts: [],
    state: {},
  };
  let stopped = false;
  let report: CheckReport | undefined;
  try {
    out(header);
    for (const action of definition.actions) {
      if (await runAction(ctx, action)) {
        stopped = true;
        break;
      }
    }
    if (!stopped) {
      const deps: CheckDeps = {
        gh: io.gh,
        fetch: io.fetch,
        readWorkingFile: io.readWorkingFile,
        listWorkflowFiles: io.listWorkflowFiles,
      };
      if (io.readSavedFile !== undefined) deps.readSavedFile = io.readSavedFile;
      if (io.savedDir !== undefined) deps.savedDir = io.savedDir;
      if (token !== undefined) deps.token = token;
      if (ctx.state.changeId !== undefined) deps.changeId = ctx.state.changeId;
      out("");
      report = await (io.runCheck ?? runChecks)(definition.check, target, deps);
      out(formatReport(target, definition.check, report, token));
    }
  } catch (error) {
    out(`stopped early: ${error instanceof Error ? error.message : String(error)}`);
    stopped = true;
  }

  const failed = (results: ReadonlyArray<{ status: Status }>) =>
    results.some((result) => result.status === "fail");
  const result: StepResult = stopped
    ? "stopped"
    : failed(ctx.verdicts) || failed(report?.results ?? ([] as CheckResult[]))
      ? "fail"
      : "pass";
  out("");
  out(`Step ${step}: ${result}`);

  const results = readResults(io.readResults(), target);
  const stored: StoredStep = { result, at: io.now().toISOString() };
  if (step === "7" && ctx.state.changeId !== undefined) stored.change = ctx.state.changeId;
  results.steps[step] = stored;
  io.writeResults(`${JSON.stringify(results, null, 2)}\n`);
  printRow(io, out, results);
  return result === "pass" ? 0 : 1;
}
