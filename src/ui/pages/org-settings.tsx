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

/** What a save or a removal did, as the redirect's closed vocabulary names it. */
export type OrgSettingsNotice =
  | { kind: "saved"; change: "set" | "changed" | "unchanged" | "removed" }
  | { kind: "error"; message: string };

interface OrgSettingsPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string };
  /** The stored default, null when none is set, or "unavailable" when it can't be read. */
  defaultPolicy: OrgDefaultPolicyView | null | "unavailable";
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
 * `GET /orgs/:slug/settings` — an org admin's settings for the org: for now,
 * its default policy (SI-388), the policy every project of the org runs when
 * its repository has no policy file of its own. Server-rendered with no
 * script; the policy text is rendered as text, never as markup.
 */
export const OrgSettingsPage: FC<OrgSettingsPageProps> = ({
  user,
  org,
  defaultPolicy,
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
            {notice.kind === "error" ? notice.message : SAVED_TEXT[notice.change]}
          </p>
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
