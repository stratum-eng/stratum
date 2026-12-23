import type { FC } from "hono/jsx";
import { formatReviewDollars } from "../../billing/review-cost-report";
import {
  LAYER_MODE_POLICY_LINE,
  POLICY_DOCS_URL,
  STARTER_POLICY,
} from "../../evaluation/policy-notice";
import { POLICY_SOURCE_LABELS } from "../../evaluation/policy-source";
import type { PushMirrorView } from "../../routes/mirror";
import type { ResyncNotice } from "../../routes/resync";
import type { CiMinutesView } from "../../services/ci-executor";
import {
  artifactsRepoLimitBytes,
  formatRepoBytes,
  REPO_SIZE_WARN_RATIO,
} from "../../services/import-size-check";
import type { IssueImportRun } from "../../storage/github-issue-import";
import { MERGE_FREEZE_REASON_MAX, type MergeFreezeView } from "../../storage/merge-freezes";
import type { ProjectSecretSummary } from "../../storage/project-secrets";
import { FieldError, fieldAttrs } from "../components/field-error";
import { ProjectHeader } from "../components/project-header";
import { AbsoluteTime, Timestamp } from "../components/timestamp";
import { Layout } from "../layout";
import type { GateView, ProjectGatesView } from "../project-gates";

/**
 * The repository's size against its storage limit (SI-68), as the nightly
 * backup last measured it. `unmeasured` is no measurement yet; `unavailable`
 * is a failed read, which must not look like "not measured".
 */
export type RepoSizeView =
  | { state: "measured"; bytes: number; measuredAt: string }
  | { state: "unmeasured" }
  | { state: "unavailable" };

/**
 * This month's AI reviews of the project's changes (SI-220): how many ran,
 * what they cost in total and the median per review. `notPriced` reviews
 * called a model but recorded no dollars and are in neither figure.
 * `unavailable` is a failed read, which must not look like "no reviews".
 */
export type ReviewCostView =
  | {
      state: "read";
      reviews: number;
      totalUsd: number;
      medianUsd: number | null;
      notPriced: number;
    }
  | { state: "unavailable" };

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
   * May delete the project (SI-427): its owner, or the owner or an admin of
   * the org that owns it, as the delete route allows. Absent: the owner only.
   */
  canDelete?: boolean;
  /**
   * Organizations the owner is an admin of, which a personal project can move
   * into (SI-254). Absent or empty: the card is left out.
   */
  moveTargets?: { slug: string; name: string }[];
  /** Why the last move was refused, as a sentence chosen from a fixed list. */
  moveError?: string;
  /** Absent on pages rendered without it; shown as not measured yet. */
  repoSize?: RepoSizeView;
  /**
   * This month's first-party CI minutes (SI-118). Absent when first-party CI
   * does not run for the project on this instance: the row is left out.
   */
  ciMinutes?: CiMinutesView;
  /**
   * This month's AI review count and cost (SI-220). The page is for writers
   * only, as the change page's cost figures are; absent, the row is left out.
   */
  reviewCost?: ReviewCostView;
  /**
   * The gates a change meets (SI-277), from the policy the evaluator loads.
   * Absent on pages rendered without it: the card is left out.
   */
  gates?: ProjectGatesView;
  /**
   * The project is imported from GitHub, so a policy file may belong on
   * GitHub's default branch (layer mode) rather than Stratum's.
   */
  importedFromGitHub?: boolean;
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
  /**
   * The "Delete finished workspaces" card (SI-242), present only for project
   * admins, the people its route admits. `notice` is set after a save.
   */
  workspaceCleanup?: { enabled: boolean; notice?: "on" | "off" };
  /**
   * The merge freeze card (SI-293), present only for project admins, the same
   * people its route admits. `current` is null when the freeze could not be
   * read: the card then says so rather than offering a form that might undo a
   * freeze the admin cannot see. `notice` is the outcome of the last form post.
   */
  mergeFreeze?: { current: MergeFreezeView | null; notice?: string };
  user?: { id: string; email: string; username: string } | null;
}

type MirrorState = PushMirrorView["state"];

