/**
 * Turn AI review findings people marked Useful or Wrong (SI-263) into
 * candidate review eval cases (SI-320). The runner is
 * scripts/export-review-candidates-run.ts; everything here is pure apart from
 * the fetch, git and file writes it is handed, so the tests mock all three.
 *
 * One candidate per marked review run: the change's diff at the commit the
 * review read, each Useful finding as an `expected` entry (the reviewer must
 * keep finding it) and each Wrong finding as a `falseAlarms` entry (reporting
 * it again counts against precision, never recall). That is the case format
 * `npm run eval:review` already reads, so a candidate a person checks can be
 * moved into tests/review-eval/cases/ as it is. Until then the eval never
 * loads it: the runner reads `cases/*.json` only.
 *
 * Read-only: GET requests to one Stratum instance, with the token never on the
 * command line or in any output, and the diff from this checkout's own git.
 * Every mark and change must belong to the project named, or nothing is
 * written.
 */
import {
  type ExpectedFinding,
  type KnownFalseAlarm,
  type ReviewCase,
  type Severity,
  diffFiles,
  validateCase,
} from "../src/evaluation/review-eval";
import {
  looksLikeSecret,
  redactSecretLike,
  shannonEntropy,
} from "../src/evaluation/secret-scanner";
import { isFindingLine, parseFindingKey } from "../src/storage/review-feedback";

export const DEFAULT_STRATUM_URL = "https://app.usestratum.dev";
export const DEFAULT_OUT_DIR = "tests/review-eval/candidates";
/** The most marks one request returns (the route's own cap). */
export const PAGE_LIMIT = 200;
/**
 * The most pages of marks one export reads (10,000 marks at {@link
 * PAGE_LIMIT}). Past it the export refuses and writes nothing, rather than
 * build candidates from part of the marks: run it again with a later --since.
 */
export const MAX_PAGES = 50;
/** What a removed token or email reads as in a candidate. */
export const REMOVED = "[removed]";
/** Why a run whose diff holds a credential-like string gets no candidate. */
export const DIFF_SECRET_REASON =
  "the diff holds text that looks like a credential; build this case by hand";

export const USAGE = `usage: npm run eval:candidates -- --project @namespace/slug --since YYYY-MM-DD [--out DIR] [--stratum-url URL] [--token-file PATH]

Writes one candidate eval case per marked AI review run into DIR (default
${DEFAULT_OUT_DIR}). The Stratum token needs only read scope, from a writer
of the project, and is read from --token-file PATH (a file only you can read)
or the STRATUM_TOKEN environment variable, never from an argument. The diff
comes from this checkout's git: fetch the reviewed commits first if they are
missing.`;

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export interface Options {
  project: string;
  since: string;
  out: string;
  stratumUrl: string;
  tokenFile?: string;
}

const VALUE_OPTIONS = new Set(["project", "since", "out", "stratum-url", "token-file"]);
const TOKEN_OPTIONS = new Set(["token", "stratum-token", "auth", "bearer"]);

