/**
 * A scripted GitHub for the app's user-to-server OAuth (#442), installed over
 * `globalThis.fetch`. It answers the five calls linking makes — the code
 * exchange, `GET /user`, `GET /user/installations`, `GET
 * /user/memberships/orgs`, and the token and grant revocations — from what a test
 * says a person can reach on GitHub at that moment, and records every request
 * so a test can assert on what was (and was not) asked.
 *
 * It behaves like GitHub where the difference matters: a `code` is single-use,
 * a bad one is answered `200` with an `error` field, a revoked token stops
 * working, and a long installation list is paged with a `Link` header.
 */

export const STUB_CLIENT_ID = "Iv1.stubclientid";
export const STUB_CLIENT_SECRET = "stub-client-secret-do-not-leak";

/** What GitHub would say about one person when their token asks. */
export interface GitHubPersona {
  /** The GitHub user id the token belongs to. */
  id: number;
  /** What `GET /user/installations` lists for them. */
  installations: Array<{
    id: number;
    account: { id: number; login: string; type: "User" | "Organization" | "Enterprise" };
  }>;
  /** Org login → the membership GitHub reports. A login not named here is a 404. */
  memberships?: Record<
    string,
    { state: "active" | "pending"; role: "admin" | "member"; organizationId: number }
  >;
}

export interface RecordedCall {
  method: string;
  url: string;
  authorization: string | null;
  body: string | null;
}

