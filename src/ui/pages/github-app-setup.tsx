import type { FC } from "hono/jsx";
import { Layout } from "../layout";

export interface InstallationView {
  installationId: number;
  accountLogin: string;
  accountType: string;
  suspended: boolean;
  /** Who it is linked to, as the viewer may see it, or undefined when unlinked. */
  linkedTo?: string;
  /**
   * The viewer may start linking it. Starting is not succeeding: every link is
   * confirmed against the viewer's current access on GitHub.
   */
  canLink: boolean;
  /** The viewer may remove the current link. */
  canUnlink: boolean;
}

export interface LinkTarget {
  /** Form value: "" for the viewer's personal account, else an org slug. */
  value: string;
  label: string;
}

/** Fixed outcome messages, selected by code — the query string never supplies text. */
export const SETUP_NOTICES = {
  linked:
    "Installation linked. Projects owned by that account now use the app on its repositories.",
  unlinked:
    "Installation unlinked. Projects no longer use the app on its repositories, unless an operator binding covers them.",
  not_found: "That installation is not one you can manage here.",
  not_authorized:
    "GitHub says you do not manage that installation's account right now. Linking takes an owner of the GitHub organization the app is installed on, or the owner of the personal account.",
  bad_target: "Pick your personal account or an organization you administer.",
  linked_elsewhere:
    "This installation is already linked to an account you don't manage. Its owner (or an admin of that organization) must unlink it first.",
  bound_token: "This token is limited to one project or organization and cannot do that.",
  second_factor_required:
    "That organization requires a second factor. Add a passkey in Settings → Security, or sign in again with the one you have.",
  ip_not_allowed:
    "That organization only allows access from its configured networks. Connect from an allowed network, or ask an org admin to update its IP allowlist.",
  access_checked: "Checked with GitHub. The installations you can link right now are listed below.",
  state_invalid:
    "That GitHub authorization has expired or was already used. Nothing was changed — start again from this page.",
  authorization_denied: "GitHub authorization was cancelled. Nothing was changed.",
  github_unavailable:
    "GitHub could not confirm your access just now. Nothing was changed — try again in a moment.",
  github_account_required:
    "Linking needs a GitHub account connected to your Stratum account. Sign in with GitHub first.",
  github_account_mismatch:
    "You authorized as a different GitHub account than the one connected to your Stratum account. Switch accounts on GitHub and try again.",
  not_configured:
    "Linking is not configured on this deployment. An operator must set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET to the GitHub App's own client ID and secret.",
  browser_required:
    "Linking is confirmed with GitHub in a browser. Sign in to the web UI and link from /github/app/setup.",
  error: "Something went wrong. Nothing was changed — try again.",
} as const;

export type SetupNotice = keyof typeof SETUP_NOTICES;

interface Props {
  user: { id: string; email: string; username: string } | null;
  hasGitHubIdentity: boolean;
  /** The GitHub App's OAuth credentials are set, so links can be confirmed with GitHub. */
  linkingConfigured: boolean;
  installations: InstallationView[];
  linkTargets: LinkTarget[];
  /** An installation_id GitHub sent back that isn't recorded yet (webhook in flight). */
  pendingInstallationId?: number;
  /**
   * An installation_id GitHub sent back that is recorded but not yet shown to
   * be the viewer's. Offered by number alone: naming its account here would let
   * anyone learn which account an id belongs to by typing it into the URL.
   */
  unconfirmedInstallationId?: number;
  notice?: SetupNotice;
  /** Where "Sign in with GitHub" should come back to. */
  returnPath: string;
  /**
   * GitHub's install page for this deployment's App (SI-227), or undefined
   * when no slug is known, which hides the install step.
   */
  installUrl?: string;
}

/** Where the linking rules are written down in full. */
const DOCS_URL = "https://docs.usestratum.dev/reference/endpoints/#github-app-installations";

/** GitHub's account type, in the words the page uses. */
function accountTypeLabel(type: string): string {
  if (type === "User") return "Personal account";
  if (type === "Organization") return "Organization";
  return type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
}

const LinkForm: FC<{ installationId: number; linkTargets: LinkTarget[] }> = ({
  installationId,
  linkTargets,
}) => {
  const selectId = `link-target-${installationId}`;
  return (
    <form
      method="post"
      action={`/api/github/installations/${installationId}/link`}
      class="install-link-form"
    >
      <label for={selectId}>Link to</label>
      <select id={selectId} name="org">
        {linkTargets.map((target) => (
          <option key={target.value} value={target.value}>
            {target.label}
          </option>
        ))}
      </select>
      <button type="submit" class="btn">
        Link
      </button>
    </form>
  );
};

/** One numbered step: a title, one sentence, and whatever the step needs to be done. */
const SetupStep: FC<{ n: number; title: string; done?: boolean; children?: unknown }> = ({
  n,
  title,
  done,
  children,
}) => (
  <li class="setup-step">
    <span class="setup-step-num" aria-hidden="true">
      {n}
    </span>
    <div class="setup-step-body">
      <h2 class="setup-step-title">
        {title}
        {done && <span class="badge badge-success">Done</span>}
      </h2>
      {children}
    </div>
  </li>
);

