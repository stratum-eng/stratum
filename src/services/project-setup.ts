/**
 * The "Set up this project" checklist on the project page (SI-449).
 *
 * A team that has just imported a repository still has a few things to do
 * before its first change goes through: the GitHub App must reach the
 * repository, a policy must apply, AI review must be paid for by someone, the
 * first change should get a verdict, and a second person should be able to see
 * the project. The project page shows these to the project's admins, each done
 * or not, until every one is done or an admin dismisses the card.
 *
 * The card's state lives in KV under `project_setup:<project id>`: `dismissed`
 * when an admin closed it, `done` once every item was done. Either value hides
 * the card for good and lets the page skip every read below. No migration.
 *
 * The card names nobody. Item 5 counts people and invites; it never lists them.
 */
import { reviewFundingFor } from "../billing/review-budget";
import { llmProviderCatalog, providerSecretName } from "../evaluation/llm-providers";
import { appCoverage } from "../github/app-auth";
import { resolveGitHubRepo } from "../github/sync";
import { projectPrincipal } from "../storage/github-installations";
import { countOpenOrgInvites } from "../storage/org-invites";
import { listSecretNames } from "../storage/project-secrets";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";

/** KV key holding whether the card is closed for good. */
export function projectSetupKey(projectId: string): string {
  return `project_setup:${projectId}`;
}

export type ProjectSetupClosed = "dismissed" | "done";

/**
 * An item's state. `not_needed` counts as done: there is nothing for the admin
 * to do. `unknown` means a read failed; it counts as not done, so the card
 * stays, and the item says it couldn't check.
 */
export type SetupItemStatus = "done" | "todo" | "not_needed" | "unknown";

/** How this instance pays for the project's AI review, for item 3. */
export type AiReviewFunding =
  /** The instance pays, with no daily cap for this project. */
  | { kind: "included" }
  /** The instance pays up to this many dollars a day for this project. */
  | { kind: "daily_budget"; usd: number }
  /** The instance pays nothing; the project brings its own key. */
  | { kind: "own_key"; hasKey: boolean; providersOffered: boolean };

export interface ProjectSetupChecklist {
  app: SetupItemStatus;
  /** Why the App isn't needed: the project has no GitHub repository, or the instance has no App. */
  appNotNeeded?: "no_repo" | "no_app";
  policy: SetupItemStatus;
  aiReview: { status: SetupItemStatus; funding: AiReviewFunding };
  firstVerdict: SetupItemStatus;
  /** People other than the viewer who can see the project, and open invites. Counts only. */
  people: {
    status: SetupItemStatus;
    personal: boolean;
    /** The owning org's slug, for the link to its invites page. */
    orgSlug?: string;
    others: number;
    openInvites: number;
  };
}

/** Whether an item needs nothing more from the admin. */
export function setupItemSettled(status: SetupItemStatus): boolean {
  return status === "done" || status === "not_needed";
}

/** Whether every item on the card needs nothing more. */
export function setupChecklistComplete(checklist: ProjectSetupChecklist): boolean {
  return [
    checklist.app,
    checklist.policy,
    checklist.aiReview.status,
    checklist.firstVerdict,
    checklist.people.status,
  ].every(setupItemSettled);
}

