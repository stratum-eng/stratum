/**
 * Words and colours for the states that aren't a change's: an issue's and a
 * synced project's. Same tones as the change badges (src/ui/change-status.ts,
 * DESIGN.md's status table), so a colour means one thing everywhere.
 */
import type { AppAuthorReason } from "../services/github-pr-author";
import type { ChangeTone } from "./change-status";

export interface StatusLabel {
  label: string;
  tone: ChangeTone;
}

/** "Open" in the info blue, "Closed" in neutral grey. */
export function issueStatusLabel(status: string): StatusLabel {
  return status === "open" ? { label: "Open", tone: "info" } : { label: "Closed", tone: "neutral" };
}

/** The facts a project's sync state is read from. */
export interface SyncFacts {
  lastSyncStatus?: string | undefined;
  hasUpdates?: boolean | undefined;
  /** When the last successful sync landed, if one ever has. */
  lastSyncedAt?: string | undefined;
}

/**
 * Where a synced project stands with its upstream, most pressing first.
 *
 * - A sync in progress wins, then a failure. A failure keeps "Updates
 *   available" beside it when the last check found upstream commits, so the
 *   reader still sees that the project is behind.
 * - "Up to date" needs both a recorded sync and an upstream check that found
 *   nothing new. A project that has synced but whose upstream hasn't been
 *   checked reads "Synced", which claims no more than is known.
 * - A project that has synced before never reads "Not synced", even when an
 *   interrupted sync's cleanup reset its stored status to idle.
 */
export function syncStateLabels(facts: SyncFacts): StatusLabel[] {
  const behind: StatusLabel = { label: "Updates available", tone: "attention" };
  if (facts.lastSyncStatus === "in_progress") return [{ label: "Syncing", tone: "info" }];
  if (facts.lastSyncStatus === "failed") {
    const failed: StatusLabel = { label: "Sync failed", tone: "failure" };
    return facts.hasUpdates === true ? [failed, behind] : [failed];
  }
  if (facts.hasUpdates === true) return [behind];
  const synced = facts.lastSyncStatus === "success" || Boolean(facts.lastSyncedAt);
  if (synced && facts.hasUpdates === false) return [{ label: "Up to date", tone: "success" }];
  if (synced) return [{ label: "Synced", tone: "neutral" }];
  return [{ label: "Not synced", tone: "neutral" }];
}

/** The most pressing of a project's sync labels. */
export function syncStateLabel(facts: SyncFacts): StatusLabel {
  return syncStateLabels(facts)[0] as StatusLabel;
}

/** The end of "Opened as the Stratum app, because …" for each reason a
 * promotion records (see AppAuthorReason). Never the viewer's "your": the
 * person reading may not be the one who promoted it. */
const APP_AUTHOR_REASON_WORDS: Record<AppAuthorReason, string | undefined> = {
  // The deployment cannot open pull requests as people, so there was no choice.
  not_configured: undefined,
  not_connected: "the promoter had not connected a GitHub account",
  connection_expired: "the promoter's GitHub connection had expired",
  refresh_in_progress: "the promoter's GitHub connection was being renewed at that moment",
  unavailable: "the promoter's GitHub connection could not be read at that moment",
  github_refused: "GitHub would not open it under the promoter's account",
};

/** Who a promoted pull request was opened as, as recorded on the change. */
export interface PullRequestOpener {
  githubPrOpenedAs?: "user" | "app" | undefined;
  githubPrAuthor?: string | undefined;
  githubPrOpenedAsAppBecause?: AppAuthorReason | undefined;
}

/**
 * The change page's line on who a promoted pull request was opened as (SI-50):
 * "Opened as @handle." or "Opened as the Stratum app, because …". Undefined
 * when nothing was recorded, as for a change promoted before it was.
 */
export function pullRequestOpenerText(opener: PullRequestOpener): string | undefined {
  if (opener.githubPrOpenedAs === "user") {
    return opener.githubPrAuthor !== undefined
      ? `Opened as @${opener.githubPrAuthor}.`
      : "Opened under the promoter's GitHub account.";
  }
  if (opener.githubPrOpenedAs === "app") {
    const reason =
      opener.githubPrOpenedAsAppBecause !== undefined
        ? APP_AUTHOR_REASON_WORDS[opener.githubPrOpenedAsAppBecause]
        : undefined;
    return reason !== undefined
      ? `Opened as the Stratum app, because ${reason}.`
      : "Opened as the Stratum app.";
  }
  return undefined;
}
