/**
 * Tell whoever pushes to a workspace that its change is already promoted
 * (SI-100). A push to the workspace does not move the open pull request, so an
 * agent that keeps working on a change a person promoted needs to know to
 * re-evaluate and promote it again. Stratum can't message an agent, but git
 * prints every side-band progress line of a push response as `remote: …`, so
 * the push itself carries the notice.
 *
 * Its own query, apart from storage/changes.ts, so the many tests that replace
 * that module whole don't have to learn it; the project clause matches
 * storage/workspace-lock.ts.
 */
import type { Logger } from "../utils/logger";

export interface PromotedChange {
  changeId: string;
  pullRequestNumber: number;
  promotedAt: string | null;
  promotedByUsername: string | null;
}

/**
 * The workspace's newest open change, when it is promoted with a pull request.
 * Null otherwise, and null when the read fails: the notice is a courtesy and
 * never holds up a push.
 */
export async function findPromotedChange(
  db: D1Database,
  logger: Logger,
  project: { id: string; namespace: string; slug: string },
  workspace: string,
): Promise<PromotedChange | null> {
  try {
    const row = await db
      .prepare(
        `SELECT c.id, c.status, c.github_pr_number, c.promoted_at, u.username
           FROM changes c LEFT JOIN users u ON u.id = c.promoted_by
          WHERE c.workspace = ? AND c.status NOT IN ('merged', 'rejected', 'reverted', 'external')
            AND (c.project_id = ? OR (c.project_id IS NULL AND c.project IN (?, ?)))
          ORDER BY c.created_at DESC LIMIT 1`,
      )
      .bind(workspace, project.id, project.id, `${project.namespace}/${project.slug}`)
      .first<{
        id: string;
        status: string;
        github_pr_number: number | null;
        promoted_at: string | null;
        username: string | null;
      }>();
    if (!row || row.status !== "promoted" || row.github_pr_number === null) return null;
    return {
      changeId: row.id,
      pullRequestNumber: row.github_pr_number,
      promotedAt: row.promoted_at,
      promotedByUsername: row.username,
    };
  } catch (error) {
    logger.warn("Could not check whether a workspace's change is promoted", {
      workspace,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** The `remote:` lines a push to a promoted change's workspace prints. */
export function promotionNotice(change: PromotedChange): string[] {
  const by = change.promotedByUsername ? ` by @${change.promotedByUsername}` : "";
  const at = change.promotedAt ? ` at ${formatUtc(change.promotedAt)}` : "";
  return [
    `Change ${change.changeId} is already promoted to pull request #${change.pullRequestNumber}${by}${at}.`,
    "This push updates the workspace only, not the pull request.",
    "To update the pull request, re-evaluate the change (stratum_evaluate_change) and promote it again (stratum_promote_change).",
  ];
}

function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
