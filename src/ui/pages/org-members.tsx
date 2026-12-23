import type { FC } from "hono/jsx";
import { formatDate } from "../format";
import { Layout } from "../layout";

/**
 * What the Member role allows, said on the members and invites pages (SI-281):
 * an invited teammate who joins as Member can only read until a team gives
 * them write.
 */
export const MEMBER_ROLE_HELP =
  "A Member can read every project. Add them to a team with write permission to let them, and their agents, make changes.";

/** One of the org's members as the page lists it (SI-247). */
export interface OrgMemberRow {
  userId: string;
  username: string;
  role: "member" | "admin";
  joinedAt: string;
}

/** One of the org's teams as the page lists it (SI-281). */
export interface OrgTeamRow {
  id: string;
  name: string;
  permissions: "read" | "write" | "admin";
  members: Array<{ userId: string; username: string }>;
}

/**
 * A webhook on one of the org's projects whose creator is no longer an active
 * member (SI-428): `former` when they are out of the org, `deactivated` when
 * SCIM disabled their account and they keep their place.
 */
export interface OrgFormerMemberWebhookRow {
  id: string;
  /** The project's path, `@acme/app`. */
  project: string;
  url: string;
  /** The creator's username, or null when no account has that id any more. */
  creator: string | null;
  creatorState: "former" | "deactivated";
  state: "active" | "paused" | "disabled";
}

/** A webhook's state in the words and badge the project's webhooks page uses. */
const WEBHOOK_STATE: Record<OrgFormerMemberWebhookRow["state"], { label: string; badge: string }> =
  {
    active: { label: "Active", badge: "badge-merged" },
    paused: { label: "Paused after repeated failures", badge: "badge-warning" },
    disabled: { label: "Disabled", badge: "badge-rejected" },
  };

export type OrgMembersNotice =
  | { kind: "changed"; username: string; role: "member" | "admin" }
  | { kind: "added"; username: string; role: "member" | "admin" }
  | { kind: "team_created"; team: string }
  | { kind: "team_member_added"; team: string; username: string }
  | { kind: "team_member_removed"; team: string; username: string }
  | { kind: "team_deleted" }
  | { kind: "error"; message: string };

/** What a team's permission lets its members do, in the page's words. */
export const TEAM_PERMISSION_LABEL: Record<OrgTeamRow["permissions"], string> = {
  read: "Read",
  write: "Write",
  admin: "Admin",
};

interface OrgMembersPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string; ownerId: string };
  members: OrgMemberRow[];
  teams: OrgTeamRow[];
  /** Webhooks created by people who are no longer active members (SI-428). */
  formerMemberWebhooks?: OrgFormerMemberWebhookRow[];
  notice?: OrgMembersNotice;
  /** What the admin typed, kept when an add is refused (SI-240). */
  form?: { username: string; role: "member" | "admin" };
}

function noticeText(notice: OrgMembersNotice): string {
  if (notice.kind === "error") return notice.message;
  if (notice.kind === "team_created") return `Team ${notice.team} created.`;
  if (notice.kind === "team_member_added") return `@${notice.username} is now in ${notice.team}.`;
  if (notice.kind === "team_member_removed") {
    return `@${notice.username} is no longer in ${notice.team}.`;
  }
  if (notice.kind === "team_deleted") return "Team deleted.";
  if (notice.kind === "added") {
    return `@${notice.username} joined as ${notice.role === "admin" ? "an admin" : "a member"}.`;
  }
  return `@${notice.username} is now ${notice.role === "admin" ? "an admin" : "a member"}.`;
}

/**
 * `GET /orgs/:slug/members` — an org admin sees who is in the org and changes
 * a member's role between member and admin (SI-247). The last admin can't be
 * made a member: someone else has to be made an admin first. Nor can the owner,
 * by anyone but themselves. Server-rendered
 * with no script: each row's role is its own small form.
 */
