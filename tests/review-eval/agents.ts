/**
 * Agentic reviewers for the review eval suite: a reviewer that works in a
 * checkout of the whole repository at the case's commit, as Claude Code or
 * Codex would in a container, instead of a single model call on the diff.
 *
 * Two kinds, chosen by the `--model` value so the workflow's one model input
 * can pick them:
 *
 * - `replay:PATH`: findings an agent already produced outside this runner
 *   (Claude Code, run as a coding agent with the repository checked out),
 *   read from a JSON file and scored here with the same judge and rules as
 *   every other setting. No reviewer is called.
 * - `codex:MODEL[#EFFORT]`: OpenAI's Codex CLI (`codex exec`), run per case in
 *   a snapshot of the repository at the case's commit, read-only sandbox,
 *   through Cloudflare AI Gateway on the suite's Cloudflare token (Unified
 *   Billing, no OpenAI key).
 *
 * Both are eval tooling only: nothing here is used by the gate.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewCase } from "../../src/evaluation/review-eval";
import type { EvalResult } from "../../src/evaluation/types";
import { AppError } from "../../src/utils/errors";
import type { Result } from "../../src/utils/result";

/** One finding as an agent reports it. */
export interface AgentFinding {
  file?: string;
  line?: number;
  endLine?: number;
  severity?: string;
  summary: string;
}

/** What an agentic review of one case came to. */
export interface AgentReview {
  result: Result<EvalResult, AppError>;
  inputTokens: number;
  outputTokens: number;
  /** Cached input tokens, part of `inputTokens`, where the agent reports them. */
  cachedInputTokens?: number;
  /** Dollars at list price, when the agent's tokens can be priced. */
  dollars?: number;
  latencyMs: number;
  /** The findings scored, as the agent gave them (after any verifier, floor and cap). */
  findings?: AgentFinding[];
  /** The first pass's findings, before the verifier, floor and cap. */
  rawFindings?: AgentFinding[];
  /** Wall time of the verifier pass, part of `latencyMs`. */
  verifyMs?: number;
  /** What the agent did for its tokens, first pass then verifier. */
  work?: AgentWork[];
}

export type AgentReviewer = (testCase: ReviewCase) => Promise<AgentReview>;

/** The verdict the suite's own rule gives: only a major or worse finding fails a change. */
export function agentVerdict(findings: readonly AgentFinding[], note: string): EvalResult {
  const blocking = findings.filter((f) => f.severity === "major" || f.severity === "blocker");
  return {
    passed: blocking.length === 0,
    score: blocking.length === 0 ? 1 : 0,
    reason: note,
    // A finding's location goes into its text the way the scorer reads it:
    // `path:start-end`, a path the diff touches.
    issues: findings.map((f) => {
      const where = f.file
        ? `${f.file}${f.line ? `:${f.line}${f.endLine && f.endLine > f.line ? `-${f.endLine}` : ""}` : ""} `
        : "";
      return `${where}[${f.severity ?? "unrated"}] ${f.summary}`;
    }),
  };
}

// ---------------------------------------------------------------- replay

interface ReplayFile {
  reviewer: string;
  cases: Record<
    string,
    {
      findings: AgentFinding[];
      latencyMs: number;
      tokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      dollars?: number;
    }
  >;
}

/** `replay:PATH`: score findings an agent produced elsewhere. */
export function replayReviewer(path: string): { reviewer: AgentReviewer; label: string } {
  const file = JSON.parse(readFileSync(path, "utf8")) as ReplayFile;
  return {
    label: file.reviewer,
    reviewer: async (testCase) => {
      const entry = file.cases[testCase.name];
      if (!entry) {
        return {
          result: { success: false, error: new AppError("no replayed review", "NO_REPLAY") },
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: 0,
        };
      }
      return {
        result: {
          success: true,
          data: agentVerdict(entry.findings, `replayed from ${file.reviewer}`),
        },
        inputTokens: entry.inputTokens ?? entry.tokens ?? 0,
        outputTokens: entry.outputTokens ?? 0,
        ...(entry.dollars !== undefined ? { dollars: entry.dollars } : {}),
        latencyMs: entry.latencyMs,
      };
    },
  };
}

// ---------------------------------------------------------------- codex

/** Pinned so a run is repeatable; the latest on npm on Dec 9, 2026. */
export const CODEX_VERSION = "0.175.0";

/** npx's cache for the Codex CLI, shared by installCodex and every case, apart from the runner's own. */
const CODEX_NPM_CACHE = join(tmpdir(), "stratum-review-eval-npm-cache");

/**
 * List prices, USD per million tokens (OpenAI's API pricing page, standard
 * tier, Dec 9, 2026). Cached input is billed at its own rate.
 */
export const CODEX_PRICES: Record<string, { input: number; cached: number; output: number }> = {
  "gpt-6.2-sol": { input: 2, cached: 0.1, output: 10 },
  "gpt-6.2-astra": { input: 8, cached: 0.4, output: 40 },
  "gpt-6.1-terra": { input: 1, cached: 0.05, output: 5 },
};

