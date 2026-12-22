/**
 * SI-410: `docs/api/openapi.yml` is edited by hand next to route changes, so
 * nothing stopped a new route shipping undocumented or a removed one staying
 * in the spec. This file compares the spec with the routes the application
 * actually serves, read from the real app's route table (with every mounted
 * sub-router under its prefix), not from grepping source.
 *
 * Two failures, both by method and path:
 * - a route on a documented surface that the spec does not list, unless it is
 *   in {@link NOT_DOCUMENTED} with a reason;
 * - a spec path or method the application does not serve.
 *
 * The documented surfaces are the ones the spec's own description says it
 * covers: every `/api/*` route, the `/health` check, the MCP endpoint and the
 * OAuth server and discovery documents in front of it, and SCIM. The spec also
 * documents the admin API, the GitHub webhook receiver and the signed CI,
 * deploy and agent-review callbacks, so none of those is excluded: an
 * undocumented one fails like any other route.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

// The worker entry exports only `{ fetch, scheduled, queue }`, not the Hono
// instance (named exports of a Workers entry module are entrypoint
// candidates), so, as in token-binding-routes.test.ts, the route table is read
// by recording every Hono instance as it is constructed and picking out the
// root app. Behaviour is the real class's, untouched.
// Handlers registered with `app.all` are recorded too: the route table gives
// them the method `ALL`, as it does middleware (`app.use`), so without this a
// real endpoint registered with `app.all` would look like middleware.
// `basePath()` returns an instance that Hono builds from its own base class
// (`new Hono(...)` inside hono-base, not `new this.constructor`), so it never
// runs this constructor: its `all`, and the `basePath` of that instance, are
// wrapped as it is returned. Its routes still land in the parent's table,
// which the clone shares.
const honoInstances = vi.hoisted((): Hono[] => []);
const allHandlers = vi.hoisted(() => new Set<unknown>());
vi.mock("hono", async (importActual) => {
  const actual = await importActual<typeof import("hono")>();
  type Recordable = { all: unknown; basePath: unknown };
  const record = <T extends object>(app: T): T => {
    const target = app as unknown as Recordable;
    const all = target.all as (...a: unknown[]) => unknown;
    target.all = (...allArgs: unknown[]) => {
      for (const arg of allArgs) if (typeof arg === "function") allHandlers.add(arg);
      return all(...allArgs);
    };
    const basePath = (target.basePath as (path: string) => object).bind(app);
    target.basePath = (path: string) => record(basePath(path));
    return app;
  };
  class RecordingHono extends actual.Hono {
    constructor(...args: ConstructorParameters<typeof actual.Hono>) {
      super(...args);
      honoInstances.push(this as unknown as Hono);
      record(this);
    }
  }
  return { ...actual, Hono: RecordingHono };
});

import "../src/index";

const SPEC_PATH = join(__dirname, "..", "docs", "api", "openapi.yml");

/** `METHOD /path/{param}`, the one form both sides are compared in. */
type Endpoint = string;

interface RouteEntry {
  method: string;
  path: string;
  handler?: unknown;
}

/**
 * Whether a route-table entry's handler was registered with `app.all`. When a
 * sub-router with its own error handler is mounted, Hono wraps each handler
 * and keeps the original on `__COMPOSED_HANDLER` (hono's `COMPOSED_HANDLER`),
 * so that chain is followed too, through nested mounts.
 */
