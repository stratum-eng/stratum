/**
 * What a project's readers see, as opposed to its writers.
 *
 * On a public project `canReadProject` is true for everyone, signed in or
 * not, so anything a read-gated route returns goes to the whole internet.
 * GitHub's public-repository model is the baseline: code, issues, pull
 * requests and their discussion are public; settings, mirror and sync
 * configuration, raw failure text from the infrastructure, cost and usage
 * are for the people who run the project. The helpers here are the one place
 * a route turns a writer's view into a reader's, so the API, the web pages and
 * the MCP tools (which call the API) agree.
 */
import { INCOMPLETE_REVIEW_REASON_PREFIXES, splitAdvisory } from "../evaluation/advisory";
import type { Deployment } from "../storage/deployments";
import type { EventRecord } from "../storage/events";
import type { Change, ImportProgress, PromotionWaiting } from "../types";

/** Event types that describe the project's push-mirror configuration, which
 * only project admins can see or change (routes/mirror.ts). */
export const WRITER_ONLY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "mirror.diverged",
  "mirror.failed",
]);

/** Payload keys that carry raw failure text from a deploy or sync: exception
 * messages, upstream git and HTTP errors, secret and env names. */
const WRITER_ONLY_PAYLOAD_KEYS: readonly string[] = ["reason", "error"];

/**
 * The activity feed as a non-writer may see it: push-mirror events are left
 * out, and failure text is removed from the rest. Writers get every event
 * unchanged.
 */
export function eventsForViewer(events: EventRecord[], canWrite: boolean): EventRecord[] {
  if (canWrite) return events;
  return events.flatMap((event) => {
    if (WRITER_ONLY_EVENT_TYPES.has(event.type)) return [];
    if (!WRITER_ONLY_PAYLOAD_KEYS.some((key) => key in event.payload)) return [event];
    const payload = { ...event.payload };
    for (const key of WRITER_ONLY_PAYLOAD_KEYS) delete payload[key];
    return [{ ...event, payload }];
  });
}

/**
 * An import or sync job as a non-writer may see it: its state and progress,
 * without the raw `logs` and `errors`, which hold upstream git and HTTP error
 * text (`Import failed: <message>`). Writers get it unchanged.
 */
export function importProgressForViewer(
  progress: ImportProgress,
  canWrite: boolean,
): ImportProgress {
  if (canWrite) return progress;
  return { ...progress, logs: [], errors: [] };
}

/**
 * A deployment as a non-writer may see it: what was deployed, where, by whom
 * and how it ended, without `logTail` (a redacted provider payload) or
 * `reason`, which for a failure holds raw exception text, the names of
 * missing or undecryptable project secrets and operator env names
 * (deploy/runner.ts). `leaseExpiresAt` is the runner's internal lock. Writers
 * get it unchanged.
 */
export function deploymentForViewer(deployment: Deployment, canWrite: boolean): Deployment {
  if (canWrite) return deployment;
  const { logTail: _logTail, reason: _reason, leaseExpiresAt: _lease, ...rest } = deployment;
  return rest;
}

/** The fields of an evaluation run that say what it cost and which model ran. */
type EvalRunCostFields = "llmTokens" | "llmTokensEstimated" | "usdMicros" | "llmModel";

/**
 * An evaluation run as a non-writer may see it: its verdict, score, reason and
 * findings, without what it cost (tokens, dollars) or which paid model ran it.
 * Cost and provider choice are the operator's business, as GitHub keeps
 * Actions billing private on a public repository. Writers get it unchanged.
 */
export function evalRunForViewer<
  T extends Partial<Record<EvalRunCostFields, unknown>> & {
    evaluatorType: string;
    reason: string;
    outcome?: { kind: string };
  },
>(run: T, canWrite: boolean): Omit<T, EvalRunCostFields> | T {
  if (canWrite) return run;
  const {
    llmTokens: _tokens,
    llmTokensEstimated: _estimated,
    usdMicros: _usd,
    llmModel: _model,
    ...rest
  } = run;
  return { ...rest, reason: evalReasonForViewer(run) };
}

/** Said in place of failure detail a reader does not get. */
const DETAIL_FOR_WRITERS = "the details are shown to the project's writers.";

/** A review that only ran out of time: these words name a duration, nothing internal. */
const TIMEOUT_REASON =
  /^(?:LLM evaluator failed closed(?: on part \d+ of \d+)?: no verdict within \d+ms|llm evaluator did not finish within \d+ms)\.?/;

/** The sentence an incremental review adds after a timeout: how far it read. */
const COVERAGE_NOTE =
  /^\s*(Reviewed (?:only|in full) up to [0-9a-f]{7,40}(?:; the commits after it have not been reviewed)?\.)/;

