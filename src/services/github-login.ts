/**
 * Resolve a GitHub login to GitHub's numeric user id (SI-250), through
 * GitHub's public users API, so an invite can name the account by the id that
 * survives a rename. Only the login is sent, and only after it has been
 * checked against GitHub's own login rules, so nothing a caller types can
 * change which host or path is asked.
 */

/** GitHub logins: 1 to 39 letters, digits or single hyphens, not starting or ending with one. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** How long to wait on GitHub before calling it unavailable. */
const LOOKUP_TIMEOUT_MS = 5_000;

export function isGithubLogin(value: string): boolean {
  return GITHUB_LOGIN.test(value);
}

/** A login as people type it: an optional leading `@`, spaces trimmed. */
export function normalizeGithubLogin(value: string): string {
  return value.trim().replace(/^@/, "");
}

export type GithubLoginLookup =
  | { found: true; id: string; login: string }
  | { found: false; reason: "invalid" | "not_found" | "not_a_user" | "unavailable" };

export async function resolveGithubLogin(
  login: string,
  fetcher: typeof fetch = fetch,
): Promise<GithubLoginLookup> {
  if (!isGithubLogin(login)) return { found: false, reason: "invalid" };
  let response: Response;
  try {
    response = await fetcher(`https://api.github.com/users/${encodeURIComponent(login)}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Stratum",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
  } catch {
    return { found: false, reason: "unavailable" };
  }
  if (response.status === 404) return { found: false, reason: "not_found" };
  if (!response.ok) return { found: false, reason: "unavailable" };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { found: false, reason: "unavailable" };
  }
  const { id, login: canonical, type } = (body ?? {}) as Record<string, unknown>;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return { found: false, reason: "unavailable" };
  }
  // An organization or a bot can't sign in, so an invite to one admits no one.
  if (type !== "User") return { found: false, reason: "not_a_user" };
  return {
    found: true,
    id: String(id),
    login: typeof canonical === "string" && isGithubLogin(canonical) ? canonical : login,
  };
}
