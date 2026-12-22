/**
 * POST /api/projects/:namespace/:slug/policy/check (SI-229): check policy
 * text before committing it. Read access to the project is enough. Nothing
 * is written. The verdict depends only on the text sent and the operator's
 * LLM providers.
 *
 * The answer also says which policy the project's changes meet now (SI-388):
 * its own policy file, its organization's default policy, or none, as
 * `policySource` and `policySourceLabel`. That is read the way the gates read
 * it (`loadMergePolicyCached`, cached and shared with the project's "Gates on
 * this project" card), and left out when it can't be read just now, so the
 * check itself never fails on it.
 */
import { Hono } from "hono";
import { llmProviderCatalog } from "../evaluation/llm-providers";
import { checkPolicyContent, POLICY_CHECK_MAX_BYTES } from "../evaluation/policy-check";
import {
  POLICY_SOURCE_LABELS,
  type PolicySource,
  policySourceOf,
} from "../evaluation/policy-source";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import { canReadProject, credentialBindingFrom } from "../utils/authz";
import { createLogger, type Logger } from "../utils/logger";
import { readJsonWithLimit } from "../utils/request-body";
import { badRequest, internalError, notFound, payloadTooLarge } from "../utils/response";
import { loadMergePolicyCached } from "./changes";

type Variables = { userId?: string; agentId?: string; agentOwnerId?: string };

export const policyCheckRouter = new Hono<{ Bindings: Env; Variables: Variables }>();

/** JSON escaping can more than double the text, so the body may be larger. */
const MAX_BODY_BYTES = POLICY_CHECK_MAX_BYTES * 2 + 1024;

policyCheckRouter.post("/:namespace/:slug/policy/check", async (c) => {
  const logger = createLogger({
    requestId: crypto.randomUUID(),
    userId: c.get("userId"),
    path: c.req.path,
    method: c.req.method,
  });
  const namespace = c.req.param("namespace");
  const slug = c.req.param("slug");

  const project = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!project.success) {
    if (project.error.code === "NOT_FOUND") return notFound("Project", `${namespace}/${slug}`);
    logger.error("Failed to get project", project.error);
    return internalError("Could not read the project");
  }
  const allowed = await canReadProject(
    c.env.DB,
    project.data,
    credentialBindingFrom(c),
    c.get("userId"),
    c.get("agentOwnerId"),
  );
  if (!allowed) return notFound("Project", `${namespace}/${slug}`);

  let body: unknown;
  try {
    body = await readJsonWithLimit<unknown>(c, MAX_BODY_BYTES, logger);
  } catch {
    return badRequest('Send JSON: { "content": "<the policy file\'s text>" }');
  }
  if (body instanceof Response) return body;
  const { content, format } = (body ?? {}) as { content?: unknown; format?: unknown };
  if (typeof content !== "string") {
    return badRequest("'content' must be the policy file's text");
  }
  if (format !== undefined && format !== "yaml" && format !== "json") {
    return badRequest("'format' must be 'yaml' or 'json'");
  }
  // Refused before any parsing, so a large body costs nothing but its read.
  if (new TextEncoder().encode(content).byteLength > POLICY_CHECK_MAX_BYTES) {
    return payloadTooLarge(`A policy file can be at most ${POLICY_CHECK_MAX_BYTES} bytes`);
  }

  const result = checkPolicyContent(
    content,
    llmProviderCatalog(c.env, logger),
    format === "json" ? "json" : "yaml",
  );
  const source = await policySourceNow(c.env, project.data, logger);
  return c.json({
    ...result,
    ...(source !== undefined
      ? { policySource: source, policySourceLabel: POLICY_SOURCE_LABELS[source] }
      : {}),
  });
});

/** Which policy the project's changes meet now, or undefined when it can't be read. */
async function policySourceNow(
  env: Env,
  project: ProjectEntry,
  logger: Logger,
): Promise<PolicySource | undefined> {
  try {
    const policy = await loadMergePolicyCached(env, project, logger);
    // A policy that couldn't be read or parsed is no source to report.
    if (policy.configError !== undefined) return undefined;
    return policySourceOf(policy);
  } catch (error) {
    logger.warn("Policy source unavailable for the policy check", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
