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
}

/**
 * Where a synced project stands with its upstream. A sync in progress wins,
 * then a failure, then upstream commits waiting, then up to date.
 */
export function syncStateLabel(facts: SyncFacts): StatusLabel {
  if (facts.lastSyncStatus === "in_progress") return { label: "Syncing", tone: "info" };
  if (facts.lastSyncStatus === "failed") return { label: "Sync failed", tone: "failure" };
  if (facts.hasUpdates === true) return { label: "Updates available", tone: "attention" };
  if (facts.lastSyncStatus === "success") return { label: "Up to date", tone: "success" };
  return { label: "Not synced", tone: "neutral" };
}
