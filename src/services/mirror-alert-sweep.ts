/**
 * Close push-mirror alerts that nothing else will close (SI-339).
 *
 * The mirror alerts (SI-332) close themselves: the push-mirror alert after the
 * next successful push, the mirror-lag alert when the deploy-lag check finds
 * GitHub on Stratum's head, and both when an admin disables or removes the
 * mirror. Three cases slip past those paths and leave an alert open:
 *
 * 1. The close failed while the mirror was being disabled or removed. That
 *    mirror never pushes again, so nothing retries it.
 * 2. A disable or removal raced a run that had already loaded the mirror: the
 *    run recorded its failure and raised the alert after the route retired it.
 * 3. The KV marker could not be written when the alert was raised, so the next
 *    successful push does not know to close it.
 *
 * This sweep runs on the five-minute cron. It lists the open alerts in
 * `OPS_ALERT_PROJECT` (one read below 200 open issues, paged above that, so an
 * alert behind a backlog is still reached), and for each mirror alert reads its project's
 * mirror row. It closes the alert when the mirror is gone or disabled, or when
 * the mirror is `ok` or `idle` with GitHub on Stratum's head. A mirror that is
 * failed, diverged, retrying, pushing or behind keeps its alert. A tick with no
 * mirror alert open does one list read and nothing else.
 *
 * One window is left open on purpose. A run that starts after this sweep reads
 * a healthy mirror, and fails before the sweep's close lands, finds its alert
 * already open and adds to it, so the close then takes it. The run would have
 * to start after a merge that the sweep's head read did not see, push to
 * GitHub, and be refused, all within the few storage calls between that read
 * and the close; a lock around every push to rule it out costs more than the
 * window does.
 */
import { mirrorAlertKey, mirrorAlertTitle } from "../github/mirror";
import { getPushMirror } from "../storage/push-mirrors";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { mirrorLagAlertTitle, mirrorLagKey, readStratumHead } from "./deploy-lag";
import { closeOpsAlert, listOpenOpsAlerts, type OpsAlertEnv } from "./ops-alerts";

export type MirrorAlertSweepEnv = OpsAlertEnv & Pick<Env, "ARTIFACTS">;

export interface MirrorAlertSweepDeps {
  /** Stratum's default-branch head; injected in tests. */
  readHead?: (project: ProjectEntry) => Promise<string | null>;
}

export type MirrorAlertKind = "push" | "lag";

/** Same character rules as `parseAlertProject`: a namespace and a slug. */
const PROJECT_PATH = "(@?[A-Za-z0-9][A-Za-z0-9_-]*)/([A-Za-z0-9][A-Za-z0-9._-]*)";
const ALERT_SHAPES: Array<{ kind: MirrorAlertKind; pattern: RegExp }> = [
  {
    kind: "push",
    pattern: new RegExp(`^Push mirror for ${PROJECT_PATH} has stopped pushing to GitHub$`),
  },
  {
    kind: "lag",
    pattern: new RegExp(`^GitHub is behind Stratum for ${PROJECT_PATH}, so nothing is deploying$`),
  },
];

/**
 * Which mirror alert `title` is, and for which project. The match is checked
 * against the title functions themselves, so a change to either title that
 * this pattern does not follow makes the sweep skip the alert rather than
 * guess.
 */
export function parseMirrorAlertTitle(
  title: string,
): { kind: MirrorAlertKind; namespace: string; slug: string } | null {
  for (const { kind, pattern } of ALERT_SHAPES) {
    const match = title.match(pattern);
    if (!match) continue;
    const path = { namespace: match[1] as string, slug: match[2] as string };
    const expected = kind === "push" ? mirrorAlertTitle(path) : mirrorLagAlertTitle(path);
    if (expected === title) return { kind, ...path };
  }
  return null;
}

export type MirrorAlertVerdict =
  | { close: true; why: "mirror-removed" | "mirror-disabled" | "mirror-healthy" }
  | { close: false; why: string };

