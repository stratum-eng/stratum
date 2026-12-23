/**
 * Operational alerts, raised as issues in a Stratum project the operator names.
 *
 * A check that finds the instance unhealthy needs somewhere to say so that a
 * person will see. `OPS_ALERT_PROJECT` names that place as `@namespace/slug`
 * (or `namespace/slug`). Unset, an alert is only logged — a self-hosted
 * instance gets no issues it did not ask for.
 *
 * `OPS_ALERT_EMAIL` adds an email, for an operator who would not otherwise look:
 * one when an alert is first raised and one when it clears. It is its own
 * setting, not `ADMIN_EMAIL`, because that one also decides who is an instance
 * administrator and must not be set just to receive mail.
 *
 * One open issue per alert `title` at a time: while it is open a repeat finding
 * is not filed again, and when the check comes back healthy the issue is
 * closed, so the next failure opens a new one instead of hiding behind a stale
 * one. A repeat whose findings differ from the ones the issue last showed adds
 * them as a comment, so a problem that starts while an older one is still open
 * reaches the issue and not only the log (SI-124). That comment is not mailed:
 * mail stays one message when an alert opens and one when it closes.
 */
import { addIssueComment, listIssueComments } from "../storage/issue-comments";
import {
  createIssue,
  type Issue,
  listIssues,
  SYSTEM_AUTHOR_ID,
  updateIssue,
} from "../storage/issues";
import { getProjectByPath } from "../storage/state";
import type { Env, ProjectEntry } from "../types";
import { errorKind } from "../utils/error-fields";
import { escapeHtml } from "../utils/html";
import type { Logger } from "../utils/logger";

/** What an alert needs from the environment. */
export type OpsAlertEnv = Pick<
  Env,
  "DB" | "STATE" | "OPS_ALERT_PROJECT" | "OPS_ALERT_EMAIL" | "EMAIL" | "EMAIL_FROM_ADDRESS"
>;

export type OpsAlertOutcome =
  /** No project is configured, or it could not be resolved; the alert was logged only. */
  | { status: "logged-only"; why: string }
  | { status: "opened"; number: number }
  /** `updated` when the findings had changed and were added to the issue as a comment. */
  | { status: "already-open"; number: number; updated?: true }
  | { status: "closed"; number: number }
  | { status: "nothing-open" }
  | { status: "failed"; why: string };

/** How far back the open-issue lookup reads. An ops project with more open
 * issues than this could file a duplicate; that is the tolerable failure. */
const OPEN_ISSUE_SCAN_LIMIT = 200;

/** Opens the comment that carries changed findings on an alert that is still open. */
export const ALERT_UPDATE_HEADING =
  "**The findings changed.** The check is still failing and now reports:";

