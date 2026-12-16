import type { FC } from "hono/jsx";
import type { InviteEmailOutcome } from "../../routes/signup-invites";
import { formatDate } from "../format";
import { Layout } from "../layout";

/** One invite as the page lists it (SI-221). */
export interface AdminInviteRow {
  id: string;
  /** The email, or the GitHub login with its `@`. */
  invitee: string;
  note: string | null;
  /** Who added it: `@username`, "Admin API key", or "Unknown" for a removed account. */
  invitedBy: string;
  createdAt: string;
  acceptedAt: string | null;
  /** For an org's invite (SI-239) that admits no one any more: "Withdrawn" or "Expired". */
  closed?: string;
  /** An unused email invite, whose email can be sent again (SI-275). */
  resendable?: boolean;
}

export type AdminInvitesNotice =
  | { kind: "added"; invitee: string; emailed: InviteEmailOutcome }
  | { kind: "resent"; invitee: string; emailed: InviteEmailOutcome }
  | { kind: "withdrawn" }
  | { kind: "error"; message: string };

interface AdminInvitesPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  invites: AdminInviteRow[];
  /** Whether sign-up on this instance needs an invite right now. */
  inviteOnly: boolean;
  notice?: AdminInvitesNotice;
  /** What the add form held when it was refused, so it is not typed again. */
  form?: { invitee: string; note: string; notify: boolean };
  /** An unused invite to confirm withdrawing. */
  confirm?: AdminInviteRow;
}

/** What the add came to, including whether the person was emailed (SI-222). */
function addedText(invitee: string, emailed: InviteEmailOutcome): string {
  switch (emailed) {
    case "sent":
      return `Invited ${invitee} and emailed them the sign-up link.`;
    case "failed":
      return `Invited ${invitee}, but the email could not be sent. Tell them yourself.`;
    case "not_configured":
      return `Invited ${invitee}. This instance can't send email, so tell them yourself.`;
    default:
      return `Invited ${invitee}.`;
  }
}

/** What a resend came to (SI-275). */
function resentText(invitee: string, emailed: InviteEmailOutcome): string {
  switch (emailed) {
    case "sent":
      return `Emailed ${invitee} the sign-up link again.`;
    case "failed":
      return `The email to ${invitee} could not be sent. Tell them yourself.`;
    case "not_configured":
      return `This instance can't send email, so tell ${invitee} yourself.`;
    default:
      return `Nothing was sent to ${invitee}.`;
  }
}

const InviteTable: FC<{ invites: AdminInviteRow[] }> = ({ invites }) => (
  <div class="table-scroll">
    <table class="table table-stack">
      <thead>
        <tr>
          <th scope="col">Invitee</th>
          <th scope="col">Note</th>
          <th scope="col">Invited by</th>
          <th scope="col">Created</th>
          <th scope="col">Used</th>
          <th scope="col">
            <span class="visually-hidden">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {invites.map((invite) => (
          <tr key={invite.id}>
            <td class="cell-primary">{invite.invitee}</td>
            <td class="cell-block">{invite.note ?? ""}</td>
            <td data-label="Invited by">{invite.invitedBy}</td>
            <td data-label="Created">{formatDate(invite.createdAt)}</td>
            <td data-label={invite.acceptedAt === null && !invite.closed ? undefined : "Used"}>
              {invite.acceptedAt !== null
                ? formatDate(invite.acceptedAt)
                : (invite.closed ?? "Not used")}
            </td>
            <td class="cell-actions">
              {invite.acceptedAt === null && !invite.closed ? (
                <div class="settings-actions">
                  {invite.resendable === true && (
                    <form method="post" action={`/admin/invites/${invite.id}/resend`}>
                      <button type="submit" class="btn btn-small">
                        Resend
                      </button>
                    </form>
                  )}
                  <a
                    class="btn btn-small btn-danger"
                    href={`/admin/invites?withdraw=${invite.id}#withdraw`}
                  >
                    Withdraw
                  </a>
                </div>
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
 * `GET /admin/invites` — sign-up invites for the instance administrator
 * (SI-221). The same list, add, resend and withdraw as
 * `/api/admin/signup-invites`, without writing an HTTP call by hand.
 * Server-rendered with no script: withdrawing goes through a confirm card that
 * the list's link opens; resending is a one-button form on an unused email invite.
 */
export const AdminInvitesPage: FC<AdminInvitesPageProps> = ({
  user,
  invites,
  inviteOnly,
  notice,
  form,
  confirm,
}) => (
  <Layout title="Sign-up invites" user={user}>
    <div class="page-header">
      <h1>Sign-up invites</h1>
    </div>

    {notice !== undefined && (
      <div
        class={`card ${notice.kind === "error" ? "card-error" : "card-success"}`}
        role={notice.kind === "error" ? "alert" : "status"}
      >
        <p class="settings-help settings-notice">
          {notice.kind === "added"
            ? addedText(notice.invitee, notice.emailed)
            : notice.kind === "resent"
              ? resentText(notice.invitee, notice.emailed)
              : notice.kind === "withdrawn"
                ? "Invite withdrawn."
                : notice.message}
        </p>
      </div>
    )}

    {confirm !== undefined && (
      <div class="card danger-zone" id="withdraw">
        <h2>Withdraw the invite for {confirm.invitee}?</h2>
        <p>They will no longer be able to sign up with it. You can invite them again later.</p>
        <div class="settings-actions">
          <form method="post" action={`/admin/invites/${confirm.id}/withdraw`}>
            <button type="submit" class="btn btn-danger">
              Withdraw invite
            </button>
          </form>
          <a class="btn" href="/admin/invites">
            Cancel
          </a>
        </div>
      </div>
    )}

    <div class="card" id="add">
      <h2>Invite someone</h2>
      <p class="settings-help">
        {inviteOnly
          ? "Sign-up here needs an invite. An invite lets one account sign up with that email, or through GitHub with that login."
          : "Sign-up here is open to everyone right now, so invites are not checked. They take effect if invite-only sign-up is turned on."}
      </p>
      {/* `novalidate`: the server checks the value and re-renders with the reason. */}
      <form method="post" action="/admin/invites" class="settings-form" novalidate>
        <label>
          Email or GitHub login
          <input
            type="text"
            name="invitee"
            required
            maxlength={254}
            autocomplete="off"
            value={form?.invitee ?? ""}
          />
        </label>
        <label>
          Note <span class="text-muted">(optional)</span>
          <input type="text" name="note" maxlength={200} value={form?.note ?? ""} />
        </label>
        <label class="checkbox-label">
          <input type="checkbox" name="notify" checked={form?.notify ?? true} />
          Email them the sign-up link (email addresses only)
        </label>
        <button type="submit" class="btn btn-primary">
          Invite
        </button>
      </form>
    </div>

    <div class="card" id="invites">
      <h2>Invites</h2>
      {invites.length === 0 ? (
        <p class="settings-help">No invites yet.</p>
      ) : (
        <InviteTable invites={invites} />
      )}
    </div>
  </Layout>
);
