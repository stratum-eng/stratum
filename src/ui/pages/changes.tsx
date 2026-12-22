import type { FC } from "hono/jsx";
import type { UsageBannerNotice } from "../../billing/usage-banner";
import type { ChangeListState } from "../../storage/change-list";
import {
  authorLabel,
  type ChangeGroupView,
  type ChangeListFilters,
  type ChangeRowView,
  changeListHref,
} from "../change-list-view";
import { toneBadgeClass } from "../change-status";
import { ProjectHeader } from "../components/project-header";
import { formatAbsoluteUtc, formatRelative } from "../format";
import { Layout } from "../layout";

export interface ChangesProps {
  project: {
    name: string;
    namespace: string;
    slug: string;
    visibility?: string;
  };
  canWrite?: boolean;
  filters: ChangeListFilters;
  counts: Record<ChangeListState, number>;
  /** The Open tab's groups, in order; empty on the other tabs. */
  groups: ChangeGroupView[];
  /** The rows of the Merged, Closed and All tabs; empty on Open. */
  rows: ChangeRowView[];
  hasOlder: boolean;
  /** People who have opened changes here, newest first, for the author menu. */
  authors: string[];
  /** "Now" for relative times, so a test renders the same text every run. */
  now?: Date;
  user?: { id: string; email: string; username: string } | null;
  /** The 80% warning, when this account has one. See `Layout`. */
  usageNotice?: UsageBannerNotice | null;
}

const STATE_TABS: Array<{ key: ChangeListState; label: string }> = [
  { key: "open", label: "Open" },
  { key: "merged", label: "Merged" },
  { key: "closed", label: "Closed" },
  { key: "all", label: "All" },
];

const TimeAgo: FC<{ iso: string; now: Date }> = ({ iso, now }) => (
  <time datetime={iso} title={formatAbsoluteUtc(iso)}>
    {formatRelative(iso, now)}
  </time>
);

const Gates: FC<{ gates: ChangeRowView["gates"] }> = ({ gates }) => {
  if (gates === undefined) return <span class="change-row-none">No gates yet</span>;
  if (gates.running) {
    return (
      <span class="change-gates">
        <span class="change-gates-run" aria-hidden="true">
          ◌
        </span>{" "}
        Checking
      </span>
    );
  }
  return (
    <span class="change-gates">
      <span class={gates.ok ? "change-gates-ok" : "change-gates-bad"} aria-hidden="true">
        {gates.ok ? "✓" : "✕"}
      </span>{" "}
      {gates.passed}/{gates.total} gates
      <span class="visually-hidden">{gates.ok ? " passed" : " passed, some failed"}</span>
    </span>
  );
};

/** The pull request, linked to GitHub, and its review state there (SI-243). */
const PrLink: FC<{ pr: NonNullable<ChangeRowView["pr"]> }> = ({ pr }) => (
  <span class="change-pr-state">
    <a class="change-pr" href={pr.url} target="_blank" rel="noopener noreferrer">
      PR #{pr.number}
      <span aria-hidden="true"> ↗</span>
      <span class="visually-hidden"> (opens GitHub)</span>
    </a>{" "}
    <span class={`${toneBadgeClass(pr.review.tone)} change-pr-review`}>{pr.review.label}</span>
  </span>
);

/**
 * One change. The title link covers the row (a pseudo-element), so the whole
 * row opens the change; the PR link sits above it and opens GitHub.
 */
const ChangeRow: FC<{ row: ChangeRowView; now: Date }> = ({ row, now }) => (
  <li class="change-row">
    <div class="change-row-status">
      <span class={toneBadgeClass(row.tone)}>{row.label}</span>
    </div>
    <div class="change-row-main">
      <a class="change-row-title" href={row.href}>
        {row.title}
      </a>
      <div class="change-row-meta">
        <span class="change-row-mi change-row-ws" title={row.workspace}>
          {row.workspace}
        </span>
        {row.author !== undefined && (
          <span class="change-row-mi">
            @{row.author.handle}
            {row.author.agentName !== undefined && (
              <span class="change-agent-tag" title={`Opened by the agent ${row.author.agentName}`}>
                agent
              </span>
            )}
          </span>
        )}
        <span class="change-row-mi change-row-phone">
          <Gates gates={row.gates} />
        </span>
        {row.pr !== undefined && (
          <span class="change-row-mi change-row-phone">
            <PrLink pr={row.pr} />
          </span>
        )}
      </div>
      {row.blocker !== undefined && (
        <p class={`change-row-blocker change-row-blocker-${row.blocker.level}`}>
          {row.blocker.text}
        </p>
      )}
      {row.overlap !== undefined && (
        <p class="change-row-blocker change-row-blocker-info">{row.overlap}</p>
      )}
    </div>
    <div class="change-row-gates">
      <Gates gates={row.gates} />
    </div>
    <div class="change-row-pr">
      {row.pr !== undefined ? (
        <PrLink pr={row.pr} />
      ) : (
        <span class="change-row-none" role="img" aria-label="No pull request">
          —
        </span>
      )}
    </div>
    <div class="change-row-when">
      <TimeAgo iso={row.updatedAt} now={now} />
    </div>
  </li>
);

