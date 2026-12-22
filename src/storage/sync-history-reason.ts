/**
 * The fixed reasons a sync history row may carry (SI-380). In a module of its
 * own so the queue consumer can narrow a message's reason without loading the
 * rest of the sync storage.
 */

/**
 * Why an automatic sync ran, when that is worth showing. Only these fixed
 * strings are ever stored in `sync_history.reason`.
 */
export const SYNC_HISTORY_REASONS = ["missed webhook"] as const;
export type SyncHistoryReason = (typeof SYNC_HISTORY_REASONS)[number];

/**
 * Narrows a value to a known sync history reason, or `undefined`. Anything
 * else (a queue message from elsewhere, a value written by a later release)
 * is dropped rather than stored or shown.
 *
 * @param value - The value to check
 * @returns The reason, or `undefined` when it is not one of {@link SYNC_HISTORY_REASONS}
 */
export function toSyncHistoryReason(value: unknown): SyncHistoryReason | undefined {
  return SYNC_HISTORY_REASONS.find((reason) => reason === value);
}
