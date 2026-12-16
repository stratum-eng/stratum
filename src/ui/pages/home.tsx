import type { FC } from "hono/jsx";
import type { UsageBannerNotice } from "../../billing/usage-banner";
import { SetupStep } from "../components/setup-step";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

interface HomeProps {
  projects: Array<{
    name: string;
    namespace: string;
    slug: string;
    remote: string;
    createdAt: string;
    visibility?: string;
  }>;
  user?: { id: string; email: string; username: string } | null;
  /** The 80% warning, when this account has one. See `Layout`. */
  usageNotice?: UsageBannerNotice | null;
  /**
   * The instance's public showcase project, linked from the signed-out page
   * so a visitor can see Stratum at work before making an account. The route
   * passes it only when the project exists and is public: a self-hosted
   * instance has none, and a link to a 404 is worse than no link.
   */
  publicProject?: { namespace: string; slug: string } | null;
  /**
   * Open org invites to the signed-in person, to join or decline (SI-246),
   * and ones that expired in the last 30 days, shown without a Join (SI-274).
   */
  orgInvites?: DashboardInvite[];
  /** What the last Join or Decline did. */
  inviteNotice?: InviteNotice | null;
  /**
   * How far the signed-in person is through team setup, for the empty
   * dashboard's steps (SI-270). Absent, every step shows as not done.
   */
  setup?: DashboardSetup;
  /**
   * How many changes wait on the signed-in person to promote them (SI-299).
   * Above zero, the dashboard says so and links the list; absent (signed out,
   * or the read failed), it says nothing.
   */
  awaitingCount?: number | undefined;
}

/**
 * The signed-in person's own setup state. Each flag is false when its lookup
 * failed, so a failed read shows a step as not done rather than break the page.
 */
export interface DashboardSetup {
  /** They belong to at least one organization. */
  inOrg: boolean;
  /** A GitHub App installation is linked to them or to an org they administer. */
  hasInstallation: boolean;
  /** They have a project. */
  hasProject: boolean;
  /** They have an MCP connection or an agent token (SI-286). */
  hasAgentConnection: boolean;
}

const NO_SETUP: DashboardSetup = {
  inOrg: false,
  hasInstallation: false,
  hasProject: false,
  hasAgentConnection: false,
};

/** The quick start, which walks a team through the same steps. */
export const QUICK_START_URL = "https://docs.usestratum.dev/guides/quick-start/";

/**
 * What a team lead does before importing, in order, so the project lands in
 * the organization where teammates can see it. Every link is a fixed path.
 */
const TeamSetupSteps: FC<{ setup: DashboardSetup }> = ({ setup }) => (
  <section class="dashboard-setup" aria-labelledby="dashboard-setup-title">
    <h2 id="dashboard-setup-title" class="dashboard-setup-title">
      Set up your team
    </h2>
    <p class="dashboard-setup-intro">
      Do these in order so your teammates can see the projects you import.{" "}
      <a href={QUICK_START_URL} target="_blank" rel="noopener noreferrer">
        Read the quick start
      </a>
    </p>
    <ol class="setup-steps">
      <SetupStep n={1} level={3} title="Create an organization for your team" done={setup.inOrg}>
        <p class="setup-step-text">
          Members of an organization can see its projects. Teammates can't see a private project in
          your own namespace.
        </p>
        <a href="/settings#organizations">Create an organization</a>
      </SetupStep>
      <SetupStep
        n={2}
        level={3}
        title="Install the Stratum GitHub App"
        done={setup.hasInstallation}
      >
        <p class="setup-step-text">
          Install it on the GitHub account that owns your repository and link it to your
          organization, so Stratum can import a private repository and open pull requests.
        </p>
        <a href="/github/app/setup">Set up the GitHub App</a>
      </SetupStep>
      <SetupStep n={3} level={3} title="Import a repository" done={setup.hasProject}>
        <p class="setup-step-text">
          On the New project page, choose your organization as the owner and paste the repository's
          URL.
        </p>
        <a href="/new">Import a repository</a>
      </SetupStep>
      <SetupStep n={4} level={3} title="Connect your coding agent" done={setup.hasAgentConnection}>
        <p class="setup-step-text">
          Settings shows the MCP address and the command to add it to Claude Code.
        </p>
        <a href="/settings#connect-agent">Connect your agent</a>
      </SetupStep>
    </ol>
  </section>
);

/** One org invite as the dashboard shows it. */
export interface DashboardInvite {
  id: string;
  org: string;
  role: string;
  invitedBy: string;
  expiresAt: string;
  /** Expired unused: shown so the person knows to ask again, with no Join (SI-274). */
  expired?: boolean;
}

export type InviteNotice =
  | { kind: "joined"; org: string }
  | { kind: "declined" }
  | { kind: "gone" };

function inviteNoticeText(notice: InviteNotice): string {
  switch (notice.kind) {
    case "joined":
      return `You joined ${notice.org}.`;
    case "declined":
      return "You declined the invite.";
    case "gone":
      return "That invite is no longer open: it was used, withdrawn or has expired.";
  }
}

/**
 * The person's open org invites, each with Join and Decline. The forms post
 * to the org's invite routes, which act only on an invite addressed to the
 * signed-in account's own email. An invite that expired is listed after them
 * with no buttons, since it can't be accepted: only who to ask for a new one.
 */
