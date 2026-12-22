/**
 * Stratum Review's findings as an inline GitHub pull request review (SI-35).
 *
 * The verdict comment (`buildEvaluationComment`, ./sync.ts) lists the `llm`
 * gate's findings as text: nobody can reply to one, resolve it, or see it next
 * to the line it is about. This posts the same findings as ONE review with an
 * inline comment per finding, on the lines of the pull request they name:
 *
 * - **It comments, it never blocks.** The review's event is `COMMENT`. The
 *   `stratum/evaluation` commit status is the gate; a review that requested
 *   changes would be a second gate nobody configured.
 * - **No duplicates.** Each comment carries a fingerprint marker. A finding
 *   whose fingerprint is already on the pull request, in one of our threads
 *   (open or resolved) or in one of our review bodies, is not posted again.
 * - **Fixed findings are resolved.** After a complete review, our open threads
 *   whose finding was not reported again are resolved. A review that failed,
 *   ran out of budget, or read only part of the change resolves nothing,
 *   because a finding it did not repeat may simply be one it did not look for.
 * - **Small points open no thread (SI-145).** Minor and nit findings are
 *   listed in the review's body, so a wording point never leaves a thread to
 *   resolve; `review.inlineMinorFindings: true` keeps them inline.
 * - **Nothing is lost.** A finding whose line is not part of the pull request's
 *   diff at its head (GitHub only takes comments on those lines) is listed in
 *   the review's body instead.
 * - **Nothing is committable.** Finding text is the model's, and the model read
 *   the diff, so every piece of it is held to one line of inert text: no HTML,
 *   no `@` mentions, no fenced blocks, so never a ```suggestion block a reader
 *   could commit with one click.
 *
 * Findings are read from the `llm` run's `issues`, in the form
 * `formatFinding` (src/evaluation/review-findings.ts) writes them, which is
 * also what is stored on the run. Issue lines in any other form (a legacy
 * verdict's bare strings, coverage notes) are not findings and stay in the
 * verdict comment only.
 *
 * A project turns this off with `review.inlineComments: false` in its policy
 * (SI-62); the verdict comment and status are posted either way.
 *
 * Best-effort like the rest of the GitHub report: every failure logs and
 * returns, and anything this cannot read safely (who we are on GitHub, which
 * threads are ours) stops it before it posts, since posting blind is what
 * would duplicate comments.
 */

import { reviewVerdictPassed } from "../evaluation/advisory";
import type { Logger } from "../utils/logger";
import type { GitHubClient, ReviewThreadSummary } from "./client";
import type { EvaluationReport } from "./sync";

/**
 * Who a review speaks as: which runs' findings it posts, the marker its
 * comments carry, and the words around them. Stratum Review is the `llm`
 * evaluator's; the agent reviewer (SI-105) posts with its own, so neither
 * mistakes the other's threads for its own, dedupes against them or resolves
 * them.
 */
export interface InlineReviewVoice {
  /** The `evaluatorType` of the runs whose issues are findings. */
  evaluator: string;
  /** The marker's name: `<!-- <name>:<fingerprint> -->`. Lowercase letters and hyphens. */
  marker: string;
  heading: string;
  footer: string;
  /**
   * Whether a complete review resolves this voice's open threads it did not
   * report again. Stratum Review reports every finding it sees; the agent
   * reviewer reports at most five, so a thread missing from its next report
   * may only have been crowded out, and its threads are never auto-resolved.
   */
  resolvesFixed: boolean;
}

export const STRATUM_REVIEW_VOICE: InlineReviewVoice = Object.freeze({
  evaluator: "llm",
  marker: "stratum-finding",
  heading: "### Stratum Review",
  footer: "_These comments do not block the merge; the `stratum/evaluation` status is the gate._",
  resolvesFixed: true,
});

export const AGENT_REVIEW_VOICE: InlineReviewVoice = Object.freeze({
  evaluator: "agent",
  marker: "stratum-agent-finding",
  heading: "### Stratum Agent Review (advisory)",
  footer:
    "_An agent reviewer read the whole repository at this commit. Advisory: these comments do not block the merge; the `stratum/evaluation` status is the gate._",
  resolvesFixed: false,
});

