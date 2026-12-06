/**
 * What a change's status means to a person reading the Changes list: which
 * tab it belongs on, who it waits on, and the words and colour its badge uses.
 *
 * One map, so the list, the change page and anything else that shows a status
 * say the same thing (docs/design/DESIGN.md, "Never show a raw enum"). The
 * stored status alone is not enough: a promoted change is live while its pull
 * request is open and finished once that pull request is merged or closed, so
 * every function here takes the pull request's state with it.
 */
import type { Change } from "../types";

/** Which tab of the Changes list a change sits on. */
export type ChangeState = "open" | "merged" | "closed";

/** Who an open change waits on, in the order the list shows the groups. */
export type ChangeGroup = "waiting_on_you" | "waiting_on_author" | "checking" | "in_review";

/** The status colour pairs in DESIGN.md's status table. */
export type ChangeTone = "neutral" | "info" | "success" | "attention" | "failure" | "merged";

export interface StatusFacts {
  status: Change["status"];
  githubPrState?: string | undefined;
  githubPrDraft?: boolean | undefined;
}

export const CHANGE_GROUP_ORDER: readonly ChangeGroup[] = [
  "waiting_on_you",
  "waiting_on_author",
  "checking",
  "in_review",
];

/**
 * The tab a change belongs on. A promoted change whose pull request was
 * merged or closed on GitHub is finished, whatever its stored status says.
 */
export function changeState(change: StatusFacts): ChangeState {
  if (change.status === "merged") return "merged";
  if (change.status === "rejected" || change.status === "reverted") return "closed";
  if (change.status === "promoted") {
    if (change.githubPrState === "merged") return "merged";
    if (change.githubPrState === "closed") return "closed";
  }
  return "open";
}

/** Who an open change waits on; null for a merged or closed one. */
export function changeGroup(change: StatusFacts): ChangeGroup | null {
  if (changeState(change) !== "open") return null;
  switch (change.status) {
    case "accepted":
    case "approved":
    case "external":
      return "waiting_on_you";
    case "evaluating":
      return "checking";
    case "promoted":
      return "in_review";
    default:
      return "waiting_on_author";
  }
}

/** The group's heading. "You" only when the viewer can act on the change. */
export function changeGroupTitle(group: ChangeGroup, viewerCanWrite: boolean): string {
  switch (group) {
    case "waiting_on_you":
      return viewerCanWrite ? "Waiting on you" : "Waiting on a maintainer";
    case "waiting_on_author":
      return "Waiting on the author";
    case "checking":
      return "Checking";
    case "in_review":
      return "In review on GitHub";
  }
}

/** One line under a group heading saying what happens next. */
export function changeGroupHint(group: ChangeGroup, layerMode: boolean): string {
  switch (group) {
    case "waiting_on_you":
      return layerMode
        ? "Gates passed. A person promotes these to a GitHub pull request; agents can't."
        : "Gates passed. A maintainer reviews and merges these.";
    case "waiting_on_author":
      return "Gates failed, a reviewer asked for changes, or gates haven't run. The author pushes a fix and gates run again.";
    case "checking":
      return "Gates are running. These move on by themselves when they finish.";
    case "in_review":
      return "Promoted to a pull request. Review and merge happen on GitHub; this list follows the pull request.";
  }
}

/**
 * The badge for a change. `layerMode` is true when the project's main lives on
 * GitHub, where an accepted change is promoted rather than merged here.
 */
export function changeStatusLabel(
  change: StatusFacts,
  layerMode: boolean,
): { label: string; tone: ChangeTone } {
  switch (changeState(change)) {
    case "merged":
      return { label: "Merged", tone: "merged" };
    case "closed":
      return change.status === "reverted"
        ? { label: "Reverted", tone: "failure" }
        : { label: "Closed", tone: "neutral" };
    case "open":
      break;
  }
  switch (change.status) {
    case "open":
      return { label: "Not evaluated", tone: "neutral" };
    case "evaluating":
      return { label: "Checking", tone: "info" };
    case "external":
      return { label: "Not imported", tone: "neutral" };
    case "needs_changes":
      return { label: "Needs changes", tone: "attention" };
    case "accepted":
      return { label: layerMode ? "Ready to promote" : "Ready to merge", tone: "success" };
    case "approved":
      return { label: "Approved", tone: "success" };
    case "promoted":
      return change.githubPrDraft === true
        ? { label: "Draft PR", tone: "info" }
        : { label: "In review", tone: "info" };
    default:
      return { label: "Unknown", tone: "neutral" };
  }
}

/** The badge class for a tone, from the classes in src/ui/styles.ts. */
export function toneBadgeClass(tone: ChangeTone): string {
  switch (tone) {
    case "info":
      return "badge badge-info";
    case "success":
      return "badge badge-success";
    case "attention":
      return "badge badge-warning";
    case "failure":
      return "badge badge-error";
    case "merged":
      return "badge badge-merged";
    case "neutral":
      return "badge";
  }
}

const EVALUATOR_LABELS: Record<string, string> = {
  diff: "Diff check",
  llm: "LLM review",
  sandbox: "Tests",
  webhook: "Webhook",
  checks: "CI checks",
  secret_scan: "Secret scan",
};

/** A person-readable name for an evaluator type; an unknown one is sentence-cased. */
export function evaluatorLabel(type: string): string {
  const known = EVALUATOR_LABELS[type];
  if (known !== undefined) return known;
  const words = type.replace(/[_-]+/g, " ").trim();
  return words.length === 0 ? type : words.charAt(0).toUpperCase() + words.slice(1);
}