/** Whether a project's mirror alerts can close, and the project they belong to. */
interface Decision {
  verdict: MirrorAlertVerdict;
  projectId?: string;
  /** The mirror row a closing decision rested on (null: it was removed). */
  mirror?: MirrorSnapshot | null;
  /** The project, kept for a head re-read when the decision is reused. */
  project?: ProjectEntry;
}

interface MirrorSnapshot {
  enabled: boolean;
  state: string;
  lastPushedSha: string | null;
}

export interface MirrorAlertSweepOutcome {
  status: "swept" | "logged-only" | "failed";
  why?: string;
  closed: number;
  kept: number;
  failed: number;
}

/** Sweep open mirror alerts once. Never throws. */
export async function sweepMirrorAlerts(
  env: MirrorAlertSweepEnv,
  logger: Logger,
  deps: MirrorAlertSweepDeps = {},
): Promise<MirrorAlertSweepOutcome> {
  const outcome: MirrorAlertSweepOutcome = { status: "swept", closed: 0, kept: 0, failed: 0 };
  try {
    const listed = await listOpenOpsAlerts(env, logger);
    if (listed.status !== "listed") {
      if (listed.status === "failed") {
        logger.warn("Mirror alert sweep could not list open alerts", { why: listed.why });
      }
      return { ...outcome, status: listed.status, why: listed.why };
    }

    const mirrorAlerts = listed.alerts
      .map((issue) => ({ issue, parsed: parseMirrorAlertTitle(issue.title) }))
      .filter((entry) => entry.parsed !== null);
    const readHead =
      deps.readHead ?? ((project: ProjectEntry) => readStratumHead(env, logger, project));

    // One decision per project, from one mirror row and then one head read,
    // taken in that order and shared by its alerts (a push alert and a lag
    // alert at most). A head kept from another decision could match a push
    // that landed since while Stratum moved on again; a row and the head read
    // after it can't, and a project costs one head read however many of its
    // alerts are open.
    // A decision reused for a project's next alert closes it only while the
    // mirror row still reads as it did, and, when it closed because GitHub
    // was on Stratum's head, while the head is still that push: a push that
    // failed in between, or a merge that landed, keeps the rest open. That is
    // one row read and at most one head read per reuse.
    const decisions = new Map<string, Promise<Decision>>();
    for (const { issue, parsed } of mirrorAlerts) {
      if (!parsed) continue;
      const path = `${parsed.namespace}/${parsed.slug}`;
      let decided = decisions.get(path);
      const reused = decided !== undefined;
      if (!decided) {
        decided = decide(env, logger, parsed, (project) => readHead(project).catch(() => null));
        decisions.set(path, decided);
      }
      const verdict = await decided;
      if (!verdict.verdict.close) {
        outcome.kept++;
        continue;
      }
      if (reused && !(await stillHolds(env, logger, verdict, readHead))) {
        outcome.kept++;
        continue;
      }
      const closed = await closeOpsAlert(env, logger, listed.project, issue);
      if (closed.status === "failed") {
        // Logged, never swallowed: the next tick tries again.
        outcome.failed++;
        logger.error("Mirror alert sweep could not close an alert", undefined, {
          number: issue.number,
          title: issue.title,
          why: closed.why,
        });
        continue;
      }
      outcome.closed++;
      logger.info("Mirror alert sweep closed an alert", {
        number: issue.number,
        kind: parsed.kind,
        why: verdict.verdict.why,
      });
      // The marker only told a later push or check to close this alert; with
      // the alert closed it would make that close a no-op, so it goes too.
      if (verdict.projectId) {
        const key =
          parsed.kind === "push"
            ? mirrorAlertKey(verdict.projectId)
            : mirrorLagKey(verdict.projectId);
        try {
          await env.STATE.delete(key);
        } catch (error) {
          logger.warn("Mirror alert sweep could not clear an alert marker", {
            key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return outcome;
  } catch (error) {
    logger.error("Mirror alert sweep failed", error instanceof Error ? error : undefined);
    return { ...outcome, status: "failed", why: "the sweep failed" };
  }
}

/**
 * Whether one alert can close. Anything the sweep cannot read keeps the alert
 * open: an alert left open on a mirror that recovered is the safe way to be
 * wrong, and the next tick looks again.
 */
async function decide(
  env: MirrorAlertSweepEnv,
  logger: Logger,
  alert: { namespace: string; slug: string },
  readHead: (project: ProjectEntry) => Promise<string | null>,
): Promise<Decision> {
  const found = await getProjectByPath(env.STATE, alert.namespace, alert.slug, logger);
  if (!found.success) {
    // A project that was renamed or deleted may still have a stopped mirror
    // under its new name; closing on a missing path could hide that.
    return { verdict: { close: false, why: "the project could not be found" } };
  }
  const project = found.data;
  const mirror = await getPushMirror(env.DB, logger, project.id);
  if (!mirror.success) return { verdict: { close: false, why: "the mirror could not be read" } };
  if (mirror.data === null) {
    return { verdict: { close: true, why: "mirror-removed" }, projectId: project.id, mirror: null };
  }
  const snapshot = snapshotOf(mirror.data);
  if (!mirror.data.enabled) {
    return {
      verdict: { close: true, why: "mirror-disabled" },
      projectId: project.id,
      mirror: snapshot,
    };
  }
  if (mirror.data.state !== "ok" && mirror.data.state !== "idle") {
    return { verdict: { close: false, why: `the mirror is ${mirror.data.state}` } };
  }
  const pushed = mirror.data.lastPushedSha;
  if (!pushed) return { verdict: { close: false, why: "the mirror has not pushed yet" } };
  const head = await readHead(project);
  if (!head) return { verdict: { close: false, why: "Stratum's head could not be read" } };
  if (head !== pushed) return { verdict: { close: false, why: "GitHub is behind Stratum" } };
  return {
    verdict: { close: true, why: "mirror-healthy" },
    projectId: project.id,
    mirror: snapshot,
    project,
  };
}

function snapshotOf(mirror: {
  enabled: boolean;
  state: string;
  lastPushedSha?: string | null;
}): MirrorSnapshot {
  return {
    enabled: mirror.enabled,
    state: mirror.state,
    lastPushedSha: mirror.lastPushedSha ?? null,
  };
}

/**
 * Whether a closing decision still holds for the project's next alert: the
 * mirror row reads as it did and, for a decision that GitHub was on Stratum's
 * head, the head is still the push the row records. Anything unreadable keeps
 * the alert open for the next tick.
 */
async function stillHolds(
  env: MirrorAlertSweepEnv,
  logger: Logger,
  decision: Decision,
  readHead: (project: ProjectEntry) => Promise<string | null>,
): Promise<boolean> {
  if (!(await mirrorUnchanged(env, logger, decision))) return false;
  if (decision.verdict.why !== "mirror-healthy") return true;
  if (!decision.project || !decision.mirror?.lastPushedSha) return false;
  const head = await readHead(decision.project).catch(() => null);
  return head !== null && head === decision.mirror.lastPushedSha;
}

/**
 * Whether the project's mirror row still reads as it did when its closing
 * decision was taken. Anything else, an unreadable row included, keeps the
 * alert open for the next tick.
 */
async function mirrorUnchanged(
  env: MirrorAlertSweepEnv,
  logger: Logger,
  decision: Decision,
): Promise<boolean> {
  if (!decision.projectId || decision.mirror === undefined) return false;
  const now = await getPushMirror(env.DB, logger, decision.projectId);
  if (!now.success) return false;
  if (decision.mirror === null || now.data === null) return now.data === decision.mirror;
  const then = decision.mirror;
  const current = snapshotOf(now.data);
  return (
    current.enabled === then.enabled &&
    current.state === then.state &&
    current.lastPushedSha === then.lastPushedSha
  );
}