/** Inline comments one review may carry; the rest go in its body. */
export const MAX_INLINE_COMMENTS = 25;
/** Findings listed in a review body at most. */
const MAX_BODY_FINDINGS = 25;
/** Threads one run may resolve. */
const MAX_RESOLVES = 25;
/** Pages of changed files read, 100 files each. GitHub itself stops at 3,000 files. */
const MAX_FILE_PAGES = 30;
/** Pages of reviews read, 100 each. */
const MAX_REVIEW_PAGES = 5;
const PAGE_SIZE = 100;
/** Bound on any one piece of model text in a comment. */
const MAX_TEXT_CHARS = 1_000;

function markerPrefix(voice: InlineReviewVoice): string {
  return `<!-- ${voice.marker}:`;
}

function markerPattern(voice: InlineReviewVoice): RegExp {
  return new RegExp(`<!-- ${voice.marker}:([0-9a-f]{16}) -->`, "g");
}

export type InlineSeverity = "blocker" | "major" | "minor" | "nit";
const SEVERITY_ORDER: readonly InlineSeverity[] = ["blocker", "major", "minor", "nit"];

/** One finding, read back from its `issues` line. */
export interface InlineFinding {
  severity: InlineSeverity;
  path: string;
  /** Absent when the reviewer named no line: such a finding goes in the review's body. */
  line?: number;
  endLine?: number;
  /** The finding's title: its text up to the first ": ". */
  title: string;
  /** The rest of its text, possibly empty. */
  body: string;
  category: string;
  confidence: number;
}

/**
 * `[severity] path[:line[-end]] text (category, confidence n)`, as
 * `formatFinding` writes it. Anchored at both ends: a line that only contains
 * this shape is not a finding. A path with a space in it (the reviewer's
 * "(unknown file)" among them) does not match, which is right: there is no
 * file to place it in, and the verdict comment already lists it.
 */
const FINDING_LINE =
  /^\[(blocker|major|minor|nit)\] (\S+?)(?::(\d+)(?:-(\d+))?)? (.+) \(([^()]*), confidence ([0-9]*\.?[0-9]+)\)$/;

/** Read a finding back from an `issues` line, or null when the line is not one. */
export function parseFindingLine(issue: string): InlineFinding | null {
  const match = FINDING_LINE.exec(issue);
  if (!match) return null;
  const [, severity, path, start, end, text, category, confidence] = match;
  if (!severity || !path || !text || category === undefined || !confidence) return null;
  // "(unknown file)" is the reviewer naming no file; split at its space it
  // would read as a file called "(unknown".
  if (path.startsWith("(")) return null;
  const line = start !== undefined ? Number(start) : undefined;
  const endLine = end !== undefined ? Number(end) : undefined;
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return null;
  const split = text.indexOf(": ");
  return {
    severity: severity as InlineSeverity,
    path,
    ...(line !== undefined ? { line } : {}),
    ...(line !== undefined &&
    endLine !== undefined &&
    Number.isSafeInteger(endLine) &&
    endLine > line
      ? { endLine }
      : {}),
    title: split === -1 ? text : text.slice(0, split),
    body: split === -1 ? "" : text.slice(split + 2),
    category,
    confidence: Number(confidence),
  };
}

/**
 * A finding's identity across reviews: its file and the words of its title,
 * lowercased, deduplicated and sorted, so a model that rewords "Missing null
 * check" as "Null check missing" on the next run is not posted twice. The
 * line is deliberately left out: it moves as code is added above it.
 */
