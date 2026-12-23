import type { Context } from "hono";
import { Hono } from "hono";
import { fetchInviteCodes, referralServiceConfigured } from "../beta/gate";
import { loadUsageBanner, type UsageBannerNotice } from "../billing/usage-banner";
import { buildUsageReport } from "../billing/usage-report";
import { POLICY_FILE_PATHS, policyFileMissing } from "../evaluation/policy-notice";
import { appCoverage } from "../github/app-auth";
import { githubRepoKey } from "../github/issue-import";
import { toExternalPullRequestView } from "../github/mirror-pulls";
import { reconcileOnView } from "../github/pr-reconcile";
import { resolveResyncSource, resyncSourceRepo } from "../github/resync";
import { resolveGitHubRepo } from "../github/sync";
import { cannotMintLegacyCredential } from "../middleware/auth";
import { setHtmlSecurityHeaders } from "../middleware/security-headers";
import { NO_ANALYTICS_HEADER } from "../middleware/web-analytics";
import { awaitingForViewer, awaitingIn, listDashboardCandidates } from "../services/awaiting-you";
import { type ChangeDiffView, loadChangeDiff } from "../services/change-diff";
import {
  type ChangeNotificationPrefs,
  getChangeNotificationPrefs,
  setChangeNotificationPrefs,
} from "../services/change-notifications";
import { CI_DEADLINE_ALLOWANCE_MS, ciMinutesView } from "../services/ci-executor";
import { readConnectionReset } from "../services/github-grant-revoke-guard";
import { userConnectionConfig } from "../services/github-pr-author";
import { orgDefaultPolicyCovers } from "../services/org-default-policy";
import {
  credentialMintRefusalMessage,
  mintFactorsOf,
  orgBlockingCredentialMint,
} from "../services/org-second-factor";
import {
  checkTokenLifetimeForMint,
  tokenLifetimeMintRefusalMessage,
} from "../services/org-token-lifetime";
import {
  buildProjectSetupChecklist,
  type ProjectSetupChecklist,
  readProjectSetupClosed,
} from "../services/project-setup";
import { reviewJobBudgetMinutes } from "../services/review-job";
import { notifySecurityEvent } from "../services/security-notices";
import {
  type BindingRequest,
  describeTokenBindings,
  parseBindingRequest,
  resolveBindingRequest,
} from "../services/token-binding";
import { deletesFinishedWorkspaces } from "../services/workspace-cleanup";
import { NO_ACTOR_NAMES, resolveActorNames } from "../storage/actor-names";
import { createAgent, deleteAgent, getAgent, listAgents } from "../storage/agents";
import {
  type ApiTokenSummary,
  createApiToken,
  listApiTokens,
  MAX_TOKEN_EXPIRY_DAYS,
  MIN_TOKEN_EXPIRY_DAYS,
  revokeApiToken,
} from "../storage/api-tokens";
import {
  FILE_TOO_LARGE,
  kvTagDetailCache,
  kvTreeListingCache,
  loadRepoViewPreferNative,
  readFileBytesNative,
  TREE_TOO_LARGE,
} from "../storage/artifacts-reads";
import { recordAudit } from "../storage/audit";
import {
  kvTipDateStore,
  nativeTipDateReader,
  orderBranchesByRecency,
} from "../storage/branch-recency";
import {
  countChangesByState,
  listChangeAuthors,
  listChangePage,
  loadChangeListFacts,
} from "../storage/change-list";
import { findOverlappingChanges } from "../storage/change-overlap";
import { listComments, listReviews } from "../storage/change-reviews";
import { getChange, getChangesByIds } from "../storage/changes";
import { ciMinutesUsedSince, latestChecksForRevision, toCheckRunView } from "../storage/checks";
import { getChangeCostSummary, projectReviewCostView } from "../storage/costs";
import { getDeployment, listDeployments } from "../storage/deployments";
import { listEvalRuns } from "../storage/eval-runs";
import { listProjectEvents } from "../storage/events";
import { getExternalPullRequestByChange } from "../storage/external-pull-requests";
import type { ChangeCommit, RefResolutionFailure } from "../storage/git-ops";
import {
  freshRepoToken,
  listRepoBranches,
  listRepoTags,
  resolveBranchRef,
} from "../storage/git-ops";
import { listInstallationsVisibleTo, projectPrincipal } from "../storage/github-installations";
import { getLatestIssueImportRun, type IssueImportRun } from "../storage/github-issue-import";
import { getConnectionSummary } from "../storage/github-user-connections";
import { getImportProgress } from "../storage/imports";
import { listIssueComments } from "../storage/issue-comments";
import { getLabelsForIssues, listIssueLabels } from "../storage/issue-labels";
import { getIssueByNumber, listIssues } from "../storage/issues";
import { getMergeFreeze, type MergeFreezeView, toMergeFreezeView } from "../storage/merge-freezes";
import { listGrantsForUser, type OAuthGrantSummary, revokeGrantForUser } from "../storage/oauth";
import {
  getOrg,
  getOrgBySlug,
  getOrgMemberRole,
  isOrgMember,
  listAdminOrgsForUser,
  listOrgsForUser,
} from "../storage/orgs";
import { prReviewState, readPrReviews } from "../storage/pr-review-state";
import { projectForChange } from "../storage/project-for-change";
import { ownerHasClaims, usernameNamespaceTaken } from "../storage/project-namespace";
import { listSecretNames } from "../storage/project-secrets";
import { getProvenance } from "../storage/provenance";
import { getPushMirror, pushMirrorMode } from "../storage/push-mirrors";
import { lazyRepoToken } from "../storage/repo-refs";
import { getRepoSize } from "../storage/repo-size";
import { readRepoSnapshot } from "../storage/repo-snapshot";
import {
  claimRepoViewRefresh,
  type RepoViewCacheProject,
  readRepoViewCache,
  releaseRepoViewRefresh,
  writeRepoViewCache,
} from "../storage/repo-view-cache";
import { type FindingVerdict, isFindingLine, listChangeFeedback } from "../storage/review-feedback";
import { findOpenReviewerJob } from "../storage/reviewer-jobs";
import {
  getProject,
  getProjectByPath,
  getWorkspace,
  listProjectsByNamespace,
  listWorkspaces,
} from "../storage/state";
import { getProjectSourceUrl, getSyncHistory, getSyncStatus } from "../storage/sync";
import { usagePeriod } from "../storage/usage";
import {
  disableLegacyToken,
  getUser,
  renameUser,
  rotateUserToken,
  setUserDisplayName,
  setUserTelemetryOptOut,
} from "../storage/users";
import type { ApiTokenScope, Change, CommitLogEntry, Env, ProjectEntry } from "../types";
import { getUserNamespace, projectDefaultBranch } from "../types";
import {
  CHANGES_PAGE_SIZE,
  groupChangeRows,
  parseChangeListFilters,
  toChangeRowView,
} from "../ui/change-list-view";
import { parseUnifiedDiff } from "../ui/components/diff-view";
import { getFileContent, isValidFilePath } from "../ui/file-content";
import { ActivityPage } from "../ui/pages/activity";
import { AwaitingPage } from "../ui/pages/awaiting";
import { BranchesPage } from "../ui/pages/branches";
import { ChangeDetailPage, type ChangeDetailPromotionWaiting } from "../ui/pages/change-detail";
import { ChangesPage } from "../ui/pages/changes";
import {
  canRollBackTo,
  DeploymentDetailPage,
  DeploymentsPage,
  RollbackConfirmPage,
} from "../ui/pages/deployments";
import { ErrorPage, type ErrorPageStatus } from "../ui/pages/error";
import { FileViewerPage } from "../ui/pages/file-viewer";
import {
  type DashboardInvite,
  type DashboardSetup,
  HomePage,
  type InviteNotice,
  PUBLIC_PROJECT,
} from "../ui/pages/home";
import { IssueDetailPage, IssuesPage, NewIssuePage } from "../ui/pages/issues";
import { newProjectError } from "../ui/pages/new-project";
import {
  moveErrorMessage,
  ProjectSettingsPage,
  type RepoSizeView,
} from "../ui/pages/project-settings";
import { RepoPage } from "../ui/pages/repo";
import {
  type FreshCredential,
  type GitHubConnectionView,
  mcpEndpointUrl,
  type SettingsField,
  type SettingsFieldError,
  type SettingsFormValues,
  type SettingsNotice,
  SettingsPage,
  type UsernameChange,
} from "../ui/pages/settings";
import { SyncPage } from "../ui/pages/sync";
import { TagsPage } from "../ui/pages/tags";
import { UsagePage } from "../ui/pages/usage";
import { WorkspacesPage } from "../ui/pages/workspaces";
import { type ProjectGatesView, projectGatesView } from "../ui/project-gates";
import {
  etagMatches,
  MAX_RAW_FILE_BYTES,
  rawFileEtag,
  rawFileHeaders,
  rawFilePathFromUrl,
} from "../ui/raw-file";
import {
  type BindingContext,
  canReadProject,
  canWriteProject,
  credentialBindingFrom,
  effectiveOrgAccessLevel,
  filterMemberProjects,
  isProjectAdmin,
} from "../utils/authz";
import { MAX_DISPLAY_NAME_LENGTH, normalizeDisplayName } from "../utils/display-name";
import type { AppError } from "../utils/errors";
import { getWaitUntil } from "../utils/execution-ctx";
import type { Logger } from "../utils/logger";
import { createLogger } from "../utils/logger";
import {
  changeEvalReasonForViewer,
  deploymentForViewer,
  eventsForViewer,
  externalPullRequestForViewer,
  importProgressForViewer,
} from "../utils/reader-views";
import { isValidNamespace, isValidSlug } from "../utils/validation";
import { importNotice, loadMergePolicyCached } from "./changes";
import { canManageSecrets, secretErrorMessage } from "./deployments";
import { getCurrentUser, renderNewProjectPage, renderWebhooksPage } from "./form-pages";
import { issueImportNotice } from "./issue-import";
import { DEFAULT_COMMENTS_PAGE, DEFAULT_ISSUES_PAGE } from "./issues";
import { mergeFreezeNotice } from "./merge-freeze";
import { mirrorNotice, type PushMirrorView, toPushMirrorView } from "./mirror";
import { holdsOrgAdmin } from "./org-admin-access";
import { type MyOrgInvite, myOrgInvites, myRecentlyExpiredOrgInvites } from "./org-invites";
import { type ResyncNotice, resyncNotice } from "./resync";
import { SUBSCRIBABLE_EVENTS } from "./webhooks";

const app = new Hono<{ Bindings: Env }>();

type PageUser = { id: string; email: string; username: string } | null;

const errorPage = (status: ErrorPageStatus, message?: string, user?: PageUser) => (
  <ErrorPage status={status} {...(message !== undefined ? { message } : {})} user={user ?? null} />
);

/** The minimal project identity every page header needs. */
const projectRef = (project: ProjectEntry) => ({
  name: project.name,
  namespace: project.namespace,
  slug: project.slug,
  ...(project.visibility !== undefined ? { visibility: project.visibility } : {}),
});

/**
 * The 80% usage warning for the signed-in browser user, or `null`.
 *
 * Threaded into the pages a user actually visits — dashboard, settings, the
 * changes list and a change's detail — rather than only onto `/settings/usage`,
 * because a page nobody opens warns nobody (PRD §8). It costs **one KV read**
 * and no D1: the crossing was already detected and stored by
 * `usage-notifications.ts` at the moment the usage was written. Signed-out
 * visitors and self-hosted instances take no read at all.
 */
async function usageBannerFor(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
): Promise<UsageBannerNotice | null> {
  return loadUsageBanner(c.env, logger, c.get("userId"), usagePeriod());
}

/**
 * Resolve issue author ids to display names ("@username" for users, the agent's
 * name for agents). Unresolvable authors fall back to their author type.
 */
async function resolveIssueAuthors(
  db: D1Database,
  issues: Array<{ authorType: "user" | "agent"; authorId: string }>,
  logger: ReturnType<typeof createLogger>,
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    [...new Map(issues.map((issue) => [issue.authorId, issue.authorType]))].map(
      async ([authorId, authorType]): Promise<readonly [string, string]> => {
        if (authorType === "user") {
          const result = await getUser(db, authorId, logger);
          return [authorId, result.success ? `@${result.data.username}` : "user"];
        }
        const result = await getAgent(db, authorId, logger);
        return [authorId, result.success ? `${result.data.name} (agent)` : "agent"];
      },
    ),
  );
  return Object.fromEntries(entries);
}

/**
 * The public project the signed-out home links to, when this instance has it
 * and it is public; a self-hosted instance usually does not. One KV read, for
 * signed-out visitors only, and a failed read just leaves the link out.
 */
async function welcomeProject(
  env: Env,
  logger: Logger,
): Promise<{ namespace: string; slug: string } | null> {
  try {
    const result = await getProjectByPath(
      env.STATE,
      PUBLIC_PROJECT.namespace,
      PUBLIC_PROJECT.slug,
      logger,
    );
    return result.success && result.data.visibility === "public" ? PUBLIC_PROJECT : null;
  } catch (error) {
    logger.warn("Could not look up the public project for the home page", { error });
    return null;
  }
}

/**
 * The signed-in person's open org invites for the dashboard (SI-246), from a
 * browser session only, then the ones that expired in the last 30 days, to
 * show without a Join button (SI-274). A failed read shows none rather than
 * fail the page; a failed expired read alone still shows the open ones.
 */
async function dashboardInvites(
  c: Context<{ Bindings: Env }>,
  user: { id: string; email: string },
  logger: ReturnType<typeof createLogger>,
): Promise<DashboardInvite[]> {
  if (c.get("authVia") !== "session" || c.get("agentOwnerId") !== undefined) return [];
  try {
    // The account's linked GitHub account, for invites to it (SI-250).
    const account = await getUser(c.env.DB, user.id, logger);
    const githubId = account.success ? account.data.githubId : undefined;
    const invitee = { email: user.email, githubId };
    // The expired list is display-only, so a failure there logs and shows
    // none rather than throw away the open invites read beside it.
    const [open, expired] = await Promise.all([
      myOrgInvites(c.env.DB, logger, invitee),
      myRecentlyExpiredOrgInvites(c.env.DB, logger, invitee).catch((error: unknown) => {
        logger.warn("Could not load recently expired org invites for the dashboard", { error });
        return [];
      }),
    ]);
    const view = (invite: MyOrgInvite, isExpired: boolean): DashboardInvite => ({
      id: invite.id,
      org: invite.org,
      role: invite.role,
      invitedBy: invite.invitedBy,
      expiresAt: invite.expiresAt,
      expired: isExpired,
    });
    return [...open.map((i) => view(i, false)), ...expired.map((i) => view(i, true))];
  } catch (error) {
    logger.warn("Could not load org invites for the dashboard", { error });
    return [];
  }
}

/**
 * The signed-in person's own team setup state, for the empty dashboard's
 * steps (SI-270). Cheap reads, run only when the dashboard is empty: their
 * org memberships, the GitHub App installations linked to them or to an org
 * they administer, and their MCP connections and agent tokens (SI-286). A
 * failed read shows that step as not done.
 */
async function dashboardSetup(
  db: D1Database,
  user: { id: string },
  hasProject: boolean,
  logger: ReturnType<typeof createLogger>,
): Promise<DashboardSetup> {
  const [inOrg, hasInstallation, hasAgentConnection] = await Promise.all([
    listOrgsForUser(db, logger, user.id)
      .then((orgs) => orgs.success && orgs.data.length > 0)
      .catch(() => false),
    // No session hash: only installations already linked, never ones this
    // session was merely shown as linkable.
    listInstallationsVisibleTo(db, user, undefined, logger)
      .then(
        (installs) =>
          installs.success &&
          installs.data.some((i) => i.owner !== undefined && i.suspendedAt === undefined),
      )
      .catch(() => false),
    // SI-286: an MCP connection, or an agent with a token of its own (an
    // agent made on the consent screen has none, and comes with a grant).
    Promise.all([
      // A grant bound to a deleted agent no longer authenticates, so it
      // doesn't count; "Me" grants and named-agent grants do.
      listGrantsForUser(db, logger, user.id).then(
        (g) =>
          g.success &&
          g.data.some((grant) => grant.agent === undefined || grant.agent.name !== undefined),
      ),
      listAgents(db, user.id, logger).then(
        (a) => a.success && a.data.some((agent) => agent.credential !== "oauth_grant"),
      ),
    ])
      .then(([grant, token]) => grant || token)
      .catch(() => false),
  ]);
  return { inOrg, hasInstallation, hasProject, hasAgentConnection };
}

/**
 * The notice the Join and Decline redirects ask for. "You joined" names an
 * org, so it shows only when the account really is in that org. The declined
 * and no-longer-open notices are fixed text with nothing from the link in
 * them, so a crafted link can show one but can't put its own words there.
 */
async function dashboardInviteNotice(
  c: Context<{ Bindings: Env }>,
  userId: string,
  logger: ReturnType<typeof createLogger>,
): Promise<InviteNotice | null> {
  if (c.req.query("declined") === "1") return { kind: "declined" };
  if (c.req.query("invite") === "gone") return { kind: "gone" };
  const joined = c.req.query("joined");
  if (joined === undefined || joined.length > 100) return null;
  const org = await getOrgBySlug(c.env.DB, logger, joined);
  if (!org.success) return null;
  const role = await getOrgMemberRole(c.env.DB, logger, org.data.id, userId);
  return role.success && role.data !== null ? { kind: "joined", org: org.data.slug } : null;
}

// GET / — Dashboard (list projects); the welcome page when signed out
app.get("/", async (c) => {
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({
    path: c.req.path,
    userId,
  });

  const userResult = await getCurrentUser(c, logger);
  const allProjectsResult = await listDashboardCandidates(
    c.env,
    userResult,
    userId,
    agentOwnerId,
    logger,
  );

  if (!allProjectsResult.success) {
    logger.error("Failed to list projects", allProjectsResult.error);
    return c.html(errorPage(500, "Error loading projects. Please try again.", userResult), 500);
  }

  const user = userResult;
  // The dashboard is the caller's personal workspace: it lists only the projects
  // that are theirs (owned + org/team), never the whole instance's public
  // projects. Signed-out visitors get the welcome page instead, which links the
  // instance's public showcase project when it has one; other public projects
  // remain reachable by direct URL.
  const memberProjects = await filterMemberProjects(
    c.env.DB,
    allProjectsResult.data,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );
  // Most-recently-created first. createdAt is ISO-8601, so lexicographic order
  // matches chronological order.
  memberProjects.sort((a, b) => {
    if (a.createdAt === b.createdAt) return 0;
    return a.createdAt < b.createdAt ? 1 : -1;
  });
  const view = memberProjects.map((p) => ({
    name: p.name,
    namespace: p.namespace,
    slug: p.slug,
    remote: p.remote,
    createdAt: p.createdAt,
    ...(p.visibility !== undefined ? { visibility: p.visibility } : {}),
  }));

  logger.debug("Rendering home page", { projectCount: view.length });
  const publicProject = !user && view.length === 0 ? await welcomeProject(c.env, logger) : null;
  const [orgInvites, inviteNotice, awaitingCount] = user
    ? await Promise.all([
        dashboardInvites(c, user, logger),
        dashboardInviteNotice(c, user.id, logger),
        dashboardAwaitingCount(c, memberProjects, logger),
      ])
    : [[], null, undefined];
  // The setup steps show only on an empty dashboard, so only it pays for their reads.
  const setup =
    user && view.length === 0
      ? await dashboardSetup(c.env.DB, user, view.length > 0, logger)
      : undefined;
  return c.html(
    <HomePage
      projects={view}
      user={user}
      usageNotice={await usageBannerFor(c, logger)}
      publicProject={publicProject}
      orgInvites={orgInvites}
      inviteNotice={inviteNotice}
      setup={setup}
      awaitingCount={awaitingCount}
    />,
  );
});