/** "<evaluator> unavailable: <why>", written when an evaluator could not be built. */
const UNAVAILABLE_REASON = /^(\S+) unavailable: /;

/** The webhook evaluator's own words when it could not call its receiver. */
const WEBHOOK_FAILURE_LEADS = [
  "Webhook: signing secret unavailable",
  "Webhook evaluator failed closed",
];

/**
 * An evaluation run's reason as a non-writer may see it. A verdict's reason (what
 * the review found, which diff rule failed, what the tests printed) stays, as CI
 * output and review comments do on a public GitHub repository. What is replaced
 * is the reason an evaluator could not run at all, because that is
 * infrastructure talking: provider and transport errors, the names of project
 * secrets that are missing or cannot be decrypted, operator env names. Writers,
 * who can fix those, get the reason unchanged.
 */
export function evalReasonForViewer(run: {
  evaluatorType: string;
  reason: string;
  outcome?: { kind: string };
}): string {
  const { reason } = run;
  // An advisory run's reason opens with its own lead ("Advisory, would have
  // failed: "); the checks below read what follows it and keep the lead.
  const { rest } = splitAdvisory(reason);
  const lead = reason.slice(0, reason.length - rest.length);
  if (run.evaluatorType === "llm") {
    // A timeout is rebuilt from its own matched words and the coverage
    // sentence, so nothing else written after them (a provider error appended
    // to it) reaches a reader.
    const timeout = TIMEOUT_REASON.exec(rest);
    if (timeout) {
      const head = timeout[0].replace(/\.$/, "");
      const coverage = COVERAGE_NOTE.exec(rest.slice(timeout[0].length));
      return `${lead}${head}.${coverage ? ` ${coverage[1]}` : ""}`;
    }
    const incomplete =
      run.outcome?.kind === "incomplete" ||
      INCOMPLETE_REVIEW_REASON_PREFIXES.some((prefix) => rest.startsWith(prefix));
    if (incomplete) return `${lead}LLM evaluator error: ${DETAIL_FOR_WRITERS}`;
  }
  const unavailable = UNAVAILABLE_REASON.exec(rest);
  if (unavailable) return `${lead}${unavailable[1]} unavailable: ${DETAIL_FOR_WRITERS}`;
  const webhook = WEBHOOK_FAILURE_LEADS.find((failure) => rest.startsWith(failure));
  if (webhook !== undefined) return `${lead}${webhook}: ${DETAIL_FOR_WRITERS}`;
  return reason;
}

/** Text in a change's combined reason that comes from an evaluator that could not run. */
const INFRA_REASON_MARKERS: readonly string[] = [
  " unavailable: ",
  "project secret ",
  ...WEBHOOK_FAILURE_LEADS,
  ...INCOMPLETE_REVIEW_REASON_PREFIXES,
];

/**
 * A change's combined evaluation reason (`evalReason`, the failing evaluators'
 * reasons joined) as a non-writer may see it: when any part of it is an
 * evaluator that could not run, it is replaced as a whole, since the parts
 * are not delimited. The evaluation runs below it carry each verdict.
 */
export function changeEvalReasonForViewer(reason: string): string {
  if (!INFRA_REASON_MARKERS.some((marker) => reason.includes(marker))) return reason;
  return `One or more evaluators could not run: ${DETAIL_FOR_WRITERS}`;
}

/**
 * A change as a non-writer may see it: everything the change page shows, less
 * who was emailed about a promotion that waits on a person
 * (`promotionWaiting.userId`), and with an evaluator's infrastructure failure
 * kept out of `evalReason`. Writers get it unchanged.
 */
export type ChangeView = Omit<Change, "promotionWaiting"> & {
  promotionWaiting?: Omit<PromotionWaiting, "userId"> & { userId?: string };
};

export function changeForViewer(change: Change, canWrite: boolean): ChangeView {
  if (canWrite) return change;
  const view: ChangeView = { ...change };
  if (change.evalReason !== undefined) {
    view.evalReason = changeEvalReasonForViewer(change.evalReason);
  }
  if (change.promotionWaiting !== undefined) {
    const { userId: _userId, ...waiting } = change.promotionWaiting;
    view.promotionWaiting = waiting;
  }
  return view;
}

/**
 * A mirror pull request as a non-writer may see it: whether closing it on
 * GitHub failed, without the raw error GitHub's API returned. Writers get it
 * unchanged.
 */
export function externalPullRequestForViewer<
  T extends { closure: { state: string; error: string | null } },
>(view: T, canWrite: boolean): T {
  if (canWrite || view.closure.error === null) return view;
  return { ...view, closure: { ...view.closure, error: null } };
}
