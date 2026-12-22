/**
 * Organization default policy (SI-388): the policy a project in an org runs
 * when its own repository has no policy file. A repository's own file always
 * wins entirely; the two are never merged. Set by an org admin on the org's
 * settings page, through the API, or with the MCP tool, which calls the API.
 *
 * The default is checked with the very rules a repository file is checked
 * with (`checkPolicyContent`, the SI-229 check, which runs the loader) and
 * within the same size limit, before anything is stored, and the evaluator
 * parses it again with the loader at every evaluation, so every instance floor
 * and limit that holds for a repository file holds for it.
 */
import YAML from "yaml";
// Through the index, as every other caller loads it, so one mock covers all.
import { loadPolicy } from "../evaluation";
import { llmProviderCatalog } from "../evaluation/llm-providers";
import { checkPolicyContent, POLICY_CHECK_MAX_BYTES } from "../evaluation/policy-check";
import type { OrgDefaultPolicyRead } from "../evaluation/policy-loader";
import type { EvalPolicy } from "../evaluation/types";
import { recordAudit } from "../storage/audit";
import {
  deleteOrgDefaultPolicy,
  getOrgDefaultPolicy,
  type OrgDefaultPolicy,
  putOrgDefaultPolicy,
} from "../storage/org-default-policy";
import { type Env, type ProjectEntry, projectDefaultBranch } from "../types";
import { hashToken } from "../utils/crypto";
import type { Logger } from "../utils/logger";

/** The most YAML a default policy may hold: the same limit as the policy check. */
export const ORG_DEFAULT_POLICY_MAX_BYTES = POLICY_CHECK_MAX_BYTES;

export type OrgDefaultPolicyValidation =
  { valid: true; evaluators: string[] } | { valid: false; message: string };

/**
 * Check default-policy YAML before it is stored. Refused: an empty or
 * oversized text, anything the policy loader refuses (with the loader's own
 * words, by line and column), and a `deploys` list, which names one
 * repository's deploy targets and so can't be a default for many.
 */
export function validateOrgDefaultPolicy(
  content: string,
  env: Pick<Env, "LLM_PROVIDERS">,
  logger?: Logger,
): OrgDefaultPolicyValidation {
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > ORG_DEFAULT_POLICY_MAX_BYTES) {
    return {
      valid: false,
      message: `A default policy can be at most ${ORG_DEFAULT_POLICY_MAX_BYTES} bytes; this one is ${bytes}.`,
    };
  }
  const result = checkPolicyContent(content, llmProviderCatalog(env, logger), "yaml");
  if (!result.valid) {
    const problems = result.errors.map(
      (error) => `line ${error.line}, column ${error.column}: ${error.message}`,
    );
    return { valid: false, message: `The policy is invalid. ${problems.join("; ")}` };
  }
  // The check above parsed it already, so this parse cannot throw.
  const parsed = YAML.parse(content) as Record<string, unknown>;
  if (Object.hasOwn(parsed, "deploys")) {
    return {
      valid: false,
      message:
        "A default policy can't declare 'deploys': a deploy target belongs to one repository, so put it in that repository's .stratum/policy.yaml.",
    };
  }
  return { valid: true, evaluators: result.evaluators };
}

/**
 * The reader `loadPolicy` uses for a project's org default, or undefined for a
 * project outside any organization (a personal or agent namespace), which is
 * unchanged. Read by the project's owning org id, never by its namespace, so
 * a default applies only to its own org's projects.
 */
export function orgDefaultPolicyReader(
  env: Pick<Env, "STATE">,
  project: Pick<ProjectEntry, "ownerType" | "ownerId">,
  logger: Logger,
): (() => Promise<OrgDefaultPolicyRead>) | undefined {
  if (project.ownerType !== "org") return undefined;
  return async () => {
    const stored = await getOrgDefaultPolicy(env.STATE, project.ownerId, logger);
    if (!stored.success) return { status: "failed", reason: stored.error.message };
    return stored.data === null
      ? { status: "none" }
      : { status: "found", content: stored.data.content };
  };
}

/**
 * Whether a project's organization has a default policy that would apply to
 * it, for the project page's "No policy file" notice (SI-228): with a default
 * set, a project with no file of its own is not without a policy. A failed
 * read counts as set, since a page never warns on a guess. False for a project
 * outside any organization.
 */
export async function orgDefaultPolicyCovers(
  env: Pick<Env, "STATE">,
  project: Pick<ProjectEntry, "ownerType" | "ownerId">,
  logger: Logger,
): Promise<boolean> {
  if (project.ownerType !== "org") return false;
  const stored = await getOrgDefaultPolicy(env.STATE, project.ownerId, logger);
  return !stored.success || stored.data !== null;
}

