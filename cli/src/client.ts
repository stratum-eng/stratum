/**
 * Typed client for the Stratum REST API. Method-per-endpoint, mirroring the
 * Worker's routes — when a route changes shape, the corresponding method and
 * its test change with it.
 */

interface ApiErrorBody {
  error?: string;
  message?: string;
  reasons?: string[];
  code?: string;
}

export interface ProjectRef {
  namespace: string;
  slug: string;
}

/**
 * Parse "ns/slug" or "@ns/slug" into a project reference. Exactly two
 * non-empty segments — extra segments are rejected rather than silently
 * dropped, so a command can never operate on a different project than named.
 */
export function parseProjectRef(ref: string): ProjectRef {
  const segments = ref.split("/");
  const [nsRaw, slug] = segments;
  if (segments.length !== 2 || !nsRaw || nsRaw === "@" || !slug) {
    throw new Error(`Invalid project reference '${ref}' — expected namespace/slug`);
  }
  return { namespace: nsRaw.startsWith("@") ? nsRaw : `@${nsRaw}`, slug };
}

export interface ProjectSummary {
  id: string;
  name: string;
  namespace: string;
  slug: string;
  path?: string;
  remote?: string;
  visibility?: string;
  createdAt?: string;
}

export interface Change {
  id: string;
  project: string;
  workspace: string;
  status: string;
  evalScore?: number;
  evalPassed?: boolean;
  evalReason?: string;
  baseSha?: string;
  createdAt: string;
  mergedAt?: string;
}

export interface EvalRun {
  id: string;
  evaluatorType: string;
  score: number;
  passed: boolean;
  reason: string;
}

export interface PolicyCheckResult {
  valid: boolean;
  errors: Array<{ line: number; column: number; message: string }>;
  evaluators: string[];
}

export interface Issue {
  id: string;
  project: string;
  number: number;
  title: string;
  body?: string;
  status: "open" | "closed";
  linkedChangeId?: string;
  createdAt: string;
}

