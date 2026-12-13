/**
 * Deleting a person from PostHog when their account is deleted (SI-185).
 *
 * Server-side events name a signed-in user by their internal user id, and
 * those events build a PostHog person. Deleting the account clears every copy
 * Stratum holds, but the person and its events stay in PostHog unless someone
 * asks PostHog to delete them. That takes a personal API key with the
 * `person:write` scope and the project's numeric id: the capture key in
 * `POSTHOG_API_KEY` can only send events. With either unset this is a no-op.
 *
 * PostHog queues the deletion and removes the person and its events in the
 * background (`bulk_delete` returns 202 straight away).
 */
import type { Env } from "../types";
import type { Logger } from "../utils/logger";

const DEFAULT_HOST = "https://app.posthog.com";

/** Long enough for PostHog to queue the deletion; short enough not to stall the cascade. */
const REQUEST_TIMEOUT_MS = 10_000;

export type PostHogPersonDeletion =
  /** No personal key or project id configured: nothing to do. */
  | "skipped"
  /** PostHog accepted the request. */
  | "queued"
  /** PostHog refused it (a 4xx other than 408 or 429): retrying will not help, so it is logged. */
  | "refused"
  /** Network error, timeout (ours or PostHog's), rate limit or 5xx: worth retrying on the next re-drive. */
  | "failed";

/** Statuses that say "try again later" rather than "this request is wrong". */
function isTransient(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

export async function deletePostHogPerson(
  env: Pick<Env, "POSTHOG_PERSONAL_API_KEY" | "POSTHOG_PROJECT_ID" | "POSTHOG_HOST">,
  distinctId: string,
  logger: Logger,
): Promise<PostHogPersonDeletion> {
  const key = env.POSTHOG_PERSONAL_API_KEY;
  const projectId = env.POSTHOG_PROJECT_ID;
  if (!key || !projectId) return "skipped";
  if (!/^\d+$/.test(projectId)) {
    logger.error("POSTHOG_PROJECT_ID is not a numeric project id; PostHog person not deleted");
    return "refused";
  }
  const host = (env.POSTHOG_HOST || DEFAULT_HOST).replace(/\/+$/, "");
  try {
    const response = await fetch(`${host}/api/projects/${projectId}/persons/bulk_delete/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ distinct_ids: [distinctId], delete_events: true }),
      // A stalled connection is a transient failure, not a hung erasure.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return "queued";
    const outcome = isTransient(response.status) ? "failed" : "refused";
    logger.error("PostHog person deletion was not accepted", undefined, {
      status: response.status,
    });
    return outcome;
  } catch (error) {
    logger.error(
      "PostHog person deletion request failed",
      error instanceof Error ? error : undefined,
    );
    return "failed";
  }
}