/**
 * A Codex review's worst cost, for the spend guard. Codex reports its tokens
 * only when the review ends, so a run can't be stopped mid-review at a budget;
 * this is the most a review has used (Dec 9: 1.3M input at high effort) with
 * room, priced with 30% of input uncached (reviews ran 13 to 25%), under the
 * case deadline that `+spend` shortens to five minutes.
 */
export function codexWorstCase(price: { input: number; cached: number; output: number }): number {
  const input = 1_600_000;
  const uncached = input * 0.3;
  return (
    (uncached * price.input + (input - uncached) * price.cached + 16_000 * price.output) / 1_000_000
  );
}

/**
 * What the spend guard holds back for one case: the worst case for every pass
 * it can run (two with `+verify`), scaled to its deadline, since
 * {@link codexWorstCase} is what five minutes can cost.
 */
export function codexReservation(
  price: { input: number; cached: number; output: number },
  options: AgentOptions,
  timeoutMs: number,
): number {
  return codexWorstCase(price) * (options.verify ? 2 : 1) * (timeoutMs / 300_000);
}

/** The task each agent is given: the same brief as the Claude Code run. */
export const AGENT_REVIEW_PROMPT = `You are reviewing one pull request to the Stratum repository, as a senior engineer would. This is an offline evaluation: post nothing anywhere, change no file, and do not use git, the network, or any path outside the current directory.

Inputs, in the current directory:
- pr.md: the pull request's title and description (the author's intent).
- diff.patch: the unified diff under review.
- repo/: the whole repository checked out at the pull request's head commit (the code after the change). Read AGENTS.md there first: it holds the repository's rules for contributors and reviewers (docs, changelog, tests, conventions). For UI files (src/ui/, src/routes/*.tsx, src/middleware/*.tsx, website/) also apply docs/design/DESIGN.md.

Your job: find every real problem in this change that the author should fix before merging. Explore the repository freely to confirm each one: read callers of changed functions, other code paths that should have changed alongside, tests, docs, and the API spec. Look especially for: logic errors and races, behaviour broken for existing callers or old data, state that can go stale, security problems, missing or wrong documentation or OpenAPI updates that AGENTS.md requires, and claims in the description the code does not meet. Report only problems you have confirmed by reading the code; no style nits, no "consider adding a test" unless AGENTS.md requires it, no pre-existing problems the diff does not touch or make worse.

Severity: blocker (breaks the product or security), major (wrong behaviour, data loss or a security gap in normal use), minor (edge case, docs or spec gap, misleading text, small inconsistency), nit (cosmetic).

Answer with JSON only: {"findings":[{"file":"path/as/in/the/diff","line":123,"endLine":130,"severity":"major","summary":"one or two sentences: what is wrong and what it breaks"}]}. file is a path the diff changes when the problem is in a changed file (the root-cause file if the defect spans files); line and endLine are line numbers in the NEW version of that file (0 if none). An empty list is a valid answer when the change is sound.`;

/**
 * The stricter brief (`+strict`), from triaging the Dec 9 Codex run: of 220
 * findings, 1 was wrong but 127 were accurate and not worth a comment or not
 * caused by the change, and "major" was inflated on 60 of 170. It keeps the
 * hunt the same and asks for a short, ranked list with a severity rule that
 * names its trigger.
 */
export const AGENT_STRICT_PROMPT = `${AGENT_REVIEW_PROMPT}

Be strict about what you report. A maintainer reads every finding, so each one costs their time.
- Report only problems the author should fix before merging. Leave out anything accurate but not worth a review comment: wording and naming, cosmetic UI, inputs or timing that would not happen in normal use, defence-in-depth ideas, and "could be clearer" docs. Leave out problems that existed before this change and that it does not make worse.
- major or blocker only when you can name a concrete, ordinary situation in which the code now does the wrong thing (wrong result, lost or exposed data, a security hole, a broken caller or a broken page), and you say that situation in the summary. A gap in docs, OpenAPI or a changelog that AGENTS.md requires is minor. Everything else is minor at most.
- Report at most 5 findings, most important first. If more qualify, keep the 5 that matter most. If nothing qualifies, return an empty list: a clean change is a valid result.`;

/**
 * A sharper severity rule (`+rubric`, SI-105). The strict brief still tagged
 * about half its findings a step too high (Dec 9, round 3), and one inflated
 * `major` fails a clean change. This spells out what "ordinary" means and gives
 * worked examples. The examples are made up, not taken from the eval cases, so
 * the rubric does not teach the answers.
 */