export async function findingFingerprint(
  finding: Pick<InlineFinding, "path" | "title">,
): Promise<string> {
  const words = [
    ...new Set(
      finding.title
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 2),
    ),
  ].sort();
  const key = `${finding.path}\n${words.join(" ") || finding.title.trim().toLowerCase()}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The fingerprints marked in a comment or review body. */
export function markedFingerprints(
  body: string,
  voice: InlineReviewVoice = STRATUM_REVIEW_VOICE,
): string[] {
  return [...body.matchAll(markerPattern(voice))].map((m) => m[1] as string);
}

function marker(fingerprint: string, voice: InlineReviewVoice = STRATUM_REVIEW_VOICE): string {
  return `${markerPrefix(voice)}${fingerprint} -->`;
}

/**
 * The new-side line numbers a unified-diff `patch` (one file's hunks, as
 * GitHub's pull request files endpoint returns it) shows, added or unchanged.
 * Those are the only lines GitHub accepts a `side: RIGHT` comment on.
 */
export function commentableLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next: number | null = null;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (next === null) continue;
    if (text.startsWith("+") || text.startsWith(" ")) {
      lines.add(next);
      next += 1;
    }
    // "-" lines are old-side only, "\ No newline" lines are neither.
  }
  return lines;
}

/** The first line of a finding's range that the pull request's diff shows. */
export function anchorLine(finding: InlineFinding, lines: Set<number> | undefined): number | null {
  if (!lines || finding.line === undefined) return null;
  const last = Math.min(finding.endLine ?? finding.line, finding.line + 200);
  for (let line = finding.line; line <= last; line++) {
    if (lines.has(line)) return line;
  }
  return null;
}

/**
 * Model text as one line of inert markdown: whitespace collapsed (so it cannot
 * open a fenced block, a heading or a list), HTML escaped (so it cannot close
 * our markup or hide content), `@` defused (so it notifies nobody), runs of
 * three backticks or tildes broken (belt and braces against a fence), and
 * bounded in length.
 */
export function inertText(text: string, max = MAX_TEXT_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return clipped
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@​")
    .replace(/([`~])(?=\1\1)/g, "$1​");
}

const SEVERITY_LABEL: Record<InlineSeverity, string> = {
  blocker: "Blocker",
  major: "Major",
  minor: "Minor",
  nit: "Nit",
};

function confidenceText(confidence: number): string {
  return String(Math.round(confidence * 100) / 100);
}

/** One inline comment's body. */
export function inlineCommentBody(
  finding: InlineFinding,
  fingerprint: string,
  voice: InlineReviewVoice = STRATUM_REVIEW_VOICE,
): string {
  const lines = [
    voice === STRATUM_REVIEW_VOICE
      ? `**${SEVERITY_LABEL[finding.severity]}** · ${inertText(finding.category, 40)} · confidence ${confidenceText(finding.confidence)}`
      : // The agent reports no confidence of its own: say whose finding it is instead.
        `**${SEVERITY_LABEL[finding.severity]}** · ${inertText(voice.heading.replace(/^#+\s*/, ""), 60)}`,
    "",
    `**${inertText(finding.title, 200)}**`,
  ];
  if (finding.body.length > 0) lines.push("", inertText(finding.body));
  lines.push("", marker(fingerprint, voice));
  return lines.join("\n");
}

/** The review's body: what it holds, findings it could not place, the commit. */
export function reviewBody(
  placed: number,
  unplaced: ReadonlyArray<{ finding: InlineFinding; fingerprint: string }>,
  commitSha: string,
  voice: InlineReviewVoice = STRATUM_REVIEW_VOICE,
  /** Minor and nit findings listed here instead of as threads (SI-145). */
  small: ReadonlyArray<{ finding: InlineFinding; fingerprint: string }> = [],
): string {
  const lines = [voice.heading, ""];
  if (placed > 0) {
    lines.push(
      `${placed} new ${placed === 1 ? "finding is" : "findings are"} on the lines ${placed === 1 ? "it is" : "they are"} about.`,
    );
  }
  let listed = 0;
  const list = (items: ReadonlyArray<{ finding: InlineFinding }>) => {
    for (const { finding } of items) {
      if (listed >= MAX_BODY_FINDINGS) break;
      listed += 1;
      const where =
        finding.line === undefined
          ? finding.path
          : finding.endLine !== undefined
            ? `${finding.path}:${finding.line}-${finding.endLine}`
            : `${finding.path}:${finding.line}`;
      const body = finding.body.length > 0 ? `: ${inertText(finding.body, 600)}` : "";
      lines.push(
        `- **${SEVERITY_LABEL[finding.severity]}** \`${inertText(where, 300).replace(/`/g, "")}\` ${inertText(finding.title, 200)}${body}`,
      );
    }
  };
  if (unplaced.length > 0) {
    if (lines.length > 2) lines.push("");
    lines.push(
      `${unplaced.length === 1 ? "This finding names a line" : "These findings name lines"} this pull request's diff does not show, so ${unplaced.length === 1 ? "it is" : "they are"} listed here:`,
      "",
    );
    list(unplaced);
  }
  if (small.length > 0) {
    if (lines.length > 2) lines.push("");
    lines.push(
      `${small.length === 1 ? "A smaller point" : "Smaller points"}, listed here rather than as ${small.length === 1 ? "a thread" : "threads"}: fix ${small.length === 1 ? "it" : "them"} if cheap, no reply needed.`,
      "",
    );
    list(small);
  }
  const total = unplaced.length + small.length;
  if (total > listed) lines.push("", `_${total - listed} more on the change page._`);
  lines.push("", `**Reviewed commit:** \`${commitSha.slice(0, 10)}\``, "", voice.footer);
  // Every finding in the body is marked, including any past the listing cap,
  // so the next review does not list it again.
  if (total > 0) {
    lines.push("", ...[...unplaced, ...small].map(({ fingerprint }) => marker(fingerprint, voice)));
  }
  return lines.join("\n");
}

