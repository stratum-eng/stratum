import type { FC } from "hono/jsx";
import type { ActorNames } from "../../storage/actor-names";
import { NO_ACTOR_NAMES } from "../../storage/actor-names";
import {
  type Deployment,
  type DeploymentStatus,
  PIPELINE_TARGET,
  TERMINAL_DEPLOYMENT_STATUSES,
  UNRESOLVED_TARGET,
} from "../../storage/deployments";
import { ActorName } from "../components/actor-name";
import { ProjectHeader } from "../components/project-header";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

interface DeploymentsProject {
  name: string;
  namespace: string;
  slug: string;
  visibility?: string;
}

type PageUser = { id: string; email: string; username: string } | null;

interface DeploymentsPageProps {
  project: DeploymentsProject;
  deployments: Deployment[];
  /**
   * Writers get the action buttons *and* the log tail. The route strips
   * `logTail` for everyone else, so the page never assumes it is present.
   */
  canWrite: boolean;
  user?: PageUser;
  /**
   * The title of each linked change, keyed by change id, so a row names the
   * change people know rather than its id. A change missing here (deleted, or
   * the lookup failed) is simply not named.
   */
  changeTitles?: Record<string, string>;
}

interface DeploymentDetailPageProps {
  project: DeploymentsProject;
  deployment: Deployment;
  canWrite: boolean;
  user?: PageUser;
  /** The linked change's title, when it has one and could be read. */
  changeTitle?: string;
  /** Who requested and approved it, by name. Ids that did not resolve read "unknown user". */
  names?: ActorNames;
}

/**
 * Badge class per status, from the status palette in docs/design/DESIGN.md:
 * waiting on a person is "needs attention", in flight is "in progress".
 *
 * `skipped` deliberately reads as neutral, not as a failure: it means the merge
 * had nothing configured to deploy, which is the normal state of most projects.
 * `superseded` is neutral for the same reason — a newer merge won the race.
 */
export function deploymentStatusClass(status: DeploymentStatus): string {
  switch (status) {
    case "pending_approval":
      return "badge-warning";
    case "queued":
    case "running":
      return "badge-info";
    case "succeeded":
      return "badge-success";
    case "failed":
      return "badge-error";
    case "superseded":
    case "skipped":
      return "badge-neutral";
  }
}

const STATUS_LABELS: Record<DeploymentStatus, string> = {
  pending_approval: "Pending approval",
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  superseded: "Superseded",
  skipped: "Skipped",
};

/** "Pending approval" for `pending_approval`: a status in words, never the wire value. */
export function deploymentStatusLabel(status: DeploymentStatus): string {
  return STATUS_LABELS[status] ?? sentence(status);
}

const TARGET_LABELS: Record<string, string> = {
  "cloudflare-pages": "Cloudflare Pages",
  "cloudflare-workers": "Cloudflare Workers",
  vercel: "Vercel",
  [PIPELINE_TARGET]: "CI pipeline",
  [UNRESOLVED_TARGET]: "No target",
};

/** "Cloudflare Workers" for `cloudflare-workers`; an unknown target still reads as words. */
export function deploymentTargetLabel(target: string): string {
  return TARGET_LABELS[target] ?? sentence(target);
}

