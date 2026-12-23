/**
 * The Stratum API surface the MCP tools call.
 *
 * Every tool call is handed to a dispatcher that runs the SAME Hono routers
 * in-process, with the REST API's own paths, payloads and error mapping. The
 * point of routing through the real handlers is that MCP callers get exactly
 * the REST API's behaviour, including its authorization checks, its evaluation
 * gates and its refusals, rather than a parallel implementation that has to be
 * kept in agreement with it.
 *
 * There is no request timeout here. A dispatched request never leaves the
 * isolate, so there is no socket to hang: the bound is
 * the Worker's own wall-clock limit, and an AbortController racing it would
 * only turn a clean platform error into a confusing one. `stratum_create_change`
 * is the long pole where no evaluation queue is bound — it then runs the whole
 * evaluation suite synchronously — and it is precisely the call we do NOT want
 * to cut short at an arbitrary deadline. With the queue bound it returns as
 * soon as the run is enqueued (#412).
 */

import type { DeployedBuild } from "../deployed-build";
import { GITHUB_APP_SETUP_PATH } from "../github/app-setup-refusal";

interface ApiErrorBody {
  error?: string;
  message?: string;
  reasons?: string[];
  setupUrl?: unknown;
}

export interface ProjectRef {
  namespace: string;
  slug: string;
}

/**
 * A tool argument was malformed in a way the JSON Schema could not express.
 *
 * Its own type so `tools.ts` can label it as an ARGUMENT failure rather than an
 * API failure. The distinction is the whole point of the two message prefixes:
 * a model that reads "Stratum API error" for a malformed project reference
 * retries the same reference, where "Invalid arguments" tells it to fix the
 * value it sent.
 */
export class InvalidArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidArgumentError";
  }
}

/**
 * Parse "ns/slug" or "@ns/slug" into a project reference. Exactly two
 * non-empty segments — extra segments are rejected rather than silently
 * dropped, so a tool can never operate on a different project than named.
 */
export function parseProjectRef(ref: string): ProjectRef {
  const segments = ref.split("/");
  const [nsRaw, slug] = segments;
  if (segments.length !== 2 || !nsRaw || nsRaw === "@" || !slug) {
    throw new InvalidArgumentError(`Invalid project reference '${ref}' — expected namespace/slug`);
  }
  return { namespace: nsRaw.startsWith("@") ? nsRaw : `@${nsRaw}`, slug };
}

/**
 * Runs one API request against the in-process routers.
 *
 * Supplied by `src/mcp/dispatch.ts`, which owns the middleware chain the
 * sub-request passes through.
 */
export type ApiDispatch = (request: Request) => Promise<Response>;

/** `/api/projects/{namespace}/{slug}`, each segment encoded. */
function projectPath(ref: ProjectRef): string {
  return `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}`;
}

/** `/api/projects/{namespace}/{slug}/issues`. */
function issuesPath(ref: ProjectRef): string {
  return `${projectPath(ref)}/issues`;
}

/** `/api/orgs/{slug}`, encoded. Accepts the slug with or without its `@`. */
function orgPath(org: string): string {
  return `/api/orgs/${encodeURIComponent(org.startsWith("@") ? org.slice(1) : org)}`;
}

