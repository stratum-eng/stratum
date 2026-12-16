/**
 * A claim on a project while it moves into an organization (SI-260), so two
 * moves of one project to different orgs can't both finish and leave it at
 * two paths. The claim lives in the project's RepoDO, keyed by project id:
 * a Durable Object runs one request at a time, so reading and writing the
 * claim in one call is atomic, which KV can't promise. No migration.
 */
import type { Env } from "../types";
import { durableObjectNamespace } from "../utils/durable-objects";
import type { Logger } from "../utils/logger";

export interface MoveClaim {
  /** The org id the move is taking the project to. */
  target: string;
  /** Names the move that holds the claim, so only it can release it. */
  token: string;
  /** When the claim lapses, in ms since the epoch: a move that crashed frees it. */
  expiresAt: number;
}

/** How long a claim lasts: a move takes seconds; this only bounds a crashed one. */
export const MOVE_CLAIM_TTL_MS = 120_000;

/**
 * Whether a new move may take the claim. A live claim for another org refuses
 * it. A live claim for the same org doesn't: two moves to one org write the
 * same record, and a move that stopped partway must be able to finish.
 */
export function decideMoveClaim(
  existing: MoveClaim | undefined,
  request: { target: string; token: string },
  now: number,
): { claim: MoveClaim } | { refusedFor: string } {
  if (existing !== undefined && existing.expiresAt > now && existing.target !== request.target) {
    return { refusedFor: existing.target };
  }
  return {
    claim: { target: request.target, token: request.token, expiresAt: now + MOVE_CLAIM_TTL_MS },
  };
}

/** The RepoDO methods the claim uses (`src/queue/repo-do.ts`). */
export interface MoveClaimStub {
  claimMove(target: string, token: string): Promise<{ claimed: boolean }>;
  releaseMove(token: string): Promise<void>;
}

export type MoveClaimOutcome =
  | { status: "claimed"; release: () => Promise<void> }
  /** Another move of this project, to another org, holds it. */
  | { status: "busy" }
  /** The Durable Object could not be reached: refuse rather than move unlocked. */
  | { status: "unavailable" }
  /** No RepoDO binding (a test or a minimal deployment): there is nothing to claim with. */
  | { status: "unbound" };

export async function claimProjectMove(
  env: Pick<Env, "REPO_DO" | "DO_JURISDICTION">,
  projectId: string,
  targetOrgId: string,
  logger: Logger,
): Promise<MoveClaimOutcome> {
  const token = crypto.randomUUID();
  let stub: MoveClaimStub;
  try {
    // Throws on a bad DO_JURISDICTION: refuse the move rather than run it unlocked.
    const namespace = durableObjectNamespace(env, "REPO_DO");
    if (!namespace) return { status: "unbound" };
    stub = namespace.get(namespace.idFromName(projectId)) as unknown as MoveClaimStub;
    const { claimed } = await stub.claimMove(targetOrgId, token);
    if (!claimed) return { status: "busy" };
  } catch (error) {
    logger.error(
      "Could not claim a project for its move",
      error instanceof Error ? error : undefined,
      { projectId },
    );
    return { status: "unavailable" };
  }
  return {
    status: "claimed",
    release: async () => {
      try {
        await stub.releaseMove(token);
      } catch (error) {
        // The claim lapses on its own; a failed release only delays another move.
        logger.warn("Could not release a project's move claim", {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
