import type { FC } from "hono/jsx";
import { type ActorNames, NO_ACTOR_NAMES } from "../../storage/actor-names";
import type { EventRecord } from "../../storage/events";
import { ActorName } from "../components/actor-name";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";
import { ACTIVITY_EVENT_TYPES, type ActivityContext, ActivityList } from "./activity";

/** One of the org's projects the viewer can read, as the page names and links it. */
export interface OrgActivityProject {
  id: string;
  name: string;
  slug: string;
  /** The project's path, "/@acme/api". */
  path: string;
}

/** One set, change or removal of the org's default policy (SI-388), from the audit log. */
export interface OrgPolicyChange {
  change: "set" | "changed" | "removed";
  /** The org admin who made it. */
  actorId: string;
  at: string;
}

const POLICY_CHANGE_TEXT: Record<OrgPolicyChange["change"], string> = {
  set: "set the default policy",
  changed: "changed the default policy",
  removed: "removed the default policy",
};

/** One change to the org's maximum API token lifetime (SI-403), from the audit log. */
export interface OrgTokenLifetimeChange {
  /** The new limit in days, or null when it was turned off. */
  maxDays: number | null;
  /** The org admin who made it. */
  actorId: string;
  at: string;
}

/**
 * A change to the org's "Require SSO for verified domains" setting, or a
 * break-glass sign-in by its owner (SI-411), or one refused for want of a
 * second factor (SI-440), from the audit log.
 */
export interface OrgSsoChange {
  kind: "on" | "off" | "break_glass" | "break_glass_refused";
  /**
   * Who made the change, or the owner who signed in. Absent when Stratum
   * itself turned the requirement off (the connection had changed).
   */
  actorId?: string;
  at: string;
  /** Set when the requirement was turned off because the connection changed. */
  reason?: "connection_disabled" | "connection_deleted" | "domains_changed" | "connection_changed";
}

const SSO_CHANGE_TEXT: Record<OrgSsoChange["kind"], string> = {
  on: "required single sign-on for the verified domains",
  off: "stopped requiring single sign-on",
  break_glass: "signed in with an email link instead of single sign-on (break-glass)",
  break_glass_refused:
    "was refused an email-link sign-in instead of single sign-on (break-glass needs a passkey)",
};

const SSO_STOP_REASON_TEXT: Record<NonNullable<OrgSsoChange["reason"]>, string> = {
  connection_disabled: "by disabling the SSO connection",
  connection_deleted: "by deleting the SSO connection",
  domains_changed: "by changing the SSO connection's domains",
  connection_changed: "because the SSO connection changed after it was turned on",
};

/** An org admin's revocation of a member's credential (SI-439), from the audit log. */
export interface OrgCredentialRevocation {
  /** The org admin who revoked it. */
  actorId: string;
  /** Whose credential it was. */
  ownerId: string;
  kind: "api_token" | "agent" | "oauth_grant" | "legacy_key";
  name: string;
  outcome: "revoked" | "refused_for_org";
  at: string;
}

const CREDENTIAL_KIND_TEXT: Record<OrgCredentialRevocation["kind"], string> = {
  api_token: "API token",
  agent: "agent",
  oauth_grant: "connected app",
  legacy_key: "legacy key",
};

/** The feed's filters, already checked against the org's projects and the known types. */
export interface OrgActivityFilters {
  project?: string;
  type?: string;
}

interface OrgActivityPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string };
  /** The viewer is an admin of the org: the Members page is theirs to open. */
  isAdmin: boolean;
  /** The org's projects the viewer can read, by name. */
  projects: OrgActivityProject[];
  /** Event types offered as a filter: the push-mirror ones only to a writer of some project. */
  types: ReadonlyArray<{ type: string; label: string }>;
  filters: OrgActivityFilters;
  /** The page's events, newest first, each already as its project's viewer may see it. */
  events: EventRecord[];
  actors?: ActorNames;
  /** Change titles per project id, by change id. */
  changeTitles?: Record<string, Record<string, string>>;
  /** The `before` cursor of the next older page, when there is one. */
  older?: string;
  /** This page is not the newest. */
  paged: boolean;
  /** The latest changes to the org's default policy, newest first (SI-388). */
  policyChanges?: OrgPolicyChange[];
  /** The latest changes to the org's maximum API token lifetime, newest first (SI-403). */
  tokenLifetimeChanges?: OrgTokenLifetimeChange[];
  /** The latest single sign-on requirement changes and break-glass sign-ins (SI-411). */
  ssoChanges?: OrgSsoChange[];
  /** The latest credential revocations, newest first (SI-439). Admins only. */
  credentialRevocations?: OrgCredentialRevocation[];
}