/**
 * How many changes wait on the signed-in person (SI-299), for the dashboard's
 * notice and its menu link. From the projects the dashboard already listed,
 * so it costs the org lookups of the write check and one changes query; a
 * failed read shows no count rather than fail the page.
 */
async function dashboardAwaitingCount(
  c: Context<{ Bindings: Env }>,
  memberProjects: ProjectEntry[],
  logger: ReturnType<typeof createLogger>,
): Promise<number | undefined> {
  const result = await awaitingIn(c.env, logger, awaitingViewer(c), memberProjects);
  return result.success ? result.data.changes.length : undefined;
}

/** The caller, as the "Awaiting you" list decides who sees what. */
function awaitingViewer(c: Context<{ Bindings: Env }>) {
  return {
    userId: c.get("userId"),
    agentId: c.get("agentId"),
    agentOwnerId: c.get("agentOwnerId"),
    binding: credentialBindingFrom(c),
  };
}

// GET /awaiting — every change across the person's projects that only a
// person can promote (SI-299). A person only: an agent has no user here and
// is sent to sign in, like every other signed-in page.
app.get("/awaiting", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const user = await getCurrentUser(c, logger);
  if (!user) return c.redirect("/auth/login");
  const result = await awaitingForViewer(c.env, logger, awaitingViewer(c), user);
  if (!result.success) {
    return c.html(
      errorPage(500, "Could not load the changes waiting on you. Try again.", user),
      500,
    );
  }
  return c.html(
    <AwaitingPage
      user={user}
      changes={result.data.changes}
      hasMore={result.data.hasMore}
      usageNotice={await usageBannerFor(c, logger)}
    />,
  );
});

// GET /new — New project form
app.get("/new", async (c) => {
  const logger = createLogger({
    path: c.req.path,
    userId: c.get("userId"),
  });

  const user = await getCurrentUser(c, logger);
  if (!user) {
    logger.debug("User not authenticated, redirecting to login");
    return c.redirect("/auth/login");
  }

  logger.debug("Rendering new project page");
  // `?error=` selects fixed copy by code (the plan-limit redirect uses it);
  // nothing else in the query reaches the form. See routes/form-pages.tsx.
  const error = newProjectError(c.req.query("error"));
  return renderNewProjectPage(c, logger, { error });
});

async function loadAgentSummaries(
  db: D1Database,
  userId: string,
  logger: ReturnType<typeof createLogger>,
): Promise<Array<{ id: string; name: string; model?: string; createdAt: string }>> {
  const agentsResult = await listAgents(db, userId, logger);
  if (!agentsResult.success) return [];
  return agentsResult.data.map((agent) => ({
    id: agent.id,
    name: agent.name,
    ...(agent.model !== undefined ? { model: agent.model } : {}),
    createdAt: agent.createdAt,
  }));
}

/**
 * The account pages need more of the user row than the page header does:
 * `createdAt` and the linked GitHub handle for the profile, plus the telemetry
 * preference (#257) for settings.
 */
type AccountUser = {
  id: string;
  email: string;
  username: string;
  displayName?: string;
  createdAt: string;
  githubUsername?: string;
  /** Whether the account has a GitHub identity; the id itself is not needed here. */
  hasGitHubIdentity: boolean;
};

/**
 * Every field above comes off the same row, so this reads it once rather than
 * widening `PageUser` — which is threaded through every page header — or paying
 * a second lookup per extra field.
 */
async function getAccountUser(
  c: { get: (key: "userId") => string | undefined; env: { DB: D1Database } },
  logger: ReturnType<typeof createLogger>,
): Promise<{ user: AccountUser; telemetryOptOut: boolean } | null> {
  const userId = c.get("userId");
  if (!userId) return null;
  const result = await getUser(c.env.DB, userId, logger);
  if (!result.success) return null;

  const { id, email, username, displayName, createdAt, githubUsername, githubId, telemetryOptOut } =
    result.data;
  return {
    user: {
      id,
      email,
      username,
      createdAt,
      hasGitHubIdentity: githubId !== undefined,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(githubUsername !== undefined ? { githubUsername } : {}),
    },
    telemetryOptOut: telemetryOptOut === true,
  };
}

const sessionRequiredError = () =>
  errorPage(403, "Account pages require a signed-in browser session, not an API token.");

/**
 * Resolves the caller of an account page, insisting on a browser SESSION (#254).
 *
 * These pages mint, revoke, and disable credentials, so the rule the JSON
 * routes enforce (`requireSession` in `routes/users.ts`) has to hold here too:
 * a `read_write` token that could open `/settings` and post its forms would be
 * able to mint siblings and turn off the legacy key, and "revoke the lost
 * laptop" would be worthless because the laptop could issue itself a
 * replacement. A read-only token never reaches the POSTs — `authMiddleware`
 * refuses it on method — but it could still read this listing, so the check is
 * on the session, not on the scope.
 *
 * `/profile` is behind the same guard: it lists shareable invite codes, and a
 * leaked read-only token must not be able to enumerate and spend them.
 */
async function requireAccountSession(
  c: Context<{ Bindings: Env }>,
  logger: ReturnType<typeof createLogger>,
): Promise<
  { user: AccountUser; telemetryOptOut: boolean } | { response: Response | Promise<Response> }
> {
  const loaded = await getAccountUser(c, logger);
  if (!loaded) return { response: c.redirect("/auth/email") };
  if (c.get("authVia") !== "session") {
    logger.warn("Account page rejected - not a session caller", {});
    return { response: c.html(sessionRequiredError(), 403) };
  }
  return loaded;
}

/**
 * The caller's scoped tokens, plus a notice when they could not be read.
 *
 * An empty list and a failed lookup must not look the same: rendering "no
 * tokens yet" over a D1 error would tell someone their credentials are gone.
 */
async function loadApiTokens(
  env: Env,
  userId: string,
  logger: ReturnType<typeof createLogger>,
): Promise<{
  tokens: ApiTokenSummary[];
  bindingLabels: ReadonlyMap<string, string>;
  notice?: SettingsNotice;
}> {
  const result = await listApiTokens(env.DB, logger, userId);
  if (result.success) {
    return {
      tokens: result.data,
      bindingLabels: await describeTokenBindings(env, logger, result.data),
    };
  }
  return {
    tokens: [],
    bindingLabels: new Map(),
    notice: { kind: "error", message: "Your API tokens could not be loaded. Try again shortly." },
  };
}

/**
 * The caller's connected MCP clients (#349), plus a notice when they could not
 * be read. Same reasoning as `loadApiTokens`: "no applications connected" and
 * "we could not check" must not render identically, because one of them is a
 * reassurance the user has not earned.
 */
async function loadOAuthGrants(
  db: D1Database,
  userId: string,
  logger: ReturnType<typeof createLogger>,
): Promise<{ grants: OAuthGrantSummary[]; notice?: SettingsNotice }> {
  const result = await listGrantsForUser(db, logger, userId);
  if (result.success) return { grants: result.data };
  return {
    grants: [],
    notice: {
      kind: "error",
      message: "Your connected applications could not be loaded. Try again shortly.",
    },
  };
}

/**
 * Whether the username may change: only while the account owns no projects.
 * The claims table in D1 is the strongly consistent answer for every project
 * created since it existed; the KV listing covers projects that predate it.
 * Fails closed — if either cannot be read, the form is withheld rather than
 * offered on a guess, but as "unavailable", so the page asks for a retry
 * instead of blaming projects the account may not own.
 */
async function usernameChangeState(
  env: Pick<Env, "DB" | "STATE">,
  user: { id: string; username: string },
  logger: ReturnType<typeof createLogger>,
): Promise<UsernameChange> {
  const claims = await ownerHasClaims(env, user.id, logger);
  if (!claims.success) {
    logger.error("Could not read namespace claims for the settings page", claims.error);
    return "unavailable";
  }
  if (claims.data) return "blocked";
  const projects = await listProjectsByNamespace(
    env.STATE,
    getUserNamespace(user.username),
    logger,
  );
  if (!projects.success) {
    logger.error("Could not list projects for the settings page", projects.error);
    return "unavailable";
  }
  return projects.data.length === 0 ? "allowed" : "blocked";
}

/**
 * What the settings page says about the person's GitHub connection, or
 * undefined when the deployment has not turned the feature on.
 */
async function githubConnectionView(
  env: Env,
  user: AccountUser,
  logger: ReturnType<typeof createLogger>,
): Promise<GitHubConnectionView | undefined> {
  if (userConnectionConfig(env) === null) return undefined;
  const summary = await getConnectionSummary(env.DB, user.id, logger);
  if (!summary.success) return { state: "unknown" };
  if (summary.data) {
    return {
      state: "connected",
      githubLogin: summary.data.githubLogin,
      connectedAt: summary.data.connectedAt,
    };
  }
  const reset = await readConnectionReset(env.STATE, user.id, logger);
  return {
    state: "not_connected",
    canConnect: user.hasGitHubIdentity,
    ...(reset ? { reset } : {}),
  };
}

/**
 * The orgs this account administers, for the settings page's links to their
 * invites (SI-244). A failed read only hides the card.
 */
async function loadAdminOrgs(
  db: D1Database,
  userId: string,
  logger: ReturnType<typeof createLogger>,
): Promise<{ slug: string; name: string }[]> {
  // Candidates by the org admin rule (SI-436): an owner without a member row
  // still sees their org. holdsOrgAdmin below re-checks each one.
  const orgs = await listAdminOrgsForUser(db, logger, userId);
  if (!orgs.success) return [];
  const admins: { slug: string; name: string }[] = [];
  for (const org of orgs.data) {
    const admin = await holdsOrgAdmin(db, logger, org, userId);
    if (admin.success && admin.data) admins.push({ slug: org.slug, name: org.name });
  }
  return admins;
}

/** The settings page plus everything it lists, in one round of loads. */
async function renderSettings(
  c: Context<{ Bindings: Env }>,
  user: AccountUser,
  telemetryOptOut: boolean,
  logger: ReturnType<typeof createLogger>,
  extras: {
    freshToken?: FreshCredential;
    notice?: SettingsNotice;
    fieldError?: SettingsFieldError;
    formValues?: SettingsFormValues;
    /** What the person just submitted, shown in place of the saved value after a failed save. */
    changeNotifications?: ChangeNotificationPrefs;
  } = {},
) {
  const [
    agents,
    tokens,
    grants,
    usernameChange,
    invites,
    usageNotice,
    githubConnection,
    adminOrgs,
    changeNotifications,
  ] = await Promise.all([
    loadAgentSummaries(c.env.DB, user.id, logger),
    loadApiTokens(c.env, user.id, logger),
    loadOAuthGrants(c.env.DB, user.id, logger),
    usernameChangeState(c.env, user, logger),
    // Keyed off the service URL alone, not `betaGateEnabled`: codes minted while
    // the gate was on stay redeemable after it is switched off, so gating the
    // listing on the gate would hide real codes from the users holding them.
    referralServiceConfigured(c.env)
      ? fetchInviteCodes(c.env, user.id, logger)
      : Promise.resolve(undefined),
    usageBannerFor(c, logger),
    githubConnectionView(c.env, user, logger),
    loadAdminOrgs(c.env.DB, user.id, logger),
    getChangeNotificationPrefs(c.env, user.id, logger),
  ]);
  // A notice about the action just taken outranks a listing's own failure —
  // the caller needs to know what their POST did first.
  const notice = extras.notice ?? tokens.notice ?? grants.notice;
  // The full address to paste into a coding agent (SI-286).
  const mcpUrl = mcpEndpointUrl(c.env.APP_URL, c.req.url);
  // The Connect GitHub form is answered with a redirect to GitHub, and Chromium
  // and WebKit hold every hop of a form's redirect chain to the page's
  // `form-action` (see `CspOptions`). Under the site-wide `'self'` the button
  // silently did nothing. Widened only while that form is on the page.
  if (githubConnection?.state === "not_connected" && githubConnection.canConnect) {
    setHtmlSecurityHeaders(c, { formAction: ["https://github.com"] });
  }
  return (
    <SettingsPage
      user={user}
      usernameChange={usernameChange}
      {...(invites !== undefined ? { invites } : {})}
      {...(c.env.REFERRAL_SERVICE_URL !== undefined
        ? { shareBaseUrl: c.env.REFERRAL_SERVICE_URL }
        : {})}
      agents={agents}
      apiTokens={tokens.tokens}
      tokenBindingLabels={tokens.bindingLabels}
      oauthGrants={grants.grants}
      {...(mcpUrl !== null ? { mcpUrl } : {})}
      // A failed read and an empty list are the same empty array, so the flag
      // is what keeps them from rendering identically — see `loadOAuthGrants`.
      oauthGrantsUnavailable={grants.notice !== undefined}
      telemetryOptOut={telemetryOptOut}
      usageNotice={usageNotice}
      {...(githubConnection !== undefined ? { githubConnection } : {})}
      adminOrgs={adminOrgs}
      changeNotifications={extras.changeNotifications ?? changeNotifications}
      // Threaded here rather than at each call site: this helper is the single
      // render path for the settings page, so the CSP nonce main added cannot
      // be forgotten by a future caller.
      nonce={c.get("cspNonce") ?? ""}
      {...(extras.freshToken !== undefined ? { freshToken: extras.freshToken } : {})}
      {...(notice !== undefined ? { notice } : {})}
      fieldError={extras.fieldError}
      formValues={extras.formValues}
    />
  );
}

/**
 * Notices carried across the redirect that follows a successful settings POST.
 *
 * A closed vocabulary, not a message in the URL: the query string is
 * attacker-controlled, and rendering arbitrary text from it would make the
 * settings page a phishing surface.
 */
const SETTINGS_NOTICES: Record<string, SettingsNotice> = {
  "token-revoked": { kind: "success", message: "That API token has been revoked." },
  "display-name-saved": { kind: "success", message: "Display name saved." },
  "notifications-saved": { kind: "success", message: "Notification settings saved." },
  "username-changed": {
    kind: "success",
    message: "Username changed. Your new namespace applies to everything you create from now on.",
  },
  "connection-revoked": {
    kind: "success",
    message: "That application has been disconnected. Its access stopped immediately.",
  },
  "agent-approved": {
    kind: "success",
    message:
      "You're signed up, and your agent's request is approved. It can now collect its token and carry on from where it asked for the account.",
  },
  "agent-not-connected": {
    kind: "error",
    message:
      "You're signed up, but the agent's request expired before it could be approved. Create an agent token below, or connect the agent over OAuth.",
  },
  "agent-connect-failed": {
    kind: "error",
    message:
      "You're signed up, but approving the agent's request failed on our side. Create an agent token below, or connect the agent over OAuth.",
  },
  "github-connected": {
    kind: "success",
    message:
      "GitHub connected. Pull requests you promote are now opened as you, or with this instance's own GitHub identity when GitHub does not accept your authorization for a repository.",
  },
  "github-disconnected": {
    kind: "success",
    message:
      "GitHub disconnected. Pull requests you promote from now on are opened with this instance's own GitHub identity, normally the Stratum app.",
  },
  "github-connect-declined": {
    kind: "error",
    message: "GitHub was not connected: the authorization was not granted.",
  },
  "github-connect-mismatch": {
    kind: "error",
    message:
      "GitHub was not connected: you authorized as a different GitHub account than the one this Stratum account signs in with. Switch accounts on GitHub and try again.",
  },
  "github-connect-needs-github": {
    kind: "error",
    message:
      "GitHub was not connected: this account has no GitHub identity to check the authorization against. Sign in to Stratum with GitHub first, using a GitHub account whose verified email is this account's.",
  },
  "github-connect-unavailable": {
    kind: "error",
    message: "Connecting a GitHub account is not set up on this instance.",
  },
  "github-connect-failed": {
    kind: "error",
    message:
      "GitHub was not connected: something failed on the way. Nothing was stored. Try again.",
  },
  "github-disconnect-failed": {
    kind: "error",
    message:
      "GitHub could not be disconnected just now. The connection is still in place. Try again.",
  },
  "legacy-disabled": {
    kind: "success",
    message:
      "The legacy API key has been disabled. Anything still using it must switch to a named API token; your existing tokens keep working.",
  },
};

// GET /profile — Folded into Settings (#profile-settings merge): the two pages
// opened with the same Account card and each pointed at the other. Kept as a
// redirect so old links and the docs' `/profile` keep working.
app.get("/profile", (c) => c.redirect("/settings#account", 302));

// GET /settings — Account, privacy, API token, and agent token management
app.get("/settings", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;

  // Own keys only: a bare index lookup would resolve `?notice=constructor`
  // (and every other Object.prototype name) to something that is not a notice.
  const requestedNotice = c.req.query("notice") ?? "";
  const notice = Object.hasOwn(SETTINGS_NOTICES, requestedNotice)
    ? SETTINGS_NOTICES[requestedNotice]
    : undefined;
  const page = await renderSettings(c, access.user, access.telemetryOptOut, logger, {
    ...(notice !== undefined ? { notice } : {}),
  });
  return c.html(page);
});

/**
 * GET /settings/usage — this account's consumption against its allowances.
 *
 * A page of its own, not a section of `/settings`: that route renders one
 * hash-anchored document (which `/profile` redirects into), and usage is a
 * different question with a different read behind it.
 *
 * Users only, and a browser session only, like every other account page. There
 * is deliberately no organization view — this application has no org UI, and
 * under PRD §4a an allowance is checked against the person anyway, so what is
 * shown here is exactly what every limit is compared to.
 */
app.get("/settings/usage", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;

  const [report, usageNotice] = await Promise.all([
    buildUsageReport(c.env, logger, { actorUserId: access.user.id, includeByok: true }),
    usageBannerFor(c, logger),
  ]);
  if (!report.success) {
    // The allowances are still worth showing when only the totals failed to
    // read, but this build cannot tell those apart, so the page says plainly
    // that the figures are incomplete rather than rendering zeroes as fact.
    logger.error("Failed to build usage report", report.error);
    const message = "Your usage could not be loaded. Please try again.";
    return c.html(errorPage(500, message, access.user), 500);
  }

  return c.html(<UsagePage user={access.user} report={report.data} usageNotice={usageNotice} />);
});

