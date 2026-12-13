/** Prefix of every workspace entry's KV key. */
export const WORKSPACE_PREFIX = "workspace:";

/**
 * The KV key of a workspace's entry, `workspace:<project id>:<name>`. Kept in
 * a module of its own so code that only needs the key (the deletion mark,
 * SI-147) doesn't pull in the KV storage layer.
 */
export function workspaceEntryKey(projectId: string, name: string): string {
  return `${WORKSPACE_PREFIX}${projectId}:${name}`;
}
