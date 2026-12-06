import type { FC } from "hono/jsx";
import type { PushMirrorView } from "../../routes/mirror";
import type { ResyncNotice } from "../../routes/resync";
import type { IssueImportRun } from "../../storage/github-issue-import";
import type { ProjectSecretSummary } from "../../storage/project-secrets";
import { FieldError, fieldAttrs } from "../components/field-error";
import { ProjectHeader } from "../components/project-header";
import { Layout } from "../layout";

interface ProjectSettingsProps {
  project: {
    name: string;
    namespace: string;
    slug: string;
    visibility?: string;
    createdAt: string;
    sourceUrl?: string;
    lastSyncedAt?: string;
    autoSyncEnabled?: boolean;
  };
  isOwner: boolean;
  /**
   * Names and metadata only. There is no read path for a secret value anywhere
   * in the codebase, so the page could not render one even if it wanted to —
   * see `src/storage/project-secrets.ts`.
   */
  secrets?: ProjectSecretSummary[];
  /**
   * The secret listing failed. Rendered as its own state because an empty list
   * and a failed lookup are different facts: "you have none" versus "we could
   * not tell", and showing the former after a storage error invites an admin to
   * re-paste credentials that are already stored.
   */
  secretsUnavailable?: boolean;
  /**
   * Deploy credentials are admin-only and refused to agent identities, which is
   * stricter than the write access this page otherwise requires.
   */
  canManageSecrets?: boolean;
  /** Set after a failed add, so the reason survives the redirect back here. */
  secretError?: string;
  /**
   * The field `secretError` is about, when it is about one: the message then
   * renders under that field instead of above the form.
   */
  secretErrorField?: "name" | "value" | undefined;
  /**
   * The GitHub issue import card (#421), present only for project admins of a
   * GitHub-sourced project. `notice` is the outcome of the last form post.
   */
  issueImport?: {
    githubRepo: string;
    latestRun: IssueImportRun | null;
    notice?: string;
  };
  /**
   * The push mirror card (#417), present only for project admins — the same
   * people the mirror routes admit. `current` is null until one is configured;
   * `notice` is the outcome of the last form post.
   */
  mirror?: {
    current: PushMirrorView | null;
    defaultBranch: string;
    notice?: string;
  };
  /**
   * The mirror could not be read. Shown INSTEAD of the card: rendering a
   * failed lookup as "no mirror configured" would offer the set-up form to an
   * admin who already has a mirror, and saving it would overwrite one they
   * could not see. An empty state and a failed read must not look the same.
   */
  mirrorUnavailable?: boolean;
  /**
   * The break-glass resync card (#418), present only for project admins — the
   * same people the route behind its form admits. `source` is where a resync
   * would read from, or null when the project has neither a mirror nor a
   * linked GitHub repository; `notice` is the outcome of the last form post.
   */
  resync?: {
    source: { kind: "mirror" | "source"; repo: string } | null;
    defaultBranch: string;
    notice?: ResyncNotice;
  };
  user?: { id: string; email: string; username: string } | null;
}

/** What a mirror state means, in the words the settings page uses. */
function describeMirrorState(mirror: PushMirrorView): string {
  if (!mirror.enabled) return "Disabled — nothing is pushed.";
  switch (mirror.state) {
    case "idle":
      return mirror.pending ? "Waiting for its first push." : "Idle.";
    case "pushing":
      return "Pushing now.";
    case "ok":
      return mirror.pending ? "Up to date as of the last push; another is queued." : "Up to date.";
    case "retrying":
      return `The last push failed; retrying (attempt ${mirror.attempts + 1}).`;
    case "failed":
      return "Failed. The next merge retries it, or resume it below.";
    case "diverged":
      return "Diverged — the GitHub repository has history this project does not. Pushing is stopped until you resume the mirror.";
  }
}

/** One line describing an import run's state, counters included. */
function describeRun(run: IssueImportRun): string {
  const counts = `${run.issuesCreated} created, ${run.issuesUpdated} updated, ${run.commentsImported} comments, ${run.pullsSkipped} pull requests skipped`;
  switch (run.status) {
    case "queued":
      return "Queued — waiting for the import worker.";
    case "running":
      return `Running (${counts}).`;
    case "completed":
      return `Completed ${new Date(run.completedAt ?? run.updatedAt).toLocaleString()} (${counts}).`;
    case "failed":
      return `Failed (${counts}).`;
  }
}

