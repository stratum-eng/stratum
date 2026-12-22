/**
 * Landing leases (SI-300): how a merge freeze waits out a merge that is
 * already pushing.
 *
 * Every merge path checks the freeze and then pushes. A freeze written between
 * the two used to let that one merge land anyway. Now each merge that pushes
 * outside the repo Durable Object's lock holds a lease on the project's
 * `RepoDO` from just before its last freeze check until its push and its
 * `merged` status are written:
 *
 * 1. `RepoDO.beginLanding` stores the lease, then reads the freeze. A frozen
 *    project drops the lease and refuses the merge.
 * 2. The merge pushes and records itself as merged.
 * 3. `RepoDO.endLanding` drops the lease.
 *
 * `RepoDO.settleMerges`, which the freeze route calls once the freeze is
 * written, waits for every lease that existed when it started. Because each
 * lease is stored before its freeze read, a merge whose read saw merges open
 * read before the freeze was written, so its lease was already there for the
 * barrier to wait on. A merge whose lease came later reads the freeze and
 * stops. `RepoDO.advance` does not take a lease: it checks and pushes inside
 * `blockConcurrencyWhile`, which the barrier also waits out.
 *
 * The lease lives in the Durable Object's storage, not its memory, so it
 * survives the object being evicted or restarted while a Worker pushes. A
 * lease whose holder died (a Worker killed mid-push never ends its lease) is
 * dropped after {@link LANDING_LEASE_TTL_MS}.
 */
import {
  type FrozenMergeOutcome,
  frozenMergeOutcome,
  type MergeFreezeCode,
} from "../storage/merge-freezes";
import type { Env } from "../types";
import { durableObjectNamespace } from "../utils/durable-objects";
import type { Logger } from "../utils/logger";

/** Storage key prefix of a lease in `RepoDO`. */
export const LANDING_KEY_PREFIX = "landing:";

/**
 * How long a lease counts before it is treated as abandoned. Far longer than a
 * push takes; it only bounds how long a holder that died keeps the freeze
 * route from reporting that merges have settled.
 */
export const LANDING_LEASE_TTL_MS = 5 * 60_000;

/** How often `settleMerges` looks again for the leases it waits on. */
export const LANDING_POLL_MS = 100;

/** The longest `settleMerges` waits, in milliseconds, unless asked for less. */
export const SETTLE_MAX_WAIT_MS = 25_000;

/** What `RepoDO.settleMerges` answers. */
export interface SettleOutcome {
  /** Every merge that was landing when the barrier started has finished. */
  settled: boolean;
  /** Leases still held when the barrier gave up; 0 when settled. */
  pending: number;
}

/** What `RepoDO.beginLanding` answers: the lease, or why the merge must stop. */
export type BeginLandingOutcome = { token: string } | FrozenMergeOutcome;

/** The `RepoDO` methods this module calls, over RPC. */
export interface LandingStub {
  beginLanding(projectId: string): Promise<BeginLandingOutcome>;
  endLanding(token: string): Promise<void>;
}

/** A merge allowed to land. `end` never throws. */
export interface MergeLanding {
  end(): Promise<void>;
}

const NO_LEASE: MergeLanding = { end: async () => {} };

const UNVERIFIABLE: FrozenMergeOutcome = {
  success: false,
  code: "MERGE_FREEZE_UNVERIFIABLE",
  error:
    "Could not check whether merges are frozen on this project; nothing was merged. Try again.",
};

/** The barrier method of `RepoDO`, over RPC. */
export interface SettleStub {
  settleMerges(maxWaitMs?: number): Promise<SettleOutcome>;
}

/**
 * A project's `RepoDO` stub: one object per project id, the key the merge
 * route and the batch merge use. Undefined when `REPO_DO` is not bound.
 */
export function repoDoStub<T extends LandingStub | SettleStub>(
  env: Env,
  projectId: string,
): T | undefined {
  const namespace = durableObjectNamespace(env, "REPO_DO");
  if (!namespace) return undefined;
  return namespace.get(namespace.idFromName(projectId)) as unknown as T;
}

/**
 * The last freeze check before a merge that pushes outside `RepoDO`'s lock,
 * and the lease that lets the freeze route wait for that push. Call it as late
 * as possible before the push, and finish it with {@link finishMergeLanding}
 * once the change is recorded as merged (or the merge failed).
 *
 * Without a `REPO_DO` binding (tests, and a deployment that never bound it)
 * it reads the freeze only: nothing can wait for such a merge, and the freeze
 * route says so. A lease that cannot be taken stops the merge, as a freeze
 * that cannot be read does.
 */
export async function beginMergeLanding(
  env: Env,
  logger: Logger,
  projectId: string,
): Promise<{ ok: true; landing: MergeLanding } | { ok: false; outcome: FrozenMergeOutcome }> {
  const stub = repoDoStub<LandingStub>(env, projectId);
  if (!stub) {
    const frozen = await frozenMergeOutcome(env.DB, logger, projectId);
    return frozen ? { ok: false, outcome: frozen } : { ok: true, landing: NO_LEASE };
  }
  let begun: BeginLandingOutcome;
  try {
    begun = await stub.beginLanding(projectId);
  } catch (error) {
    logger.error("Could not take a landing lease; refusing the merge", undefined, {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, outcome: UNVERIFIABLE };
  }
  if (!("token" in begun)) return { ok: false, outcome: begun };
  const { token } = begun;
  return {
    ok: true,
    landing: {
      end: async () => {
        try {
          await stub.endLanding(token);
        } catch (error) {
          // The lease expires on its own; until then a freeze reports that it
          // could not confirm merges have settled, which is the safe answer.
          logger.warn("Could not end a landing lease", {
            projectId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    },
  };
}

/**
 * End a lease once its merge is done with it: the merge never pushed (or the
 * push failed), or it pushed and was recorded as merged. A merge that pushed
 * but whose `merged` status was not written keeps its lease: `main` moved, but
 * a freeze cannot name the change, so until the lease expires after
 * {@link LANDING_LEASE_TTL_MS} a freeze answers `settled: false`, the safe
 * direction. Never throws.
 */
export async function finishMergeLanding(
  landing: MergeLanding,
  logger: Logger,
  merge: { pushed: boolean; recorded: boolean },
  context: Record<string, unknown> = {},
): Promise<void> {
  if (merge.pushed && !merge.recorded) {
    logger.warn(
      "A merge pushed but was not recorded as merged; keeping its landing lease until it expires, so a freeze meanwhile answers settled: false",
      { ...context, leaseTtlMs: LANDING_LEASE_TTL_MS },
    );
    return;
  }
  await landing.end();
}

/** Whether an outcome code is one of the freeze's own refusals. */
export function isFreezeCode(code: string | undefined): code is MergeFreezeCode {
  return code === "MERGE_FROZEN" || code === "MERGE_FREEZE_UNVERIFIABLE";
}