export const OrgMembersPage: FC<OrgMembersPageProps> = ({
  user,
  org,
  members,
  teams,
  formerMemberWebhooks = [],
  notice,
  form,
}) => {
  const admins = members.filter((member) => member.role === "admin").length;
  return (
    <Layout title={`Members · ${org.name}`} user={user}>
      <div class="page-header">
        <h1>Members of {org.name}</h1>
        <div class="page-header-actions">
          <a class="btn" href={`/orgs/${org.slug}/activity`}>
            Activity
          </a>
          <a class="btn" href={`/orgs/${org.slug}/invites`}>
            Invites
          </a>
          <a class="btn" href={`/orgs/${org.slug}/settings`}>
            Settings
          </a>
        </div>
      </div>

      {notice !== undefined && (
        <div
          class={`card ${notice.kind === "error" ? "card-error" : "card-success"}`}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          <p class="settings-help settings-notice">{noticeText(notice)}</p>
        </div>
      )}

      <div class="card" id="add-member">
        <h2>Add a member</h2>
        <p class="settings-help">
          Add someone who already has a Stratum account by their username. They join at once. To
          bring in someone without an account, <a href={`/orgs/${org.slug}/invites`}>invite them</a>{" "}
          by email.
        </p>
        <form method="post" action={`/orgs/${org.slug}/members/add`} class="settings-form">
          <label>
            Username
            <input
              type="text"
              name="username"
              required
              maxlength={100}
              autocomplete="off"
              placeholder="@sam"
              value={form?.username ?? ""}
            />
          </label>
          <label>
            Role
            <select name="role">
              <option value="member" selected={form?.role !== "admin"}>
                Member
              </option>
              <option value="admin" selected={form?.role === "admin"}>
                Admin
              </option>
            </select>
          </label>
          <button type="submit" class="btn">
            Add member
          </button>
        </form>
      </div>

      <div class="card" id="members">
        <h2>Members</h2>
        <p class="settings-help">
          Admins can invite and remove people and change roles. An organization always keeps at
          least one admin.
        </p>
        <p class="settings-help">{MEMBER_ROLE_HELP}</p>
        <div class="table-scroll">
          <table class="table table-stack">
            <thead>
              <tr>
                <th scope="col">Member</th>
                <th scope="col">Joined</th>
                <th scope="col">Role</th>
              </tr>
            </thead>
            <tbody>
              {members.map((member) => {
                const lastAdmin = member.role === "admin" && admins <= 1;
                // Only the owner can make themselves a member.
                const ownerLocked =
                  member.role === "admin" &&
                  member.userId === org.ownerId &&
                  member.userId !== user.id;
                return (
                  <tr key={member.userId}>
                    <td class="cell-primary">
                      @{member.username}
                      {member.userId === org.ownerId && <span class="badge">Owner</span>}
                      {member.userId === user.id && <span class="text-muted"> (you)</span>}
                    </td>
                    <td data-label="Joined">{formatDate(member.joinedAt)}</td>
                    <td data-label="Role">
                      {lastAdmin ? (
                        <span title="Make someone else an admin first">Admin (last admin)</span>
                      ) : ownerLocked ? (
                        <span title="Only the owner can change their own role">Admin</span>
                      ) : (
                        <form
                          method="post"
                          action={`/orgs/${org.slug}/members/${member.userId}/role`}
                          class="role-form"
                        >
                          <label>
                            <span class="visually-hidden">Role for @{member.username}</span>
                            <select name="role">
                              <option value="member" selected={member.role === "member"}>
                                Member
                              </option>
                              <option value="admin" selected={member.role === "admin"}>
                                Admin
                              </option>
                            </select>
                          </label>
                          <button type="submit" class="btn btn-small">
                            Save
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {formerMemberWebhooks.length > 0 && (
        <div class="card" id="former-member-webhooks">
          <h2>Webhooks from former members</h2>
          <p class="settings-help">
            These webhooks were created by people who are no longer in {org.name}, or whose account
            is deactivated. A webhook belongs to its project, so it keeps delivering until someone
            with write on the project disables or deletes it there.
          </p>
          <div class="table-scroll">
            <table class="table table-stack">
              <thead>
                <tr>
                  <th scope="col">Webhook</th>
                  <th scope="col">Project</th>
                  <th scope="col">Created by</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {formerMemberWebhooks.map((row) => (
                  <tr key={row.id}>
                    <td class="cell-primary">
                      <code class="webhook-url">{row.url}</code>
                    </td>
                    <td data-label="Project">
                      <a href={`/${row.project}/webhooks`}>{row.project}</a>
                    </td>
                    <td data-label="Created by">
                      {row.creator === null ? "A deleted account" : `@${row.creator}`}
                      <span class="text-muted">
                        {row.creatorState === "deactivated"
                          ? " (deactivated)"
                          : " (no longer a member)"}
                      </span>
                    </td>
                    <td>
                      <span class={`badge ${WEBHOOK_STATE[row.state].badge}`}>
                        {WEBHOOK_STATE[row.state].label}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div class="card" id="teams">
        <h2>Teams</h2>
        <p class="settings-help">
          A team gives its members more than reading. Write lets them, and their agents, open
          workspaces, commit and open changes in every project of {org.name}. Admin works the same
          as Write for projects.
        </p>
        {teams.length === 0 ? (
          <p class="settings-help">No teams yet.</p>
        ) : (
          teams.map((team) => {
            const outside = members.filter(
              (member) => !team.members.some((m) => m.userId === member.userId),
            );
            return (
              <section class="team" key={team.id} aria-label={`Team ${team.name}`}>
                <h3>
                  {team.name} <span class="badge">{TEAM_PERMISSION_LABEL[team.permissions]}</span>
                </h3>
                {team.members.length === 0 ? (
                  <p class="settings-help">No one in this team yet.</p>
                ) : (
                  <ul class="team-members">
                    {team.members.map((member) => (
                      <li key={member.userId}>
                        @{member.username}{" "}
                        <form
                          method="post"
                          action={`/orgs/${org.slug}/teams/${team.id}/members/${member.userId}/remove`}
                          class="inline-form"
                        >
                          <button type="submit" class="btn btn-small">
                            <span>Remove</span>
                            <span class="visually-hidden">
                              {" "}
                              @{member.username} from {team.name}
                            </span>
                          </button>
                        </form>
                      </li>
                    ))}
                  </ul>
                )}
                <div class="team-actions">
                  {outside.length > 0 && (
                    <form
                      method="post"
                      action={`/orgs/${org.slug}/teams/${team.id}/members`}
                      class="role-form"
                    >
                      <label>
                        <span class="visually-hidden">Add to {team.name}</span>
                        <select name="userId">
                          {outside.map((member) => (
                            <option key={member.userId} value={member.userId}>
                              @{member.username}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button type="submit" class="btn btn-small">
                        Add to team
                      </button>
                    </form>
                  )}
                  <form
                    method="post"
                    action={`/orgs/${org.slug}/teams/${team.id}/delete`}
                    class="inline-form"
                  >
                    <button type="submit" class="btn btn-small btn-danger">
                      <span>Delete team</span>
                      <span class="visually-hidden"> {team.name}</span>
                    </button>
                  </form>
                </div>
              </section>
            );
          })
        )}
        <h3>Create a team</h3>
        <form method="post" action={`/orgs/${org.slug}/teams`} class="settings-form">
          <label>
            Name
            <input type="text" name="name" required maxlength={64} autocomplete="off" />
          </label>
          <label>
            Permission
            <select name="permissions">
              <option value="read">Read</option>
              <option value="write" selected>
                Write
              </option>
              <option value="admin">Admin</option>
            </select>
          </label>
          <button type="submit" class="btn">
            Create team
          </button>
        </form>
      </div>
    </Layout>
  );
};