/** The namespace and slug rules of src/utils/validation.ts. */
const PROJECT_RE = /^(@[a-z0-9](?:[-a-z0-9]{0,62}[a-z0-9])?)\/([\w-]{1,64})$/;
const CHANGE_ID_RE = /^chg_[A-Za-z0-9]{6,64}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A calendar date, `YYYY-MM-DD`, that exists. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Parse the command line. Never echoes a value it refuses, in case it is a token. */
export function parseArgs(argv: readonly string[]): Parsed<Options> {
  const values = new Map<string, string>();
  const args = argv.filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) return { ok: false, message: "unexpected argument" };
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (TOKEN_OPTIONS.has(name)) {
      return {
        ok: false,
        message: `--${name} is not accepted: a token on the command line shows in the process list and shell history. Use --token-file PATH or the STRATUM_TOKEN environment variable.`,
      };
    }
    if (!VALUE_OPTIONS.has(name)) return { ok: false, message: `unknown option --${name}` };
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value === "" || value.startsWith("--")) {
      return { ok: false, message: `--${name} needs a value` };
    }
    if (values.has(name)) return { ok: false, message: `--${name} given twice` };
    values.set(name, value);
  }
  const project = values.get("project");
  const since = values.get("since");
  if (project === undefined || since === undefined) {
    return { ok: false, message: "--project and --since are both required" };
  }
  if (!PROJECT_RE.test(project)) {
    return { ok: false, message: "--project must look like @namespace/slug" };
  }
  if (!isIsoDate(since)) return { ok: false, message: "--since must be a date, YYYY-MM-DD" };
  const url = stratumOrigin(values.get("stratum-url") ?? DEFAULT_STRATUM_URL);
  if (!url.ok) return url;
  const options: Options = {
    project,
    since,
    out: values.get("out") ?? DEFAULT_OUT_DIR,
    stratumUrl: url.value,
  };
  const tokenFile = values.get("token-file");
  if (tokenFile !== undefined) options.tokenFile = tokenFile;
  return { ok: true, value: options };
}

/**
 * The instance's origin: https, or http on this machine only, with no
 * credentials, path, query or fragment, so every request goes to the one host
 * named and the token never rides in a URL.
 */
export function stratumOrigin(raw: string): Parsed<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "--stratum-url is not a URL" };
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return { ok: false, message: "--stratum-url must be https (http only for localhost)" };
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return { ok: false, message: "--stratum-url must be just the instance's address" };
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return { ok: false, message: "--stratum-url must be just the instance's address" };
  }
  return { ok: true, value: url.origin };
}

// ---------------------------------------------------------------------------
// Scrubbing what people and models wrote
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const BEARER_RE = /\bBearer\s+\S+/gi;
const TOKEN_PREFIX_RE =
  /\b(?:stratum_[a-z]+_|gh[pousr]_|github_pat_|sk-|xox[abprs]-|glpat-|npm_|hf_)[A-Za-z0-9_-]{6,}/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const LONG_HEX_RE = /\b[0-9a-fA-F]{32,}\b/g;
const TOKENISH_RE = /[A-Za-z0-9+_=-]{32,}/g;

/**
 * `text` with anything that looks like a credential or an email address
 * replaced by {@link REMOVED}: the secret scanner's named patterns, a bearer
 * header, a known token prefix, a JWT, a long hex string, and any long,
 * random-looking run of letters and digits.
 */
