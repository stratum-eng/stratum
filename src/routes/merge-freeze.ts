/**
 * A project's merge freeze (SI-293):
 *
 *   GET /api/projects/:namespace/:slug/merge-freeze — whether merges are frozen
 *   PUT /api/projects/:namespace/:slug/merge-freeze — freeze or lift (JSON)
 *   POST the same path — the same, for the settings page's form and for
 *        clients that prefer it
 *
 * Body: `{ "frozen": true, "reason": "Cutover to forge mode" }` or
 * `{ "frozen": false }`. `reason` is optional, at most 200 characters.
 *
 * While frozen, every merge into the project is refused with `409 MERGE_FROZEN`
 * (`src/routes/changes.ts`), forced or not, for people and agents alike.
 *
 * Who may do what:
 *
 * - **Reading** is for anyone who can write to the project, agents included,
 *   so an agent whose merge was refused can see why and since when.
 * - **Freezing and lifting** are for project admins (the owner, or an owner or
 *   admin of the org that owns it), through the same check as the mirror and
 *   resync routes, which also applies the org's second-factor policy and IP
 *   allowlist. Agents carry no `userId` and are refused. So is an OAuth grant,
 *   even one acting as an admin, as on the resync route: the freeze is what
 *   holds merges still while a person runs a cutover or a rollback, and an
 *   editor that could lift it could merge in the middle of one. This route is
 *   not mounted in the MCP dispatcher either.
 *
 * Both flips are audited (`project.merge_frozen`, `project.merge_unfrozen`) in
 * the same batch as the write.
 *
 * A freeze also waits out a merge whose final push was already under way when
 * it was written (SI-300): once the freeze is saved, the route calls the
 * project's `RepoDO` barrier (`settleMerges`, see `src/queue/merge-landing.ts`)
 * and answers `settled: true` only when every such merge has finished, with
 * the changes that merged while the freeze was being set. If the barrier fails
 * or runs out of time the freeze still stands: the answer says `settled:
 * false` and asks the admin to check that `main` has stopped moving.
 */
import { Hono } from "hono";
import { repoDoStub, SETTLE_MAX_WAIT_MS, type SettleStub } from "../queue/merge-landing";
import {
  freezeMerges,
  getMergeFreeze,
  MERGE_FREEZE_REASON_MAX,
  type MergeFreezeView,
  normalizeFreezeReason,
  toMergeFreezeView,
  unfreezeMerges,
} from "../storage/merge-freezes";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import {
  canReadProject,
  canWriteProject,
  credentialBindingFrom,
  refuseProjectAccess,
} from "../utils/authz";
import type { Logger } from "../utils/logger";
import { readFormWithLimit, readJsonWithLimit } from "../utils/request-body";
import { badRequest, internalError, notFound, ok, unauthorized } from "../utils/response";
import { requireAdmin, routeLogger, wantsJson } from "./mirror";

const app = new Hono<{ Bindings: Env }>();

/** Two small fields, even URL-encoded in a script where each character takes nine bytes. */
const MAX_MERGE_FREEZE_BODY_BYTES = 8192;

/**
 * Outcomes the settings page knows how to describe. A form round trip carries
 * one of these codes and nothing else, never the reason itself.
 */
export const MERGE_FREEZE_NOTICES = {
  frozen: "Merges are frozen. Nothing merges into this project until the freeze is lifted.",
  "frozen-landed":
    "Merges are frozen. Changes merged while the freeze was being set, so main moved; nothing else is landing, and nothing merges until the freeze is lifted.",
  "frozen-unsettled":
    "Merges are frozen and no new merge can start, but Stratum could not confirm that a merge already landing has finished. Read main now, wait a minute, and read it again: no merge should have landed, though a post-merge check may still push a revert of an earlier merge.",
  lifted: "The freeze is lifted. Changes can merge again.",
  "too-long": `The reason can be at most ${MERGE_FREEZE_REASON_MAX} characters. Nothing was changed.`,
  failed: "The freeze could not be changed just now. Nothing was changed; try again.",
  changed:
    "Someone froze merges again while you were lifting the freeze. The newer freeze stands; lift it again if you mean to.",
} as const;

export type MergeFreezeNoticeCode = keyof typeof MERGE_FREEZE_NOTICES;

/** The settings-page sentence for a notice code from the query string, if it is one. */
export function mergeFreezeNotice(code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(MERGE_FREEZE_NOTICES, code)
    ? MERGE_FREEZE_NOTICES[code as MergeFreezeNoticeCode]
    : undefined;
}

function settingsUrl(project: ProjectEntry, code: MergeFreezeNoticeCode): string {
  return `/${project.namespace}/${project.slug}/settings?merges=${code}#merge-freeze`;
}

/**
 * How long the route waits on the barrier, in milliseconds. A little longer
 * than the barrier's own limit, so the barrier normally answers for itself and
 * this only catches a call that never comes back.
 */
export const SETTLE_TIMEOUT_MS = SETTLE_MAX_WAIT_MS + 5_000;

/** The most merged changes a freeze's answer names. */
const LANDED_LIMIT = 20;

