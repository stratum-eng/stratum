# Server-Timing and slow-request logs

Every response from the Worker's `fetch` handler carries a `Server-Timing` header (SI-453)
that splits the request's time into a few kinds, and a request that takes over one second
writes one log line with the same figures. The code is `src/utils/server-timing.ts`; it is
wired up in the default export's `fetch` in `src/index.ts`.

## The header

```
Server-Timing: d1;dur=12.4, artifacts;dur=0, github;dur=88, render;dur=3.1, total;dur=110.6
```

Each entry is a name and a duration in milliseconds, with at most one decimal. Nothing else
goes in: no descriptions, no SQL, no URLs, no ids, since the header is public.

| Name | What it measures |
|------|------------------|
| `d1` | Time with at least one D1 call in flight: a statement's `first`, `all`, `run` or `raw`, a `batch`, an `exec`, including statements on a `withSession` session. |
| `artifacts` | Time with at least one Artifacts call in flight: `ARTIFACTS.get`, `create`, `delete`, `import`, `list`, the calls on the repo handles `get` returns (`readFile`, `readTree`, `log`, `listRefs`, `createToken`, `fork`, ...), and git over HTTP to `*.artifacts.cloudflare.net`. |
| `github` | Time with at least one `fetch` to `api.github.com` or `github.com` in flight. |
| `render` | Time spent in `c.html(...)`: rendering a JSX page to HTML, async components included. |
| `total` | The whole request, from the `fetch` handler starting to the response being ready. |

A response with a status of **400 or more carries `total` alone**. A refusal and a "not
found" often answer the same 404 for a resource that is hidden and one that does not exist;
`total` is the latency the caller measures anyway, while the breakdown would say which code
path ran. Successful responses and redirects carry every name.

A response that already has a `Server-Timing` header (one proxied from upstream, for example)
keeps it unchanged; ours is not added or merged. WebSocket upgrades (status 101) are left
untouched.

### Reading it in the browser

In Chrome or Edge devtools, open **Network**, pick a request and open its **Timing** tab: the
entries are listed under "Server Timing". Firefox shows them in the request's **Timings**
panel. Only same-origin pages can read the header from JavaScript
(`performance.getEntriesByType("navigation")[0].serverTiming`); we send no
`Timing-Allow-Origin`, so other sites cannot.

From a terminal: `curl -sI https://<host>/health | grep -i server-timing`.

## The slow-request log line

A request whose `total` is over 1000 ms writes one `warn` line, `Slow request`, through the
usual logger (`createLogger({ component: "server-timing" })`):

| Field | Meaning |
|-------|---------|
| `route` | The matched route pattern, such as `/:namespace/:slug/blob/*`, or `*` when no route matched. Never the raw path. |
| `method` | The HTTP method. |
| `status` | The response status. |
| `total_ms` | As `total` above. |
| `d1_ms`, `artifacts_ms`, `github_ms`, `render_ms` | As the header's kinds, for every status. |
| `d1_queries` | D1 statements the request ran; a batch counts each statement in it. |

No raw path, query string, user id or token goes in it. In Workers Logs, search for
`"Slow request"` and group by `route`.

## How it works

`withServerTiming` makes one accumulator per request, keyed by the request's `Request`
object.

- **D1 and Artifacts** are wrapped per request, the same way `meteredEnv` wraps Artifacts for
  the operation counts: `timedEnv` copies `env` and puts a Proxy over `DB` and `ARTIFACTS`
  that closes over this request's accumulator. A `batch` is handed the real statements, since
  D1 reads their internals. So inside a request `c.env.DB` is not the binding object itself:
  a test that checks "called with `env.DB`" compares `untimed(arg)` with it.
- **Global `fetch`** cannot be wrapped per request without racing other requests in the same
  isolate, so `installFetchTiming` wraps it once at startup. The wrapper finds the request it
  runs for through Hono's `contextStorage()`, which the app already registers for the authz
  helpers: `tryGetContext()` returns the Hono context (an `AsyncLocalStorage` under the hood,
  which `src/` may not import directly), and its `c.req.raw` is the key to the accumulator. It
  times calls to the GitHub and Artifacts hosts; outside a request (scheduled jobs, queues)
  there is no context and the call goes straight through.
- **MCP tool calls** are dispatched to a second Hono app with its own context store
  (`mcp/dispatch.ts`); `shareServerTiming` links each sub-request to the `/mcp` request's
  accumulator, so their fetches count there.
- **Render** is timed by `serverTimingMiddleware`, registered first, which wraps `c.html` for
  the request and, once every other middleware is done, records the route pattern for the log
  line.

Timing never adds an await: a wrapped call returns the promise the binding returned and only
hangs a settle callback on it.

## Caveats

- **The clock.** Durations come from `performance.now()`. In Workers it, like `Date.now()`,
  only advances across I/O, so CPU-only work between two I/O calls reads as zero. `render` is
  therefore mostly the time async components spend waiting, and a pure-compute page renders
  in "0 ms". `total` still includes every I/O wait.
- **Kinds overlap.** An async component that awaits D1 counts in both `render` and `d1`, and
  D1 running alongside a GitHub call counts in both. Each kind is busy time (parallel calls of
  one kind are not added twice), so no kind exceeds `total`, but the kinds need not add up to
  it.
- **Streaming bodies.** A call is timed until its promise settles: for a `fetch` that is when
  the response headers arrive, so a git pack streamed back through `routes/git-http.ts` counts
  only up to its headers. Reading a blob's bytes after `readBlob` returns is not counted.
- **Other isolates.** Work done in a Durable Object, a Workflow or a queue consumer the request
  hands off to runs on its own `env` and is not counted; only the RPC call's own wait (if it
  is a timed kind) is.
- **Work after the response.** Calls started in `ctx.waitUntil` that finish after the
  response is ready are not in the header.
- **Render covers `c.html` only.** A page rendered to a string some other way and sent with
  `c.body` is not counted as `render`.