export const AGENT_RUBRIC = `Severity rule, which replaces any severity guidance above:
- blocker: the change breaks the product for everyone, or opens a security hole an outside user can use.
- major: you can finish the sentence "When <an ordinary action>, <the code now does this wrong thing>" and say it in the summary. An ordinary action is something that happens in normal use: a user using a page or the API as documented, a maintainer following the documented flow (merging, re-running a failed job, promoting, deploying), normal traffic or a scheduled job. The wrong thing must be a wrong result, lost or exposed data, a security hole, a broken caller, a broken page or a deploy of the wrong code.
- Not ordinary, so minor at most: two people or two runs acting at nearly the same moment by chance; an operator running a command outside the documented flow, or a token or setting configured wrongly; input the product never produces; a self-hoster's unusual setup; a failure that is loud and harmless (the job fails and nothing changes).
- minor: everything else worth fixing: a docs, OpenAPI or changelog gap, misleading text, a missing diagnostic, an edge case.
- If you hesitate between major and minor, choose minor. A change with only minor findings passes.
Examples (invented, to show the line):
- major: "When a user renames a project, links in old notification emails open a different project's page." Ordinary action, wrong page.
- major: "When a maintainer re-runs the failed nightly export, it exports yesterday's data again under today's date." Re-running is documented, the result is wrong.
- minor: "If an operator sets the queue size to 0, the worker loops." Misconfiguration.
- minor: "If two admins delete the same team in the same second, one sees a 500." Chance timing, nothing lost.
- minor: "The new endpoint is missing from the OpenAPI file." A docs gap, however much AGENTS.md wants it.`;

/** The repository map (`+notes`, SI-105): handed to the agent up front so it explores less. */
export function repoNotes(): string {
  return readFileSync(new URL("repo-notes.md", import.meta.url), "utf8");
}

/** The brief a case is reviewed with, from the options: strict, rubric and notes add to the base. */
export function agentBrief(options: AgentOptions, notes: string = repoNotes()): string {
  const parts = [options.strict ? AGENT_STRICT_PROMPT : AGENT_REVIEW_PROMPT];
  if (options.rubric) parts.push(AGENT_RUBRIC);
  if (options.notes) {
    parts.push(
      `A map of the repository follows, so you can go straight to the files that matter instead of exploring to find them. Trust it for structure; read the code itself for anything you report.\n\n${notes}`,
    );
  }
  return parts.join("\n\n");
}

const FINDINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "line", "endLine", "severity", "summary"],
        properties: {
          file: { type: "string" },
          line: { type: "integer" },
          endLine: { type: "integer" },
          severity: { type: "string", enum: ["blocker", "major", "minor", "nit"] },
          summary: { type: "string" },
        },
      },
    },
  },
};

/** Files that hold the suite's own answers, removed from a case's snapshot unless the diff touches them. */
function isAnswerFile(path: string): boolean {
  return (
    /^tests\/review-eval\/(cases|results|replays)\//.test(path) ||
    path === "docs/developer/review-evals.md"
  );
}

/**
 * A directory holding the repository at the case's commit (no `.git`, so no
 * later history), its diff and its description. Answer files are left out so
 * the reviewer is blind to what the suite expects.
 */
export function caseWorkspace(testCase: ReviewCase): string {
  const sha = testCase.source?.sha;
  if (!sha) throw new Error(`${testCase.name} names no commit`);
  const dir = mkdtempSync(join(tmpdir(), `review-${testCase.name}-`));
  try {
    const repo = join(dir, "repo");
    execFileSync("mkdir", ["-p", repo]);
    const tar = join(dir, "repo.tar");
    execFileSync("git", ["archive", "-o", tar, sha]);
    execFileSync("tar", ["-xf", tar, "-C", repo]);
    rmSync(tar, { force: true });
    const touched = new Set(
      [...testCase.diff.matchAll(/^(?:\+\+\+ b|--- a)\/(.+)$/gm)].map((m) => m[1] ?? ""),
    );
    const files = execFileSync("git", ["ls-tree", "-r", "--name-only", sha], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).split("\n");
    for (const path of files) {
      if (path && isAnswerFile(path) && !touched.has(path)) {
        rmSync(join(repo, path), { force: true });
      }
    }
    writeFileSync(join(dir, "diff.patch"), testCase.diff);
    writeFileSync(
      join(dir, "pr.md"),
      `# ${testCase.title ?? ""}\n\n${testCase.description ?? ""}\n`,
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

/** Run one process, collecting stdout, with a hard deadline. */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    // Its own process group, so a timeout can end npx and the Codex binary under it.
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (code: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      try {
        execFileSync("kill", ["-KILL", "--", `-${child.pid}`], { stdio: "ignore" });
      } catch {
        child.kill("SIGKILL");
      }
      // Don't wait for "close": a surviving grandchild can hold the pipes open.
      settle(null, true);
    }, opts.timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on("close", (code) => settle(code, false));
    // A spawn that fails (ENOENT, EMFILE) emits "error" and may never emit "close".
    child.on("error", (error) => {
      stderr = `${stderr}${error.message}`.slice(-4000);
      settle(null, false);
    });
  });
}

/** Where Codex sends its model calls, and the model id that endpoint takes. */
export interface CodexRoute {
  baseUrl: string;
  model: string;
}

/**
 * The AI Gateway eval runs go through: the one production names in
 * REVIEW_AI_GATEWAY_ID, so its spend limit and logs see eval spend too.
 * `AI_GATEWAY_ID` overrides it for a run.
 */
export const EVAL_AI_GATEWAY_ID = process.env.AI_GATEWAY_ID?.trim() || "stratum-code-review";