export function scrubText(text: string): string {
  return redactSecretLike(text, REMOVED)
    .replace(BEARER_RE, REMOVED)
    .replace(JWT_RE, REMOVED)
    .replace(TOKEN_PREFIX_RE, REMOVED)
    .replace(EMAIL_RE, REMOVED)
    .replace(LONG_HEX_RE, REMOVED)
    .replace(TOKENISH_RE, (run) =>
      /\d/.test(run) && /[A-Za-z]/.test(run) && shannonEntropy(run) >= 4 ? REMOVED : run,
    );
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

/** One finding line, as `formatFinding` writes it. */
export interface ParsedFinding {
  severity: Severity;
  file: string;
  line?: number;
  endLine?: number;
  category?: string;
  summary: string;
}

const FINDING_RE = /^\[(blocker|major|minor|nit)\] (\S+?)(?::(\d+)(?:-(\d+))?)? (.+)$/s;
const TAIL_RE = /\s*\(([a-z][a-z0-9 _-]*), confidence [0-9.]+\)\s*$/;

/** Read `[major] path:12-14 Title: body (category, confidence 0.9)`; null when it is not one. */
export function parseFinding(text: string): ParsedFinding | null {
  const match = FINDING_RE.exec(text.trim());
  if (!match) return null;
  const [, severity, file, start, end, rest] = match as unknown as [
    string,
    Severity,
    string,
    string | undefined,
    string | undefined,
    string,
  ];
  const tail = TAIL_RE.exec(rest);
  const summary = (tail ? rest.slice(0, tail.index) : rest).trim();
  const line = start !== undefined ? Number(start) : undefined;
  const endLine = end !== undefined ? Number(end) : undefined;
  return {
    severity,
    file,
    ...(line !== undefined && line >= 1 ? { line } : {}),
    ...(line !== undefined && endLine !== undefined && endLine >= line ? { endLine } : {}),
    ...(tail ? { category: tail[1] as string } : {}),
    summary,
  };
}

/** A file name from any id: lower-case letters, digits and single hyphens, nothing else. */
export function safeName(raw: string): string {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return name === "" ? "candidate" : name;
}

// ---------------------------------------------------------------------------
// Talking to Stratum
// ---------------------------------------------------------------------------

export interface Mark {
  changeId: string;
  findingKey: string;
  verdict: "useful" | "wrong";
  at: string;
  note?: string;
}

interface MarksPage {
  project: string;
  projectId: string;
  marks: Mark[];
  hasMore: boolean;
  complete: boolean;
  /** Where the next page starts, when `hasMore`: the route's opaque cursor. */
  nextCursor?: string;
}

/** The route's cursors are base64url; anything else is not passed back to it. */
const CURSOR_RE = /^[A-Za-z0-9_-]{1,1024}$/;

interface EvalRunView {
  id: string;
  evaluatorType: string;
  issues?: string[];
  llmModel?: string;
  review?: { toSha?: string; baseSha?: string; model?: string };
}

interface ChangeView {
  change: {
    id: string;
    project?: string;
    projectId?: string;
    title?: string;
    description?: string;
  };
  evalRuns: EvalRunView[];
}

export interface ExportDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  token: string;
  /** `git diff <base> <sha>` in this checkout, or null when either commit is missing. */
  diff: (base: string, sha: string) => string | null;
  /** Today, `YYYY-MM-DD`, for the candidate's note. */
  today: string;
}

/** Why the export was refused: nothing is written. */
export class RefusedError extends Error {}