export const GitHubAppSetupPage: FC<Props> = ({
  user,
  hasGitHubIdentity,
  linkingConfigured,
  installations,
  linkTargets,
  pendingInstallationId,
  unconfirmedInstallationId,
  notice,
  returnPath,
  installUrl,
}) => {
  // The install step comes first when there is a link for it; the rest follow.
  const first = installUrl !== undefined ? 2 : 1;
  return (
    <Layout
      title="GitHub App"
      user={user}
      {...(pendingInstallationId !== undefined ? { refreshSeconds: 5 } : {})}
    >
      <div class="page-header">
        <h1>GitHub App installations</h1>
      </div>
      <p class="setup-intro">
        Link an installation to a Stratum account, and that account's projects push branches, open
        pull requests and report evaluations on its repositories as the GitHub App.{" "}
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
          Learn more
        </a>
      </p>

      {notice !== undefined && <output class="page-notice">{SETUP_NOTICES[notice]}</output>}

      {pendingInstallationId !== undefined && (
        <output class="page-notice">
          Waiting for GitHub to confirm installation {pendingInstallationId}. This page refreshes by
          itself.
        </output>
      )}

      <ol class="setup-steps">
        {installUrl !== undefined && (
          <SetupStep n={1} title="Install the Stratum GitHub App">
            <p class="setup-step-text">
              Install the app on the GitHub account or organization that owns your repository, and
              choose which repositories it may use. GitHub sends you back here when it's done.
            </p>
            <a class="btn btn-primary" href={installUrl} rel="noopener noreferrer">
              Install on GitHub
            </a>
          </SetupStep>
        )}

        <SetupStep n={first} title="Connect your GitHub account" done={hasGitHubIdentity}>
          {hasGitHubIdentity ? (
            <p class="setup-step-text">
              Your Stratum account is connected to GitHub, so it can be matched to the account you
              authorize with.
            </p>
          ) : (
            <>
              <p class="setup-step-text">
                Sign in with GitHub using the same verified email, so your Stratum account can be
                matched to the account you authorize with.
              </p>
              <a
                class="btn btn-primary"
                href={`/auth/github?next=${encodeURIComponent(returnPath)}`}
              >
                Sign in with GitHub
              </a>
            </>
          )}
        </SetupStep>

        <SetupStep n={first + 1} title="Confirm what you manage on GitHub">
          <p class="setup-step-text">
            GitHub is asked which accounts you manage right now, as an owner of the organization or
            as the personal account itself.
          </p>
          {!linkingConfigured ? (
            <p class="setup-step-text setup-step-blocked">
              <strong>Linking is not configured on this deployment.</strong> An operator must set{" "}
              <code>GITHUB_APP_CLIENT_ID</code> and <code>GITHUB_APP_CLIENT_SECRET</code> to the
              GitHub App's own client ID and secret. Existing links keep working and can still be
              removed.
            </p>
          ) : hasGitHubIdentity ? (
            <form method="post" action="/github/app/authorize">
              <button type="submit" class="btn btn-primary">
                Find installations I can link
              </button>
            </form>
          ) : (
            <p class="setup-step-text setup-step-blocked">Connect your GitHub account first.</p>
          )}
        </SetupStep>

        <SetupStep n={first + 2} title="Link an installation">
          <p class="setup-step-text">
            Choose which Stratum account's projects use the app on that installation's repositories.
          </p>

          {unconfirmedInstallationId !== undefined &&
            linkingConfigured &&
            hasGitHubIdentity &&
            linkTargets.length > 0 && (
              <div class="install-unconfirmed">
                <p>Link installation {unconfirmedInstallationId} to:</p>
                <LinkForm installationId={unconfirmedInstallationId} linkTargets={linkTargets} />
                <p class="setup-step-text">GitHub will be asked to confirm that you manage it.</p>
              </div>
            )}

          {installations.length === 0 ? (
            <p class="setup-step-text setup-step-empty">
              No installations you can manage yet. They appear here once GitHub confirms them in
              step {first + 1}.
            </p>
          ) : (
            <ul class="install-list">
              {installations.map((inst) => (
                <li key={String(inst.installationId)} class="install-row">
                  <div class="install-account">
                    <span class="install-login">{inst.accountLogin}</span>
                    <span class="install-meta">
                      {accountTypeLabel(inst.accountType)}
                      {inst.suspended && " · suspended on GitHub"}
                    </span>
                  </div>
                  <div class="install-linked">
                    {inst.linkedTo !== undefined ? (
                      <>
                        <span class="install-meta">Linked to</span> {inst.linkedTo}
                      </>
                    ) : (
                      <span class="install-meta">Not linked</span>
                    )}
                  </div>
                  <div class="install-actions">
                    {inst.canLink && linkTargets.length > 0 && (
                      <LinkForm installationId={inst.installationId} linkTargets={linkTargets} />
                    )}
                    {inst.canUnlink && inst.linkedTo !== undefined && (
                      <form
                        method="post"
                        action={`/api/github/installations/${inst.installationId}/unlink`}
                      >
                        <button type="submit" class="btn btn-danger">
                          Unlink
                        </button>
                      </form>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </SetupStep>
      </ol>

      <details class="setup-details">
        <summary>How linking is checked</summary>
        <p>
          Linking is confirmed with GitHub each time: you are sent to GitHub, and the link is made
          only if GitHub says you manage the account the app is installed on right now, as an owner
          of the organization or the personal account itself. Who originally installed the app does
          not matter.
        </p>
        <p>
          Linking lets projects owned by the linked Stratum account push branches, open pull
          requests and report evaluations on that installation's repositories as the GitHub App.
          Other accounts' projects never use it, even if they point at the same repositories.
        </p>
      </details>
    </Layout>
  );
};