/** A GitHub App is `name[bot]` over REST and `name` over GraphQL. */
function sameLogin(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  const strip = (login: string) => login.replace(/\[bot\]$/, "").toLowerCase();
  return strip(a) === strip(b);
}

/**
 * Whether the `llm` runs read the whole change and produced a verdict, so a
 * finding they did not report again can be taken as fixed. A run that failed
 * closed, errored, was refused by a budget, or reviewed only part of the change
 * passes no such judgement: it failed without findings, said it was partial,
 * or noted that its diff was truncated.
 */
export function reviewWasComplete(
  runs: ReadonlyArray<{ passed: boolean; reason: string; issues?: string[] }>,
  findingsPerRun: readonly number[],
): boolean {
  if (runs.length === 0) return false;
  return runs.every(
    (run, i) =>
      // An advisory review that failed closed (a timeout, an unreadable answer)
      // is passed by advisory mode, but it read nothing: its own verdict decides.
      (reviewVerdictPassed(run) || (findingsPerRun[i] ?? 0) > 0) &&
      !/partial review/i.test(run.reason) &&
      // A review cut at its window never read the rest of the diff, so a
      // finding there it did not repeat is unread, not fixed.
      !(run.issues ?? []).some((issue) => issue.startsWith("Diff truncated for review")),
  );
}

export interface InlineReviewClient {
  getIssueCommentAuthor: GitHubClient["getIssueCommentAuthor"];
  listPullRequestFilesPage: GitHubClient["listPullRequestFilesPage"];
  listPullRequestReviewsPage: GitHubClient["listPullRequestReviewsPage"];
  listReviewThreads: GitHubClient["listReviewThreads"];
  createReview: GitHubClient["createReview"];
  resolveReviewThread: GitHubClient["resolveReviewThread"];
}

export interface PostInlineReviewOpts {
  client: InlineReviewClient;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The pull request head the findings were made on; comments anchor to it. */
  commitSha: string;
  evaluation: EvaluationReport;
  /**
   * The verdict comment this run just posted or edited. Its author is who we
   * are on GitHub, which is how our own threads and reviews are told apart
   * from anyone else's that carry the same marker.
   */
  summaryCommentId: number;
  /** Who the review speaks as. Stratum Review's unless given. */
  voice?: InlineReviewVoice;
  /**
   * Every finding goes in the review's body: no thread is opened and none is
   * resolved. For a reviewer whose project turned inline comments off but
   * whose findings have nowhere else to appear (the agent reviewer).
   */
  bodyOnly?: boolean;
}

export interface InlineReviewOutcome {
  posted: number;
  unplaced: number;
  /** Minor and nit findings listed in the review's summary (SI-145). */
  listed: number;
  skippedDuplicates: number;
  resolved: number;
  /** Why nothing was posted, when nothing could be. */
  skipped?: string;
}