async function stratumGet(options: Options, deps: ExportDeps, path: string): Promise<unknown> {
  // redirect "error": the token never follows a redirect to another host.
  const response = await deps.fetch(`${options.stratumUrl}${path}`, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${deps.token}` },
    redirect: "error",
  });
  const text = await response.text();
  if (!response.ok) {
    let said = "";
    try {
      const body = JSON.parse(text) as { error?: unknown; message?: unknown };
      const message = body.message ?? body.error;
      if (typeof message === "string") said = `: ${message.slice(0, 200)}`;
    } catch {
      // Not JSON: say only the status.
    }
    const hint =
      response.status === 401 || response.status === 403 || response.status === 404
        ? " (the token must be a writer's on this project)"
        : "";
    throw new Error(`GET ${path} answered ${response.status}${said}${hint}`);
  }
  return JSON.parse(text) as unknown;
}

function sameProject(a: string, b: string): boolean {
  const norm = (name: string) => (name.startsWith("@") ? name : `@${name}`).toLowerCase();
  return norm(a) === norm(b);
}

function readMarksPage(body: unknown): MarksPage {
  const page = body as Partial<MarksPage> | null;
  if (
    page === null ||
    typeof page !== "object" ||
    typeof page.project !== "string" ||
    typeof page.projectId !== "string" ||
    !Array.isArray(page.marks)
  ) {
    throw new Error("the marks listing came back in an unexpected shape");
  }
  const marks = page.marks.filter(
    (mark): mark is Mark =>
      mark !== null &&
      typeof mark === "object" &&
      typeof mark.changeId === "string" &&
      typeof mark.findingKey === "string" &&
      (mark.verdict === "useful" || mark.verdict === "wrong") &&
      typeof mark.at === "string",
  );
  return {
    project: page.project,
    projectId: page.projectId,
    marks,
    hasMore: page.hasMore === true,
    complete: page.complete !== false,
    ...(typeof page.nextCursor === "string" ? { nextCursor: page.nextCursor } : {}),
  };
}

function belongsTo(change: ChangeView["change"], projectId: string, project: string): boolean {
  if (change.projectId !== undefined) return change.projectId === projectId;
  return (
    change.project !== undefined &&
    (change.project === projectId || sameProject(change.project, project))
  );
}

// ---------------------------------------------------------------------------
// Building candidates
// ---------------------------------------------------------------------------

/** A candidate case, as written: the eval's case shape plus where it came from. */
export interface Candidate extends ReviewCase {
  source: {
    change: string;
    run: string;
    sha: string;
    base: string;
    reviewedBy: string[];
    model?: string;
  };
  note: string;
}

export interface ExportResult {
  /** File name (no directory) and candidate, in the order written. */
  candidates: Array<{ file: string; candidate: Candidate }>;
  /** What was left out, and why, one line each. */
  skipped: string[];
  /** Things the person running it should know (a listing cut short, say). */
  warnings: string[];
}

interface Verdicts {
  useful: number;
  wrong: number;
  notes: string[];
}

/** Every marked finding of one review run, by its index in the run's issues. */
type RunMarks = Map<number, Verdicts>;

function groupMarks(marks: readonly Mark[], skipped: string[]): Map<string, Map<string, RunMarks>> {
  const byChange = new Map<string, Map<string, RunMarks>>();
  for (const mark of marks) {
    const key = parseFindingKey(mark.findingKey);
    if (key === null) {
      skipped.push(`a mark on ${mark.changeId} has an unreadable finding key`);
      continue;
    }
    const runs = byChange.get(mark.changeId) ?? new Map<string, RunMarks>();
    const findings = runs.get(key.runId) ?? new Map<number, Verdicts>();
    const verdicts = findings.get(key.index) ?? { useful: 0, wrong: 0, notes: [] };
    verdicts[mark.verdict]++;
    if (mark.note !== undefined && mark.note.trim() !== "") verdicts.notes.push(mark.note);
    findings.set(key.index, verdicts);
    runs.set(key.runId, findings);
    byChange.set(mark.changeId, runs);
  }
  return byChange;
}

/** One run's marked findings as a candidate, or the reason there is none. */
export function buildCandidate(input: {
  name: string;
  change: ChangeView["change"];
  run: EvalRunView;
  findings: RunMarks;
  diff: string;
  base: string;
  sha: string;
  today: string;
}): { candidate: Candidate; skipped: string[] } | { reason: string; skipped: string[] } {
  const { change, run, diff } = input;
  const skipped: string[] = [];
  // The diff is copied as it is (rewriting it would break the case), and a
  // person may move the candidate into tracked cases/, so a diff holding
  // anything the secret scanner flags gets no candidate at all. Email
  // addresses are not checked: our public code and tests are full of them.
  if (looksLikeSecret(diff)) {
    return { reason: `${change.id} ${run.id}: ${DIFF_SECRET_REASON}`, skipped };
  }
  const files = diffFiles(diff);
  const expected: ExpectedFinding[] = [];
  const falseAlarms: KnownFalseAlarm[] = [];
  const where = (index: number) => `${change.id} ${run.id}.${index}`;
  for (const [index, verdicts] of [...input.findings].sort(([a], [b]) => a - b)) {
    const text = run.issues?.[index];
    if (text === undefined || !isFindingLine(text)) {
      skipped.push(`${where(index)}: the run has no finding there`);
      continue;
    }
    if (verdicts.useful > 0 && verdicts.wrong > 0) {
      skipped.push(`${where(index)}: marked both Useful and Wrong`);
      continue;
    }
    const finding = parseFinding(text);
    if (finding === null) {
      skipped.push(`${where(index)}: the finding's text could not be read`);
      continue;
    }
    const summary = scrubText(finding.summary);
    const inDiff = files.includes(finding.file);
    if (verdicts.useful > 0) {
      if (!inDiff || finding.line === undefined) {
        skipped.push(`${where(index)}: a Useful finding needs a file and line in the diff`);
        continue;
      }
      expected.push({
        file: finding.file,
        lines: [finding.line, finding.endLine ?? finding.line],
        category: finding.category ?? "uncategorized",
        severity: finding.severity,
        summary,
        foundBy: ["stratum-review"],
      });
    } else {
      const why = [...new Set(verdicts.notes.map(scrubText).filter((n) => n.trim() !== ""))].join(
        "; ",
      );
      falseAlarms.push({
        ...(inDiff ? { file: finding.file } : {}),
        ...(inDiff && finding.line !== undefined
          ? { lines: [finding.line, finding.endLine ?? finding.line] as [number, number] }
          : {}),
        summary,
        ...(why !== "" ? { why } : {}),
      });
    }
  }
  if (expected.length === 0 && falseAlarms.length === 0) {
    return { reason: `${change.id} ${run.id}: no marked finding could be used`, skipped };
  }
  const model = run.review?.model ?? run.llmModel;
  const candidate: Candidate = {
    name: input.name,
    source: {
      change: change.id,
      run: run.id,
      sha: input.sha,
      base: input.base,
      reviewedBy: ["stratum-review"],
      ...(model !== undefined ? { model } : {}),
    },
    ...(change.title !== undefined ? { title: scrubText(change.title) } : {}),
    ...(change.description !== undefined ? { description: scrubText(change.description) } : {}),
    // Only a major or worse finding fails a change (the cases' rule).
    shouldPass: !expected.some((e) => e.severity === "blocker" || e.severity === "major"),
    expected,
    falseAlarms,
    diff,
    note: `Candidate exported ${input.today} from ${expected.length} Useful and ${falseAlarms.length} Wrong mark(s) (SI-320). Not used by eval:review until a person checks it and moves it into cases/. shouldPass follows from the Useful marks alone.`,
  };
  const problems = validateCase(candidate);
  if (problems.length > 0) {
    return { reason: `${change.id} ${run.id}: ${problems.join("; ")}`, skipped };
  }
  return { candidate, skipped };
}