function registeredWithAll(
  handler: unknown,
  registered: ReadonlySet<unknown> = allHandlers,
): boolean {
  let current = handler;
  for (let depth = 0; depth < 16 && typeof current === "function"; depth += 1) {
    if (registered.has(current)) return true;
    current = (current as { __COMPOSED_HANDLER?: unknown }).__COMPOSED_HANDLER;
  }
  return false;
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

/**
 * Routes the spec deliberately leaves out, each with its reason. Keyed in the
 * spec's form (`{name}`). Every entry must still be served and must not be in
 * the spec, so the list cannot go stale or hide a documented route.
 */
const NOT_DOCUMENTED: Readonly<Record<Endpoint, string>> = {
  "GET /oauth/authorize":
    "Renders the HTML consent screen for an MCP client; the spec's description says it is not covered because it serves HTML, not JSON.",
  "POST /oauth/authorize":
    "Processes the HTML consent form (session cookie and CSRF token) and redirects; HTML, not JSON, like its GET.",
};

/**
 * Hono `*` segments, which have no name, given the parameter name the spec
 * uses for them. A wildcard on a documented surface that is not listed here
 * fails the comparison, so a new one forces a decision.
 */
const WILDCARD_PARAMS: Readonly<Record<string, string>> = {
  // Branch names may contain `/`, so the route takes the rest of the path.
  "/api/projects/:namespace/:slug/branches/*": "name",
};

/** Whether a path is on a surface the spec documents (see the file comment). */
function isDocumentedSurface(path: string): boolean {
  return (
    path.startsWith("/api/") ||
    path === "/health" ||
    path === "/mcp" ||
    path.startsWith("/oauth/") ||
    path.startsWith("/.well-known/") ||
    path === "/scim/v2" ||
    path.startsWith("/scim/v2/")
  );
}

/**
 * A Hono path in the spec's form: `:name` and `:name{regex}` become `{name}`,
 * and a `*` segment takes its name from `wildcards`. Returns null for a form
 * this cannot translate (an optional `:name?`, or an unlisted wildcard), which
 * the caller reports rather than guesses.
 */
function normaliseRoutePath(
  path: string,
  wildcards: Readonly<Record<string, string>> = WILDCARD_PARAMS,
): string | null {
  const segments = path.split("/").map((segment) => {
    if (segment === "*") return wildcards[path] === undefined ? null : `{${wildcards[path]}}`;
    const param = /^:([A-Za-z0-9_]+)(\{.*\})?$/.exec(segment);
    if (param) return `{${param[1]}}`;
    if (segment.includes(":") || segment.includes("*") || segment.endsWith("?")) return null;
    return segment;
  });
  return segments.some((segment) => segment === null) ? null : segments.join("/");
}

/**
 * The endpoints an app serves on the documented surfaces, from its route
 * table. `ALL` entries are the middleware chain (`app.use`) and are skipped,
 * except a handler registered with `app.all`: that is an endpoint, and it is
 * reported as `ALL /path`, which no spec entry matches, so it fails until the
 * route is given real methods or an exclusion with a reason.
 */
function appEndpoints(
  routes: readonly RouteEntry[],
  wildcards: Readonly<Record<string, string>> = WILDCARD_PARAMS,
  registered: ReadonlySet<unknown> = allHandlers,
): { endpoints: Set<Endpoint>; untranslatable: string[] } {
  const endpoints = new Set<Endpoint>();
  const untranslatable: string[] = [];
  for (const { method, path, handler } of routes) {
    if (!isDocumentedSurface(path)) continue;
    if (method === "ALL" && !registeredWithAll(handler, registered)) continue;
    const normalised = normaliseRoutePath(path, wildcards);
    if (normalised === null) untranslatable.push(`${method} ${path}`);
    else endpoints.add(`${method} ${normalised}`);
  }
  return { endpoints, untranslatable: [...new Set(untranslatable)].sort() };
}

/** Every `METHOD /path` the spec lists. */
function specEndpoints(spec: { paths?: Record<string, unknown> }): Set<Endpoint> {
  const endpoints = new Set<Endpoint>();
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    if (item === null || typeof item !== "object") continue;
    for (const method of HTTP_METHODS) {
      if (method in item) endpoints.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return endpoints;
}

/**
 * The drift between what an app serves and what its spec lists. `undocumented`
 * are served routes the spec lacks (less `exclusions`); `stale` are spec
 * entries nothing serves. `exclusions` that are not served or that the spec
 * lists anyway are reported too, so the list cannot hide anything.
 */
function compareEndpoints(
  served: ReadonlySet<Endpoint>,
  documented: ReadonlySet<Endpoint>,
  exclusions: Readonly<Record<Endpoint, string>> = NOT_DOCUMENTED,
): {
  undocumented: Endpoint[];
  stale: Endpoint[];
  exclusionsNotServed: Endpoint[];
  exclusionsDocumented: Endpoint[];
} {
  const excluded = Object.keys(exclusions);
  return {
    undocumented: [...served]
      .filter((endpoint) => !documented.has(endpoint) && !(endpoint in exclusions))
      .sort(),
    stale: [...documented].filter((endpoint) => !served.has(endpoint)).sort(),
    exclusionsNotServed: excluded.filter((endpoint) => !served.has(endpoint)).sort(),
    exclusionsDocumented: excluded.filter((endpoint) => documented.has(endpoint)).sort(),
  };
}

/**
 * Structural problems that would make the document something other than an
 * OpenAPI 3 description: the required top-level fields, and, per path, that
 * every `{param}` in the template is declared as a required path parameter
 * (on the path or on each operation) and that no undeclared one is.
 */
function openApiProblems(doc: unknown): string[] {
  if (doc === null || typeof doc !== "object") return ["the document is not a YAML mapping"];
  const spec = doc as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof spec.openapi !== "string" || !/^3\.\d+\.\d+$/.test(spec.openapi)) {
    problems.push("`openapi` must be a 3.x.y version string");
  }
  const info = spec.info as Record<string, unknown> | undefined;
  if (info === null || typeof info !== "object") problems.push("`info` is required");
  else {
    if (typeof info.title !== "string") problems.push("`info.title` must be a string");
    if (typeof info.version !== "string") problems.push("`info.version` must be a string");
  }
  const paths = spec.paths as Record<string, unknown> | undefined;
  if (paths === null || typeof paths !== "object") {
    problems.push("`paths` is required");
    return problems;
  }
  const components = (spec.components ?? {}) as { parameters?: Record<string, unknown> };
  const resolve = (parameter: unknown): Record<string, unknown> | null => {
    if (parameter === null || typeof parameter !== "object") return null;
    const ref = (parameter as { $ref?: unknown }).$ref;
    if (typeof ref !== "string") return parameter as Record<string, unknown>;
    const name = /^#\/components\/parameters\/(.+)$/.exec(ref)?.[1];
    const target = name === undefined ? undefined : components.parameters?.[name];
    return target !== null && typeof target === "object"
      ? (target as Record<string, unknown>)
      : null;
  };
  const pathParams = (list: unknown, where: string): Set<string> => {
    const names = new Set<string>();
    for (const parameter of Array.isArray(list) ? list : []) {
      const resolved = resolve(parameter);
      if (resolved === null) problems.push(`${where}: a parameter $ref does not resolve`);
      else if (resolved.in === "path") {
        if (resolved.required !== true) {
          problems.push(`${where}: path parameter ${String(resolved.name)} must be required`);
        }
        names.add(String(resolved.name));
      }
    }
    return names;
  };
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith("/")) problems.push(`${path}: a path must start with /`);
    if (item === null || typeof item !== "object") {
      problems.push(`${path}: not a path item`);
      continue;
    }
    const pathItem = item as Record<string, unknown>;
    const template = new Set([...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1] ?? ""));
    const shared = pathParams(pathItem.parameters, path);
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method] as Record<string, unknown> | undefined;
      if (operation === undefined) continue;
      const where = `${method.toUpperCase()} ${path}`;
      const responses = operation?.responses;
      if (
        responses === null ||
        typeof responses !== "object" ||
        Object.keys(responses).length === 0
      ) {
        problems.push(`${where}: \`responses\` is required`);
      }
      const declared = new Set([...shared, ...pathParams(operation?.parameters, where)]);
      for (const name of template) {
        if (!declared.has(name)) problems.push(`${where}: {${name}} is not declared`);
      }
      for (const name of declared) {
        if (!template.has(name))
          problems.push(`${where}: path parameter ${name} is not in the path`);
      }
    }
  }
  return problems;
}

