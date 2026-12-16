import type { FC } from "hono/jsx";
import type { OrgInviteRole, OrgInviteState } from "../../storage/org-invites";
import { formatDate } from "../format";
import { Layout } from "../layout";
import { MEMBER_ROLE_HELP } from "./org-members";

/** One of the org's invites as the page lists it (SI-244). */
export interface OrgInviteRow {
  id: string;
  /** Who it's for: the email, or `@login` for a GitHub invite (SI-250). */
  invitee: string;
  /** A GitHub invite: nothing was emailed, so there is nothing to resend. */
  github: boolean;
  role: OrgInviteRole;
  state: OrgInviteState;
  /** Who sent it: `@username`, or "Unknown" for a removed account. */
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  /** Expired unused and never withdrawn, so Renew can reopen it (SI-248). */
  renewable: boolean;
}

export type OrgInvitesNotice =
  | { kind: "invited"; email: string; emailed: "queued" | "not_configured" }
  | { kind: "invited_github"; login: string; signupUrl: string }
  | { kind: "withdrawn" }
  | { kind: "resent" }
  | { kind: "renewed" }
  | { kind: "renewed_github" }
  | { kind: "error"; message: string };

interface OrgInvitesPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string };
  invites: OrgInviteRow[];
  /** The most invites the org may hold open, from `ORG_INVITE_LIMIT`. */
  limit: number;
  /** How many count against it now: open ones, and ones withdrawn in the last day. */
  counted: number;
  /** False while sign-up is invite-only and the org's owner didn't come in by invite. */
  canInvite: boolean;
  notice?: OrgInvitesNotice;
  /** What the form held when it was refused, so it is not typed again. */
  form?: { invitee: string; role: OrgInviteRole };
  /** An open invite to confirm withdrawing. */
  confirm?: OrgInviteRow;
}

const STATE_LABELS: Record<OrgInviteState, string> = {
  open: "Open",
  expired: "Expired",
  accepted: "Used",
  withdrawn: "Withdrawn",
};

function invitedText(email: string, emailed: "queued" | "not_configured"): string {
  return emailed === "queued"
    ? `Invited ${email}. We're emailing them how to join; if it doesn't arrive, tell them yourself.`
    : `Invited ${email}. This instance can't send email, so tell them yourself.`;
}

