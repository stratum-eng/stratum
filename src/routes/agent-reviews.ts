/**
 * POST /api/agent-reviews/:id — the CI executor reports an agent review's
 * outcome (SI-105).
 *
 * Like the check-run and deploy callbacks it carries no Stratum credential:
 * the HMAC over the body, made with the instance's `CI_EXECUTOR_SECRET`, is
 * the authentication, and every failure before it verifies is the same `401`.
 * It is mounted on the public app only, so no MCP tool call can reach it.
 */
import { Hono } from "hono";
import { MAX_AGENT_REVIEW_REPORT_BYTES, applyAgentReviewReport } from "../services/agent-review";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";
import { readTextWithLimit } from "../utils/request-body";
import { internalError, ok, payloadTooLarge } from "../utils/response";

const agentReviewCallback = new Hono<{ Bindings: Env }>();

agentReviewCallback.post("/:id", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });
  const read = await readTextWithLimit(c, MAX_AGENT_REVIEW_REPORT_BYTES, logger);
  if (read.tooLarge) {
    return payloadTooLarge(`request body too large (max ${MAX_AGENT_REVIEW_REPORT_BYTES} bytes)`);
  }
  const outcome = await applyAgentReviewReport(c.env, logger, {
    reviewId: c.req.param("id"),
    rawBody: read.text,
    signatureHeader: c.req.header("X-Stratum-Signature"),
  });
  switch (outcome.kind) {
    case "unauthenticated":
      return c.json({ error: "Invalid signature", code: "INVALID_SIGNATURE" }, 401);
    case "invalid":
      return c.json({ error: outcome.message, code: "INVALID_REPORT" }, 400);
    case "conflict":
      return c.json({ error: outcome.message, code: "REVIEW_NOT_WAITING" }, 409);
    case "error":
      return internalError(outcome.message);
    default:
      return ok({ applied: true, status: outcome.status, posted: outcome.posted });
  }
});

export { agentReviewCallback as agentReviewCallbackRouter };