/**
 * Find a Cloudflare route that speaks the OpenAI Responses API (the only wire
 * API Codex's custom providers support) for this model on this token: AI
 * Gateway's OpenAI provider path on the operator's gateway, then the REST
 * API's OpenAI-compatible endpoint. Each answer is printed, so a run that
 * finds none says why.
 */
export async function probeCodexRoute(
  accountId: string,
  token: string,
  model: string,
): Promise<CodexRoute> {
  const candidates: CodexRoute[] = [
    {
      baseUrl: `https://gateway.ai.cloudflare.com/v1/${accountId}/${encodeURIComponent(EVAL_AI_GATEWAY_ID)}/openai`,
      model,
    },
    {
      baseUrl: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`,
      model: `openai/${model}`,
    },
  ];
  const tried: string[] = [];
  for (const route of candidates) {
    const response = await fetch(`${route.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: route.model, input: "Reply with OK.", max_output_tokens: 64 }),
    }).catch((error: unknown) => error as Error);
    if (response instanceof Error) {
      tried.push(`${route.baseUrl} (${route.model}): ${response.message}`);
      continue;
    }
    const text = await response.text();
    tried.push(`${route.baseUrl} (${route.model}): HTTP ${response.status} ${text.slice(0, 200)}`);
    if (response.ok) {
      console.log(`codex route      ${route.baseUrl} model ${route.model}`);
      return route;
    }
  }
  throw new Error(
    `no Cloudflare route serves ${model} on the Responses API:\n  ${tried.join("\n  ")}`,
  );
}

/** Severities from most to least serious, for the floor and the cap. */
const SEVERITY_RANK: Record<string, number> = { blocker: 0, major: 1, minor: 2, nit: 3 };

/**
 * Tightening applied to an agent's findings (`+floor=SEV`, `+cap=N`, `+verify`
 * after the model in the workflow's model input): drop findings below a
 * severity, keep only the N most serious, and run a second pass that re-checks
 * each finding against the code and keeps the ones it confirms.
 */
export interface AgentOptions {
  /** `+strict`: the stricter brief ({@link AGENT_STRICT_PROMPT}). */
  strict?: boolean;
  floor?: "blocker" | "major" | "minor" | "nit";
  cap?: number;
  verify?: boolean;
  /** `+spend=DOLLARS`: stop starting cases at this run total. */
  spend?: number;
  /** `+rubric`: the sharper severity rule ({@link AGENT_RUBRIC}). */
  rubric?: boolean;
  /** `+notes`: the repository map ({@link repoNotes}) in the brief, and an exploration budget. */
  notes?: boolean;
  /** `+outlimit=TOKENS`: Codex's `tool_output_token_limit`, the most of one command's output kept. */
  outputLimit?: number;
  /** `+timeout=SECONDS`: a case's deadline, all its passes together. */
  timeoutSeconds?: number;
}

/** Parse one `+suffix` of an agentic model value; false when it is not an agent option. */
export function parseAgentOption(suffix: string, into: AgentOptions): boolean {
  if (suffix === "strict") {
    into.strict = true;
    return true;
  }
  if (suffix === "verify") {
    into.verify = true;
    return true;
  }
  if (suffix === "rubric") {
    into.rubric = true;
    return true;
  }
  if (suffix === "notes") {
    into.notes = true;
    return true;
  }
  const outputLimit = /^outlimit=(\d+)$/.exec(suffix);
  if (outputLimit) {
    into.outputLimit = Number(outputLimit[1]);
    return true;
  }
  const timeout = /^timeout=(\d+)$/.exec(suffix);
  if (timeout) {
    into.timeoutSeconds = Number(timeout[1]);
    return true;
  }
  const floor = /^floor=(blocker|major|minor|nit)$/.exec(suffix);
  if (floor) {
    into.floor = floor[1] as AgentOptions["floor"];
    return true;
  }
  const spend = /^spend=(\d+(?:\.\d+)?)$/.exec(suffix);
  if (spend) {
    into.spend = Number(spend[1]);
    return true;
  }
  const cap = /^cap=(\d+)$/.exec(suffix);
  if (cap) {
    into.cap = Number(cap[1]);
    return true;
  }
  return false;
}

/** The floor and the cap, applied in that order; a stable sort keeps the agent's order within a severity. */
export function tighten(findings: readonly AgentFinding[], options: AgentOptions): AgentFinding[] {
  const rank = (f: AgentFinding) => SEVERITY_RANK[f.severity ?? "nit"] ?? 3;
  const floor = options.floor ? (SEVERITY_RANK[options.floor] ?? 3) : 3;
  const kept = findings.filter((f) => rank(f) <= floor);
  if (options.cap === undefined) return kept;
  return [...kept].sort((a, b) => rank(a) - rank(b)).slice(0, options.cap);
}