/** What a freeze adds to the freeze's view (SI-300). */
export interface FreezeSettlement {
  /** Every merge that was landing when the freeze was written has finished. */
  settled: boolean;
  /** Changes recorded as merged since this request began; null if they could not be read. */
  landedWhileFreezing: Array<{ changeId: string; title: string | null }> | null;
  /** More changes merged than `landedWhileFreezing` names; it holds only the first LANDED_LIMIT. */
  landedTruncated: boolean;
  /** One sentence for the admin: what is now true, and what to check. */
  message: string;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Changes of the project recorded as merged at or after `since`. */
async function mergedSince(
  db: D1Database,
  logger: Logger,
  projectId: string,
  since: string,
): Promise<Pick<FreezeSettlement, "landedWhileFreezing" | "landedTruncated">> {
  try {
    // One row past the limit tells a full list from a cut one.
    const rows = await db
      .prepare(
        "SELECT id, title FROM changes WHERE project_id = ? AND merged_at >= ? ORDER BY merged_at, id LIMIT ?",
      )
      .bind(projectId, since, LANDED_LIMIT + 1)
      .all<{ id: string; title: string | null }>();
    const results = rows.results ?? [];
    return {
      landedWhileFreezing: results
        .slice(0, LANDED_LIMIT)
        .map((row) => ({ changeId: row.id, title: row.title })),
      landedTruncated: results.length > LANDED_LIMIT,
    };
  } catch (error) {
    logger.warn("Could not read the changes merged while freezing", {
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { landedWhileFreezing: null, landedTruncated: false };
  }
}

/**
 * Waits for any merge that was already landing when the freeze was written,
 * then reads which changes merged since the request began. Never lifts or
 * changes the freeze, whatever happens here.
 */
export async function settleAfterFreeze(
  env: Env,
  logger: Logger,
  projectId: string,
  since: string,
): Promise<FreezeSettlement> {
  let settled = false;
  const stub = repoDoStub<SettleStub>(env, projectId);
  if (stub === undefined) {
    logger.warn("No RepoDO bound: cannot wait for merges already landing", { projectId });
  } else {
    try {
      const outcome = await withTimeout(stub.settleMerges(SETTLE_MAX_WAIT_MS), SETTLE_TIMEOUT_MS);
      settled = outcome !== "timeout" && outcome.settled === true;
      if (!settled) {
        logger.warn("Merges did not settle after the freeze", {
          projectId,
          pending: outcome === "timeout" ? "timeout" : outcome.pending,
        });
      }
    } catch (error) {
      logger.warn("The merge barrier failed; the freeze stands", {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const landed = await mergedSince(env.DB, logger, projectId, since);
  return {
    settled,
    ...landed,
    message: settlementMessage(settled, landed.landedWhileFreezing, landed.landedTruncated),
  };
}

function settlementMessage(
  settled: boolean,
  landed: FreezeSettlement["landedWhileFreezing"],
  truncated: boolean,
): string {
  if (!settled) {
    return "Merges are frozen and no new merge can start, but Stratum could not confirm that a merge already landing has finished. Read main now, wait a minute, and read it again: no merge should have landed, though a post-merge check may still push a revert of an earlier merge.";
  }
  const head =
    "Merges are frozen: any merge that was already landing has finished, and no new merge can start.";
  if (landed === null) {
    return `${head} Stratum could not read which changes merged while the freeze was being set; read main to see where it stopped.`;
  }
  if (landed.length === 0) return `${head} None merged while the freeze was being set.`;
  const ids = landed.map((change) => change.changeId).join(", ");
  if (truncated) {
    return `${head} More than ${landed.length} changes merged while the freeze was being set, and are on main. The first ${landed.length}: ${ids}. Read main to see the rest.`;
  }
  const count = landed.length === 1 ? "1 change" : `${landed.length} changes`;
  return `${head} ${count} merged while the freeze was being set, and ${landed.length === 1 ? "is" : "are"} on main: ${ids}.`;
}

/** The settings-page notice for a freeze's settlement. */
function settlementNotice(settlement: FreezeSettlement): MergeFreezeNoticeCode {
  if (!settlement.settled) return "frozen-unsettled";
  return settlement.landedWhileFreezing !== null && settlement.landedWhileFreezing.length > 0
    ? "frozen-landed"
    : "frozen";
}

app.get("/:namespace/:slug/merge-freeze", async (c) => {
  const logger = routeLogger(c);
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  if (!userId && !agentOwnerId) {
    return unauthorized("Only authenticated users and agents can read a merge freeze");
  }
  const namespace = c.req.param("namespace");
  const slug = c.req.param("slug");
  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) {
    if (projectResult.error.code === "NOT_FOUND") {
      return notFound("Project", `${namespace}/${slug}`);
    }
    return internalError(projectResult.error.message);
  }
  const project = projectResult.data;
  const binding = credentialBindingFrom(c);
  if (!(await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId))) {
    // A reader learns they lack write access (they can see the project
    // anyway); anyone else gets the same 404 as a missing project.
    const hidden = () => notFound("Project", `${project.namespace}/${project.slug}`);
    return (await canReadProject(c.env.DB, project, binding, userId, agentOwnerId))
      ? refuseProjectAccess(binding, project, hidden)
      : hidden();
  }
  const freeze = await getMergeFreeze(c.env.DB, logger, project.id);
  if (!freeze.success) return internalError("Failed to read the merge freeze");
  return ok(await toMergeFreezeView(c.env.DB, logger, freeze.data));
});

app.on(["PUT", "POST"], "/:namespace/:slug/merge-freeze", async (c) => {
  const logger = routeLogger(c);

  // Before the project is looked up, as on the resync route: see the header.
  if (c.get("oauthGrantId") !== undefined) {
    logger.warn("Merge freeze change refused: OAuth grant", { userId: c.get("userId") });
    return c.json(
      {
        error:
          "Freezing or lifting merges needs a signed-in session or a personal API token; an OAuth grant cannot do it",
        code: "ADMIN_REQUIRES_DIRECT_CREDENTIAL",
      },
      403,
    );
  }

  const access = await requireAdmin(c, logger, "freeze or lift merges");
  if ("response" in access) return access.response;
  const { project, userId } = access;
  const json = wantsJson(c);

  let frozen: boolean;
  let reasonInput: unknown;
  if (json) {
    const parsed = await readJsonWithLimit<unknown>(c, MAX_MERGE_FREEZE_BODY_BYTES, logger).catch(
      () => null,
    );
    if (parsed instanceof Response) return parsed;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return badRequest('Send a JSON object: { "frozen": true | false, "reason"?: string }');
    }
    const body = parsed as { frozen?: unknown; reason?: unknown };
    if (typeof body.frozen !== "boolean") return badRequest("frozen must be true or false");
    frozen = body.frozen;
    reasonInput = body.reason;
  } else {
    const form = await readFormWithLimit(c, MAX_MERGE_FREEZE_BODY_BYTES, logger);
    if (form instanceof Response) return form;
    // The settings page sends one of two buttons' values; anything else is not
    // a request this route understands, and freezing is not a safe guess.
    const value = form.get("frozen");
    if (value !== "true" && value !== "false") return badRequest("frozen must be true or false");
    frozen = value === "true";
    reasonInput = form.get("reason") ?? undefined;
  }

  const back = (code: MergeFreezeNoticeCode) => c.redirect(settingsUrl(project, code), 302);

  let reason: string | null = null;
  if (frozen && reasonInput !== undefined && reasonInput !== null) {
    if (typeof reasonInput !== "string") return badRequest("reason must be a string");
    reason = normalizeFreezeReason(reasonInput);
    if (reason !== null && reason.length > MERGE_FREEZE_REASON_MAX) {
      return json
        ? badRequest(`reason must be at most ${MERGE_FREEZE_REASON_MAX} characters`)
        : back("too-long");
    }
  } else if (!frozen && reasonInput !== undefined && reasonInput !== null && reasonInput !== "") {
    // A reason belongs to a freeze. Ignoring one sent with a lift would let a
    // client believe it was recorded.
    if (json) return badRequest("reason is only accepted with frozen: true");
  }

  const current = await getMergeFreeze(c.env.DB, logger, project.id);
  if (!current.success)
    return json ? internalError("Failed to read the merge freeze") : back("failed");

  if (frozen) {
    const since = new Date().toISOString();
    const saved = await freezeMerges(c.env.DB, logger, {
      project,
      reason,
      userId,
      wasFrozen: current.data !== null,
    });
    if (!saved.success) return json ? internalError("Failed to freeze merges") : back("failed");
    // The freeze is written; from here it stands whatever the barrier answers.
    const settlement = await settleAfterFreeze(c.env, logger, project.id, since);
    logger.info("Merges frozen", {
      projectId: project.id,
      wasFrozen: current.data !== null,
      settled: settlement.settled,
      landed: settlement.landedWhileFreezing?.length ?? null,
      landedTruncated: settlement.landedTruncated,
    });
    if (!json) return back(settlementNotice(settlement));
    return ok({ ...(await toMergeFreezeView(c.env.DB, logger, saved.data)), ...settlement });
  }

  const lifted = await unfreezeMerges(c.env.DB, logger, {
    project,
    userId,
    current: current.data,
  });
  if (!lifted.success)
    return json ? internalError("Failed to lift the merge freeze") : back("failed");
  if (lifted.data === "changed") {
    // Someone froze merges again after this request read the freeze: that
    // newer freeze stands. Say so rather than report a lift that didn't happen.
    if (!json) return back("changed");
    return c.json(
      {
        error:
          "The freeze changed while it was being lifted. Read it again, then lift it if you still mean to.",
        code: "MERGE_FREEZE_CHANGED",
      },
      409,
    );
  }
  if (current.data !== null) logger.info("Merge freeze lifted", { projectId: project.id });
  if (!json) return back("lifted");
  const view: MergeFreezeView = await toMergeFreezeView(c.env.DB, logger, null);
  return ok(view);
});

export { app as mergeFreezeRouter };