const InviteTable: FC<{ slug: string; invites: OrgInviteRow[] }> = ({ slug, invites }) => (
  <div class="table-scroll">
    <table class="table table-stack">
      <thead>
        <tr>
          <th scope="col">Invitee</th>
          <th scope="col">Role</th>
          <th scope="col">State</th>
          <th scope="col">Sent by</th>
          <th scope="col">Expires</th>
          <th scope="col">
            <span class="visually-hidden">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {invites.map((invite) => (
          <tr key={invite.id}>
            <td class="cell-primary">
              {invite.invitee}
              {invite.github && <span class="text-muted"> on GitHub</span>}
            </td>
            <td data-label="Role">{invite.role}</td>
            <td data-label="State">
              {STATE_LABELS[invite.state]}
              {invite.state === "accepted" && invite.acceptedAt !== null
                ? ` ${formatDate(invite.acceptedAt)}`
                : ""}
            </td>
            <td data-label="Sent by">{invite.invitedBy}</td>
            <td data-label="Expires">{formatDate(invite.expiresAt)}</td>
            <td class="cell-actions">
              {invite.state === "open" ? (
                <div class="settings-actions">
                  {!invite.github && (
                    <form method="post" action={`/orgs/${slug}/invites/${invite.id}/resend`}>
                      <button type="submit" class="btn btn-small">
                        Resend
                      </button>
                    </form>
                  )}
                  <a
                    class="btn btn-small btn-danger"
                    href={`/orgs/${slug}/invites?withdraw=${invite.id}#withdraw`}
                  >
                    Withdraw
                  </a>
                </div>
              ) : invite.renewable ? (
                <form method="post" action={`/orgs/${slug}/invites/${invite.id}/renew`}>
                  <button type="submit" class="btn btn-small">
                    Renew
                  </button>
                </form>
              ) : (
                "—"
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

/**
 * `GET /orgs/:slug/invites` — an org admin invites teammates, sees where each
 * invite stands and withdraws open ones (SI-244). The same as
 * `/api/orgs/:slug/invites`, without an agent or an HTTP call. Server-rendered
 * with no script: withdrawing goes through a confirm card the list opens.
 */
export const OrgInvitesPage: FC<OrgInvitesPageProps> = ({
  user,
  org,
  invites,
  limit,
  counted,
  canInvite,
  notice,
  form,
  confirm,
}) => (
  <Layout title={`Invites · ${org.name}`} user={user}>
    <div class="page-header">
      <h1>Invites to {org.name}</h1>
    </div>

    {notice !== undefined && (
      <div
        class={`card ${notice.kind === "error" ? "card-error" : "card-success"}`}
        role={notice.kind === "error" ? "alert" : "status"}
      >
        <p class="settings-help settings-notice">
          {notice.kind === "invited" ? (
            invitedText(notice.email, notice.emailed)
          ) : notice.kind === "invited_github" ? (
            <>
              Invited @{notice.login} on GitHub. No email goes out for a GitHub invite, so send them
              the sign-up link, <span class="mono">{notice.signupUrl}</span>, and ask them to
              continue with GitHub.
            </>
          ) : notice.kind === "withdrawn" ? (
            "Invite withdrawn."
          ) : notice.kind === "resent" ? (
            "Invite email sent again."
          ) : notice.kind === "renewed" ? (
            "Invite renewed for 14 days, and its email sent again."
          ) : notice.kind === "renewed_github" ? (
            "Invite renewed for 14 days. No email goes out for a GitHub invite."
          ) : (
            notice.message
          )}
        </p>
      </div>
    )}

    {confirm !== undefined && (
      <div class="card danger-zone" id="withdraw">
        <h2>Withdraw the invite for {confirm.invitee}?</h2>
        <p>
          It will no longer let them join. It still counts toward the org's open invites for a day.
        </p>
        <div class="settings-actions">
          <form method="post" action={`/orgs/${org.slug}/invites/${confirm.id}/withdraw`}>
            <button type="submit" class="btn btn-danger">
              Withdraw invite
            </button>
          </form>
          <a class="btn" href={`/orgs/${org.slug}/invites`}>
            Cancel
          </a>
        </div>
      </div>
    )}

    <div class="card" id="invite">
      <h2>Invite a teammate</h2>
      {canInvite ? (
        <>
          <p class="settings-help">
            Invite by email, or by GitHub username for someone who signs in with GitHub. Someone
            without an account signs up with the invited email or GitHub account and joins{" "}
            {org.name}. Someone with an account joins once they accept. An invite works for 14 days.{" "}
            {counted} of {limit} open invites used.
          </p>
          <p class="settings-help">{MEMBER_ROLE_HELP}</p>
          {/* `novalidate`: the server checks the value and re-renders with the reason. */}
          <form method="post" action={`/orgs/${org.slug}/invites`} class="settings-form" novalidate>
            <label>
              Email or GitHub username
              <input
                type="text"
                name="email"
                required
                maxlength={254}
                autocomplete="off"
                spellcheck={false}
                value={form?.invitee ?? ""}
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
            <button type="submit" class="btn btn-primary" disabled={counted >= limit}>
              Invite
            </button>
          </form>
        </>
      ) : (
        <p class="settings-help">
          This organization can't send invites yet: its owner joined before invites. Ask the Stratum
          team to invite your teammates.
        </p>
      )}
    </div>

    <div class="card" id="invites">
      <h2>Invites</h2>
      {invites.length === 0 ? (
        <p class="settings-help">No invites yet.</p>
      ) : (
        <InviteTable slug={org.slug} invites={invites} />
      )}
    </div>
  </Layout>
);
