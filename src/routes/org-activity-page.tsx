/**
 * The org activity page (SI-334): `GET /orgs/:slug/activity`, registered on the
 * `/orgs` page router (org-invites-page.tsx).
 *
 * One feed of every org project's events, for a member of the org signed in
 * with a browser session; everyone else gets the ordinary 404, as on the
 * org's other pages. Each project is checked with the project feed's own
 * rules: a project the viewer can't read (`canReadProject`) contributes
 * nothing, not even its name, and each project's events are cut down for a
 * reader (`eventsForViewer`) by that project's own `canWriteProject`. The
 * writer-only event types are left out in the query for a reader's projects,
 * so a page is never short of rows because some were dropped after it.
 */
import type { Context } from "hono";
import { NO_ACTOR_NAMES, resolveActorNames } from "../storage/actor-names";
import { queryAuditLog } from "../storage/audit";
import { type EventCursor, type EventRecord, listEventsForProjects } from "../storage/events";
import { asOrgCredentialKind } from "../storage/org-credential-refusals";
import { asTokenLifetimeDays } from "../storage/org-token-lifetime";
import { getOrgBySlug } from "../storage/orgs";
import { listProjectsByNamespace } from "../storage/state";
import { getUser } from "../storage/users";
import type { Env, ProjectEntry } from "../types";
import { ACTIVITY_EVENT_TYPES } from "../ui/pages/activity";
import { ErrorPage, notFoundResponse, serverErrorResponse } from "../ui/pages/error";
import {
  OrgActivityPage,
  type OrgActivityProject,
  type OrgCredentialRevocation,
  type OrgPolicyChange,
  type OrgSsoChange,
  type OrgTokenLifetimeChange,
} from "../ui/pages/org-activity";
import { canReadProject, canWriteProject, credentialBindingFrom } from "../utils/authz";
import { NotFoundError } from "../utils/errors";
import { createLogger, type Logger } from "../utils/logger";
import { eventsForViewer, WRITER_ONLY_EVENT_TYPES } from "../utils/reader-views";
import { orgStanding } from "./org-admin-access";
import { changeTitlesById } from "./ui";

type AppContext = Context<{ Bindings: Env }>;

/** Rows a page shows. */
export const ORG_ACTIVITY_PAGE_SIZE = 50;

const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CURSOR_ID = /^evt_[A-Za-z0-9]{1,64}$/;

/**
 * A `before` cursor, `<createdAt>~<eventId>`, or null for anything else: a
 * time exactly as events store it (`toISOString`, so a real date in UTC) and
 * an event id.
 */
export function parseActivityCursor(raw: string): EventCursor | null {
  if (raw.length > 120) return null;
  const parts = raw.split("~");
  if (parts.length !== 2) return null;
  const [createdAt = "", id = ""] = parts;
  if (!CURSOR_TIME.test(createdAt)) return null;
  const time = new Date(createdAt);
  if (Number.isNaN(time.getTime()) || time.toISOString() !== createdAt) return null;
  if (!CURSOR_ID.test(id)) return null;
  return { createdAt, id };
}

/** The cursor that pages past this event. */
export function activityCursor(event: Pick<EventRecord, "createdAt" | "id">): string {
  return `${event.createdAt}~${event.id}`;
}

/** A query parameter, with an empty value (the form's "All") as absent. */
function queryParam(c: AppContext, name: string): string | undefined {
  const value = c.req.query(name);
  return value === undefined || value === "" ? undefined : value;
}

