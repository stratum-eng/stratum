import type { ProjectEntry, WorkspaceEntry } from "../types";
import { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { err, ok, type Result } from "../utils/result";
import { artifactsRepoNameFromRemote } from "./git-ops";
import { WORKSPACE_PREFIX, workspaceEntryKey } from "./workspace-key";

const PROJECT_PREFIX = "project:";

// KV get-per-key fan-out must stay well under the Workers ~1000-subrequest cap.
// An unbounded `Promise.all(keys.map(get))` throws once an instance passes ~1000
// projects/workspaces, taking the whole write path down; bound it to a pool.
const KV_FANOUT_LIMIT = 25;

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Every KV key name under a prefix, following the `list` cursor to exhaustion.
 * KV `list` returns at most one page (~1000 keys); without the loop a namespace
 * or project with more entries would silently drop everything past the first
 * page. Callers then map over the full key set with a bounded fan-out.
 */
async function listAllKeyNames(kv: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await kv.list(cursor ? { prefix, cursor } : { prefix });
    for (const key of page.keys) names.push(key.name);
    if (page.list_complete) break;
    cursor = page.cursor;
    if (!cursor) break;
  }
  return names;
}

function parseEntry<T>(raw: string, key: string, logger: Logger): Result<T, AppError> {
  try {
    const parsed = JSON.parse(raw) as T;
    return ok(parsed);
  } catch (error) {
    logger.error(
      `Failed to parse KV entry for key "${key}"`,
      error instanceof Error ? error : undefined,
    );
    // S5 (#130): the key embeds tenant identifiers (project id, workspace
    // name). Keep it in the log/context above, NOT in the message — route
    // handlers have echoed storage-error messages to callers, and a corrupt
    // entry must not confirm another tenant's resource exists.
    return err(new AppError("Failed to parse stored entry", "PARSE_ERROR", 500, { key }));
  }
}

// Helper to generate storage key from namespace and slug
function projectKey(namespace: string, slug: string): string {
  return `${PROJECT_PREFIX}${namespace}:${slug}`;
}

/**
 * Index from a project's id to where its record is stored, so an id lookup reads
 * two keys instead of listing every project (SI-254). `project-id:` doesn't start
 * with `project:`, so listing projects never sees these keys.
 */
export const PROJECT_ID_INDEX_PREFIX = "project-id:";

export function projectIdIndexKey(projectId: string): string {
  return `${PROJECT_ID_INDEX_PREFIX}${projectId}`;
}

interface ProjectIdIndexEntry {
  namespace: string;
  slug: string;
}

function readIdIndex(raw: string | null): ProjectIdIndexEntry | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ProjectIdIndexEntry> | null;
    if (typeof value?.namespace === "string" && typeof value.slug === "string") {
      return { namespace: value.namespace, slug: value.slug };
    }
  } catch {
    // A corrupt entry reads as a miss: the scan below finds the project and rewrites it.
  }
  return null;
}

