import { type EventActorType, insertEvent } from "../storage/events";
import type { Queue } from "../types";
import type { Logger } from "../utils/logger";
import { createLogger } from "../utils/logger";

export type StratumEvent =
  | {
      type: "change.created";
      project: string;
      changeId: string;
      workspace: string;
      /** The change's title as its author wrote it, when it has one (SI-393). */
      title?: string;
    }
  | {
      type: "change.evaluated";
      project: string;
      changeId: string;
      score: number;
      passed: boolean;
      /** The change's title as its author wrote it, when it has one (SI-393). */
      title?: string;
      /**
       * The evaluator type of the gate that blocked the change (`secret_scan`,
       * `llm`, `checks` and so on), when it failed and one gate's verdict did
       * it (SI-393). Absent on a pass and on a run that could not finish.
       */
      blockingGate?: string;
    }
  | {
      type: "change.merged";
      project: string;
      changeId: string;
      commit: string;
      /** Set when the change's pull request merged on GitHub (SI-283). */
      via?: "github";
      /** The GitHub login that merged it, when `via` is `github`. */
      githubMergedBy?: string;
      /** The change's title as its author wrote it, when it has one (SI-393). */
      title?: string;
    }
  // A change was linked to a pull request on GitHub it had not been linked to
  // before (SI-393): its first promotion, or a promotion after its earlier
  // pull request was closed or moved. Pushing a new revision to the pull
  // request the change already has does not emit it again.
  | {
      type: "change.promoted";
      project: string;
      changeId: string;
      pullRequestNumber: number;
      /** The pull request's `https://github.com/<owner>/<repo>/pull/<n>` page. */
      pullRequestUrl: string;
      /** The change's title as its author wrote it, when it has one. */
      title?: string;
    }
  // A review's findings were posted to the change's pull request on GitHub
  // (SI-393). The count only: never a finding's text, file or line.
  | {
      type: "review.findings_posted";
      project: string;
      changeId: string;
      pullRequestNumber: number;
      /** Findings in the review just posted: inline, in its body, or listed as minor. */
      count: number;
      /** Which reviewer posted them: Stratum Review (`llm`) or the agent reviewer. */
      reviewer: "stratum_review" | "agent_review";
      /** The change's title as its author wrote it, when it has one. */
      title?: string;
    }
  | { type: "change.rejected"; project: string; changeId: string; via?: "github" }
  | { type: "change.reverted"; project: string; changeId: string; revertCommit: string }
  | { type: "change.commented"; project: string; changeId: string }
  | {
      type: "change.reviewed";
      project: string;
      changeId: string;
      verdict: "approve" | "request_changes" | "comment";
    }
  | { type: "project.created"; project: string }
  | { type: "project.imported"; project: string; sourceUrl: string }
  // workspace.deleted is deliberately absent: the delete path only knows the
  // project ID, and events are scoped by project name. It lands with the
  // project-identity unification work.
  | { type: "workspace.created"; project: string; workspace: string }
  | { type: "sync.completed"; project: string; commit?: string }
  | { type: "issue.opened"; project: string; issueNumber: number; title: string }
  | { type: "issue.commented"; project: string; issueNumber: number }
  | {
      type: "issue.closed";
      project: string;
      issueNumber: number;
      title: string;
      changeId?: string;
    }
  // Deploy work never travels on this registry — `stratum-deploys` carries it.
  // These are notifications *about* a deploy, for webhooks and analytics, and a
  // subscriber that never sees one has lost a notification, not a deployment.
  | {
      type: "deployment.requested";
      project: string;
      deploymentId: string;
      name: string;
      target: string;
      commit: string;
      changeId?: string;
    }
  | {
      type: "deployment.succeeded";
      project: string;
      deploymentId: string;
      name: string;
      target: string;
      commit: string;
      url?: string;
    }
  | {
      type: "deployment.failed";
      project: string;
      deploymentId: string;
      name: string;
      target: string;
      commit: string;
      /** Already redacted against the deployment's secret values by the runner. */
      reason: string;
    }
  // Push mirror (#417). Both mean the GitHub copy has stopped following the
  // project and will not catch up by itself: `diverged` until an admin resumes
  // the mirror, `failed` until the next merge or a resume.
  | { type: "mirror.diverged"; project: string; repo: string; reason: string }
  | { type: "mirror.failed"; project: string; repo: string; reason: string }
  // Break-glass resync (#418): an admin fast-forwarded the default branch to
  // its GitHub copy. The one way commits reach a default branch without going
  // through a change, so the event says so (`evaluated: false`) and lists what
  // came in. Who did it is the event's actor.
  | {
      type: "branch.resynced";
      project: string;
      branch: string;
      /** The branch's tip before. */
      oldSha: string;
      /** The branch's tip now. */
      newSha: string;
      /** `owner/repo` on GitHub the commits were read from. */
      repo: string;
      /** Whether `repo` is the project's push mirror or its linked source. */
      source: "mirror" | "source";
      /** From the new tip backwards, capped; `commitCount` is the true total. */
      commits: { sha: string; summary: string; author: string }[];
      commitCount: number;
      commitsTruncated: boolean;
      /** Always `false`: Stratum's evaluators never ran on these commits. */
      evaluated: false;
    };

