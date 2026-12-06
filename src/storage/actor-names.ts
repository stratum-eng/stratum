import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import { MAX_D1_BINDS } from "./issue-labels";

/**
 * What a page shows for the people and agents it names: usernames keyed by
 * user id, agent display names keyed by agent id. An id missing from either
 * map could not be resolved (a deleted account, say); pages show it as
 * "unknown user" or "unknown agent", never as the id.
 */
export interface ActorNames {
  users: Record<string, string>;
  agents: Record<string, string>;
}

export const NO_ACTOR_NAMES: ActorNames = { users: {}, agents: {} };

async function namesByIds(
  db: D1Database,
  sql: (placeholders: string) => string,
  ids: string[],
): Promise<Record<string, string>> {
  const names: Record<string, string> = {};
  // One bound parameter per id, and D1 caps them per statement.
  for (let i = 0; i < ids.length; i += MAX_D1_BINDS) {
    const chunk = ids.slice(i, i + MAX_D1_BINDS);
    const result = await db
      .prepare(sql(chunk.map(() => "?").join(", ")))
      .bind(...chunk)
      .all<{ id: string; name: string }>();
    for (const row of result.results) names[row.id] = row.name;
  }
  return names;
}

/**
 * Resolve the users and agents a page names in two queries, however many rows
 * name them, rather than one lookup per row.
 */
export async function resolveActorNames(
  db: D1Database,
  logger: Logger,
  ids: { userIds: Iterable<string>; agentIds: Iterable<string> },
): Promise<Result<ActorNames, AppError>> {
  const userIds = [...new Set(ids.userIds)];
  const agentIds = [...new Set(ids.agentIds)];
  try {
    const [users, agents] = await Promise.all([
      userIds.length === 0
        ? {}
        : namesByIds(
            db,
            (placeholders) =>
              `SELECT id, username AS name FROM users WHERE id IN (${placeholders})`,
            userIds,
          ),
      agentIds.length === 0
        ? {}
        : namesByIds(
            db,
            (placeholders) => `SELECT id, name FROM agents WHERE id IN (${placeholders})`,
            agentIds,
          ),
    ]);
    return ok({ users, agents });
  } catch (error) {
    const appError =
      error instanceof AppError
        ? error
        : new AppError(
            error instanceof Error ? error.message : "Failed to resolve actor names",
            "DATABASE_ERROR",
            500,
            { operation: "resolveActorNames" },
          );
    logger.error("Failed to resolve actor names", appError, {
      users: userIds.length,
      agents: agentIds.length,
    });
    return err(appError);
  }
}
