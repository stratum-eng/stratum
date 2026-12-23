/**
 * Every server-rendered page, rendered once with realistic data, for sweeps
 * that must hold on all of them (accessibility, SI-25; phone layout, SI-12).
 *
 * A page added to the app should be added here too: a sweep only protects the
 * pages it renders.
 */
import { renderToString } from "hono/jsx/dom/server";
import type { UsageReport } from "../../src/billing/usage-report";
import { assessImportSize } from "../../src/services/import-size-check";
import type { ChangeListFacts, ChangeListRow } from "../../src/storage/change-list";
import type { Deployment } from "../../src/storage/deployments";
import type { EventRecord } from "../../src/storage/events";
import type { IssueComment } from "../../src/storage/issue-comments";
import type { Issue } from "../../src/storage/issues";
import { groupChangeRows, toChangeRowView } from "../../src/ui/change-list-view";
import { ACTIVITY_EVENT_TYPES, ActivityPage } from "../../src/ui/pages/activity";
import { AdminFlagsPage } from "../../src/ui/pages/admin-flags";
import { AwaitingPage } from "../../src/ui/pages/awaiting";
import { BranchesPage } from "../../src/ui/pages/branches";
import { ChangeDetailPage } from "../../src/ui/pages/change-detail";
import { ChangesPage } from "../../src/ui/pages/changes";
import {
  DeploymentDetailPage,
  DeploymentsPage,
  RollbackConfirmPage,
} from "../../src/ui/pages/deployments";
import { ErrorPage } from "../../src/ui/pages/error";
import { FileViewerPage } from "../../src/ui/pages/file-viewer";
import { GitHubAppSetupPage } from "../../src/ui/pages/github-app-setup";
import { HomePage, PUBLIC_PROJECT } from "../../src/ui/pages/home";
import { IssueDetailPage, IssuesPage, NewIssuePage } from "../../src/ui/pages/issues";
import { NewProjectPage } from "../../src/ui/pages/new-project";
import { OrgActivityPage } from "../../src/ui/pages/org-activity";
import { OrgInvitesPage } from "../../src/ui/pages/org-invites";
import { OrgMembersPage } from "../../src/ui/pages/org-members";
import { OrgSettingsPage } from "../../src/ui/pages/org-settings";
import { ProjectSettingsPage } from "../../src/ui/pages/project-settings";
import { RepoPage } from "../../src/ui/pages/repo";
import { SecurityPage } from "../../src/ui/pages/security";
import { SettingsPage } from "../../src/ui/pages/settings";
import { SyncPage } from "../../src/ui/pages/sync";
import { TagsPage } from "../../src/ui/pages/tags";
import { UsagePage } from "../../src/ui/pages/usage";
import { WebhooksPage } from "../../src/ui/pages/webhooks";
import { WorkspacesPage } from "../../src/ui/pages/workspaces";
import { projectGatesView } from "../../src/ui/project-gates";

export interface RenderedPage {
  name: string;
  html: string;
}

const NOW = new Date("2026-12-06T12:00:00.000Z");
const user = { id: "usr_1", email: "ana@example.com", username: "ana" };
const project = {
  name: "api",
  namespace: "@ana",
  slug: "api",
  visibility: "public",
};
const repoProject = {
  ...project,
  remote: "https://app.usestratum.dev/@ana/api.git",
  createdAt: "2026-11-01T00:00:00.000Z",
};

function issue(n: number, title: string): Issue {
  return {
    id: `iss_${n}`,
    project: "api",
    number: n,
    title,
    body: "Steps to reproduce:\n\n1. Open the change page\n2. Scroll to the evidence",
    status: "open",
    authorType: "user",
    authorId: "usr_1",
    createdAt: "2026-12-05T09:00:00.000Z",
    updatedAt: "2026-12-05T09:00:00.000Z",
  } as Issue;
}

const comment = {
  id: "cmt_1",
  issueId: "iss_1",
  authorType: "agent",
  authorId: "agt_1",
  body: "Reproduced on a 390px viewport.",
  createdAt: "2026-12-05T10:00:00.000Z",
} as IssueComment;

