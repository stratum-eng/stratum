/**
 * Turns the Changes list's rows and facts into what the page shows (forge
 * #21): the badge, the gates, the one blocker line, and the groups of the
 * Open tab. Kept apart from the JSX so each rule is testable on its own.
 */
import type {
  ChangeAuthorFilter,
  ChangeGates,
  ChangeListFacts,
  ChangeListRow,
  ChangeListState,
  ChangeReviewSummary,
} from "../storage/change-list";
import { type PrReviewState, prReviewState } from "../storage/pr-review-state";
import {
  CHANGE_GROUP_ORDER,
  type ChangeGroup,
  type ChangeTone,
  changeGroup,
  changeGroupHint,
  changeGroupTitle,
  changeStatusLabel,
} from "./change-status";
import { evaluatorLabel } from "./format";

export const CHANGES_PAGE_SIZE = 50;

/** An evaluation still "running" after this long has almost certainly stalled. */
const STALLED_EVALUATION_MS = 30 * 60 * 1000;
/** An open change untouched for this long says so. */
const STALE_AFTER_DAYS = 14;

export interface ChangeListFilters {
  state: ChangeListState;
  author?: ChangeAuthorFilter;
  q?: string;
  /** Only pull requests whose latest GitHub review asks for changes (SI-243). */
  review?: "changes_requested";
  page: number;
}

/** How the list names each pull request review state, and its badge (SI-243). */
export const PR_REVIEW_LABELS: Record<PrReviewState, { label: string; tone: ChangeTone }> = {
  draft: { label: "Draft", tone: "neutral" },
  awaiting_review: { label: "Awaiting review", tone: "info" },
  approved: { label: "Approved", tone: "success" },
  changes_requested: { label: "Changes requested", tone: "attention" },
  merged: { label: "Merged", tone: "merged" },
  closed: { label: "Closed", tone: "neutral" },
};

const STATES: readonly ChangeListState[] = ["open", "merged", "closed", "all"];
const HANDLE = /^@?([A-Za-z0-9][A-Za-z0-9_.-]{0,62})$/;

/**
 * Reads `?state=`, `?author=`, `?q=`, `?review=` and `?page=`; anything
 * unrecognised falls back to the default.
 */
export function parseChangeListFilters(params: {
  state?: string | undefined;
  author?: string | undefined;
  q?: string | undefined;
  review?: string | undefined;
  page?: string | undefined;
}): ChangeListFilters {
  const state = STATES.find((s) => s === params.state) ?? "open";
  const filters: ChangeListFilters = { state, page: 1 };
  const author = params.author?.trim();
  if (author === "agents") filters.author = { kind: "agents" };
  else if (author === "people") filters.author = { kind: "people" };
  else if (author !== undefined && author !== "") {
    const match = HANDLE.exec(author);
    if (match?.[1] !== undefined) filters.author = { kind: "user", username: match[1] };
  }
  const q = params.q?.trim().slice(0, 200);
  if (q !== undefined && q !== "") filters.q = q;
  if (params.review === "changes_requested") filters.review = "changes_requested";
  const page = Number.parseInt(params.page ?? "", 10);
  if (Number.isInteger(page) && page > 1 && page <= 1000) filters.page = page;
  return filters;
}

export function authorParam(author: ChangeAuthorFilter | undefined): string | undefined {
  if (author === undefined) return undefined;
  return author.kind === "user" ? `@${author.username}` : author.kind;
}

export function authorLabel(author: ChangeAuthorFilter | undefined): string {
  if (author === undefined) return "Anyone";
  if (author.kind === "agents") return "Agents";
  if (author.kind === "people") return "People";
  return `@${author.username}`;
}

/**
 * A link to the list with some filters changed. The default tab and page are
 * left out of the URL so the plain /changes link and the Open tab are one URL.
 */