const ChangeList: FC<{ rows: ChangeRowView[]; now: Date; labelledBy: string }> = ({
  rows,
  now,
  labelledBy,
}) => (
  <ul class="change-list" aria-labelledby={labelledBy}>
    {rows.map((row) => (
      <ChangeRow key={row.id} row={row} now={now} />
    ))}
  </ul>
);

/** Author filter: a list of links in a details menu (DESIGN.md "Pickers"), no script. */
const AuthorMenu: FC<{ base: string; filters: ChangeListFilters; authors: string[] }> = ({
  base,
  filters,
  authors,
}) => {
  const current = filters.author;
  const isCurrent = (kind: string, username?: string) =>
    current === undefined
      ? kind === "anyone"
      : current.kind === kind && (current.kind !== "user" || current.username === username);
  const options: Array<{ key: string; label: string; href: string; current: boolean }> = [
    {
      key: "anyone",
      label: "Anyone",
      href: changeListHref(base, filters, { author: undefined, page: 1 }),
      current: isCurrent("anyone"),
    },
    {
      key: "people",
      label: "People",
      href: changeListHref(base, filters, { author: { kind: "people" }, page: 1 }),
      current: isCurrent("people"),
    },
    {
      key: "agents",
      label: "Agents",
      href: changeListHref(base, filters, { author: { kind: "agents" }, page: 1 }),
      current: isCurrent("agents"),
    },
    ...authors.map((username) => ({
      key: `user:${username}`,
      label: `@${username}`,
      href: changeListHref(base, filters, { author: { kind: "user", username }, page: 1 }),
      current: isCurrent("user", username),
    })),
  ];
  return (
    <details class="menu changes-author">
      <summary class="menu-summary">
        Author: {authorLabel(current)}
        <span class="menu-chevron" aria-hidden="true" />
      </summary>
      <ul class="menu-panel">
        {options.map((option) => (
          <li key={option.key}>
            <a
              class="menu-item"
              href={option.href}
              aria-current={option.current ? "true" : undefined}
            >
              {option.label}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
};

const EmptyProject: FC<{ project: ChangesProps["project"] }> = ({ project }) => (
  <div class="empty-state">
    <p>No changes yet.</p>
    <p class="empty-state-hint">
      Agents and people open changes from a workspace, a private fork of this project. Each change
      runs this project's gates before it can merge. From your terminal:
    </p>
    <pre class="cli-hint">
      {`stratum workspace create ${project.namespace}/${project.slug}
stratum change create --project ${project.namespace}/${project.slug} --workspace <name>`}
    </pre>
    <p class="empty-state-hint">
      <a href="https://docs.usestratum.dev" target="_blank" rel="noopener noreferrer">
        Read the CLI guide
      </a>
    </p>
  </div>
);

function emptyTabText(state: ChangeListState, filtered: boolean): string {
  if (filtered) return "No changes match these filters.";
  switch (state) {
    case "open":
      return "No open changes. Everything opened here has been merged or closed.";
    case "merged":
      return "No merged changes yet.";
    case "closed":
      return "No closed changes. A change lands here when it is rejected, reverted, or its pull request is closed without merging.";
    case "all":
      return "No changes yet.";
  }
}

export const ChangesPage: FC<ChangesProps> = ({
  project,
  canWrite,
  filters,
  counts,
  groups,
  rows,
  hasOlder,
  authors,
  now = new Date(),
  user,
  usageNotice,
}) => {
  const base = `/${project.namespace}/${project.slug}/changes`;
  const filtered =
    filters.author !== undefined || filters.q !== undefined || filters.review !== undefined;
  const shown =
    filters.state === "open" ? groups.reduce((n, g) => n + g.rows.length, 0) : rows.length;
  const stateLabel = STATE_TABS.find((tab) => tab.key === filters.state)?.label ?? "Open";

  return (
    <Layout title={`${stateLabel} changes · ${project.name}`} user={user} usageNotice={usageNotice}>
      <ProjectHeader project={project} active="changes" canWrite={canWrite ?? false} />

      {counts.all === 0 && !filtered ? (
        <EmptyProject project={project} />
      ) : (
        <>
          <div class="changes-toolbar">
            <nav class="changes-states" aria-label="Change state">
              {STATE_TABS.map((tab) => (
                <a
                  key={tab.key}
                  href={changeListHref(base, filters, { state: tab.key, page: 1 })}
                  aria-current={tab.key === filters.state ? "page" : undefined}
                >
                  {tab.label} <span class="changes-state-count">{counts[tab.key]}</span>
                </a>
              ))}
            </nav>
            <div class="changes-filters">
              <AuthorMenu base={base} filters={filters} authors={authors} />
              <a
                class={`btn btn-secondary changes-review-filter${
                  filters.review !== undefined ? " changes-review-filter-on" : ""
                }`}
                href={changeListHref(base, filters, {
                  review: filters.review === undefined ? "changes_requested" : undefined,
                  page: 1,
                })}
                aria-current={filters.review !== undefined ? "true" : undefined}
              >
                Changes requested
              </a>
              <form class="changes-search" method="get" action={base}>
                {filters.state !== "open" && (
                  <input type="hidden" name="state" value={filters.state} />
                )}
                {filters.author !== undefined && (
                  <input
                    type="hidden"
                    name="author"
                    value={
                      filters.author.kind === "user"
                        ? `@${filters.author.username}`
                        : filters.author.kind
                    }
                  />
                )}
                {filters.review !== undefined && (
                  <input type="hidden" name="review" value={filters.review} />
                )}
                <label class="changes-search-label" for="changes-q">
                  Filter
                </label>
                <input
                  id="changes-q"
                  type="search"
                  name="q"
                  value={filters.q ?? ""}
                  placeholder="Title or workspace"
                  autocomplete="off"
                />
                <button type="submit" class="btn btn-secondary">
                  Apply
                </button>
              </form>
            </div>
          </div>

          {filtered && (
            <p class="changes-filtered">
              Filtered by{" "}
              {[
                filters.author !== undefined ? `author ${authorLabel(filters.author)}` : undefined,
                filters.q !== undefined ? `"${filters.q}"` : undefined,
                filters.review !== undefined ? "changes requested on GitHub" : undefined,
              ]
                .filter((part) => part !== undefined)
                .join(" and ")}
              . <a href={changeListHref(base, { state: filters.state, page: 1 })}>Clear filters</a>
            </p>
          )}

          {shown === 0 ? (
            <div class="empty-state">
              <p>{emptyTabText(filters.state, filtered)}</p>
              {filters.state === "open" && !filtered && counts.merged > 0 && (
                <p class="empty-state-hint">
                  <a href={changeListHref(base, filters, { state: "merged", page: 1 })}>
                    See merged changes
                  </a>
                </p>
              )}
            </div>
          ) : filters.state === "open" ? (
            groups.map((group) => (
              <section key={group.key} class="change-group">
                <div class="change-group-head">
                  <h2 id={`group-${group.key}`}>{group.title}</h2>
                  <span class="change-group-count">{group.rows.length}</span>
                </div>
                <p class="change-group-hint">{group.hint}</p>
                <ChangeList rows={group.rows} now={now} labelledBy={`group-${group.key}`} />
              </section>
            ))
          ) : (
            <section class="change-group">
              <h2 id="group-state" class="visually-hidden">
                {stateLabel} changes
              </h2>
              <ChangeList rows={rows} now={now} labelledBy="group-state" />
            </section>
          )}

          {(filters.page > 1 || hasOlder) && (
            <nav class="changes-pages" aria-label="Pages">
              {filters.page > 1 && (
                <a
                  class="btn btn-secondary"
                  href={changeListHref(base, filters, { page: filters.page - 1 })}
                >
                  Newer
                </a>
              )}
              {hasOlder && (
                <a
                  class="btn btn-secondary"
                  href={changeListHref(base, filters, { page: filters.page + 1 })}
                >
                  Older
                </a>
              )}
            </nav>
          )}
        </>
      )}
    </Layout>
  );
};