/**
 * A project's policy off its base branch, with its organization's default
 * where the branch has no policy file. Every path that gates a change loads
 * the policy through here, so they all agree on which one applies.
 */
export function loadProjectPolicy(
  env: Pick<Env, "STATE" | "LLM_PROVIDERS" | "ARTIFACTS">,
  project: ProjectEntry,
  token: string,
  logger: Logger,
  branch: string = projectDefaultBranch(project),
): Promise<EvalPolicy> {
  const orgDefault = orgDefaultPolicyReader(env, project, logger);
  return loadPolicy(project.remote, token, logger, branch, llmProviderCatalog(env, logger), {
    artifacts: env.ARTIFACTS,
    ...(orgDefault !== undefined ? { orgDefault } : {}),
  });
}

/** How a default-policy write went. */
export type OrgDefaultPolicyWrite =
  | { outcome: "set" | "replaced"; policy: OrgDefaultPolicy }
  | { outcome: "unchanged"; policy: OrgDefaultPolicy | null }
  | { outcome: "removed" }
  | { outcome: "invalid"; message: string }
  | { outcome: "failed"; message: string };

/** The audit entry's description of one policy text: never the text itself. */
async function describe(content: string, evaluators: string[]) {
  return {
    sha256: await hashToken(content),
    bytes: new TextEncoder().encode(content).byteLength,
    evaluators,
  };
}

/** The removed text's description; its evaluators only when it still validates. */
async function describeRemoved(content: string, env: Pick<Env, "LLM_PROVIDERS">, logger: Logger) {
  const checked = validateOrgDefaultPolicy(content, env, logger);
  return describe(content, checked.valid ? checked.evaluators : []);
}

/**
 * Set (`content` a string) or remove (`content` null) an org's default policy,
 * and write one audit entry for a set, a change or a removal. Saving the same
 * text again, or removing a default that isn't set, changes nothing and
 * writes no entry. The caller has already checked that the actor is an admin
 * of this org and is a person, not an agent.
 */
export async function writeOrgDefaultPolicy(
  env: Pick<Env, "STATE" | "DB" | "LLM_PROVIDERS">,
  logger: Logger,
  args: {
    org: { id: string; slug: string };
    actorId: string;
    content: string | null;
    via: "api" | "page";
    now?: Date;
  },
): Promise<OrgDefaultPolicyWrite> {
  const { org, actorId, via } = args;
  let evaluators: string[] = [];
  if (args.content !== null) {
    const checked = validateOrgDefaultPolicy(args.content, env, logger);
    if (!checked.valid) return { outcome: "invalid", message: checked.message };
    evaluators = checked.evaluators;
  }

  const current = await getOrgDefaultPolicy(env.STATE, org.id, logger);
  // An unreadable record can still be replaced or removed: that is the fix.
  const previous = current.success ? current.data : null;

  if (args.content === null) {
    if (current.success && previous === null) return { outcome: "unchanged", policy: null };
    try {
      await deleteOrgDefaultPolicy(env.STATE, org.id);
    } catch (error) {
      logger.error(
        "Failed to remove an org default policy",
        error instanceof Error ? error : undefined,
        { orgId: org.id },
      );
      return { outcome: "failed", message: "The default policy could not be removed" };
    }
    await recordAudit(env.DB, logger, {
      action: "org.default_policy_changed",
      actorType: "user",
      actorId,
      subject: org.id,
      orgId: org.id,
      detail: {
        change: "removed",
        slug: org.slug,
        via,
        // What was removed, described as a set is, never its text.
        ...(previous !== null ? await describeRemoved(previous.content, env, logger) : {}),
      },
    });
    return { outcome: "removed" };
  }

  if (previous !== null && previous.content === args.content) {
    return { outcome: "unchanged", policy: previous };
  }
  const policy: OrgDefaultPolicy = {
    content: args.content,
    setBy: actorId,
    setAt: (args.now ?? new Date()).toISOString(),
  };
  try {
    await putOrgDefaultPolicy(env.STATE, org.id, policy);
  } catch (error) {
    logger.error(
      "Failed to store an org default policy",
      error instanceof Error ? error : undefined,
      {
        orgId: org.id,
      },
    );
    return { outcome: "failed", message: "The default policy could not be saved" };
  }
  const outcome = previous === null && current.success ? "set" : "replaced";
  await recordAudit(env.DB, logger, {
    action: "org.default_policy_changed",
    actorType: "user",
    actorId,
    subject: org.id,
    orgId: org.id,
    detail: {
      change: outcome === "set" ? "set" : "changed",
      slug: org.slug,
      via,
      ...(await describe(args.content, evaluators)),
    },
  });
  return { outcome, policy };
}