export async function orgActivityPage(c: AppContext): Promise<Response> {
  const userId = c.get("userId");
  if (userId === undefined || c.get("authVia") !== "session") return notFoundResponse(c);
  const slug = c.req.param("slug") ?? "";
  const logger = createLogger({ userId, slug, path: c.req.path, method: c.req.method });

  const org = await getOrgBySlug(c.env.DB, logger, slug);
  if (!org.success) {
    return org.error instanceof NotFoundError ? notFoundResponse(c) : serverErrorResponse(c);
  }
  // The owner counts as an admin even without a member row (holdsOrgAdmin).
  const standing = await orgStanding(c.env.DB, logger, org.data, userId);
  if (standing === "none") return notFoundResponse(c);
  const userResult = await getUser(c.env.DB, userId, logger);
  if (!userResult.success) return notFoundResponse(c);
  const user = {
    id: userResult.data.id,
    email: userResult.data.email,
    username: userResult.data.username,
    ...(userResult.data.displayName ? { displayName: userResult.data.displayName } : {}),
  };

  // The org's own projects only: a namespace can briefly hold an entry that moved.
  const listed = await listProjectsByNamespace(c.env.STATE, `@${org.data.slug}`, logger);
  if (!listed.success) return serverErrorResponse(c);
  const owned = listed.data.filter(
    (project) => project.ownerType === "org" && project.ownerId === org.data.id,
  );

  // The project feed's checks, one project at a time.
  const binding = credentialBindingFrom(c);
  const agentOwnerId = c.get("agentOwnerId");
  const checked = await Promise.all(
    owned.map(async (project) => {
      const canRead = await canReadProject(c.env.DB, project, binding, userId, agentOwnerId);
      if (!canRead) return null;
      const canWrite = await canWriteProject(c.env.DB, project, binding, userId, agentOwnerId);
      return { project, canWrite };
    }),
  );
  const readable = checked
    .filter((entry): entry is { project: ProjectEntry; canWrite: boolean } => entry !== null)
    .sort(
      (a, b) =>
        a.project.name.localeCompare(b.project.name) ||
        a.project.slug.localeCompare(b.project.slug),
    );
  const canWriteById = new Map(readable.map((entry) => [entry.project.id, entry.canWrite]));
  const anyWritable = readable.some((entry) => entry.canWrite);

  // Filters and cursor, each checked against what the page knows.
  const projectSlug = queryParam(c, "project");
  const type = queryParam(c, "type");
  const beforeRaw = queryParam(c, "before");
  const invalid = (message: string) =>
    c.html(<ErrorPage status={400} message={message} user={user} />, 400);
  if (projectSlug !== undefined && !readable.some((e) => e.project.slug === projectSlug)) {
    return invalid("There is no such project in this organization to filter by.");
  }
  if (type !== undefined && !ACTIVITY_EVENT_TYPES.some((entry) => entry.type === type)) {
    return invalid("There is no such kind of event to filter by.");
  }
  const before = beforeRaw !== undefined ? parseActivityCursor(beforeRaw) : undefined;
  if (before === null) return invalid("That page of activity can't be found.");

  const scope = readable.filter(
    (entry) => projectSlug === undefined || entry.project.slug === projectSlug,
  );
  const groups = [
    { projectIds: scope.filter((e) => e.canWrite).map((e) => e.project.id) },
    {
      projectIds: scope.filter((e) => !e.canWrite).map((e) => e.project.id),
      excludeTypes: [...WRITER_ONLY_EVENT_TYPES],
    },
  ].filter((group) => group.projectIds.length > 0);

  const listedEvents = await listEventsForProjects(c.env.DB, logger, {
    groups,
    ...(type !== undefined ? { type } : {}),
    ...(before !== undefined ? { before } : {}),
    limit: ORG_ACTIVITY_PAGE_SIZE,
  });
  if (!listedEvents.success) return serverErrorResponse(c);

  // Each event as its own project's viewer may see it: eventsForViewer with
  // that project's write access, so a reader of one project never gets its
  // writer-only events or failure text because they can write another.
  const events = listedEvents.data.events.flatMap((event) =>
    event.projectId !== undefined && canWriteById.has(event.projectId)
      ? eventsForViewer([event], canWriteById.get(event.projectId) === true)
      : [],
  );

  // The org's default policy (SI-388) is the org's own, not any project's, so
  // its changes are read from the org's audit log and shown above the newest page.
  const policyChanges = before === undefined ? await orgPolicyChanges(c, logger, org.data.id) : [];
  // Its maximum API token lifetime (SI-403) is the org's own too, read the same way.
  const lifetimeChanges =
    before === undefined ? await orgTokenLifetimeChanges(c, logger, org.data.id) : [];
  // As is its single sign-on requirement (SI-411), with each break-glass sign-in.
  const ssoChanges = before === undefined ? await orgSsoChanges(c, logger, org.data.id) : [];
  // Credential revocations (SI-439) name members' credentials: admins only.
  const credentialRevocations =
    before === undefined && standing === "admin"
      ? await orgCredentialRevocations(c, logger, org.data.id)
      : [];

  const idsOf = (actorType: "user" | "agent") => [
    ...events.flatMap((e) =>
      e.actorType === actorType && e.actorId !== undefined ? [e.actorId] : [],
    ),
    ...(actorType === "user" ? policyChanges.map((entry) => entry.actorId) : []),
    ...(actorType === "user" ? lifetimeChanges.map((entry) => entry.actorId) : []),
    ...(actorType === "user"
      ? ssoChanges.flatMap((entry) => (entry.actorId !== undefined ? [entry.actorId] : []))
      : []),
    ...(actorType === "user"
      ? credentialRevocations.flatMap((entry) => [entry.actorId, entry.ownerId])
      : []),
  ];
  const changeIdsByProject = new Map<string, string[]>();
  for (const event of events) {
    const changeId = event.payload.changeId;
    if (event.projectId === undefined || typeof changeId !== "string" || changeId === "") continue;
    const ids = changeIdsByProject.get(event.projectId) ?? [];
    ids.push(changeId);
    changeIdsByProject.set(event.projectId, ids);
  }
  const [actors, titleEntries] = await Promise.all([
    resolveActorNames(c.env.DB, logger, { userIds: idsOf("user"), agentIds: idsOf("agent") }),
    Promise.all(
      readable
        .filter((entry) => changeIdsByProject.has(entry.project.id))
        .map(
          async (entry) =>
            [
              entry.project.id,
              await changeTitlesById(
                c.env.DB,
                logger,
                entry.project,
                changeIdsByProject.get(entry.project.id) ?? [],
              ),
            ] as const,
        ),
    ),
  ]);

  const projects: OrgActivityProject[] = readable.map(({ project }) => ({
    id: project.id,
    name: project.name,
    slug: project.slug,
    path: `/${project.namespace}/${project.slug}`,
  }));
  const last = listedEvents.data.events[listedEvents.data.events.length - 1];
  return c.html(
    <OrgActivityPage
      user={user}
      org={{ slug: org.data.slug, name: org.data.name }}
      isAdmin={standing === "admin"}
      projects={projects}
      types={
        anyWritable
          ? ACTIVITY_EVENT_TYPES
          : ACTIVITY_EVENT_TYPES.filter((entry) => !WRITER_ONLY_EVENT_TYPES.has(entry.type))
      }
      filters={{
        ...(projectSlug !== undefined ? { project: projectSlug } : {}),
        ...(type !== undefined ? { type } : {}),
      }}
      events={events}
      actors={actors.success ? actors.data : NO_ACTOR_NAMES}
      changeTitles={Object.fromEntries(titleEntries)}
      {...(listedEvents.data.hasMore && last !== undefined ? { older: activityCursor(last) } : {})}
      paged={before !== undefined}
      policyChanges={policyChanges}
      tokenLifetimeChanges={lifetimeChanges}
      ssoChanges={ssoChanges}
      credentialRevocations={credentialRevocations}
    />,
  );
}

