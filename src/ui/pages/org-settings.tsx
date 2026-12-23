import type { FC } from "hono/jsx";
import { POLICY_DOCS_URL, STARTER_POLICY } from "../../evaluation/policy-notice";
import { AbsoluteTime, Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

/** The org's default policy as the page shows it to an admin. */
export interface OrgDefaultPolicyView {
  content: string;
  /** The setter's username, without the "@"; absent when the account is gone. */
  setByUsername?: string;
  setAt: string;
}

/** The org's maximum API token lifetime (SI-403) as the page shows it to an admin. */
export interface OrgTokenLifetimeView {
  /** The limit in days, or null when it is off. */
  maxDays: number | null;
  /** Live tokens the limit refuses; absent when off or when the count failed. */
  impact?: { apiTokens: number; members: number; truncated?: true };
}

/** "Require SSO for verified domains" (SI-411) as the page shows it to an admin. */
export interface OrgSsoRequiredView {
  /** Whether the org requires SSO now. */
  required: boolean;
  /** The org's OIDC connection: the setting can be turned on only when it is active. */
  connection: "none" | "unverified" | "disabled" | "active";
  /**
   * Whether the org's owner has a passkey (SI-440): the setting can be turned
   * on only then, because break-glass asks for it. Absent when unreadable.
   */
  ownerHasSecondFactor?: boolean;
  /**
   * Credentials of members the verified domains cover that still reach the
   * org (SI-440), by kind, never by name. Absent without an active connection
   * or when they can't be counted.
   */
  credentialImpact?: {
    apiTokens: number;
    agents: number;
    oauthGrants: number;
    legacyKeys: number;
    truncated?: true;
  };
}

/** One credential that can reach the org's projects (SI-439), as the page lists it. */
export interface OrgCredentialView {
  kind: "api_token" | "agent" | "oauth_grant" | "legacy_key";
  id: string;
  ownerUsername: string;
  name: string;
  scope: "read" | "read_write";
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  /** "org": limited to the org, revoking deletes it; "wider": revoking refuses it here only. */
  reach: "org" | "wider";
  /** The org already refuses it on its projects. */
  refusedForOrg: boolean;
  /** Whether the viewer may revoke it: not the owner's own, unless they are the owner (SI-443). */
  revocable: boolean;
  /** An OAuth connection that acts as one of its owner's agents: the agent's name. */
  actsAsAgent?: string;
}

/** The credentials list, or "unavailable" when it can't be read. */
export type OrgCredentialsListView =
  { credentials: OrgCredentialView[]; truncated?: true } | "unavailable";

/** What a save or a removal did, as the redirect's closed vocabulary names it. */
export type OrgSettingsNotice =
  | { kind: "saved"; change: "set" | "changed" | "unchanged" | "removed" }
  | { kind: "credential"; outcome: "revoked" | "refused_for_org" | "unchanged" }
  | { kind: "lifetime"; change: "changed" | "unchanged" }
  | { kind: "sso"; change: "on" | "off" | "unchanged"; credentials?: SsoCredentialsOutcome }
  | { kind: "sso_credentials"; outcome: SsoCredentialsOutcome }
  | { kind: "error"; message: string };

/**
 * What revoking the covered members' credentials did (SI-440): all of them,
 * some left, or all but the owner's own, which only the owner may revoke (SI-443).
 */
export type SsoCredentialsOutcome = "revoked" | "partial" | "owner_only" | "none";

const SSO_CREDENTIALS_TEXT: Record<SsoCredentialsOutcome, string> = {
  revoked:
    "The credentials that members on the verified domains made before were revoked, and each owner was emailed once. Org-limited API tokens no longer work anywhere; the others no longer reach this organization's projects.",
  partial:
    "Some of the credentials that members on the verified domains made before were revoked, and their owners emailed; the rest are counted below. Revoke them again to finish.",
  owner_only:
    "The credentials that members on the verified domains made before were revoked, and each owner was emailed once, except the organization owner's own: only the owner can revoke those, and they are still counted below.",
  none: "There were no credentials to revoke.",
};

function ssoCredentialsCountText(
  impact: NonNullable<OrgSsoRequiredView["credentialImpact"]>,
): string {
  return `${plural(impact.apiTokens, "API token", "API tokens")}, ${plural(impact.agents, "agent", "agents")}, ${plural(impact.oauthGrants, "connected app", "connected apps")} and ${plural(impact.legacyKeys, "legacy API key", "legacy API keys")}${impact.truncated ? " (at least)" : ""}`;
}

const SSO_SAVED_TEXT: Record<"on" | "off" | "unchanged", string> = {
  on: "Single sign-on is now required for the organization's verified email domains. Other sign-ins for those addresses are refused, and their browser sessions end the next time they are used.",
  off: "Single sign-on is no longer required. Members can sign in their usual way again.",
  unchanged: "Nothing to change: that is the setting already.",
};

const SSO_CONNECTION_TEXT: Record<OrgSsoRequiredView["connection"], string> = {
  none: "The organization has no single sign-on connection yet. Set one up and verify its email domains before requiring it.",
  unverified:
    "The single sign-on connection's email domains are not verified yet. Verify them and enable the connection before requiring it.",
  disabled: "The single sign-on connection is disabled. Enable it before requiring it.",
  active: "",
};

const CREDENTIAL_KIND_TEXT: Record<OrgCredentialView["kind"], string> = {
  api_token: "API token",
  agent: "Agent",
  oauth_grant: "Connected app",
  legacy_key: "Legacy key",
};

function credentialNoticeText(
  outcome: "revoked" | "refused_for_org" | "unchanged",
  orgName: string,
): string {
  if (outcome === "revoked") {
    return "Credential revoked. It was limited to this organization, so it no longer works anywhere. Its owner has been emailed.";
  }
  if (outcome === "refused_for_org") {
    return `Credential refused on ${orgName}'s projects. It is not deleted: it keeps working on its owner's personal projects and other organizations. Its owner has been emailed.`;
  }
  return `Nothing to change: ${orgName} already refuses that credential.`;
}

const LIFETIME_SAVED_TEXT: Record<"changed" | "unchanged", string> = {
  changed: "Maximum API token lifetime saved. It applies to every request from now on.",
  unchanged: "Nothing to change: that is the maximum API token lifetime already.",
};

/** The choices offered, in order. "off" is no limit. */
const LIFETIME_OPTIONS: ReadonlyArray<{ value: string; label: string; days: number | null }> = [
  { value: "off", label: "Off (no limit)", days: null },
  { value: "30", label: "30 days", days: 30 },
  { value: "90", label: "90 days", days: 90 },
  { value: "365", label: "365 days", days: 365 },
];

function totalOf(counts: {
  apiTokens: number;
  agents: number;
  oauthGrants: number;
  legacyKeys: number;
}): number {
  return counts.apiTokens + counts.agents + counts.oauthGrants + counts.legacyKeys;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

interface OrgSettingsPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string };
  /** The stored default, null when none is set, or "unavailable" when it can't be read. */
  defaultPolicy: OrgDefaultPolicyView | null | "unavailable";
  /** The maximum API token lifetime, or "unavailable" when it can't be read. Absent: not shown. */
  tokenLifetime?: OrgTokenLifetimeView | "unavailable";
  /** Require SSO (SI-411), or "unavailable" when it can't be read. Absent: not shown. */
  ssoRequired?: OrgSsoRequiredView | "unavailable";
  /** The credentials that reach the org (SI-439). Absent: not shown. */
  credentials?: OrgCredentialsListView;
  notice?: OrgSettingsNotice;
  /** What the admin typed, kept when a save was refused. */
  draft?: string;
}