export interface ActivityEvent {
  id: string;
  type: string;
  actorType: string;
  actorId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

// Change creation can still run the full evaluation suite synchronously on a
// server with no evaluation queue bound, so the deadline must comfortably
// exceed a slow LLM + sandbox run.
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * A credential that can be presented and, if the server rejects it, renewed.
 * A bare string is an API key: presented as-is, never renewable.
 */
export interface ClientCredential {
  token(): Promise<string>;
  refresh(): Promise<string | null>;
}

function asCredential(auth: string | ClientCredential): ClientCredential {
  if (typeof auth !== "string") return auth;
  return { token: async () => auth, refresh: async () => null };
}

/** The server's refusal when a credential may not delete the account (SI-435). */
export const ACCOUNT_DELETE_NEEDS_SESSION = "ACCOUNT_DELETE_NEEDS_SESSION";

/** A read token's refusal on any write, account deletion included. */
const TOKEN_SCOPE_INSUFFICIENT = "TOKEN_SCOPE_INSUFFICIENT";

/** An API error that kept its status code (and the server's error code, if any), so callers can act on it. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class StratumClient {
  private readonly credential: ClientCredential;

  constructor(
    private host: string,
    auth: string | ClientCredential,
    private opts: { timeoutMs?: number } = {},
  ) {
    this.credential = asCredential(auth);
  }

  /**
   * One retry, and only on a 401 that a refresh could plausibly fix: an access
   * token can expire mid-session (they last an hour), and re-running the whole
   * command is not something a user should have to do for that.
   */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.credential.token();
    try {
      return await this.send<T>(method, path, token, body);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err;
      // A refresh that fails for its own reason — the network is down, the host
      // is unreachable — must surface that reason. Reporting it as the original
      // 401 sends the user to re-authenticate over a problem login cannot fix.
      const renewed = await this.credential.refresh().catch((refreshErr: unknown) => {
        throw refreshErr instanceof Error ? refreshErr : err;
      });
      if (renewed === null) throw err;
      return this.send<T>(method, path, renewed, body);
    }
  }

  private async send<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
    const url = `${this.host.replace(/\/$/, "")}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Stratum API request timed out")),
      this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    // The timer stays armed through body parsing — the signal propagates into
    // response.json(), so a server that stalls mid-body can't hang the request
    // past the deadline.
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        let code: string | undefined;
        try {
          const err = (await response.json()) as ApiErrorBody;
          message = err.error ?? err.message ?? message;
          code = typeof err.code === "string" ? err.code : undefined;
          if (err.reasons && err.reasons.length > 0) {
            message += `\n  - ${err.reasons.join("\n  - ")}`;
          }
        } catch {
          message = response.statusText || message;
        }
        throw new ApiError(message, response.status, code);
      }

      // The error path above is already defensive; the success path was not.
      // A 200 with an empty body (a delete) or an HTML body (a proxy, a captive
      // portal) otherwise surfaces as a raw `Unexpected token '<'`.
      const text = await response.text();
      if (text === "") return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new ApiError(
          `${url} returned a non-JSON body (HTTP ${response.status})`,
          response.status,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Projects ────────────────────────────────────────────────────────────

  async createProject(name: string, opts?: { org?: string; visibility?: string }) {
    return this.request<ProjectSummary & { commit: string }>("POST", "/api/projects", {
      name,
      ...(opts?.org ? { org: opts.org } : {}),
      ...(opts?.visibility ? { visibility: opts.visibility } : {}),
    });
  }

  async listProjects() {
    return this.request<{ projects: ProjectSummary[] }>("GET", "/api/projects");
  }

  async getProject(ref: ProjectRef) {
    return this.request<ProjectSummary>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}`,
    );
  }

  async deleteProject(ref: ProjectRef, confirm: string) {
    return this.request<{ status: string; jobId: string }>(
      "DELETE",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}`,
      { confirm },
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
    return this.request<{ events: ActivityEvent[] }>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/activity`,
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
    return this.request<{ workspaces: Array<{ name: string; createdAt: string; path: string }> }>(
      "GET",
      `/api/workspaces/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/workspaces`,
    );
  }

  async deleteWorkspace(name: string, projectId: string) {
    return this.request<{ deleted: boolean }>(
      "DELETE",
      `/api/workspaces/${encodeURIComponent(name)}?projectId=${encodeURIComponent(projectId)}`,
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
      mode?: Record<string, string>;
    } = {},
  ) {
    return this.request<{
      workspace: string;
      commit: string;
      filesChanged: string[];
      deleted?: string[];
      renamed?: Record<string, string>;
      modes?: Record<string, string>;
      landed?: {
        tree: string;
        paths: Array<{
          path: string;
          change: "added" | "modified" | "deleted" | "unchanged";
          oid?: string;
          mode?: string;
        }>;
      };
    }>("POST", `/api/workspaces/${encodeURIComponent(workspace)}/commit`, {
      files,
      ...edits,
      message,
      projectId,
    });
  }

  // ── Changes ─────────────────────────────────────────────────────────────

  /**
   * Open a change. On a server with an evaluation queue the response carries
   * the change in status `evaluating` and no `eval`: the verdict arrives later,
   * and {@link waitForEvaluation} is how a caller gets it. An older server, or
   * one with no queue bound, still returns the verdict inline.
   */
  async createChange(
    projectName: string,
    workspace: string,
    text: { title?: string; description?: string } = {},
  ) {
    return this.request<{
      change: Change;
      eval?: { score: number; passed: boolean; reason: string };
      evalRuns?: EvalRun[];
    }>("POST", `/api/projects/${encodeURIComponent(projectName)}/changes`, {
      workspace,
      ...(text.title !== undefined ? { title: text.title } : {}),
      ...(text.description !== undefined ? { description: text.description } : {}),
    });
  }

  /**
   * Poll a change until it leaves `evaluating`, then return it with its
   * evaluator evidence. Throws when `timeoutMs` passes first — the change is
   * still evaluating, which is not the same as failing, so it is never
   * reported as a verdict.
   */
  async waitForEvaluation(
    id: string,
    opts: {
      timeoutMs?: number;
      intervalMs?: number;
      sleep?: (ms: number) => Promise<void>;
      now?: () => number;
    } = {},
  ) {
    const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
    const intervalMs = opts.intervalMs ?? 3_000;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const now = opts.now ?? Date.now;
    const deadline = now() + timeoutMs;
    while (true) {
      const result = await this.getChange(id);
      if (result.change.status !== "evaluating") return result;
      if (now() >= deadline) {
        throw new Error(
          `Change ${id} is still evaluating after ${Math.round(timeoutMs / 1000)}s; check it later with \`stratum change show ${id}\``,
        );
      }
      await sleep(intervalMs);
    }
  }

  /**
   * List a project's changes. A `namespace/slug` reference goes out as two
   * path segments: sent as one encoded segment, the server's project route
   * answered it, reading the slug as `changes` (Stratum issue #8). A legacy
   * project name with no namespace keeps the one-segment form.
   */
  async listChanges(projectName: string, status?: string) {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    const path = projectName.includes("/")
      ? (() => {
          const ref = parseProjectRef(projectName);
          return `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}`;
        })()
      : `/api/projects/${encodeURIComponent(projectName)}`;
    return this.request<{ changes: Change[] }>("GET", `${path}/changes${query}`);
  }

  async getChange(id: string) {
    return this.request<{
      change: Change;
      evalRuns: EvalRun[];
      costs: Array<{ kind: string; total: number; estimated: boolean }>;
    }>("GET", `/api/changes/${encodeURIComponent(id)}`);
  }

  async mergeChange(id: string, opts?: { force?: boolean; strategy?: "merge" | "squash" }) {
    const params = new URLSearchParams();
    if (opts?.force) params.set("force", "true");
    if (opts?.strategy) params.set("strategy", opts.strategy);
    const serialized = params.toString();
    const query = serialized ? `?${serialized}` : "";
    return this.request<{
      merged: boolean;
      commit?: string;
      postMerge?: { status: string; reason?: string };
    }>("POST", `/api/changes/${encodeURIComponent(id)}/merge${query}`);
  }

  async rejectChange(id: string) {
    return this.request<{ rejected: boolean }>(
      "POST",
      `/api/changes/${encodeURIComponent(id)}/reject`,
    );
  }

  async reviewChange(id: string, verdict: "approve" | "request_changes", comment?: string) {
    try {
      return await this.request<{ review: { verdict: string }; changeStatus: string }>(
        "POST",
        `/api/changes/${encodeURIComponent(id)}/reviews`,
        { verdict, ...(comment ? { comment } : {}) },
      );
    } catch (err) {
      // Approvals are made by a signed-in human in the browser; the CLI's
      // OAuth grant or API key can request changes but not approve. Point the
      // user at the page instead of surfacing a bare 403.
      if (err instanceof ApiError && err.code === "SESSION_REQUIRED") {
        const url = `${this.host.replace(/\/$/, "")}/changes/${encodeURIComponent(id)}`;
        throw new ApiError(
          `Approvals are made in the browser, not from the CLI. Open ${url} and approve there.`,
          err.status,
          err.code,
        );
      }
      throw err;
    }
  }

  // ── Issues ──────────────────────────────────────────────────────────────

  async createIssue(ref: ProjectRef, title: string, body?: string, linkedChangeId?: string) {
    return this.request<{ issue: Issue }>(
      "POST",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/issues`,
      { title, ...(body ? { body } : {}), ...(linkedChangeId ? { linkedChangeId } : {}) },
    );
  }

  /** Check policy text with the merge gates' rules, before committing it (SI-229). */
  async checkPolicy(ref: ProjectRef, content: string) {
    return this.request<PolicyCheckResult>(
      "POST",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/policy/check`,
      { content },
    );
  }

  async listIssues(ref: ProjectRef, status?: "open" | "closed") {
    const query = status ? `?status=${status}` : "";
    return this.request<{ issues: Issue[] }>(
      "GET",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/issues${query}`,
    );
  }

  async updateIssue(
    ref: ProjectRef,
    number: number,
    updates: { status?: "open" | "closed"; title?: string; body?: string },
  ) {
    return this.request<{ issue: Issue }>(
      "PATCH",
      `/api/projects/${encodeURIComponent(ref.namespace)}/${encodeURIComponent(ref.slug)}/issues/${number}`,
      updates,
    );
  }

  // ── Agents & account ────────────────────────────────────────────────────

  async createAgent(name: string, model?: string) {
    return this.request<{ agent: { id: string; name: string }; token: string }>(
      "POST",
      "/api/agents",
      { name, ...(model ? { model } : {}) },
    );
  }

  async me() {
    return this.request<{ id: string; email: string }>("GET", "/api/users/me");
  }

  /**
   * Deletes the account. The server takes this only from a browser session or
   * a token created in the browser with permission to delete the account
   * (SI-435); for any other credential the error says where to confirm it in
   * the browser instead.
   */
  async deleteAccount(confirm: string) {
    try {
      return await this.request<{ status: string; jobId: string }>("DELETE", "/api/users/me", {
        confirm,
      });
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === ACCOUNT_DELETE_NEEDS_SESSION || err.code === TOKEN_SCOPE_INSUFFICIENT)
      ) {
        const link = `${this.host.replace(/\/$/, "")}/settings#danger`;
        throw new ApiError(
          `This token can't delete your account. Confirm the deletion in your browser instead: ${link}`,
          err.status,
          err.code,
        );
      }
      throw err;
    }
  }
}