function event(overrides: Partial<EventRecord>): EventRecord {
  return {
    id: "evt_1",
    type: "change.created",
    project: "api",
    actorType: "user",
    payload: {},
    status: "processed",
    attempts: 1,
    createdAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

function deployment(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: "dep_1",
    projectId: "prj_1",
    project: "api",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    name: "production",
    target: "vercel",
    attempt: 1,
    status: "succeeded",
    requestedByType: "system",
    createdAt: "2026-12-06T10:00:00.000Z",
    completedAt: "2026-12-06T10:01:30.000Z",
    ...overrides,
  };
}

const changeFacts: ChangeListFacts = {
  gates: new Map([
    ["chg_aaaaaaaaaaaa1", { passed: 3, total: 3, failing: [] }],
    ["chg_bbbbbbbbbbbb2", { passed: 2, total: 3, failing: ["llm"] }],
  ]),
  reviews: new Map(),
};
const changeRows: ChangeListRow[] = [
  {
    id: "chg_aaaaaaaaaaaa1",
    workspace: "cache-diff",
    title: "Cache the change page diff so large changes stop timing out",
    status: "accepted",
    authorUsername: "ana",
    touchesProtectedConfig: false,
    createdAt: "2026-12-06T08:00:00.000Z",
    updatedAt: "2026-12-06T09:00:00.000Z",
  },
  {
    id: "chg_bbbbbbbbbbbb2",
    workspace: "phone-tables",
    title: "Stack tables on phones",
    status: "needs_changes",
    authorUsername: "bo",
    agentId: "agt_1",
    agentName: "fixer",
    touchesProtectedConfig: false,
    createdAt: "2026-12-05T08:00:00.000Z",
    updatedAt: "2026-12-05T09:00:00.000Z",
  },
];
const changeViews = changeRows.map((row) => ({
  row,
  view: toChangeRowView(row, changeFacts, { now: NOW, layerMode: true }),
}));

function render(node: unknown): string {
  return renderToString(node as Parameters<typeof renderToString>[0]);
}

/** Render every page. Each entry is one full HTML document. */
export function renderAllPages(): RenderedPage[] {
  const pages: Array<[string, () => unknown]> = [
    ["home", () => <HomePage projects={[repoProject]} user={user} />],
    ["home-signed-out", () => <HomePage projects={[]} user={null} />],
    [
      "home-signed-out-public-project",
      () => <HomePage projects={[]} user={null} publicProject={PUBLIC_PROJECT} />,
    ],
    ["home-empty", () => <HomePage projects={[]} user={user} />],
    [
      "home-empty-setup-done",
      () => (
        <HomePage
          projects={[]}
          user={user}
          setup={{
            inOrg: true,
            hasInstallation: true,
            hasProject: false,
            hasAgentConnection: false,
          }}
        />
      ),
    ],
    [
      "repo",
      () => (
        <RepoPage
          project={repoProject}
          files={["README.md", "src/index.ts", "src/ui/styles.ts"]}
          log={[
            {
              sha: "c0246f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              message: "Release Artifacts token stubs",
              author: "ana",
              timestamp: Math.floor(NOW.getTime() / 1000) - 3600,
            },
          ]}
          readme={"# api\n\nThe API service."}
          user={user}
          canWrite={true}
          isOwner={true}
          nonce="sweep"
          refName="main"
          defaultBranch="main"
          branchNames={["main", "release/2.x"]}
        />
      ),
    ],
    [
      "repo-setup",
      () => (
        <RepoPage
          project={repoProject}
          files={["README.md", "src/index.ts"]}
          log={[]}
          readme={null}
          user={user}
          canWrite={true}
          isOwner={true}
          nonce="sweep"
          defaultBranch="main"
          branchNames={["main"]}
          setupNotice="dismissed"
          setupChecklist={{
            app: "todo",
            policy: "done",
            aiReview: { status: "done", funding: { kind: "daily_budget", usd: 2 } },
            firstVerdict: "todo",
            people: { status: "todo", personal: false, orgSlug: "acme", others: 0, openInvites: 0 },
          }}
        />
      ),
    ],
    [
      "file-viewer",
      () => (
        <FileViewerPage
          project={project}
          path="src/index.ts"
          content={{ kind: "content", value: "export const x = 1;\n" }}
          user={user}
          refName="main"
          defaultBranch="main"
          branchNames={["main"]}
        />
      ),
    ],
    [
      "changes",
      () => (
        <ChangesPage
          project={project}
          canWrite={true}
          filters={{ state: "open", page: 1 }}
          counts={{ open: 2, merged: 9, closed: 0, all: 11 }}
          groups={groupChangeRows(changeViews, { viewerCanWrite: true, layerMode: true })}
          rows={[]}
          hasOlder={false}
          authors={["ana", "bo"]}
          now={NOW}
          user={user}
        />
      ),
    ],
    [
      "change-detail",
      () => (
        <ChangeDetailPage
          change={{
            id: "chg_aaaaaaaaaaaa1",
            project: "api",
            workspace: "cache-diff",
            title: "Cache the change page diff",
            description: "Large changes timed out building the diff.",
            status: "needs_changes",
            evalScore: 0.41,
            evalPassed: false,
            createdAt: "2026-12-06T08:00:00.000Z",
          }}
          evalRuns={[
            {
              id: "evl_1",
              evaluatorType: "diff",
              score: 1,
              passed: true,
              reason: "The diff applies cleanly and touches 4 files within the policy limits.",
              ranAt: "2026-12-06T08:01:00.000Z",
            },
            {
              id: "evl_2",
              evaluatorType: "llm",
              score: 0.41,
              passed: false,
              reason:
                "The cache key ignores the base commit, so a rebased change would show a stale diff. Include the fork point in the key.",
              issues: ["src/storage/diff-cache.ts: key omits the base commit"],
              ranAt: "2026-12-06T08:02:00.000Z",
            },
          ]}
          checks={[
            {
              id: "chk_1",
              changeId: "chg_aaaaaaaaaaaa1",
              revision: "c0246f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              name: "Unit Tests",
              attempt: 2,
              status: "failed",
              summary: "2 of 6522 tests failed in tests/change-diff-cache.test.ts.",
              detailsUrl: "https://ci.example.com/runs/1",
              createdAt: "2026-12-06T08:01:00.000Z",
              deadlineAt: "2026-12-06T09:01:00.000Z",
            },
            {
              id: "chk_2",
              changeId: "chg_aaaaaaaaaaaa1",
              revision: "c0246f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              name: "Lint",
              attempt: 1,
              status: "passed",
              createdAt: "2026-12-06T08:01:00.000Z",
              deadlineAt: "2026-12-06T09:01:00.000Z",
            },
          ]}
          provenance={null}
          canReview={true}
          projectRef={project}
          user={user}
        />
      ),
    ],
    [
      "issues",
      () => (
        <IssuesPage
          project={project}
          issues={[issue(1, "Tables break on phones"), issue(2, "Add an h1 to project pages")]}
          labels={{ iss_1: ["design"] }}
          authors={{ usr_1: "ana" }}
          filter="open"
          page={0}
          hasNext={false}
          canWrite={true}
          user={user}
        />
      ),
    ],
    [
      "issue-detail",
      () => (
        <IssueDetailPage
          project={project}
          issue={issue(1, "Tables break on phones")}
          labels={["design"]}
          comments={[comment]}
          commentPage={0}
          commentsHasNext={false}
          authors={{ usr_1: "ana", agt_1: "builder" }}
          canWrite={true}
          user={user}
        />
      ),
    ],
    ["new-issue", () => <NewIssuePage project={project} user={user} />],
    [
      "activity",
      () => (
        <ActivityPage
          project={project}
          canWrite={true}
          events={[
            event({ id: "evt_1", type: "change.merged", payload: { changeId: "chg_42" } }),
            event({ id: "evt_2", type: "change.created", actorType: "agent" }),
          ]}
          user={user}
        />
      ),
    ],
    [
      "org-activity",
      () => (
        <OrgActivityPage
          user={user}
          org={{ slug: "acme", name: "Acme" }}
          isAdmin={true}
          projects={[
            { id: "prj_api", name: "api", slug: "api", path: "/@acme/api" },
            { id: "prj_web", name: "web", slug: "web", path: "/@acme/web" },
          ]}
          types={ACTIVITY_EVENT_TYPES}
          filters={{ project: "api" }}
          events={[
            event({
              id: "evt_1",
              projectId: "prj_api",
              type: "change.merged",
              payload: { changeId: "chg_42" },
            }),
            event({ id: "evt_2", projectId: "prj_web", type: "issue.opened", actorType: "agent" }),
          ]}
          older="2026-12-05T09:00:00.000Z~evt_2"
          paged={true}
        />
      ),
    ],
    [
      "branches",
      () => (
        <BranchesPage
          project={project}
          branches={[
            { name: "main", oid: "c0246f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
            { name: "release/2.x", oid: "680ebf9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          ]}
          defaultBranch="main"
          truncated={false}
          totalBranchCount={2}
          user={user}
        />
      ),
    ],
    [
      "tags",
      () => (
        <TagsPage
          project={project}
          tags={[{ name: "v0.6.0", oid: "c0246f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } as never]}
          truncated={false}
          totalTagCount={1}
          user={user}
        />
      ),
    ],
    [
      "deployments",
      () => (
        <DeploymentsPage
          project={project}
          deployments={[
            deployment(),
            deployment({ id: "dep_2", status: "failed", reason: "Build failed" }),
          ]}
          canWrite={true}
          user={user}
        />
      ),
    ],
    [
      "deployment-detail",
      () => (
        <DeploymentDetailPage
          project={project}
          deployment={deployment()}
          canWrite={true}
          user={user}
        />
      ),
    ],
    [
      "rollback-confirm",
      () => <RollbackConfirmPage project={project} deployment={deployment()} user={user} />,
    ],
    [
      "workspaces",
      () => (
        <WorkspacesPage
          project={project}
          workspaces={[{ name: "cache-diff", createdAt: "2026-12-06T08:00:00.000Z" }]}
          user={user}
        />
      ),
    ],
    [
      "project-settings",
      () => (
        <ProjectSettingsPage
          project={{ ...project, createdAt: "2026-11-01T00:00:00.000Z" }}
          isOwner={true}
          secrets={[]}
          canManageSecrets={true}
          user={user}
          moveTargets={[{ slug: "acme", name: "Acme" }]}
          mergeFreeze={{
            current: { frozen: false, reason: null, frozenBy: null, frozenAt: null },
          }}
        />
      ),
    ],
    [
      "sync",
      () => (
        <SyncPage
          project={project}
          syncStatus={{
            namespace: "@ana",
            slug: "api",
            sourceUrl: "https://github.com/acme/api",
            sourceBranch: "main",
            lastSyncStatus: "success",
            hasUpdates: true,
            commitsBehind: 3,
            autoSyncEnabled: true,
            syncFrequency: 15,
            lastCheckedAt: "2026-12-06T10:00:00.000Z",
          }}
          syncHistory={[
            {
              id: 1,
              startedAt: "2026-12-06T10:00:00.000Z",
              completedAt: "2026-12-06T10:00:10.000Z",
              status: "success",
              commitsSynced: 3,
            },
          ]}
          user={user}
          canChangeSettings
          nonce="sweep"
        />
      ),
    ],
    [
      "webhooks",
      () => (
        <WebhooksPage
          project={project}
          webhooks={[]}
          subscribableEvents={["change.created", "change.merged"]}
          user={user}
          nonce="sweep"
        />
      ),
    ],
    ["new-project", () => <NewProjectPage user={user} nonce="sweep" />],
    [
      "new-project-size-warning",
      () => (
        <NewProjectPage
          user={user}
          nonce="sweep"
          values={{ mode: "import", name: "repo", url: "https://github.com/owner/repo" }}
          sizeCheck={assessImportSize({ historyBytes: 900_000_000 }, 0)}
        />
      ),
    ],
    [
      "settings",
      () =>
        SettingsPage({
          user: { ...user, createdAt: "2026-11-01T00:00:00.000Z" },
          usernameChange: "blocked",
          agents: [],
          apiTokens: [],
          oauthGrants: [],
          oauthGrantsUnavailable: false,
          telemetryOptOut: false,
          nonce: "sweep",
          mcpUrl: "https://app.usestratum.dev/mcp",
          adminOrgs: [{ slug: "acme", name: "Acme" }],
        }),
    ],
    [
      // The closed-beta invite codes card (src/ui/pages/invite-codes.tsx) only
      // renders when a referral service is configured, so it gets its own runs:
      // codes to share (one redeemed) and the service unreachable.
      "settings-with-invites",
      () =>
        SettingsPage({
          user: { ...user, createdAt: "2026-11-01T00:00:00.000Z" },
          usernameChange: "allowed",
          agents: [],
          apiTokens: [],
          oauthGrants: [],
          oauthGrantsUnavailable: false,
          telemetryOptOut: false,
          invites: {
            status: "ok",
            codes: [
              { code: "BETA-7Q2K", redeemedAt: null, redeemedBy: null },
              { code: "BETA-M4XD", redeemedAt: "2026-12-02T15:04:00.000Z", redeemedBy: "Bo" },
            ],
          },
          shareBaseUrl: "https://app.example.com",
          nonce: "sweep",
        }),
    ],
    [
      "settings-invites-unavailable",
      () =>
        SettingsPage({
          user: { ...user, createdAt: "2026-11-01T00:00:00.000Z" },
          usernameChange: "allowed",
          agents: [],
          apiTokens: [],
          oauthGrants: [],
          oauthGrantsUnavailable: false,
          telemetryOptOut: false,
          invites: { status: "unavailable" },
          nonce: "sweep",
        }),
    ],
    [
      "security",
      () => (
        <SecurityPage
          user={{ ...user, createdAt: "2026-11-01T00:00:00.000Z" }}
          passkeys={[]}
          recoveryCodesRemaining={0}
          requiringOrgs={[]}
          canChange={true}
          nonce="sweep"
        />
      ),
    ],
    [
      "usage",
      () => (
        <UsagePage
          user={user}
          report={
            {
              subject: { ownerId: "usr_1", ownerType: "user" },
              usedSource: "ledger",
              plan: "unlimited",
              metered: false,
              period: "2026-12",
              resetsAt: "2027-01-01T00:00:00.000Z",
              meters: [],
              rates: [],
              organizations: [],
            } as UsageReport
          }
        />
      ),
    ],
    [
      "github-app-setup",
      () => (
        <GitHubAppSetupPage
          user={user}
          hasGitHubIdentity={false}
          linkingConfigured={true}
          installations={[]}
          linkTargets={[]}
          returnPath="/settings/github-app"
        />
      ),
    ],
    [
      "settings-with-credentials",
      () =>
        SettingsPage({
          user: { ...user, createdAt: "2026-11-01T00:00:00.000Z" },
          usernameChange: "allowed",
          agents: [
            {
              id: "agt_1",
              name: "builder",
              model: "claude",
              createdAt: "2026-12-01T00:00:00.000Z",
            },
          ],
          apiTokens: [
            {
              id: "tok_1",
              name: "ci",
              tokenPrefix: "stm_abcd",
              scope: "read-write",
              createdAt: "2026-12-01T00:00:00.000Z",
            } as never,
          ],
          oauthGrants: [
            {
              id: "mcpt_1",
              clientId: "mcpc_abc",
              clientName: "Some Editor",
              scope: "mcp:read mcp:write",
              createdAt: "2026-12-01T00:00:00.000Z",
              accessExpiresAt: "2030-01-01T00:00:00.000Z",
            },
          ],
          oauthGrantsUnavailable: false,
          telemetryOptOut: true,
          nonce: "sweep",
        }),
    ],
    [
      "project-settings-with-sources",
      () => (
        <ProjectSettingsPage
          project={{
            ...project,
            createdAt: "2026-11-01T00:00:00.000Z",
            sourceUrl: "https://github.com/acme/api",
          }}
          isOwner={true}
          secrets={[
            {
              name: "VERCEL_TOKEN",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            } as never,
          ]}
          canManageSecrets={true}
          issueImport={{ githubRepo: "acme/api", latestRun: null }}
          mirror={{ current: null, defaultBranch: "main" }}
          resync={{ source: { kind: "source", repo: "acme/api" }, defaultBranch: "main" }}
          user={user}
        />
      ),
    ],
    [
      "project-settings-gates",
      () => (
        <ProjectSettingsPage
          project={{ ...project, createdAt: "2026-11-01T00:00:00.000Z" }}
          isOwner={true}
          gates={projectGatesView({
            evaluators: [
              { type: "diff", maxFiles: 40 },
              { type: "llm", advisory: true },
              {
                type: "checks",
                url: "https://ci.example.com/dispatch",
                secretRef: "CI_CALLBACK_KEY",
                checks: ["build", "e2e"],
              },
            ],
            merge: { requiredChecks: ["build"] },
            review: {
              checks: [
                { name: "no-console", mode: "error", instructions: "No console.log calls." },
              ],
            },
          })}
          user={user}
        />
      ),
    ],
    [
      "project-settings-gates-no-policy",
      () => (
        <ProjectSettingsPage
          project={{ ...project, createdAt: "2026-11-01T00:00:00.000Z" }}
          isOwner={true}
          gates={projectGatesView({ evaluators: [{ type: "diff" }], absent: true })}
          importedFromGitHub={true}
          user={user}
        />
      ),
    ],
    [
      "project-settings-gates-broken-policy",
      () => (
        <ProjectSettingsPage
          project={{ ...project, createdAt: "2026-11-01T00:00:00.000Z" }}
          isOwner={true}
          gates={projectGatesView({
            evaluators: [{ type: "diff" }],
            configError:
              "Policy file .stratum/policy.yaml is present but invalid (missing or non-array 'evaluators'); merges are blocked until it is fixed.",
          })}
          user={user}
        />
      ),
    ],
    [
      "security-with-passkey",
      () => (
        <SecurityPage
          user={{ ...user, createdAt: "2026-11-01T00:00:00.000Z" }}
          passkeys={[
            {
              id: "pk_1",
              name: "MacBook",
              createdAt: "2026-12-01T00:00:00.000Z",
              lastUsedAt: null,
            },
          ]}
          recoveryCodesRemaining={8}
          requiringOrgs={[]}
          canChange={true}
          nonce="sweep"
        />
      ),
    ],
    [
      "webhooks-with-hook",
      () => (
        <WebhooksPage
          project={project}
          webhooks={[
            {
              webhook: {
                id: "wh_1",
                project: "api",
                projectId: "prj_1",
                url: "https://hooks.example.com/stratum",
                events: "*",
                active: true,
                createdBy: "usr_1",
                createdAt: "2026-12-01T00:00:00.000Z",
              },
              deliveries: [],
            },
            {
              webhook: {
                id: "wh_2",
                project: "api",
                projectId: "prj_1",
                // Built at runtime: a Slack webhook URL in the source trips the secret scan.
                url: ["https://hooks.slack.com", "services", "T000", "B000", "XXXX"].join("/"),
                events: "change.merged",
                active: false,
                createdBy: "usr_1",
                createdAt: "2026-12-01T00:00:00.000Z",
              },
              pausedAt: "2026-12-05T00:00:00.000Z",
              deliveries: [
                {
                  id: "whd_1",
                  webhookId: "wh_2",
                  eventId: "evt_1",
                  eventType: "change.merged",
                  status: "failed",
                  attempt: 3,
                  statusCode: 500,
                  createdAt: "2026-12-05T00:00:00.000Z",
                },
              ],
            },
            {
              webhook: {
                id: "wh_3",
                project: "api",
                projectId: "prj_1",
                url: "https://discord.com/api/webhooks/1/abc",
                events: "*",
                active: true,
                createdBy: "usr_1",
                createdAt: "2026-12-01T00:00:00.000Z",
              },
              deliveries: [],
            },
          ]}
          subscribableEvents={["change.created", "change.merged"]}
          user={user}
          nonce="sweep"
        />
      ),
    ],
    [
      "admin-flags",
      () => (
        <AdminFlagsPage
          user={user}
          provider="kv"
          mode={{ kind: "kv" }}
          notice={{ kind: "changed", flag: "repo-do-enabled", scope: "project ana/api" }}
          flags={[
            {
              name: "repo-do-enabled",
              type: "boolean",
              description: "Route merges through the per-repository Durable Object.",
              envVar: "REPO_DO_ENABLED",
              guarded: false,
              value: false,
              source: "var",
              varValue: false,
              overrides: [{ scope: "project", target: "ana/api", value: true }],
            },
            {
              name: "signup-mode",
              type: "string",
              description: "Open sign-up, or new accounts only for invited people.",
              envVar: "SIGNUP_MODE",
              guarded: true,
              values: ["open", "invite-only"],
              value: "invite-only",
              source: "kv",
              varValue: "open",
              kvValue: "invite-only",
              overrides: [],
            },
            {
              name: "ci-checks-paused-projects",
              type: "string",
              description: "Projects whose first-party CI checks are switched off.",
              envVar: "CI_CHECKS_PAUSED_PROJECTS",
              guarded: false,
              value: "@ana/api",
              source: "var",
              varValue: "@ana/api",
              overrides: [],
            },
          ]}
        />
      ),
    ],
    [
      "admin-flags-read-only",
      () => (
        <AdminFlagsPage
          user={user}
          provider="flagship"
          mode={{ kind: "read-only", reason: "no-token" }}
          flags={[
            {
              name: "beta-gate",
              type: "boolean",
              description: "Every new account needs a referral code.",
              envVar: "BETA_GATE",
              guarded: true,
              value: true,
              source: "flagship",
              varValue: false,
              overrides: [],
            },
          ]}
        />
      ),
    ],
    ["error-404", () => <ErrorPage status={404} user={user} />],
    [
      "awaiting",
      () => (
        <AwaitingPage
          user={user}
          now={NOW}
          changes={[
            {
              id: "chg_wf",
              title: "Pin the deploy workflow's actions",
              project: { namespace: "@ana", slug: "api", name: "api" },
              reason: "github_workflows",
              reasonText: "Edits GitHub workflows",
              waitingSince: "2026-12-06T08:00:00Z",
              href: "/changes/chg_wf",
            },
            {
              id: "chg_policy",
              title: "Require two approvals on main",
              project: {
                namespace: "@acme",
                slug: "billing-service-with-a-long-name",
                name: "billing",
              },
              reason: "protected_config",
              reasonText: "Edits merge protection config",
              waitingSince: "2026-11-20T08:00:00Z",
              href: "/changes/chg_policy",
            },
          ]}
        />
      ),
    ],
    [
      // An org project imported from GitHub, before the App is installed and
      // before a policy is committed: the notices the quick start names.
      "repo-org-imported",
      () => (
        <RepoPage
          project={{
            ...repoProject,
            ownerType: "org",
            sourceProvider: "github",
            sourceUrl: "https://github.com/acme/api",
            sourceOwner: "acme",
            sourceRepo: "api",
          }}
          files={["README.md"]}
          log={[]}
          readme={null}
          user={user}
          canWrite={true}
          isOwner={true}
          nonce="sweep"
          refName="main"
          defaultBranch="main"
          branchNames={["main"]}
          githubAppMissing={true}
          policyAbsent={true}
        />
      ),
    ],
    [
      "change-detail-accepted",
      () => (
        <ChangeDetailPage
          change={{
            id: "chg_aaaaaaaaaaaa1",
            project: "api",
            workspace: "cache-diff",
            title: "Cache the change page diff",
            status: "accepted",
            evalScore: 0.93,
            evalPassed: true,
            createdAt: "2026-12-06T08:00:00.000Z",
          }}
          evalRuns={[]}
          provenance={null}
          canReview={true}
          layerMode={true}
          projectRef={project}
          user={user}
        />
      ),
    ],
    [
      "change-detail-evaluating",
      () => (
        <ChangeDetailPage
          change={{
            id: "chg_aaaaaaaaaaaa1",
            project: "api",
            workspace: "cache-diff",
            title: "Cache the change page diff",
            status: "evaluating",
            createdAt: "2026-12-06T08:00:00.000Z",
          }}
          evalRuns={[]}
          provenance={null}
          canReview={true}
          projectRef={project}
          user={user}
        />
      ),
    ],
    [
      "project-settings-frozen",
      () => (
        <ProjectSettingsPage
          project={{ ...project, createdAt: "2026-11-01T00:00:00.000Z" }}
          isOwner={true}
          secrets={[]}
          canManageSecrets={true}
          user={user}
          mergeFreeze={{
            current: {
              frozen: true,
              reason: "Release week",
              frozenBy: "ana",
              frozenAt: "2026-12-06T09:00:00.000Z",
            },
          }}
        />
      ),
    ],
    [
      "project-settings-gates-org-default",
      () => (
        <ProjectSettingsPage
          project={{ ...project, createdAt: "2026-11-01T00:00:00.000Z" }}
          isOwner={true}
          gates={projectGatesView({ evaluators: [{ type: "diff" }], source: "org_default" })}
          user={user}
        />
      ),
    ],
    [
      "new-project-org-owner",
      () => <NewProjectPage user={user} nonce="sweep" owners={[{ slug: "acme", name: "Acme" }]} />,
    ],
    [
      "home-invites",
      () => (
        <HomePage
          projects={[repoProject]}
          user={user}
          orgInvites={[
            {
              id: "inv_1",
              org: "Acme",
              role: "member",
              invitedBy: "@bo",
              expiresAt: "2026-12-13T00:00:00.000Z",
            },
          ]}
        />
      ),
    ],
    [
      "org-settings",
      () => (
        <OrgSettingsPage
          user={user}
          org={{ slug: "acme", name: "Acme" }}
          defaultPolicy={{
            content: "evaluators:\n  - type: diff\n",
            setByUsername: "ana",
            setAt: "2026-12-01T00:00:00.000Z",
          }}
          tokenLifetime={{ maxDays: 90 }}
          ssoRequired={{
            required: false,
            connection: "active",
            ownerHasSecondFactor: true,
            credentialImpact: { apiTokens: 2, agents: 1, oauthGrants: 0, legacyKeys: 0 },
          }}
          credentials={{
            credentials: [
              {
                kind: "api_token",
                id: "tok_1",
                ownerUsername: "bo",
                name: "laptop",
                scope: "read_write",
                createdAt: "2026-11-01T00:00:00.000Z",
                lastUsedAt: "2026-12-05T00:00:00.000Z",
                expiresAt: null,
                reach: "org",
                refusedForOrg: false,
                revocable: true,
              },
              {
                kind: "agent",
                id: "agt_1",
                ownerUsername: "bo",
                name: "fixer",
                scope: "read_write",
                createdAt: "2026-11-01T00:00:00.000Z",
                lastUsedAt: null,
                expiresAt: null,
                reach: "wider",
                refusedForOrg: false,
                revocable: true,
              },
              {
                kind: "legacy_key",
                id: "key_1",
                ownerUsername: "cy",
                name: "legacy",
                scope: "read_write",
                createdAt: "2026-10-01T00:00:00.000Z",
                lastUsedAt: null,
                expiresAt: null,
                reach: "wider",
                refusedForOrg: true,
                revocable: true,
              },
            ],
          }}
        />
      ),
    ],
    [
      "org-members",
      () => (
        <OrgMembersPage
          user={user}
          org={{ slug: "acme", name: "Acme", ownerId: "usr_1" }}
          members={[
            {
              userId: "usr_1",
              username: "ana",
              role: "admin",
              joinedAt: "2026-11-01T00:00:00.000Z",
            },
            {
              userId: "usr_2",
              username: "bo",
              role: "member",
              joinedAt: "2026-11-02T00:00:00.000Z",
            },
          ]}
          teams={[
            {
              id: "team_1",
              name: "Platform",
              permissions: "write",
              members: [{ userId: "usr_2", username: "bo" }],
            },
          ]}
          formerMemberWebhooks={[
            {
              id: "wh_9",
              project: "@acme/api",
              url: "https://hooks.example.com/old",
              creator: "cy",
              creatorState: "former",
              state: "paused",
            },
          ]}
        />
      ),
    ],
    [
      "org-invites",
      () => (
        <OrgInvitesPage
          user={user}
          org={{ slug: "acme", name: "Acme" }}
          limit={50}
          counted={1}
          canInvite={true}
          invites={[
            {
              id: "inv_1",
              invitee: "dee@example.com",
              github: false,
              role: "member",
              state: "open",
              invitedBy: "@ana",
              createdAt: "2026-12-01T00:00:00.000Z",
              expiresAt: "2026-12-08T00:00:00.000Z",
              acceptedAt: null,
              renewable: false,
            },
            {
              id: "inv_2",
              invitee: "eve@example.com",
              github: false,
              role: "member",
              state: "expired",
              invitedBy: "@ana",
              createdAt: "2026-11-01T00:00:00.000Z",
              expiresAt: "2026-11-08T00:00:00.000Z",
              acceptedAt: null,
              renewable: true,
            },
          ]}
        />
      ),
    ],
    [
      // Signed in with GitHub, on an instance that links installations: the
      // install button and the search for installations to link.
      "github-app-setup-connected",
      () => (
        <GitHubAppSetupPage
          user={user}
          hasGitHubIdentity={true}
          linkingConfigured={true}
          installations={[]}
          linkTargets={[]}
          returnPath="/settings/github-app"
          installUrl="https://github.com/apps/stratum/installations/new"
        />
      ),
    ],
    ["awaiting-empty", () => <AwaitingPage user={user} changes={[]} />],
    ["home-awaiting", () => <HomePage projects={[repoProject]} user={user} awaitingCount={2} />],
  ];

  return pages.map(([name, build]) => ({ name, html: render(build()) }));
}