export interface GitHubStub {
  /** Every request made through `fetch` while the stub was installed. */
  calls: RecordedCall[];
  /** Every user token the stub has minted, in order. */
  tokens: string[];
  /**
   * Access tokens GitHub invalidated at the app's request: the one a token
   * revocation named, or every live one of the user a grant revocation named.
   */
  revoked: string[];
  /** The GitHub user ids whose whole authorization the app revoked (SI-443). */
  grantsRevoked: number[];
  /** When set, both revocation endpoints answer with this status instead. */
  revokeAnswer?: number;
  /** When set, both revocation endpoints wait for it before answering. */
  revokeGate?: Promise<void>;
  /**
   * When set, the next `GET /user` that GitHub would answer waits for it before
   * its answer arrives, and the gate is then used up (SI-451).
   */
  nextUserGate?: Promise<void>;
  /** API paths (prefix match) that answer with this status instead. */
  outages: Map<string, number>;
  /** When set, the code exchange answers with this instead of minting a token. */
  exchangeAnswer?: { status: number; body: string };
  /** Every refresh token the stub has issued, in order. Empty unless `expiring`. */
  refreshTokens: string[];
  /** When set, a refresh answers with this HTTP status instead of new tokens. */
  refreshOutage?: number;
  /** The person approves on GitHub: returns the `code` their redirect carries. */
  approve(persona: GitHubPersona): string;
  /** Requests whose URL path starts with `path`. */
  callsTo(path: string): RecordedCall[];
  /** Puts the real `fetch` back. */
  restore(): void;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * Replaces `globalThis.fetch` with the scripted GitHub.
 *
 * @param options - `pageSize` splits `GET /user/installations` into pages;
 *   `expiring` issues eight-hour tokens with a single-use refresh token, as an
 *   app with "Expire user authorization tokens" on does
 * @returns The stub's controls; call `restore()` when done
 */
export function stubGitHub(options: { pageSize?: number; expiring?: boolean } = {}): GitHubStub {
  const original = globalThis.fetch;
  const pageSize = options.pageSize ?? 100;
  const codes = new Map<string, GitHubPersona>();
  const live = new Map<string, GitHubPersona>();
  /** Refresh token → whose it is and the access token it was issued beside. */
  const refreshable = new Map<string, { persona: GitHubPersona; access: string }>();
  let minted = 0;

  function issue(persona: GitHubPersona): Response {
    const token = `ghu_STUBUSERTOKEN${stub.tokens.length + 1}x${persona.id}`;
    stub.tokens.push(token);
    live.set(token, persona);
    if (!options.expiring) return json({ access_token: token, token_type: "bearer", scope: "" });
    const refresh = `ghr_STUBREFRESHTOKEN${stub.refreshTokens.length + 1}x${persona.id}`;
    stub.refreshTokens.push(refresh);
    refreshable.set(refresh, { persona, access: token });
    return json({
      access_token: token,
      expires_in: 28800,
      refresh_token: refresh,
      refresh_token_expires_in: 15897600,
      token_type: "bearer",
      scope: "",
    });
  }

  const stub: GitHubStub = {
    calls: [],
    tokens: [],
    refreshTokens: [],
    revoked: [],
    grantsRevoked: [],
    outages: new Map(),
    approve(persona) {
      minted += 1;
      const code = `code${minted}x${persona.id}`;
      codes.set(code, persona);
      return code;
    },
    callsTo(path) {
      return stub.calls.filter((call) => new URL(call.url).pathname.startsWith(path));
    },
    restore() {
      globalThis.fetch = original;
    },
  };

  function exchange(body: string | null): Response {
    if (stub.exchangeAnswer) {
      return new Response(stub.exchangeAnswer.body, {
        status: stub.exchangeAnswer.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    const sent = JSON.parse(body ?? "{}") as Record<string, unknown>;
    if (sent.client_id !== STUB_CLIENT_ID || sent.client_secret !== STUB_CLIENT_SECRET) {
      return json({ error: "incorrect_client_credentials" });
    }
    if (sent.grant_type === "refresh_token") {
      if (stub.refreshOutage !== undefined) return json({ message: "outage" }, stub.refreshOutage);
      const held = typeof sent.refresh_token === "string" ? sent.refresh_token : "";
      const entry = refreshable.get(held);
      if (!entry) return json({ error: "bad_refresh_token" });
      // Single use, and the access token issued beside it dies with it.
      refreshable.delete(held);
      live.delete(entry.access);
      return issue(entry.persona);
    }
    const persona = typeof sent.code === "string" ? codes.get(sent.code) : undefined;
    if (!persona || typeof sent.code !== "string") return json({ error: "bad_verification_code" });
    codes.delete(sent.code);
    return issue(persona);
  }

  /** Invalidates one access token and the refresh token issued beside it. */
  function invalidate(access: string): void {
    live.delete(access);
    for (const [refresh, entry] of refreshable) {
      if (entry.access === access) refreshable.delete(refresh);
    }
    stub.revoked.push(access);
  }

  async function revocation(
    kind: "token" | "grant",
    authorization: string | null,
    body: string | null,
  ): Promise<Response> {
    if (stub.revokeGate) await stub.revokeGate;
    if (stub.revokeAnswer !== undefined) return json({ message: "x" }, stub.revokeAnswer);
    const expected = `Basic ${btoa(`${STUB_CLIENT_ID}:${STUB_CLIENT_SECRET}`)}`;
    if (authorization !== expected) return json({ message: "Bad credentials" }, 401);
    const sent = JSON.parse(body ?? "{}") as Record<string, unknown>;
    const persona = typeof sent.access_token === "string" ? live.get(sent.access_token) : undefined;
    // GitHub names the authorization by a valid access token of it; one it no
    // longer honours names nothing.
    if (!persona || typeof sent.access_token !== "string") {
      return json({ message: "Not Found" }, 404);
    }
    if (kind === "token") {
      invalidate(sent.access_token);
    } else {
      // Every token of this app for that user, refresh tokens included.
      for (const [access, owner] of [...live]) if (owner.id === persona.id) invalidate(access);
      for (const [refresh, entry] of refreshable) {
        if (entry.persona.id === persona.id) refreshable.delete(refresh);
      }
      stub.grantsRevoked.push(persona.id);
    }
    return new Response(null, { status: 204 });
  }

  function api(
    method: string,
    url: URL,
    authorization: string | null,
    body: string | null,
  ): Response | Promise<Response> {
    const revoke = /^\/applications\/([^/]+)\/(token|grant)$/.exec(url.pathname);
    if (method === "DELETE" && revoke) {
      return revocation(revoke[2] === "grant" ? "grant" : "token", authorization, body);
    }

    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const persona = live.get(token);
    if (!persona || method !== "GET") return json({ message: "Bad credentials" }, 401);

    for (const [prefix, status] of stub.outages) {
      if (url.pathname.startsWith(prefix)) return json({ message: "outage" }, status);
    }

    if (url.pathname === "/user") {
      const answer = json({ id: persona.id, login: `user${persona.id}` });
      const gate = stub.nextUserGate;
      if (!gate) return answer;
      stub.nextUserGate = undefined;
      return gate.then(() => answer);
    }

    if (url.pathname === "/user/installations") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const start = (page - 1) * pageSize;
      const slice = persona.installations.slice(start, start + pageSize);
      const more = start + pageSize < persona.installations.length;
      return json(
        {
          total_count: persona.installations.length,
          installations: slice.map((inst) => ({
            id: inst.id,
            app_id: 1,
            target_type: inst.account.type,
            account: inst.account,
          })),
        },
        200,
        more
          ? { Link: `<https://api.github.com/user/installations?page=${page + 1}>; rel="next"` }
          : {},
      );
    }

    // The list form only. The per-organization form needs the app to hold
    // "Members: read", which the deployment guide does not grant, so code
    // that calls it falls through to "unexpected" below and fails its test.
    if (url.pathname === "/user/memberships/orgs") {
      const wanted = url.searchParams.get("state");
      const all = Object.entries(persona.memberships ?? {})
        .filter(([, membership]) => wanted === null || membership.state === wanted)
        .map(([login, membership]) => ({
          state: membership.state,
          role: membership.role,
          organization: { id: membership.organizationId, login },
        }));
      const page = Number(url.searchParams.get("page") ?? "1");
      const start = (page - 1) * pageSize;
      const more = start + pageSize < all.length;
      return json(
        all.slice(start, start + pageSize),
        200,
        more
          ? { Link: `<https://api.github.com/user/memberships/orgs?page=${page + 1}>; rel="next"` }
          : {},
      );
    }

    return json({ message: "unexpected" }, 599);
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const authorization = request.headers.get("authorization");
    const body = method === "GET" || method === "HEAD" ? null : await request.text();
    stub.calls.push({ method, url: request.url, authorization, body });

    if (url.origin === "https://github.com" && url.pathname === "/login/oauth/access_token") {
      return method === "POST" ? exchange(body) : json({ message: "unexpected" }, 599);
    }
    if (url.origin === "https://api.github.com") return api(method, url, authorization, body);
    return json({ message: "unexpected" }, 599);
  }) as typeof fetch;

  return stub;
}