/** The verifier's brief: re-check another reviewer's findings, keep only the confirmed ones. */
export const AGENT_VERIFY_PROMPT = `Another reviewer reviewed one pull request to the Stratum repository and reported the findings in findings.json. Your job is to check each one, not to look for new problems. This is an offline evaluation: post nothing, change no file, and do not use git, the network, or any path outside the current directory.

Inputs, in the current directory: pr.md (the pull request's title and description), diff.patch (the diff under review), repo/ (the repository at the pull request's head commit; AGENTS.md there holds the repository's rules), findings.json (the findings to check).

For each finding, read the code it points at and whatever else you need, and keep it only if all of these hold: the problem is real in this code (not a misreading, not prevented elsewhere); the diff introduces it or makes it worse (not pre-existing); it would happen in normal use or breaks a written rule in AGENTS.md (not a far-fetched input or a matter of taste); and an experienced maintainer of this repository would want it fixed before merging. When in doubt, drop it. You may correct a kept finding's severity, file or lines; do not reword it beyond that.

Answer with JSON only: {"findings":[...]} with the kept findings, in the same shape as findings.json. An empty list is a valid answer.`;

/** Where an agent's tokens went: the work behind its cost. */
export interface AgentWork {
  /** Turns Codex reported (`turn.completed`). */
  turns: number;
  /** Shell commands it ran to read the repository. */
  commands: number;
  /** Distinct repository files its commands named. */
  filesOpened: number;
  /** Reasoning items it emitted. */
  reasoningItems: number;
}

interface CodexPass {
  findings?: AgentFinding[];
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  work: AgentWork;
  error?: string;
}

/** Repository paths a shell command names (`repo/src/x.ts`, `src/x.ts`). */
const COMMAND_PATH =
  /(?:^|[\s'"=])(?:\.\/)?(?:repo\/)?((?:src|tests|docs|scripts|migrations|cli|agent|website|ci-executor|\.github|\.stratum)\/[\w./@-]+\.\w+|AGENTS\.md|diff\.patch|pr\.md)/g;

/**
 * The environment Codex runs with: only what npx and Codex need, never the
 * runner's own (a CI job's other credentials stay out of reach of a
 * model-driven process that reads untrusted repository text).
 */
export function codexEnv(home: string, token: string): Record<string, string | undefined> {
  const keep = ["PATH", "TMPDIR", "LANG", "TERM"];
  return {
    ...Object.fromEntries(keep.map((name) => [name, process.env[name]])),
    // Its own HOME and npm cache, so npm and the CLI don't pick up the runner's
    // ~/.npmrc or other home-directory config by default. This is not a
    // filesystem boundary: the process can still read absolute paths.
    HOME: home,
    npm_config_cache: CODEX_NPM_CACHE,
    CODEX_HOME: home,
    // The only credential it gets: the Cloudflare token its model calls go out on.
    CLOUDFLARE_API_KEY: token,
  };
}

/** One `codex exec` in `dir`, answering with findings in the suite's schema. */
async function codexPass(
  dir: string,
  home: string,
  prompt: string,
  token: string,
  timeoutMs: number,
): Promise<CodexPass> {
  rmSync(join(home, "answer.json"), { force: true });
  // The token goes to this one process only, as Codex's CI guidance asks.
  const out = await runProcess(
    "npx",
    [
      "-y",
      `@openai/codex@${CODEX_VERSION}`,
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--output-schema",
      join(home, "schema.json"),
      "-o",
      join(home, "answer.json"),
      prompt,
    ],
    { cwd: dir, env: codexEnv(home, token), timeoutMs },
  );
  const pass: CodexPass = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    work: { turns: 0, commands: 0, filesOpened: 0, reasoningItems: 0 },
  };
  const files = new Set<string>();
  for (const line of out.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
        item?: { type?: string; command?: string };
      };
      if (event.type === "turn.completed" && event.usage) {
        pass.work.turns += 1;
        pass.inputTokens += event.usage.input_tokens ?? 0;
        pass.cachedInputTokens += event.usage.cached_input_tokens ?? 0;
        pass.outputTokens += event.usage.output_tokens ?? 0;
      }
      if (event.type === "item.completed" && event.item?.type === "command_execution") {
        pass.work.commands += 1;
        for (const match of (event.item.command ?? "").matchAll(COMMAND_PATH)) {
          if (match[1]) files.add(match[1]);
        }
      }
      if (event.type === "item.completed" && event.item?.type === "reasoning") {
        pass.work.reasoningItems += 1;
      }
    } catch {
      // not an event line
    }
  }
  pass.work.filesOpened = files.size;
  try {
    const answer = JSON.parse(readFileSync(join(home, "answer.json"), "utf8")) as {
      findings?: AgentFinding[];
    };
    if (answer.findings) pass.findings = answer.findings;
  } catch {
    // no answer file
  }
  if (!pass.findings) {
    const why = out.timedOut ? `timed out after ${timeoutMs} ms` : `exit ${out.code}`;
    pass.error = `codex gave no answer (${why}): ${out.stderr.replace(/\s+/g, " ").slice(-300)}`;
  }
  return pass;
}

/** Fetch and unpack the pinned Codex CLI once, so cases started side by side don't race npx's cache. */
export function installCodex(): void {
  execFileSync("npx", ["-y", `@openai/codex@${CODEX_VERSION}`, "--version"], {
    stdio: "inherit",
    env: codexEnv(tmpdir(), ""),
  });
}