async function writeIdIndex(kv: KVNamespace, entry: ProjectEntry, logger: Logger): Promise<void> {
  try {
    await kv.put(
      projectIdIndexKey(entry.id),
      JSON.stringify({ namespace: entry.namespace, slug: entry.slug }),
    );
  } catch (error) {
    // The index only saves a scan; a lookup that misses it scans and writes it again.
    logger.warn("Failed to write the project id index", {
      id: entry.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Legacy key format for backward compatibility during migration
function legacyProjectKey(name: string): string {
  return `${PROJECT_PREFIX}${name}`;
}

function workspaceKey(projectId: string, name: string): string {
  return workspaceEntryKey(projectId, name);
}

// Get project by namespace and slug (new namespace-aware API)
export async function getProjectByPath(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  const key = projectKey(namespace, slug);
  logger.debug("Fetching project by path", { namespace, slug, key });
  const raw = await kv.get(key);
  if (!raw) {
    return err(
      new AppError(`Project '${namespace}/${slug}' not found`, "NOT_FOUND", 404, {
        resource: "project",
        namespace,
        slug,
      }),
    );
  }
  return parseEntry<ProjectEntry>(raw, key, logger);
}

/**
 * Resolve a project by flexible reference:
 * 1. "namespace/slug" (with or without the leading @) → namespaced key
 * 2. legacy "project:<name>" key (pre-namespace entries)
 * 3. scan fallback matching name or slug — namespaced projects are stored
 *    only under namespace:slug keys, but the change/review APIs and stored
 *    Change rows reference projects by bare name.
 */
export async function getProject(
  kv: KVNamespace,
  name: string,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  logger.debug("Resolving project reference", { name });

  if (name.includes("/")) {
    const [nsRaw, slug] = name.split("/", 2);
    if (nsRaw && slug) {
      const namespace = nsRaw.startsWith("@") ? nsRaw : `@${nsRaw}`;
      const byPath = await getProjectByPath(kv, namespace, slug, logger);
      if (byPath.success) return byPath;
    }
  }

  const raw = await kv.get(legacyProjectKey(name));
  if (raw) {
    return parseEntry<ProjectEntry>(raw, legacyProjectKey(name), logger);
  }

  const allResult = await listProjects(kv, logger);
  if (allResult.success) {
    const match = allResult.data.find((project) => project.name === name || project.slug === name);
    if (match) {
      logger.debug("Project resolved via scan fallback", { name, id: match.id });
      return ok(match);
    }
  }

  return err(
    new AppError(`Project '${name}' not found`, "NOT_FOUND", 404, { resource: "project", name }),
  );
}

/**
 * Resolve a project by its stable id. Reads the `project-id:` index first and
 * trusts it only when the record it points at still carries this id (a deleted
 * project's path may hold a newer project). On a miss it scans every project,
 * as it did before the index, and writes the index for next time, so projects
 * written before the index need no backfill. Returns NOT_FOUND when absent.
 */
export async function getProjectById(
  kv: KVNamespace,
  projectId: string,
  logger: Logger,
): Promise<Result<ProjectEntry, AppError>> {
  logger.debug("Resolving project by id", { projectId });
  // A failed index read is a miss: the scan below still answers, as it did
  // before the index existed.
  const indexed = readIdIndex(await kv.get(projectIdIndexKey(projectId)).catch(() => null));
  if (indexed) {
    const byPath = await getProjectByPath(kv, indexed.namespace, indexed.slug, logger);
    if (byPath.success && byPath.data.id === projectId) return byPath;
  }

  const allResult = await listProjects(kv, logger);
  if (!allResult.success) return allResult;

  const match = allResult.data.find((project) => project.id === projectId);
  if (match) {
    await writeIdIndex(kv, match, logger);
    return ok(match);
  }

  return err(
    new AppError(`Project '${projectId}' not found`, "NOT_FOUND", 404, {
      resource: "project",
      projectId,
    }),
  );
}

// Set project using new namespace-aware key
export async function setProject(
  kv: KVNamespace,
  entry: ProjectEntry,
  logger: Logger,
): Promise<Result<void, AppError>> {
  logger.debug("Setting project", {
    id: entry.id,
    namespace: entry.namespace,
    slug: entry.slug,
    name: entry.name,
  });
  try {
    // Use new namespace:slug key format
    const key = projectKey(entry.namespace, entry.slug);
    await kv.put(key, JSON.stringify(entry));
    await writeIdIndex(kv, entry, logger);
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to set project", error instanceof Error ? error : undefined, {
      id: entry.id,
      namespace: entry.namespace,
      slug: entry.slug,
    });
    return err(
      new AppError(
        `Failed to set project '${entry.namespace}/${entry.slug}'`,
        "STORAGE_ERROR",
        500,
        { id: entry.id, namespace: entry.namespace, slug: entry.slug },
      ),
    );
  }
}

// Delete project by namespace and slug
export async function deleteProject(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  logger.debug("Deleting project", { namespace, slug });
  try {
    await kv.delete(projectKey(namespace, slug));
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to delete project", error instanceof Error ? error : undefined, {
      namespace,
      slug,
    });
    return err(
      new AppError(`Failed to delete project '${namespace}/${slug}'`, "STORAGE_ERROR", 500, {
        namespace,
        slug,
      }),
    );
  }
}

// Legacy delete for migration purposes
export async function deleteProjectLegacy(
  kv: KVNamespace,
  name: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  logger.debug("Deleting project (legacy)", { name });
  try {
    await kv.delete(legacyProjectKey(name));
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to delete project (legacy)", error instanceof Error ? error : undefined, {
      name,
    });
    return err(new AppError(`Failed to delete project '${name}'`, "STORAGE_ERROR", 500, { name }));
  }
}