export const ProjectSettingsPage: FC<ProjectSettingsProps> = ({
  project,
  isOwner,
  secrets,
  secretsUnavailable,
  canManageSecrets,
  secretError,
  secretErrorField,
  issueImport,
  mirror,
  mirrorUnavailable,
  resync,
  user,
}) => {
  const nameError = secretErrorField === "name" ? secretError : undefined;
  const valueError = secretErrorField === "value" ? secretError : undefined;
  const base = `/${project.namespace}/${project.slug}`;
  // The secret forms post to the API router: it holds the one copy of the
  // admin-and-not-an-agent gate, and answers a form submission with a redirect
  // back to this page rather than JSON.
  const secretsApi = `/api/projects/${project.namespace}/${project.slug}/secrets`;
  return (
    <Layout title={`Settings — ${project.name}`} user={user}>
      <ProjectHeader project={project} active="settings" canWrite={true} />

      <div class="card">
        <h3 style={{ marginTop: 0 }}>General</h3>
        <dl class="detail-list">
          <dt>Name</dt>
          <dd>{project.name}</dd>
          <dt>Path</dt>
          <dd>
            {project.namespace}/{project.slug}
          </dd>
          <dt>Visibility</dt>
          <dd>{project.visibility ?? "private"}</dd>
          <dt>Created</dt>
          <dd>{new Date(project.createdAt).toLocaleDateString()}</dd>
        </dl>
      </div>

      {project.sourceUrl && (
        <div class="card">
          <h3 style={{ marginTop: 0 }}>Upstream sync</h3>
          <p class="settings-help">
            This project was imported from{" "}
            <a href={project.sourceUrl} target="_blank" rel="noopener noreferrer">
              {project.sourceUrl.replace(/^https?:\/\//, "")}
            </a>
            . Sync pulls new upstream commits into the project.
          </p>
          <div class="action-row">
            <a class="btn" href={`${base}/sync`}>
              Sync settings &amp; history
            </a>
          </div>
        </div>
      )}

      {mirrorUnavailable && (
        <div class="card" id="mirror">
          <h3 style={{ marginTop: 0 }}>GitHub mirror</h3>
          <p class="settings-help" role="alert">
            The mirror's settings could not be read just now, so they are not shown and cannot be
            changed from this page, and the resync control is not shown either. Nothing has been
            changed. Reload the page to try again.
          </p>
        </div>
      )}

      {mirror && (
        <div class="card" id="mirror">
          <h3 style={{ marginTop: 0 }}>GitHub mirror</h3>
          <p class="settings-help">
            Keep a read-only copy of this project on GitHub. After every merge, Stratum pushes{" "}
            <code>{mirror.defaultBranch}</code> and the project's tags to the repository below. It
            only ever fast-forwards: it never force-pushes and never deletes a branch or tag there.
            While the mirror is enabled the project does not sync from its source or open GitHub
            pull requests.
          </p>
          {mirror.notice !== undefined && <p class="settings-help">{mirror.notice}</p>}
          {mirror.current && (
            <dl class="detail-list">
              <dt>Status</dt>
              <dd>
                <strong>{mirror.current.state}</strong> — {describeMirrorState(mirror.current)}
              </dd>
              <dt>Mirror</dt>
              <dd>
                <a href={mirror.current.url} target="_blank" rel="noopener noreferrer">
                  {mirror.current.repo}
                </a>
              </dd>
              <dt>Last pushed</dt>
              <dd>
                {mirror.current.lastPushedSha !== null ? (
                  <>
                    <code>{mirror.current.lastPushedSha.slice(0, 12)}</code>
                    {mirror.current.lastPushedAt !== null &&
                      ` at ${new Date(mirror.current.lastPushedAt).toLocaleString()}`}
                  </>
                ) : (
                  "Nothing yet"
                )}
              </dd>
              {mirror.current.lastAttemptAt !== null && (
                <>
                  <dt>Last attempt</dt>
                  <dd>{new Date(mirror.current.lastAttemptAt).toLocaleString()}</dd>
                </>
              )}
              {mirror.current.nextAttemptAt !== null && (
                <>
                  <dt>Next retry</dt>
                  <dd>{new Date(mirror.current.nextAttemptAt).toLocaleString()}</dd>
                </>
              )}
              {mirror.current.lastError !== null && (
                <>
                  <dt>Last error</dt>
                  <dd class="settings-help-error">{mirror.current.lastError}</dd>
                </>
              )}
            </dl>
          )}
          <form
            method="post"
            action={`/api/projects/${project.namespace}/${project.slug}/mirror`}
            class="secret-form"
          >
            <div class="secret-field">
              <label>
                GitHub repository
                <input
                  type="text"
                  name="repo"
                  placeholder="owner/repository"
                  value={mirror.current?.repo ?? ""}
                  required
                  autocomplete="off"
                />
              </label>
            </div>
            <div class="secret-field">
              <label>
                Enabled
                <input
                  type="checkbox"
                  name="enabled"
                  checked={mirror.current ? mirror.current.enabled : true}
                />
              </label>
            </div>
            <div class="secret-field">
              <label>
                Accept pull requests
                <input
                  type="checkbox"
                  name="acceptPullRequests"
                  checked={mirror.current?.acceptPullRequests ?? false}
                />
              </label>
              <p class="settings-help">
                A pull request opened against <code>{mirror.defaultBranch}</code> on the mirror
                becomes an external change here. Nothing runs on it, and it cannot merge, until a
                maintainer imports it. Needs the GitHub App's Pull requests permission (read and
                write) and its <code>pull_request</code> webhook event.
              </p>
            </div>
            <div class="secret-field">
              <label>
                Require a contributor agreement
                <input
                  type="checkbox"
                  name="requireContributorAgreement"
                  checked={mirror.current?.requireContributorAgreement ?? false}
                />
              </label>
              <p class="settings-help">
                The maintainer importing a pull request must confirm that its author has agreed to
                the project's contributor agreement. The confirmation is recorded in the audit log.
              </p>
            </div>
            <button type="submit" class="btn">
              {mirror.current ? "Save mirror" : "Set up mirror"}
            </button>
          </form>
          {mirror.current && (
            <div class="action-row">
              <form
                method="post"
                action={`/api/projects/${project.namespace}/${project.slug}/mirror/resume`}
              >
                <button type="submit" class="btn">
                  {mirror.current.state === "diverged" || mirror.current.state === "failed"
                    ? "Resume mirror"
                    : "Push now"}
                </button>
              </form>
              <form
                method="post"
                action={`/api/projects/${project.namespace}/${project.slug}/mirror/delete`}
              >
                <button type="submit" class="btn btn-danger">
                  Remove mirror
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {resync && (
        <div class="card" id="resync">
          <h3 style={{ marginTop: 0 }}>Break-glass: resync from GitHub</h3>
          <p class="settings-help">
            For after an incident in which a fix had to land on GitHub because this project could
            not merge. A resync fast-forwards <code>{resync.defaultBranch}</code> to the same branch
            on GitHub. It only ever fast-forwards: if the two have diverged it refuses and changes
            nothing.
          </p>
          <p class="settings-help">
            <strong>
              The commits it brings in are not evaluated by this project's policy and do not go
              through a change.
            </strong>{" "}
            Every resync is written to the audit log with the commits that came in.
          </p>
          {resync.notice !== undefined && (
            <p class={resync.notice.ok ? "settings-help" : "settings-help settings-help-error"}>
              {resync.notice.message}
              {resync.notice.from !== undefined && (
                <>
                  {" "}
                  Project: <code>{resync.notice.from}</code>.
                </>
              )}
              {resync.notice.to !== undefined && (
                <>
                  {" "}
                  GitHub: <code>{resync.notice.to}</code>.
                </>
              )}
            </p>
          )}
          {resync.source ? (
            <form
              method="post"
              action={`/api/projects/${project.namespace}/${project.slug}/resync`}
              class="secret-form"
            >
              <p class="settings-help">
                Source:{" "}
                <a
                  href={`https://github.com/${resync.source.repo}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {resync.source.repo}
                </a>{" "}
                ({resync.source.kind === "mirror" ? "this project's push mirror" : "linked source"}
                ). Type <code>{resync.source.repo}</code> to confirm.
              </p>
              <div class="secret-field">
                <label>
                  Confirm repository
                  <input
                    type="text"
                    name="confirm"
                    placeholder={resync.source.repo}
                    required
                    autocomplete="off"
                  />
                </label>
              </div>
              <div class="secret-field">
                <label>
                  Expected commit (optional)
                  <input
                    type="text"
                    name="expected_sha"
                    placeholder="full 40-character SHA of the commit you reviewed"
                    pattern="[0-9a-fA-F]{40}"
                    autocomplete="off"
                  />
                </label>
              </div>
              <button type="submit" class="btn btn-danger">
                Resync from GitHub
              </button>
            </form>
          ) : (
            <p class="settings-help">
              This project has no push mirror and no linked GitHub repository, so there is nothing
              to resync from.
            </p>
          )}
        </div>
      )}

      {issueImport && (
        <div class="card" id="issue-import">
          <h3 style={{ marginTop: 0 }}>Import GitHub issues</h3>
          <p class="settings-help">
            Copy the issues of <code>{issueImport.githubRepo}</code> — titles, descriptions, state,
            labels and comments, each linked back to GitHub — into this project's issue tracker.
            Pull requests are skipped. Running it again updates what was already imported instead of
            duplicating it, so you can catch up right before switching over.
          </p>
          {issueImport.notice !== undefined && <p class="settings-help">{issueImport.notice}</p>}
          {issueImport.latestRun && (
            <p class="settings-help">
              Last import: {describeRun(issueImport.latestRun)}
              {issueImport.latestRun.message !== undefined && ` ${issueImport.latestRun.message}`}
            </p>
          )}
          <form
            method="post"
            action={`/api/projects/${project.namespace}/${project.slug}/issues/import/github`}
          >
            <button type="submit" class="btn">
              {issueImport.latestRun ? "Import issues again" : "Import issues"}
            </button>
          </form>
        </div>
      )}

      <div class="card">
        <h3 style={{ marginTop: 0 }}>Webhooks</h3>
        <p class="settings-help">
          Deliver signed JSON payloads to your endpoints when events happen in this project.
        </p>
        <div class="action-row">
          <a class="btn" href={`${base}/webhooks`}>
            Manage webhooks
          </a>
        </div>
      </div>

      <div class="card">
        <h3 style={{ marginTop: 0 }}>Deployments</h3>
        <p class="settings-help">
          Post-merge deploys declared under <code>deploys:</code> in{" "}
          <code>.stratum/policy.yaml</code>, with their history and log tails.
        </p>
        <div class="action-row">
          <a class="btn" href={`${base}/deployments`}>
            View deployments
          </a>
        </div>
      </div>

      {canManageSecrets && (
        <div class="card" id="secrets">
          <h3 style={{ marginTop: 0 }}>Deploy secrets</h3>
          <p class="settings-help">
            Provider credentials the deploy runner resolves by name from a deploy's{" "}
            <code>secrets:</code> list. Values are encrypted at rest and are never shown again — not
            here, not through the API. Replace one by adding it under the same name.
          </p>
          {secretError !== undefined && secretErrorField === undefined && (
            <p class="settings-help settings-help-error">{secretError}</p>
          )}
          {/* `novalidate`: the secrets route checks the name and value and
              sends the form back here with the reason under the field. */}
          <form method="post" action={secretsApi} class="secret-form" novalidate>
            <div class="secret-field">
              <label>
                Name
                <input
                  {...fieldAttrs("secret-name", nameError)}
                  type="text"
                  name="name"
                  placeholder="VERCEL_TOKEN"
                  pattern="[A-Z][A-Z0-9_]{0,63}"
                  required
                  autocomplete="off"
                />
              </label>
              <FieldError for="secret-name" message={nameError} />
            </div>
            <div class="secret-field">
              <label>
                Value
                {/* type=password so the value is not shoulder-surfed while typing;
                    it is never re-rendered, so nothing is ever masked back. */}
                <input
                  {...fieldAttrs("secret-value", valueError)}
                  type="password"
                  name="value"
                  required
                  autocomplete="off"
                />
              </label>
              <FieldError for="secret-value" message={valueError} />
            </div>
            <button type="submit" class="btn btn-primary">
              Save secret
            </button>
          </form>

          {secretsUnavailable ? (
            <p class="settings-help settings-help-error" style="margin-top: 1rem;">
              Could not load this project's secrets. They are still stored — this is a read failure,
              not an empty list. Reload the page; adding a secret under an existing name would
              replace it.
            </p>
          ) : secrets === undefined || secrets.length === 0 ? (
            <p class="settings-help" style="margin-top: 1rem;">
              No deploy secrets stored for this project.
            </p>
          ) : (
            <div class="table-scroll" style="margin-top: 1rem;">
              <table class="table table-stack">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Added</th>
                    <th scope="col">Last updated</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {secrets.map((secret) => (
                    <tr key={secret.name}>
                      <td class="mono cell-primary">{secret.name}</td>
                      <td data-label="Added">{secret.createdAt}</td>
                      <td data-label="Updated">{secret.updatedAt}</td>
                      <td class="cell-actions">
                        <form
                          method="post"
                          action={`${secretsApi}/${encodeURIComponent(secret.name)}/delete`}
                        >
                          <button type="submit" class="btn btn-small btn-danger">
                            Delete
                          </button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {isOwner && (
        <div class="card danger-zone">
          <h3 style={{ marginTop: 0 }}>Danger Zone</h3>
          <p>
            Permanently delete this project and every byte tied to it — repo, forks, changes, and
            all metadata. This cannot be undone. Type{" "}
            <code>
              {project.namespace}/{project.slug}
            </code>{" "}
            to confirm.
          </p>
          <form method="post" action={`/api/projects/${project.namespace}/${project.slug}/delete`}>
            <label class="danger-confirm">
              Project to delete
              <input
                type="text"
                name="confirm"
                required
                autocomplete="off"
                placeholder={`${project.namespace}/${project.slug}`}
              />
            </label>
            <button type="submit" class="btn btn-danger">
              Delete project
            </button>
          </form>
        </div>
      )}
    </Layout>
  );
};