function sentence(value: string): string {
  const words = value.replace(/[_-]+/g, " ").trim();
  return words === "" ? value : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What a deployment is called in a page title: "Deploy of worker to
 * Cloudflare Workers". A pipeline runs on the CI executor rather than going
 * *to* a provider, and a row that never chose a target goes nowhere.
 */
export function deploymentTitle(deployment: Pick<Deployment, "name" | "target">): string {
  if (deployment.target === UNRESOLVED_TARGET) return `Deploy of ${deployment.name}`;
  if (deployment.target === PIPELINE_TARGET) {
    return `Deploy of ${deployment.name} through the CI pipeline`;
  }
  return `Deploy of ${deployment.name} to ${deploymentTargetLabel(deployment.target)}`;
}

export function isTerminalStatus(status: DeploymentStatus): boolean {
  return (TERMINAL_DEPLOYMENT_STATUSES as readonly string[]).includes(status);
}

/** Elapsed provider time. Absent until the row reaches a terminal status. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds - minutes * 60)}s`;
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Whether a deployment can be rolled back to: it has to have been live. The
 * route enforces this (and who may do it); the page only decides whether to
 * offer the control.
 */
export function canRollBackTo(deployment: Deployment): boolean {
  return deployment.status === "succeeded" && deployment.target !== UNRESOLVED_TARGET;
}

/** A recorded version, shortened for a list row. The full value is in the title. */
function shortVersion(version: string): string {
  return version.length > 12 ? `${version.slice(0, 12)}…` : version;
}

const EXAMPLE_PIPELINE = `deploy:
  environments:
    - name: staging
      steps:
        - name: deploy
          run: npx wrangler deploy --env staging
    - name: production
      requiresApproval: true
      steps:
        - name: deploy
          run: npx wrangler deploy --env production`;

const EXAMPLE_POLICY = `deploys:
  - name: production
    target: vercel
    secrets: [VERCEL_TOKEN, VERCEL_PROJECT_ID]
    requiresApproval: false`;

/**
 * Shown instead of an empty table. A project with no deployments has almost
 * always never configured one, so the state that needs explaining is the
 * configuration, not the absence of rows.
 */
const EmptyState: FC = () => (
  <div class="empty-state">
    <p>No deployments yet.</p>
    <p class="empty-state-hint">
      Deployments run after a change merges. Add a <code>deploys:</code> block to{" "}
      <code>.stratum/policy.yaml</code> on the default branch:
    </p>
    <pre class="cli-hint">{EXAMPLE_POLICY}</pre>
    <p class="empty-state-hint">
      Provider credentials are stored per project under Settings → Deploy secrets, and referenced by
      name from <code>secrets:</code>.
    </p>
    <p class="empty-state-hint">
      A project that needs a build, database migrations or staged environments declares a pipeline
      in <code>.stratum/ci.yaml</code> instead. It runs on the instance's CI executor, which holds
      the deploy credentials:
    </p>
    <pre class="cli-hint">{EXAMPLE_PIPELINE}</pre>
  </div>
);

/**
 * Approve and Retry as plain forms — no page in this UI depends on client JS.
 * Both post to `/api/deployments/:id/*`, the same routes a programmatic caller
 * uses: they answer a form submission with a redirect back here and a JSON
 * caller with the deployment, so there is one authorization gate per action
 * rather than a browser copy and an API copy.
 */
const RowActions: FC<{ deployment: Deployment }> = ({ deployment }) => {
  const api = `/api/deployments/${encodeURIComponent(deployment.id)}`;
  if (deployment.status === "pending_approval") {
    return (
      <form method="post" action={`${api}/approve`}>
        <button type="submit" class="btn btn-small btn-primary">
          Approve
        </button>
      </form>
    );
  }
  // Only a finished attempt can be retried: a queued or running row still has a
  // future, and retrying a `pending_approval` one would route around approval.
  if (isTerminalStatus(deployment.status)) {
    return (
      <form method="post" action={`${api}/retry`}>
        <button type="submit" class="btn btn-small">
          Retry
        </button>
      </form>
    );
  }
  return null;
};

/** The commit as a short, selectable token with the full sha on hover. */
const Commit: FC<{ sha: string }> = ({ sha }) => (
  <code class="deploy-sha" title={sha}>
    {shortSha(sha)}
  </code>
);

/** Who started a deployment: a person or agent by name, or the merge that queued it. */
const RequestedBy: FC<{ deployment: Deployment; names: ActorNames }> = ({ deployment, names }) => {
  if (deployment.requestedByType !== "system" && deployment.requestedById !== undefined) {
    return (
      <ActorName type={deployment.requestedByType} id={deployment.requestedById} names={names} />
    );
  }
  return <>{deployment.changeId !== undefined ? "Automatic, after merge" : "Automatic"}</>;
};

export const DeploymentsPage: FC<DeploymentsPageProps> = ({
  project,
  deployments,
  canWrite,
  user,
  changeTitles = {},
}) => {
  const base = `/${project.namespace}/${project.slug}/deployments`;
  return (
    <Layout title={`Deployments · ${project.name}`} user={user}>
      <ProjectHeader hasPageTitle project={project} active="deployments" canWrite={canWrite} />
      <div class="page-header">
        <h1>Deployments</h1>
      </div>

      {deployments.length === 0 ? (
        <EmptyState />
      ) : (
        // One block per deployment rather than a table: a seven-column table
        // ran off a phone. Desktop lays each row out as a grid; at <=640px the
        // row stacks (status and time, name, meta, actions).
        <ul class={canWrite ? "deploy-list" : "deploy-list deploy-list-readonly"}>
          {deployments.map((deployment) => {
            const changeTitle =
              deployment.changeId !== undefined ? changeTitles[deployment.changeId] : undefined;
            const unresolved = deployment.target === UNRESOLVED_TARGET;
            return (
              <li key={deployment.id} class="deploy-row">
                <div class="deploy-row-status">
                  <span class={`badge ${deploymentStatusClass(deployment.status)}`}>
                    {deploymentStatusLabel(deployment.status)}
                  </span>
                </div>
                <div class="deploy-row-main">
                  <a class="deploy-row-name" href={`${base}/${deployment.id}`}>
                    {deployment.name}
                  </a>
                  <div class="deploy-row-meta">
                    <span class={`deploy-row-mi${unresolved ? " deploy-target-none" : ""}`}>
                      {deploymentTargetLabel(deployment.target)}
                    </span>
                    <span class="deploy-row-mi">
                      <Commit sha={deployment.commitSha} />
                    </span>
                    {deployment.version !== undefined && (
                      <span class="deploy-row-mi" title={deployment.version}>
                        Version {shortVersion(deployment.version)}
                      </span>
                    )}
                    {deployment.attempt > 1 && (
                      <span class="deploy-row-mi">Attempt {deployment.attempt}</span>
                    )}
                    {deployment.rollbackOf !== undefined && (
                      <span class="deploy-row-mi">Rollback</span>
                    )}
                  </div>
                  {changeTitle !== undefined && (
                    <div class="deploy-row-change" title={changeTitle}>
                      {changeTitle}
                    </div>
                  )}
                </div>
                <div class="deploy-row-duration">
                  {deployment.durationMs !== undefined && formatDuration(deployment.durationMs)}
                </div>
                <div class="deploy-row-when">
                  <Timestamp iso={deployment.createdAt} />
                </div>
                {canWrite && (
                  <div class="deploy-row-actions">
                    <RowActions deployment={deployment} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Layout>
  );
};

export const DeploymentDetailPage: FC<DeploymentDetailPageProps> = ({
  project,
  deployment,
  canWrite,
  user,
  changeTitle,
  names = NO_ACTOR_NAMES,
}) => {
  const base = `/${project.namespace}/${project.slug}/deployments`;
  return (
    <Layout title={`${deploymentTitle(deployment)} · ${project.name}`} user={user}>
      <ProjectHeader hasPageTitle project={project} active="deployments" canWrite={canWrite} />
      <div class="page-header">
        <h1 class="deploy-title">
          <span>{deployment.name} deploy</span>
          <span class={`badge ${deploymentStatusClass(deployment.status)}`}>
            {deploymentStatusLabel(deployment.status)}
          </span>
        </h1>
        <a class="btn btn-small" href={base}>
          All deployments
        </a>
      </div>

      <div class="card">
        {deployment.reason !== undefined && (
          <p
            class={`deploy-reason${deployment.status === "failed" ? " deploy-reason-failed" : ""}`}
          >
            {deployment.reason}
          </p>
        )}
        <dl class="detail-list deploy-details">
          <dt>Target</dt>
          <dd class={deployment.target === UNRESOLVED_TARGET ? "deploy-target-none" : ""}>
            {deploymentTargetLabel(deployment.target)}
          </dd>
          {deployment.changeId !== undefined && (
            <>
              <dt>Change</dt>
              <dd>
                <a href={`/changes/${deployment.changeId}`}>{changeTitle ?? "View the change"}</a>
              </dd>
            </>
          )}
          <dt>Commit</dt>
          <dd>
            <code class="deploy-sha-full">{deployment.commitSha}</code>
          </dd>
          {deployment.version !== undefined && (
            <>
              <dt>Version</dt>
              <dd>
                <code class="deploy-sha-full">{deployment.version}</code>
              </dd>
            </>
          )}
          {deployment.rollbackOf !== undefined && (
            <>
              <dt>Rolls back to</dt>
              <dd>
                <a href={`${base}/${deployment.rollbackOf}`}>An earlier deploy</a>
              </dd>
            </>
          )}
          {deployment.attempt > 1 && (
            <>
              <dt>Attempt</dt>
              <dd>{deployment.attempt}</dd>
            </>
          )}
          <dt>Started by</dt>
          <dd>
            <RequestedBy deployment={deployment} names={names} />
          </dd>
          {deployment.approvedBy !== undefined && (
            <>
              <dt>Approved by</dt>
              <dd>
                <ActorName type="user" id={deployment.approvedBy} names={names} />
              </dd>
            </>
          )}
          <dt>Started</dt>
          <dd>
            <Timestamp iso={deployment.createdAt} />
          </dd>
          {deployment.completedAt !== undefined && (
            <>
              <dt>Finished</dt>
              <dd>
                <Timestamp iso={deployment.completedAt} />
              </dd>
            </>
          )}
          {deployment.durationMs !== undefined && (
            <>
              <dt>Duration</dt>
              <dd>{formatDuration(deployment.durationMs)}</dd>
            </>
          )}
          {deployment.url !== undefined && (
            <>
              <dt>URL</dt>
              <dd>
                <a href={deployment.url} rel="noopener noreferrer">
                  {deployment.url}
                </a>
              </dd>
            </>
          )}
        </dl>

        {canWrite && (
          <div class="action-row">
            <RowActions deployment={deployment} />
            {/* A link to a confirmation page, not a button that acts: rolling
                back replaces what is live, and the page says what it will and
                will not do before anything happens. */}
            {canRollBackTo(deployment) && (
              <a class="btn btn-small" href={`${base}/${deployment.id}/rollback`}>
                Roll back to this deploy
              </a>
            )}
            {deployment.target === PIPELINE_TARGET && deployment.status !== "pending_approval" && (
              <a
                class="btn btn-small"
                href={`/api/deployments/${encodeURIComponent(deployment.id)}/log`}
              >
                Full log
              </a>
            )}
          </div>
        )}
      </div>

      {/* Only writers are served a log tail at all — it holds a redacted
          provider payload — so its absence is the normal case, not an error. */}
      {deployment.logTail !== undefined && (
        <div class="card">
          <h2 class="deploy-log-title">Log tail</h2>
          <p class="settings-help">
            {deployment.target === PIPELINE_TARGET
              ? "How each step ended, and the end of the last step's output."
              : "The last output from the provider, truncated and with known secret values redacted."}
          </p>
          <pre class="deploy-log">{deployment.logTail}</pre>
        </div>
      )}
    </Layout>
  );
};

interface RollbackConfirmPageProps {
  project: DeploymentsProject;
  deployment: Deployment;
  user?: PageUser;
}

/**
 * The confirmation a rollback goes through. A plain page with a plain form:
 * the only thing on it that acts is the submit button, which posts
 * `confirm=yes` to the same route an API caller uses.
 *
 * It states the one thing people assume a rollback does and it does not.
 */
export const RollbackConfirmPage: FC<RollbackConfirmPageProps> = ({
  project,
  deployment,
  user,
}) => {
  const base = `/${project.namespace}/${project.slug}/deployments`;
  return (
    <Layout title={`Roll back ${deployment.name} · ${project.name}`} user={user}>
      <ProjectHeader hasPageTitle project={project} active="deployments" canWrite={true} />
      <div class="page-header">
        <h1>Roll back {deployment.name}</h1>
      </div>
      <div class="card">
        <p>
          This starts a new deployment of <strong>{deployment.name}</strong> that puts back what
          this one deployed:
        </p>
        <dl class="detail-list">
          <dt>Commit</dt>
          <dd>
            <code class="deploy-sha-full">{deployment.commitSha}</code>
          </dd>
          {deployment.version !== undefined && (
            <>
              <dt>Version</dt>
              <dd>
                <code class="deploy-sha-full">{deployment.version}</code>
              </dd>
            </>
          )}
          <dt>Deployed</dt>
          <dd>
            <Timestamp iso={deployment.completedAt ?? deployment.createdAt} />
          </dd>
        </dl>
        <p class="deploy-reason">
          <strong>Database migrations are not undone.</strong> Migrations are forward-only: the
          earlier code is deployed against the schema as it is now. If a later migration removed or
          changed something that code relies on, rolling back will not bring it back.
        </p>
        <p class="settings-help">
          The rollback waits its turn like any deployment of this environment, replaces any
          deployment of it that is still queued or waiting for approval, and does not promote to a
          later environment. It is recorded in the audit log under your name.
        </p>
        <form
          method="post"
          action={`/api/deployments/${encodeURIComponent(deployment.id)}/rollback`}
          class="action-row"
        >
          <input type="hidden" name="confirm" value="yes" />
          <button type="submit" class="btn btn-danger">
            Roll back {deployment.name} to this deploy
          </button>
          <a class="btn" href={`${base}/${deployment.id}`}>
            Cancel
          </a>
        </form>
      </div>
    </Layout>
  );
};