/** How many of the latest default-policy changes the page lists. */
export const ORG_POLICY_CHANGES_SHOWN = 5;

/**
 * The latest sets, changes and removals of the org's default policy, from its
 * audit log. Only who, what and when: the entries hold no policy text. A
 * failed read shows none rather than failing the feed.
 */
async function orgPolicyChanges(
  c: AppContext,
  logger: Logger,
  orgId: string,
): Promise<OrgPolicyChange[]> {
  const page = await queryAuditLog(c.env.DB, logger, {
    orgId,
    action: "org.default_policy_changed",
    limit: ORG_POLICY_CHANGES_SHOWN,
  });
  if (!page.success) return [];
  return page.data.entries.flatMap((entry): OrgPolicyChange[] => {
    const change = entry.detail.change;
    if (
      entry.actorId === undefined ||
      (change !== "set" && change !== "changed" && change !== "removed")
    ) {
      return [];
    }
    return [{ change, actorId: entry.actorId, at: entry.createdAt }];
  });
}

/**
 * The latest changes to the org's maximum API token lifetime (SI-403), from its
 * audit log: who, the new limit (null for off) and when. A failed read shows
 * none rather than failing the feed.
 */
async function orgTokenLifetimeChanges(
  c: AppContext,
  logger: Logger,
  orgId: string,
): Promise<OrgTokenLifetimeChange[]> {
  const page = await queryAuditLog(c.env.DB, logger, {
    orgId,
    action: "org.token_lifetime_changed",
    limit: ORG_POLICY_CHANGES_SHOWN,
  });
  if (!page.success) return [];
  return page.data.entries.flatMap((entry): OrgTokenLifetimeChange[] => {
    const value = entry.detail.maxTokenLifetimeDays;
    const maxDays = value === null ? null : asTokenLifetimeDays(value);
    if (entry.actorId === undefined || (value !== null && maxDays === null)) return [];
    return [{ maxDays, actorId: entry.actorId, at: entry.createdAt }];
  });
}