/**
 * `codex:MODEL[#EFFORT][+strict][+rubric][+notes][+outlimit=N][+spend=D][+verify][+floor=SEV][+cap=N]`: Codex CLI in a
 * read-only sandbox over a snapshot of the case's commit, then the optional
 * verifier pass, floor and cap. `rawFindings` is the first pass's answer, so
 * one run also measures the untightened setting.
 */
export function codexReviewer(
  route: CodexRoute,
  priceModel: string,
  effort: string | undefined,
  token: string,
  timeoutMs: number,
  options: AgentOptions = {},
): AgentReviewer {
  const price = CODEX_PRICES[priceModel];
  if (options.spend !== undefined && !price) {
    throw new Error(`+spend needs a price for ${priceModel}`);
  }
  const guard = price
    ? new SpendGuard(options.spend, codexReservation(price, options, timeoutMs))
    : undefined;
  const brief = agentBrief(options);
  return async (testCase) => {
    if (guard && !(await guard.acquire())) {
      return {
        result: {
          success: false,
          error: new AppError(
            `not run: the $${options.spend} spend cap was reached ($${guard.spent.toFixed(4)} spent)`,
            "CODEX_FAILED",
          ),
        },
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
      };
    }
    const ticket = { charged: false };
    try {
      return await reviewWithCodex(testCase, ticket);
    } catch (error) {
      // A throw after model calls may have spent money: count the worst case.
      if (guard && !ticket.charged) guard.charge(undefined);
      throw error;
    } finally {
      guard?.finish();
    }
  };

  async function reviewWithCodex(
    testCase: ReviewCase,
    ticket: { charged: boolean },
  ): Promise<AgentReview> {
    let dir: string;
    try {
      dir = caseWorkspace(testCase);
    } catch (error) {
      // One case's checkout failing must not end the whole run.
      return {
        result: {
          success: false,
          error: new AppError(
            `could not prepare the case's checkout: ${error instanceof Error ? error.message : String(error)}`,
            "CODEX_FAILED",
          ),
        },
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
      };
    }
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    try {
      writeFileSync(
        join(home, "config.toml"),
        [
          'model_provider = "cloudflare-ai-gateway"',
          `model = ${JSON.stringify(route.model)}`,
          ...(effort ? [`model_reasoning_effort = ${JSON.stringify(effort)}`] : []),
          ...(options.outputLimit !== undefined
            ? [`tool_output_token_limit = ${options.outputLimit}`]
            : []),
          "",
          "[model_providers.cloudflare-ai-gateway]",
          'name = "Cloudflare AI Gateway"',
          `base_url = ${JSON.stringify(route.baseUrl)}`,
          'env_key = "CLOUDFLARE_API_KEY"',
          'wire_api = "responses"',
          "",
        ].join("\n"),
      );
      writeFileSync(join(home, "schema.json"), JSON.stringify(FINDINGS_SCHEMA));
      const started = Date.now();
      const first = await codexPass(dir, home, brief, token, timeoutMs);
      let final = first;
      let verifyMs = 0;
      let note = `codex ${route.model}`;
      // One deadline for the whole case: the verifier gets what the first pass left.
      const remainingMs = timeoutMs - (Date.now() - started);
      const verify = options.verify && first.findings && first.findings.length > 0;
      if (verify && remainingMs <= 0) {
        note = `codex ${route.model}; no time left for the verifier, first pass kept`;
      } else if (verify) {
        writeFileSync(join(dir, "findings.json"), JSON.stringify({ findings: first.findings }));
        const verifyStarted = Date.now();
        final = await codexPass(dir, home, AGENT_VERIFY_PROMPT, token, remainingMs);
        verifyMs = Date.now() - verifyStarted;
        if (!final.findings) {
          // A verifier that gives no answer leaves the first pass's findings
          // standing, so its failure is not scored as a missed review.
          note = `codex ${route.model}; verifier gave no answer (${final.error ?? "no answer"}), first pass kept`;
          final = { ...final, findings: first.findings };
        }
      }
      const latencyMs = Date.now() - started;
      const verified = final !== first;
      const inputTokens = first.inputTokens + (verified ? final.inputTokens : 0);
      const cachedInputTokens = first.cachedInputTokens + (verified ? final.cachedInputTokens : 0);
      const outputTokens = first.outputTokens + (verified ? final.outputTokens : 0);
      // A pass that reported no usage (killed at its deadline, or crashed after
      // model calls) is charged its worst case, so the spend guard still holds.
      const reported = first.work.turns > 0 && (!verified || final.work.turns > 0);
      const metered = price
        ? ((inputTokens - cachedInputTokens) * price.input +
            cachedInputTokens * price.cached +
            outputTokens * price.output) /
          1_000_000
        : undefined;
      if (guard) {
        const charged = guard.charge(reported ? metered : undefined);
        ticket.charged = true;
        if (!reported) {
          console.log(
            `${testCase.name}: no usage reported, charged the worst case $${charged.toFixed(4)} to the spend cap`,
          );
        }
      }
      const dollars = metered;
      const usage = {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        latencyMs,
        ...(dollars !== undefined ? { dollars } : {}),
        ...(first.findings ? { rawFindings: first.findings } : {}),
        ...(verifyMs > 0 ? { verifyMs } : {}),
        work: verified ? [first.work, final.work] : [first.work],
      };
      if (!final.findings) {
        return {
          ...usage,
          result: {
            success: false,
            error: new AppError(final.error ?? "codex failed", "CODEX_FAILED"),
          },
        };
      }
      const kept = tighten(final.findings, options);
      return {
        ...usage,
        findings: kept,
        result: { success: true, data: agentVerdict(kept, note) },
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------- OpenCodeReview

/** Pinned so a run is repeatable; the latest on npm on Dec 9, 2026. */
export const OCR_VERSION = "1.14.10";

/**
 * List prices per million tokens. Cached input is priced as fresh input, since
 * no cached price is published for these on Cloudflare, so a run's dollars are
 * an upper bound.
 */
export const OCR_PRICES: Record<string, { input: number; cached: number; output: number }> = {
  "gpt-5.6-luna": { input: 0.2, cached: 0.2, output: 1.2 },
};

/** The effort levels OpenCodeReview takes (its number of review rounds). */
export const OCR_EFFORTS = ["low", "medium", "high"] as const;

/**
 * A case's worst cost under a token budget. The budget counts input and output
 * together; output is reserved at a tenth of it (a review's output runs at 1 to
 * 3% of its input), plus the CLI's one final round past the budget.
 */
export function ocrWorstCase(
  price: { input: number; output: number },
  tokenBudget: number,
): number {
  const output = tokenBudget / 10 + 32_000;
  return (tokenBudget * price.input + output * price.output) / 1_000_000;
}

/**
 * Admission for a run with a dollar cap: a case starts only while the dollars
 * spent plus a worst case for every case in flight, this one included, stay
 * under the cap. A case that ends without a price is charged its worst case.
 */
export class SpendGuard {
  spent = 0;
  private inFlight = 0;
  private waiting: (() => void)[] = [];
  constructor(
    private readonly cap: number | undefined,
    private readonly worstCase: number,
  ) {}
  /**
   * Start a case, waiting while other cases in flight hold the room it needs.
   * False only when it would not fit even with nothing else in flight, so a
   * run ends at the cap instead of turning away every case queued behind a
   * full set of reservations.
   */
  async acquire(): Promise<boolean> {
    while (true) {
      if (this.tryStart()) return true;
      if (this.inFlight === 0) return false;
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }
  tryStart(): boolean {
    if (this.cap !== undefined && this.spent + (this.inFlight + 1) * this.worstCase > this.cap) {
      return false;
    }
    this.inFlight++;
    return true;
  }
  charge(dollars: number | undefined): number {
    const charged = dollars ?? this.worstCase;
    this.spent += charged;
    return charged;
  }
  finish(): void {
    this.inFlight--;
    for (const wake of this.waiting.splice(0)) wake();
  }
}

/** OpenCodeReview's severities, on the suite's scale. */
const OCR_SEVERITY: Record<string, string> = {
  critical: "blocker",
  high: "major",
  medium: "minor",
  low: "nit",
};

/**
 * Turn a case's checkout into a git repository whose last commit is exactly
 * the case's diff: the parent is the head snapshot with the diff reversed.
 * OpenCodeReview reviews a commit, and this keeps it blind to later history.
 */
export function ocrRepo(dir: string): string {
  const repo = join(dir, "repo");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=review-eval",
        "-c",
        "user.email=review-eval@example.invalid",
        ...args,
      ],
      { stdio: "ignore" },
    );
  git("init", "-q");
  git("apply", "-R", join(dir, "diff.patch"));
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "base");
  git("apply", join(dir, "diff.patch"));
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "change under review");
  return repo;
}

/** Install the pinned OpenCodeReview CLI once and return the path to its `ocr` command. */
export function installOcr(): string {
  const prefix = join(tmpdir(), "stratum-review-eval-ocr");
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      `@alibaba-group/open-code-review@${OCR_VERSION}`,
    ],
    { stdio: "inherit", env: codexEnv(prefix, "") },
  );
  const bin = join(prefix, "node_modules", ".bin", "ocr");
  execFileSync(bin, ["--version"], { stdio: "inherit", env: codexEnv(prefix, "") });
  return bin;
}