const toEndpoints = (list: readonly Endpoint[]): Set<Endpoint> => new Set(list);

describe("the comparison", () => {
  const fixtureRoutes = (): RouteEntry[] => {
    const items = new Hono();
    items.get("/:id", (c) => c.json({}));
    items.delete("/:id", (c) => c.json({}));
    const app = new Hono();
    app.use("*", async (_c, next) => next());
    app.get("/health", (c) => c.json({}));
    app.route("/api/items", items);
    app.get("/p/:name", (c) => c.html(""));
    return app.routes;
  };
  const fixtureSpec = {
    openapi: "3.1.0",
    info: { title: "Fixture", version: "1" },
    paths: {
      "/health": { get: { responses: { "200": { description: "ok" } } } },
      "/api/items/{id}": {
        parameters: [{ name: "id", in: "path", required: true }],
        get: { responses: { "200": { description: "ok" } } },
        delete: { responses: { "200": { description: "ok" } } },
      },
    },
  };

  it("reads mounted routers with their prefixes, normalises parameters and skips middleware", () => {
    const { endpoints, untranslatable } = appEndpoints(fixtureRoutes(), {});
    expect([...endpoints].sort()).toEqual([
      "DELETE /api/items/{id}",
      "GET /api/items/{id}",
      "GET /health",
    ]);
    expect(untranslatable).toEqual([]);
  });

  it("passes when the router and the spec agree", () => {
    const drift = compareEndpoints(
      appEndpoints(fixtureRoutes(), {}).endpoints,
      specEndpoints(fixtureSpec),
      {},
    );
    expect(drift.undocumented).toEqual([]);
    expect(drift.stale).toEqual([]);
  });

  it("fails on a router with a route the spec does not list", () => {
    const routes = fixtureRoutes();
    const extra = new Hono();
    extra.post("/:id/archive", (c) => c.json({}));
    const app = new Hono();
    app.route("/api/items", extra);
    const drift = compareEndpoints(
      appEndpoints([...routes, ...app.routes], {}).endpoints,
      specEndpoints(fixtureSpec),
      {},
    );
    expect(drift.undocumented).toEqual(["POST /api/items/{id}/archive"]);
    expect(drift.stale).toEqual([]);
  });

  it("fails on a spec with a path or a method nothing serves", () => {
    const spec = {
      ...fixtureSpec,
      paths: {
        ...fixtureSpec.paths,
        "/api/items/{id}": {
          ...fixtureSpec.paths["/api/items/{id}"],
          patch: { responses: { "200": { description: "ok" } } },
        },
        "/api/gone": { get: { responses: { "200": { description: "ok" } } } },
      },
    };
    const drift = compareEndpoints(
      appEndpoints(fixtureRoutes(), {}).endpoints,
      specEndpoints(spec),
      {},
    );
    expect(drift.undocumented).toEqual([]);
    expect(drift.stale).toEqual(["GET /api/gone", "PATCH /api/items/{id}"]);
  });

  it("compares parameter names, so a renamed parameter is drift on both sides", () => {
    const drift = compareEndpoints(
      toEndpoints(["GET /api/items/{id}"]),
      toEndpoints(["GET /api/items/{itemId}"]),
      {},
    );
    expect(drift.undocumented).toEqual(["GET /api/items/{id}"]);
    expect(drift.stale).toEqual(["GET /api/items/{itemId}"]);
  });

  it("honours an exclusion, and reports one that is not served or is documented anyway", () => {
    const drift = compareEndpoints(
      toEndpoints(["GET /api/internal", "GET /api/both"]),
      toEndpoints(["GET /api/both"]),
      { "GET /api/internal": "why", "GET /api/both": "why", "GET /api/removed": "why" },
    );
    expect(drift.undocumented).toEqual([]);
    expect(drift.exclusionsNotServed).toEqual(["GET /api/removed"]);
    expect(drift.exclusionsDocumented).toEqual(["GET /api/both"]);
  });

  it("names wildcards from the table and refuses forms it cannot translate", () => {
    expect(normaliseRoutePath("/api/x/:id{[0-9]+}/y")).toBe("/api/x/{id}/y");
    expect(normaliseRoutePath("/api/files/*", { "/api/files/*": "path" })).toBe(
      "/api/files/{path}",
    );
    expect(normaliseRoutePath("/api/files/*", {})).toBeNull();
    expect(normaliseRoutePath("/api/x/:id?")).toBeNull();
    const app = new Hono();
    app.get("/api/files/*", (c) => c.json({}));
    expect(appEndpoints(app.routes, {}).untranslatable).toEqual(["GET /api/files/*"]);
  });

  it("checks the OpenAPI 3 shape and the declared path parameters", () => {
    expect(openApiProblems(fixtureSpec)).toEqual([]);
    expect(openApiProblems({ info: {}, paths: {} })).toEqual([
      "`openapi` must be a 3.x.y version string",
      "`info.title` must be a string",
      "`info.version` must be a string",
    ]);
    expect(
      openApiProblems({
        ...fixtureSpec,
        paths: {
          "/api/items/{itemId}": {
            parameters: [{ $ref: "#/components/parameters/Id" }],
            get: { responses: {} },
          },
        },
        components: { parameters: { Id: { name: "id", in: "path", required: true } } },
      }),
    ).toEqual([
      "GET /api/items/{itemId}: `responses` is required",
      "GET /api/items/{itemId}: {itemId} is not declared",
      "GET /api/items/{itemId}: path parameter id is not in the path",
    ]);
  });
});

