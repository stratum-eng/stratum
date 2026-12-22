/**
 * Weekly list of the AI review findings people marked Useful or Wrong (SI-386).
 *
 * `npm run eval:candidates` (SI-320) turns marked findings into review eval
 * case candidates, but it needs a production read token and a checkout, so the
 * marks mostly sat unread. This puts them where a person already looks: each
 * Monday, one comment on a standing issue, "Review findings marked this week",
 * in `OPS_ALERT_PROJECT`, the project the weekly AI review cost report (SI-38)
 * posts in. It is the place to start before running `eval:candidates`: it shows
 * which changes have marks worth turning into cases.
 *
 * One line per marked finding from the week just ended (Monday to Sunday,
 * UTC), grouped by mark: the project, the change (linked), the file and line,
 * the finding's severity and title, the model that made it, and the marker's
 * note when a Wrong mark has one. At most {@link MAX_LINES} lines; the rest are
 * counted.
 *
 * Nobody's private code reaches the list: a finding on a private project is
 * shown only when that project is the ops project itself or is listed in
 * `REVIEW_EVAL_SOURCE_PROJECTS` (comma-separated `@namespace/slug`). Any other
 * mark is counted under its group with nothing about it shown, not even its
 * project or change, and its run is never read. A project is public only when
 * it says so (`visibility: "public"`), as `canReadProject` reads it.
 *
 * It runs from the daily 06:00 housekeeping cron and does its work on Mondays
 * only. A week already posted is not posted again. No model is called and
 * nothing is written but the one comment (and the issue, the first time).
 */
import { parseFindingLine } from "../github/inline-review";
import {
  type OpsAlertEnv,
  type OpsReportOutcome,
  parseAlertProject,
  postOpsReport,
} from "../services/ops-alerts";
import { getChangesByIds } from "../storage/changes";
import {
  type ChangeFindingVote,
  type FindingVerdict,
  isFindingLine,
  listFindingFeedbackSince,
  parseFindingKey,
  readFeedbackNote,
} from "../storage/review-feedback";
import { getProjectById } from "../storage/state";
import type { Change, Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { reportWeek } from "./review-cost-report";

export const REVIEW_MARKS_REPORT_TITLE = "Review findings marked this week";

/** The most finding lines one comment lists; the rest are counted. */
export const MAX_LINES = 100;

/** Ids per D1 query (D1 binds at most 100). */
const ID_CHUNK = 50;

/** The longest finding title shown. */
const MAX_TITLE_CHARS = 200;

/** A change id that is safe to put in a link. Ids come from D1; this is belt and braces. */
const LINKABLE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type ReviewMarksReportEnv = OpsAlertEnv &
  Pick<Env, "APP_URL" | "REVIEW_EVAL_SOURCE_PROJECTS">;

interface ProjectRef {
  namespace: string;
  slug: string;
}

/**
 * The projects named in `REVIEW_EVAL_SOURCE_PROJECTS`, comma-separated. An
 * entry that is not `@namespace/slug` (or `namespace/slug`) names nothing.
 */
export function parseEvalSourceProjects(raw: string | undefined): ProjectRef[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => parseAlertProject(entry))
    .filter((ref): ref is ProjectRef => ref !== null);
}

/**
 * Whether `project` is the one `ref` names, as `OPS_ALERT_PROJECT` is resolved:
 * a namespace written with `@` names that namespace only; one written without
 * names it bare or with the `@` an org namespace is stored under. Case is
 * ignored, as namespaces and slugs are stored lower case.
 */
export function projectMatches(
  project: Pick<ProjectEntry, "namespace" | "slug">,
  ref: ProjectRef,
): boolean {
  if (project.slug.toLowerCase() !== ref.slug.toLowerCase()) return false;
  const namespace = project.namespace.toLowerCase();
  const wanted = ref.namespace.toLowerCase();
  return wanted.startsWith("@")
    ? namespace === wanted
    : namespace === wanted || namespace === `@${wanted}`;
}

/** Whether a project's findings may be shown: public, the ops project, or listed. */
export function isEligible(
  project: Pick<ProjectEntry, "namespace" | "slug" | "visibility">,
  allowed: readonly ProjectRef[],
): boolean {
  if (project.visibility === "public") return true;
  return allowed.some((ref) => projectMatches(project, ref));
}