// POST /settings/account — Set or clear the display name
app.post("/settings/account", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;
  const { user, telemetryOptOut } = access;

  const form = await c.req.parseBody();
  const raw = typeof form.displayName === "string" ? form.displayName : "";
  const displayName = normalizeDisplayName(raw);
  if (displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    const page = await renderSettings(c, user, telemetryOptOut, logger, {
      fieldError: {
        field: "displayName",
        message: `A display name can be at most ${MAX_DISPLAY_NAME_LENGTH} characters.`,
      },
      formValues: { displayName: raw },
    });
    return c.html(page, 400);
  }

  const saved = await setUserDisplayName(
    c.env.DB,
    user.id,
    displayName === "" ? null : displayName,
    logger,
  );
  if (!saved.success) {
    logger.error("Failed to save display name", saved.error);
    return c.html(issuePageError(500, user), 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "user.display_name_changed",
    actorType: "user",
    actorId: user.id,
  });
  return c.redirect("/settings?notice=display-name-saved#account", 302);
});

// POST /settings/username — Change the username, only while nothing is keyed under it
//
// The username is the namespace in every project URL, clone URL, KV project
// key and backing repository name, none of which is rewritten here. So the
// rename is refused outright once the account owns a project, and the check
// fails closed when the listing cannot be read.
app.post("/settings/username", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;
  const { user, telemetryOptOut } = access;

  const form = await c.req.parseBody();
  const requested = typeof form.username === "string" ? form.username.trim().toLowerCase() : "";
  if (requested === user.username) return c.redirect("/settings#account", 302);

  // A 403 is about the account (it owns projects), so it is a page notice; a
  // 400 or 409 is about the name typed (malformed, taken), so it goes under
  // the field with the name left in it to correct.
  const refuse = async (
    message: string,
    status: 400 | 403 | 409,
    about: "name" | "account" = status === 403 ? "account" : "name",
  ) => {
    const page = await renderSettings(
      c,
      user,
      telemetryOptOut,
      logger,
      about === "account"
        ? { notice: { kind: "error", message } }
        : {
            fieldError: { field: "username", message },
            formValues: { username: requested },
          },
    );
    return c.html(page, status);
  };

  // D1 first: a claim is written before any project's KV entry, so this read
  // is authoritative for everything created since claims existed. The KV
  // listing after it covers older projects, best effort.
  const claims = await ownerHasClaims(c.env, user.id, logger);
  if (!claims.success) {
    logger.error("Could not read namespace claims before a rename", claims.error);
    return c.html(issuePageError(500, user), 500);
  }
  if (claims.data) {
    logger.warn("Rename refused - account holds a project claim", {});
    return refuse(
      "Your username cannot be changed while you own projects: every project URL is keyed under it. If you have just deleted your last project, allow up to 15 minutes.",
      403,
    );
  }
  const projects = await listProjectsByNamespace(
    c.env.STATE,
    getUserNamespace(user.username),
    logger,
  );
  if (!projects.success) {
    logger.error("Could not list projects before a rename", projects.error);
    return c.html(issuePageError(500, user), 500);
  }
  if (projects.data.length > 0) {
    logger.warn("Rename refused - account owns projects", { projects: projects.data.length });
    return refuse(
      "Your username cannot be changed while you own projects: every project URL is keyed under it.",
      403,
    );
  }

  // The checks above are about the name being given up; this one is about the
  // name being taken. `@name` is shared with org slugs, and a namespace can
  // still hold projects (or a live claim) from an account that has since moved
  // off it — renaming onto either would hand this account a namespace it does
  // not own. A user row with the name is left to renameUser's UNIQUE index.
  const target = await usernameNamespaceTaken(c.env, requested, logger);
  if (!target.success) {
    logger.error("Could not check the requested namespace before a rename", target.error);
    return c.html(issuePageError(500, user), 500);
  }
  if (target.data) {
    logger.warn("Rename refused - requested namespace is held by an org or projects", {});
    return refuse("That username is already taken.", 409);
  }

  const renamed = await renameUser(c.env.DB, user.id, requested, logger);
  if (!renamed.success) {
    // 403: a claim landed between the check above and the UPDATE — the race
    // this table exists to decide, decided against the rename.
    const status = renamed.error.statusCode;
    if (status === 400 || status === 403 || status === 409) {
      return refuse(renamed.error.message, status);
    }
    logger.error("Failed to rename user", renamed.error);
    return c.html(issuePageError(500, user), 500);
  }

  // The listing and the UPDATE span two stores with nothing to serialize them,
  // so a project created in between — by this user in another tab, or by an
  // agent acting as them — would sit under a namespace no account owns. Look
  // again now that the name has changed: anything under the old namespace was
  // created in that window, so put the name back rather than leave it orphaned.
  // A project created from here on reads the new username. What remains is a
  // creation that read the old name before the UPDATE and wrote KV after this
  // check, a window the width of that one request; and KV listings are only
  // eventually consistent across edges, which no check here can close.
  const late = await listProjectsByNamespace(c.env.STATE, getUserNamespace(user.username), logger);
  if (!late.success || late.data.length > 0) {
    const reverted = await renameUser(c.env.DB, user.id, user.username, logger);
    if (!reverted.success) {
      logger.error("Rename could not be reverted after a late project", reverted.error);
      return c.html(issuePageError(500, user), 500);
    }
    if (!late.success) {
      // Nothing is known about the old namespace, so the name was put back on
      // caution; that is our failure to report, not a project to blame.
      logger.error("Could not list projects after a rename; reverted", late.error);
      return c.html(issuePageError(500, user), 500);
    }
    logger.warn("Rename reverted - a project appeared under the old namespace", {
      projects: late.data.length,
    });
    return refuse(
      "A project was created under your account while the username was changing, so the change was undone.",
      409,
      "account",
    );
  }

  await recordAudit(c.env.DB, logger, {
    action: "user.renamed",
    actorType: "user",
    actorId: user.id,
    detail: { from: user.username, to: renamed.data },
  });
  return c.redirect("/settings?notice=username-changed#account", 302);
});

/** Same bounds as `POST /api/users/me/tokens`, applied to form fields. */
function parseTokenForm(form: Record<string, string | File>):
  | {
      name: string;
      scope: ApiTokenScope;
      expiresInDays?: number;
      binding: BindingRequest;
      canDeleteAccount: boolean;
    }
  | { error: string; field?: SettingsField } {
  const rawName = typeof form.name === "string" ? form.name.trim() : "";
  if (rawName.length === 0 || rawName.length > 100) {
    return { error: "Give the token a name of 1 to 100 characters.", field: "tokenName" };
  }

  const rawScope = typeof form.scope === "string" ? form.scope : "read";
  if (rawScope !== "read" && rawScope !== "read_write") {
    return { error: "Scope must be read-only or read & write." };
  }

  // A File in either field is not a path or slug; treating it as absent would
  // mint an account-wide token from a form that asked for a narrower one.
  if (form.project instanceof File || form.org instanceof File) {
    return { error: "Limit the token with a project path or an organization slug." };
  }
  const bindingRequest = parseBindingRequest(form.project, form.org);
  if (!bindingRequest.success) return { error: `${bindingRequest.error.message}.` };
  const binding = bindingRequest.data;

  // SI-435: only an account-wide read & write token may delete the account.
  const canDeleteAccount = form.canDeleteAccount === "1";
  if (canDeleteAccount && (rawScope !== "read_write" || binding.kind !== "none")) {
    return {
      error:
        "Only a read & write token that isn't limited to a project or organization can delete your account.",
    };
  }

  const rawExpiry = typeof form.expiresInDays === "string" ? form.expiresInDays.trim() : "";
  if (rawExpiry.length === 0) return { name: rawName, scope: rawScope, binding, canDeleteAccount };
  // Digits only: `Number("1e3")` and `Number(" 5 ")` are both integers, and
  // neither is what a user typed into a day count.
  const expiresInDays = /^\d+$/.test(rawExpiry) ? Number(rawExpiry) : Number.NaN;
  if (
    !Number.isInteger(expiresInDays) ||
    expiresInDays < MIN_TOKEN_EXPIRY_DAYS ||
    expiresInDays > MAX_TOKEN_EXPIRY_DAYS
  ) {
    return {
      error: `Expiry must be a whole number of days between ${MIN_TOKEN_EXPIRY_DAYS} and ${MAX_TOKEN_EXPIRY_DAYS}, or blank for no expiry.`,
      field: "tokenExpiry",
    };
  }
  return { name: rawName, scope: rawScope, expiresInDays, binding, canDeleteAccount };
}

/** The token form's fields as submitted, for refilling it after a refusal. */
function tokenFormValues(form: Record<string, string | File>): SettingsFormValues {
  const text = (value: string | File | undefined) =>
    typeof value === "string" ? value : undefined;
  const entries: Array<[keyof SettingsFormValues, string | undefined]> = [
    ["tokenName", text(form.name)],
    ["tokenScope", text(form.scope)],
    ["tokenProject", text(form.project)],
    ["tokenOrg", text(form.org)],
    ["tokenExpiry", text(form.expiresInDays)],
    ["tokenCanDeleteAccount", text(form.canDeleteAccount)],
  ];
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

// POST /settings/tokens — Mint a named API token; renders the plaintext once
app.post("/settings/tokens", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;
  const user = access.user;

  const form = await c.req.parseBody();
  // Every refusal below re-renders the form with ALL of this, not just the
  // field at fault: see `SettingsFormValues` for why scope and binding matter.
  const formValues = tokenFormValues(form);
  const parsed = parseTokenForm(form);
  if ("error" in parsed) {
    // A bad scope or binding has no field-level slot; it stays a page notice.
    const page = await renderSettings(
      c,
      user,
      access.telemetryOptOut,
      logger,
      parsed.field === undefined
        ? { notice: { kind: "error", message: parsed.error }, formValues }
        : { fieldError: { field: parsed.field, message: parsed.error }, formValues },
    );
    return c.html(page, 400);
  }

  // Same check as `POST /api/users/me/tokens`: the creator must reach the
  // project or org they are binding to (#323).
  const resolvedBinding = await resolveBindingRequest(c.env, logger, {
    userId: user.id,
    creatorBinding: credentialBindingFrom(c),
    request: parsed.binding,
  });
  // A binding refused by an org's second-factor policy (#256) is answered here,
  // on the settings page, not as the generic JSON the org-policy middleware
  // would swap in for this form POST's 404.
  const deniedOrg = c.get("secondFactorDeniedOrg");
  if (!resolvedBinding.success && deniedOrg !== undefined) {
    c.set("secondFactorDeniedOrg", undefined);
    const page = await renderSettings(c, user, access.telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: credentialMintRefusalMessage(deniedOrg, { bindable: true }),
      },
      formValues,
    });
    return c.html(page, 403);
  }
  if (!resolvedBinding.success) {
    const status =
      resolvedBinding.error.statusCode === 400
        ? 400
        : resolvedBinding.error.statusCode === 404
          ? 404
          : 500;
    if (status === 500) logger.error("Failed to resolve token binding", resolvedBinding.error);
    const page = await renderSettings(c, user, access.telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message:
          status === 500
            ? "Could not check the project or organization to limit the token to."
            : status === 404
              ? "No project or organization you can access matches that name."
              : resolvedBinding.error.message,
      },
      formValues,
    });
    return c.html(page, status);
  }

  // Same rule as `POST /api/users/me/tokens`: under an unmet org second-factor
  // policy (#256) only a token bound to a target outside that org may be minted.
  const blockingOrg = orgBlockingCredentialMint(c, resolvedBinding.data);
  if (blockingOrg) {
    const page = await renderSettings(c, user, access.telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: credentialMintRefusalMessage(blockingOrg.slug, { bindable: true }),
      },
      formValues,
    });
    return c.html(page, 403);
  }

  // Same rule as `POST /api/users/me/tokens`: a token bound to an org, or to
  // one of its projects, must expire within the org's limit (SI-403).
  const lifetimeCheck = await checkTokenLifetimeForMint(
    c.env,
    logger,
    resolvedBinding.data?.reachesOrgId,
    parsed.expiresInDays,
  );
  if (lifetimeCheck.outcome !== "allowed") {
    const page = await renderSettings(
      c,
      user,
      access.telemetryOptOut,
      logger,
      lifetimeCheck.outcome === "refused"
        ? {
            fieldError: {
              field: "tokenExpiry",
              message: tokenLifetimeMintRefusalMessage(lifetimeCheck.slug, lifetimeCheck.maxDays),
            },
            formValues,
          }
        : {
            notice: {
              kind: "error",
              message: "Could not check the organization's token lifetime limit. Try again.",
            },
            formValues,
          },
    );
    return c.html(page, lifetimeCheck.outcome === "refused" ? 400 : 503);
  }

  const createResult = await createApiToken(c.env.DB, logger, {
    userId: user.id,
    name: parsed.name,
    scope: parsed.scope,
    ...(parsed.expiresInDays !== undefined ? { expiresInDays: parsed.expiresInDays } : {}),
    ...(resolvedBinding.data !== null ? { binding: resolvedBinding.data.binding } : {}),
    mintFactors: mintFactorsOf(c),
    ...(parsed.canDeleteAccount ? { canDeleteAccount: true } : {}),
  });
  if (!createResult.success) {
    logger.error("Failed to create API token", createResult.error);
    // The cap (409) and a rejected expiry (400) are the caller's to fix, so they
    // are shown as written; anything else is ours and is not.
    const status =
      createResult.error.statusCode === 409
        ? 409
        : createResult.error.statusCode === 400
          ? 400
          : 500;
    const page = await renderSettings(c, user, access.telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: status === 500 ? "Could not create the token." : createResult.error.message,
      },
      formValues,
    });
    return c.html(page, status);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.created",
    actorType: "user",
    actorId: user.id,
    subject: createResult.data.token.id,
    detail: {
      scope: createResult.data.token.scope,
      ...(createResult.data.token.binding !== undefined
        ? { binding: createResult.data.token.binding }
        : {}),
    },
  });
  // SI-387: the owner hears about every new token, from wherever it came.
  await notifySecurityEvent(c, logger, user.id, {
    kind: "api_token",
    tokenName: createResult.data.token.name,
    scope: createResult.data.token.scope,
    ...(createResult.data.token.expiresAt !== undefined
      ? { expiresAt: createResult.data.token.expiresAt }
      : {}),
    ...(resolvedBinding.data !== null ? { limitedTo: resolvedBinding.data.label } : {}),
  });

  const page = await renderSettings(c, user, access.telemetryOptOut, logger, {
    freshToken: {
      kind: "scoped-token",
      value: createResult.data.plaintext,
      tokenName: createResult.data.token.name,
    },
  });
  // The plaintext exists nowhere else after this response: it must not be held
  // by a shared cache, nor re-served from the browser's back-forward cache.
  return c.html(page, 200, {
    "Cache-Control": "no-store",
    // This response body contains a plaintext credential that exists nowhere
    // else. The analytics injector denies `/settings/*` by prefix already;
    // this is the local half of that control, set by the handler that knows
    // it is rendering a secret rather than by a list in another directory.
    [NO_ANALYTICS_HEADER]: "1",
  });
});

// POST /settings/tokens/:id/revoke — Revoke one of the caller's own tokens
app.post("/settings/tokens/:id/revoke", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;

  const { id } = c.req.param();
  const revokeResult = await revokeApiToken(c.env.DB, logger, {
    userId: access.user.id,
    tokenId: id,
  });
  if (!revokeResult.success) {
    // Another user's token id is indistinguishable from one that never existed.
    const status = revokeResult.error.statusCode === 404 ? 404 : 500;
    logger.warn("Failed to revoke API token", { tokenId: id, status });
    const page = await renderSettings(c, access.user, access.telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: status === 404 ? "No such token." : "Could not revoke that token.",
      },
    });
    return c.html(page, status);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.revoked",
    actorType: "user",
    actorId: access.user.id,
    subject: id,
  });
  // Redirect rather than render, so a refresh re-runs the listing and not the
  // revocation.
  return c.redirect("/settings?notice=token-revoked");
});

// POST /settings/connections/:id/revoke — Disconnect one authorized MCP client
app.post("/settings/connections/:id/revoke", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;

  const { id } = c.req.param();
  // Scoped by user id inside the storage call, so another account's grant id is
  // a no-op rather than a cross-account revocation.
  const revoked = await revokeGrantForUser(c.env.DB, logger, {
    grantId: id,
    userId: access.user.id,
  });
  if (!revoked.success) {
    logger.error("Failed to revoke OAuth grant", revoked.error, { grantId: id });
    const page = await renderSettings(c, access.user, access.telemetryOptOut, logger, {
      notice: { kind: "error", message: "Could not disconnect that application." },
    });
    return c.html(page, 500);
  }
  if (!revoked.data.revoked) {
    // Already gone, or never this user's. Both are reported the same way: a
    // distinguishable answer would let a signed-in user probe for other
    // accounts' grant ids.
    const page = await renderSettings(c, access.user, access.telemetryOptOut, logger, {
      notice: { kind: "error", message: "No such connected application." },
    });
    return c.html(page, 404);
  }

  await recordAudit(c.env.DB, logger, {
    action: "oauth.revoked",
    actorType: "user",
    actorId: access.user.id,
    subject: id,
  });
  return c.redirect("/settings?notice=connection-revoked");
});

// POST /settings/legacy-token/disable — Turn off the pre-scopes credential
app.post("/settings/legacy-token/disable", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;

  const disableResult = await disableLegacyToken(c.env.DB, access.user.id, logger);
  if (!disableResult.success) {
    logger.error("Failed to disable legacy token", disableResult.error);
    const page = await renderSettings(c, access.user, access.telemetryOptOut, logger, {
      notice: { kind: "error", message: "Could not disable the legacy API key." },
    });
    return c.html(page, 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.legacy_disabled",
    actorType: "user",
    actorId: access.user.id,
  });
  return c.redirect("/settings?notice=legacy-disabled");
});