/** Every page of the project's marks since `options.since`, read before any grouping. */
async function readAllMarks(
  options: Options,
  deps: ExportDeps,
): Promise<{ projectId: string; project: string; marks: Mark[]; complete: boolean }> {
  const [namespace, slug] = options.project.split("/") as [string, string];
  const marks: Mark[] = [];
  let complete = true;
  let first: MarksPage | undefined;
  let after: string | undefined;
  for (let read = 0; read < MAX_PAGES; read++) {
    const query = `since=${options.since}&limit=${PAGE_LIMIT}${after !== undefined ? `&after=${after}` : ""}`;
    const page = readMarksPage(
      await stratumGet(
        options,
        deps,
        `/api/projects/${namespace}/${slug}/review-findings/feedback?${query}`,
      ),
    );
    if (!sameProject(page.project, options.project)) {
      throw new RefusedError(
        `asked for ${options.project}, but the marks are ${page.project}'s: refusing`,
      );
    }
    if (first === undefined) first = page;
    else if (page.projectId !== first.projectId) {
      throw new RefusedError("the marks changed project between pages: refusing");
    }
    marks.push(...page.marks);
    if (!page.complete) complete = false;
    if (!page.hasMore) {
      return { projectId: first.projectId, project: first.project, marks, complete };
    }
    if (
      page.nextCursor === undefined ||
      !CURSOR_RE.test(page.nextCursor) ||
      page.nextCursor === after
    ) {
      throw new Error("the marks listing said there are more but gave no cursor to read them by");
    }
    after = page.nextCursor;
  }
  throw new RefusedError(
    `more than ${MAX_PAGES * PAGE_LIMIT} marks since ${options.since} (${MAX_PAGES} pages): refusing rather than build candidates from part of them. Run again with a later --since.`,
  );
}

