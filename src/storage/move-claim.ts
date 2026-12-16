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

/** One move holding a claim. */
export interface MoveClaimHolder {
  /** Names the move, so only it can release its hold. */
  token: string;
  /** When the hold lapses, in ms since the epoch: a move that crashed frees it. */
  expiresAt: number;
}

export interface MoveClaim {
  /** The org id the moves holding the claim are taking the project to. */
  target: string;
  /**
   * Every move into `target` still holding the claim. Moves into one org may
   * run together, so each holds the claim on its own: one that finishes
   * releases only its own hold, never another's.
   */
  holders: MoveClaimHolder[];
}

/** How long a hold lasts: a move takes seconds; this only bounds a crashed one. */
export const MOVE_CLAIM_TTL_MS = 120_000;

/** The claim without its lapsed holds, or undefined when none is left. */
function live(existing: MoveClaim | undefined, now: number): MoveClaim | undefined {
  if (existing === undefined || !Array.isArray(existing.holders)) return undefined;
  const holders = existing.holders.filter((holder) => holder.expiresAt > now);
  return holders.length > 0 ? { target: existing.target, holders } : undefined;
}

/**
 * Whether a new move may take the claim. A live claim for another org refuses
 * it. A live claim for the same org doesn't: two moves to one org write the
 * same record, and a move that stopped partway must be able to finish. The new
 * move is added as a holder beside the others.
 */
export function decideMoveClaim(
  existing: MoveClaim | undefined,
  request: { target: string; token: string },
  now: number,
): { claim: MoveClaim } | { refusedFor: string } {
  const current = live(existing, now);
  if (current !== undefined && current.target !== request.target) {
    return { refusedFor: current.target };
  }
  return {
    claim: {
      target: request.target,
      holders: [
        ...(current?.holders ?? []),
        { token: request.token, expiresAt: now + MOVE_CLAIM_TTL_MS },
      ],
    },
  };
}

/**
 * The claim once the move named by `token` lets go of it: undefined when no
 * live hold is left, so the key can be deleted.
 */
export function releaseMoveClaim(
  existing: MoveClaim | undefined,
  token: string,
  now: number,
): MoveClaim | undefined {
  const current = live(existing, now);
  if (current === undefined) return undefined;
  const holders = current.holders.filter((holder) => holder.token !== token);
  return holders.length > 0 ? { target: current.target, holders } : undefined;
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