// POST /settings/telemetry — Set the per-user product-analytics preference
//
// Not behind `requireAccountSession`: this changes the caller's own analytics
// preference, it does not mint or revoke a credential, so the circularity that
// makes the token routes session-only does not apply. A read-only token is
// already refused on method by `authMiddleware`.
app.post("/settings/telemetry", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const loaded = await getAccountUser(c, logger);
  if (!loaded) return c.redirect("/auth/login");
  const { user } = loaded;

  const form = await c.req.parseBody();
  // An unchecked checkbox is not submitted at all, so the field carries the
  // affirmative and its absence is the opt-out. Any value that isn't exactly
  // "on" — a stray type, an unexpected string — is read as an opt-out rather
  // than guessed at, so a misread never turns export back on. (A body that
  // cannot be parsed at all throws out of parseBody and is rejected without
  // changing the preference; it never reaches this line.)
  const optOut = !(typeof form.analytics === "string" && form.analytics === "on");

  const saved = await setUserTelemetryOptOut(c.env.DB, user.id, optOut, logger);
  if (!saved.success) {
    logger.error("Failed to save telemetry preference", saved.error);
    // Redirecting here would re-render Settings from the unchanged row, showing
    // the old value as though the save had succeeded.
    return c.html(issuePageError(500, user), 500);
  }

  // analyticsMiddleware wraps this request and reads the preference on the way
  // out, from the value auth loaded BEFORE this write. Without this line, the
  // last thing exported about someone who just opted out is the request in
  // which they did it, attributed to them.
  c.set("telemetryOptOut", optOut);

  await recordAudit(c.env.DB, logger, {
    action: "telemetry.preference_changed",
    actorType: "user",
    actorId: user.id,
    detail: { optOut },
  });

  return c.redirect("/settings", 302);
});

// POST /settings/notifications — The two opt-in change emails (SI-344)
//
// A session only, like the credential routes: an agent's token must not be
// able to turn its owner's email on or off. Saved in KV (no migration), one
// key per person. CSRF is the global middleware's, as for every session POST.
app.post("/settings/notifications", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;

  const form = await c.req.parseBody();
  // Valueless checkboxes submit "on"; anything else, or nothing, is off.
  const on = (value: unknown) => typeof value === "string" && value === "on";
  const prefs = { reviewBlocking: on(form.review_blocking), merged: on(form.merged) };
  const saved = await setChangeNotificationPrefs(c.env, access.user.id, prefs, logger);
  if (!saved) {
    // Show what they asked for, so pressing Save again retries it rather than
    // saving the old values back.
    const page = await renderSettings(c, access.user, access.telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: "Your notification settings could not be saved. Try again.",
      },
      changeNotifications: prefs,
    });
    return c.html(page, 500);
  }
  await recordAudit(c.env.DB, logger, {
    action: "notifications.preference_changed",
    actorType: "user",
    actorId: access.user.id,
    detail: prefs,
  });
  return c.redirect("/settings?notice=notifications-saved#notifications", 302);
});

// POST /settings/rotate-token — Rotate the API key; renders the new key once
app.post("/settings/rotate-token", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const loaded = await getAccountUser(c, logger);
  if (!loaded) return c.redirect("/auth/login");
  const { user, telemetryOptOut } = loaded;

  // Not `requireAccountSession`: the legacy key must keep rotating for callers
  // that predate #254. Only a delegated credential — a scoped token or an OAuth
  // grant — is refused, because the key it would mint never expires and
  // survives revocation of the credential that minted it.
  if (cannotMintLegacyCredential(c)) {
    logger.warn("Rotate rejected - delegated credential cannot mint the legacy key", {});
    return c.html(sessionRequiredError(), 403);
  }

  const blockingOrg = orgBlockingCredentialMint(c);
  if (blockingOrg) {
    const page = await renderSettings(c, user, telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: credentialMintRefusalMessage(blockingOrg.slug, { bindable: false }),
      },
    });
    return c.html(page, 403);
  }

  const rotateResult = await rotateUserToken(c.env.DB, user.id, logger, mintFactorsOf(c));
  if (!rotateResult.success) {
    logger.error("Failed to rotate API key", rotateResult.error);
    return c.html(issuePageError(500, user), 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "token.rotated",
    actorType: "user",
    actorId: user.id,
  });
  await notifySecurityEvent(c, logger, user.id, { kind: "account_key" });

  // Rendered in the POST response so the secret never lands in a URL or log,
  // and never in a cache either.
  const page = await renderSettings(c, user, telemetryOptOut, logger, {
    freshToken: { kind: "api-key", value: rotateResult.data },
  });
  return c.html(page, 200, {
    "Cache-Control": "no-store",
    // This response body contains a plaintext credential that exists nowhere
    // else. The analytics injector denies `/settings/*` by prefix already;
    // this is the local half of that control, set by the handler that knows
    // it is rendering a secret rather than by a list in another directory.
    [NO_ANALYTICS_HEADER]: "1",
  });
});

// POST /settings/agents — Create an agent token; renders it once
//
// Behind `requireAccountSession` for the same reason as `/settings/tokens`: an
// agent token is a long-lived credential that outlives the credential that
// minted it, so letting a scoped `read_write` token mint one would leave
// "revoke the lost laptop" incomplete. `POST /api/agents` refuses delegated
// credentials too (via `cannotMintLegacyCredential`, so the legacy key still
// works there for existing automation).
app.post("/settings/agents", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;
  const { user, telemetryOptOut } = access;

  const form = await c.req.parseBody();
  const name = typeof form.name === "string" ? form.name.trim().slice(0, 100) : "";
  if (!name) {
    const page = await renderSettings(c, user, telemetryOptOut, logger, {
      fieldError: { field: "agentName", message: "Give the agent a name." },
      ...(typeof form.model === "string" ? { formValues: { agentModel: form.model } } : {}),
    });
    return c.html(page, 400);
  }
  const model =
    typeof form.model === "string" && form.model.trim()
      ? form.model.trim().slice(0, 100)
      : undefined;

  const blockingOrg = orgBlockingCredentialMint(c);
  if (blockingOrg) {
    const page = await renderSettings(c, user, telemetryOptOut, logger, {
      notice: {
        kind: "error",
        message: credentialMintRefusalMessage(blockingOrg.slug, { bindable: false }),
      },
      formValues: { agentName: name, ...(model !== undefined ? { agentModel: model } : {}) },
    });
    return c.html(page, 403);
  }

  const createResult = await createAgent(
    c.env.DB,
    user.id,
    name,
    logger,
    model,
    undefined,
    undefined,
    mintFactorsOf(c),
  );
  if (!createResult.success) {
    logger.error("Failed to create agent", createResult.error);
    return c.html(issuePageError(500, user), 500);
  }

  await recordAudit(c.env.DB, logger, {
    action: "agent.created",
    actorType: "user",
    actorId: user.id,
    subject: createResult.data.agent.id,
    detail: { name },
  });

  const page = await renderSettings(c, user, telemetryOptOut, logger, {
    freshToken: { kind: "agent", value: createResult.data.plaintext, agentName: name },
  });
  return c.html(page, 200, {
    "Cache-Control": "no-store",
    // This response body contains a plaintext credential that exists nowhere
    // else. The analytics injector denies `/settings/*` by prefix already;
    // this is the local half of that control, set by the handler that knows
    // it is rendering a secret rather than by a list in another directory.
    [NO_ANALYTICS_HEADER]: "1",
  });
});

// POST /settings/agents/:id/delete — Revoke an agent token
//
// Session-only alongside its create counterpart: revocation is half of the
// same credential-management surface, and a token that could revoke its owner's
// agents can lock them out of their own automation.
app.post("/settings/agents/:id/delete", async (c) => {
  const logger = createLogger({ path: c.req.path, userId: c.get("userId") });
  const access = await requireAccountSession(c, logger);
  if ("response" in access) return access.response;
  const { user } = access;

  const { id } = c.req.param();
  const agentResult = await getAgent(c.env.DB, id, logger);
  if (agentResult.success && agentResult.data.ownerId === user.id) {
    const deleteResult = await deleteAgent(c.env.DB, id, logger);
    if (deleteResult.success) {
      await recordAudit(c.env.DB, logger, {
        action: "agent.revoked",
        actorType: "user",
        actorId: user.id,
        subject: id,
      });
    }
  }
  return c.redirect("/settings", 302);
});

// GET /p/:name — Repo view (files + commit log) - DEPRECATED: Use /:namespace/:slug
app.get("/p/:name", async (c) => {
  const { name } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({
    path: c.req.path,
    userId,
    projectName: name,
  });

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProject(c.env.STATE, name, logger),
  ]);

  if (!projectResult.success) {
    logger.warn("Project not found", { name });
    return c.html(errorPage(404, `Project '${name}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    logger.warn("Project not found or access denied", { name, userId });
    return c.html(errorPage(404, `Project '${name}' not found.`, userResult), 404);
  }

  let files: string[] = [];
  // Distinguishes "this repo is empty" from "the listing failed": both leave
  // `files` empty, but only the first should hide content-gated actions.
  let filesUnavailable = false;
  let treeTooLarge = false;
  let log: Array<{ sha: string; message: string; author: string; timestamp: number }> = [];
  let readme: string | null = null;
  let importProgress = null;

  // Check for active import
  const importResult = await getImportProgress(
    c.env.DB,
    project.namespace || "@legacy",
    project.slug || project.name,
    logger,
  );
  if (importResult.success && importResult.data && importResult.data.status !== "completed") {
    importProgress = importResult.data;
  }

  // Fetch upstream sync status — guard: skip for legacy entries without a namespace
  let syncStatus: {
    hasUpdates?: boolean;
    commitsBehind?: number;
    latestCommit?: string;
    lastCheckedAt?: string;
  } | null = null;
  let canSync = false;
  if (project.namespace) {
    const legacyNamespace = project.namespace ?? "@legacy";
    const legacySlug = project.slug ?? project.name;
    const syncStatusResult = await getSyncStatus(c.env.STATE, legacyNamespace, legacySlug, logger);
    if (syncStatusResult.success && syncStatusResult.data) {
      syncStatus = syncStatusResult.data;
    }
    canSync =
      !!getProjectSourceUrl(project) &&
      !!userId &&
      project.ownerType === "user" &&
      project.ownerId === userId &&
      project.importCompleted !== false;
  }
  const isOwner = !!userId && project.ownerType === "user" && project.ownerId === userId;
  const canWrite = await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId);

  const snapshotResult = await readRepoSnapshot(c.env.STATE, project, logger);
  if (snapshotResult.success && snapshotResult.data) {
    files = snapshotResult.data.files;
    log = snapshotResult.data.commits;
    readme = snapshotResult.data.readme;
  } else {
    // Cache miss or corrupt entry — fall back to git clone. This deprecated
    // route makes no ref advertisement, so it has no live tip to validate the
    // view cache against and always clones (once).
    const tokenResult = await freshRepoToken(c.env.ARTIFACTS, project.remote, "read", logger);
    if (tokenResult.success) {
      const data = await loadRepoPageData(
        c.env.STATE,
        c.env.ARTIFACTS,
        project,
        tokenResult.data,
        projectDefaultBranch(project),
        undefined,
        undefined,
        logger,
      );
      files = data.files;
      filesUnavailable = data.filesUnavailable;
      treeTooLarge = data.treeTooLarge === true;
      log = data.log;
      readme = data.readme;
    } else {
      // Repo unreachable — render with empty data
      filesUnavailable = true;
      logger.warn("Error loading repo data", { error: tokenResult.error.message });
    }
  }

  const githubAppMissing = await githubAppMissingFor(c.env, project, canWrite, logger);
  logger.debug("Rendering project page", {
    name,
    fileCount: files.length,
    hasImport: !!importProgress,
  });
  return c.html(
    <RepoPage
      project={{
        name: project.name,
        namespace: project.namespace,
        slug: project.slug,
        ...(project.visibility !== undefined ? { visibility: project.visibility } : {}),
        ownerType: project.ownerType,
        remote: project.remote,
        createdAt: project.createdAt,
        sourceUrl: getProjectSourceUrl(project),
        sourceProvider: project.sourceProvider,
        sourceOwner: project.sourceOwner,
        sourceRepo: project.sourceRepo,
        lastSyncedAt: project.lastSyncedAt,
        lastSyncedCommit: project.lastSyncedCommit,
        lastSyncStatus: project.lastSyncStatus,
        // Raw upstream failure text and the auto-sync setting are for writers;
        // the page still says when the project last synced.
        ...(canWrite
          ? { lastSyncError: project.lastSyncError, autoSyncEnabled: project.autoSyncEnabled }
          : {}),
      }}
      files={files}
      filesUnavailable={filesUnavailable}
      treeTooLarge={treeTooLarge}
      cloneUrl={`${new URL(c.req.url).origin}/${project.namespace}/${project.slug}.git`}
      log={log}
      readme={readme}
      user={userResult}
      importProgress={importProgress && importProgressForViewer(importProgress, canWrite)}
      syncStatus={syncStatus}
      canSync={canSync}
      isOwner={isOwner}
      canWrite={canWrite}
      nonce={c.get("cspNonce") ?? ""}
      githubAppMissing={githubAppMissing}
      policyAbsent={
        policyFileMissing(files, filesUnavailable, true, canWrite) &&
        !(await orgDefaultPolicyCovers(c.env, project, logger))
      }
      importedFromGitHub={githubRepoKey(project) !== null}
    />,
  );
});

/** How many open pull requests the "Changes requested" filter looks through (SI-243). */
const REVIEW_FILTER_SCAN = 200;

/**
 * The Changes list (forge #21) for a project the caller can read: one tab of
 * changes for the URL's filters, the tab counts, and each row's gates,
 * reviews and author. Shared by the namespaced and legacy routes.
 */
async function renderChangesList(
  c: Context<{ Bindings: Env }>,
  project: ProjectEntry,
  userResult: Awaited<ReturnType<typeof getCurrentUser>>,
  logger: ReturnType<typeof createLogger>,
): Promise<Response> {
  const filters = parseChangeListFilters({
    state: c.req.query("state"),
    author: c.req.query("author"),
    q: c.req.query("q"),
    review: c.req.query("review"),
    page: c.req.query("page"),
  });
  const scope = { projectId: project.id, projectName: project.name };
  const query = {
    ...scope,
    ...(filters.author !== undefined ? { author: filters.author } : {}),
    ...(filters.q !== undefined ? { q: filters.q } : {}),
  };
  // "Changes requested" (SI-243) reads each pull request's GitHub review from
  // KV, which SQL can't filter on: it scans the open changes that have a pull
  // request, newest first, keeps those whose latest review asks for changes,
  // and pages through them here. Merged and closed pull requests never ask.
  const reviewFilter = filters.review !== undefined;
  const [pageResult, countsResult, authors, canWrite] = await Promise.all([
    listChangePage(
      c.env.DB,
      logger,
      reviewFilter
        ? { ...query, state: "open", withPullRequest: true, limit: REVIEW_FILTER_SCAN, offset: 0 }
        : {
            ...query,
            state: filters.state,
            limit: CHANGES_PAGE_SIZE,
            offset: (filters.page - 1) * CHANGES_PAGE_SIZE,
          },
    ),
    countChangesByState(c.env.DB, logger, query),
    listChangeAuthors(c.env.DB, logger, scope),
    canWriteProject(c.env.DB, project, credentialBindingFrom(c), c.get("userId")),
  ]);
  if (!pageResult.success || !countsResult.success) {
    return c.html(errorPage(500, "Error loading changes. Please try again.", userResult), 500);
  }

  let { rows, hasMore } = pageResult.data;
  let counts = countsResult.data;
  const prReviews = await readPrReviews(
    c.env.STATE,
    rows.filter((row) => row.githubPrNumber !== undefined).map((row) => row.id),
    logger,
  );
  if (reviewFilter) {
    if (hasMore) {
      logger.warn("Changes-requested filter scanned only the newest open pull requests", {
        scanned: REVIEW_FILTER_SCAN,
      });
    }
    const asking = rows.filter(
      (row) => prReviewState(row, prReviews.get(row.id)) === "changes_requested",
    );
    counts = { open: asking.length, merged: 0, closed: 0, all: asking.length };
    const inTab = filters.state === "open" || filters.state === "all" ? asking : [];
    const start = (filters.page - 1) * CHANGES_PAGE_SIZE;
    rows = inTab.slice(start, start + CHANGES_PAGE_SIZE);
    hasMore = inTab.length > start + CHANGES_PAGE_SIZE;
  }
  const rowIds = rows.map((row) => row.id);
  const [facts, overlaps] = await Promise.all([
    loadChangeListFacts(c.env.DB, logger, rowIds),
    findOverlappingChanges(c.env.DB, logger, rowIds),
  ]);
  facts.overlaps = overlaps;
  facts.prReviews = prReviews;
  const now = new Date();
  const layerMode = await promotesToGitHub(c.env, logger, project);
  const views = rows.map((row) => ({ row, view: toChangeRowView(row, facts, { now, layerMode }) }));
  logger.debug("Rendering changes page", { name: project.name, changeCount: rows.length });
  return c.html(
    <ChangesPage
      project={projectRef(project)}
      canWrite={canWrite}
      filters={filters}
      counts={counts}
      groups={
        filters.state === "open"
          ? groupChangeRows(views, { viewerCanWrite: canWrite, layerMode })
          : []
      }
      rows={filters.state === "open" ? [] : views.map(({ view }) => view)}
      hasOlder={hasMore}
      authors={authors}
      now={now}
      user={userResult}
      usageNotice={await usageBannerFor(c, logger)}
    />,
  );
}

/**
 * Whether a project's accepted changes go on to a GitHub pull request, so the
 * pages say "Ready to promote" rather than "Ready to merge". Only a project
 * linked to GitHub and not mirroring to it (layer mode) promotes; one with a
 * push mirror on (forge mode) merges in Stratum, and promoting there answers
 * 409 PUSH_MIRROR_ENABLED (SI-49). The mirror is read only for a linked
 * project; a failed read keeps the linked project's label, since this is only
 * a label and the promote route checks again.
 */
export async function promotesToGitHub(
  env: Pick<Env, "DB">,
  logger: Logger,
  project: ProjectEntry,
): Promise<boolean> {
  return (await mergeTargetOf(env, logger, project)).layerMode;
}

/**
 * Both answers the change page needs from one read of the mirror (SI-317):
 * whether accepted changes are promoted to GitHub (`layerMode`, as
 * {@link promotesToGitHub}), and whether the project is linked to GitHub but
 * mirrors to it, so changes merge here (`mergesInStratum`). A failed read is
 * neither: the page keeps the linked project's Promote label, as before, and
 * the promote route checks again.
 */
async function mergeTargetOf(
  env: Pick<Env, "DB">,
  logger: Logger,
  project: ProjectEntry,
): Promise<{ layerMode: boolean; mergesInStratum: boolean }> {
  if (githubRepoKey(project) === null) return { layerMode: false, mergesInStratum: false };
  const mode = await pushMirrorMode(env.DB, logger, project.id);
  return { layerMode: mode !== "forge", mergesInStratum: mode === "forge" };
}

// GET /p/:name/changes — Changes list
app.get("/p/:name/changes", async (c) => {
  const { name } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({
    path: c.req.path,
    userId,
    projectName: name,
  });

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProject(c.env.STATE, name, logger),
  ]);

  if (!projectResult.success) {
    logger.warn("Project not found for changes", { name });
    return c.html(errorPage(404, `Project '${name}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    logger.warn("Project not found or access denied", { name, userId });
    return c.html(errorPage(404, `Project '${name}' not found.`, userResult), 404);
  }

  return renderChangesList(c, project, userResult, logger);
});