/** Each mirror state as a status badge: its name in words and the color of its meaning. */
const MIRROR_STATE_BADGE: Record<MirrorState, { label: string; tone: string }> = {
  idle: { label: "Idle", tone: "" },
  pushing: { label: "Pushing", tone: "badge-info" },
  ok: { label: "Up to date", tone: "badge-success" },
  retrying: { label: "Retrying", tone: "badge-warning" },
  failed: { label: "Failed", tone: "badge-error" },
  diverged: { label: "Diverged", tone: "badge-warning" },
};

/** The mirror's state as a badge; a disabled mirror reads "Disabled" whatever its last state. */
const MirrorStateBadge: FC<{ mirror: PushMirrorView }> = ({ mirror }) => {
  const { label, tone } = mirror.enabled
    ? MIRROR_STATE_BADGE[mirror.state]
    : { label: "Disabled", tone: "" };
  return <span class={tone ? `badge ${tone}` : "badge"}>{label}</span>;
};

/** What the mirror's state means, after the badge that names it. */
function describeMirrorState(mirror: PushMirrorView): string {
  if (!mirror.enabled) return "Nothing is pushed.";
  switch (mirror.state) {
    case "idle":
      return mirror.pending ? "Waiting for its first push." : "Nothing to push.";
    case "pushing":
      return "A push is running now.";
    case "ok":
      return mirror.pending
        ? "Another push is queued."
        : "GitHub has everything as of the last push.";
    case "retrying":
      return `The last push failed; this is attempt ${mirror.attempts + 1}.`;
    case "failed":
      return "The next merge retries it, or resume it below.";
    case "diverged":
      return "The GitHub repository has history this project does not. Pushing is stopped until you resume the mirror.";
  }
}

/** One line describing an import run's state, counters included. */
const RunSummary: FC<{ run: IssueImportRun }> = ({ run }) => {
  const counts = `${run.issuesCreated} created, ${run.issuesUpdated} updated, ${run.commentsImported} comments, ${run.pullsSkipped} pull requests skipped`;
  switch (run.status) {
    case "queued":
      return <>Queued — waiting for the import worker.</>;
    case "running":
      return <>Running ({counts}).</>;
    case "completed":
      return (
        <>
          Completed <Timestamp iso={run.completedAt ?? run.updatedAt} /> ({counts}).
        </>
      );
    case "failed":
      return <>Failed ({counts}).</>;
  }
};

/** Whole percent of the limit used, rounded down so 79.6% never reads as 80%. */
function percentUsed(bytes: number, limit: number): number {
  return Math.max(0, Math.floor((bytes / limit) * 100));
}

/**
 * The repository size row of the General card: the figure in words, a meter
 * under it, and when it was measured (DESIGN.md › Meters).
 */
const RepoSizeValue: FC<{ size: RepoSizeView; createdAt: string }> = ({ size, createdAt }) => {
  const limit = artifactsRepoLimitBytes(createdAt);
  const limitText = formatRepoBytes(limit);
  if (size.state === "unavailable") {
    return (
      <p class="settings-help">
        The repository size could not be read just now. Reload the page to try again.
      </p>
    );
  }
  if (size.state === "unmeasured") {
    return (
      <p class="settings-help">
        Not measured yet. The nightly backup measures it; the limit is {limitText}.
      </p>
    );
  }
  const percent = percentUsed(size.bytes, limit);
  const full = size.bytes >= limit;
  const warning = !full && size.bytes >= limit * REPO_SIZE_WARN_RATIO;
  const meterClass = full
    ? "storage-meter storage-meter-full"
    : warning
      ? "storage-meter storage-meter-warning"
      : "storage-meter";
  return (
    <>
      <span class="storage-figure">
        <span>
          About {formatRepoBytes(size.bytes)} of {limitText}{" "}
          <span class="text-muted">({percent}%)</span>
        </span>
        {full && <span class="badge badge-error">Full</span>}
        {warning && <span class="badge badge-warning">Nearly full</span>}
      </span>
      <div
        class={meterClass}
        role="img"
        aria-label={`Repository storage: about ${formatRepoBytes(size.bytes)} of ${limitText}, ${percent}% used`}
      >
        <div
          class="storage-meter-fill"
          style={`width: ${Math.min(100, percent)}%`} // design-exception: computed width
        />
      </div>
      <p class="settings-help">
        {full &&
          `Storage refuses pushes once the repository reaches ${limitText}. Remove large files from its history, or move them out of the repository, to make room. `}
        {warning &&
          `Storage refuses pushes at ${limitText}. Remove large files from its history, or move them out of the repository, before it fills. `}
        Measured by the nightly backup <Timestamp iso={size.measuredAt} />.
      </p>
    </>
  );
};