export function changeListHref(
  base: string,
  filters: ChangeListFilters,
  change: Partial<ChangeListFilters> & {
    author?: ChangeAuthorFilter | undefined;
    review?: ChangeListFilters["review"] | undefined;
  } = {},
): string {
  const next = { ...filters, ...change };
  const params = new URLSearchParams();
  if (next.state !== "open") params.set("state", next.state);
  const author = authorParam(next.author);
  if (author !== undefined) params.set("author", author);
  if (next.q !== undefined && next.q !== "") params.set("q", next.q);
  if (next.review !== undefined) params.set("review", next.review);
  if (next.page > 1) params.set("page", String(next.page));
  const query = params.toString();
  return query === "" ? base : `${base}?${query}`;
}

export interface ChangeRowView {
  id: string;
  href: string;
  title: string;
  workspace: string;
  label: string;
  tone: ChangeTone;
  author?: { handle: string; agentName?: string };
  /** "3/3" style, with whether every gate passed; absent when no gate has run. */
  gates?: { passed: number; total: number; ok: boolean; running: boolean };
  pr?: {
    number: number;
    url: string;
    draft: boolean;
    /** The pull request's GitHub review state (SI-243). */
    review: { state: PrReviewState; label: string; tone: ChangeTone };
  };
  updatedAt: string;
  /** One line saying what needs attention, when something does. */
  blocker?: { text: string; level: "warn" | "info" };
  /** "Also edited by …": other open changes that edit the same files (SI-59). */
  overlap?: string;
}

