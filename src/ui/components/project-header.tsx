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
  /**
   * Whose namespace the project is in. Shown beside the name (SI-252), so a
   * project imported into a personal namespace by mistake is plain to see.
   */
  ownerType?: "user" | "org" | "agent";
}

/** Tabs shown on a phone before the rest move into "More" (DESIGN.md, "Tabs"). */
const PHONE_TABS = 4;
/** Below 390px four labels and "More" no longer fit beside each other, so one more moves. */
const NARROW_PHONE_TABS = 3;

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

  // Phones show four tabs (three on the narrowest) and put the rest under
  // "More" (SI-14). The active tab is always among them: when it would
  // overflow, it takes the last place. Every set is rendered; CSS picks one per
  // width, so this needs no script and a desktop reader never sees the menu.
  const activeIndex = tabs.findIndex((tab) => tab.key === active);
  const visibleAt = (count: number): ProjectTab[] =>
    activeIndex >= count
      ? [...tabs.slice(0, count - 1).map((tab) => tab.key), tabs[activeIndex]?.key as ProjectTab]
      : tabs.slice(0, count).map((tab) => tab.key);
  const phoneVisible = visibleAt(PHONE_TABS);
  const narrowVisible = visibleAt(NARROW_PHONE_TABS);
  const overflowTabs = tabs.filter((tab) => !narrowVisible.includes(tab.key));
  const phoneOverflow = new Set(
    tabs.filter((tab) => !phoneVisible.includes(tab.key)).map((tab) => tab.key),
  );
  const narrowOnly = new Set(
    overflowTabs.filter((tab) => !phoneOverflow.has(tab.key)).map((tab) => tab.key),
  );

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
          {project.ownerType === "org" && <span class="badge badge-owner">Organization</span>}
          {project.ownerType === "user" && <span class="badge badge-owner">Personal</span>}
          {project.visibility === "public" && <span class="badge badge-public">Public</span>}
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
            }${narrowOnly.has(tab.key) ? " project-tab-overflow-narrow" : ""}`}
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
                <li key={tab.key} class={narrowOnly.has(tab.key) ? "menu-item-narrow" : undefined}>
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