const OrgInviteNotices: FC<{ invites: DashboardInvite[]; notice: InviteNotice | null }> = ({
  invites,
  notice,
}) => (
  <>
    {notice !== null && (
      <div
        class={`card dashboard-notice ${notice.kind === "gone" ? "card-error" : "card-success"}`}
        role={notice.kind === "gone" ? "alert" : "status"}
      >
        <p class="settings-notice">{inviteNoticeText(notice)}</p>
      </div>
    )}
    {invites.length > 0 && (
      <section class="dashboard-invites" aria-labelledby="dashboard-invites-title">
        <h2 id="dashboard-invites-title" class="visually-hidden">
          Organization invites
        </h2>
        {invites.map((invite) =>
          invite.expired ? (
            <div class="card dashboard-invite" key={invite.id}>
              <p>
                Your invite to join <strong>{invite.org}</strong> as{" "}
                {invite.role === "admin" ? "an admin" : "a member"} expired{" "}
                <Timestamp iso={invite.expiresAt} />.
              </p>
              <p class="settings-help">Expired: ask @{invite.invitedBy} to send it again.</p>
            </div>
          ) : (
            <div class="card dashboard-invite" key={invite.id}>
              <p>
                @{invite.invitedBy} invited you to join <strong>{invite.org}</strong> as{" "}
                {invite.role === "admin" ? "an admin" : "a member"}.
              </p>
              <p class="settings-help">
                The invite expires <Timestamp iso={invite.expiresAt} />.
              </p>
              <div class="settings-actions">
                <form method="post" action={`/orgs/${invite.org}/invites/${invite.id}/join`}>
                  <button type="submit" class="btn btn-primary">
                    Join {invite.org}
                  </button>
                </form>
                <form method="post" action={`/orgs/${invite.org}/invites/${invite.id}/decline`}>
                  <button type="submit" class="btn">
                    Decline
                  </button>
                </form>
              </div>
            </div>
          ),
        )}
      </section>
    )}
  </>
);

/**
 * "N changes are waiting on you" (SI-299): changes in the person's projects
 * that passed their gates and only a person can promote. The list is one link
 * away, so a change waiting in a project they didn't open today is still seen.
 */
const AwaitingNotice: FC<{ count: number }> = ({ count }) => (
  <section class="card dashboard-notice dashboard-awaiting" aria-labelledby="dashboard-awaiting">
    <p id="dashboard-awaiting">
      {count === 1 ? "1 change is" : `${count} changes are`} waiting on you: only a person can
      promote {count === 1 ? "it" : "them"}.
    </p>
    <a href="/awaiting" data-ph="home-awaiting">
      See what's awaiting you
    </a>
  </section>
);

/** Where the signed-out home links: Stratum's own project on the hosted instance. */
export const PUBLIC_PROJECT = { namespace: "@stratum", slug: "stratum" } as const;

/**
 * The signed-out home. A first-time visitor lands here, so it says what
 * Stratum is in one line, and offers sign-in and, where the instance has one,
 * a public project to look around in.
 */
const WelcomePage: FC<{ publicProject: HomeProps["publicProject"] }> = ({ publicProject }) => {
  const path = publicProject ? `${publicProject.namespace}/${publicProject.slug}` : undefined;
  return (
    <Layout title="Welcome" user={null}>
      <section class="welcome" aria-labelledby="welcome-title">
        <h1 id="welcome-title" class="welcome-title">
          Welcome to Stratum
        </h1>
        <p class="welcome-lead">
          Stratum is a code forge for teams whose code is written by agents and reviewed by people:
          every change proves itself against the project's checks before it merges.
        </p>
        {path && (
          <p class="welcome-lead">
            Stratum is built on Stratum. Its own project is public, so you can read its code and
            changes without signing in.
          </p>
        )}
        <div class="welcome-actions">
          <a class="btn btn-primary" href="/auth/login" data-ph="home-sign-in">
            Sign in
          </a>
          {path && (
            <a class="btn btn-secondary" href={`/${path}`} data-ph="home-public-project">
              Browse {path}
            </a>
          )}
        </div>
      </section>
    </Layout>
  );
};

export const HomePage: FC<HomeProps> = ({
  projects,
  user,
  usageNotice,
  publicProject,
  orgInvites = [],
  inviteNotice = null,
  setup = NO_SETUP,
  awaitingCount,
}) => {
  // An agent credential has no user but may still list projects; only a
  // visitor with nothing to show gets the welcome page.
  if (!user && projects.length === 0) return <WelcomePage publicProject={publicProject} />;
  return (
    <Layout title="Dashboard" user={user} usageNotice={usageNotice} awaitingCount={awaitingCount}>
      <div class="page-header">
        <h1>Dashboard</h1>
        {/* With no projects the empty state's button is the one primary action. */}
        {projects.length > 0 && (
          <a class="btn btn-primary" href="/new">
            New project
          </a>
        )}
      </div>
      {user && <OrgInviteNotices invites={orgInvites} notice={inviteNotice} />}
      {user && awaitingCount !== undefined && awaitingCount > 0 && (
        <AwaitingNotice count={awaitingCount} />
      )}
      {projects.length === 0 && user ? (
        <>
          <div class="empty-state">
            <p>No projects yet. Import a repository from GitHub or start a blank one.</p>
            <a href="/new" class="btn btn-primary">
              Create a project
            </a>
          </div>
          <TeamSetupSteps setup={setup} />
        </>
      ) : (
        <div class="card-grid">
          {projects.map((project) => (
            <a
              class="card card-link"
              href={`/${project.namespace}/${project.slug}`}
              key={project.name}
            >
              <div class="card-title">
                {project.name}
                {project.visibility === "public" && <span class="badge badge-public">Public</span>}
              </div>
              <div class="card-meta">
                {project.namespace}/{project.slug}
              </div>
              <div class="card-meta">
                Created <Timestamp iso={project.createdAt} />
              </div>
            </a>
          ))}
        </div>
      )}
    </Layout>
  );
};