/**
 * Outbox `events.type` saying an AI review that ran as a reviewer job has
 * filled in its row (SI-344). Internal work, like `deploy.enqueue`: outside
 * `StratumEvent`, so no webhook or analytics export ever sees it. Its only
 * reader is the change-notification handler, which needs a nudge for the one
 * review path that lands after `change.evaluated` (an advisory review job).
 */
export const REVIEW_FINISHED_EVENT_TYPE = "notify.review_finished";

export interface EventActor {
  type: EventActorType;
  id?: string;
}

/** Message delivered on the stratum-events queue. The outbox row is the source of truth. */
export interface EventQueueMessage {
  eventId: string;
}

/**
 * A webhook delivery to try again (SI-384), sent on the same `stratum-events`
 * queue with the queue's own delay. Ids and the attempt number only: the
 * payload is rebuilt from the outbox row and the signature from the webhook's
 * secret as stored when the retry runs, so no secret or payload ever sits in
 * a queue message. A consumer from before SI-384 reads `eventId`, finds the
 * event already processed, and acks it, so a retry queued across a deploy is
 * dropped rather than mistaken for a new event.
 */
export interface WebhookRetryMessage {
  kind: "webhook.retry";
  webhookId: string;
  eventId: string;
  /** The attempt this message is for: 2 to the last attempt. */
  attempt: number;
}

/** Anything on the events queue: an event nudge or a webhook retry. */
export type EventsQueueBody = EventQueueMessage | WebhookRetryMessage;

/** Whether a queue message body is a well-formed webhook retry. */
export function isWebhookRetryMessage(body: unknown): body is WebhookRetryMessage {
  if (typeof body !== "object" || body === null) return false;
  const value = body as Record<string, unknown>;
  return (
    value.kind === "webhook.retry" &&
    typeof value.webhookId === "string" &&
    value.webhookId.length > 0 &&
    typeof value.eventId === "string" &&
    value.eventId.length > 0 &&
    typeof value.attempt === "number" &&
    Number.isInteger(value.attempt) &&
    value.attempt >= 2
  );
}

const fallbackLogger = createLogger({ component: "Events" });

/**
 * Durably record a domain event (outbox row in D1), then nudge the queue consumer.
 *
 * The queue send is best-effort: if it fails or no queue is bound, the sweep cron
 * re-enqueues pending rows. Never throws — event emission must not break the
 * primary request path.
 */
export async function emitEvent(
  db: D1Database,
  queue: Queue | undefined | null,
  event: StratumEvent,
  actor: EventActor,
  logger: Logger = fallbackLogger,
  // Globally-unique project UUID. Threaded from callers that have the project
  // in scope so the outbox row can be tenant-scoped. Callers that only know the
  // project name pass undefined and the row's project_id stays NULL.
  projectId?: string,
): Promise<void> {
  const { type, project, ...payload } = event;

  const insertResult = await insertEvent(db, logger, {
    type,
    project,
    ...(projectId !== undefined ? { projectId } : {}),
    actorType: actor.type,
    ...(actor.id !== undefined ? { actorId: actor.id } : {}),
    payload,
  });
  if (!insertResult.success) {
    // Already logged by insertEvent; nothing durable to deliver, so stop here.
    return;
  }

  await nudgeEvent(queue, insertResult.data.id, type, logger);
}

/**
 * Tell the queue consumer about an outbox row already written. Best-effort:
 * with no queue bound, or when the send fails, the sweep cron re-enqueues the
 * pending row. Never throws.
 */
export async function nudgeEvent(
  queue: Queue | undefined | null,
  eventId: string,
  eventType: string,
  logger: Logger = fallbackLogger,
): Promise<void> {
  if (!queue) {
    logger.debug("No events queue bound; event waits for sweep", { eventId, eventType });
    return;
  }

  try {
    const message: EventQueueMessage = { eventId };
    await queue.send(message);
  } catch (error) {
    logger.warn("Event queue send failed; sweep will re-enqueue", {
      eventId,
      eventType,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
