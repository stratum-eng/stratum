import type { FC } from "hono/jsx";
import { formatDate } from "../format";
import { Layout } from "../layout";

/** One of the org's members as the page lists it (SI-247). */
export interface OrgMemberRow {
  userId: string;
  username: string;
  role: "member" | "admin";
  joinedAt: string;
}

export type OrgMembersNotice =
  | { kind: "changed"; username: string; role: "member" | "admin" }
  | { kind: "added"; username: string; role: "member" | "admin" }
  | { kind: "error"; message: string };

interface OrgMembersPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string; ownerId: string };
  members: OrgMemberRow[];
  notice?: OrgMembersNotice;
  /** What the admin typed, kept when an add is refused (SI-240). */
  form?: { username: string; role: "member" | "admin" };
}

function noticeText(notice: OrgMembersNotice): string {
  if (notice.kind === "error") return notice.message;
  if (notice.kind === "added") {
    return `@${notice.username} joined as ${notice.role === "admin" ? "an admin" : "a member"}.`;
  }
  return `@${notice.username} is now ${notice.role === "admin" ? "an admin" : "a member"}.`;
}

/**
 * `GET /orgs/:slug/members` — an org admin sees who is in the org and changes
 * a member's role between member and admin (SI-247). The last admin can't be
 * made a member: someone else has to be made an admin first. Server-rendered
 * with no script: each row's role is its own small form.
 */
export const OrgMembersPage: FC<OrgMembersPageProps> = ({ user, org, members, notice, form }) => {
  const admins = members.filter((member) => member.role === "admin").length;
  return (
    <Layout title={`Members · ${org.name}`} user={user}>
      <div class="page-header">
        <h1>Members of {org.name}</h1>
        <a class="btn" href={`/orgs/${org.slug}/invites`}>
          Invites
        </a>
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
    </Layout>
  );
};
