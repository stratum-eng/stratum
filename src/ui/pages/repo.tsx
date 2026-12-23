import type { FC } from "hono/jsx";
import {
  LAYER_MODE_POLICY_LINE,
  POLICY_DOCS_URL,
  STARTER_POLICY,
} from "../../evaluation/policy-notice";
import type { ProjectSetupChecklist } from "../../services/project-setup";
import type { GitProvider, ImportProgress } from "../../types";
import { toneBadgeClass } from "../change-status";
import { FileTree } from "../components/file-tree";
import { ImportProgressCard } from "../components/import-progress";
import { ProjectHeader } from "../components/project-header";
import { ProjectSetupCard } from "../components/project-setup-card";
import { Timestamp } from "../components/timestamp";
import { buildFileTree } from "../file-tree";
import { Layout } from "../layout";
import { renderMarkdown } from "../markdown";
import { syncStateLabels } from "../status-labels";
import { BranchSwitcher } from "./branches";

interface RepoProps {
  project: {
    name: string;
    namespace: string;
    slug: string;
    visibility?: string;
    ownerType?: "user" | "org" | "agent";
    remote: string;
    createdAt: string;
    sourceUrl?: string;
    sourceProvider?: GitProvider;
    sourceOwner?: string;
    sourceRepo?: string;
    lastSyncedAt?: string;
    lastSyncedCommit?: string;
    lastSyncStatus?: "success" | "failed" | "in_progress" | "idle";
    lastSyncError?: string;
    autoSyncEnabled?: boolean;
  };
  files: string[];
  /**
   * True when the repository listing could not be read (clone/auth/API failure)
   * rather than genuinely being empty. Both cases arrive as `files: []`, but
   * only the second means "this project has no content".
   */
  filesUnavailable?: boolean;
  /** The tree has more files than Stratum lists, so the page shows a notice instead. */
  treeTooLarge?: boolean;
  /** The project's git URL, offered in the too-large notice. */
  cloneUrl?: string;
  log: Array<{ sha: string; message: string; author: string; timestamp: number }>;
  readme?: string | null;
  user?: { id: string; email: string; username: string } | null;
  importProgress?: ImportProgress | null;
  syncStatus?: {
    hasUpdates?: boolean;
    commitsBehind?: number;
    latestCommit?: string;
    lastCheckedAt?: string;
  } | null;
  canSync?: boolean;
  isOwner?: boolean;
  /** Whether the viewer can open project settings (shows the Settings tab). */
  canWrite?: boolean;
  /** Per-request CSP nonce, threaded to every script-rendering child. */
  nonce: string;
  /** Branch this tree and log were read from, or `undefined` for the default
   * branch — whose links stay bare, see `refQuery`. Threaded into every file
   * link so browsing does not silently drop back to the default branch. */
  refName?: string;
  /** The project's default branch, so the switcher can show what `refName:
   * undefined` actually means. */
  defaultBranch?: string;
  /** Branch names for the switcher. Empty hides it — the listing is best-effort
   * and its failure must not take the repo page down. */
  branchNames?: string[];
  /**
   * Set when this is a cached view of an earlier commit, served while a
   * background read catches it up: the commit the view shows. Rendered as a
   * notice so a reader who just pushed knows why their change is not here yet.
   */
  behindAt?: string;
  /**
   * The project is imported from GitHub and no GitHub App installation linked
   * to its owner covers the repository, so promotion can't open a pull
   * request (SI-227). Only set for viewers who can write: they are the ones
   * who can fix it.
   */
  githubAppMissing?: boolean;
  /**
   * The default branch has no policy file (SI-228), read from the file list
   * this page already has, so changes get the secret scan and size limits
   * only. Shown to writers, who can add one.
   */
  policyAbsent?: boolean;
  /**
   * The project is imported from GitHub (SI-277): the no-policy notice then
   * says that in layer mode the file goes on GitHub's default branch.
   */
  importedFromGitHub?: boolean;
  /**
   * The "Set up this project" card (SI-449), for project admins on the
   * default branch while it is open.
   */
  setupChecklist?: ProjectSetupChecklist;
  /** The outcome of dismissing that card, from the redirect back here. */
  setupNotice?: "dismissed" | "failed";
}

/** Drops a trailing "<email>" by string search, not a pattern, so no tag-like text survives. */
function authorName(author: string): string {
  const open = author.indexOf("<");
  const close = open === -1 ? -1 : author.indexOf(">", open);
  return (close === -1 ? author : author.slice(0, open) + author.slice(close + 1)).trim();
}

function truncateCommit(sha?: string): string {
  if (!sha) return "Unknown";
  return sha.slice(0, 7);
}

/**
 * The project overview: file tree, recent commits, README, and the import and
 * sync cards.
 *
 * Branch-aware (#181): `refName` names the branch being browsed and is absent
 * on the default branch, so the common URL is unchanged. `branchNames` feeds
 * the switcher and may hold only the current branch — the listing is
 * best-effort and is deliberately skipped when the page was served from the KV
 * snapshot, which is the path that must stay free of git work.
 */