export interface ChangeGroupView {
  key: ChangeGroup;
  title: string;
  hint: string;
  rows: ChangeRowView[];
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The single most useful thing to say about a change that needs attention. */
export function changeBlocker(
  row: ChangeListRow,
  gates: ChangeGates | undefined,
  reviews: ChangeReviewSummary | undefined,
  now: Date,
  layerMode: boolean,
): ChangeRowView["blocker"] {
  const parts: string[] = [];
  let level: "warn" | "info" = "info";
  const requested = reviews?.changesRequestedBy ?? [];

  if (row.status === "evaluating") {
    const since = Date.parse(row.evalRequestedAt ?? row.updatedAt);
    if (!Number.isNaN(since) && now.getTime() - since > STALLED_EVALUATION_MS) {
      parts.push("Evaluation didn't finish · run gates again");
      level = "warn";
    }
  } else if (row.status === "needs_changes") {
    if (gates !== undefined && gates.failing.length > 0) {
      const names = joinNames(gates.failing.map(evaluatorLabel));
      parts.push(`${gates.failing.length} of ${gates.total} gates failed: ${names}`);
    } else if (requested.length === 0) {
      parts.push("Gates failed");
    }
    level = "warn";
  } else if (row.status === "open") {
    parts.push("Gates haven't run yet");
  } else if (row.status === "external") {
    parts.push("Pull request from GitHub · import it to run gates");
  } else if (row.status === "accepted" && row.promotionWaitingReason !== undefined) {
    // An agent was refused promoting it (SI-54): say so, because nothing will
    // move until a person does.
    parts.push(
      row.promotionWaitingReason === "github_workflows"
        ? "Edits GitHub workflows · an agent can't promote it, a person has to"
        : "Edits merge protection config · an agent can't promote it, a person has to",
    );
    level = "warn";
  } else if (row.status === "accepted" && row.touchesProtectedConfig) {
    parts.push(
      layerMode
        ? "Edits merge protection config · only a person can promote"
        : "Edits merge protection config · needs a person's approval",
    );
  } else if (row.status === "accepted" && row.touchesGitHubConfig) {
    // The same flag Awaiting you reads (SI-302), so both say so before any
    // agent tries to promote it (SI-310).
    parts.push(
      layerMode
        ? "Edits GitHub workflows · only a person can promote"
        : "Edits GitHub workflows · needs a person's approval",
    );
  }

  if (requested.length > 0 && row.status !== "merged") {
    parts.push(`Changes requested by ${joinNames(requested.map((name) => `@${name}`))}`);
    level = "warn";
  }

  const updated = Date.parse(row.updatedAt);
  const idleDays = Number.isNaN(updated) ? 0 : Math.floor((now.getTime() - updated) / 86_400_000);
  const live = row.status !== "merged" && row.status !== "rejected" && row.status !== "reverted";
  if (live && row.status !== "promoted" && idleDays >= STALE_AFTER_DAYS) {
    parts.push(`No activity for ${idleDays} days`);
  }

  if (parts.length === 0) return undefined;
  return { text: parts.join(" · "), level };
}

export function toChangeRowView(
  row: ChangeListRow,
  facts: ChangeListFacts,
  opts: { now: Date; layerMode: boolean },
): ChangeRowView {
  const { label, tone } = changeStatusLabel(row, opts.layerMode);
  const gates = facts.gates.get(row.id);
  const view: ChangeRowView = {
    id: row.id,
    href: `/changes/${row.id}`,
    title: row.title ?? row.workspace,
    workspace: row.workspace,
    label,
    tone,
    updatedAt: row.updatedAt,
  };
  if (row.authorUsername !== undefined) {
    view.author = { handle: row.authorUsername };
    if (row.agentId !== undefined) view.author.agentName = row.agentName ?? "agent";
  }
  if (gates !== undefined && gates.total > 0) {
    view.gates = {
      passed: gates.passed,
      total: gates.total,
      ok: gates.failing.length === 0,
      running: row.status === "evaluating",
    };
  }
  if (row.githubPrNumber !== undefined && row.githubPrUrl !== undefined) {
    const review = prReviewState(row, facts.prReviews?.get(row.id)) ?? "awaiting_review";
    view.pr = {
      number: row.githubPrNumber,
      url: row.githubPrUrl,
      draft: row.githubPrDraft === true,
      review: { state: review, ...PR_REVIEW_LABELS[review] },
    };
  }
  const blocker = changeBlocker(row, gates, facts.reviews.get(row.id), opts.now, opts.layerMode);
  if (blocker !== undefined) view.blocker = blocker;
  const overlap = overlapLine(facts.overlaps?.get(row.id));
  if (overlap !== undefined) view.overlap = overlap;
  return view;
}

/** At most this many other changes are named on a row; the rest are counted. */
const OVERLAP_NAMES_ON_ROW = 2;

/**
 * "Also edited by A", "… by A and B", or "… by A, B and 3 more": the open
 * changes that edit some of the same files (SI-59). Undefined when there are none.
 */
export function overlapLine(
  overlaps: ReadonlyArray<{ title: string }> | undefined,
): string | undefined {
  if (overlaps === undefined || overlaps.length === 0) return undefined;
  const named = overlaps.slice(0, OVERLAP_NAMES_ON_ROW).map((overlap) => overlap.title);
  const rest = overlaps.length - named.length;
  return `Also edited by ${joinNames(rest > 0 ? [...named, `${rest} more`] : named)}`;
}

/** The Open tab's groups, in order, empty ones left out. */
export function groupChangeRows(
  rows: ReadonlyArray<{ row: ChangeListRow; view: ChangeRowView }>,
  opts: { viewerCanWrite: boolean; layerMode: boolean },
): ChangeGroupView[] {
  const groups = new Map<ChangeGroup, ChangeRowView[]>();
  for (const { row, view } of rows) {
    const group = changeGroup(row);
    if (group === null) continue;
    groups.set(group, [...(groups.get(group) ?? []), view]);
  }
  return CHANGE_GROUP_ORDER.filter((key) => (groups.get(key)?.length ?? 0) > 0).map((key) => ({
    key,
    title: changeGroupTitle(key, opts.viewerCanWrite),
    hint: changeGroupHint(key, opts.layerMode),
    rows: groups.get(key) ?? [],
  }));
}