// GET /changes/:id — Change detail
app.get("/changes/:id", async (c) => {
  const { id } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({
    path: c.req.path,
    userId,
    changeId: id,
  });

  const [userResult, changeResult] = await Promise.all([
    getCurrentUser(c, logger),
    getChange(c.env.DB, logger, id),
  ]);

  if (!changeResult.success) {
    logger.warn("Change not found", { id });
    return c.html(errorPage(404, `Change '${id}' not found.`, userResult), 404);
  }
  const change = changeResult.data;

  const projectResult = await projectForChange(c.env.STATE, change, logger);
  if (!projectResult.success) {
    logger.error("Project not found for change", projectResult.error, { project: change.project });
    return c.html(errorPage(500, "Project not found.", userResult), 500);
  }

  if (
    !(await canReadProject(
      c.env.DB,
      projectResult.data,
      credentialBindingFrom(c),
      userId,
      agentOwnerId,
    ))
  ) {
    logger.warn("Change not found or access denied", { id, userId });
    return c.html(errorPage(404, undefined, userResult), 404);
  }

  // A promoted change whose pull request closed without the webhook reaching
  // us (Stratum issue #20): checked in the background, shown on the next view.
  reconcileOnView(c.env, logger, projectResult.data, change, getWaitUntil(c));

  const [
    evalRunsResult,
    commentsResult,
    reviewsResult,
    costsResult,
    provenanceResult,
    checksResult,
  ] = await Promise.all([
    listEvalRuns(c.env.DB, logger, change.id),
    listComments(c.env.DB, logger, change.id),
    listReviews(c.env.DB, logger, change.id),
    getChangeCostSummary(c.env.DB, logger, change.id),
    getProvenance(c.env.DB, logger, change.id),
    // Only the evaluated revision's checks: an older revision's results say
    // nothing about the code this page is showing (#414).
    change.evaluatedSha !== undefined
      ? latestChecksForRevision(c.env.DB, logger, change.id, change.evaluatedSha)
      : Promise.resolve({ success: true as const, data: [] }),
  ]);

  // Provenance only exists once the change has merged; absence is normal, not an
  // error — the page simply omits the provenance card.
  const provenance = provenanceResult.success ? provenanceResult.data : null;

  // The diff is only renderable while the workspace still exists and the
  // change has not landed or been closed; failures degrade to "no diff
  // section". A promoted change is reviewed on its pull request, but the page
  // still has to say what the change is.
  /** What the change page says about a diff that may be out of date. */
  function staleness(view: ChangeDiffView): {
    stale?: "refreshing" | "behind" | "unverified";
  } {
    if (view.source === "cache-unverified") return { stale: "unverified" };
    if (view.source === "cache-behind") return { stale: view.refreshing ? "refreshing" : "behind" };
    return {};
  }

  const DIFFABLE_STATUSES = [
    "open",
    "evaluating",
    "needs_changes",
    "accepted",
    "approved",
    "promoted",
  ];
  // Read through the change-diff cache (Stratum issue #19): two ref lookups on
  // a hit, the two clones only on a miss. Started here so it runs alongside
  // the lookups below rather than after them.
  const diffPromise = (async (): Promise<{
    files: ReturnType<typeof parseUnifiedDiff>;
    context: {
      commits: ChangeCommit[];
      behindBy: number;
      forkPoint: string;
      stale?: "refreshing" | "behind" | "unverified";
    };
  } | null> => {
    if (!DIFFABLE_STATUSES.includes(change.status)) return null;
    const workspaceResult = await getWorkspace(
      c.env.STATE,
      projectResult.data.id,
      change.workspace,
      logger,
    );
    if (!workspaceResult.success) return null;
    const waitUntil = getWaitUntil(c);
    const loaded = await loadChangeDiff(c.env, logger, {
      project: projectResult.data,
      workspaceRemote: workspaceResult.data.remote,
      ...(waitUntil !== undefined ? { waitUntil } : {}),
      // Its evaluation is building this diff right now, and a second build in
      // the same isolate can exhaust its memory: serve the cache or nothing.
      compute: change.status !== "evaluating",
    });
    if (!loaded.success) {
      logger.warn("Failed to load change diff", {
        changeId: change.id,
        error: loaded.error.message,
      });
      return null;
    }
    if (loaded.data === null) return null;
    logger.debug("Change diff loaded", { changeId: change.id, source: loaded.data.source });
    return {
      files: parseUnifiedDiff(loaded.data.diff),
      context: {
        commits: loaded.data.commits,
        behindBy: loaded.data.behindBy,
        forkPoint: loaded.data.forkPoint,
        ...staleness(loaded.data),
      },
    };
  })();
  if (!evalRunsResult.success) {
    logger.error("Failed to list eval runs", evalRunsResult.error);
  }

  const evalRuns = evalRunsResult.success
    ? evalRunsResult.data.map((run) => ({
        id: run.id,
        evaluatorType: run.evaluatorType,
        score: run.score,
        passed: run.passed,
        reason: run.reason,
        ...(run.issues !== undefined ? { issues: run.issues } : {}),
        ranAt: run.ranAt,
        ...(run.roundId !== undefined ? { roundId: run.roundId } : {}),
        ...(run.outcome !== undefined ? { outcome: run.outcome } : {}),
      }))
    : [];

  // Who opened it, by name (a failed lookup leaves the row out rather than
  // failing the page); whether the viewer may review; and, for a change from
  // the mirror's pull request, where it came from (#420). Independent of each
  // other and of the diff, so they run together.
  const comments = commentsResult.success ? commentsResult.data : [];
  const reviews = reviewsResult.success ? reviewsResult.data : [];
  const [author, actorsResult, canReview, externalResult, usageNotice, loadedDiff, overlaps] =
    await Promise.all([
      change.createdByUserId !== undefined
        ? getUser(c.env.DB, change.createdByUserId, logger)
        : Promise.resolve(null),
      // Every reviewer, comment author and agent the page names, in one batch
      // (SI-24), so it shows `@handle` and agent names instead of ids.
      resolveActorNames(c.env.DB, logger, {
        userIds: [
          ...reviews.map((review) => review.reviewerId),
          ...comments.filter((cm) => cm.authorType === "user").map((cm) => cm.authorId),
        ],
        agentIds: [
          ...comments.filter((cm) => cm.authorType === "agent").map((cm) => cm.authorId),
          ...(change.agentId !== undefined ? [change.agentId] : []),
          ...(provenance?.agentId !== undefined ? [provenance.agentId] : []),
        ],
      }),
      userResult
        ? canWriteProject(c.env.DB, projectResult.data, credentialBindingFrom(c), userId)
        : Promise.resolve(false),
      getExternalPullRequestByChange(c.env.DB, logger, change.id),
      usageBannerFor(c, logger),
      diffPromise,
      // Other open changes that edit the same files (SI-59).
      findOverlappingChanges(c.env.DB, logger, [change.id]),
    ]);
  const diffFiles = loadedDiff?.files ?? null;
  const diffContext = loadedDiff?.context ?? null;
  const externalPullRequest =
    externalResult.success && externalResult.data !== null
      ? externalPullRequestForViewer(toExternalPullRequestView(externalResult.data), canReview)
      : null;
  let requireContributorAgreement = false;
  if (externalPullRequest !== null) {
    const mirror = await getPushMirror(c.env.DB, logger, projectResult.data.id);
    // Unknown is shown as required: the server decides either way, and an
    // extra checkbox costs less than an import refused for a missing one.
    requireContributorAgreement =
      !mirror.success || mirror.data === null || mirror.data.requireContributorAgreement;
  }
  // Shown only while it is about the revision on the page (SI-54).
  const waiting = change.promotionWaiting;
  let promotionWaiting: ChangeDetailPromotionWaiting | undefined;
  if (
    waiting !== undefined &&
    change.status === "accepted" &&
    waiting.sha === change.evaluatedSha
  ) {
    promotionWaiting = { since: waiting.since, reason: waiting.reason };
    if (waiting.notifiedAt !== undefined) {
      promotionWaiting.notifiedAt = waiting.notifiedAt;
    }
    // Who was told is a detail, and one for writers: a reader of a public
    // project sees that someone was emailed, not who. A failed read leaves it
    // out, not the page.
    if (waiting.notifiedAt !== undefined && canReview) {
      try {
        const notified = await getUser(c.env.DB, waiting.userId, logger);
        if (notified.success) promotionWaiting.notifiedUsername = notified.data.username;
      } catch (error) {
        logger.warn("Could not read who was told a change waits on them", {
          changeId: change.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (waiting.remindedAt !== undefined) promotionWaiting.remindedAt = waiting.remindedAt;
  }
  // A blocking AI review running as a job (SI-33) is what an evaluating
  // change waits on; the page says so. A failed read just leaves it unsaid.
  // With it, how long the review may take, from the budget the job's own
  // deadline is built from (SI-273).
  let reviewInProgressSince: string | undefined;
  let reviewBudgetMinutes: number | undefined;
  if (change.status === "evaluating" && change.evalRunId !== undefined) {
    const job = await findOpenReviewerJob(c.env.DB, logger, {
      changeId: change.id,
      runId: change.evalRunId,
    });
    if (job.success && job.data?.mode === "blocking") {
      reviewInProgressSince = job.data.startedAt ?? job.data.createdAt;
      reviewBudgetMinutes = reviewJobBudgetMinutes(c.env, job.data.policy);
    }
  }
  // The viewer's own Useful and Wrong marks on AI review findings (SI-263):
  // a writer marks findings, so only a writer gets them, and only when a
  // review left findings to mark. A failed read shows the buttons unmarked.
  let findingMarks: Record<string, FindingVerdict> | undefined;
  if (canReview && userResult && evalRuns.some((run) => run.issues?.some(isFindingLine))) {
    findingMarks = {};
    try {
      for (const vote of await listChangeFeedback(c.env.STATE, change.id)) {
        if (vote.voter.type === "user" && vote.voter.id === userResult.id) {
          findingMarks[vote.findingKey] = vote.verdict;
        }
      }
    } catch (error) {
      logger.warn("Could not read the marks on review findings", {
        changeId: change.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // The project's merge freeze (SI-293), for the writers who would otherwise
  // be offered Merge. A failed read leaves the button: the merge route reads
  // the freeze again and refuses if it is on.
  let mergeFreeze: MergeFreezeView | undefined;
  if (canReview && ["approved", "accepted", "promoted"].includes(change.status)) {
    const freeze = await getMergeFreeze(c.env.DB, logger, projectResult.data.id);
    if (freeze.success && freeze.data !== null) {
      mergeFreeze = await toMergeFreezeView(c.env.DB, logger, freeze.data);
    }
  }
  logger.debug("Rendering change detail page", { id });
  return c.html(
    <ChangeDetailPage
      change={{
        id: change.id,
        project: change.project,
        workspace: change.workspace,
        status: change.status,
        ...(change.evalScore !== undefined ? { evalScore: change.evalScore } : {}),
        ...(change.evalPassed !== undefined ? { evalPassed: change.evalPassed } : {}),
        ...(change.evalReason !== undefined
          ? {
              evalReason: canReview
                ? change.evalReason
                : changeEvalReasonForViewer(change.evalReason),
            }
          : {}),
        ...(change.policyAbsent === true ? { policyAbsent: true } : {}),
        ...(change.policySource !== undefined ? { policySource: change.policySource } : {}),
        createdAt: change.createdAt,
        ...(change.mergedAt !== undefined ? { mergedAt: change.mergedAt } : {}),
        ...(change.githubPrUrl !== undefined ? { githubPrUrl: change.githubPrUrl } : {}),
        ...(change.githubPrNumber !== undefined ? { githubPrNumber: change.githubPrNumber } : {}),
        ...(change.githubPrOpenedAs !== undefined
          ? { githubPrOpenedAs: change.githubPrOpenedAs }
          : {}),
        ...(change.githubPrAuthor !== undefined ? { githubPrAuthor: change.githubPrAuthor } : {}),
        ...(change.githubPrOpenedAsAppBecause !== undefined
          ? { githubPrOpenedAsAppBecause: change.githubPrOpenedAsAppBecause }
          : {}),
        ...(change.githubPrState !== undefined ? { githubPrState: change.githubPrState } : {}),
        ...(change.githubPrDraft !== undefined ? { githubPrDraft: change.githubPrDraft } : {}),
        ...(change.evaluatedSha !== undefined ? { evaluatedSha: change.evaluatedSha } : {}),
        ...(change.title !== undefined ? { title: change.title } : {}),
        ...(change.description !== undefined ? { description: change.description } : {}),
        ...(author?.success ? { openedBy: author.data.username } : {}),
        ...(change.agentId !== undefined ? { agentId: change.agentId } : {}),
        ...(change.agentModel !== undefined ? { agentModel: change.agentModel } : {}),
        ...(promotionWaiting !== undefined ? { promotionWaiting } : {}),
      }}
      diffContext={
        diffContext && { ...diffContext, branch: projectDefaultBranch(projectResult.data) }
      }
      evalRuns={evalRuns}
      checks={checksResult.success ? checksResult.data.map(toCheckRunView) : []}
      provenance={provenance}
      comments={comments}
      reviews={reviews}
      actors={actorsResult.success ? actorsResult.data : NO_ACTOR_NAMES}
      costs={canReview && costsResult.success ? costsResult.data : []}
      diff={diffFiles}
      overlaps={overlaps.get(change.id) ?? []}
      externalPullRequest={externalPullRequest}
      requireContributorAgreement={requireContributorAgreement}
      {...(await mergeTargetOf(c.env, logger, projectResult.data))}
      {...(importNotice(c.req.query("import")) !== undefined
        ? { importNotice: importNotice(c.req.query("import")) as string }
        : {})}
      canReview={canReview}
      {...(mergeFreeze !== undefined ? { mergeFreeze } : {})}
      viewerIsAuthor={
        userResult !== null &&
        userResult !== undefined &&
        change.createdByUserId !== undefined &&
        change.createdByUserId === userResult.id
      }
      projectRef={projectRef(projectResult.data)}
      user={userResult}
      usageNotice={usageNotice}
      {...(reviewInProgressSince !== undefined ? { reviewInProgressSince } : {})}
      {...(reviewBudgetMinutes !== undefined ? { reviewBudgetMinutes } : {})}
      {...(findingMarks !== undefined ? { findingMarks } : {})}
      nonce={c.get("cspNonce") ?? ""}
    />,
  );
});

// GET /p/:name/workspaces — Workspaces list
app.get("/p/:name/workspaces", async (c) => {
  const { name } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({
    path: c.req.path,
    userId,
    projectName: name,
  });

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProject(c.env.STATE, name, logger),
  ]);

  if (!projectResult.success) {
    logger.warn("Project not found for workspaces", { name });
    return c.html(errorPage(404, `Project '${name}' not found.`, userResult), 404);
  }

  // Writers only, as on the namespaced workspaces page.
  if (
    !(await canWriteProject(
      c.env.DB,
      projectResult.data,
      credentialBindingFrom(c),
      userId,
      agentOwnerId,
    ))
  ) {
    logger.warn("Project not found or access denied", { name, userId });
    return c.html(errorPage(404, undefined, userResult), 404);
  }

  const project = projectResult.data;

  const workspacesResult = await listWorkspaces(c.env.STATE, project.id, logger);
  if (!workspacesResult.success) {
    logger.error("Failed to list workspaces", workspacesResult.error);
    return c.html(errorPage(500, "Error loading workspaces.", userResult), 500);
  }

  const view = workspacesResult.data.map((ws) => ({
    name: ws.name,
    createdAt: ws.createdAt,
  }));

  const canWrite = await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId);
  logger.debug("Rendering workspaces page", { name, workspaceCount: view.length });
  return c.html(
    <WorkspacesPage
      project={projectRef(project)}
      workspaces={view}
      canWrite={canWrite}
      user={userResult}
    />,
  );
});

// GET /:namespace/:slug/changes — Changes list (namespace format)
app.get("/:namespace/:slug/changes", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.notFound();
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  return renderChangesList(c, project, userResult, logger);
});

/**
 * The org that owns the project, when the signed-in viewer is a member of it:
 * the project's Activity page links the org's feed (SI-334), which only its
 * members can open. Undefined for anyone else, or when a lookup fails.
 */
async function orgOfProjectForMember(
  db: D1Database,
  logger: ReturnType<typeof createLogger>,
  project: ProjectEntry,
  userId: string | undefined,
): Promise<{ slug: string; name: string } | undefined> {
  if (project.ownerType !== "org" || userId === undefined) return undefined;
  const member = await isOrgMember(db, logger, project.ownerId, userId);
  if (!member.success || !member.data) return undefined;
  const org = await getOrg(db, logger, project.ownerId);
  return org.success ? { slug: org.data.slug, name: org.data.name } : undefined;
}

// GET /:namespace/:slug/activity — Project activity feed
app.get("/:namespace/:slug/activity", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.notFound();
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  const eventsResult = await listProjectEvents(c.env.DB, logger, project.id);
  if (!eventsResult.success) {
    logger.error("Failed to list project events", eventsResult.error);
    return c.html(errorPage(500, "Error loading activity. Please try again.", userResult), 500);
  }

  const canWrite = await canWriteProject(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );
  const events = eventsForViewer(eventsResult.data, canWrite);
  const idsOf = (type: "user" | "agent") =>
    events.flatMap((e) => (e.actorType === type && e.actorId !== undefined ? [e.actorId] : []));
  const [actors, changeTitles] = await Promise.all([
    resolveActorNames(c.env.DB, logger, { userIds: idsOf("user"), agentIds: idsOf("agent") }),
    changeTitlesById(
      c.env.DB,
      logger,
      project,
      events.flatMap((e) =>
        typeof e.payload.changeId === "string" && e.payload.changeId !== ""
          ? [e.payload.changeId]
          : [],
      ),
    ),
  ]);
  const org = await orgOfProjectForMember(c.env.DB, logger, project, userId);
  return c.html(
    <ActivityPage
      project={projectRef(project)}
      events={events}
      canWrite={canWrite}
      user={userResult}
      actors={actors.success ? actors.data : NO_ACTOR_NAMES}
      changeTitles={changeTitles}
      {...(org !== undefined ? { org } : {})}
    />,
  );
});

// GET /:namespace/:slug/tags — Tags listing (annotated + lightweight, #182)
app.get("/:namespace/:slug/tags", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.notFound();
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  // Minted only if the tags must be cloned or `listRefs` is unavailable (SI-348).
  const readToken = lazyRepoToken(c.env.ARTIFACTS, project.remote, "read", logger);
  const tagsResult = await listRepoTags(project.remote, readToken, logger, undefined, {
    artifacts: c.env.ARTIFACTS,
    ...(project.id ? { detailCache: kvTagDetailCache(c.env.STATE, project.id, logger) } : {}),
  });
  if (!tagsResult.success) {
    logger.error("Failed to list tags", tagsResult.error);
    return c.html(errorPage(500, "Error loading tags. Please try again.", userResult), 500);
  }

  const canWrite = await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId);
  return c.html(
    <TagsPage
      project={projectRef(project)}
      tags={tagsResult.data.tags}
      canWrite={canWrite}
      truncated={tagsResult.data.truncated}
      totalTagCount={tagsResult.data.totalTagCount}
      user={userResult}
    />,
  );
});

const REF_LOAD_ERROR = "Error loading repository. Please try again.";

/**
 * `resolveBranchRef` reports a request-shaped refusal as a tagged object and a
 * transport failure as an `AppError`; only the former carries a `kind`.
 */
function isRefResolutionFailure(
  error: RefResolutionFailure | AppError,
): error is RefResolutionFailure {
  return "kind" in error;
}

/** How a UI view should answer a `?ref=` it could not honour. */
function refFailureAnswer(failure: RefResolutionFailure): {
  message: string;
  status: 400 | 404 | 409;
} {
  switch (failure.kind) {
    case "invalid":
      return { message: `Invalid branch name '${failure.name}'.`, status: 400 };
    case "not-found":
      return {
        message: `Branch '${failure.name}' not found in this repository.`,
        status: 404,
      };
    case "ambiguous":
      return {
        message: `Ref '${failure.name}' is ambiguous: it names both refs/heads/${failure.name} and refs/tags/${failure.name}. Rename one of them, or browse by a name that is unique.`,
        status: 409,
      };
  }
}

type UiRefResolution =
  /**
   * `oid` is the branch tip from the full (untruncated) ref advertisement, set
   * only when a ref was requested. The switcher's listing is capped, so a
   * requested branch past the cut would otherwise have no tip to validate the
   * view cache against and would clone on every view. It is the fallback only:
   * the switcher advertises later in the same request, so its tip is newer.
   */
  | { resolved: true; branch: string; oid?: string }
  | { resolved: false; message: string; status: 400 | 404 | 409 | 500 };

/**
 * Resolves `?ref=` for a ref-scoped UI view.
 *
 * Absent means the project's default branch — the behaviour these views had
 * before multi-branch support, unchanged. Present is checked against the
 * remote's own advertisement and, if it does not name exactly one branch, the
 * view says so: an unknown ref must never fall back to the default branch, or
 * the page would show one tree under a URL naming another (PRD edge case 1).
 */
async function resolveUiRef(
  requestedRef: string | undefined,
  remote: string,
  readToken: string | null,
  defaultBranch: string,
  logger: Logger,
  artifacts: Env["ARTIFACTS"],
): Promise<UiRefResolution> {
  // An empty `ref=` means "no preference", matching `resolveRequestedRef` in
  // routes/projects.ts: a GET form submitted with nothing chosen sends exactly
  // that, and answering a browser's default submission with a 400 would be a
  // worse contract than reading it as unspecified.
  if (requestedRef === undefined || requestedRef === "") {
    return { resolved: true, branch: defaultBranch };
  }
  if (readToken === null) return { resolved: false, message: REF_LOAD_ERROR, status: 500 };

  const resolved = await resolveBranchRef(remote, readToken, logger, requestedRef, undefined, {
    artifacts,
  });
  if (resolved.success) {
    return { resolved: true, branch: resolved.data.name, oid: resolved.data.oid };
  }
  if (isRefResolutionFailure(resolved.error)) {
    return { resolved: false, ...refFailureAnswer(resolved.error) };
  }
  logger.error("Failed to resolve requested ref", resolved.error, { ref: requestedRef });
  return { resolved: false, message: REF_LOAD_ERROR, status: 500 };
}

/**
 * Branch names for the switcher.
 *
 * Best-effort on purpose: a page that rendered before this feature existed must
 * not start failing because a ref advertisement did. A failure is logged and
 * yields no switcher, never an error page.
 */
async function loadSwitcherBranchNames(
  remote: string,
  readToken: string | null,
  defaultBranch: string,
  logger: Logger,
  artifacts: Env["ARTIFACTS"],
  recency?: SwitcherRecency,
): Promise<string[]> {
  const branches = await loadSwitcherBranches(
    remote,
    readToken,
    defaultBranch,
    logger,
    artifacts,
    recency,
  );
  return branches.map((branch) => branch.name);
}

/** What the switcher needs to list branches newest-committed first (SI-128). */
type SwitcherRecency = {
  kv: Env["STATE"];
  artifacts: Env["ARTIFACTS"];
  projectId: string;
  waitUntil: ((promise: Promise<unknown>) => void) | undefined;
};

function switcherRecency(
  c: Context<{ Bindings: Env }>,
  project: ProjectEntry,
): SwitcherRecency | undefined {
  if (!project.id) return undefined;
  return {
    kv: c.env.STATE,
    artifacts: c.env.ARTIFACTS,
    projectId: project.id,
    waitUntil: getWaitUntil(c),
  };
}

/**
 * {@link loadSwitcherBranchNames}, keeping each branch's tip oid. With
 * `recency`, the branches come newest-committed first (see
 * `orderBranchesByRecency`); without it, in name order.
 */
async function loadSwitcherBranches(
  remote: string,
  readToken: string | null,
  defaultBranch: string,
  logger: Logger,
  artifacts: Env["ARTIFACTS"],
  recency?: SwitcherRecency,
): Promise<Array<{ name: string; oid: string }>> {
  if (readToken === null) return [];
  const result = await listRepoBranches(remote, readToken, logger, defaultBranch, undefined, {
    artifacts,
  });
  if (!result.success) {
    logger.warn("Failed to list branches for the switcher", { error: result.error });
    return [];
  }
  if (recency === undefined) return result.data.branches;
  return orderBranchesByRecency(
    result.data.branches,
    kvTipDateStore(recency.kv, recency.projectId, logger),
    nativeTipDateReader(recency.artifacts, remote, logger),
    recency.waitUntil,
  );
}

type RepoPageData = {
  files: string[];
  filesUnavailable: boolean;
  log: CommitLogEntry[];
  readme: string | null;
  /** The tree has more files than Stratum lists (SI-349), so none are shown. */
  treeTooLarge?: boolean;
  /**
   * Set when the page is a cached view of an earlier commit, served while a
   * background read catches it up: the commit the view was taken at.
   */
  behindAt?: string;
};

/**
 * Whether the project page should tell a writer that no GitHub App
 * installation covers the project's repository (SI-227). False for readers,
 * for projects not imported from GitHub, and whenever coverage can't be
 * told: a page never shows a warning it isn't sure of.
 */
/**
 * The "Set up this project" card (SI-449) for a person who administers the
 * project, viewing its default branch; undefined for anyone else, on any other
 * branch, or once the card is closed. `policyApplies` is asked only when the
 * card is open.
 */
async function projectSetupFor(
  c: Context<{ Bindings: Env }>,
  project: ProjectEntry,
  onDefaultBranch: boolean,
  logger: Logger,
  policyApplies: () => Promise<boolean | undefined>,
): Promise<ProjectSetupChecklist | undefined> {
  const userId = c.get("userId");
  if (!userId || !onDefaultBranch || !project.id) return undefined;
  if (!(await isProjectAdmin(c.env.DB, project, credentialBindingFrom(c), userId))) {
    return undefined;
  }
  if ((await readProjectSetupClosed(c.env.STATE, project.id, logger)) !== null) return undefined;
  const checklist = await buildProjectSetupChecklist(
    c.env,
    project,
    { viewerId: userId, policyApplies: await policyApplies() },
    logger,
  );
  return checklist ?? undefined;
}

/** The setup card's dismissal outcome from `?setup=`, if it is one the page knows. */
function setupNoticeFrom(value: string | undefined): { setupNotice?: "dismissed" | "failed" } {
  return value === "dismissed" || value === "failed" ? { setupNotice: value } : {};
}

async function githubAppMissingFor(
  env: Env,
  project: ProjectEntry,
  canWrite: boolean,
  logger: Logger,
): Promise<boolean> {
  if (!canWrite) return false;
  const repo = resolveGitHubRepo(project);
  if (!repo) return false;
  const coverage = await appCoverage(env, repo.owner, repo.repo, projectPrincipal(project), logger);
  return coverage === "not_covered";
}

/**
 * The repo overview's files, log and README when the KV snapshot can't serve them.
 *
 * With `liveHead` (the branch tip from a ref advertisement the caller already
 * made), the per-branch view cache is served stale-while-revalidate: an entry at
 * `liveHead` is served as is; an entry at an older commit is served too —
 * flagged with `behindAt` — while a background clone (via `waitUntil`) replaces
 * it. Only a branch with no entry, or a caller without `waitUntil`, waits for
 * the clone. Without `liveHead`, the clone always runs and nothing is cached —
 * an entry can only be judged current against the live tip.
 *
 * Never fails: an unreachable or empty repository renders as an empty page.
 */
async function loadRepoPageData(
  kv: Env["STATE"],
  artifacts: Env["ARTIFACTS"],
  project: ProjectEntry,
  readToken: string,
  branch: string,
  liveHead: string | undefined,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  logger: Logger,
): Promise<RepoPageData> {
  const cacheable = liveHead !== undefined && !!project.id;
  const cacheProject = { id: project.id };

  if (cacheable) {
    const cached = await readRepoViewCache(kv, cacheProject, branch, logger);
    const current = cached?.headSha === liveHead;
    if (cached && (current || waitUntil)) {
      if (!current && waitUntil) {
        waitUntil(
          refreshRepoView(kv, artifacts, cacheProject, project.remote, readToken, branch, logger),
        );
      }
      return {
        files: cached.files,
        filesUnavailable: false,
        log: cached.commits,
        readme: cached.readme,
        ...(current ? {} : { behindAt: cached.headSha }),
      };
    }
  }

  const viewResult = await loadRepoViewPreferNative(
    artifacts,
    project.remote,
    readToken,
    logger,
    branch,
    project.id
      ? {
          treeCache: kvTreeListingCache(kv, project.id, logger),
          ...(waitUntil ? { waitUntil } : {}),
        }
      : {},
  );
  if (!viewResult.success) {
    // Repo may be empty or unreachable — render with empty data. A tree too
    // large to list (SI-349, code TREE_TOO_LARGE) renders the same way: it is
    // not cloned, and the file list shows as unavailable.
    logger.warn("Error loading repo data", {
      error: viewResult.error.message,
      code: viewResult.error.code,
    });
    return {
      files: [],
      filesUnavailable: true,
      log: [],
      readme: null,
      ...(viewResult.error.code === TREE_TOO_LARGE ? { treeTooLarge: true } : {}),
    };
  }
  const view = viewResult.data;
  if (view.files === null) logger.warn("Failed to list files in repo", { branch });

  // The entry records the commit the clone actually read, not `liveHead`, so it
  // stays correct even if the branch moved between the advertisement and the clone.
  if (cacheable) {
    const write = writeRepoViewCache(kv, cacheProject, branch, view, logger);
    if (waitUntil) waitUntil(write);
    else await write;
  }

  return {
    files: view.files ?? [],
    filesUnavailable: view.files === null,
    log: view.commits,
    readme: view.readme,
  };
}

/**
 * Background half of {@link loadRepoPageData}'s stale-while-revalidate: reads
 * the branch once and replaces its cached view. Skipped when another viewer
 * already claimed the refresh. Never throws — it runs under `waitUntil`, after
 * the response is gone, so a failure can only be logged.
 */
async function refreshRepoView(
  kv: Env["STATE"],
  artifacts: Env["ARTIFACTS"],
  cacheProject: RepoViewCacheProject,
  remote: string,
  readToken: string,
  branch: string,
  logger: Logger,
): Promise<void> {
  try {
    if (!(await claimRepoViewRefresh(kv, cacheProject, branch, logger))) return;
    // Already off the response path, so the listing writes are simply awaited.
    const viewResult = await loadRepoViewPreferNative(
      artifacts,
      remote,
      readToken,
      logger,
      branch,
      {
        treeCache: kvTreeListingCache(kv, cacheProject.id, logger),
      },
    );
    if (!viewResult.success) {
      logger.warn("Background repo view refresh failed", {
        branch,
        error: viewResult.error.message,
      });
      return;
    }
    // Released only once the view is stored. A view that cannot be stored
    // (incomplete, or over the size cap) keeps the claim until its TTL, or every
    // viewer of the still-behind page would start another clone.
    if (await writeRepoViewCache(kv, cacheProject, branch, viewResult.data, logger)) {
      await releaseRepoViewRefresh(kv, cacheProject, branch, logger);
    }
  } catch (error) {
    logger.warn("Background repo view refresh threw", {
      branch,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// GET /:namespace/:slug/branches — Branch listing (registered before the
// catch-all repo view at the bottom of this file, which would otherwise swallow
// it as a slug).
app.get("/:namespace/:slug/branches", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.html(errorPage(400, "Invalid project path."), 400);
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  // A private project must be indistinguishable from a missing one.
  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  const branchesError = errorPage(500, "Error loading branches. Please try again.", userResult);
  // Minted only if `listRefs` is unavailable (SI-348).
  const readToken = lazyRepoToken(c.env.ARTIFACTS, project.remote, "read", logger);

  const defaultBranch = projectDefaultBranch(project);
  const branchesResult = await listRepoBranches(
    project.remote,
    readToken,
    logger,
    defaultBranch,
    undefined,
    { artifacts: c.env.ARTIFACTS },
  );
  if (!branchesResult.success) {
    logger.error("Failed to list branches", branchesResult.error);
    return c.html(branchesError, 500);
  }

  return c.html(
    <BranchesPage
      project={{ name: project.name, namespace: project.namespace, slug: project.slug }}
      branches={branchesResult.data.branches}
      defaultBranch={defaultBranch}
      truncated={branchesResult.data.truncated}
      totalBranchCount={branchesResult.data.totalBranchCount}
      user={userResult}
    />,
  );
});

/**
 * Three issue routes share the same preamble, and getting it wrong leaks
 * project existence. A private project must 404 rather than 403, so an
 * unreadable project is indistinguishable from a missing one — that is why
 * both the lookup miss and the authz failure return the same 404 here, and
 * why this is one helper rather than three copies that could drift apart.
 *
 * Returns `{ errorStatus }` instead of throwing so each caller renders the
 * error in its own page shell.
 */
async function loadIssuePageContext(
  c: {
    env: Env;
    get(key: "userId" | "agentOwnerId"): string | undefined;
    req: { param(key: string): string; path: string; query(key: string): string | undefined };
  } & BindingContext,
): Promise<
  | {
      project: ProjectEntry;
      user: { id: string; email: string; username: string } | null;
      userId: string | undefined;
      logger: ReturnType<typeof createLogger>;
    }
  | { errorStatus: 400 | 404 }
> {
  const namespace = c.req.param("namespace");
  const slug = c.req.param("slug");
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) return { errorStatus: 400 };

  const [user, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);
  if (!projectResult.success) return { errorStatus: 404 };
  const project = projectResult.data;
  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId)))
    return { errorStatus: 404 };

  return { project, user, userId, logger };
}