/** Share of the monthly CI minutes at which the row warns, as the repository size does. */
const CI_MINUTES_WARN_RATIO = 0.8;

/** "1 minute", "12 minutes": whole minutes, rounded. */
function minutesText(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  return `${whole} ${whole === 1 ? "minute" : "minutes"}`;
}

/**
 * The CI minutes row of the General card (SI-118): this month's first-party
 * CI minutes against the project's limit, with a meter like the repository
 * size's. A job is refused once used and held minutes reach the limit, so the
 * badge and the full state count both.
 */
const CiMinutesValue: FC<{ minutes: CiMinutesView }> = ({ minutes }) => {
  if (minutes.state === "invalid") {
    return (
      <p class="settings-help">
        First-party CI jobs are refused right now: this instance's monthly minutes setting is not a
        whole number. The instance operator needs to fix it.
      </p>
    );
  }
  if (minutes.state === "unavailable") {
    return (
      <p class="settings-help">
        This month's CI minutes could not be read just now. Reload the page to try again.
      </p>
    );
  }
  const held =
    minutes.reserved >= 1
      ? ` Queued or running jobs may use up to ${minutesText(minutes.reserved)} more.`
      : "";
  if (minutes.limit === null) {
    return (
      <p class="settings-help">
        {minutesText(minutes.used)} this month. No monthly limit applies to this project.{held}
      </p>
    );
  }
  const limit = minutes.limit;
  const counted = minutes.used + minutes.reserved;
  const percent = Math.max(0, Math.floor((minutes.used / limit) * 100));
  const full = counted >= limit;
  const warning = !full && counted >= limit * CI_MINUTES_WARN_RATIO;
  const meterClass = full
    ? "storage-meter storage-meter-full"
    : warning
      ? "storage-meter storage-meter-warning"
      : "storage-meter";
  return (
    <>
      <span class="storage-figure">
        <span>
          {minutesText(minutes.used)} of {limit} <span class="text-muted">({percent}%)</span>
        </span>
        {full && <span class="badge badge-error">Limit reached</span>}
        {warning && <span class="badge badge-warning">Nearly used</span>}
      </span>
      <div
        class={meterClass}
        role="img"
        aria-label={`CI minutes this month: ${minutesText(minutes.used)} of ${limit}, ${percent}% used`}
      >
        <div
          class="storage-meter-fill"
          style={`width: ${Math.min(100, percent)}%`} // design-exception: computed width
        />
      </div>
      <p class="settings-help">
        {held.trimStart()}
        {held !== "" && " "}
        {full
          ? `New CI jobs are refused until the limit resets on ${minutes.reset} (UTC).`
          : `The limit resets on ${minutes.reset} (UTC).`}
      </p>
    </>
  );
};

const reviewsText = (count: number) => `${count} ${count === 1 ? "review" : "reviews"}`;

/**
 * The AI review row of the General card (SI-220): the calendar month so far,
 * in UTC, as the launch bar of a median under $0.06 per review is measured.
 */