// List all projects (for admin/migration)
export async function listProjects(
  kv: KVNamespace,
  logger: Logger,
): Promise<Result<ProjectEntry[], AppError>> {
  logger.debug("Listing all projects");
  try {
    // Loop the list cursor to exhaustion so callers (getProjectById → authz,
    // account deletion) never miss a project past the first ~1000-key page.
    const keyNames = await listAllKeyNames(kv, PROJECT_PREFIX);
    const entries = await mapBounded(keyNames, KV_FANOUT_LIMIT, async (name) => {
      const raw = await kv.get(name);
      if (!raw) return null;
      const parsed = parseEntry<ProjectEntry>(raw, name, logger);
      return parsed.success ? parsed.data : null;
    });
    return ok(entries.filter((e): e is ProjectEntry => e !== null));
  } catch (error) {
    logger.error("Failed to list projects", error instanceof Error ? error : undefined);
    return err(new AppError("Failed to list projects", "STORAGE_ERROR", 500));
  }
}

/**
 * Whether KV holds any project under `namespace`. A single-key list rather than
 * `listProjectsByNamespace`, because availability checks only need a yes/no.
 */
export async function namespaceHasProjects(
  kv: KVNamespace,
  namespace: string,
  logger: Logger,
): Promise<Result<boolean, AppError>> {
  try {
    const page = await kv.list({ prefix: `${PROJECT_PREFIX}${namespace}:`, limit: 1 });
    return ok(page.keys.length > 0);
  } catch (error) {
    logger.error(
      "Failed to check a namespace for projects",
      error instanceof Error ? error : undefined,
      { namespace },
    );
    return err(new AppError("Failed to list projects", "STORAGE_ERROR", 500, { namespace }));
  }
}

// List projects by namespace (for user/org dashboard)
export async function listProjectsByNamespace(
  kv: KVNamespace,
  namespace: string,
  logger: Logger,
): Promise<Result<ProjectEntry[], AppError>> {
  logger.debug("Listing projects by namespace", { namespace });
  try {
    // Loop the cursor so a namespace with >1 page of projects isn't truncated.
    const keyNames = await listAllKeyNames(kv, `${PROJECT_PREFIX}${namespace}:`);
    const entries = await mapBounded(keyNames, KV_FANOUT_LIMIT, async (name) => {
      const raw = await kv.get(name);
      if (!raw) return null;
      const parsed = parseEntry<ProjectEntry>(raw, name, logger);
      return parsed.success ? parsed.data : null;
    });
    return ok(entries.filter((e): e is ProjectEntry => e !== null));
  } catch (error) {
    logger.error(
      "Failed to list projects by namespace",
      error instanceof Error ? error : undefined,
      { namespace },
    );
    return err(new AppError("Failed to list projects", "STORAGE_ERROR", 500, { namespace }));
  }
}

/**
 * Up to `want` projects in a namespace that pass `keep`, reading no more
 * entries than it needs: key names are listed a page at a time, and each page
 * is read only up to the number of projects still wanted (SI-353). `complete`
 * is false when the namespace may hold more projects that pass `keep`. The
 * projects come in key (slug) order, not by date.
 */
export async function scanProjectsByNamespace(
  kv: KVNamespace,
  namespace: string,
  logger: Logger,
  opts: { want: number; keep?: (project: ProjectEntry) => boolean },
): Promise<Result<{ projects: ProjectEntry[]; complete: boolean }, AppError>> {
  const keep = opts.keep ?? (() => true);
  const want = Math.max(0, Math.floor(opts.want));
  const prefix = `${PROJECT_PREFIX}${namespace}:`;
  try {
    const projects: ProjectEntry[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = await kv.list(cursor ? { prefix, cursor } : { prefix });
      let names = page.keys.map((key) => key.name);
      while (names.length > 0) {
        const room = want - projects.length;
        if (room <= 0) return ok({ projects, complete: false });
        const batch = names.slice(0, room);
        names = names.slice(room);
        const entries = await mapBounded(batch, KV_FANOUT_LIMIT, async (name) => {
          const raw = await kv.get(name);
          if (!raw) return null;
          const parsed = parseEntry<ProjectEntry>(raw, name, logger);
          return parsed.success ? parsed.data : null;
        });
        for (const entry of entries) if (entry && keep(entry)) projects.push(entry);
      }
      if (page.list_complete || !page.cursor) return ok({ projects, complete: true });
      // A full count with more keys still to list: there may be more.
      if (projects.length >= want) return ok({ projects, complete: false });
      cursor = page.cursor;
    }
  } catch (error) {
    logger.error(
      "Failed to scan projects by namespace",
      error instanceof Error ? error : undefined,
      { namespace },
    );
    return err(new AppError("Failed to list projects", "STORAGE_ERROR", 500, { namespace }));
  }
}