const issuePageError = (status: 400 | 404 | 500, user?: PageUser) =>
  errorPage(status, status === 400 ? "Invalid project path." : undefined, user);

/**
 * `?page=` as a zero-based page index. Anything not a non-negative integer —
 * absent, "-1", "abc", "1e3" — is page 0 rather than an error: a bad page in a
 * hand-edited URL should show the first page, not a 400.
 *
 * @param raw - The raw page query parameter
 * @returns The parsed non-negative safe integer, or `0` for invalid or missing values
 */
function parsePageParam(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : 0;
}

// GET /:namespace/:slug/issues — Issues list
app.get("/:namespace/:slug/issues", async (c) => {
  const ctx = await loadIssuePageContext(c);
  if ("errorStatus" in ctx) return c.notFound();
  const { project, user, userId, logger } = ctx;

  const statusParam = c.req.query("status");
  const filter: "open" | "closed" | "all" =
    statusParam === "closed" ? "closed" : statusParam === "all" ? "all" : "open";
  const activeLabel = c.req.query("label")?.trim() || undefined;
  const query = c.req.query("q")?.trim() || undefined;
  const page = parsePageParam(c.req.query("page"));

  const issuesResult = await listIssues(
    c.env.DB,
    logger,
    project.name,
    filter === "all" ? undefined : filter,
    {
      projectId: project.id,
      ...(activeLabel !== undefined ? { label: activeLabel } : {}),
      ...(query !== undefined ? { search: query } : {}),
      // Bound the page like the API route does. Unbounded, this renders every
      // issue in the project and hands every id to getLabelsForIssues. One row
      // beyond the page tells us whether a next page exists without a COUNT.
      limit: DEFAULT_ISSUES_PAGE + 1,
      offset: page * DEFAULT_ISSUES_PAGE,
    },
  );
  if (!issuesResult.success) {
    logger.error("Failed to list issues", issuesResult.error);
    return c.html(issuePageError(500, user), 500);
  }
  const hasNext = issuesResult.data.length > DEFAULT_ISSUES_PAGE;
  const issues = issuesResult.data.slice(0, DEFAULT_ISSUES_PAGE);

  const labelsResult = await getLabelsForIssues(
    c.env.DB,
    logger,
    issues.map((issue) => issue.id),
  );

  // The assignee is a user id like the author ids — resolve display names for both.
  const authorRefs = [
    ...issues,
    ...issues
      .filter((issue) => issue.assignee !== undefined)
      .map((issue) => ({ authorType: "user" as const, authorId: issue.assignee as string })),
  ];
  const [authors, canWrite, changeTitles] = await Promise.all([
    resolveIssueAuthors(c.env.DB, authorRefs, logger),
    canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId),
    changeTitlesById(
      c.env.DB,
      logger,
      project,
      issues.flatMap((issue) => (issue.linkedChangeId ? [issue.linkedChangeId] : [])),
    ),
  ]);

  return c.html(
    <IssuesPage
      changeTitles={changeTitles}
      project={projectRef(project)}
      issues={issues}
      labels={labelsResult.success ? labelsResult.data : {}}
      authors={authors}
      filter={filter}
      activeLabel={activeLabel}
      query={query}
      page={page}
      hasNext={hasNext}
      canWrite={canWrite}
      user={user}
    />,
  );
});

// GET /:namespace/:slug/issues/new — New issue form (writers only)
app.get("/:namespace/:slug/issues/new", async (c) => {
  const ctx = await loadIssuePageContext(c);
  if ("errorStatus" in ctx) return c.notFound();
  const { project, user, userId } = ctx;

  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId))) {
    return c.html(issuePageError(404, user), 404);
  }

  return c.html(<NewIssuePage project={projectRef(project)} user={user} />);
});

