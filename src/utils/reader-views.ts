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
import type { Deployment } from "../storage/deployments";
import type { EventRecord } from "../storage/events";
import type { Change, ImportProgress, PromotionWaiting } from "../types";

/** Event types that describe the project's push-mirror configuration, which
 * only project admins can see or change (routes/mirror.ts). */
const WRITER_ONLY_EVENT_TYPES: ReadonlySet<string> = new Set(["mirror.diverged", "mirror.failed"]);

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
export function evalRunForViewer<T extends Partial<Record<EvalRunCostFields, unknown>>>(
  run: T,
  canWrite: boolean,
): Omit<T, EvalRunCostFields> | T {
  if (canWrite) return run;
  const {
    llmTokens: _tokens,
    llmTokensEstimated: _estimated,
    usdMicros: _usd,
    llmModel: _model,
    ...rest
  } = run;
  return rest;
}

/**
 * A change as a non-writer may see it: everything the change page shows, less
 * who was emailed about a promotion that waits on a person
 * (`promotionWaiting.userId`). Writers get it unchanged.
 */
export type ChangeView = Omit<Change, "promotionWaiting"> & {
  promotionWaiting?: Omit<PromotionWaiting, "userId"> & { userId?: string };
};

export function changeForViewer(change: Change, canWrite: boolean): ChangeView {
  if (canWrite || change.promotionWaiting === undefined) return change;
  const { userId: _userId, ...waiting } = change.promotionWaiting;
  return { ...change, promotionWaiting: waiting };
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