/**
 * Text from a model or a person as plain inline Markdown, as the GitHub sync
 * writes findings: one line, bounded, with Markdown punctuation escaped (no
 * link, image, emphasis or code), `:` and `.` escaped too (no bare URL or
 * `www.` turns into a link), HTML escaped (no markup), and `@` defused (no
 * mention).
 */
export function inertMarkdown(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return clipped
    .replace(/[\\`*_[\]()!#|~:.{}+-]/g, "\\$&")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@\u200b");
}

/** A model id as inline code, with nothing in it that could close the span. */
function modelCode(model: string | null): string {
  if (model === null) return "model not recorded";
  const clean = model.replace(/[|`\s]/g, "").slice(0, 120);
  return clean === "" ? "model not recorded" : `\`${clean}\``;
}

/** The change page's address: `APP_URL`'s origin when it is set and valid, else a path. */
export function changeLink(appUrl: string | undefined, changeId: string): string {
  if (!LINKABLE_ID.test(changeId)) return inertMarkdown(changeId, 128);
  const path = `/changes/${encodeURIComponent(changeId)}`;
  let origin = "";
  const configured = appUrl?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") origin = url.origin;
    } catch {
      // Not a URL: the link stays relative, which the issue page still opens.
    }
  }
  return `[${changeId}](${origin}${path})`;
}

/** One finding, read from its run, as a line shows it. */
export interface ShownFinding {
  severity: string | null;
  path: string | null;
  line: number | null;
  endLine: number | null;
  title: string | null;
}

/** One line of the list: a finding and one verdict on it. */
export interface MarkLine {
  verdict: FindingVerdict;
  /** Everything after this is undefined for a finding that is not shown. */
  shown: boolean;
  project?: string;
  changeId?: string;
  findingKey?: string;
  model?: string | null;
  finding?: ShownFinding | null;
  marks: number;
  notes: string[];
}

export interface MarksSummary {
  useful: MarkLine[];
  wrong: MarkLine[];
  /** False when there were more votes than one listing reads. */
  complete: boolean;
}

function lineText(line: MarkLine, appUrl: string | undefined): string {
  const parts: string[] = [
    `\`${(line.project ?? "").replace(/[`\s]/g, "")}\``,
    changeLink(appUrl, line.changeId ?? ""),
  ];
  const finding = line.finding;
  if (finding === null || finding === undefined) {
    parts.push("the finding could not be read");
  } else {
    if (finding.path !== null) {
      const where =
        finding.line === null
          ? finding.path
          : finding.endLine !== null
            ? `${finding.path}:${finding.line}-${finding.endLine}`
            : `${finding.path}:${finding.line}`;
      parts.push(inertMarkdown(where, 300));
    } else {
      parts.push("no file");
    }
    if (finding.severity !== null) parts.push(finding.severity);
  }
  parts.push(modelCode(line.model ?? null));
  if (line.marks > 1) parts.push(`${line.marks} marks`);
  let text = `- ${parts.join(" · ")}`;
  if (finding?.title) text += `: ${inertMarkdown(finding.title, MAX_TITLE_CHARS)}`;
  if (line.notes.length > 0) {
    text += ` (note: ${line.notes.map((note) => inertMarkdown(note, 200)).join("; ")})`;
  }
  return text;
}

/**
 * How many shown lines each group gets: each keeps up to half the cap, and a
 * group that needs less leaves the rest to the other.
 */
function shares(useful: number, wrong: number, cap: number): { useful: number; wrong: number } {
  const half = Math.floor(cap / 2);
  const u = Math.min(useful, Math.max(half, cap - wrong));
  return { useful: u, wrong: Math.min(wrong, cap - u) };
}

const COUNT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function groupLines(
  label: string,
  lines: readonly MarkLine[],
  limit: number,
  appUrl: string | undefined,
): string[] {
  const shown = lines.filter((line) => line.shown);
  const hidden = lines.length - shown.length;
  const out = ["", `**${label} (${COUNT.format(lines.length)})**`, ""];
  out.push(...shown.slice(0, limit).map((line) => lineText(line, appUrl)));
  if (shown.length > limit) {
    out.push(
      `- ${COUNT.format(shown.length - limit)} more left out: the list stops at ${MAX_LINES} lines`,
    );
  }
  if (hidden > 0) {
    out.push(
      `- ${COUNT.format(hidden)} on private projects not listed in \`REVIEW_EVAL_SOURCE_PROJECTS\`: counted, not shown`,
    );
  }
  return out;
}