export const RepoPage: FC<RepoProps> = ({
  project,
  files,
  filesUnavailable,
  treeTooLarge,
  cloneUrl,
  log,
  readme,
  user,
  importProgress,
  syncStatus,
  canSync,
  isOwner,
  canWrite,
  nonce,
  refName,
  defaultBranch,
  branchNames = [],
  behindAt,
  githubAppMissing,
  policyAbsent,
  importedFromGitHub,
  setupChecklist,
  setupNotice,
}) => {
  const hasSource = !!project.sourceUrl;
  const currentRef = refName ?? defaultBranch;
  // #304: an empty repo offered a live "Sync Now" button beside "Not synced"
  // and an in-progress import badge — three claims that could not all be true.
  // A failed listing also yields no files, but that is the one moment a user
  // most needs Sync Now, so it must not be mistaken for an empty repo.
  const hasContent = files.length > 0 || filesUnavailable === true || treeTooLarge === true;
  const isSyncing = project.lastSyncStatus === "in_progress";
  const hasUpdates = syncStatus?.hasUpdates;
  const syncFailed = project.lastSyncStatus === "failed";
  const syncStates = syncStateLabels({
    lastSyncStatus: project.lastSyncStatus,
    hasUpdates,
    lastSyncedAt: project.lastSyncedAt,
  });

  return (
    <Layout title={project.name} user={user}>
      <ProjectHeader project={project} active="code" canWrite={canWrite ?? isOwner}>
        {hasSource && canSync && hasContent && (
          <form
            method="post"
            action={`/api/projects/${project.namespace}/${project.slug}/sync`}
            style={{ display: "inline" }}
          >
            <button
              type="submit"
              class={`btn ${hasUpdates ? "btn-primary" : "btn-secondary"}`}
              disabled={isSyncing}
            >
              {isSyncing ? (
                <>
                  <span class="spinner-small" /> Syncing…
                </>
              ) : hasUpdates ? (
                <>
                  Sync now{" "}
                  {syncStatus?.commitsBehind
                    ? `(${syncStatus.commitsBehind} commit${syncStatus.commitsBehind > 1 ? "s" : ""} behind)`
                    : ""}
                </>
              ) : (
                <>Sync now</>
              )}
            </button>
          </form>
        )}
        {currentRef !== undefined && (
          <BranchSwitcher
            action={`/${project.namespace}/${project.slug}`}
            branchNames={branchNames}
            currentRef={currentRef}
            defaultBranch={defaultBranch}
            allBranchesHref={`/${project.namespace}/${project.slug}/branches`}
          />
        )}
      </ProjectHeader>

      {/* Sync status: one line under the header, not a card above the files. */}
      {hasSource && (
        <div class={`repo-sync-line${syncFailed ? " repo-sync-failed" : ""}`}>
          <span>
            {project.sourceOwner && project.sourceRepo ? "Forked from" : "Synced from"}{" "}
            <a href={project.sourceUrl} target="_blank" rel="noopener noreferrer">
              {project.sourceOwner && project.sourceRepo
                ? `${project.sourceOwner}/${project.sourceRepo}`
                : project.sourceUrl?.replace(/^https?:\/\//, "")}
            </a>
          </span>
          {syncStates.map((state) => (
            <span key={state.label} class={toneBadgeClass(state.tone)}>
              {state.label}
            </span>
          ))}
          {(project.lastSyncedAt || project.autoSyncEnabled) && (
            <span class="repo-sync-when">
              {project.lastSyncedAt && (
                <>
                  synced <Timestamp iso={project.lastSyncedAt} />
                  {project.lastSyncedCommit && (
                    <>
                      {" at "}
                      <code>{truncateCommit(project.lastSyncedCommit)}</code>
                    </>
                  )}
                </>
              )}
              {project.lastSyncedAt && project.autoSyncEnabled && " · "}
              {project.autoSyncEnabled && "auto-sync on"}
            </span>
          )}
          {project.lastSyncError && (
            <p class="repo-sync-error">
              {project.lastSyncError.slice(0, 200)}
              {project.lastSyncError.length > 200 ? "…" : ""}
            </p>
          )}
        </div>
      )}

      {setupNotice === "dismissed" && (
        <output class="page-notice">
          The setup card is dismissed. It won't show on this project again.
        </output>
      )}
      {setupNotice === "failed" && (
        <output class="page-notice">
          The setup card couldn't be dismissed just now. Try again.
        </output>
      )}

      {setupChecklist && project.namespace && project.slug && (
        <ProjectSetupCard
          checklist={setupChecklist}
          namespace={project.namespace}
          slug={project.slug}
        />
      )}

      {githubAppMissing && hasSource && project.sourceProvider === "github" && (
        <output class="page-notice repo-github-app-notice">
          Connect GitHub so Stratum can open pull requests. Install the Stratum GitHub App on{" "}
          {project.sourceOwner && project.sourceRepo
            ? `${project.sourceOwner}/${project.sourceRepo}`
            : "this repository"}{" "}
          and link it to this project's owner. <a href="/github/app/setup">Set up the GitHub App</a>
        </output>
      )}

      {hasSource && canSync && files.length > 0 && project.sourceProvider === "github" && (
        <div class="card" style={{ marginTop: "1rem" }}>
          <h3 style={{ marginTop: 0 }}>Prepare a pull request</h3>
          <p style={{ color: "#aaa", marginBottom: "1rem" }}>
            Your changes in <strong>{project.name}</strong> can be pushed back to{" "}
            <a href={project.sourceUrl} target="_blank" rel="noopener noreferrer">
              {project.sourceOwner && project.sourceRepo
                ? `${project.sourceOwner}/${project.sourceRepo}`
                : project.sourceUrl?.replace(/^https?:\/\//, "")}
            </a>{" "}
            as a pull request. Open your Changes to review and push.
          </p>
          <a href={`/${project.namespace}/${project.slug}/changes`} class="btn btn-primary">
            Open changes
          </a>
        </div>
      )}

      {hasSource && canSync && files.length > 0 && project.sourceProvider !== "github" && (
        <div class="card" style={{ marginTop: "1rem" }}>
          <h3 style={{ marginTop: 0 }}>Review your changes</h3>
          <p style={{ color: "#aaa", marginBottom: "1rem" }}>
            View and manage your changes before pushing them upstream.
          </p>
          <a href={`/${project.namespace}/${project.slug}/changes`} class="btn btn-primary">
            Open changes
          </a>
        </div>
      )}

      {importProgress && (
        <ImportProgressCard
          namespace={importProgress.namespace}
          slug={importProgress.slug}
          status={importProgress.status}
          progress={importProgress.progress}
          logs={importProgress.logs}
          errors={importProgress.errors}
          sourceUrl={importProgress.sourceUrl}
          branch={importProgress.branch}
          nonce={nonce}
        />
      )}

      {/* A view still behind the branch may predate a policy added since (SI-228). */}
      {policyAbsent && !behindAt && (
        <div class="card repo-no-policy">
          <h3>No policy file</h3>
          <p>
            The only evaluators on changes are the secret scan and the default size limits. Commit
            this as <code>.stratum/policy.yaml</code> on the default branch to add AI review.{" "}
            <a href={POLICY_DOCS_URL} target="_blank" rel="noopener noreferrer">
              How policies work
            </a>
          </p>
          {importedFromGitHub && <p class="repo-no-policy-layer">{LAYER_MODE_POLICY_LINE}</p>}
          <pre>
            <code>{STARTER_POLICY}</code>
          </pre>
        </div>
      )}

      {behindAt && (
        <output class="repo-behind-notice">
          Showing commit <code>{behindAt.slice(0, 7)}</code> while newer changes load. Refresh in a
          few seconds to see them.
        </output>
      )}

      {treeTooLarge && (
        <div class="page-notice repo-too-large-notice" role="status">
          This repository is too large for Stratum to list in the browser (over 200,000 files and
          folders, or over 500 folders when it has to be read folder by folder), so the file list
          and README are not shown here. Changes, reviews and merges still work. To browse it, clone
          it and open it locally.
          {cloneUrl && (
            <p>
              <code class="file-path">git clone {cloneUrl}</code>
            </p>
          )}
        </div>
      )}

      {!treeTooLarge && (
        <div class="repo-layout">
          <div class="repo-sidebar">
            <div class="card">
              <h2>Files</h2>
              <FileTree
                nodes={buildFileTree(files)}
                namespace={project.namespace}
                slug={project.slug}
                nonce={nonce}
                refName={refName}
              />
            </div>
          </div>

          <div class="repo-main">
            {readme && (
              <div class="card readme-card">
                <h2>README</h2>
                {/* renderMarkdown() runs marked then sanitize-html — safe to inject */}
                <div
                  class="markdown-body"
                  dangerouslySetInnerHTML={{
                    __html: renderMarkdown(readme, {
                      links: {
                        repo: `/${project.namespace}/${project.slug}`,
                        ref: refName,
                        dir: "",
                        files: new Set(files),
                      },
                      anchors: true,
                      // Under the card's "README" <h2>, below the page's <h1> (SI-25).
                      headingOffset: 2,
                    }),
                  }}
                />
              </div>
            )}

            <div class="card">
              <h2>Recent commits</h2>
              {log.length === 0 ? (
                <div class="empty-state">
                  <p>No commits yet.</p>
                </div>
              ) : (
                <table class="table table-stack commit-table">
                  <thead>
                    <tr>
                      <th scope="col" class="commit-sha">
                        SHA
                      </th>
                      <th scope="col">Message</th>
                      <th scope="col" class="commit-author">
                        Author
                      </th>
                      <th scope="col" class="commit-date">
                        Date
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {log.map((commit) => (
                      <tr key={commit.sha}>
                        <td class="mono commit-sha">{commit.sha.slice(0, 7)}</td>
                        <td class="commit-message cell-primary">{commit.message.split("\n")[0]}</td>
                        <td class="commit-author">{authorName(commit.author)}</td>
                        <td class="commit-date">
                          {Number.isFinite(commit.timestamp) && (
                            <Timestamp iso={new Date(commit.timestamp * 1000).toISOString()} />
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
};
