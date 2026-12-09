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
export async function startRelay({ token, upstream = UPSTREAM_DEFAULT, port = 0, fetchImpl = fetch }) {
  if (!token) throw new Error("no Stratum token on stdin");
  const server = createServer(async (req, res) => {
    if (!isAllowedRequest(req.method, req.url)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Only /mcp is relayed.\n");
      return;
    }
    try {
      const body =
        req.method === "POST" ? Buffer.concat(await Array.fromAsync(req)) : undefined;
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
    upstream: process.env.STRATUM_MCP_URL || UPSTREAM_DEFAULT,
    port: Number(process.env.RELAY_PORT || 0),
  });
  const address = server.address();
  process.stdout.write(`ready ${typeof address === "object" && address ? address.port : ""}\n`);
}