/** Parse `@namespace/slug` or `namespace/slug`. */
export function parseAlertProject(
  raw: string | undefined,
): { namespace: string; slug: string } | null {
  const trimmed = (raw ?? "").trim();
  const match = trimmed.match(/^(@?[A-Za-z0-9][A-Za-z0-9_-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  if (!match) return null;
  return { namespace: match[1] as string, slug: match[2] as string };
}

async function resolveAlertProject(
  env: Pick<Env, "STATE" | "OPS_ALERT_PROJECT">,
  logger: Logger,
): Promise<{ project: ProjectEntry } | { why: string }> {
  if (!env.OPS_ALERT_PROJECT?.trim()) return { why: "OPS_ALERT_PROJECT is not set" };
  const parsed = parseAlertProject(env.OPS_ALERT_PROJECT);
  if (!parsed) return { why: "OPS_ALERT_PROJECT is not a namespace/slug" };
  // As written first, then with the `@` an org namespace is stored under, so
  // `acme/ops` finds `@acme/ops` without shadowing a namespace that really is
  // stored bare.
  const candidates = parsed.namespace.startsWith("@")
    ? [parsed.namespace]
    : [parsed.namespace, `@${parsed.namespace}`];
  try {
    for (const namespace of candidates) {
      const found = await getProjectByPath(env.STATE, namespace, parsed.slug, logger);
      if (found.success) return { project: found.data };
      // Only "no such project" moves on to the next spelling. An entry that is
      // there but unreadable is the project that was named, and filing in a
      // different one because of it would put the alert in the wrong place.
      if (found.error.code !== "NOT_FOUND") {
        return { why: "the OPS_ALERT_PROJECT project could not be read" };
      }
    }
  } catch (error) {
    // A KV read that throws must not take the alert with it: the caller still
    // logs the finding and mails it.
    logger.error(
      "Could not read the OPS_ALERT_PROJECT project",
      error instanceof Error ? error : undefined,
    );
    return { why: "the OPS_ALERT_PROJECT project could not be read" };
  }
  return { why: "the OPS_ALERT_PROJECT project was not found" };
}

async function findOpenAlert(
  env: Pick<Env, "DB">,
  logger: Logger,
  project: ProjectEntry,
  title: string,
): Promise<Issue | null | { why: string }> {
  const open = await listIssues(env.DB, logger, project.name, "open", {
    ...(project.id ? { projectId: project.id } : {}),
    limit: OPEN_ISSUE_SCAN_LIMIT,
  });
  if (!open.success) return { why: open.error.message };
  // Only an issue this module filed: a person's issue that happens to share
  // the title is theirs, and must not be closed on recovery.
  const match = open.data.find(
    (issue) => issue.title === title && issue.authorId === SYSTEM_AUTHOR_ID,
  );
  return match ?? null;
}

/**
 * The findings an open alert issue shows now: the newest update comment this
 * module posted, or the issue's own body when there is none. Null when the
 * comments could not be read, so the caller adds nothing rather than repeat.
 */
async function findingsOnIssue(
  env: Pick<Env, "DB">,
  logger: Logger,
  issue: Issue,
): Promise<string | null> {
  const comments = await listIssueComments(env.DB, logger, issue.id);
  if (!comments.success) return null;
  const prefix = `${ALERT_UPDATE_HEADING}\n\n`;
  for (let i = comments.data.length - 1; i >= 0; i--) {
    const comment = comments.data[i];
    if (comment && comment.authorId === SYSTEM_AUTHOR_ID && comment.body.startsWith(prefix)) {
      return comment.body.slice(prefix.length);
    }
  }
  return issue.body ?? "";
}

/**
 * Raise an alert. Always logged at error level, whatever else happens, so the
 * finding is in the instance's logs even when no project is configured or the
 * issue could not be filed.
 */
export async function raiseOpsAlert(
  env: OpsAlertEnv,
  logger: Logger,
  alert: { title: string; body: string },
): Promise<OpsAlertOutcome> {
  logger.error("Operational alert", undefined, { title: alert.title, body: alert.body });

  const outcome = await fileAlertIssue(env, logger, alert);
  // Mailed when the alert is new. With no issue behind it there is nothing to
  // tell a first finding from a repeat, so those cases mail every time the
  // alert is raised; a check that runs daily then mails daily, which is the
  // reminder an operator with no issue to look at needs. That covers a project
  // that is not configured and an issue that could not be filed alike: mail is
  // the fallback for both, and a database failure must not be what hides the
  // alert from someone relying on it.
  if (outcome.status !== "already-open") {
    const where =
      outcome.status === "opened"
        ? `Issue #${outcome.number} was opened in ${env.OPS_ALERT_PROJECT}.`
        : outcome.status === "failed"
          ? `No issue could be opened in ${env.OPS_ALERT_PROJECT}: ${outcome.why}.`
          : outcome.status === "logged-only"
            ? // Says which: an unset project is a choice, a misspelt one is not.
              `No issue was opened: ${outcome.why}.`
            : "No issue was opened.";
    await sendAlertEmail(env, logger, {
      subject: `[Stratum] ${alert.title}`,
      text: `${alert.body}\n\n${where}`,
    });
  }
  return outcome;
}

async function fileAlertIssue(
  env: OpsAlertEnv,
  logger: Logger,
  alert: { title: string; body: string },
): Promise<OpsAlertOutcome> {
  const resolved = await resolveAlertProject(env, logger);
  if ("why" in resolved) return { status: "logged-only", why: resolved.why };
  const { project } = resolved;

  const existing = await findOpenAlert(env, logger, project, alert.title);
  if (existing && "why" in existing) return { status: "failed", why: existing.why };
  if (existing) {
    const shown = await findingsOnIssue(env, logger, existing);
    if (shown === null || shown === alert.body) {
      return { status: "already-open", number: existing.number };
    }
    const posted = await addIssueComment(env.DB, logger, {
      issueId: existing.id,
      authorType: "agent",
      authorId: SYSTEM_AUTHOR_ID,
      body: `${ALERT_UPDATE_HEADING}\n\n${alert.body}`,
    });
    if (!posted.success) {
      // The finding is in the log already and the issue is still open: a
      // comment that could not be added does not make the alert fail.
      logger.warn("Could not add changed findings to an open alert", {
        title: alert.title,
        number: existing.number,
      });
      return { status: "already-open", number: existing.number };
    }
    return { status: "already-open", number: existing.number, updated: true };
  }

  const created = await createIssue(env.DB, logger, {
    project: project.name,
    ...(project.id ? { projectId: project.id } : {}),
    title: alert.title,
    body: alert.body,
    authorType: "agent",
    authorId: SYSTEM_AUTHOR_ID,
  });
  if (!created.success) return { status: "failed", why: created.error.message };
  return { status: "opened", number: created.data.number };
}

/**
 * Mail the operator, if the instance can send mail and has been told where.
 * Best-effort: a failed send is logged and never changes what the caller
 * reports, since the issue and the log line already carry the finding.
 */
async function sendAlertEmail(
  env: OpsAlertEnv,
  logger: Logger,
  message: { subject: string; text: string },
): Promise<void> {
  const to = env.OPS_ALERT_EMAIL?.trim();
  if (!to || !env.EMAIL || !env.EMAIL_FROM_ADDRESS) return;
  try {
    await env.EMAIL.send({
      to,
      from: { email: env.EMAIL_FROM_ADDRESS, name: "Stratum Alerts" },
      subject: message.subject,
      text: message.text,
      html: `<pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(message.text)}</pre>`,
    });
    logger.info("Operational alert email sent", { subject: message.subject });
  } catch (error) {
    // Name and code only: the mail binding's message can quote the address.
    logger.error("Failed to send operational alert email", undefined, {
      subject: message.subject,
      ...errorKind(error),
    });
  }
}

/** The check behind `title` is healthy again: close the issue it opened, if one is open. */
export async function resolveOpsAlert(
  env: OpsAlertEnv,
  logger: Logger,
  title: string,
): Promise<OpsAlertOutcome> {
  const resolved = await resolveAlertProject(env, logger);
  if ("why" in resolved) return { status: "logged-only", why: resolved.why };
  const { project } = resolved;

  const existing = await findOpenAlert(env, logger, project, title);
  if (existing && "why" in existing) return { status: "failed", why: existing.why };
  if (!existing) return { status: "nothing-open" };
  return closeOpsAlert(env, logger, project, existing);
}

/** Pages {@link listOpenOpsAlerts} reads at most: 1,000 open issues. */
const OPEN_ALERT_MAX_PAGES = 5;

/**
 * Every open alert this module filed in `OPS_ALERT_PROJECT`, for a sweep that
 * decides for itself which ones to close (SI-339). A person's issue is never
 * listed, even one that shares an alert's title. One read while the project has
 * fewer than {@link OPEN_ISSUE_SCAN_LIMIT} open issues; past that it pages, so
 * an alert behind a backlog of other issues is still found.
 */
export async function listOpenOpsAlerts(
  env: OpsAlertEnv,
  logger: Logger,
): Promise<
  | { status: "listed"; project: ProjectEntry; alerts: Issue[] }
  | { status: "logged-only" | "failed"; why: string }
> {
  const resolved = await resolveAlertProject(env, logger);
  if ("why" in resolved) return { status: "logged-only", why: resolved.why };
  const { project } = resolved;
  const alerts: Issue[] = [];
  for (let page = 0; page < OPEN_ALERT_MAX_PAGES; page++) {
    const open = await listIssues(env.DB, logger, project.name, "open", {
      ...(project.id ? { projectId: project.id } : {}),
      limit: OPEN_ISSUE_SCAN_LIMIT,
      offset: page * OPEN_ISSUE_SCAN_LIMIT,
    });
    if (!open.success) return { status: "failed", why: open.error.message };
    alerts.push(...open.data.filter((issue) => issue.authorId === SYSTEM_AUTHOR_ID));
    if (open.data.length < OPEN_ISSUE_SCAN_LIMIT) break;
  }
  return { status: "listed", project, alerts };
}

/**
 * Close one alert issue that {@link listOpenOpsAlerts} returned, and mail that
 * it cleared, as {@link resolveOpsAlert} does once it has found the issue.
 */
export async function closeOpsAlert(
  env: OpsAlertEnv,
  logger: Logger,
  project: ProjectEntry,
  issue: Pick<Issue, "number" | "title">,
): Promise<OpsAlertOutcome> {
  const closed = await updateIssue(env.DB, logger, project.name, issue.number, {
    status: "closed",
    actorId: SYSTEM_AUTHOR_ID,
    ...(project.id ? { projectId: project.id } : {}),
  });
  if (!closed.success) return { status: "failed", why: closed.error.message };
  logger.info("Operational alert resolved", { title: issue.title, number: issue.number });
  await sendAlertEmail(env, logger, {
    subject: `[Stratum] Resolved: ${issue.title}`,
    text: `The check passed again. Issue #${issue.number} in ${env.OPS_ALERT_PROJECT} was closed.`,
  });
  return { status: "closed", number: issue.number };
}

export type OpsReportOutcome =
  /** No project is configured, or it could not be resolved; the report was logged only. */
  | { status: "logged-only"; why: string }
  | { status: "posted"; number: number }
  /** This report's heading is already on the issue: a cron that fired twice. */
  | { status: "already-posted"; number: number }
  | { status: "failed"; why: string };

/**
 * Post a periodic report: a comment on one standing issue per report `title`
 * in `OPS_ALERT_PROJECT`, opened the first time with `description` as its body,
 * so the reports read as one timeline rather than an issue each. The comment
 * starts with `heading`, and a heading already on the issue is not posted again.
 * Mailed to `OPS_ALERT_EMAIL` when posted, or when no issue could hold it. Not
 * an alert: logged at info level, and it never closes anything.
 */
export async function postOpsReport(
  env: OpsAlertEnv,
  logger: Logger,
  report: { title: string; description: string; heading: string; body: string },
): Promise<OpsReportOutcome> {
  const text = `${report.heading}\n\n${report.body}`;
  // The whole text, so a report survives in the logs when it could be neither
  // filed nor mailed.
  logger.info("Operational report", { title: report.title, heading: report.heading, text });

  const outcome = await fileReportComment(env, logger, report, text);
  if (outcome.status !== "already-posted") {
    await sendAlertEmail(env, logger, {
      subject: `[Stratum] ${report.heading.replace(/^#+\s*|\*\*/g, "")}`,
      text:
        outcome.status === "posted"
          ? `${text}\n\nPosted on issue #${outcome.number} in ${env.OPS_ALERT_PROJECT}.`
          : text,
    });
  }
  return outcome;
}

/** Pages of open issues read looking for a report's standing issue. */
const REPORT_ISSUE_SCAN_PAGES = 10;

/**
 * The open, system-filed issue titled `title`, read page by page, so a
 * standing report issue is found however many newer issues are open. A
 * duplicate would split the reports and could post a week twice.
 */
async function findOpenReportIssue(
  env: Pick<Env, "DB">,
  logger: Logger,
  project: ProjectEntry,
  title: string,
): Promise<Issue | null | { why: string }> {
  for (let page = 0; page < REPORT_ISSUE_SCAN_PAGES; page++) {
    const open = await listIssues(env.DB, logger, project.name, "open", {
      ...(project.id ? { projectId: project.id } : {}),
      limit: OPEN_ISSUE_SCAN_LIMIT,
      offset: page * OPEN_ISSUE_SCAN_LIMIT,
    });
    if (!open.success) return { why: open.error.message };
    const match = open.data.find(
      (candidate) => candidate.title === title && candidate.authorId === SYSTEM_AUTHOR_ID,
    );
    if (match) return match;
    if (open.data.length < OPEN_ISSUE_SCAN_LIMIT) return null;
  }
  return null;
}

async function fileReportComment(
  env: OpsAlertEnv,
  logger: Logger,
  report: { title: string; description: string; heading: string },
  text: string,
): Promise<OpsReportOutcome> {
  const resolved = await resolveAlertProject(env, logger);
  if ("why" in resolved) return { status: "logged-only", why: resolved.why };
  const { project } = resolved;

  const found = await findOpenReportIssue(env, logger, project, report.title);
  if (found !== null && "why" in found) return { status: "failed", why: found.why };
  let issue = found ?? undefined;
  if (!issue) {
    const created = await createIssue(env.DB, logger, {
      project: project.name,
      ...(project.id ? { projectId: project.id } : {}),
      title: report.title,
      body: report.description,
      authorType: "agent",
      authorId: SYSTEM_AUTHOR_ID,
    });
    if (!created.success) return { status: "failed", why: created.error.message };
    issue = created.data;
  } else {
    const comments = await listIssueComments(env.DB, logger, issue.id);
    if (!comments.success) return { status: "failed", why: comments.error.message };
    if (comments.data.some((comment) => comment.body.startsWith(report.heading))) {
      return { status: "already-posted", number: issue.number };
    }
  }

  const posted = await addIssueComment(env.DB, logger, {
    issueId: issue.id,
    authorType: "agent",
    authorId: SYSTEM_AUTHOR_ID,
    body: text,
  });
  if (!posted.success) return { status: "failed", why: posted.error.message };
  return { status: "posted", number: issue.number };
}