// GET /:namespace/:slug/issues/:number — Issue detail
app.get("/:namespace/:slug/issues/:number", async (c) => {
  const ctx = await loadIssuePageContext(c);
  if ("errorStatus" in ctx) return c.notFound();
  const { project, user, userId, logger } = ctx;

  const number = Number(c.req.param("number"));
  if (!Number.isInteger(number) || number <= 0) {
    return c.notFound();
  }

  const issueResult = await getIssueByNumber(c.env.DB, logger, project.name, number, {
    projectId: project.id,
  });
  if (!issueResult.success) {
    return c.html(errorPage(404, `Issue #${number} not found.`, user), 404);
  }
  const issue = issueResult.data;

  const commentPage = parsePageParam(c.req.query("page"));
  const [labelsResult, commentsResult] = await Promise.all([
    listIssueLabels(c.env.DB, logger, issue.id),
    // One past the page, as above, so "is there more" needs no second query.
    listIssueComments(c.env.DB, logger, issue.id, {
      limit: DEFAULT_COMMENTS_PAGE + 1,
      offset: commentPage * DEFAULT_COMMENTS_PAGE,
    }),
  ]);
  const commentsPageData = commentsResult.success ? commentsResult.data : [];
  const commentsHasNext = commentsPageData.length > DEFAULT_COMMENTS_PAGE;
  const comments = commentsPageData.slice(0, DEFAULT_COMMENTS_PAGE);

  // Resolve display names for the issue author, every comment author, and the
  // assignee (a user id) in one pass.
  const authorRefs = [
    issue,
    ...comments,
    ...(issue.assignee !== undefined
      ? [{ authorType: "user" as const, authorId: issue.assignee }]
      : []),
  ];
  const [authors, canWrite, linkedTitles] = await Promise.all([
    resolveIssueAuthors(c.env.DB, authorRefs, logger),
    canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId),
    changeTitlesById(c.env.DB, logger, project, issue.linkedChangeId ? [issue.linkedChangeId] : []),
  ]);
  const linkedChangeTitle =
    issue.linkedChangeId !== undefined ? linkedTitles[issue.linkedChangeId] : undefined;

  return c.html(
    <IssueDetailPage
      {...(linkedChangeTitle !== undefined ? { linkedChangeTitle } : {})}
      project={projectRef(project)}
      issue={issue}
      labels={labelsResult.success ? labelsResult.data : []}
      comments={comments}
      commentPage={commentPage}
      commentsHasNext={commentsHasNext}
      authors={authors}
      canWrite={canWrite}
      user={user}
    />,
  );
});

// GET /:namespace/:slug/webhooks — Webhook management (project writers only)
app.get("/:namespace/:slug/webhooks", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.notFound();
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  // Webhook URLs and secrets are sensitive: writers only.
  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  // Always a fresh form: a refused "Add webhook" is re-rendered by its POST
  // handler, never prefilled from this URL (see routes/form-pages.tsx).
  const page = await renderWebhooksPage(c, logger, project, SUBSCRIBABLE_EVENTS);
  if ("error" in page) {
    return c.html(errorPage(500, "Error loading webhooks. Please try again.", userResult), 500);
  }
  return page;
});

// GET /:namespace/:slug/workspaces — Workspaces list (namespace format)
app.get("/:namespace/:slug/workspaces", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.notFound();
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  // Workspaces are in-progress forks, listed only to writers even on a public
  // project (see the workspaces API route).
  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  const workspacesResult = await listWorkspaces(c.env.STATE, project.id, logger);
  if (!workspacesResult.success) {
    logger.error("Failed to list workspaces", workspacesResult.error);
    return c.html(errorPage(500, "Error loading workspaces. Please try again.", userResult), 500);
  }

  const workspaces = workspacesResult.data.map((ws) => ({
    name: ws.name,
    createdAt: ws.createdAt,
  }));

  const canWrite = await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId);
  return c.html(
    <WorkspacesPage
      project={projectRef(project)}
      workspaces={workspaces}
      canWrite={canWrite}
      user={userResult}
    />,
  );
});

/** How many past syncs the sync page lists. */
const SYNC_PAGE_HISTORY_LIMIT = 20;

// GET /:namespace/:slug/sync — Sync management page
app.get("/:namespace/:slug/sync", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) {
    return c.notFound();
  }

  if (!userId) {
    return c.redirect("/auth/login");
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  // The sync page is management: its Sync and Auto-sync forms and the raw
  // failure text are for writers, as its JSON API is (routes/sync-management).
  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  // The auto-sync form, for whoever its route lets in: the project's admins,
  // as people (SI-427).
  const canChangeSyncSettings = await isProjectAdmin(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    userId,
  );

  const syncStatusResult = await getSyncStatus(c.env.STATE, namespace, slug, logger);
  const stored = syncStatusResult.success ? syncStatusResult.data : null;
  const syncStatus = {
    namespace,
    slug,
    // Only external import sources are shown; the internal artifacts remote is not a
    // sync source and must not leak into the page.
    sourceUrl: getProjectSourceUrl(project) ?? "",
    sourceBranch: projectDefaultBranch(project),
    lastSyncStatus: (stored?.lastSyncStatus ?? "idle") as
      | "success"
      | "failed"
      | "in_progress"
      | "idle",
    lastSyncedAt: stored?.lastSyncedAt,
    lastSyncedCommit: stored?.lastSyncedCommit,
    lastSyncError: stored?.lastSyncError,
    hasUpdates: stored?.hasUpdates ?? false,
    commitsBehind: stored?.commitsBehind,
    latestCommit: stored?.latestCommit,
    autoSyncEnabled: stored?.autoSyncEnabled ?? false,
    syncFrequency: stored?.syncFrequency,
    lastCheckedAt: stored?.lastCheckedAt ?? new Date().toISOString(),
  };

  // The newest runs, with how each started, so a catch-up after a missed push
  // shows as "Auto (missed webhook)" (SI-380). An unreadable history is empty.
  const syncHistory = (
    await getSyncHistory(c.env.DB, namespace, slug, SYNC_PAGE_HISTORY_LIMIT, 0, logger)
  ).map((row) => ({
    id: row.id,
    startedAt: row.startedAt,
    ...(row.completedAt !== undefined ? { completedAt: row.completedAt } : {}),
    status: row.status,
    commitsSynced: row.commitsSynced ?? 0,
    ...(row.errorMessage !== undefined ? { error: row.errorMessage } : {}),
    trigger: row.trigger,
    ...(row.reason !== undefined ? { reason: row.reason } : {}),
  }));

  return c.html(
    <SyncPage
      project={{
        namespace: project.namespace || namespace,
        slug: project.slug || slug,
        name: project.name,
        ...(project.visibility !== undefined ? { visibility: project.visibility } : {}),
      }}
      syncStatus={syncStatus}
      syncHistory={syncHistory}
      user={userResult}
      canChangeSettings={canChangeSyncSettings}
      nonce={c.get("cspNonce") ?? ""}
    />,
  );
});

/**
 * Loads a project for a page that has already validated `:namespace`/`:slug`,
 * answering the shared 404 page on any failure so a caller can `return` it
 * directly.
 */
async function loadProjectPage(
  c: Context<{ Bindings: Env }>,
  logger: Logger,
): Promise<{ project: ProjectEntry; user: PageUser } | { response: Response }> {
  const namespace = c.req.param("namespace") ?? "";
  const slug = c.req.param("slug") ?? "";
  const [user, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);
  if (!projectResult.success) {
    return {
      response: await c.html(
        errorPage(404, `Project '${namespace}/${slug}' not found.`, user),
        404,
      ),
    };
  }
  return { project: projectResult.data, user };
}

/**
 * The title of each change the deployments link to, in one query, so a row
 * names the change rather than its id. Scoped to the project: a change id on a
 * deployment row is never used to read another project's change. A failed
 * lookup is logged and the page renders without the titles.
 */
export async function deploymentChangeTitles(
  db: D1Database,
  logger: ReturnType<typeof createLogger>,
  project: { id: string; name: string },
  deployments: { changeId?: string }[],
): Promise<Record<string, string>> {
  return changeTitlesById(
    db,
    logger,
    project,
    deployments.flatMap((d) => (d.changeId !== undefined ? [d.changeId] : [])),
  );
}

/**
 * Titles of this project's changes by id, so a page can name a change by what
 * it does rather than its id. A change from another project, or one that can't
 * be read, is left out, and the page falls back to the id.
 */
export async function changeTitlesById(
  db: D1Database,
  logger: ReturnType<typeof createLogger>,
  project: { id: string; name: string },
  changeIds: Iterable<string>,
): Promise<Record<string, string>> {
  const ids = [...new Set(changeIds)];
  if (ids.length === 0) return {};
  const result = await getChangesByIds(db, logger, ids);
  if (!result.success) return {};
  return titlesInProject(project, result.data);
}

/**
 * {@link changeTitlesById} for several projects at once, in one query rather
 * than one per project (SI-452): the org activity page names changes from
 * every project on its page. Each project gets only the titles of its own
 * changes among the ids asked for it, exactly as `changeTitlesById` would
 * give it, keyed by project id. When the read fails every project gets none.
 */
export async function changeTitlesForProjects(
  db: D1Database,
  logger: ReturnType<typeof createLogger>,
  requests: ReadonlyArray<{ project: { id: string; name: string }; changeIds: Iterable<string> }>,
): Promise<Map<string, Record<string, string>>> {
  const wanted = requests.map((request) => ({
    project: request.project,
    ids: new Set(request.changeIds),
  }));
  const all = [...new Set(wanted.flatMap((entry) => [...entry.ids]))];
  const result = all.length > 0 ? await getChangesByIds(db, logger, all) : undefined;
  const titles = new Map<string, Record<string, string>>();
  for (const entry of wanted) {
    titles.set(
      entry.project.id,
      result?.success === true
        ? titlesInProject(
            entry.project,
            result.data.filter((change) => entry.ids.has(change.id)),
          )
        : {},
    );
  }
  return titles;
}

/** The titles of the changes that belong to this project, by change id. */
function titlesInProject(
  project: { id: string; name: string },
  changes: Change[],
): Record<string, string> {
  const titles: Record<string, string> = {};
  for (const change of changes) {
    // Rows written before project ids carry only the name.
    const sameProject =
      change.projectId !== undefined
        ? change.projectId === project.id
        : change.project === project.name;
    if (!sameProject) continue;
    titles[change.id] = change.title ?? change.workspace;
  }
  return titles;
}

// GET /:namespace/:slug/deployments — Post-merge deploy history
//
// Readable by anyone who can read the project, like Activity. `logTail` is the
// one field that is not: it carries a redacted provider payload, so it is
// stripped for non-writers here exactly as `GET /api/.../deployments` strips it.
app.get("/:namespace/:slug/deployments", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) return c.notFound();

  const loaded = await loadProjectPage(c, logger);
  if ("response" in loaded) return loaded.response;
  const { project, user } = loaded;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, user), 404);
  }
  const canWrite = await canWriteProject(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );

  const result = await listDeployments(c.env.DB, logger, { projectId: project.id });
  if (!result.success) {
    logger.error("Failed to list deployments", result.error);
    return c.html(errorPage(500, "Error loading deployments. Please try again.", user), 500);
  }

  return c.html(
    <DeploymentsPage
      project={projectRef(project)}
      deployments={result.data.map((deployment) => deploymentForViewer(deployment, canWrite))}
      canWrite={canWrite}
      user={user}
      changeTitles={await deploymentChangeTitles(c.env.DB, logger, project, result.data)}
    />,
  );
});

// GET /:namespace/:slug/deployments/:id — One attempt, with its log tail
app.get("/:namespace/:slug/deployments/:id", async (c) => {
  const { namespace, slug, id } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) return c.notFound();

  const loaded = await loadProjectPage(c, logger);
  if ("response" in loaded) return loaded.response;
  const { project, user } = loaded;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, user), 404);
  }
  const canWrite = await canWriteProject(
    c.env.DB,
    project,
    credentialBindingFrom(c),
    userId,
    agentOwnerId,
  );

  const result = await getDeployment(c.env.DB, logger, { projectId: project.id, deploymentId: id });
  if (!result.success) {
    logger.error("Failed to get deployment", result.error);
    return c.html(errorPage(500, "Error loading deployment. Please try again.", user), 500);
  }
  if (!result.data) {
    return c.html(errorPage(404, `Deployment '${id}' not found.`, user), 404);
  }

  const deployment = result.data;
  const [changeTitles, names] = await Promise.all([
    deploymentChangeTitles(c.env.DB, logger, project, [deployment]),
    resolveActorNames(c.env.DB, logger, {
      userIds: [
        ...(deployment.requestedByType === "user" && deployment.requestedById !== undefined
          ? [deployment.requestedById]
          : []),
        ...(deployment.approvedBy !== undefined ? [deployment.approvedBy] : []),
      ],
      agentIds:
        deployment.requestedByType === "agent" && deployment.requestedById !== undefined
          ? [deployment.requestedById]
          : [],
    }),
  ]);
  const changeTitle =
    deployment.changeId !== undefined ? changeTitles[deployment.changeId] : undefined;

  return c.html(
    <DeploymentDetailPage
      project={projectRef(project)}
      deployment={deploymentForViewer(deployment, canWrite)}
      canWrite={canWrite}
      user={user}
      names={names.success ? names.data : NO_ACTOR_NAMES}
      {...(changeTitle !== undefined ? { changeTitle } : {})}
    />,
  );
});

// GET /:namespace/:slug/deployments/:id/rollback — Confirm a rollback (#416)
//
// The page a rollback is confirmed on, so the control works without
// JavaScript. It only renders a form: the POST it submits to is where the
// rollback is authorized, so this route's own check is about not offering a
// page to someone the POST would refuse. Same rule as the POST: a project
// writer who is a user, never an agent.
app.get("/:namespace/:slug/deployments/:id/rollback", async (c) => {
  const { namespace, slug, id } = c.req.param();
  const userId = c.get("userId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) return c.notFound();

  const loaded = await loadProjectPage(c, logger);
  if ("response" in loaded) return loaded.response;
  const { project, user } = loaded;

  if (!userId || !(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, user), 404);
  }

  const result = await getDeployment(c.env.DB, logger, { projectId: project.id, deploymentId: id });
  if (!result.success) {
    logger.error("Failed to get deployment", result.error);
    return c.html(errorPage(500, "Error loading deployment. Please try again.", user), 500);
  }
  if (!result.data) {
    return c.html(errorPage(404, `Deployment '${id}' not found.`, user), 404);
  }
  if (!canRollBackTo(result.data)) {
    return c.redirect(`/${namespace}/${slug}/deployments/${id}`, 302);
  }

  return c.html(
    <RollbackConfirmPage project={projectRef(project)} deployment={result.data} user={user} />,
  );
});

// GET /:namespace/:slug/settings — Project settings (writers only; danger zone owner-only)
app.get("/:namespace/:slug/settings", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) return c.notFound();
  if (!userId) return c.redirect("/auth/login");

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  // Same 404 as a missing project — settings must not leak project existence.
  if (!(await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  const isOwner = project.ownerType === "user" && project.ownerId === userId;
  const sourceUrl = getProjectSourceUrl(project);

  // Deploy credentials are admin-only *and* refused to agent identities, which
  // is stricter than the write access the rest of this page needs. The rule
  // itself lives with the routes that enforce it, so what this page renders and
  // what those routes allow cannot drift apart.
  const showSecrets = await canManageSecrets(c.env.DB, project, {
    userId,
    agentId: c.get("agentId"),
    binding: credentialBindingFrom(c),
  });
  const secretsResult = showSecrets ? await listSecretNames(c.env.DB, logger, project.id) : null;
  if (secretsResult && !secretsResult.success) {
    logger.error("Failed to list project secrets", secretsResult.error);
  }
  // The secret forms post to the API router and come back here with the reason
  // as a fixed code; anything not in that closed set resolves to no message.
  const secretErrorCode = c.req.query("secretError");
  const secretError = secretErrorMessage(secretErrorCode);

  // The GitHub issue import is admin-only, like the route behind its form.
  const issueImportRepo = githubRepoKey(project);
  let issueImport:
    | { githubRepo: string; latestRun: IssueImportRun | null; notice?: string }
    | undefined;
  if (
    issueImportRepo !== null &&
    (await isProjectAdmin(c.env.DB, project, credentialBindingFrom(c), userId))
  ) {
    const latest = await getLatestIssueImportRun(c.env.DB, logger, project.id);
    const notice = issueImportNotice(c.req.query("issueImport"));
    issueImport = {
      githubRepo: issueImportRepo,
      latestRun: latest.success ? latest.data : null,
      ...(notice !== undefined ? { notice } : {}),
    };
  }

  // The push mirror card (#417) is admin-only, like the routes behind its forms.
  let mirror:
    | { current: PushMirrorView | null; defaultBranch: string; notice?: string }
    | undefined;
  let mirrorUnavailable = false;
  // The break-glass resync card (#418) sits under the same check: its route
  // admits the same admins and nobody else.
  let resync:
    | {
        source: { kind: "mirror" | "source"; repo: string } | null;
        defaultBranch: string;
        notice?: ResyncNotice;
      }
    | undefined;
  if (await isProjectAdmin(c.env.DB, project, credentialBindingFrom(c), userId)) {
    const stored = await getPushMirror(c.env.DB, logger, project.id);
    const notice = mirrorNotice(c.req.query("mirror"));
    if (!stored.success) {
      // Not rendered as "no mirror": see `mirrorUnavailable` on the page. The
      // resync card is left out as well: its route would refuse for the same
      // reason, and the notice on the mirror card says why both are missing.
      mirrorUnavailable = true;
    } else {
      mirror = {
        current: stored.data ? toPushMirrorView(stored.data) : null,
        defaultBranch: projectDefaultBranch(project),
        ...(notice !== undefined ? { notice } : {}),
      };
      const source = resolveResyncSource(project, stored.data);
      const outcome = resyncNotice(c.req.query("resync"), c.req.query("from"), c.req.query("to"));
      resync = {
        source: source ? { kind: source.kind, repo: resyncSourceRepo(source) } : null,
        defaultBranch: projectDefaultBranch(project),
        ...(outcome !== undefined ? { notice: outcome } : {}),
      };
    }
  }

  // The "Delete finished workspaces" card (SI-242): admins only, like its route.
  let workspaceCleanup: { enabled: boolean; notice?: "on" | "off" } | undefined;
  if (await isProjectAdmin(c.env.DB, project, credentialBindingFrom(c), userId)) {
    const saved = c.req.query("workspaces");
    workspaceCleanup = {
      enabled: deletesFinishedWorkspaces(project),
      ...(saved === "on" || saved === "off" ? { notice: saved } : {}),
    };
  }

  // The merge freeze card (SI-293): admins only, like its route.
  let mergeFreeze: { current: MergeFreezeView | null; notice?: string } | undefined;
  if (await isProjectAdmin(c.env.DB, project, credentialBindingFrom(c), userId)) {
    const freeze = await getMergeFreeze(c.env.DB, logger, project.id);
    const notice = mergeFreezeNotice(c.req.query("merges"));
    mergeFreeze = {
      current: freeze.success ? await toMergeFreezeView(c.env.DB, logger, freeze.data) : null,
      ...(notice !== undefined ? { notice } : {}),
    };
  }

  // Repository size against the storage limit (SI-68), as the nightly backup
  // last measured it. A failed read is its own state, not "not measured yet".
  let repoSize: RepoSizeView;
  try {
    const size = await getRepoSize(c.env.DB, project.id);
    repoSize = size ? { state: "measured", ...size } : { state: "unmeasured" };
  } catch (error) {
    logger.warn("Failed to read repository size", {
      error: error instanceof Error ? error.message : String(error),
    });
    repoSize = { state: "unavailable" };
  }

  // This month's first-party CI minutes (SI-118), only where first-party CI
  // runs for the project. A failed read is its own state, not zero minutes.
  const now = new Date();
  const ciMinutes = await ciMinutesView(c.env, project, now, (since) =>
    ciMinutesUsedSince(c.env.DB, logger, project.id, since, now, {
      deadlineAllowanceMs: CI_DEADLINE_ALLOWANCE_MS,
    }),
  );

  // This month's AI reviews and what they cost (SI-220). Every viewer of this
  // page can write to the project, as the change page's cost figures require.
  const reviewCost = await projectReviewCostView(c.env.DB, logger, project.id, now);

  // The delete form, for whoever the delete route lets in (SI-427): the
  // project's admins, never an agent.
  const canDelete =
    c.get("agentId") === undefined &&
    c.get("agentOwnerId") === undefined &&
    (await isProjectAdmin(c.env.DB, project, credentialBindingFrom(c), userId));

  // Organizations this owner administers, which the project can move into (SI-254).
  const moveTargets: { slug: string; name: string }[] = [];
  if (isOwner) {
    const orgs = await listOrgsForUser(c.env.DB, logger, userId);
    if (orgs.success) {
      for (const org of orgs.data) {
        if ((await effectiveOrgAccessLevel(c.env.DB, org.id, userId, false)) === "admin") {
          moveTargets.push({ slug: org.slug, name: org.name });
        }
      }
    }
  }
  const moveError = moveErrorMessage(c.req.query("move_error"));

  // The gates a change meets (SI-277), from the evaluator's own cached policy
  // load, so this page costs no read the merge path's cache would not. Every
  // viewer of this page can write to the project; the view holds names and
  // sentences only, never a secret's value.
  let gates: ProjectGatesView;
  try {
    gates = projectGatesView(await loadMergePolicyCached(c.env, project, logger));
  } catch (error) {
    logger.warn("Failed to load the project policy for settings", {
      error: error instanceof Error ? error.message : String(error),
    });
    gates = { state: "unavailable" };
  }

  return c.html(
    <ProjectSettingsPage
      project={{
        ...projectRef(project),
        createdAt: project.createdAt,
        ...(sourceUrl !== undefined ? { sourceUrl } : {}),
      }}
      repoSize={repoSize}
      {...(ciMinutes !== null ? { ciMinutes } : {})}
      reviewCost={reviewCost}
      isOwner={isOwner}
      canDelete={canDelete}
      moveTargets={moveTargets}
      {...(moveError !== undefined ? { moveError } : {})}
      canManageSecrets={showSecrets}
      secrets={secretsResult?.success ? secretsResult.data : []}
      secretsUnavailable={secretsResult !== null && !secretsResult.success}
      {...(secretError !== undefined ? { secretError } : {})}
      secretErrorField={
        secretErrorCode === "name" || secretErrorCode === "value" ? secretErrorCode : undefined
      }
      {...(issueImport !== undefined ? { issueImport } : {})}
      {...(mirror !== undefined ? { mirror } : {})}
      {...(mirrorUnavailable ? { mirrorUnavailable: true } : {})}
      {...(resync !== undefined ? { resync } : {})}
      {...(workspaceCleanup !== undefined ? { workspaceCleanup } : {})}
      {...(mergeFreeze !== undefined ? { mergeFreeze } : {})}
      gates={gates}
      importedFromGitHub={issueImportRepo !== null}
      user={userResult}
    />,
  );
});

