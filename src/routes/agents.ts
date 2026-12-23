import { Hono } from "hono";
import { cannotMintLegacyCredential } from "../middleware/auth";
import {
  credentialMintRefused,
  mintFactorsOf,
  orgBlockingCredentialMint,
} from "../services/org-second-factor";
import { createAgent, deleteAgent, getAgent, listAgents } from "../storage/agents";
import { recordAudit } from "../storage/audit";
import type { Env } from "../types";
import { createLogger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, created, ok } from "../utils/response";

const app = new Hono<{ Bindings: Env }>();

// Agent registration body is a handful of short strings.
const MAX_AGENT_BODY_BYTES = 1024 * 1024;

app.post("/", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  if (!userId) {
    logger.warn("Unauthorized attempt to create agent");
    return c.json({ error: "Unauthorized" }, 401);
  }

  // An agent token never expires and is not tied to the credential that minted
  // it, so a scoped token or OAuth grant that could create agents would outlive
  // its own revocation — the same hazard the legacy-key rotate routes refuse.
  if (cannotMintLegacyCredential(c)) {
    logger.warn("Agent creation rejected - delegated credential cannot mint agent tokens", {
      userId,
    });
    return c.json(
      {
        error: "A scoped API token or OAuth grant cannot create agents",
        code: "SESSION_REQUIRED",
      },
      403,
    );
  }

  // An agent token is account-wide, so an unmet org second-factor policy
  // (#256) refuses it: the agent would reach that org's projects.
  const blockingOrg = orgBlockingCredentialMint(c);
  if (blockingOrg) return credentialMintRefused(c, blockingOrg, { bindable: false });

  const body = await readJsonWithLimit<{
    name?: unknown;
    model?: unknown;
    description?: unknown;
    promptHash?: unknown;
  }>(c, MAX_AGENT_BODY_BYTES, logger, { requireObject: true });
  if (body instanceof Response) return body;
  if (typeof body.name !== "string" || !body.name.trim()) {
    logger.warn("Missing or invalid agent name");
    return badRequest("name is required");
  }

  const model = typeof body.model === "string" ? body.model : undefined;
  const description = typeof body.description === "string" ? body.description : undefined;
  const promptHash = typeof body.promptHash === "string" ? body.promptHash : undefined;

  const result = await createAgent(
    c.env.DB,
    userId,
    body.name,
    logger,
    model,
    description,
    promptHash,
    mintFactorsOf(c),
  );

  if (!result.success) {
    logger.error("Failed to create agent", result.error, { userId });
    return c.json({ error: "Failed to create agent" }, 500);
  }

  const { agent, plaintext } = result.data;
  logger.info("Agent created", { agentId: agent.id, userId });
  await recordAudit(c.env.DB, logger, {
    action: "agent.created",
    actorType: "user",
    actorId: userId,
    subject: agent.id,
    detail: { name: agent.name },
  });

  return created({
    agent: {
      id: agent.id,
      name: agent.name,
      ownerId: agent.ownerId,
      model: agent.model,
      description: agent.description,
      promptHash: agent.promptHash,
      createdAt: agent.createdAt,
    },
    token: plaintext,
  });
});

app.get("/", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  if (!userId) {
    logger.warn("Unauthorized attempt to list agents");
    return c.json({ error: "Unauthorized" }, 401);
  }

  const result = await listAgents(c.env.DB, userId, logger);

  if (!result.success) {
    logger.error("Failed to list agents", result.error, { userId });
    return c.json({ error: "Failed to list agents" }, 500);
  }

  const agents = result.data;
  logger.debug("Agents listed", { userId, count: agents.length });

  return ok({
    agents: agents.map(({ id, name, ownerId, model, description, promptHash, createdAt }) => ({
      id,
      name,
      ownerId,
      model,
      description,
      promptHash,
      createdAt,
    })),
  });
});

app.get("/:id", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const { id } = c.req.param();
  const result = await getAgent(c.env.DB, id, logger);

  if (!result.success) {
    if (result.error.name === "NotFoundError") {
      logger.debug("Agent not found", { agentId: id });
      return c.json({ error: "Agent not found" }, 404);
    }
    logger.error("Failed to get agent", result.error, { agentId: id });
    return c.json({ error: "Failed to get agent" }, 500);
  }

  const agent = result.data;

  // Only the owning user (or one of their agents) may read an agent's record —
  // it exposes the model and prompt hash. Return 404 rather than 403 so a
  // co-tenant can't confirm an agent id exists.
  const callerId = c.get("userId") ?? c.get("agentOwnerId");
  if (!callerId || agent.ownerId !== callerId) {
    logger.debug("Agent read denied for non-owner", { agentId: id });
    return c.json({ error: "Agent not found" }, 404);
  }

  logger.debug("Agent retrieved", { agentId: id });

  return ok({
    id: agent.id,
    name: agent.name,
    ownerId: agent.ownerId,
    model: agent.model,
    description: agent.description,
    promptHash: agent.promptHash,
    createdAt: agent.createdAt,
  });
});

app.delete("/:id", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    path: c.req.path,
    method: c.req.method,
  });

  const userId = c.get("userId");
  if (!userId) {
    logger.warn("Unauthorized attempt to delete agent");
    return c.json({ error: "Unauthorized" }, 401);
  }

  const { id } = c.req.param();

  // First get the agent to check ownership
  const getResult = await getAgent(c.env.DB, id, logger);
  if (!getResult.success) {
    if (getResult.error.name === "NotFoundError") {
      logger.debug("Agent not found for deletion", { agentId: id });
      return c.json({ error: "Agent not found" }, 404);
    }
    logger.error("Failed to get agent for deletion", getResult.error, { agentId: id });
    return c.json({ error: "Failed to get agent" }, 500);
  }

  const agent = getResult.data;
  if (agent.ownerId !== userId) {
    logger.warn("Forbidden attempt to delete agent", {
      agentId: id,
      userId,
      ownerId: agent.ownerId,
    });
    return c.json({ error: "Forbidden" }, 403);
  }

  const deleteResult = await deleteAgent(c.env.DB, id, logger);
  if (!deleteResult.success) {
    logger.error("Failed to delete agent", deleteResult.error, { agentId: id });
    return c.json({ error: "Failed to delete agent" }, 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "agent.revoked",
    actorType: "user",
    actorId: userId,
    subject: id,
  });

  logger.info("Agent deleted", { agentId: id, userId });
  return ok({ deleted: true, id });
});

export { app as agentsRouter };