/** The report's heading for a week: also how a repeat is recognised. */
export function marksHeading(week: { start: string; last: string }): string {
  return `**Review findings marked, ${week.start} to ${week.last} (UTC)**`;
}

export function marksBody(summary: MarksSummary, appUrl: string | undefined): string {
  const lines: string[] = [];
  const total = summary.useful.length + summary.wrong.length;
  if (total === 0) {
    lines.push("No findings were marked this week.");
  } else {
    lines.push(
      `- **Marked:** ${COUNT.format(summary.useful.length)} Useful, ${COUNT.format(summary.wrong.length)} Wrong`,
    );
    const usefulShown = summary.useful.filter((line) => line.shown).length;
    const wrongShown = summary.wrong.filter((line) => line.shown).length;
    const limit = shares(usefulShown, wrongShown, MAX_LINES);
    if (summary.useful.length > 0) {
      lines.push(...groupLines("Useful", summary.useful, limit.useful, appUrl));
    }
    if (summary.wrong.length > 0) {
      lines.push(...groupLines("Wrong", summary.wrong, limit.wrong, appUrl));
    }
  }
  if (!summary.complete) {
    lines.push("", "Some marks may be missing: there were more than one listing reads.");
  }
  lines.push(
    "",
    "One line per finding and mark, by when the mark was made. Findings on private projects are shown only for this project and the projects in `REVIEW_EVAL_SOURCE_PROJECTS`. To turn these into review eval cases, run `npm run eval:candidates` (docs/developer/review-evals.md, Candidates from marks).",
  );
  return lines.join("\n");
}

const DESCRIPTION = [
  "One comment a week, each Monday, listing the AI review findings people marked Useful or Wrong over the week just ended (Monday to Sunday, UTC): the project, the change, the file and line, the severity, the model and any note. It is where to start before running `npm run eval:candidates`.",
  "",
  "Findings on private projects are shown only for this project and the projects in `REVIEW_EVAL_SOURCE_PROJECTS`; others are counted, with nothing about them shown.",
  "",
  "Posted by the daily housekeeping job (`review-marks-report`, src/billing/review-marks-report.ts). Leave this issue open: the next list is added to it. Closing it starts a new one.",
].join("\n");

interface RunRow {
  id: string;
  change_id: string;
  evaluator_type: string;
  issues: string | null;
  llm_model: string | null;
  review_model: string | null;
}