// GET /:namespace/:slug/raw/* — A file's raw bytes (SI-127), so an image stored
// in the repo shows in its README. Read exactly as the file viewer reads (same
// path and ref validation, same authorization, a private project's file is a
// 404 to anyone who can't read it), and served so that nothing in it can run on
// this origin: see src/ui/raw-file.ts. Must be before the catch-all.
app.get("/:namespace/:slug/raw/*", async (c) => {
  const { namespace, slug } = c.req.param();
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });
  const notFound = () => c.text("Not found.", 404);

  if (!isValidNamespace(namespace) || !isValidSlug(slug)) return notFound();
  // Decoded segment by segment from the request URL itself, not from
  // `c.req.path`, which keeps reserved escapes such as `%23` encoded, so a
  // file named `a#b.png` is found; then validated like any other path.
  const filePath = rawFilePathFromUrl(c.req.url);
  if (filePath === null || !isValidFilePath(filePath)) return notFound();

  const projectResult = await getProjectByPath(c.env.STATE, namespace, slug, logger);
  if (!projectResult.success) return notFound();
  const project = projectResult.data;
  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return notFound();
  }

  const readToken = await freshRepoToken(c.env.ARTIFACTS, project.remote, "read", logger);
  if (!readToken.success) return c.text("Error loading file.", 500);

  // As on the file viewer: `?ref=` is read from the query and resolved to a
  // branch the repo has, so the wildcard path never carries it.
  const defaultBranch = projectDefaultBranch(project);
  const refResolution = await resolveUiRef(
    c.req.query("ref"),
    project.remote,
    readToken.data,
    defaultBranch,
    logger,
    c.env.ARTIFACTS,
  );
  if (!refResolution.resolved) {
    return c.text(refResolution.message, refResolution.status);
  }

  // Natively only: a clone fallback would hold the whole blob in memory before
  // its size could be checked, which is the limit this route exists to keep.
  const read = await readFileBytesNative(
    c.env.ARTIFACTS,
    project.remote,
    filePath,
    logger,
    refResolution.branch,
    MAX_RAW_FILE_BYTES,
  );
  if (!read.success) {
    // Storage refuses a file over its 32 MiB per-file limit (SI-68): the same
    // answer as a file over this route's own limit, not "try again".
    if (read.error.code === FILE_TOO_LARGE) {
      return c.text("This file is too large to serve here (over 10 MB).", 413);
    }
    return c.text("This file can't be read right now. Try again shortly.", 503);
  }
  if (read.data.kind === "not-found") return notFound();
  if (read.data.kind === "oversize") {
    return c.text("This file is too large to serve here (over 10 MB).", 413);
  }

  // Set through the context, not on a new Response: the security middleware
  // already put the app's HTML policy on this context, and these replace it.
  const publicProject = project.visibility === "public";
  const headers = rawFileHeaders(filePath, read.data.data, { publicProject });
  for (const [name, value] of Object.entries(headers)) c.header(name, value);
  // A public file is stored but revalidated on every use (after the access
  // check above), so an unchanged file answers 304. A private file is never
  // stored, so it has nothing to revalidate.
  if (publicProject) {
    const etag = await rawFileEtag(read.data.data);
    c.header("ETag", etag);
    if (etagMatches(c.req.header("If-None-Match"), etag)) return c.body(null, 304);
  }
  // Never backed by a SharedArrayBuffer: read from a Blob.
  return c.body(read.data.data as Uint8Array<ArrayBuffer>, 200);
});

// GET /:namespace/:slug/blob/* — File viewer (must be before /:namespace/:slug catch-all)
app.get("/:namespace/:slug/blob/*", async (c) => {
  const { namespace, slug } = c.req.param();
  const filePath = c.req.path.slice(`/${namespace}/${slug}/blob/`.length);
  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({ path: c.req.path, userId });

  if (!isValidNamespace(namespace)) {
    return c.notFound();
  }

  if (!isValidSlug(slug)) {
    return c.notFound();
  }

  if (!filePath || !isValidFilePath(filePath)) {
    return c.notFound();
  }

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  const readToken = await freshRepoToken(c.env.ARTIFACTS, project.remote, "read", logger);
  if (!readToken.success) {
    return c.html(errorPage(500, "Error loading file.", userResult), 500);
  }

  // Hono's getPath stops at "?", so the wildcard above never contains the query
  // string — `?ref=` is read here, from the query, and nowhere else.
  const defaultBranch = projectDefaultBranch(project);
  const refResolution = await resolveUiRef(
    c.req.query("ref"),
    project.remote,
    readToken.data,
    defaultBranch,
    logger,
    c.env.ARTIFACTS,
  );
  if (!refResolution.resolved) {
    return c.html(
      errorPage(refResolution.status, refResolution.message, userResult),
      refResolution.status,
    );
  }
  const branch = refResolution.branch;

  const contentResult = await getFileContent(
    project.remote,
    readToken.data,
    filePath,
    logger,
    branch,
    c.env.ARTIFACTS,
  );
  if (!contentResult.success) {
    return c.html(errorPage(500, "Error loading file.", userResult), 500);
  }

  const content = contentResult.data;
  if (content.kind === "not-found") {
    return c.html(
      errorPage(404, `File '${filePath}' not found in this repository.`, userResult),
      404,
    );
  }

  const branchNames = await loadSwitcherBranchNames(
    project.remote,
    readToken.data,
    defaultBranch,
    logger,
    c.env.ARTIFACTS,
    switcherRecency(c, project),
  );
  const canWrite = await canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId);
  return c.html(
    <FileViewerPage
      project={projectRef(project)}
      path={filePath}
      content={content}
      canWrite={canWrite}
      user={userResult}
      refName={branch === defaultBranch ? undefined : branch}
      defaultBranch={defaultBranch}
      branchNames={branchNames}
    />,
  );
});

// GET /:namespace/:slug — Repo view with namespace (NEW FORMAT) - MUST BE LAST
app.get("/:namespace/:slug", async (c) => {
  const params = c.req.param();
  const { namespace, slug } = params;

  // Validate namespace format
  if (!isValidNamespace(namespace)) {
    return c.notFound();
  }

  // Validate slug format
  if (!isValidSlug(slug)) {
    return c.notFound();
  }

  const userId = c.get("userId");
  const agentOwnerId = c.get("agentOwnerId");
  const logger = createLogger({
    path: c.req.path,
    userId,
    projectName: `${namespace}/${slug}`,
  });

  const [userResult, projectResult] = await Promise.all([
    getCurrentUser(c, logger),
    getProjectByPath(c.env.STATE, namespace, slug, logger),
  ]);

  if (!projectResult.success) {
    logger.warn("Project not found", { namespace, slug });
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }
  const project = projectResult.data;

  if (!(await canReadProject(c.env.DB, project, credentialBindingFrom(c), userId, agentOwnerId))) {
    logger.warn("Project not found or access denied", { namespace, slug, userId });
    return c.html(errorPage(404, `Project '${namespace}/${slug}' not found.`, userResult), 404);
  }

  // Minted lazily and at most once. This is the highest-traffic page in the
  // product and, served from the KV snapshot, it did no git work at all before
  // multi-branch support: minting here unconditionally would add a fixed round
  // trip to every view for the benefit of the minority that actually needs it.
  // Best-effort, as before — an unreachable repo renders as an empty page
  // rather than an error.
  let readTokenLoaded = false;
  let readToken: string | null = null;
  const getReadToken = async (): Promise<string | null> => {
    if (readTokenLoaded) return readToken;
    readTokenLoaded = true;
    const minted = await freshRepoToken(c.env.ARTIFACTS, project.remote, "read", logger);
    if (!minted.success) {
      logger.warn("Failed to mint read token for repo view", { error: minted.error.message });
      return readToken;
    }
    readToken = minted.data;
    return readToken;
  };

  const defaultBranch = projectDefaultBranch(project);
  const requestedRef = c.req.query("ref");
  // Only a request that actually names a ref pays for resolving it.
  const hasRequestedRef = requestedRef !== undefined && requestedRef !== "";
  const refResolution = await resolveUiRef(
    requestedRef,
    project.remote,
    hasRequestedRef ? await getReadToken() : null,
    defaultBranch,
    logger,
    c.env.ARTIFACTS,
  );
  if (!refResolution.resolved) {
    return c.html(
      errorPage(refResolution.status, refResolution.message, userResult),
      refResolution.status,
    );
  }
  const branch = refResolution.branch;
  const isDefaultBranch = branch === defaultBranch;

  let files: string[] = [];
  // Distinguishes "this repo is empty" from "the listing failed": both leave
  // `files` empty, but only the first should hide content-gated actions.
  let filesUnavailable = false;
  let treeTooLarge = false;
  let log: Array<{ sha: string; message: string; author: string; timestamp: number }> = [];
  let readme: string | null = null;
  let behindAt: string | undefined;
  let importProgress = null;

  // Independent of each other, so read together rather than one round trip
  // after another. The snapshot is keyed `repo_snapshot:<ns>:<slug>` with no
  // branch component and only ever describes the default branch, so a
  // non-default ref must not read it at all — serving it would show the default
  // branch's tree under a URL naming another branch (PRD edge case 15).
  const [importResult, syncStatusResult, canWrite, snapshotResult2] = await Promise.all([
    getImportProgress(c.env.DB, namespace, slug, logger),
    getSyncStatus(c.env.STATE, namespace, slug, logger),
    canWriteProject(c.env.DB, project, credentialBindingFrom(c), userId),
    isDefaultBranch ? readRepoSnapshot(c.env.STATE, project, logger) : Promise.resolve(null),
  ]);

  // Hide the import card once the import has completed
  if (importResult.success && importResult.data && importResult.data.status !== "completed") {
    importProgress = importResult.data;
  }

  // Fetch upstream sync status (null on KV failure — not fatal)
  let syncStatus: {
    hasUpdates?: boolean;
    commitsBehind?: number;
    latestCommit?: string;
    lastCheckedAt?: string;
  } | null = null;
  if (syncStatusResult.success && syncStatusResult.data) {
    syncStatus = syncStatusResult.data;
  }

  const isOwner = !!userId && project.ownerType === "user" && project.ownerId === userId;
  const canSync = !!getProjectSourceUrl(project) && isOwner && project.importCompleted !== false;

  const snapshotServedThePage = Boolean(snapshotResult2?.success && snapshotResult2.data);
  // Minted only when the snapshot cannot serve the page — a hit does no git work.
  const cloneToken = snapshotServedThePage ? null : await getReadToken();
  if (snapshotResult2?.success && snapshotResult2.data) {
    files = snapshotResult2.data.files;
    log = snapshotResult2.data.commits;
    readme = snapshotResult2.data.readme;
  }

  // The switcher is a convenience, not the page. When the view was served from
  // the snapshot and no ref was requested, this request has touched git zero
  // times — so it offers just the branch being shown rather than spending a ref
  // advertisement (two subrequests) on the product's busiest page. A reader who
  // wants the full list is one click away on /branches.
  const switcherBranches = readTokenLoaded
    ? await loadSwitcherBranches(
        project.remote,
        readToken,
        defaultBranch,
        logger,
        c.env.ARTIFACTS,
        switcherRecency(c, project),
      )
    : null;
  const branchNames = switcherBranches?.map((b) => b.name) ?? [defaultBranch];

  if (!snapshotServedThePage && cloneToken !== null) {
    // Cache miss, corrupt entry, or a non-default ref. The advertisement the
    // switcher just made also gives the branch's live tip, which is what lets
    // the per-commit view cache be trusted. A token that could not be minted
    // was already warned about above and leaves the page rendering empty.
    // Prefer the switcher's tip: it was advertised after resolveUiRef's, so if
    // the branch moved in between it is the newer one. resolveUiRef's tip (from
    // the full, untruncated advertisement) covers a branch the capped listing
    // left out.
    const liveHead = switcherBranches?.find((b) => b.name === branch)?.oid ?? refResolution.oid;
    const data = await loadRepoPageData(
      c.env.STATE,
      c.env.ARTIFACTS,
      project,
      cloneToken,
      branch,
      liveHead,
      getWaitUntil(c),
      logger,
    );
    files = data.files;
    filesUnavailable = data.filesUnavailable;
    treeTooLarge = data.treeTooLarge === true;
    log = data.log;
    readme = data.readme;
    behindAt = data.behindAt;
  }

  const githubAppMissing = await githubAppMissingFor(c.env, project, canWrite, logger);
  const policyFilePresent =
    !filesUnavailable &&
    !treeTooLarge &&
    files.some((path) => (POLICY_FILE_PATHS as readonly string[]).includes(path));
  const policyMissing = policyFileMissing(files, filesUnavailable, isDefaultBranch, canWrite);
  // Read once, and only where the no-policy card or the setup card asks.
  let orgPolicyCovers: boolean | undefined;
  const orgPolicy = async () => {
    orgPolicyCovers ??= await orgDefaultPolicyCovers(c.env, project, logger);
    return orgPolicyCovers;
  };
  const policyAbsent = policyMissing && !(await orgPolicy());
  const setupChecklist = await projectSetupFor(c, project, isDefaultBranch, logger, async () =>
    filesUnavailable || treeTooLarge ? undefined : policyFilePresent || (await orgPolicy()),
  );
  logger.debug("Rendering project page", {
    namespace,
    slug,
    branch,
    fileCount: files.length,
    hasImport: !!importProgress,
  });
  return c.html(
    <RepoPage
      project={{
        name: project.name,
        namespace: project.namespace,
        slug: project.slug,
        ...(project.visibility !== undefined ? { visibility: project.visibility } : {}),
        ownerType: project.ownerType,
        remote: project.remote,
        createdAt: project.createdAt,
        sourceUrl: getProjectSourceUrl(project),
        sourceProvider: project.sourceProvider,
        sourceOwner: project.sourceOwner,
        sourceRepo: project.sourceRepo,
        lastSyncedAt: project.lastSyncedAt,
        lastSyncedCommit: project.lastSyncedCommit,
        lastSyncStatus: project.lastSyncStatus,
        // Raw upstream failure text and the auto-sync setting are for writers;
        // the page still says when the project last synced.
        ...(canWrite
          ? { lastSyncError: project.lastSyncError, autoSyncEnabled: project.autoSyncEnabled }
          : {}),
      }}
      files={files}
      filesUnavailable={filesUnavailable}
      treeTooLarge={treeTooLarge}
      cloneUrl={`${new URL(c.req.url).origin}/${project.namespace}/${project.slug}.git`}
      log={log}
      readme={readme}
      user={userResult}
      importProgress={importProgress && importProgressForViewer(importProgress, canWrite)}
      syncStatus={syncStatus}
      canSync={canSync}
      isOwner={isOwner}
      canWrite={canWrite}
      nonce={c.get("cspNonce") ?? ""}
      refName={isDefaultBranch ? undefined : branch}
      defaultBranch={defaultBranch}
      branchNames={branchNames}
      behindAt={behindAt}
      githubAppMissing={githubAppMissing}
      policyAbsent={policyAbsent}
      importedFromGitHub={githubRepoKey(project) !== null}
      {...(setupChecklist ? { setupChecklist } : {})}
      {...setupNoticeFrom(c.req.query("setup"))}
    />,
  );
});

export { app as uiRouter };
