import type { FC } from "hono/jsx";
import { type ActorNames, NO_ACTOR_NAMES } from "../../storage/actor-names";
import type { EventRecord } from "../../storage/events";
import { ActorName } from "../components/actor-name";
import { ProjectHeader } from "../components/project-header";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

interface ActivityProps {
  project: {
    name: string;
    namespace: string;
    slug: string;
    visibility?: string;
  };
  canWrite?: boolean;
  events: EventRecord[];
  user?: { id: string; email: string; username: string } | null;
  /** Names for the events' user and agent ids; unresolved ids read as unknown. */
  actors?: ActorNames;
  /** Titles of the changes the events name, by change id. */
  changeTitles?: Record<string, string>;
  /** The org that owns the project, for a viewer who is in it: links its feed (SI-334). */
  org?: { slug: string; name: string };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** What an activity row says: words, an optional linked object, more words. */
export interface ActivityLine {
  lead: string;
  link?: { href: string; label: string };
  tail?: string;
}

/** Where a row's links point and what they're called. */
export interface ActivityContext {
  /** The project's path, for issue links ("/@acme/api"). */
  base?: string;
  /** Change titles by id; a change without one is shown by its id. */
  changeTitles?: Record<string, string>;
}

/**
 * The event types the feed puts in words, with what a filter for each is
 * called (SI-334). Anything else still renders, from its type, but can't be
 * filtered on.
 */
export const ACTIVITY_EVENT_TYPES: ReadonlyArray<{ type: string; label: string }> = [
  { type: "change.created", label: "Changes opened" },
  { type: "change.evaluated", label: "Gate results" },
  { type: "change.reviewed", label: "Reviews" },
  { type: "change.commented", label: "Comments on changes" },
  { type: "change.merged", label: "Merges" },
  { type: "change.rejected", label: "Rejections" },
  { type: "change.reverted", label: "Reverts" },
  { type: "issue.opened", label: "Issues opened" },
  { type: "issue.commented", label: "Comments on issues" },
  { type: "issue.closed", label: "Issues closed" },
  { type: "workspace.created", label: "Workspaces created" },
  { type: "project.created", label: "Projects created" },
  { type: "project.imported", label: "Projects imported" },
  { type: "sync.completed", label: "Syncs from upstream" },
  { type: "branch.resynced", label: "Break-glass resyncs" },
  { type: "mirror.diverged", label: "Push mirror diverged" },
  { type: "mirror.failed", label: "Push mirror failures" },
];

/** A count or a pull request number from a payload: a positive whole number, or nothing. */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function shortSha(sha: string | undefined): string | undefined {
  return sha ? sha.slice(0, 7) : undefined;
}

/**
 * One row of the feed, verb first, with the object it acted on as a link:
 * "Merged" [Fix the login redirect] "as abcdef1". A change reads by its title
 * when the page knows it, otherwise by its id.
 */
export function describeActivity(event: EventRecord, ctx: ActivityContext = {}): ActivityLine {
  const { payload } = event;
  const changeId = asString(payload.changeId);
  const workspace = asString(payload.workspace);
  const changeLink = changeId
    ? { href: `/changes/${changeId}`, label: ctx.changeTitles?.[changeId] ?? changeId }
    : undefined;
  const onChange = (lead: string, tail?: string): ActivityLine =>
    changeLink
      ? { lead, link: changeLink, ...(tail ? { tail } : {}) }
      : { lead: `${lead} a change`, ...(tail ? { tail } : {}) };
  const issueNumber = typeof payload.issueNumber === "number" ? payload.issueNumber : undefined;
  const issueLink = (label: string) =>
    issueNumber !== undefined && ctx.base
      ? { href: `${ctx.base}/issues/${issueNumber}`, label }
      : undefined;

  switch (event.type) {
    case "project.created":
      return { lead: "Created the project" };
    case "project.imported": {
      const source = asString(payload.sourceUrl);
      return {
        lead: source
          ? `Imported from ${source.replace(/^https?:\/\//, "")}`
          : "Imported the project",
      };
    }
    case "workspace.created":
      return { lead: workspace ? `Created workspace ${workspace}` : "Created a workspace" };
    case "change.created":
      return onChange("Opened", workspace ? `from workspace ${workspace}` : undefined);
    case "change.evaluated": {
      const score = typeof payload.score === "number" ? payload.score.toFixed(2) : undefined;
      return onChange(
        payload.passed === true ? "Gates passed on" : "Gates failed on",
        score ? `(score ${score})` : undefined,
      );
    }
    case "change.merged": {
      const sha = shortSha(asString(payload.commit));
      return onChange("Merged", sha ? `as ${sha}` : undefined);
    }
    case "change.promoted": {
      const pr = positiveInteger(payload.pullRequestNumber);
      return onChange("Promoted", `to GitHub${pr !== undefined ? ` as pull request #${pr}` : ""}`);
    }
    case "review.findings_posted": {
      const count = positiveInteger(payload.count);
      const pr = positiveInteger(payload.pullRequestNumber);
      return onChange(
        count !== undefined
          ? `Posted ${count} review finding${count === 1 ? "" : "s"} on`
          : "Posted review findings on",
        pr !== undefined ? `(pull request #${pr})` : undefined,
      );
    }
    case "change.rejected":
      return onChange("Rejected");
    case "change.reverted": {
      const sha = shortSha(asString(payload.revertCommit));
      return onChange("Reverted", `${sha ? `as ${sha} ` : ""}after a post-merge check failed`);
    }
    case "change.commented":
      return onChange("Commented on");
    case "change.reviewed":
      return onChange(
        payload.verdict === "approve"
          ? "Approved"
          : payload.verdict === "comment"
            ? "Commented on"
            : "Requested changes on",
      );
    case "sync.completed": {
      const sha = shortSha(asString(payload.commit));
      return { lead: "Synced from upstream", ...(sha ? { tail: `at ${sha}` } : {}) };
    }
    case "issue.opened": {
      const title = asString(payload.title);
      const label = `#${issueNumber ?? "?"}${title ? ` ${title}` : ""}`;
      const link = issueLink(label);
      return link ? { lead: "Opened issue", link } : { lead: `Opened issue ${label}` };
    }
    case "issue.commented": {
      const link = issueLink(`#${issueNumber ?? "?"}`);
      return link
        ? { lead: "Commented on issue", link }
        : { lead: `Commented on issue #${issueNumber ?? "?"}` };
    }
    case "issue.closed": {
      const by = changeId ? `with ${ctx.changeTitles?.[changeId] ?? changeId}` : undefined;
      const link = issueLink(`#${issueNumber ?? "?"}`);
      return link
        ? { lead: "Closed issue", link, ...(by ? { tail: by } : {}) }
        : { lead: `Closed issue #${issueNumber ?? "?"}`, ...(by ? { tail: by } : {}) };
    }
    case "mirror.diverged": {
      const repo = asString(payload.repo);
      return { lead: `Push mirror${repo ? ` to ${repo}` : ""} diverged, so pushing stopped` };
    }
    case "mirror.failed": {
      const repo = asString(payload.repo);
      return { lead: `Push mirror${repo ? ` to ${repo}` : ""} failed` };
    }
    case "branch.resynced": {
      const repo = asString(payload.repo);
      const branch = asString(payload.branch);
      const sha = shortSha(asString(payload.newSha));
      return {
        lead: `Resynced ${branch ?? "the default branch"}${repo ? ` from ${repo}` : ""}${
          sha ? ` to ${sha}` : ""
        } (break-glass, not evaluated)`,
      };
    }
    default: {
      const words = event.type.replace(/[._-]+/g, " ").trim();
      return { lead: words.charAt(0).toUpperCase() + words.slice(1) };
    }
  }
}

/** The row as plain text, for a title attribute or a test. */
export function describeEvent(event: EventRecord, ctx: ActivityContext = {}): string {
  const line = describeActivity(event, ctx);
  return [line.lead, line.link?.label, line.tail].filter(Boolean).join(" ");
}

/** A feed row: one event, or a run of identical system events folded together. */
interface ActivityRow {
  event: EventRecord;
  count: number;
  /** Every event in the row, newest first; one entry unless folded. */
  folded: EventRecord[];
}

/**
 * Whether two adjacent system events say the same thing. Syncs from upstream
 * fold even when their commits differ: SI-16 asks for "Synced from upstream ×4"
 * and the folded row keeps every commit in its tooltip. Anything else folds
 * only when its payload is identical, so a failure for mirror A next to one
 * for mirror B stays two rows.
 */
function sameSystemEvent(a: EventRecord, b: EventRecord): boolean {
  if (a.actorType !== "system" || b.actorType !== "system" || a.type !== b.type) return false;
  // A merged feed (the org's, SI-334) never folds two projects' events together.
  if (a.projectId !== b.projectId) return false;
  if (a.type === "sync.completed") return true;
  return JSON.stringify(a.payload) === JSON.stringify(b.payload);
}

/**
 * Folds consecutive identical system events into one row that keeps the newest
 * and a count: the same type acting on the same object (see sameSystemEvent).
 * People's and agents' events are never folded: each is someone doing
 * something.
 */
export function foldActivity(events: EventRecord[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const event of events) {
    const last = rows[rows.length - 1];
    if (last !== undefined && sameSystemEvent(last.event, event)) {
      last.count += 1;
      last.folded.push(event);
      continue;
    }
    rows.push({ event, count: 1, folded: [event] });
  }
  return rows;
}

/** The folded row's tooltip: how many, and each sync's commit where it has one. */
function foldTitle(folded: EventRecord[]): string {
  const shas = folded.flatMap((e) =>
    typeof e.payload.commit === "string" && e.payload.commit !== ""
      ? [e.payload.commit.slice(0, 7)]
      : [],
  );
  return `${folded.length} times in a row${shas.length > 0 ? `: ${shas.join(", ")}` : ""}`;
}

const Actor: FC<{ event: EventRecord; names: ActorNames }> = ({ event, names }) => {
  if (event.actorType === "system") {
    return <span class="activity-system">System</span>;
  }
  if (event.actorId === undefined) {
    // Attributed to a person or an agent whose id wasn't recorded: say so,
    // rather than crediting the system with it.
    return (
      <span class="activity-system">
        {event.actorType === "agent" ? "Unknown agent" : "Unknown user"}
      </span>
    );
  }
  return (
    <ActorName
      type={event.actorType === "agent" ? "agent" : "user"}
      id={event.actorId}
      names={names}
    />
  );
};

/** Where a feed row's project is, for a feed of several projects (SI-334). */
export interface ActivityProjectLink {
  name: string;
  href: string;
}

/**
 * The feed itself: one row per event or folded run, actor first. A page with
 * one project passes one context; a feed of several passes each event's own,
 * so its change and issue links point at its own project, and names the
 * project on each row.
 */
export const ActivityList: FC<{
  events: EventRecord[];
  actors: ActorNames;
  contextFor: (event: EventRecord) => ActivityContext;
  projectFor?: (event: EventRecord) => ActivityProjectLink | undefined;
}> = ({ events, actors, contextFor, projectFor }) => (
  <ul class="activity-list">
    {foldActivity(events).map(({ event, count, folded }) => {
      const line = describeActivity(event, contextFor(event));
      const project = projectFor?.(event);
      return (
        <li key={event.id} class="activity-item">
          <span class="activity-who">
            <Actor event={event} names={actors} />
          </span>
          <span class="activity-description">
            {project && (
              <>
                <a class="activity-project" href={project.href}>
                  {project.name}
                </a>
                <span class="activity-sep"> · </span>
              </>
            )}
            {line.lead}
            {line.link && (
              <>
                {" "}
                <a href={line.link.href}>{line.link.label}</a>
              </>
            )}
            {line.tail && ` ${line.tail}`}
            {count > 1 && (
              <span class="activity-count" title={foldTitle(folded)}>
                {" "}
                ×{count}
              </span>
            )}
          </span>
          <span class="activity-time">
            <Timestamp iso={event.createdAt} />
          </span>
        </li>
      );
    })}
  </ul>
);

export const ActivityPage: FC<ActivityProps> = ({
  project,
  events,
  canWrite,
  user,
  actors = NO_ACTOR_NAMES,
  changeTitles = {},
  org,
}) => {
  const ctx: ActivityContext = { base: `/${project.namespace}/${project.slug}`, changeTitles };
  return (
    <Layout title={`Activity · ${project.name}`} user={user}>
      <ProjectHeader project={project} active="activity" canWrite={canWrite ?? false} />

      {org && (
        <p class="activity-scope">
          <a href={`/orgs/${org.slug}/activity`}>Activity across {org.name}'s projects</a>
        </p>
      )}

      {events.length === 0 ? (
        <div class="empty-state">
          <p>No activity yet. Create a workspace or open a change to get started.</p>
        </div>
      ) : (
        <ActivityList events={events} actors={actors} contextFor={() => ctx} />
      )}
    </Layout>
  );
};
