import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { handleRepoEvent, repoEventDeps } from "../events/repo-events";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";

/**
 * Started by Cloudflare for every `cf.artifacts.repo.pushed` event in this
 * Worker's Artifacts namespace (the `triggers.events` entry in wrangler.toml).
 * One step: `handleRepoEvent` is safe to repeat, so a retried step, or a
 * duplicate event starting a second instance, does no harm.
 *
 * Instances can only be started by that trigger, by this Worker (which never
 * starts one) or by someone with access to the Cloudflare account. The
 * handler still treats the event as a hint: see src/events/repo-events.ts.
 */
export class RepoEventsWorkflow extends WorkflowEntrypoint<Env, unknown> {
  override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
    return step.do(
      "handle repo event",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
      async () => {
        const logger = createLogger({ component: "RepoEvents" });
        const outcome = await handleRepoEvent(this.env, event.payload, repoEventDeps(), logger);
        logger.info("Handled a repo event", { ...outcome });
        return outcome;
      },
    );
  }
}
