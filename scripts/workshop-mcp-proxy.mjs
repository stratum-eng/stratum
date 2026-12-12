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
import { pipeline } from "node:stream/promises";

/**
 * Credential shapes no agent request may carry to Stratum: an agent that read a
 * secret from its machine (the Claude token is in its environment) could
 * otherwise post it in an issue or a comment. Kept equal to
 * CREDENTIAL_PATTERN in scripts/workshop.mjs (a test checks); this file is
 * copied alone to the relay's folder, so it can't import it.
 */
export const RELAY_CREDENTIAL_PATTERN =
  /(sk-ant-[A-Za-z0-9_-]{8,}|stratum_(?:user|agent|scim)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/=-]{20,})/;

/**
 * Tools whose arguments become text other people can read (an issue, a comment,
 * a change's description). Every tool call is checked for credential shapes;
 * these are the ones where a miss would be published.
 */
export const TEXT_TOOLS = [
  "stratum_create_issue",
  "stratum_update_issue",
  "stratum_comment_issue",
  "stratum_comment_change",
  "stratum_create_change",
  "stratum_update_change",
];

/**
 * The part of a tool call's arguments checked for credentials: all of it,
 * except a commit's file contents, where test fixtures look like tokens and
 * Stratum's secret scan gate checks every commit before it can leave.
 */
function checkedArguments(name, args) {
  if (name !== "stratum_commit" || typeof args !== "object" || args === null) return args;
  const { files: _files, patch: _patch, ...rest } = args;
  return rest;
}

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
export const PROJECT_DEFAULT = "@stratum/stratum";

/** "@stratum/stratum" and "stratum/stratum" name the same project. */
function sameProject(value, project) {
  const bare = (name) =>
    String(name ?? "")
      .trim()
      .replace(/^@/, "")
      .toLowerCase();
  return bare(value) === bare(project);
}

/**
 * Request headers passed upstream, each with the only shape it may take.
 * Everything else (cookies, auth) is dropped, and so is a value of the wrong
 * shape or one that carries something like a credential: these headers reach
 * Stratum's logs, so they mustn't become a way to carry text out.
 */
export const REQUEST_HEADER_FORMATS = {
  accept: /^[A-Za-z0-9*/+.,;= -]{1,200}$/,
  "content-type": /^[A-Za-z0-9/+.;= -]{1,200}$/,
  "mcp-session-id": /^[A-Za-z0-9._:-]{1,128}$/,
  "mcp-protocol-version": /^\d{4}-\d{2}-\d{2}$/,
  "last-event-id": /^[A-Za-z0-9._:-]{1,128}$/,
};
export const FORWARDED_REQUEST_HEADERS = Object.keys(REQUEST_HEADER_FORMATS);
/** Response headers passed back. */
export const FORWARDED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"];

const READ_TOOLS = [
  "stratum_whoami",
  "stratum_get_project",
  "stratum_list_files",
  "stratum_get_file",
  "stratum_list_branches",
  "stratum_get_sync_status",
  "stratum_get_usage",
  "stratum_get_change",
  "stratum_list_changes",
  "stratum_list_checks",
  "stratum_get_issue",
];

/**
 * Tools that name one issue by `number`. The relay lets them through only for
 * the issues the workflow's intake listed (open issues from the project's owner
 * or their agents, and today's scoreboard), so an issue anyone else opened never
 * reaches an agent. Listing issues and reading issue comments, which hold
 * anyone's words, aren't allowed at all; the foreman reads the intake file.
 */
export const ISSUE_TOOLS = ["stratum_get_issue", "stratum_update_issue", "stratum_comment_issue"];

/** The issue numbers from RELAY_ISSUES ("1,2,3"); anything else in it is ignored. */
export function parseIssueList(value) {
  return new Set(
    String(value ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => /^[1-9][0-9]{0,8}$/.test(part))
      .map(Number),
  );
}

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
 * checked message by message; a body that isn't JSON is refused whole. An
 * issue tool is refused for an issue not in `issues`.
 */
export function refusedTools(body, allowed, issues = new Set(), project = PROJECT_DEFAULT) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return ["(unreadable request)"];
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const refused = [];
  for (const message of messages) {
    if (message?.method !== "tools/call") {
      // Anything else (initialize, a list, a notification, a reply) reaches
      // Stratum's logs too, so it carries no credential either.
      if (carriesCredential(JSON.stringify(message ?? null))) {
        refused.push("a message with something shaped like a credential");
      }
      continue;
    }
    const name = String(message?.params?.name ?? "");
    if (!allowed.includes(name)) {
      refused.push(name || "(no name)");
      continue;
    }
    const args = message?.params?.arguments ?? {};
    // Only this project: another public project's issues are anyone's words.
    if (args.project !== undefined && !sameProject(args.project, project)) {
      refused.push(`${name} on another project`);
      continue;
    }
    if (carriesCredential(JSON.stringify(checkedArguments(name, args)))) {
      refused.push(`${name} with something shaped like a credential`);
      continue;
    }
    if (ISSUE_TOOLS.includes(name)) {
      const number = Number(message?.params?.arguments?.number);
      if (!issues.has(number)) refused.push(`${name} on an issue outside this run's list`);
    }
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
    if (typeof value !== "string" || !REQUEST_HEADER_FORMATS[name].test(value)) continue;
    if (carriesCredential(value)) continue;
    headers[name] = value;
  }
  headers.authorization = `Bearer ${token}`;
  return headers;
}

async function readToken(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/**
 * The Stratum MCP endpoint the token is sent to: https only, with no user name,
 * password, query or fragment, as scripts/release-stratum.ts checks STRATUM_URL.
 */
export function checkUpstream(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("STRATUM_MCP_URL is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("STRATUM_MCP_URL must be an https:// URL");
  if (url.username || url.password)
    throw new Error("STRATUM_MCP_URL must not contain a user name or password");
  if (url.search || url.hash) throw new Error("STRATUM_MCP_URL must not have a query or fragment");
  return url.href;
}

/** Start the relay. Returns the server once it listens. */
export async function startRelay({
  token,
  profile,
  upstream = UPSTREAM_DEFAULT,
  port = 0,
  fetchImpl = fetch,
  issues = new Set(),
}) {
  if (!token) throw new Error("no Stratum token on stdin");
  checkUpstream(upstream);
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
        const refused = refusedTools(body.toString("utf8"), allowed, issues);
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
      // Redirects are not followed: the token goes to `upstream` and nowhere else.
      const response = await fetchImpl(upstream, {
        method: req.method,
        redirect: "manual",
        headers: upstreamHeaders(req.headers, token),
        ...(body ? { body } : {}),
      });
      if (response.status >= 300 && response.status < 400) {
        res
          .writeHead(502, { "content-type": "text/plain" })
          .end("Stratum answered with a redirect.\n");
        return;
      }
      const headers = {};
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = response.headers.get(name);
        if (value) headers[name] = value;
      }
      res.writeHead(response.status, headers);
      if (response.body) {
        // Awaited, so an error partway through the body ends this response
        // instead of crashing the relay for the rest of the job.
        await pipeline(Readable.fromWeb(response.body), res).catch((error) => {
          process.stderr.write(
            `relay stream error: ${error instanceof Error ? error.name : "unknown"}\n`,
          );
          res.destroy();
        });
      } else res.end();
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
    issues: parseIssueList(process.env.RELAY_ISSUES),
  });
  const address = server.address();
  process.stdout.write(`ready ${typeof address === "object" && address ? address.port : ""}\n`);
}
