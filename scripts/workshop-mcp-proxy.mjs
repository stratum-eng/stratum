/**
 * A local relay to Stratum's MCP endpoint for the workshop's agent jobs
 * (.github/workflows/workshop.yml), so the agent never holds the Stratum token.
 *
 * The agent runs Claude Code with a shell, and anything it reads (an issue, a
 * pull request, a comment) could try to talk it into printing a credential. So
 * the token isn't in the agent's environment or in any file. The workflow
 * starts this relay first, writes the token to its stdin, and starts it without
 * the token in its environment:
 *
 *   printf '%s' "$STRATUM_API_TOKEN" | env -u STRATUM_API_TOKEN node scripts/workshop-mcp-proxy.mjs &
 *
 * The relay keeps the token in memory, listens on 127.0.0.1 only, and forwards
 * the MCP endpoint and nothing else, adding the Authorization header. The agent's
 * MCP config points at the relay with no credential. What the agent can do
 * through it is exactly what its Stratum tools can do; what it can't do is take
 * the token somewhere else and use it after the run.
 *
 * Prints `ready <port>` on stdout once it is listening.
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";

/**
 * Credential shapes no agent request may carry to Stratum: an agent that read a
 * secret from its machine (the Claude token is in its environment) could
 * otherwise post it in an issue comment or a commit. Kept equal to
 * CREDENTIAL_PATTERN in scripts/workshop.mjs (a test checks); this file is
 * copied alone to the relay's folder, so it can't import it.
 */
export const RELAY_CREDENTIAL_PATTERN =
  /(sk-ant-[A-Za-z0-9_-]{8,}|stratum_(?:user|agent|scim)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/=-]{20,})/;

/**
 * Does this request body carry something shaped like a credential? Checked as
 * sent and, when it is JSON, as decoded: a letter written as a JSON escape
 * reaches Stratum as the letter, so the token arrives whole.
 */
export function carriesCredential(text) {
  if (RELAY_CREDENTIAL_PATTERN.test(text)) return true;
  try {
    return RELAY_CREDENTIAL_PATTERN.test(JSON.stringify(JSON.parse(text)));
  } catch {
    return false;
  }
}

export const UPSTREAM_DEFAULT = "https://app.usestratum.dev/mcp";

/** Request headers passed upstream. Everything else (cookies, auth) is dropped. */
export const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
];
/** Response headers passed back. */
export const FORWARDED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"];

const READ_TOOLS = [
  "stratum_whoami",
  "stratum_get_project",
  "stratum_list_files",
  "stratum_get_file",
  "stratum_list_branches",
  "stratum_get_activity",
  "stratum_get_sync_status",
  "stratum_get_usage",
  "stratum_get_change",
  "stratum_list_changes",
  "stratum_list_change_comments",
  "stratum_list_checks",
  "stratum_list_issues",
  "stratum_get_issue",
  "stratum_list_issue_comments",
];

/**
 * The Stratum tools each role may call through the relay. The agent has a
 * shell and could call the relay directly, so this list, not Claude Code's
 * tool settings, is what limits it. No role may merge, review, reject, or touch
 * organizations, teams or projects.
 */
export const RELAY_PROFILES = {
  foreman: [
    ...READ_TOOLS,
    "stratum_sync_project",
    "stratum_create_issue",
    "stratum_update_issue",
    "stratum_comment_issue",
    "stratum_comment_change",
  ],
  builder: [
    ...READ_TOOLS,
    "stratum_sync_project",
    "stratum_create_workspace",
    "stratum_workspace_remote",
    "stratum_commit",
    "stratum_create_change",
    "stratum_update_change",
    "stratum_evaluate_change",
    "stratum_promote_change",
    "stratum_rerun_check",
    "stratum_comment_change",
    "stratum_update_issue",
    "stratum_comment_issue",
  ],
  reviewer: [...READ_TOOLS, "stratum_comment_change"],
};

/**
 * The tools a JSON-RPC body calls that the profile doesn't allow. A batch is
 * checked message by message; a body that isn't JSON is refused whole.
 */
export function refusedTools(body, allowed) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return ["(unreadable request)"];
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const refused = [];
  for (const message of messages) {
    if (message?.method !== "tools/call") continue;
    const name = String(message?.params?.name ?? "");
    if (!allowed.includes(name)) refused.push(name || "(no name)");
  }
  return refused;
}

/** Whether the relay forwards this request: the MCP path and its methods only. */
export function isAllowedRequest(method, url) {
  const path = String(url ?? "").split("?")[0];
  return path === "/mcp" && ["POST", "GET", "DELETE"].includes(method);
}

/** The upstream request headers: the allowed ones, plus the token. */
export function upstreamHeaders(incoming, token) {
  const headers = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming[name];
    if (typeof value === "string") headers[name] = value;
  }
  headers.authorization = `Bearer ${token}`;
  return headers;
}

async function readToken(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/** Start the relay. Returns the server once it listens. */
export async function startRelay({
  token,
  profile,
  upstream = UPSTREAM_DEFAULT,
  port = 0,
  fetchImpl = fetch,
}) {
  if (!token) throw new Error("no Stratum token on stdin");
  const allowed = RELAY_PROFILES[profile];
  if (!allowed) throw new Error(`unknown relay profile "${profile}"`);
  const server = createServer(async (req, res) => {
    if (!isAllowedRequest(req.method, req.url)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Only /mcp is relayed.\n");
      return;
    }
    try {
      const body = req.method === "POST" ? Buffer.concat(await Array.fromAsync(req)) : undefined;
      if (body) {
        if (carriesCredential(body.toString("utf8"))) {
          res.writeHead(403, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32002,
                message: "Refused: the request contains something shaped like a credential.",
              },
            }),
          );
          return;
        }
        const refused = refusedTools(body.toString("utf8"), allowed);
        if (refused.length > 0) {
          res.writeHead(403, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32001,
                message: `Not allowed for this workshop role: ${refused.join(", ")}`,
              },
            }),
          );
          return;
        }
      }
      const response = await fetchImpl(upstream, {
        method: req.method,
        headers: upstreamHeaders(req.headers, token),
        ...(body ? { body } : {}),
      });
      const headers = {};
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = response.headers.get(name);
        if (value) headers[name] = value;
      }
      res.writeHead(response.status, headers);
      if (response.body) Readable.fromWeb(response.body).pipe(res);
      else res.end();
    } catch (error) {
      // Never echo anything that could carry the token.
      res.writeHead(502, { "content-type": "text/plain" }).end("Stratum could not be reached.\n");
      process.stderr.write(`relay error: ${error instanceof Error ? error.name : "unknown"}\n`);
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const token = await readToken(process.stdin);
  const server = await startRelay({
    token,
    profile: process.env.RELAY_PROFILE,
    upstream: process.env.STRATUM_MCP_URL || UPSTREAM_DEFAULT,
    port: Number(process.env.RELAY_PORT || 0),
  });
  const address = server.address();
  process.stdout.write(`ready ${typeof address === "object" && address ? address.port : ""}\n`);
}