/**
 * Read every page of the project's marks since `options.since`, then build its
 * candidates, so one review run's marks are never split across two exports.
 * Throws {@link RefusedError} when anything read is not the named project's,
 * or there are more pages than {@link MAX_PAGES}, so the runner writes nothing.
 */
export async function exportCandidates(options: Options, deps: ExportDeps): Promise<ExportResult> {
  const listing = await readAllMarks(options, deps);
  const result: ExportResult = { candidates: [], skipped: [], warnings: [] };
  if (!listing.complete) {
    result.warnings.push(
      "Stratum's listing of marks was cut short, so it may be incomplete: some marks may be missing from these candidates.",
    );
  }

  const grouped = groupMarks(listing.marks, result.skipped);
  const views = new Map<string, ChangeView>();
  for (const changeId of grouped.keys()) {
    if (!CHANGE_ID_RE.test(changeId)) {
      throw new RefusedError("the marks name a change id of an unexpected shape: refusing");
    }
    const view = (await stratumGet(options, deps, `/api/changes/${changeId}`)) as ChangeView;
    if (
      view === null ||
      typeof view !== "object" ||
      typeof view.change?.id !== "string" ||
      !Array.isArray(view.evalRuns)
    ) {
      throw new Error(`change ${changeId} came back in an unexpected shape`);
    }
    if (
      view.change.id !== changeId ||
      !belongsTo(view.change, listing.projectId, listing.project)
    ) {
      throw new RefusedError(`change ${changeId} is not in ${options.project}: refusing`);
    }
    views.set(changeId, view);
  }

  const names = new Set<string>();
  for (const [changeId, runs] of grouped) {
    const view = views.get(changeId) as ChangeView;
    for (const [runId, findings] of runs) {
      const run = view.evalRuns.find((r) => r.id === runId && r.evaluatorType === "llm");
      if (run === undefined) {
        result.skipped.push(`${changeId} ${runId}: no such AI review run on the change`);
        continue;
      }
      const sha = run.review?.toSha;
      const base = run.review?.baseSha;
      if (sha === undefined || base === undefined || !SHA_RE.test(sha) || !SHA_RE.test(base)) {
        result.skipped.push(`${changeId} ${runId}: the review recorded no commits to diff`);
        continue;
      }
      const diff = deps.diff(base, sha);
      if (diff === null || !diff.startsWith("diff --git ")) {
        result.skipped.push(
          `${changeId} ${runId}: commits ${base.slice(0, 12)} and ${sha.slice(0, 12)} are not both in this checkout (git fetch them, then run again)`,
        );
        continue;
      }
      let name = safeName(`chg-${changeId.slice(4, 16)}-${sha.slice(0, 7)}`);
      for (let n = 2; names.has(name); n++) {
        name = safeName(`chg-${changeId.slice(4, 16)}-${sha.slice(0, 7)}-${n}`);
      }
      const built = buildCandidate({
        name,
        change: view.change,
        run,
        findings,
        diff,
        base,
        sha,
        today: deps.today,
      });
      result.skipped.push(...built.skipped);
      if ("reason" in built) {
        result.skipped.push(built.reason);
        continue;
      }
      names.add(name);
      result.candidates.push({ file: `${name}.json`, candidate: built.candidate });
    }
  }
  return result;
}

/** The report the runner prints. */
export function formatResult(result: ExportResult, out: string): string {
  const lines = [
    `Wrote ${result.candidates.length} candidate(s) to ${out}:`,
    ...result.candidates.map(
      ({ file, candidate }) =>
        `  ${file}  ${candidate.expected?.length ?? 0} Useful, ${candidate.falseAlarms?.length ?? 0} Wrong`,
    ),
  ];
  if (result.skipped.length > 0) {
    lines.push(`Skipped ${result.skipped.length}:`, ...result.skipped.map((s) => `  ${s}`));
  }
  for (const warning of result.warnings) lines.push(`Note: ${warning}`);
  lines.push(
    "A person checks each candidate against its diff before moving it into tests/review-eval/cases/.",
  );
  return lines.join("\n");
}
