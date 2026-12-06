/**
 * Words and colours for the states that aren't a change's: an issue's and a
 * synced project's. Same tones as the change badges (src/ui/change-status.ts,
 * DESIGN.md's status table), so a colour means one thing everywhere.
 */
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