export class StratumClient {
  /**
   * @param origin  Absolute origin the sub-request URLs are built on. Taken
   *   from the inbound MCP request so a self-hosted instance addresses itself,
   *   never a hard-coded host.
   * @param authorization  The verbatim `Authorization` header of the inbound
   *   MCP request, replayed on every sub-request. The credential is therefore
   *   re-resolved by the real auth middleware for each call, so a token revoked
   *   mid-session stops working on the very next tool call rather than at the
   *   end of the connection.
   */
  constructor(
    private origin: string,
    private authorization: string,
    private dispatch: ApiDispatch,
  ) {}

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: this.authorization };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const response = await this.dispatch(
      new Request(`${this.origin}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );

    if (!response.ok) {
      // The API's error shapes, surfaced as the tool's error text. `reasons` is
      // what a blocked merge returns — the gate verdicts — and losing it would
      // reduce "these three evaluators failed" to "409".
      let message = `HTTP ${response.status}`;
      try {
        const err = (await response.json()) as ApiErrorBody;
        message = err.error ?? err.message ?? message;
        if (err.reasons && err.reasons.length > 0) {
          message += `\n  - ${err.reasons.join("\n  - ")}`;
        }
        // The page that fixes a GitHub App refusal (SI-271), as an address the
        // agent can hand its person. Only the one fixed path is passed on.
        if (err.setupUrl === GITHUB_APP_SETUP_PATH) {
          message += `\n  Set up the GitHub App: ${this.origin}${GITHUB_APP_SETUP_PATH}`;
        }
      } catch {
        message = response.statusText || message;
      }
      throw new Error(message);
    }

    return (await response.json()) as T;
  }

  // ── Projects ────────────────────────────────────────────────────────────

  async listProjects(namespace?: string) {
    // An empty namespace is sent too, so the API answers it with no projects
    // rather than the client dropping the filter and listing everything.
    const query = namespace !== undefined ? `?namespace=${encodeURIComponent(namespace)}` : "";
    return this.request<{ projects: unknown[] }>("GET", `/api/projects${query}`);
  }

  async getProject(ref: ProjectRef) {
    return this.request<unknown>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}`,
    );
  }

  async listFiles(ref: ProjectRef) {
    return this.request<{ files: string[] }>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/files`,
    );
  }

  async getFileContent(ref: ProjectRef, path: string) {
    return this.request<{ kind: string; value?: string }>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/content?path=${encodeURIComponent(path)}`,
    );
  }

  async getActivity(ref: ProjectRef) {
    return this.request<{ events: unknown[] }>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/activity`,
    );
  }

  async listBranches(ref: ProjectRef) {
    return this.request<unknown>("GET", `${projectPath(ref)}/branches`);
  }

  /**
   * Create a project in the caller's namespace, or in `org`'s when given.
   * `POST /api/projects` decides who may create where; nothing is checked here.
   */
  async createProject(opts: {
    name: string;
    org?: string;
    visibility?: "private" | "public";
    seed?: boolean;
  }) {
    return this.request<unknown>("POST", "/api/projects", {
      name: opts.name,
      ...(opts.org !== undefined ? { org: opts.org } : {}),
      ...(opts.visibility !== undefined ? { visibility: opts.visibility } : {}),
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    });
  }

  async importProject(
    ref: ProjectRef,
    opts: { url: string; branch?: string; depth?: number; visibility?: "private" | "public" },
  ) {
    return this.request<unknown>("POST", `${projectPath(ref)}/import`, {
      url: opts.url,
      ...(opts.branch !== undefined ? { branch: opts.branch } : {}),
      ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
      ...(opts.visibility !== undefined ? { visibility: opts.visibility } : {}),
    });
  }

  async getImportStatus(ref: ProjectRef) {
    return this.request<unknown>("GET", `${projectPath(ref)}/import/status`);
  }

  async getSyncStatus(ref: ProjectRef) {
    return this.request<unknown>("GET", `${projectPath(ref)}/sync/status`);
  }

  /**
   * Sent with an empty JSON body on purpose: the sync route answers a request
   * WITHOUT a JSON content type as a browser form, with a redirect, which the
   * dispatcher would surface as an opaque non-2xx.
   */
  async syncProject(ref: ProjectRef) {
    return this.request<unknown>("POST", `${projectPath(ref)}/sync`, {});
  }

  // ── Organizations ───────────────────────────────────────────────────────

  async createOrg(name: string, slug: string) {
    return this.request<unknown>("POST", "/api/orgs", { name, slug });
  }

  async listOrgs() {
    return this.request<{ orgs: unknown[] }>("GET", "/api/orgs");
  }

  async getOrg(org: string) {
    return this.request<unknown>("GET", orgPath(org));
  }

  /** Add a member by user id or by username (SI-240), or change their role. */
  async addOrgMember(
    org: string,
    who: string | { userId: string } | { username: string },
    role?: "member" | "admin",
  ) {
    const ref = typeof who === "string" ? { userId: who } : who;
    return this.request<unknown>("POST", `${orgPath(org)}/members`, {
      ...ref,
      ...(role !== undefined ? { role } : {}),
    });
  }

  /** Change an existing member's role (SI-247). */
  async setOrgMemberRole(org: string, userId: string, role: "member" | "admin") {
    return this.request<unknown>("PATCH", `${orgPath(org)}/members/${encodeURIComponent(userId)}`, {
      role,
    });
  }

  /** Set or change an org's default policy (SI-388). Org admins only; agents are refused. */
  async setOrgDefaultPolicy(org: string, content: string) {
    return this.request<unknown>("PUT", `${orgPath(org)}/default-policy`, { content });
  }

  /** Remove an org's default policy (SI-388). Org admins only; agents are refused. */
  async removeOrgDefaultPolicy(org: string) {
    return this.request<unknown>("DELETE", `${orgPath(org)}/default-policy`);
  }

  /** The credentials that can reach an org's projects (SI-439). Org admins only. */
  async listOrgCredentials(org: string) {
    return this.request<unknown>("GET", `${orgPath(org)}/credentials`);
  }

  /** Revoke one credential that reaches an org's projects (SI-439). Org admins only. */
  async revokeOrgCredential(
    org: string,
    kind: "api_token" | "agent" | "oauth_grant" | "legacy_key",
    id: string,
  ) {
    return this.request<unknown>(
      "DELETE",
      `${orgPath(org)}/credentials/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`,
    );
  }

  /** Invite a teammate by email or GitHub account (SI-239, SI-250). */
  async inviteOrgMember(
    org: string,
    invitee: { email: string } | { github: string },
    role?: "member" | "admin",
  ) {
    return this.request<unknown>("POST", `${orgPath(org)}/invites`, {
      ...invitee,
      ...(role !== undefined ? { role } : {}),
    });
  }

  /** The open org invites addressed to this account's email (SI-246). */
  async listMyOrgInvites() {
    return this.request<unknown>("GET", "/api/me/org-invites");
  }

  /** Accept an org's invite to this account's email (SI-239). */
  async acceptOrgInvite(org: string) {
    return this.request<unknown>("POST", `${orgPath(org)}/invites/accept`, {});
  }

  /** Remove a member by user id or by username (SI-240). */
  async removeOrgMember(org: string, who: string | { userId: string } | { username: string }) {
    if (typeof who !== "string" && "username" in who) {
      const name = who.username.trim().replace(/^@/, "");
      return this.request<unknown>(
        "DELETE",
        `${orgPath(org)}/members/by-username/${encodeURIComponent(name)}`,
      );
    }
    const userId = typeof who === "string" ? who : who.userId;
    return this.request<unknown>("DELETE", `${orgPath(org)}/members/${encodeURIComponent(userId)}`);
  }

  async createTeam(
    org: string,
    team: { name: string; slug: string; permissions?: "read" | "write" | "admin" },
  ) {
    return this.request<unknown>("POST", `${orgPath(org)}/teams`, {
      name: team.name,
      slug: team.slug,
      ...(team.permissions !== undefined ? { permissions: team.permissions } : {}),
    });
  }

  async listTeams(org: string) {
    return this.request<{ teams: unknown[] }>("GET", `${orgPath(org)}/teams`);
  }

  async addTeamMember(org: string, teamId: string, userId: string) {
    return this.request<unknown>(
      "POST",
      `${orgPath(org)}/teams/${encodeURIComponent(teamId)}/members`,
      { userId },
    );
  }

  // ── Workspaces ──────────────────────────────────────────────────────────

  async createWorkspace(ref: ProjectRef, name?: string) {
    return this.request<{ workspace: string; remote: string; path: string }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/workspaces`,
      { ...(name ? { name } : {}) },
    );
  }

  async listWorkspaces(ref: ProjectRef) {
    return this.request<{ workspaces: unknown[] }>(
      "GET",
      `/api/workspaces/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/workspaces`,
    );
  }

  /**
   * Mint a short-lived git credential for one workspace (#408). The response
   * carries the secret; nothing on this path logs a successful result.
   */
  async workspaceRemote(ref: ProjectRef, workspace: string, expiresInMinutes?: number) {
    return this.request<{
      remote: string;
      username: string;
      token: string;
      expiresAt: string;
      credentialId: string;
    }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/workspaces/${encodeURIComponent(workspace)}/remote-credential`,
      expiresInMinutes !== undefined ? { expiresInMinutes } : {},
    );
  }

  async deleteWorkspace(ref: ProjectRef, workspace: string) {
    return this.request<{ deleted: boolean; alreadyDeleted?: boolean; workspace: string }>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/workspaces/${encodeURIComponent(workspace)}`,
    );
  }

  async updateWorkspace(ref: ProjectRef, workspace: string) {
    return this.request<{
      workspace: string;
      branch: string;
      status: "up_to_date" | "fast_forwarded" | "merged";
      previousHead?: string;
      head: string;
      projectTip: string;
      landed?: unknown;
      evaluations: unknown[];
    }>(
      "POST",
      `/api/workspaces/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/workspaces/${encodeURIComponent(workspace)}/update`,
    );
  }

  async commitToWorkspace(
    workspace: string,
    projectId: string,
    files: Record<string, string>,
    message: string,
    edits: {
      delete?: string[];
      rename?: Record<string, string>;
      patch?: Record<string, string>;
      mode?: Record<string, string>;
      diff?: string;
      base?: string;
      sha256?: string;
      upload?: string;
      parts?: number;
      ref?: string;
    } = {},
  ) {
    return this.request<{
      workspace: string;
      commit: string;
      filesChanged: string[];
      deleted?: string[];
      renamed?: Record<string, string>;
      patched?: string[];
      modes?: Record<string, string>;
      diff?: {
        added: string[];
        modified: string[];
        deleted: string[];
        renamed: Record<string, string>;
        modes: Record<string, string>;
      };
      bundle?: { ref: string; head: string; tip: string; commits: number; changed: string[] };
      landed?: {
        tree: string;
        paths: {
          path: string;
          change: "added" | "modified" | "deleted" | "unchanged";
          oid?: string;
          size?: number;
          mode?: string;
        }[];
      };
    }>("POST", `/api/workspaces/${encodeURIComponent(workspace)}/commit`, {
      files,
      ...edits,
      message,
      projectId,
    });
  }

  /** Send one part of a large diff or a git bundle (SI-138 part 2). */
  async commitPart(
    workspace: string,
    projectId: string,
    part: { upload?: string; kind: "diff" | "bundle"; part: number; data: string; sha256: string },
  ) {
    return this.request<{
      upload: string;
      kind: "diff" | "bundle";
      received: number[];
      bytes: number;
      expiresAt: string;
    }>("POST", `/api/workspaces/${encodeURIComponent(workspace)}/commit-parts`, {
      ...part,
      projectId,
    });
  }

  // ── Changes ─────────────────────────────────────────────────────────────

  async createChange(
    ref: ProjectRef,
    workspace: string,
    text: { title?: string; description?: string } = {},
  ) {
    return this.request<unknown>(
      "POST",
      // Two segments, like every project route (Stratum issue #8).
      `${projectPath(ref)}/changes`,
      {
        workspace,
        ...(text.title !== undefined ? { title: text.title } : {}),
        ...(text.description !== undefined ? { description: text.description } : {}),
      },
    );
  }

  async updateChange(id: string, text: { title?: string; description?: string }) {
    return this.request<unknown>("PATCH", `/api/changes/${encodeURIComponent(id)}`, {
      ...(text.title !== undefined ? { title: text.title } : {}),
      ...(text.description !== undefined ? { description: text.description } : {}),
    });
  }

  async listChanges(ref: ProjectRef, status?: string) {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    // `namespace/slug` as one encoded segment was answered by the project
    // route, which read the slug as `changes` (Stratum issue #8).
    return this.request<{ changes: unknown[] }>("GET", `${projectPath(ref)}/changes${query}`);
  }

  async getChange(id: string) {
    return this.request<unknown>("GET", `/api/changes/${encodeURIComponent(id)}`);
  }

  /** Other open changes that edit the same files (SI-59). */
  async getChangeOverlaps(id: string) {
    return this.request<{ changeId: string; overlaps: unknown[] }>(
      "GET",
      `/api/changes/${encodeURIComponent(id)}/overlaps`,
    );
  }

  /** The reviews and comments on a promoted change's pull request (SI-238). */
  async getPrFeedback(id: string) {
    return this.request<unknown>("GET", `/api/changes/${encodeURIComponent(id)}/pr-feedback`);
  }

  async mergeChange(id: string, opts?: { force?: boolean; strategy?: "merge" | "squash" }) {
    const params = new URLSearchParams();
    if (opts?.force) params.set("force", "true");
    if (opts?.strategy) params.set("strategy", opts.strategy);
    const serialized = params.toString();
    const query = serialized ? `?${serialized}` : "";
    return this.request<unknown>("POST", `/api/changes/${encodeURIComponent(id)}/merge${query}`);
  }

  async rejectChange(id: string) {
    return this.request<{ rejected: boolean }>(
      "POST",
      `/api/changes/${encodeURIComponent(id)}/reject`,
    );
  }

  async reviewChange(id: string, verdict: "approve" | "request_changes", comment?: string) {
    return this.request<unknown>("POST", `/api/changes/${encodeURIComponent(id)}/reviews`, {
      verdict,
      ...(comment ? { comment } : {}),
    });
  }

  /** Sent with an empty JSON body so the route answers in JSON, never with
   * the redirect it gives a browser form. */
  async evaluateChange(id: string, opts?: { rereview?: boolean }) {
    const query = opts?.rereview ? "?rereview=true" : "";
    return this.request<unknown>(
      "POST",
      `/api/changes/${encodeURIComponent(id)}/evaluate${query}`,
      {},
    );
  }

  async listChecks(id: string, opts?: { all?: boolean }) {
    const query = opts?.all ? "?all=true" : "";
    return this.request<unknown>("GET", `/api/changes/${encodeURIComponent(id)}/checks${query}`);
  }

  async rerunCheck(id: string, checkId: string) {
    return this.request<unknown>(
      "POST",
      `/api/changes/${encodeURIComponent(id)}/checks/${encodeURIComponent(checkId)}/rerun`,
      {},
    );
  }

  async promoteChange(id: string, opts: { title?: string; body?: string; draft?: boolean }) {
    return this.request<unknown>("POST", `/api/changes/${encodeURIComponent(id)}/github-pr`, {
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.draft !== undefined ? { draft: opts.draft } : {}),
    });
  }

  async commentOnChange(
    id: string,
    comment: {
      body: string;
      file?: string;
      line?: number;
      side?: "old" | "new";
      commitSha?: string;
      parentCommentId?: string;
    },
  ) {
    return this.request<unknown>(
      "POST",
      `/api/changes/${encodeURIComponent(id)}/comments`,
      comment,
    );
  }

  async markReviewFinding(
    id: string,
    findingKey: string,
    feedback: { verdict: "useful" | "wrong"; note?: string },
  ) {
    return this.request<unknown>(
      "POST",
      `/api/changes/${encodeURIComponent(id)}/review-findings/${encodeURIComponent(findingKey)}/feedback`,
      feedback,
    );
  }

  async listChangeComments(id: string) {
    return this.request<{ comments: unknown[] }>(
      "GET",
      `/api/changes/${encodeURIComponent(id)}/comments`,
    );
  }

  // ── Issues ──────────────────────────────────────────────────────────────

  async createIssue(
    ref: ProjectRef,
    title: string,
    opts: { body?: string; linkedChangeId?: string; labels?: string[] } = {},
  ) {
    return this.request<unknown>("POST", issuesPath(ref), {
      title,
      ...(opts.body ? { body: opts.body } : {}),
      ...(opts.linkedChangeId ? { linkedChangeId: opts.linkedChangeId } : {}),
      ...(opts.labels !== undefined ? { labels: opts.labels } : {}),
    });
  }

  async listIssues(
    ref: ProjectRef,
    filters: {
      status?: "open" | "closed";
      label?: string;
      assignee?: string;
      q?: string;
      limit?: number;
      offset?: number;
      fields?: "summary" | "full";
    } = {},
  ) {
    const params = new URLSearchParams();
    if (filters.status) params.set("status", filters.status);
    if (filters.label) params.set("label", filters.label);
    if (filters.assignee) params.set("assignee", filters.assignee);
    if (filters.q) params.set("q", filters.q);
    if (filters.limit !== undefined) params.set("limit", String(filters.limit));
    if (filters.offset !== undefined) params.set("offset", String(filters.offset));
    if (filters.fields) params.set("fields", filters.fields);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return this.request<{ issues: unknown[]; hasMore?: boolean; nextOffset?: number | null }>(
      "GET",
      `${issuesPath(ref)}${query}`,
    );
  }

  /** Check policy text with the gates' rules, before committing it (SI-229). */
  async checkPolicy(ref: ProjectRef, content: string) {
    return this.request<{
      valid: boolean;
      errors: Array<{ line: number; column: number; message: string }>;
      evaluators: string[];
      policySource?: "repository" | "org_default" | "none";
      policySourceLabel?: string;
    }>("POST", `${projectPath(ref)}/policy/check`, { content });
  }

  async getIssue(ref: ProjectRef, number: number) {
    return this.request<{ issue: { labels?: string[] } & Record<string, unknown> }>(
      "GET",
      `${issuesPath(ref)}/${number}`,
    );
  }

  async updateIssue(
    ref: ProjectRef,
    number: number,
    updates: {
      status?: "open" | "closed";
      title?: string;
      body?: string;
      labels?: string[];
      addLabels?: string[];
      removeLabels?: string[];
      ifUpdatedAt?: string;
    },
  ) {
    return this.request<unknown>("PATCH", `${issuesPath(ref)}/${number}`, updates);
  }

  async commentOnIssue(ref: ProjectRef, number: number, body: string) {
    return this.request<unknown>("POST", `${issuesPath(ref)}/${number}/comments`, { body });
  }

  async listIssueComments(
    ref: ProjectRef,
    number: number,
    page: { limit?: number; offset?: number } = {},
  ) {
    const params = new URLSearchParams();
    if (page.limit !== undefined) params.set("limit", String(page.limit));
    if (page.offset !== undefined) params.set("offset", String(page.offset));
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return this.request<{ comments: unknown[] }>(
      "GET",
      `${issuesPath(ref)}/${number}/comments${query}`,
    );
  }

  // ── Account ─────────────────────────────────────────────────────────────

  /** Who the credential acts as. A user credential gets its account; an OAuth
   * grant bound to an agent (#409) gets the agent and the owner it acts for. */
  async me() {
    return this.request<
      | { actingAs: "user"; id: string; email: string; username?: string; createdAt: string }
      | {
          actingAs: "agent";
          agent: { id: string; name: string };
          owner: { id: string; username: string };
        }
    >("GET", "/api/users/me");
  }

  /** What the server is running: release, commit and Worker Version (SI-81),
   * from the public liveness route. */
  async deployedBuild() {
    const body = await this.request<{ deployed?: DeployedBuild }>("GET", "/api/health/simple");
    return body.deployed ?? null;
  }

  /**
   * The caller's metered usage against their plan limits.
   *
   * Read-only by design and by surface: there is no billing WRITE anywhere on
   * this client, because an agent that can raise its own limit does not have
   * one (PRD §4c).
   */
  async getUsage() {
    return this.request<unknown>("GET", "/api/users/me/usage");
  }
}