const SAVED_TEXT: Record<"set" | "changed" | "unchanged" | "removed", string> = {
  set: "Default policy saved. Projects with no policy file of their own now use it.",
  changed: "Default policy changed. Projects with no policy file of their own now use it.",
  unchanged: "Nothing to change: that is the default policy already.",
  removed: "Default policy removed. Projects with no policy file of their own get no policy.",
};

/**
 * `GET /orgs/:slug/settings` — an org admin's settings for the org: whether
 * it requires single sign-on for its verified domains (SI-411), its maximum
 * API token lifetime (SI-403), the credentials that reach its projects with a
 * button to revoke each (SI-439), and its default policy (SI-388), the
 * policy every project of the org runs when its repository has no policy file
 * of its own. Server-rendered with no script; the policy text is rendered as
 * text, never as markup.
 */
export const OrgSettingsPage: FC<OrgSettingsPageProps> = ({
  user,
  org,
  defaultPolicy,
  tokenLifetime,
  ssoRequired,
  credentials,
  notice,
  draft,
}) => {
  const current = defaultPolicy !== null && defaultPolicy !== "unavailable" ? defaultPolicy : null;
  const text = draft ?? current?.content ?? STARTER_POLICY;
  return (
    <Layout title={`Settings · ${org.name}`} user={user}>
      <div class="page-header">
        <h1>Settings of {org.name}</h1>
        <div class="page-header-actions">
          <a class="btn" href={`/orgs/${org.slug}/activity`}>
            Activity
          </a>
          <a class="btn" href={`/orgs/${org.slug}/members`}>
            Members
          </a>
        </div>
      </div>

      {notice !== undefined && (
        <div
          class={`card ${notice.kind === "error" ? "card-error" : "card-success"}`}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          <p class="settings-help settings-notice">
            {notice.kind === "error"
              ? notice.message
              : notice.kind === "credential"
                ? credentialNoticeText(notice.outcome, org.name)
                : notice.kind === "lifetime"
                  ? LIFETIME_SAVED_TEXT[notice.change]
                  : notice.kind === "sso"
                    ? `${SSO_SAVED_TEXT[notice.change]}${notice.credentials !== undefined ? ` ${SSO_CREDENTIALS_TEXT[notice.credentials]}` : ""}`
                    : notice.kind === "sso_credentials"
                      ? SSO_CREDENTIALS_TEXT[notice.outcome]
                      : SAVED_TEXT[notice.change]}
          </p>
        </div>
      )}

      {ssoRequired !== undefined && (
        <div class="card" id="sso-required">
          <h2>Require single sign-on</h2>
          <p class="settings-help">
            When this is on, anyone whose email address is on one of {org.name}'s verified single
            sign-on domains must sign in to the web app through {org.name}'s identity provider.
            Signing in with an email link, GitHub or Google is refused for those addresses, and
            their existing browser sessions end the next time they are used. Accounts on other
            domains, such as contractors with a personal address, keep their usual sign-in. API
            tokens, agent tokens and connected apps keep working, under {org.name}'s other rules:
            turning this on revokes none of them unless you choose to below.
          </p>
          <p class="settings-help">
            Break-glass: the organization's owner can still sign in with an email link if the
            identity provider is down, but only with their passkey too, so the owner's mailbox alone
            never opens the organization. That is why this can be turned on only while the owner has
            a passkey. Each break-glass sign-in, and each one refused for want of a passkey, is
            recorded in the audit log, the owner and every other admin are emailed every time, and
            the session lasts at most 12 hours and can't be extended.
          </p>
          {ssoRequired === "unavailable" ? (
            <p class="settings-help settings-notice" role="alert">
              The current setting could not be read just now. Saving replaces it.
            </p>
          ) : (
            <>
              {ssoRequired.connection !== "active" && (
                <p class="settings-help settings-notice">
                  {SSO_CONNECTION_TEXT[ssoRequired.connection]}
                </p>
              )}
              {ssoRequired.ownerHasSecondFactor === false && (
                <p class="settings-help settings-notice" id="sso-owner-second-factor">
                  The organization's owner has no passkey. Single sign-on can be required only once
                  they add one in their security settings, because break-glass asks for it.
                </p>
              )}
              {ssoRequired.credentialImpact !== undefined && (
                <p class="settings-help" id="sso-credentials">
                  Members on the verified domains hold{" "}
                  {ssoCredentialsCountText(ssoRequired.credentialImpact)} that reach {org.name}'s
                  projects, made before single sign-on was required. Revoking them revokes API
                  tokens limited to {org.name} everywhere, stops the others (account-wide tokens,
                  agents, connected apps, legacy API keys) reaching {org.name}'s projects only,
                  records each in the audit log and emails each owner once. Only the owner can
                  revoke the owner's own.
                </p>
              )}
            </>
          )}
          <form
            method="post"
            action={`/orgs/${org.slug}/settings/sso-required`}
            class="settings-stack-form"
          >
            <label>
              Single sign-on for verified domains
              <select name="required">
                <option
                  value="off"
                  selected={ssoRequired !== "unavailable" && !ssoRequired.required}
                >
                  Not required
                </option>
                <option
                  value="on"
                  selected={ssoRequired !== "unavailable" && ssoRequired.required}
                  disabled={
                    ssoRequired !== "unavailable" &&
                    !ssoRequired.required &&
                    ssoRequired.connection !== "active"
                  }
                >
                  Required
                </option>
              </select>
            </label>
            {ssoRequired !== "unavailable" &&
              ssoRequired.credentialImpact !== undefined &&
              totalOf(ssoRequired.credentialImpact) > 0 && (
                <label class="checkbox-label">
                  <input type="checkbox" name="revokeExistingCredentials" value="on" /> Revoke them
                  when requiring single sign-on
                </label>
              )}
            <div class="settings-actions">
              <button type="submit" class="btn btn-primary">
                Save single sign-on setting
              </button>
            </div>
          </form>
          {ssoRequired !== "unavailable" &&
            ssoRequired.required &&
            ssoRequired.credentialImpact !== undefined &&
            totalOf(ssoRequired.credentialImpact) > 0 && (
              <form
                method="post"
                action={`/orgs/${org.slug}/settings/sso-credentials/revoke`}
                class="settings-stack-form"
              >
                <div class="settings-actions">
                  <button type="submit" class="btn btn-danger">
                    Revoke them
                  </button>
                </div>
              </form>
            )}
        </div>
      )}

      {tokenLifetime !== undefined && (
        <div class="card" id="token-lifetime">
          <h2>Maximum API token lifetime</h2>
          <p class="settings-help">
            API tokens that can reach {org.name}'s projects must expire within this many days of
            being created. A token limited to {org.name} or one of its projects can't be created
            without such an expiry. Any other token that breaks the limit, including one created
            before it was set, is refused on {org.name}'s projects but keeps working everywhere
            else. MCP connections and CLI sign-ins already expire and are not affected.
          </p>
          {tokenLifetime === "unavailable" ? (
            <p class="settings-help settings-notice" role="alert">
              The current limit could not be read just now. Saving a new one replaces it.
            </p>
          ) : tokenLifetime.maxDays === null ? (
            <p class="settings-help">No limit is set.</p>
          ) : tokenLifetime.impact === undefined ? (
            <p class="settings-help">
              The number of tokens over the limit could not be counted just now.
            </p>
          ) : (
            <p class="settings-help org-token-lifetime-impact">
              {tokenLifetime.impact.apiTokens === 0
                ? tokenLifetime.impact.truncated === true
                  ? "Too many tokens to check them all. None of those checked is over the limit, but others may be."
                  : "No member holds a token over the limit."
                : `${tokenLifetime.impact.truncated === true ? "At least " : ""}${plural(
                    tokenLifetime.impact.apiTokens,
                    "token",
                    "tokens",
                  )} held by ${plural(
                    tokenLifetime.impact.members,
                    "member",
                    "members",
                  )} ${tokenLifetime.impact.apiTokens === 1 ? "is" : "are"} over the limit and refused on ${org.name}'s projects. Ask members to create new tokens with an expiry.`}
            </p>
          )}
          <form
            method="post"
            action={`/orgs/${org.slug}/settings/token-lifetime`}
            class="settings-stack-form"
          >
            <label>
              Maximum lifetime
              <select name="maxDays">
                {LIFETIME_OPTIONS.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                    selected={
                      tokenLifetime !== "unavailable" && tokenLifetime.maxDays === option.days
                    }
                  >
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <div class="settings-actions">
              <button type="submit" class="btn btn-primary">
                Save token lifetime
              </button>
            </div>
          </form>
        </div>
      )}

      {credentials !== undefined && (
        <div class="card" id="credentials">
          <h2>Credentials that reach {org.name}</h2>
          <p class="settings-help">
            The API tokens, agents and connected apps (MCP clients and CLI sign-ins) of {org.name}'s
            members that can reach its projects right now. Use this when a laptop is lost or someone
            leaves a project. Revoking a credential limited to {org.name} or one of its projects
            deletes it. A credential that also reaches its owner's personal projects or other
            organizations is refused on {org.name}'s projects only: it is not deleted and keeps
            working elsewhere. Refusing an agent also refuses the connected apps that act as it.
            Each revocation is recorded in the audit log and emailed to the credential's owner, and
            can't be undone: its owner makes a new credential instead. Only the owner of {org.name}{" "}
            can revoke the owner's own credentials. Every member's legacy API key (the unnamed
            account key from before API tokens) is listed, because Stratum can't tell whether one is
            in use. Browser sessions are not listed: to take away a person's access, remove them
            from the organization.
          </p>
          {credentials === "unavailable" ? (
            <p class="settings-help settings-notice" role="alert">
              The credentials could not be listed just now. Try again in a moment.
            </p>
          ) : credentials.credentials.length === 0 ? (
            <p class="settings-help">No member holds a credential that reaches {org.name}.</p>
          ) : (
            <div class="table-scroll">
              {credentials.truncated === true && (
                <p class="settings-help settings-notice">
                  There are more credentials than this page can list. Only the newest are shown.
                </p>
              )}
              <table class="table table-stack org-credentials">
                <thead>
                  <tr>
                    <th scope="col">Credential</th>
                    <th scope="col">Owner</th>
                    <th scope="col">Access</th>
                    <th scope="col">Created</th>
                    <th scope="col">Last used</th>
                    <th scope="col">Expires</th>
                    <th scope="col">
                      <span class="visually-hidden">Revoke</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {credentials.credentials.map((credential) => (
                    <tr key={`${credential.kind}:${credential.id}`}>
                      <td class="cell-primary">
                        {credential.name}{" "}
                        <span class="text-muted">
                          {CREDENTIAL_KIND_TEXT[credential.kind]}
                          {credential.actsAsAgent !== undefined
                            ? `, acts as ${credential.actsAsAgent}`
                            : ""}
                          {credential.reach === "org"
                            ? `, limited to ${org.name}`
                            : credential.kind === "api_token" || credential.kind === "legacy_key"
                              ? ", account-wide"
                              : ""}
                        </span>
                      </td>
                      <td data-label="Owner">@{credential.ownerUsername}</td>
                      <td data-label="Access">
                        {credential.scope === "read_write" ? "Read and write" : "Read only"}
                      </td>
                      <td data-label="Created">
                        <Timestamp iso={credential.createdAt} />
                      </td>
                      <td data-label="Last used">
                        {credential.lastUsedAt === null ? (
                          "Not recorded"
                        ) : (
                          <Timestamp iso={credential.lastUsedAt} />
                        )}
                      </td>
                      <td data-label="Expires">
                        {credential.expiresAt === null ? (
                          "Never"
                        ) : (
                          <AbsoluteTime iso={credential.expiresAt} />
                        )}
                      </td>
                      <td data-label="Revoke">
                        {credential.refusedForOrg ? (
                          <span>Refused on {org.name}</span>
                        ) : !credential.revocable ? (
                          <span class="text-muted">Only the owner can revoke</span>
                        ) : (
                          <form
                            method="post"
                            action={`/orgs/${org.slug}/settings/credentials/${credential.kind}/${encodeURIComponent(credential.id)}/revoke`}
                          >
                            <button type="submit" class="btn btn-small btn-danger">
                              {credential.reach === "org" ? "Revoke" : `Refuse on ${org.name}`}
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div class="card" id="default-policy">
        <h2>Default policy</h2>
        <p class="settings-help">
          Every project of {org.name} whose repository has neither a{" "}
          <code>.stratum/policy.yaml</code> nor a <code>stratum.config.json</code> of its own runs
          this policy. A repository's own policy file always wins entirely: the two are never
          merged. It is checked with the same rules as a repository's policy file before it is
          saved.{" "}
          <a href={POLICY_DOCS_URL} target="_blank" rel="noopener noreferrer">
            How policies work
          </a>
        </p>
        {defaultPolicy === "unavailable" ? (
          <p class="settings-help settings-notice" role="alert">
            The current default policy could not be read just now. Saving a new one replaces it.
          </p>
        ) : current === null ? (
          <p class="settings-help">
            No default policy is set, so those projects get no policy: only the secret scan and the
            default size limits.
          </p>
        ) : (
          <p class="settings-help org-default-policy-meta">
            Set {current.setByUsername !== undefined ? `by @${current.setByUsername} ` : ""}on{" "}
            <AbsoluteTime iso={current.setAt} />.
          </p>
        )}
        <form
          method="post"
          action={`/orgs/${org.slug}/settings/default-policy`}
          class="settings-stack-form"
        >
          <label>
            Policy (YAML)
            <textarea name="content" rows={14} class="policy-editor" spellcheck={false} required>
              {text}
            </textarea>
          </label>
          <div class="settings-actions">
            <button type="submit" name="action" value="save" class="btn btn-primary">
              Save default policy
            </button>
            {current !== null && (
              <button
                type="submit"
                name="action"
                value="remove"
                class="btn btn-danger"
                formnovalidate
              >
                Remove default policy
              </button>
            )}
          </div>
        </form>
      </div>
    </Layout>
  );
};