/**
 * The environment OpenCodeReview runs with: its own home (so no saved config or
 * Claude Code variables steer it), no update check, and the model endpoint as
 * OCR_LLM_* variables. The Cloudflare token is the only credential it gets.
 */
export function ocrEnv(
  home: string,
  route: CodexRoute,
  token: string,
): Record<string, string | undefined> {
  const keep = ["PATH", "TMPDIR", "LANG", "TERM"];
  return {
    ...Object.fromEntries(keep.map((name) => [name, process.env[name]])),
    HOME: home,
    OCR_HOME: join(home, ".opencodereview"),
    OCR_NO_UPDATE: "1",
    OCR_LLM_URL: route.baseUrl,
    OCR_LLM_TOKEN: token,
    OCR_LLM_MODEL: route.model,
    OCR_LLM_PROTOCOL: "openai-responses",
  };
}

interface OcrOutput {
  status?: string;
  message?: string;
  summary?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    budget_exceeded?: boolean;
  };
  tool_calls?: { total?: number; by_tool?: Record<string, number> };
  comments?: {
    path?: string;
    content?: string;
    start_line?: number;
    end_line?: number;
    severity?: string;
  }[];
}

/**
 * `ocr:MODEL[#EFFORT][+spend=DOLLARS][+floor=SEV][+cap=N]`: Alibaba's
 * OpenCodeReview CLI (rule-guided file selection, a sub-agent per file group,
 * a reflection filter) on the case's commit, through the same Cloudflare route
 * as Codex. EFFORT is OpenCodeReview's own (low, medium, high review rounds).
 * Each case is held to `tokenBudget` total tokens, and with `spend` a case
 * starts only while the dollars spent plus a worst case for every case in
 * flight stay under it, so a run stops at the cap instead of past it.
 */
