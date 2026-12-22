import type { FC } from "hono/jsx";
import { POLICY_DOCS_URL, STARTER_POLICY } from "../../evaluation/policy-notice";
import { AbsoluteTime } from "../components/timestamp";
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

/** What a save or a removal did, as the redirect's closed vocabulary names it. */
export type OrgSettingsNotice =
  | { kind: "saved"; change: "set" | "changed" | "unchanged" | "removed" }
  | { kind: "lifetime"; change: "changed" | "unchanged" }
  | { kind: "error"; message: string };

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
 * `GET /orgs/:slug/settings` — an org admin's settings for the org: its
 * maximum API token lifetime (SI-403), and its default policy (SI-388), the
 * policy every project of the org runs when its repository has no policy file
 * of its own. Server-rendered with no script; the policy text is rendered as
 * text, never as markup.
 */
export const OrgSettingsPage: FC<OrgSettingsPageProps> = ({
  user,
  org,
  defaultPolicy,
  tokenLifetime,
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
              : notice.kind === "lifetime"
                ? LIFETIME_SAVED_TEXT[notice.change]
                : SAVED_TEXT[notice.change]}
          </p>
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
