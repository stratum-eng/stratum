import type { FC } from "hono/jsx";
import type { RepoBranchEntry } from "../../storage/git-ops";
import { refQuery } from "../components/file-tree";
import { ProjectHeader } from "../components/project-header";
import { Layout } from "../layout";

interface BranchSwitcherProps {
  /** The page the reader is on. Each branch links back to it with `?ref=`, so
   * switching branches keeps them on the same view rather than bouncing them
   * to the root. */
  action: string;
  /** Branch names to offer. Empty renders nothing at all: a menu with no
   * branches is worse than no menu, and the listing is allowed to fail
   * without taking the page down with it. */
  branchNames: string[];
  /** The branch currently being browsed, shown in the summary and checked. */
  currentRef: string;
  /** The project's default branch, whose links stay bare (see `refQuery`). */
  defaultBranch?: string;
  /** The project's branches page, for "View all branches" past the cap. */
  allBranchesHref?: string;
}

/** How many branches the menu lists before it points to the branches page. */
export const BRANCH_MENU_LIMIT = 10;

/**
 * The branch picker (SI-14): the shared `<details>` menu (DESIGN.md, "Pickers";
 * the Changes author filter is the other one) whose summary names the branch
 * on screen ("main ▾") and whose panel lists each branch as a link to
 * `?ref=<name>` on the same page. No client script, which is the house rule for
 * this UI (AGENTS.md), and no `<select>` plus a "Switch" button
 * (DESIGN.md, "Pickers").
 *
 * The listing comes newest-committed first (SI-128; the route orders it with
 * `orderBranchesByRecency`, which keeps name order until every branch's date
 * is known); past {@link BRANCH_MENU_LIMIT} the menu shows that many and links
 * to the branches page, keeping the branch on screen in the list either way.
 */
export const BranchSwitcher: FC<BranchSwitcherProps> = ({
  action,
  branchNames,
  currentRef,
  defaultBranch,
  allBranchesHref,
}) => {
  if (branchNames.length === 0) return <></>;

  // The current ref can be missing from the listing when it was truncated at
  // MAX_BRANCHES; a menu that did not list the branch on screen would misreport
  // where the reader is, so it is added back rather than dropped.
  const all = branchNames.includes(currentRef) ? branchNames : [currentRef, ...branchNames];
  let shown = all.slice(0, BRANCH_MENU_LIMIT);
  if (!shown.includes(currentRef)) shown = [...shown.slice(0, BRANCH_MENU_LIMIT - 1), currentRef];
  const more = all.length > shown.length;

  return (
    <details class="menu ref-picker">
      <summary class="menu-summary">
        <span class="visually-hidden">Branch: </span>
        <span class="ref-picker-current">{currentRef}</span>
        <span class="menu-chevron" aria-hidden="true" />
      </summary>
      <div class="menu-panel">
        <p class="menu-heading">Switch branch</p>
        <ul class="menu-list">
          {shown.map((name) => (
            <li key={name}>
              <a
                class="menu-item"
                href={`${action}${refQuery(name === defaultBranch ? undefined : name)}`}
                aria-current={name === currentRef ? "true" : undefined}
              >
                {name}
              </a>
            </li>
          ))}
        </ul>
        {more && allBranchesHref !== undefined && (
          <a class="menu-footer" href={allBranchesHref}>
            View all branches
          </a>
        )}
      </div>
    </details>
  );
};

interface BranchesProps {
  project: {
    name: string;
    namespace: string;
    slug: string;
  };
  branches: RepoBranchEntry[];
  /** The project's default branch. Marked in the listing because every
   * operation that does not name a ref resolves to it. */
  defaultBranch: string;
  /** True when the remote advertised more branches than the listing cap and the
   * list was cut — surfaced in place rather than passing a partial list off as
   * complete, the same contract the tags page keeps (#241). */
  truncated: boolean;
  /** Total branches the remote advertised, independent of how many are listed.
   *
   * Required, not optional, for the reason spelled out on `TagsPage`: without
   * it a truncated listing can only describe itself in terms of its own length,
   * which reads as a complete list and defeats the notice. */
  totalBranchCount: number;
  user?: { id: string; email: string; username: string } | null;
}

/**
 * The `/:namespace/:slug/branches` page: every branch the remote advertises,
 * its tip, and a link that browses it.
 *
 * Reads a listing, never a clone — the cost does not grow with the branch
 * count. A capped listing is labelled as capped rather than presented as the
 * whole set, the same contract the tags page keeps.
 */
export const BranchesPage: FC<BranchesProps> = ({
  project,
  branches,
  defaultBranch,
  truncated,
  totalBranchCount,
  user,
}) => {
  return (
    <Layout title={`Branches · ${project.name}`} user={user}>
      {/* The shared project chrome carries the Branches tab, so the old
          "Back to repo" button is redundant — every section is one click away. */}
      <ProjectHeader hasPageTitle project={project} active="branches" />
      <div class="page-header">
        <h1>Branches</h1>
      </div>

      {truncated && (
        <div class="empty-state-hint" style="margin-bottom: 1rem;">
          Showing {branches.length} of {totalBranchCount} branches. The rest were not listed; the
          default branch is always kept.
        </div>
      )}

      {branches.length === 0 ? (
        <div class="empty-state">
          <p>No branches yet.</p>
          <p class="empty-state-hint">
            An empty repository advertises no refs. Push a commit to create the default branch, or
            create a branch through the API.
          </p>
        </div>
      ) : (
        <div class="card">
          <div class="table-scroll">
            <table class="table table-stack">
              <thead>
                <tr>
                  <th scope="col">Branch</th>
                  <th scope="col">Tip</th>
                  <th scope="col">Browse</th>
                </tr>
              </thead>
              <tbody>
                {branches.map((branch) => {
                  const isDefault = branch.name === defaultBranch;
                  return (
                    <tr key={branch.name}>
                      <td class="mono cell-primary">
                        {branch.name} {isDefault && <span class="badge badge-open">Default</span>}
                      </td>
                      <td class="mono">{branch.oid.slice(0, 7)}</td>
                      <td>
                        {/* The default branch keeps its bare URL — see refQuery. */}
                        <a
                          href={`/${project.namespace}/${project.slug}${refQuery(
                            isDefault ? undefined : branch.name,
                          )}`}
                        >
                          Browse
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Layout>
  );
};