describe("routes registered with app.all", () => {
  it("counts an app.all handler as an endpoint, and middleware as none", () => {
    const sub = new Hono();
    sub.use("*", async (_c, next) => next());
    sub.all("/things", (c) => c.json({}));
    const app = new Hono();
    app.use("/api/*", async (_c, next) => next());
    app.route("/api", sub);
    // A mounted router with its own error handler wraps each handler.
    const wrapped = new Hono();
    wrapped.onError((_err, c) => c.json({}, 500));
    wrapped.all("/other", (c) => c.json({}));
    app.route("/api", wrapped);
    const { endpoints } = appEndpoints(app.routes);
    expect([...endpoints].sort()).toEqual(["ALL /api/other", "ALL /api/things"]);
    expect(compareEndpoints(endpoints, new Set(), {}).undocumented).toEqual([
      "ALL /api/other",
      "ALL /api/things",
    ]);
  });

  it("counts an app.all handler registered through basePath()", () => {
    // basePath() returns an instance built from Hono's own base class, not
    // through the recording constructor.
    const app = new Hono();
    app.basePath("/api").all("/things", (c) => c.json({}));
    app
      .basePath("/api")
      .basePath("/v2")
      .all("/nested", (c) => c.json({}));
    app.use("/api/*", async (_c, next) => next());
    const { endpoints } = appEndpoints(app.routes);
    expect([...endpoints].sort()).toEqual(["ALL /api/things", "ALL /api/v2/nested"]);
  });

  it("counts an app.all handler on a chained new Hono().basePath()", () => {
    const app = new Hono().basePath("/api").all("/things", (c) => c.json({}));
    const { endpoints } = appEndpoints(app.routes);
    expect([...endpoints]).toEqual(["ALL /api/things"]);
  });
});