/** The card's stored state, or null while it is open. A failed read leaves it open. */
export async function readProjectSetupClosed(
  kv: Env["STATE"],
  projectId: string,
  logger: Logger,
): Promise<ProjectSetupClosed | null> {
  try {
    const value = await kv.get(projectSetupKey(projectId));
    return value === "dismissed" || value === "done" ? value : null;
  } catch (error) {
    logger.warn("Could not read the project setup card's state", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Closes the card for good. Throws on a failed write, so the caller can say so. */
export async function closeProjectSetup(
  kv: Env["STATE"],
  projectId: string,
  how: ProjectSetupClosed,
): Promise<void> {
  await kv.put(projectSetupKey(projectId), how);
}

/** What the project page already knows and passes in, so nothing is read twice. */
export interface ProjectSetupInputs {
  /** The viewer, a project admin. */
  viewerId: string;
  /**
   * Whether a policy applies: a policy file on the default branch or the org's
   * default policy. Undefined when the page couldn't tell (the file listing
   * failed), which the item shows as unknown.
   */
  policyApplies: boolean | undefined;
}

type SetupEnv = Env;

/** Item 1: the GitHub App reaches the linked repository. */
async function appItem(
  env: SetupEnv,
  project: ProjectEntry,
  logger: Logger,
): Promise<Pick<ProjectSetupChecklist, "app" | "appNotNeeded">> {
  const repo = resolveGitHubRepo(project);
  // A blank project, or one with no GitHub repository: nothing to install.
  if (!repo) return { app: "not_needed", appNotNeeded: "no_repo" };
  // An instance with no App can't offer one; there is nothing to install either.
  if (!(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY)) {
    return { app: "not_needed", appNotNeeded: "no_app" };
  }
  const coverage = await appCoverage(env, repo.owner, repo.repo, projectPrincipal(project), logger);
  return { app: coverage === "covered" ? "done" : coverage === "not_covered" ? "todo" : "unknown" };
}

/** Item 3: who pays for AI review on this project. */
async function aiReviewItem(
  env: SetupEnv,
  project: ProjectEntry,
  logger: Logger,
): Promise<ProjectSetupChecklist["aiReview"]> {
  const funding = reviewFundingFor(env, project.namespace ?? "", logger);
  if (funding.kind !== "own_key") return { status: "done", funding };
  const catalog = llmProviderCatalog(env, logger);
  if (catalog.size === 0) {
    // Nothing the admin can do here: the instance offers no provider for a key.
    return {
      status: "not_needed",
      funding: { kind: "own_key", hasKey: false, providersOffered: false },
    };
  }
  const names = await listSecretNames(env.DB, logger, project.id);
  if (!names.success) {
    return {
      status: "unknown",
      funding: { kind: "own_key", hasKey: false, providersOffered: true },
    };
  }
  const wanted = new Set([...catalog.keys()].map(providerSecretName));
  const hasKey = names.data.some((secret) => wanted.has(secret.name));
  return {
    status: hasKey ? "done" : "todo",
    funding: { kind: "own_key", hasKey, providersOffered: true },
  };
}

/** Item 4: a change on this project has a verdict. */
async function firstVerdictItem(env: SetupEnv, project: ProjectEntry, logger: Logger) {
  try {
    const row = await env.DB.prepare(
      "SELECT 1 AS found FROM changes WHERE project_id = ? AND eval_passed IS NOT NULL LIMIT 1",
    )
      .bind(project.id)
      .first<{ found: number }>();
    return row ? ("done" as const) : ("todo" as const);
  } catch (error) {
    logger.warn("Could not read whether the project has a verdict", {
      projectId: project.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return "unknown" as const;
  }
}

/** Item 5: someone other than the viewer can see the project, or an invite is open. */
async function peopleItem(
  env: SetupEnv,
  project: ProjectEntry,
  viewerId: string,
  logger: Logger,
): Promise<ProjectSetupChecklist["people"]> {
  // Only its owner can see a personal project: it needs moving to an org.
  if (project.ownerType !== "org") {
    return { status: "todo", personal: true, others: 0, openInvites: 0 };
  }
  try {
    const row = await env.DB.prepare(
      `SELECT (SELECT slug FROM orgs WHERE id = ?) AS slug,
              (SELECT COUNT(*) FROM users u
                WHERE u.id <> ? AND u.disabled_at IS NULL AND u.deleting_at IS NULL
                  AND (u.id = (SELECT owner_id FROM orgs WHERE id = ?)
                       OR u.id IN (SELECT user_id FROM org_members WHERE org_id = ?))) AS others`,
    )
      .bind(project.ownerId, viewerId, project.ownerId, project.ownerId)
      .first<{ slug: string | null; others: number }>();
    const others = Number(row?.others ?? 0);
    // Invites matter only while nobody else is in: the count is shown then.
    const openInvites = others > 0 ? 0 : await countOpenOrgInvites(env.DB, project.ownerId);
    return {
      status: others > 0 || openInvites > 0 ? "done" : "todo",
      personal: false,
      ...(row?.slug ? { orgSlug: row.slug } : {}),
      others,
      openInvites,
    };
  } catch (error) {
    logger.warn("Could not count the people who can see the project", {
      projectId: project.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "unknown", personal: false, others: 0, openInvites: 0 };
  }
}

/**
 * The card for a project admin viewing the default branch, or null when the
 * card is closed. Closes it for good (`done`) the first time every item is
 * done, so later views read one KV key and nothing else.
 *
 * The caller must already know the viewer is a project admin.
 */
export async function loadProjectSetupChecklist(
  env: SetupEnv,
  project: ProjectEntry,
  inputs: ProjectSetupInputs,
  logger: Logger,
): Promise<ProjectSetupChecklist | null> {
  if (!project.id) return null;
  if ((await readProjectSetupClosed(env.STATE, project.id, logger)) !== null) return null;
  return buildProjectSetupChecklist(env, project, inputs, logger);
}

/**
 * {@link loadProjectSetupChecklist} for a caller that has already read the
 * card's state and found it open.
 */
export async function buildProjectSetupChecklist(
  env: SetupEnv,
  project: ProjectEntry,
  inputs: ProjectSetupInputs,
  logger: Logger,
): Promise<ProjectSetupChecklist | null> {
  const [app, aiReview, firstVerdict, people] = await Promise.all([
    appItem(env, project, logger),
    aiReviewItem(env, project, logger),
    firstVerdictItem(env, project, logger),
    peopleItem(env, project, inputs.viewerId, logger),
  ]);
  const policy: SetupItemStatus =
    inputs.policyApplies === undefined ? "unknown" : inputs.policyApplies ? "done" : "todo";
  const checklist: ProjectSetupChecklist = { ...app, policy, aiReview, firstVerdict, people };

  if (setupChecklistComplete(checklist)) {
    try {
      await closeProjectSetup(env.STATE, project.id, "done");
    } catch (error) {
      // The card hides now either way; the next view checks again.
      logger.warn("Could not record the project setup card as done", {
        projectId: project.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return null;
  }
  return checklist;
}
