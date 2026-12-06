import type { FC } from "hono/jsx";

export type ProjectTab =
  | "code"
  | "changes"
  | "issues"
  | "activity"
  | "branches"
  | "tags"
  | "deployments"
  | "settings";

export interface ProjectRef {
  name: string;
  namespace: string;
  slug: string;
  visibility?: string;
}

interface ProjectHeaderProps {
  project: ProjectRef;
  /** Which tab the current page belongs to; omit for pages outside the tab set. */
  active?: ProjectTab;
  /** Settings is only offered to users who can actually open it. */
  canWrite?: boolean;
  /**
   * The page renders its own `<h1>` (an issue, a change, "Webhooks"), so the
   * project name must not be a second one. Without it the project name is the
   * page's `<h1>`: a section page such as Code or Changes has no other title.
   */
  hasPageTitle?: boolean;
  /** Page-level action (e.g. Sync Now) rendered to the right of the breadcrumb. */
  children?: unknown;
}

/**
 * The persistent project chrome: identity crumb + tab navigation, shared by
 * every project page so switching sections never requires "Back to repo"
 * round-trips through the overview.
 */
export const ProjectHeader: FC<ProjectHeaderProps> = ({
  project,
  active,
  canWrite,
  hasPageTitle,
  children,
}) => {
  const base = `/${project.namespace}/${project.slug}`;
  const tabs: Array<{ key: ProjectTab; label: string; href: string }> = [
    { key: "code", label: "Code", href: base },
    { key: "changes", label: "Changes", href: `${base}/changes` },
    { key: "issues", label: "Issues", href: `${base}/issues` },
    { key: "activity", label: "Activity", href: `${base}/activity` },
    // Next to Tags: both list refs, and grouping them keeps the ref-shaped
    // sections together rather than burying branches under Code.
    { key: "branches", label: "Branches", href: `${base}/branches` },
    { key: "tags", label: "Tags", href: `${base}/tags` },
    // Deploy history follows the same read rules as Activity, so it is a tab
    // rather than a Settings sub-page — only the credentials it uses are
    // admin-only, and those live under Settings.
    { key: "deployments", label: "Deploys", href: `${base}/deployments` },
    ...(canWrite
      ? [{ key: "settings" as const, label: "Settings", href: `${base}/settings` }]
      : []),
  ];

  const crumb = (
    <>
      <span class="project-crumb-namespace">{project.namespace}</span>
      <span class="project-crumb-sep">/</span>
      <a class="project-crumb-name" href={base} data-ph="project-crumb">
        {project.slug}
      </a>
    </>
  );

  return (
    <header class="project-header">
      <div class="project-header-row">
        <div class="project-crumb">
          {hasPageTitle ? (
            <p class="project-crumb-title">{crumb}</p>
          ) : (
            <h1 class="project-crumb-title">{crumb}</h1>
          )}
          {project.visibility === "public" && <span class="badge badge-public">public</span>}
        </div>
        {children ? <div class="header-actions">{children}</div> : null}
      </div>
      <nav class="project-tabs" aria-label="Project sections">
        {tabs.map((tab) => (
          <a
            key={tab.key}
            href={tab.href}
            class={`project-tab ${active === tab.key ? "project-tab-active" : ""}`}
            // The one interpolated `data-ph` in the app, and safe by
            // construction: `tab.key` is the ProjectTab union, so every value
            // it can produce is a literal a few lines above. Nothing here can
            // become a project or file name.
            data-ph={`project-tab-${tab.key}`}
            {...(active === tab.key ? { "aria-current": "page" } : {})}
          >
            {tab.label}
          </a>
        ))}
      </nav>
    </header>
  );
};