/** The named runs' findings and model, by run id. */
async function readRuns(db: D1Database, ids: readonly string[]): Promise<Map<string, RunRow>> {
  const runs = new Map<string, RunRow>();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    const result = await db
      .prepare(
        `SELECT id, change_id, evaluator_type, issues, llm_model,
           json_extract(review, '$.model') AS review_model
         FROM eval_runs WHERE id IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(...chunk)
      .all<RunRow>();
    for (const row of result.results ?? []) runs.set(row.id, row);
  }
  return runs;
}

function runIssues(row: RunRow): string[] {
  if (row.issues === null) return [];
  try {
    const parsed = JSON.parse(row.issues) as unknown;
    return Array.isArray(parsed) ? parsed.filter((i): i is string => typeof i === "string") : [];
  } catch {
    return [];
  }
}

const SEVERITY = /^\[(blocker|major|minor|nit)\] /;

/** A finding line read for the list; null when the run has no finding there. */
export function readFinding(issue: string | undefined): ShownFinding | null {
  if (issue === undefined || !isFindingLine(issue)) return null;
  const parsed = parseFindingLine(issue);
  if (parsed === null) {
    // A finding the strict parser can't place (no file, say): its severity still reads.
    return {
      severity: SEVERITY.exec(issue)?.[1] ?? null,
      path: null,
      line: null,
      endLine: null,
      title: issue.replace(SEVERITY, ""),
    };
  }
  return {
    severity: parsed.severity,
    path: parsed.path,
    line: parsed.line ?? null,
    endLine: parsed.endLine ?? null,
    title: parsed.title,
  };
}

/**
 * The project a change is in, or null when it has none it can prove (a legacy
 * change, or a project that no longer exists). A project that can't be read
 * throws, so the report posts nothing rather than counting its marks as hidden.
 */
async function changeProject(
  env: ReviewMarksReportEnv,
  logger: Logger,
  change: Change,
  cache: Map<string, ProjectEntry | null>,
): Promise<ProjectEntry | null> {
  // A change from before project ids names its project only by name, and two
  // projects can share one, so it can't prove whose it is: it is counted and
  // never shown, like a change that no longer exists.
  if (change.projectId === undefined) return null;
  const key = change.projectId;
  if (cache.has(key)) return cache.get(key) ?? null;
  const found = await getProjectById(env.STATE, change.projectId, logger);
  if (!found.success && found.error.code !== "NOT_FOUND") {
    throw new Error(`Project ${change.projectId} could not be read`);
  }
  const project = found.success ? found.data : null;
  cache.set(key, project);
  return project;
}

/**
 * The week's marks as lines: one per finding and verdict, the shown ones with
 * what their run says, sorted by project, change and finding.
 */
export async function summarizeMarks(
  env: ReviewMarksReportEnv,
  logger: Logger,
  week: { start: string; end: string },
  allowed: readonly ProjectRef[],
): Promise<MarksSummary> {
  const listed = await listFindingFeedbackSince(env.STATE, week.start);
  const votes = listed.votes.filter((vote) => vote.at.slice(0, 10) < week.end);

  const changeIds = [...new Set(votes.map((vote) => vote.changeId))];
  const changes = new Map<string, Change>();
  for (let i = 0; i < changeIds.length; i += ID_CHUNK) {
    const result = await getChangesByIds(env.DB, logger, changeIds.slice(i, i + ID_CHUNK));
    if (!result.success) throw new Error(result.error.message);
    for (const change of result.data) changes.set(change.id, change);
  }

  const projects = new Map<string, ProjectEntry | null>();
  /** The eligible project of each change, by change id; absent when not eligible. */
  const eligible = new Map<string, ProjectEntry>();
  for (const change of changes.values()) {
    const project = await changeProject(env, logger, change, projects);
    if (project !== null && isEligible(project, allowed)) eligible.set(change.id, project);
  }

  // One line per finding and verdict; several people's marks share it.
  const byLine = new Map<string, { verdict: FindingVerdict; votes: ChangeFindingVote[] }>();
  for (const vote of votes) {
    const id = `${vote.changeId}\u0000${vote.findingKey}\u0000${vote.verdict}`;
    const entry = byLine.get(id) ?? { verdict: vote.verdict, votes: [] };
    entry.votes.push(vote);
    byLine.set(id, entry);
  }

  // Only the runs of shown findings are read: a hidden one's text is never fetched.
  const runIds = [
    ...new Set(
      votes
        .filter((vote) => eligible.has(vote.changeId))
        .flatMap((vote) => {
          const key = parseFindingKey(vote.findingKey);
          return key === null ? [] : [key.runId];
        }),
    ),
  ];
  const runs = await readRuns(env.DB, runIds);

  const lines: MarkLine[] = [];
  for (const { verdict, votes: lineVotes } of byLine.values()) {
    const first = lineVotes[0] as ChangeFindingVote;
    const project = eligible.get(first.changeId);
    if (project === undefined) {
      lines.push({ verdict, shown: false, marks: lineVotes.length, notes: [] });
      continue;
    }
    const key = parseFindingKey(first.findingKey);
    const run = key === null ? undefined : runs.get(key.runId);
    // The run must be the change's own AI review: a vote names both, and a
    // run of another change says nothing about this one.
    const own =
      run !== undefined && run.change_id === first.changeId && run.evaluator_type === "llm";
    const finding = own && key !== null ? readFinding(runIssues(run)[key.index]) : null;
    lines.push({
      verdict,
      shown: true,
      project: `${project.namespace}/${project.slug}`,
      changeId: first.changeId,
      findingKey: first.findingKey,
      model: own ? (run.llm_model ?? run.review_model ?? null) : null,
      finding,
      marks: lineVotes.length,
      notes: [],
    });
  }

  const order = (a: MarkLine, b: MarkLine) => {
    const ka = parseFindingKey(a.findingKey ?? "");
    const kb = parseFindingKey(b.findingKey ?? "");
    return (
      Number(b.shown) - Number(a.shown) ||
      (a.project ?? "").localeCompare(b.project ?? "") ||
      (a.changeId ?? "").localeCompare(b.changeId ?? "") ||
      (ka?.runId ?? "").localeCompare(kb?.runId ?? "") ||
      (ka?.index ?? 0) - (kb?.index ?? 0)
    );
  };
  const useful = lines.filter((line) => line.verdict === "useful").sort(order);
  const wrong = lines.filter((line) => line.verdict === "wrong").sort(order);

  // Notes: Wrong marks only, on the lines that will be printed, one read each.
  const limit = shares(
    useful.filter((line) => line.shown).length,
    wrong.filter((line) => line.shown).length,
    MAX_LINES,
  );
  for (const line of wrong.filter((l) => l.shown).slice(0, limit.wrong)) {
    const lineVotes =
      byLine.get(`${line.changeId}\u0000${line.findingKey}\u0000wrong`)?.votes ?? [];
    for (const vote of lineVotes) {
      try {
        const note = await readFeedbackNote(env.STATE, vote);
        if (note !== undefined && !line.notes.includes(note)) line.notes.push(note);
      } catch (error) {
        logger.warn("A review finding mark's note could not be read", {
          changeId: vote.changeId,
          why: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return { useful, wrong, complete: listed.complete };
}

export type ReviewMarksReportOutcome =
  | { status: "skipped"; why: string }
  | { status: "failed"; why: string }
  | {
      status: "reported";
      week: string;
      useful: number;
      wrong: number;
      hidden: number;
      post: OpsReportOutcome;
    };

/**
 * On a Monday, list last week's marked review findings on the standing issue.
 * Never throws: a scheduled job's failure is logged, and nothing else depends
 * on this list. With no `OPS_ALERT_PROJECT` it does nothing at all: the list
 * is for the ops project, and without one there is nowhere it belongs.
 */
export async function reportReviewMarks(
  env: ReviewMarksReportEnv,
  logger: Logger,
  now: Date = new Date(),
): Promise<ReviewMarksReportOutcome> {
  const week = reportWeek(now);
  if (week === null) return { status: "skipped", why: "reports run on Mondays (UTC)" };
  if (!env.OPS_ALERT_PROJECT?.trim()) {
    return { status: "skipped", why: "OPS_ALERT_PROJECT is not set" };
  }
  const ops = parseAlertProject(env.OPS_ALERT_PROJECT);
  if (ops === null) return { status: "skipped", why: "OPS_ALERT_PROJECT is not a namespace/slug" };
  const allowed = [ops, ...parseEvalSourceProjects(env.REVIEW_EVAL_SOURCE_PROJECTS)];

  let summary: MarksSummary;
  try {
    summary = await summarizeMarks(env, logger, week, allowed);
  } catch (error) {
    const why = `marked findings unreadable: ${error instanceof Error ? error.message : String(error)}`;
    logger.error("Weekly marked review findings could not be read", undefined, {
      week: week.start,
      why,
    });
    return { status: "failed", why };
  }
  const hidden = [...summary.useful, ...summary.wrong].filter((line) => !line.shown).length;
  logger.info("Weekly marked review findings", {
    event: "review_marks_weekly",
    week: week.start,
    useful: summary.useful.length,
    wrong: summary.wrong.length,
    hidden,
  });

  try {
    const post = await postOpsReport(env, logger, {
      title: REVIEW_MARKS_REPORT_TITLE,
      description: DESCRIPTION,
      heading: marksHeading(week),
      body: marksBody(summary, env.APP_URL),
    });
    if (post.status === "failed") {
      logger.error("Weekly marked review findings could not be posted", undefined, {
        week: week.start,
        why: post.why,
      });
    }
    return {
      status: "reported",
      week: week.start,
      useful: summary.useful.length,
      wrong: summary.wrong.length,
      hidden,
      post,
    };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    logger.error("Weekly marked review findings could not be posted", undefined, {
      week: week.start,
      why,
    });
    return { status: "failed", why };
  }
}