describe("docs/api/openapi.yml", () => {
  const spec: unknown = parse(readFileSync(SPEC_PATH, "utf8"));
  const root = honoInstances.find(
    (instance) =>
      instance.routes.some((route) => route.path === "/health") &&
      instance.routes.some((route) => route.path === "/api/projects/:namespace/:slug"),
  );
  if (root === undefined) throw new Error("could not find the root Hono app");
  const served = appEndpoints(root.routes);
  const drift = compareEndpoints(
    served.endpoints,
    specEndpoints(spec as { paths?: Record<string, unknown> }),
  );

  it("parses as an OpenAPI 3 document", () => {
    expect(openApiProblems(spec)).toEqual([]);
  });

  it("sees app.all handlers in the real route table", () => {
    // The analytics proxy is the one app.all route today; it is not on a
    // documented surface, so it is not compared, but it proves the recorder
    // recognises app.all handlers in the real, mounted table.
    expect(
      root.routes.some(
        (route) =>
          route.method === "ALL" &&
          route.path.startsWith("/_ph") &&
          registeredWithAll(route.handler),
      ),
    ).toBe(true);
  });

  it("can name every served route's path", () => {
    expect(served.untranslatable).toEqual([]);
    // The table is the real app's: it holds well over a hundred API routes.
    expect(served.endpoints.size).toBeGreaterThan(150);
  });

  it("documents every route on a documented surface", () => {
    expect(drift.undocumented).toEqual([]);
  });

  it("lists nothing the application does not serve", () => {
    expect(drift.stale).toEqual([]);
  });

  it("excludes only routes that are served and not documented", () => {
    expect(drift.exclusionsNotServed).toEqual([]);
    expect(drift.exclusionsDocumented).toEqual([]);
    for (const reason of Object.values(NOT_DOCUMENTED)) expect(reason.length).toBeGreaterThan(20);
  });
});