const ReviewCostValue: FC<{ cost: ReviewCostView }> = ({ cost }) => {
  if (cost.state === "unavailable") {
    return (
      <p class="settings-help">
        This month's AI review cost could not be read just now. Reload the page to try again.
      </p>
    );
  }
  const notPriced =
    cost.notPriced > 0
      ? `${reviewsText(cost.notPriced)} not priced, run on the project's own key or on a model with no price. ${cost.notPriced === 1 ? "It is" : "They are"} left out of the total and the median.`
      : null;
  if (cost.reviews === 0) {
    return <p class="settings-help">{notPriced ?? "No AI reviews this month."}</p>;
  }
  return (
    <>
      <span class="storage-figure">
        <span>
          {reviewsText(cost.reviews)}, {formatReviewDollars(cost.totalUsd)} in total
        </span>
      </span>
      <p class="settings-help">
        Median {formatReviewDollars(cost.medianUsd ?? 0)} per review, this calendar month (UTC).
        {notPriced !== null && ` ${notPriced}`}
      </p>
    </>
  );
};

/** "Blocking" or "Advisory", as a badge after a gate or check's name. */
const GateBadge: FC<{ blocking: boolean }> = ({ blocking }) =>
  blocking ? <span class="badge">Blocking</span> : <span class="badge badge-info">Advisory</span>;

const GateList: FC<{ gates: GateView[] }> = ({ gates }) => (
  <ol class="settings-help settings-points">
    {gates.map((gate, index) => (
      // Two gates can share a name (two webhooks); their place in the order can't.
      <li key={`${index}-${gate.name}`}>
        <strong>{gate.name}</strong> <GateBadge blocking={gate.blocking} />
        {gate.details.length > 0 && <> {gate.details.join(" ")}</>}
        {gate.checks && gate.checks.length > 0 && (
          <ul class="settings-points">
            {gate.checks.map((check) => (
              <li key={check.name}>
                <code>{check.name}</code> <GateBadge blocking={check.blocking} />
              </li>
            ))}
          </ul>
        )}
      </li>
    ))}
  </ol>
);

/**
 * The "Gates on this project" card (SI-277): read-only, from the same policy
 * load the evaluator uses. Every string in it, the evaluator's parse error
 * included, is rendered as text, so file content in an error can't become markup.
 */
const GatesCard: FC<{ gates: ProjectGatesView; importedFromGitHub: boolean }> = ({
  gates,
  importedFromGitHub,
}) => {
  if (gates.state === "unavailable") {
    return (
      <div class="card" id="gates">
        <h3 class="settings-card-title">Gates on this project</h3>
        <p class="settings-help">
          The project's policy could not be read just now, so its gates are not shown. Reload the
          page to try again.
        </p>
      </div>
    );
  }
  return (
    <div class={gates.error !== undefined ? "card card-error" : "card"} id="gates">
      <h3 class="settings-card-title">Gates on this project</h3>
      <p class="settings-help gates-source">
        Policy: <strong>{POLICY_SOURCE_LABELS[gates.source]}</strong>
      </p>
      {gates.error !== undefined ? (
        <>
          <p class="settings-help settings-notice" role="alert">
            The policy failed to load. The evaluator reports:
          </p>
          <pre class="gates-code">
            <code>{gates.error}</code>
          </pre>
          <p class="settings-help">Until it is fixed, changes are evaluated with these gates:</p>
        </>
      ) : gates.absent ? (
        <p class="settings-help">
          There is no policy file on the default branch, so changes get only the defaults:
        </p>
      ) : gates.source === "org_default" ? (
        <p class="settings-help">
          There is no policy file on the default branch, so every change meets your organization's
          default policy, in this order. A <code>.stratum/policy.yaml</code> committed here would
          replace it entirely:
        </p>
      ) : (
        <p class="settings-help">Every change meets these gates, in this order:</p>
      )}
      <GateList gates={gates.gates} />
      {gates.anyOnePasses && (
        <p class="settings-help">
          The policy sets <code>requireAll: false</code>, so a change passes when any one gate
          passes.
        </p>
      )}
      {gates.absent && gates.error === undefined && (
        <>
          <p class="settings-help">
            The starter policy adds an advisory AI review. Commit it as{" "}
            <code>.stratum/policy.yaml</code> on the default branch.
            {importedFromGitHub && ` ${LAYER_MODE_POLICY_LINE}`}{" "}
            <a href={POLICY_DOCS_URL} target="_blank" rel="noopener noreferrer">
              How policies work
            </a>
          </p>
          <pre class="gates-code">
            <code>{STARTER_POLICY}</code>
          </pre>
        </>
      )}
    </div>
  );
};

