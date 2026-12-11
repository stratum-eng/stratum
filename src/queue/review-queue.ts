/**
 * Consumer for the optional `stratum-reviews` queue (SI-33).
 *
 * With `REVIEW_QUEUE` bound, reviewer jobs are sent here instead of to
 * `stratum-evaluations`, so a review that waits minutes on the model never
 * holds one of the evaluation consumer's slots, and this queue's consumer gets
 * its own concurrency. One message is one reviewer job, handled exactly as the
 * evaluation consumer handles a `review.run` message (`consumeReview`): the
 * same retries, and the same completion as incomplete on the last delivery or
 * a permanent error.
 *
 * Anything else here is acked with a logged error: only reviewer jobs are ever
 * sent to this queue, and redelivering a malformed body changes nothing.
 */
import type { Env, MessageBatch } from "../types";
import { createLogger } from "../utils/logger";
import { consumeReview, isReviewMessage } from "./evaluation-queue";

export async function handleReviewQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  const logger = createLogger({ component: "ReviewConsumer" });
  for (const msg of batch.messages) {
    if (!isReviewMessage(msg.body)) {
      logger.error("Malformed review queue message; acking", undefined, { messageId: msg.id });
      msg.ack();
      continue;
    }
    await consumeReview(env, msg, msg.body, logger, waitUntil);
  }
}