/** The page's address with these filters and cursor, leaving out what is unset. */
export function orgActivityHref(
  orgSlug: string,
  filters: OrgActivityFilters,
  before?: string,
): string {
  const params = new URLSearchParams();
  if (filters.project !== undefined) params.set("project", filters.project);
  if (filters.type !== undefined) params.set("type", filters.type);
  if (before !== undefined) params.set("before", before);
  const query = params.toString();
  return `/orgs/${orgSlug}/activity${query ? `?${query}` : ""}`;
}

/**
 * `GET /orgs/:slug/activity` — one feed of what happened across an org's
 * projects (SI-334): changes, reviews, merges, issues and syncs, newest first,
 * each row naming its project. Only projects the viewer can read contribute,
 * each as the project's own Activity page would show it to them.
 * Server-rendered with no script: the filters are a plain GET form.
 */
export const OrgActivityPage: FC<OrgActivityPageProps> = ({
  user,
  org,
  isAdmin,
  projects,
  types,
  filters,
  events,
  actors = NO_ACTOR_NAMES,
  changeTitles = {},
  older,
  paged,
  policyChanges = [],
  tokenLifetimeChanges = [],
  ssoChanges = [],
  credentialRevocations = [],
}) => {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const contextFor = (event: EventRecord): ActivityContext => {
    const project = event.projectId !== undefined ? byId.get(event.projectId) : undefined;
    return project
      ? { base: project.path, changeTitles: changeTitles[project.id] ?? {} }
      : { changeTitles: {} };
  };
  const projectFor = (event: EventRecord) => {
    const project = event.projectId !== undefined ? byId.get(event.projectId) : undefined;
    return project ? { name: project.name, href: `${project.path}/activity` } : undefined;
  };
  const filtered = filters.project !== undefined || filters.type !== undefined;
  const projectName = projects.find((project) => project.slug === filters.project)?.name;
  const typeLabel = ACTIVITY_EVENT_TYPES.find((entry) => entry.type === filters.type)?.label;

  return (
    <Layout title={`Activity · ${org.name}`} user={user}>
      <div class="page-header">
        <h1>Activity in {org.name}</h1>
        {isAdmin && (
          <div class="page-header-actions">
            <a class="btn" href={`/orgs/${org.slug}/members`}>
              Members
            </a>
            <a class="btn" href={`/orgs/${org.slug}/settings`}>
              Settings
            </a>
          </div>
        )}
      </div>

      {policyChanges.length > 0 && (
        <div class="card" id="default-policy-changes">
          <h2>Default policy</h2>
          <ul class="org-policy-changes">
            {policyChanges.map((entry) => (
              <li key={`${entry.at}-${entry.actorId}`}>
                <ActorName type="user" id={entry.actorId} names={actors} />{" "}
                {POLICY_CHANGE_TEXT[entry.change]} <Timestamp iso={entry.at} />
              </li>
            ))}
          </ul>
          {isAdmin && (
            <p class="settings-help">
              <a href={`/orgs/${org.slug}/settings#default-policy`}>See the default policy</a>
            </p>
          )}
        </div>
      )}

      {tokenLifetimeChanges.length > 0 && (
        <div class="card" id="token-lifetime-changes">
          <h2>Maximum API token lifetime</h2>
          <ul class="org-policy-changes">
            {tokenLifetimeChanges.map((entry) => (
              <li key={`${entry.at}-${entry.actorId}`}>
                <ActorName type="user" id={entry.actorId} names={actors} />{" "}
                {entry.maxDays === null
                  ? "turned off the maximum API token lifetime"
                  : `set the maximum API token lifetime to ${entry.maxDays} days`}{" "}
                <Timestamp iso={entry.at} />
              </li>
            ))}
          </ul>
          {isAdmin && (
            <p class="settings-help">
              <a href={`/orgs/${org.slug}/settings#token-lifetime`}>See the security settings</a>
            </p>
          )}
        </div>
      )}

      {ssoChanges.length > 0 && (
        <div class="card" id="sso-required-changes">
          <h2>Single sign-on</h2>
          <ul class="org-policy-changes">
            {ssoChanges.map((entry) => (
              <li key={`${entry.at}-${entry.actorId ?? "stratum"}-${entry.kind}`}>
                {entry.actorId !== undefined ? (
                  <ActorName type="user" id={entry.actorId} names={actors} />
                ) : (
                  "Stratum"
                )}{" "}
                {SSO_CHANGE_TEXT[entry.kind]}
                {entry.reason !== undefined ? ` ${SSO_STOP_REASON_TEXT[entry.reason]}` : ""}{" "}
                <Timestamp iso={entry.at} />
              </li>
            ))}
          </ul>
          {isAdmin && (
            <p class="settings-help">
              <a href={`/orgs/${org.slug}/settings#sso-required`}>See the security settings</a>
            </p>
          )}
        </div>
      )}

      {credentialRevocations.length > 0 && (
        <div class="card" id="credential-revocations">
          <h2>Revoked credentials</h2>
          <ul class="org-policy-changes">
            {credentialRevocations.map((entry) => (
              <li key={`${entry.at}-${entry.actorId}-${entry.name}`}>
                <ActorName type="user" id={entry.actorId} names={actors} />{" "}
                {entry.outcome === "revoked" ? "revoked" : "stopped"}{" "}
                <ActorName type="user" id={entry.ownerId} names={actors} />
                's {CREDENTIAL_KIND_TEXT[entry.kind]} "{entry.name}"
                {entry.outcome === "revoked" ? "" : ` from reaching ${org.name}'s projects`}{" "}
                <Timestamp iso={entry.at} />
              </li>
            ))}
          </ul>
          {isAdmin && (
            <p class="settings-help">
              <a href={`/orgs/${org.slug}/settings#credentials`}>See the credentials</a>
            </p>
          )}
        </div>
      )}

      {projects.length === 0 ? (
        <div class="empty-state">
          <p>No activity yet. {org.name} has no projects you can read.</p>
          <p class="empty-state-hint">
            <a href="/new">Import a repository</a>
          </p>
        </div>
      ) : (
        <>
          <form class="activity-filters" method="get" action={`/orgs/${org.slug}/activity`}>
            <label>
              Project
              <select name="project">
                <option value="" selected={filters.project === undefined}>
                  All projects
                </option>
                {projects.map((project) => (
                  <option
                    key={project.id}
                    value={project.slug}
                    selected={project.slug === filters.project}
                  >
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Event
              <select name="type">
                <option value="" selected={filters.type === undefined}>
                  All events
                </option>
                {types.map((entry) => (
                  <option
                    key={entry.type}
                    value={entry.type}
                    selected={entry.type === filters.type}
                  >
                    {entry.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" class="btn btn-secondary">
              Apply
            </button>
          </form>

          {filtered && (
            <p class="activity-filtered">
              Showing {typeLabel !== undefined ? typeLabel.toLowerCase() : "all events"}
              {projectName !== undefined ? ` in ${projectName}` : ""}.{" "}
              <a href={orgActivityHref(org.slug, {})}>Clear filters</a>
            </p>
          )}

          {events.length === 0 ? (
            <div class="empty-state">
              <p>
                {filtered
                  ? "No activity matches these filters."
                  : paged
                    ? "No older activity."
                    : "No activity yet. Open a change or an issue in one of the projects to see it here."}
              </p>
            </div>
          ) : (
            <ActivityList
              events={events}
              actors={actors}
              contextFor={contextFor}
              projectFor={projectFor}
            />
          )}

          {(paged || older !== undefined) && (
            <nav class="activity-pages" aria-label="Pages">
              {paged && (
                <a class="btn btn-secondary" href={orgActivityHref(org.slug, filters)}>
                  Newest
                </a>
              )}
              {older !== undefined && (
                <a class="btn btn-secondary" href={orgActivityHref(org.slug, filters, older)}>
                  Older
                </a>
              )}
            </nav>
          )}
        </>
      )}
    </Layout>
  );
};