// Check if a project exists in a namespace
export async function projectExists(
  kv: KVNamespace,
  namespace: string,
  slug: string,
  logger: Logger,
): Promise<Result<boolean, AppError>> {
  logger.debug("Checking project existence", { namespace, slug });
  try {
    const result = await getProjectByPath(kv, namespace, slug, logger);
    return ok(result.success);
  } catch {
    return ok(false);
  }
}

/**
 * Resolve a project by its canonical id. Projects are keyed in KV by
 * namespace/slug, not id, so this scans — acceptable on the handlers that only
 * hold a project id (workspace commit/delete), which already do far more
 * expensive work (a repo clone). See the identity-in-KV note in REMAINING_WORK.
 */
// Workspace functions (namespaced by project ID)
export async function getWorkspace(
  kv: KVNamespace,
  projectId: string,
  name: string,
  logger: Logger,
): Promise<Result<WorkspaceEntry, AppError>> {
  logger.debug("Fetching workspace", { projectId, name });
  const raw = await kv.get(workspaceKey(projectId, name));
  if (!raw) {
    // S5 (#130): the project id stays in context (for logs), not the message —
    // handlers surface error messages, and unauthorized-vs-missing must stay
    // indistinguishable across tenants.
    return err(
      new AppError(`Workspace '${name}' not found`, "NOT_FOUND", 404, {
        resource: "workspace",
        projectId,
        name,
      }),
    );
  }
  return parseEntry<WorkspaceEntry>(raw, workspaceKey(projectId, name), logger);
}

export async function setWorkspace(
  kv: KVNamespace,
  projectId: string,
  entry: WorkspaceEntry,
  logger: Logger,
): Promise<Result<void, AppError>> {
  logger.debug("Setting workspace", { projectId, name: entry.name });
  // S6 (#130): validate the remote at WRITE time, not just where it is read.
  // Everything downstream (freshRepoToken, the git proxy, workspace delete)
  // trusts a stored remote enough to mint an Artifacts credential against it,
  // so a corrupted/injected entry must never be persisted in the first place.
  if (!artifactsRepoNameFromRemote(entry.remote)) {
    logger.error("Refusing to store workspace with a non-Artifacts remote", undefined, {
      projectId,
      name: entry.name,
      remote: entry.remote,
    });
    return err(
      new AppError(
        `Workspace '${entry.name}' remote is not a valid Artifacts remote`,
        "INVALID_REMOTE",
        500,
        { projectId, name: entry.name },
      ),
    );
  }
  try {
    await kv.put(workspaceKey(projectId, entry.name), JSON.stringify(entry));
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to set workspace", error instanceof Error ? error : undefined, {
      projectId,
      name: entry.name,
    });
    return err(
      new AppError(`Failed to set workspace '${entry.name}'`, "STORAGE_ERROR", 500, {
        projectId,
        name: entry.name,
      }),
    );
  }
}

export async function deleteWorkspace(
  kv: KVNamespace,
  projectId: string,
  name: string,
  logger: Logger,
): Promise<Result<void, AppError>> {
  logger.debug("Deleting workspace", { projectId, name });
  try {
    await kv.delete(workspaceKey(projectId, name));
    return ok(undefined);
  } catch (error) {
    logger.error("Failed to delete workspace", error instanceof Error ? error : undefined, {
      projectId,
      name,
    });
    return err(
      new AppError(`Failed to delete workspace '${name}'`, "STORAGE_ERROR", 500, {
        projectId,
        name,
      }),
    );
  }
}

export async function listWorkspaces(
  kv: KVNamespace,
  projectId: string,
  logger: Logger,
): Promise<Result<WorkspaceEntry[], AppError>> {
  logger.debug("Listing workspaces", { projectId });
  try {
    // Loop the cursor so a project with >1 page of workspaces isn't truncated.
    const keyNames = await listAllKeyNames(kv, `${WORKSPACE_PREFIX}${projectId}:`);
    const entries = await mapBounded(keyNames, KV_FANOUT_LIMIT, async (name) => {
      const raw = await kv.get(name);
      if (!raw) return null;
      const parsed = parseEntry<WorkspaceEntry>(raw, name, logger);
      return parsed.success ? parsed.data : null;
    });
    return ok(entries.filter((e): e is WorkspaceEntry => e !== null));
  } catch (error) {
    logger.error("Failed to list workspaces", error instanceof Error ? error : undefined, {
      projectId,
    });
    return err(new AppError("Failed to list workspaces", "STORAGE_ERROR", 500, { projectId }));
  }
}