/**
 * How many findings the review just posted carried: inline, in its body, or
 * listed there as minor. Zero when no review was posted (all duplicates,
 * skipped, or refused); resolving a fixed thread posts no finding.
 */
export function findingsPosted(outcome: InlineReviewOutcome): number {
  return outcome.posted + (outcome.unplaced ?? 0) + (outcome.listed ?? 0);
}

/** Post the `llm` gate's findings as an inline review. See the module comment. */
export async function postInlineReview(
  opts: PostInlineReviewOpts,
  logger: Logger,
): Promise<InlineReviewOutcome> {
  const { client, owner, repo, pullNumber, commitSha, evaluation } = opts;
  const voice = opts.voice ?? STRATUM_REVIEW_VOICE;
  const outcome: InlineReviewOutcome = {
    posted: 0,
    unplaced: 0,
    listed: 0,
    skippedDuplicates: 0,
    resolved: 0,
  };

  const runs = evaluation.results.filter((r) => r.evaluatorType === voice.evaluator);
  if (runs.length === 0) return { ...outcome, skipped: "no review ran" };
  // The project turned inline comments off (`review.inlineComments: false`,
  // SI-62): post nothing and resolve nothing, so a thread a person left open
  // is not closed by a feature they switched off.
  if (runs.some((run) => run.inlineReview === false)) {
    return { ...outcome, skipped: "turned off by policy" };
  }
  // A review still running as a reviewer job (SI-33) has no findings yet. Its
  // placeholder passes with none, which would read as a complete review that
  // fixed every open thread, so nothing is posted or resolved until it lands.
  if (runs.some((run) => run.outcome?.kind === "pending")) {
    return { ...outcome, skipped: "review in progress" };
  }
  // Minor and nit findings go in the review's summary, not as threads (SI-145),
  // unless the policy keeps them inline (`review.inlineMinorFindings: true`).
  const smallInline = runs.some((run) => run.inlineReview === "all");
  const perRun = runs.map((run) =>
    (run.issues ?? []).map(parseFindingLine).filter((f): f is InlineFinding => f !== null),
  );
  const findings = perRun
    .flat()
    .sort(
      (a, b) =>
        SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
        b.confidence - a.confidence,
    );
  const complete = reviewWasComplete(
    runs,
    perRun.map((list) => list.length),
  );
  if (findings.length === 0 && !complete) return { ...outcome, skipped: "no findings" };

  const author = await client.getIssueCommentAuthor(owner, repo, opts.summaryCommentId);
  if (!author.success) {
    logger.warn("Inline review skipped: could not tell who Stratum is on GitHub", {
      pullNumber,
      error: author.error,
    });
    return { ...outcome, skipped: "unknown author" };
  }
  const self = author.login;

  const threads = await client.listReviewThreads(owner, repo, pullNumber);
  if (!threads.success) {
    logger.warn("Inline review skipped: could not read the pull request's threads", {
      pullNumber,
      error: threads.error,
    });
    return { ...outcome, skipped: "threads unreadable" };
  }
  const mine: ReviewThreadSummary[] = threads.threads.filter(
    (t) => sameLogin(t.authorLogin, self) && t.body.includes(markerPrefix(voice)),
  );

  const posted = new Set<string>(mine.flatMap((t) => markedFingerprints(t.body, voice)));
  for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
    const reviews = await client.listPullRequestReviewsPage(
      owner,
      repo,
      pullNumber,
      page,
      PAGE_SIZE,
    );
    if (!reviews.success) {
      logger.warn("Inline review skipped: could not read the pull request's reviews", {
        pullNumber,
        error: reviews.error,
      });
      return { ...outcome, skipped: "reviews unreadable" };
    }
    for (const item of reviews.items) {
      if (typeof item !== "object" || item === null) continue;
      const { user, body } = item as { user?: { login?: unknown } | null; body?: unknown };
      if (typeof body !== "string" || typeof user?.login !== "string") continue;
      if (!sameLogin(user.login, self)) continue;
      for (const fp of markedFingerprints(body, voice)) posted.add(fp);
    }
    if (reviews.items.length < PAGE_SIZE) break;
  }

  const lines = new Map<string, Set<number>>();
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const files = await client.listPullRequestFilesPage(owner, repo, pullNumber, page, PAGE_SIZE);
    if (!files.success) {
      // Without the diff nothing can be anchored; every finding still goes
      // in the body, which is the fallback this exists for.
      logger.warn("Could not read the pull request's files; findings go in the review body", {
        pullNumber,
        error: files.error,
      });
      break;
    }
    for (const item of files.items) {
      if (typeof item !== "object" || item === null) continue;
      const { filename, patch } = item as { filename?: unknown; patch?: unknown };
      if (typeof filename !== "string" || typeof patch !== "string") continue;
      lines.set(filename, commentableLines(patch));
    }
    if (files.items.length < PAGE_SIZE) break;
  }

  const current = new Set<string>();
  const inline: Array<{ path: string; line: number; side: "RIGHT"; body: string }> = [];
  const unplaced: Array<{ finding: InlineFinding; fingerprint: string }> = [];
  const small: Array<{ finding: InlineFinding; fingerprint: string }> = [];
  /** The findings behind `inline`, in case GitHub refuses the anchors. */
  const placedFindings: Array<{ finding: InlineFinding; fingerprint: string }> = [];
  for (const finding of findings) {
    const fingerprint = await findingFingerprint(finding);
    if (current.has(fingerprint)) continue;
    current.add(fingerprint);
    if (posted.has(fingerprint)) {
      outcome.skippedDuplicates += 1;
      continue;
    }
    if (!smallInline && (finding.severity === "minor" || finding.severity === "nit")) {
      small.push({ finding, fingerprint });
      continue;
    }
    const line = opts.bodyOnly ? null : anchorLine(finding, lines.get(finding.path));
    if (line !== null && inline.length < MAX_INLINE_COMMENTS) {
      inline.push({
        path: finding.path,
        line,
        side: "RIGHT",
        body: inlineCommentBody(finding, fingerprint, voice),
      });
      placedFindings.push({ finding, fingerprint });
    } else {
      unplaced.push({ finding, fingerprint });
    }
  }

  if (inline.length > 0 || unplaced.length > 0 || small.length > 0) {
    const first = await client.createReview({
      owner,
      repo,
      pull_number: pullNumber,
      commit_id: commitSha,
      body: reviewBody(inline.length, unplaced, commitSha, voice, small),
      event: "COMMENT",
      comments: inline,
    });
    if (first.success) {
      outcome.posted = inline.length;
      outcome.unplaced = unplaced.length;
      outcome.listed = small.length;
    } else if (first.status === 422 && inline.length > 0) {
      // GitHub refused an anchor (the head moved, or a line it will not take).
      // Post every finding in the body rather than lose them.
      logger.warn("GitHub refused the inline comments; posting the findings in the review body", {
        pullNumber,
        error: first.error,
      });
      const everything = [...placedFindings, ...unplaced];
      const retry = await client.createReview({
        owner,
        repo,
        pull_number: pullNumber,
        commit_id: commitSha,
        body: reviewBody(0, everything, commitSha, voice, small),
        event: "COMMENT",
        comments: [],
      });
      if (retry.success) {
        outcome.unplaced = everything.length;
        outcome.listed = small.length;
      } else {
        logger.warn("Failed to post the inline review", { pullNumber, error: retry.error });
        return outcome;
      }
    } else {
      logger.warn("Failed to post the inline review", { pullNumber, error: first.error });
      return outcome;
    }
  }

  if (complete && voice.resolvesFixed && !opts.bodyOnly) {
    // Only threads we can see: past the first 100, a thread is left as it is.
    const stale = mine.filter(
      (t) => !t.isResolved && markedFingerprints(t.body, voice).every((fp) => !current.has(fp)),
    );
    for (const thread of stale.slice(0, MAX_RESOLVES)) {
      const resolved = await client.resolveReviewThread(thread.id);
      if (resolved.success) outcome.resolved += 1;
      else {
        logger.warn("Could not resolve a fixed finding's thread", {
          pullNumber,
          error: resolved.error,
        });
      }
    }
  }

  logger.info("Posted review findings inline", { pullNumber, voice: voice.marker, ...outcome });
  return outcome;
}
