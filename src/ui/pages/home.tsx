import type { FC } from "hono/jsx";
import type { UsageBannerNotice } from "../../billing/usage-banner";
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
  /** Open org invites to the signed-in person's email, to join or decline (SI-246). */
  orgInvites?: DashboardInvite[];
  /** What the last Join or Decline did. */
  inviteNotice?: InviteNotice | null;
}

/** One open org invite as the dashboard shows it. */
export interface DashboardInvite {
  id: string;
  org: string;
  role: string;
  invitedBy: string;
  expiresAt: string;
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
 * signed-in account's own email.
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
        {invites.map((invite) => (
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
        ))}
      </section>
    )}
  </>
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
}) => {
  // An agent credential has no user but may still list projects; only a
  // visitor with nothing to show gets the welcome page.
  if (!user && projects.length === 0) return <WelcomePage publicProject={publicProject} />;
  return (
    <Layout title="Dashboard" user={user} usageNotice={usageNotice}>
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
      {projects.length === 0 && user ? (
        <div class="empty-state">
          <p>No projects yet. Import a repository from GitHub or start a blank one.</p>
          <a href="/new" class="btn btn-primary">
            Create a project
          </a>
        </div>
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