/**
 * What the settings page says when a move was refused (SI-254), by the
 * refusal's code. The code arrives in the URL, so only these sentences can be
 * shown; anything else reads as a general failure.
 */
export const MOVE_ERROR_MESSAGES: Record<string, string> = {
  CONFIRM: "Type the project's path exactly to confirm the move.",
  NOT_ORG_ADMIN: "You need to be an admin of that organization to move a project into it.",
  ORG_NOT_FOUND: "That organization doesn't exist.",
  ALREADY_IN_ORG: "This project already belongs to an organization.",
  TARGET_TAKEN: "That organization already has a project with this name.",
  CHANGE_EVALUATING: "A change is still being evaluated. Move the project once it finishes.",
  IMPORT_RUNNING: "An import or sync is still running. Move the project once it finishes.",
  GITHUB_NOT_LINKED:
    "This project is linked to a GitHub repository. Link that GitHub account's Stratum App installation to the organization first, in the organization's settings.",
  PRIVATE_LIMIT: "The organization has reached its limit of private projects.",
  TARGET_DELETING: "This project is being deleted.",
  MOVE_IN_PROGRESS:
    "This project is already being moved into another organization. Try again once that move finishes.",
  MOVE_UNAVAILABLE: "The move couldn't start just now. Try again.",
};

export function moveErrorMessage(code: string | undefined): string | undefined {
  if (code === undefined || code === "") return undefined;
  // Own keys only: the code comes from the query string, and `__proto__` or
  // `constructor` must not reach the page as anything but the fallback.
  return Object.hasOwn(MOVE_ERROR_MESSAGES, code)
    ? MOVE_ERROR_MESSAGES[code]
    : "The project couldn't be moved. Try again.";
}

