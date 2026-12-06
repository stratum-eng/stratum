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

/** Tabs shown on a phone before the rest move into "More" (DESIGN.md, "Tabs"). */
const PHONE_TABS = 4;

interface ProjectHeaderProps {
  project: ProjectRef;
  /** Which tab the current page belongs to; omit for pages outside the tab set. */
  active?: ProjectTab;
  /** Settings is only offered to users who can actually open it. */
  canWrite?: boolean;
  /** Page-level action (e.g. Sync Now) rendered to the right of the breadcrumb. */
  children?: unknown;
}

/**
 * The persistent project chrome: identity crumb + tab navigation, shared by
 * every project page so switching sections never requires "Back to repo"
 * round-trips through the overview.
 */
export const ProjectHeader: FC<ProjectHeaderProps> = ({ project, active, canWrite, children }) => {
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

  // Phones show four tabs and put the rest under "More" (SI-14). The active tab
  // is always one of the four: when it would overflow, it takes the fourth
  // place. Both sets are rendered; CSS picks one per width, so this needs no
  // script and a desktop reader never sees the menu.
  const activeIndex = tabs.findIndex((tab) => tab.key === active);
  const phoneVisible =
    activeIndex >= PHONE_TABS
      ? [...tabs.slice(0, PHONE_TABS - 1).map((tab) => tab.key), tabs[activeIndex]?.key]
      : tabs.slice(0, PHONE_TABS).map((tab) => tab.key);
  const overflowTabs = tabs.filter((tab) => !phoneVisible.includes(tab.key));
  const phoneOverflow = new Set(overflowTabs.map((tab) => tab.key));

  return (
    <header class="project-header">
      <div class="project-header-row">
        <div class="project-crumb">
          <span class="project-crumb-namespace">{project.namespace}</span>
          <span class="project-crumb-sep">/</span>
          <a class="project-crumb-name" href={base} data-ph="project-crumb">
            {project.slug}
          </a>
          {project.visibility === "public" && <span class="badge badge-public">public</span>}
        </div>
        {children ? <div class="header-actions">{children}</div> : null}
      </div>
      <nav class="project-tabs" aria-label="Project sections">
        {tabs.map((tab) => (
          <a
            key={tab.key}
            href={tab.href}
            class={`project-tab${active === tab.key ? " project-tab-active" : ""}${
              phoneOverflow.has(tab.key) ? " project-tab-overflow" : ""
            }`}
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
        {overflowTabs.length > 0 && (
          <details class="menu project-tabs-more">
            <summary class="project-tab project-tabs-more-summary">
              More
              <span class="menu-chevron" aria-hidden="true" />
            </summary>
            <ul class="menu-panel menu-panel-end">
              {overflowTabs.map((tab) => (
                <li key={tab.key}>
                  <a class="menu-item" href={tab.href}>
                    {tab.label}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        )}
      </nav>
    </header>
  );
};