/**
 * The latest changes to the org's "Require SSO for verified domains" setting
 * (SI-411) and its owner's break-glass sign-ins, those refused for want of a
 * second factor (SI-440) included, from its audit log, newest
 * first: who, what and when. A failed read shows none rather than failing the
 * feed.
 */
async function orgSsoChanges(
  c: AppContext,
  logger: Logger,
  orgId: string,
): Promise<OrgSsoChange[]> {
  const [changed, breakGlass, refused] = await Promise.all([
    queryAuditLog(c.env.DB, logger, {
      orgId,
      action: "org.sso_required_changed",
      limit: ORG_POLICY_CHANGES_SHOWN,
    }),
    queryAuditLog(c.env.DB, logger, {
      orgId,
      action: "org.sso_break_glass_sign_in",
      limit: ORG_POLICY_CHANGES_SHOWN,
    }),
    queryAuditLog(c.env.DB, logger, {
      orgId,
      action: "org.sso_break_glass_refused",
      limit: ORG_POLICY_CHANGES_SHOWN,
    }),
  ]);
  const entries: OrgSsoChange[] = [];
  if (changed.success) {
    for (const entry of changed.data.entries) {
      const required = entry.detail.requireSso;
      if (typeof required !== "boolean") continue;
      const reason = entry.detail.reason;
      // Stratum turns it off itself, with no actor, only for a changed connection.
      if (entry.actorId === undefined && reason !== "connection_changed") continue;
      entries.push({
        kind: required ? "on" : "off",
        ...(entry.actorId !== undefined ? { actorId: entry.actorId } : {}),
        at: entry.createdAt,
        ...(reason === "connection_disabled" ||
        reason === "connection_deleted" ||
        reason === "domains_changed" ||
        reason === "connection_changed"
          ? { reason }
          : {}),
      });
    }
  }
  if (breakGlass.success) {
    for (const entry of breakGlass.data.entries) {
      if (entry.actorId === undefined) continue;
      entries.push({ kind: "break_glass", actorId: entry.actorId, at: entry.createdAt });
    }
  }
  if (refused.success) {
    for (const entry of refused.data.entries) {
      if (entry.actorId === undefined) continue;
      entries.push({ kind: "break_glass_refused", actorId: entry.actorId, at: entry.createdAt });
    }
  }
  return entries
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, ORG_POLICY_CHANGES_SHOWN);
}

/**
 * The latest credential revocations by the org's admins (SI-439), from its
 * audit log: who, whose credential, its kind and name, what it did and when.
 * A failed read shows none rather than failing the feed.
 */
async function orgCredentialRevocations(
  c: AppContext,
  logger: Logger,
  orgId: string,
): Promise<OrgCredentialRevocation[]> {
  const page = await queryAuditLog(c.env.DB, logger, {
    orgId,
    action: "org.credential_revoked",
    limit: ORG_POLICY_CHANGES_SHOWN,
  });
  if (!page.success) return [];
  return page.data.entries.flatMap((entry): OrgCredentialRevocation[] => {
    const { name, userId, outcome } = entry.detail;
    const kind = asOrgCredentialKind(entry.detail.kind);
    if (
      entry.actorId === undefined ||
      kind === null ||
      typeof name !== "string" ||
      typeof userId !== "string" ||
      (outcome !== "revoked" && outcome !== "refused_for_org")
    ) {
      return [];
    }
    return [{ actorId: entry.actorId, ownerId: userId, kind, name, outcome, at: entry.createdAt }];
  });
}