export const ProjectSettingsPage: FC<ProjectSettingsProps> = ({
  project,
  isOwner,
  canDelete = isOwner,
  moveTargets,
  moveError,
  repoSize,
  ciMinutes,
  reviewCost,
  secrets,
  secretsUnavailable,
  canManageSecrets,
  secretError,
  secretErrorField,
  issueImport,
  mirror,
  mirrorUnavailable,
  resync,
  workspaceCleanup,
  mergeFreeze,
  gates,
  importedFromGitHub = false,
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
    <Layout title={`Settings · ${project.name}`} user={user}>
      <ProjectHeader project={project} active="settings" canWrite={true} />

      <div class="card">
        <h3 class="settings-card-title">General</h3>
        <dl class="detail-list">
          <dt>Name</dt>
          <dd>{project.name}</dd>
          <dt>Path</dt>
          <dd>
            {project.namespace}/{project.slug}
          </dd>
          <dt>Visibility</dt>
          <dd>{project.visibility === "public" ? "Public" : "Private"}</dd>
          <dt>Created</dt>
          <dd>
            <Timestamp iso={project.createdAt} />
          </dd>
          <dt>Repository size</dt>
          <dd>
            <RepoSizeValue
              size={repoSize ?? { state: "unmeasured" }}
              createdAt={project.createdAt}
            />
          </dd>
          {ciMinutes && (
            <>
              <dt>CI minutes this month</dt>
              <dd>
                <CiMinutesValue minutes={ciMinutes} />
              </dd>
            </>
          )}
          {reviewCost && (
            <>
              <dt>AI review this month</dt>
              <dd>
                <ReviewCostValue cost={reviewCost} />
              </dd>
            </>
          )}
        </dl>
      </div>

      {gates && <GatesCard gates={gates} importedFromGitHub={importedFromGitHub} />}

      {project.sourceUrl && (
        <div class="card">
          <h3 class="settings-card-title">Upstream sync</h3>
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

      {workspaceCleanup && (
        <div class="card" id="workspaces">
          <h3 class="settings-card-title">Workspaces</h3>
          {workspaceCleanup.notice !== undefined && (
            <p class="settings-help">
              {workspaceCleanup.notice === "on"
                ? "Saved. Finished workspaces will be deleted a week after their change merges."
                : "Saved. Finished workspaces will be kept until they are 30 days old."}
            </p>
          )}
          <form
            method="post"
            action={`/api/projects/${project.namespace}/${project.slug}/workspace-cleanup`}
            class="settings-stack-form"
          >
            <label class="checkbox-label">
              <input type="checkbox" name="enabled" checked={workspaceCleanup.enabled} />
              Delete finished workspaces after 7 days
            </label>
            <p class="settings-help">
              A workspace is deleted a week after its change merges, if nothing was pushed to it
              since and no other change is open on it. Every workspace is deleted after 30 days
              without an open change, whatever this says.
            </p>
            <div class="action-row">
              <button type="submit" class="btn">
                Save
              </button>
            </div>
          </form>
        </div>
      )}

      {mergeFreeze && <MergeFreezeCard project={project} mergeFreeze={mergeFreeze} />}

      {mirrorUnavailable && (
        <div class="card" id="mirror">
          <h3 class="settings-card-title">GitHub mirror</h3>
          <p class="settings-help" role="alert">
            The mirror's settings could not be read just now, so they are not shown and cannot be
            changed from this page, and the resync control is not shown either. Nothing has been
            changed. Reload the page to try again.
          </p>
        </div>
      )}

      {mirror && (
        <div class="card" id="mirror">
          <h3 class="settings-card-title">GitHub mirror</h3>
          <p class="settings-help">Keep a read-only copy of this project on GitHub.</p>
          <ul class="settings-help settings-points">
            <li>
              After every merge, Stratum pushes <code>{mirror.defaultBranch}</code> and the
              project's tags to the repository below.
            </li>
            <li>It only fast-forwards: it never force-pushes or deletes a branch or tag there.</li>
            <li>
              While it is enabled, the project does not sync from its source or open GitHub pull
              requests.
            </li>
          </ul>
          {mirror.notice !== undefined && <p class="settings-help">{mirror.notice}</p>}
          {mirror.current && (
            <dl class="detail-list">
              <dt>Status</dt>
              <dd class="mirror-status">
                <MirrorStateBadge mirror={mirror.current} />{" "}
                <span>{describeMirrorState(mirror.current)}</span>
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
                    {mirror.current.lastPushedAt !== null && (
                      <>
                        {" "}
                        <Timestamp iso={mirror.current.lastPushedAt} />
                      </>
                    )}
                  </>
                ) : (
                  "Nothing yet"
                )}
              </dd>
              {mirror.current.lastAttemptAt !== null && (
                <>
                  <dt>Last attempt</dt>
                  <dd>
                    <Timestamp iso={mirror.current.lastAttemptAt} />
                  </dd>
                </>
              )}
              {mirror.current.nextAttemptAt !== null && (
                <>
                  <dt>Next retry</dt>
                  <dd>
                    <AbsoluteTime iso={mirror.current.nextAttemptAt} />
                  </dd>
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
            class="mirror-form"
          >
            <div class="mirror-field">
              <label for="mirror-repo">GitHub repository</label>
              <input
                id="mirror-repo"
                type="text"
                name="repo"
                placeholder="owner/repository"
                value={mirror.current?.repo ?? ""}
                required
                autocomplete="off"
              />
            </div>
            <div class="mirror-field">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  name="enabled"
                  checked={mirror.current ? mirror.current.enabled : true}
                />
                Enabled
              </label>
            </div>
            <div class="mirror-field">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  name="acceptPullRequests"
                  aria-describedby="mirror-prs-help"
                  checked={mirror.current?.acceptPullRequests ?? false}
                />
                Accept pull requests
              </label>
              <p class="settings-help mirror-field-help" id="mirror-prs-help">
                A pull request opened against <code>{mirror.defaultBranch}</code> on the mirror
                becomes an external change here. Nothing runs on it, and it cannot merge, until a
                maintainer imports it. Needs the GitHub App's Pull requests permission (read and
                write) and its Pull request webhook event.
              </p>
            </div>
            <div class="mirror-field">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  name="autoImportDependencyUpdates"
                  aria-describedby="mirror-deps-help"
                  checked={mirror.current?.autoImportDependencyUpdates ?? false}
                />
                Import dependency updates automatically
              </label>
              <p class="settings-help mirror-field-help" id="mirror-deps-help">
                Needs Accept pull requests. A pull request from Dependabot or Renovate is imported
                without a maintainer when every commit in it is the bot's own and verified, and it
                changes only dependency manifests and lockfiles. It is then evaluated, checked and
                merged like any other change: merging still needs whatever your policy asks for.
                GitHub Actions updates and anything else stay manual.
              </p>
            </div>
            <div class="mirror-field">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  name="requireContributorAgreement"
                  aria-describedby="mirror-cla-help"
                  checked={mirror.current?.requireContributorAgreement ?? false}
                />
                Require a contributor agreement
              </label>
              <p class="settings-help mirror-field-help" id="mirror-cla-help">
                The maintainer importing a pull request must confirm that its author has agreed to
                the project's contributor agreement. The confirmation is recorded in the audit log.
              </p>
            </div>
            <div>
              <button type="submit" class="btn btn-primary">
                {mirror.current ? "Save mirror" : "Set up mirror"}
              </button>
            </div>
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
          <h3 class="settings-card-title">Break-glass: resync from GitHub</h3>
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
              class="settings-stack-form"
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
              <div class="mirror-field">
                <label for="resync-confirm">Confirm repository</label>
                <input
                  id="resync-confirm"
                  type="text"
                  name="confirm"
                  placeholder={resync.source.repo}
                  required
                  autocomplete="off"
                />
              </div>
              <div class="mirror-field">
                <label for="resync-expected-sha">Expected commit (optional)</label>
                <input
                  id="resync-expected-sha"
                  type="text"
                  name="expected_sha"
                  placeholder="Full 40-character SHA of the commit you reviewed"
                  pattern="[0-9a-fA-F]{40}"
                  autocomplete="off"
                />
              </div>
              <div>
                <button type="submit" class="btn btn-danger">
                  Resync from GitHub
                </button>
              </div>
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
          <h3 class="settings-card-title">Import GitHub issues</h3>
          <p class="settings-help">
            Copy the issues of <code>{issueImport.githubRepo}</code> — titles, descriptions, state,
            labels and comments, each linked back to GitHub — into this project's issue tracker.
            Pull requests are skipped. Running it again updates what was already imported instead of
            duplicating it, so you can catch up right before switching over.
          </p>
          {issueImport.notice !== undefined && <p class="settings-help">{issueImport.notice}</p>}
          {issueImport.latestRun && (
            <p class="settings-help">
              Last import: <RunSummary run={issueImport.latestRun} />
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
        <h3 class="settings-card-title">Webhooks</h3>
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
        <h3 class="settings-card-title">Deployments</h3>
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
          <h3 class="settings-card-title">Deploy secrets</h3>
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
            <p class="settings-help settings-help-error settings-after-form">
              Could not load this project's secrets. They are still stored — this is a read failure,
              not an empty list. Reload the page; adding a secret under an existing name would
              replace it.
            </p>
          ) : secrets === undefined || secrets.length === 0 ? (
            <p class="settings-help settings-after-form">
              No deploy secrets stored for this project.
            </p>
          ) : (
            <ul class="secret-list settings-after-form">
              {secrets.map((secret) => (
                <li key={secret.name} class="secret-row">
                  <div class="secret-row-main">
                    <span class="secret-row-name">{secret.name}</span>
                    <span class="secret-row-meta">
                      Added <Timestamp iso={secret.createdAt} /> · updated{" "}
                      <Timestamp iso={secret.updatedAt} />
                    </span>
                  </div>
                  <form
                    method="post"
                    action={`${secretsApi}/${encodeURIComponent(secret.name)}/delete`}
                  >
                    <button type="submit" class="btn btn-danger">
                      Delete
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {isOwner && moveTargets !== undefined && moveTargets.length > 0 && (
        <div class="card" id="move">
          <h3 class="settings-card-title">Move to an organization</h3>
          <p>
            Moves this project into an organization you administer, keeping its repository,
            branches, workspaces, changes, issues, settings and secrets.
          </p>
          <ul class="settings-help">
            <li>Every member of the organization can see it, at the level their team grants.</li>
            <li>Every token bound to the organization can reach it.</li>
            <li>
              Links, API calls and git remotes that use{" "}
              <code>
                {project.namespace}/{project.slug}
              </code>{" "}
              forward to the new path until someone creates a project there.
            </li>
            <li>It can't be moved back out of the organization from here.</li>
          </ul>
          {moveError !== undefined && (
            <p class="settings-help settings-help-error" role="alert">
              {moveError}
            </p>
          )}
          <form method="post" action={`/api/projects/${project.namespace}/${project.slug}/move`}>
            <label for="move-org">Organization</label>
            <select id="move-org" name="org" required>
              {moveTargets.map((org) => (
                <option key={org.slug} value={org.slug}>
                  {org.name} (@{org.slug})
                </option>
              ))}
            </select>
            <label for="move-confirm">
              Type{" "}
              <code>
                {project.namespace}/{project.slug}
              </code>{" "}
              to confirm
            </label>
            <input
              id="move-confirm"
              type="text"
              name="confirm"
              required
              autocomplete="off"
              placeholder={`${project.namespace}/${project.slug}`}
            />
            <button type="submit" class="btn">
              Move project
            </button>
          </form>
        </div>
      )}

      {canDelete && (
        <div class="card danger-zone">
          <h3 class="settings-card-title">Danger zone</h3>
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

/**
 * Freeze or lift merges into the project (SI-293). Two forms, one per state,
 * so the button always says exactly what pressing it does.
 */
const MergeFreezeCard: FC<{
  project: { namespace: string; slug: string };
  mergeFreeze: NonNullable<ProjectSettingsProps["mergeFreeze"]>;
}> = ({ project, mergeFreeze }) => {
  const action = `/api/projects/${project.namespace}/${project.slug}/merge-freeze`;
  const current = mergeFreeze.current;
  return (
    <div class="card" id="merge-freeze">
      <h3 class="settings-card-title">Merge freeze</h3>
      <p class="settings-help">
        Stop every merge into this project while a cutover or a rollback runs. While merges are
        frozen, nobody can merge a change here, people or agents, and force does not get past it.
        Turning it on and off is recorded in the audit log.
      </p>
      {mergeFreeze.notice !== undefined && <p class="settings-help">{mergeFreeze.notice}</p>}
      {current === null ? (
        <p class="settings-help settings-help-error" role="alert">
          Whether merges are frozen could not be read just now, so the freeze cannot be changed from
          this page. Nothing has been changed. Reload the page to try again.
        </p>
      ) : current.frozen ? (
        <>
          <dl class="detail-list">
            <dt>Status</dt>
            <dd>
              <span class="badge badge-rejected">Frozen</span>
            </dd>
            <dt>Frozen by</dt>
            <dd>{current.frozenBy !== null ? `@${current.frozenBy}` : "A former admin"}</dd>
            {current.frozenAt !== null && (
              <>
                <dt>Since</dt>
                <dd>
                  <Timestamp iso={current.frozenAt} />
                </dd>
              </>
            )}
            {current.reason !== null && (
              <>
                <dt>Reason</dt>
                <dd>{current.reason}</dd>
              </>
            )}
          </dl>
          <form method="post" action={action} class="settings-stack-form">
            <input type="hidden" name="frozen" value="false" />
            <div class="action-row">
              <button type="submit" class="btn btn-primary">
                Lift the freeze
              </button>
            </div>
          </form>
        </>
      ) : (
        <form method="post" action={action} class="settings-stack-form">
          <input type="hidden" name="frozen" value="true" />
          <div class="mirror-field">
            <label for="merge-freeze-reason">Reason (optional)</label>
            <input
              id="merge-freeze-reason"
              type="text"
              name="reason"
              maxlength={MERGE_FREEZE_REASON_MAX}
              placeholder="Forge mode cutover"
              autocomplete="off"
            />
          </div>
          <div class="action-row">
            <button type="submit" class="btn btn-danger">
              Freeze merges
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