export function ocrReviewer(
  bin: string,
  route: CodexRoute,
  priceModel: string,
  effort: string | undefined,
  token: string,
  timeoutMs: number,
  options: AgentOptions & { spend?: number },
  tokenBudget = 400_000,
): AgentReviewer {
  const price = OCR_PRICES[priceModel];
  if (options.spend !== undefined && !price) {
    throw new Error(`+spend needs a price for ${priceModel}`);
  }
  const guard = price ? new SpendGuard(options.spend, ocrWorstCase(price, tokenBudget)) : undefined;
  const failed = (message: string): AgentReview => ({
    result: { success: false, error: new AppError(message, "OCR_FAILED") },
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: 0,
  });
  return async (testCase) => {
    if (guard && !(await guard.acquire())) {
      return failed(
        `not run: the $${options.spend} spend cap was reached ($${guard.spent.toFixed(4)} spent)`,
      );
    }
    let dir: string | undefined;
    try {
      let repo: string;
      try {
        dir = caseWorkspace(testCase);
        repo = ocrRepo(dir);
      } catch (error) {
        return failed(
          `could not prepare the case's repository: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const started = Date.now();
      const out = join(dir, "ocr.json");
      const run = await runProcess(
        bin,
        [
          "review",
          "--commit",
          "HEAD",
          "--format",
          "json",
          "--audience",
          "agent",
          "--output",
          out,
          "--background-file",
          join(dir, "pr.md"),
          "--max-tokens-budget",
          String(tokenBudget),
          ...(effort ? ["--effort", effort] : []),
        ],
        { cwd: repo, env: ocrEnv(dir, route, token), timeoutMs },
      );
      const latencyMs = Date.now() - started;
      let parsed: OcrOutput | undefined;
      try {
        parsed = JSON.parse(readFileSync(out, "utf8")) as OcrOutput;
      } catch {
        parsed = undefined;
      }
      const inputTokens = parsed?.summary?.input_tokens ?? 0;
      const cachedInputTokens = parsed?.summary?.cache_read_tokens ?? 0;
      const outputTokens = parsed?.summary?.output_tokens ?? 0;
      // Without a usage summary (a timeout or a crash) the case is charged its
      // worst case, so the cap still holds.
      const dollars =
        price && guard
          ? guard.charge(
              parsed?.summary
                ? ((inputTokens - cachedInputTokens) * price.input +
                    cachedInputTokens * price.cached +
                    outputTokens * price.output) /
                    1_000_000
                : undefined,
            )
          : undefined;
      const byTool = parsed?.tool_calls?.by_tool ?? {};
      const usage = {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        latencyMs,
        ...(dollars !== undefined ? { dollars } : {}),
        work: [
          {
            turns: 0,
            commands: parsed?.tool_calls?.total ?? 0,
            filesOpened: byTool.file_read ?? 0,
            reasoningItems: 0,
          },
        ],
      };
      if (!parsed?.comments) {
        const why = run.timedOut
          ? `timed out after ${timeoutMs} ms`
          : `${parsed?.message ?? "no result"} (exit ${run.code}): ${run.stderr.slice(-300)}`;
        return { ...usage, result: { success: false, error: new AppError(why, "OCR_FAILED") } };
      }
      const findings: AgentFinding[] = parsed.comments.map((c) => ({
        ...(c.path ? { file: c.path } : {}),
        ...(c.start_line ? { line: c.start_line } : {}),
        ...(c.end_line ? { endLine: c.end_line } : {}),
        severity: OCR_SEVERITY[c.severity ?? ""] ?? "minor",
        summary: (c.content ?? "").replace(/\s+/g, " ").trim(),
      }));
      const kept = tighten(findings, options);
      const note = `opencodereview ${OCR_VERSION} ${route.model}${parsed.summary?.budget_exceeded ? "; token budget reached" : ""}`;
      return {
        ...usage,
        rawFindings: findings,
        findings: kept,
        result: { success: true, data: agentVerdict(kept, note) },
      };
    } finally {
      guard?.finish();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };
}
