import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { handleRepoEvent, repoEventDeps } from "../events/repo-events";
import { meteredEnv } from "../storage/artifacts-op-meter";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";

/**
 * How long to wait before looking again at an import whose job still holds it
 * (SI-150). The job gives up on Artifacts after two minutes, and a job that
 * died is marked stalled after twenty, so the last look comes after both.
 */
const IMPORT_RECHECK_DELAYS = ["3 minutes", "7 minutes", "12 minutes"] as const;

/** One step's settings: `handleRepoEvent` is safe to repeat. */
const STEP = {
  retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

/**
 * Started by Cloudflare for every `cf.artifacts.repo.pushed` and
 * `cf.artifacts.repo.imported` event in this Worker's Artifacts namespace (the
 * `triggers.events` entries in wrangler.toml). `handleRepoEvent` is safe to
 * repeat, so a retried step, or a duplicate event starting a second instance,
 * does no harm. An import event whose import is still running is handled
 * again after a sleep, up to three times.
 *
 * Instances can only be started by that trigger, by this Worker (which never
 * starts one) or by someone with access to the Cloudflare account. The
 * handler still treats the event as a hint: see src/events/repo-events.ts.
 */
export class RepoEventsWorkflow extends WorkflowEntrypoint<Env, unknown> {
  /** Its Artifacts operations are counted by kind (SI-357). */
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, meteredEnv(env));
  }

  override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
    const handle = async () => {
      const logger = createLogger({ component: "RepoEvents" });
      const outcome = await handleRepoEvent(this.env, event.payload, repoEventDeps(), logger);
      logger.info("Handled a repo event", { ...outcome });
      return outcome;
    };
    let outcome = await step.do("handle repo event", STEP, handle);
    for (const [index, delay] of IMPORT_RECHECK_DELAYS.entries()) {
      if (outcome.kind !== "import" || outcome.action !== "running") break;
      await step.sleep(`wait for the import job ${index + 1}`, delay);
      outcome = await step.do(`handle repo event again ${index + 1}`, STEP, handle);
    }
    return outcome;
  }
}
