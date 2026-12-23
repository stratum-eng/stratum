/**
 * The words the guides tell people to look for are the words the app shows
 * (SI-450). A guide that names a button, a heading or a badge the pages no
 * longer render sends its reader hunting, so every UI label a guide names must
 * appear in a page that tests/helpers/ui-page-sweep.tsx renders (or the sign-in
 * page), and every in-app path it names must be a route the app serves.
 *
 * A bold phrase in a guide is either a UI label (checked against the pages) or
 * prose: a run-in heading, a term, emphasis. Most prose is recognised by its
 * shape (it ends in a period or a colon, holds code, starts in lower case or
 * with a digit). The rest is listed in PROSE with the reason it is not a
 * label, so a new bold phrase in a guide fails here until someone decides
 * which it is.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { describe, expect, it, vi } from "vitest";
import { renderAllPages } from "./helpers/ui-page-sweep";

// The worker entry exports only `{ fetch, scheduled, queue }`, so the route
// table is read as tests/openapi-routes.test.ts reads it: by recording every
// Hono instance as it is built and picking out the root app.
// Handlers registered with `app.all` are recorded too: the route table gives
// them the method `ALL`, as it does middleware, and only they are endpoints.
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
import { loginRouter } from "../src/routes/login";
import { ErrorPage } from "../src/ui/pages/error";

const ROOT = join(__dirname, "..");

/** The guides a new user follows to sign in, import a project and run an org. */
const GUIDES = [
  "docs/user-guide/quick-start.md",
  "docs/user-guide/getting-started.md",
  "docs/user-guide/importing.md",
  "docs/user-guide/org-credentials.md",
] as const;

/**
 * Bold phrases that are not UI labels, with why. A phrase listed here is not
 * checked against the pages; anything bold that is neither shaped like prose
 * nor listed here is checked as a label.
 */
const PROSE: Readonly<Record<string, string>> = {
  "Email magic link": "names a sign-in method in a list, not a button",
  "GitHub OAuth": "names a sign-in method in a list, not a button",
  "Google OAuth": "names a sign-in method in a list, not a button",
  "Single sign-on (SSO)": "names a sign-in method in a list, not a button",
  "Artifacts (beta)": "a Cloudflare product the operator needs",
  "GitHub, GitLab, and Bitbucket": "the hosts Stratum imports from",
  "Secret scan — always on, always blocking.": "a run-in heading",
  "Patterns match file paths, not file contents": "a run-in warning",
  "Workers AI binding": "a Cloudflare binding",
  "A monthly token allowance": "a list item naming a limit",
  "An hourly ceiling on evaluations": "a list item naming a limit",
  "A policy may declare at most one `llm` entry": "a rule about policy files",
  Provenance: "a list item naming what a merge records",
  "Evaluator evidence": "a list item naming what a merge records",
  "Cost records": "a list item naming what a merge records",
  "Auto-sync runs a full sync daily": "a run-in heading",
  Contents: "a GitHub App permission, granted on GitHub",
  "Issues: read": "a GitHub App permission, granted on GitHub",
  "Limited to the org": "names a credential's reach, which the `reach` field after it gives",
  "Wider than the org": "names a credential's reach, which the `reach` field after it gives",
};

interface BoldPhrase {
  doc: string;
  line: number;
  text: string;
}

/**
 * The text with code fences and the stars inside inline code blanked out,
 * every offset kept, so a `**` in code is never read as bold. A fence closes
 * only on the same character, at least as many of them, and nothing after but
 * spaces (CommonMark), so a fence can show a shorter one inside it.
 */
function maskCode(raw: string): string {
  let open: { char: string; length: number } | null = null;
  return raw
    .split("\n")
    .map((line) => {
      const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open === null) {
        if (marker?.[1] !== undefined) {
          open = { char: marker[1][0] ?? "`", length: marker[1].length };
          return " ".repeat(line.length);
        }
        return line.replace(/`[^`]*`/g, (code) => code.replace(/\*/g, " "));
      }
      const fence = marker?.[1];
      if (
        fence !== undefined &&
        fence[0] === open.char &&
        fence.length >= open.length &&
        (marker?.[2] ?? "").trim() === ""
      ) {
        open = null;
      }
      return " ".repeat(line.length);
    })
    .join("\n");
}

/**
 * Every `**bold**` phrase in a guide outside code fences, with the line it
 * starts on. A phrase may wrap onto the next line, but not past a blank line.
 */
function boldPhrases(doc: string): BoldPhrase[] {
  const raw = readFileSync(join(ROOT, doc), "utf8");
  // Blank out code fences and the stars inside inline code, keeping every
  // offset, so a `**` in code is never read as bold.
  const masked = maskCode(raw);
  const out: BoldPhrase[] = [];
  for (const match of masked.matchAll(/\*\*((?:(?!\n[ \t]*\n)[^*])+?)\*\*/g)) {
    const start = match.index ?? 0;
    // Read the phrase from the original text, so inline code inside it stays.
    const text = raw
      .slice(start + 2, start + match[0].length - 2)
      .replace(/\s+/g, " ")
      .trim();
    out.push({ doc, line: raw.slice(0, start).split("\n").length, text });
  }
  return out;
}

/** Bold that is prose by its shape: a run-in sentence, code, emphasis or a number. */
function proseByShape(text: string): boolean {
  const trimmed = text.trim();
  return (
    /[.:]$/.test(trimmed) ||
    trimmed.includes("`") ||
    /^[a-z0-9]/.test(trimmed) ||
    !/[A-Za-z]/.test(trimmed)
  );
}

/** Text a reader sees: tags dropped, entities decoded, whitespace collapsed. */
function visibleText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&rarr;/g, "→")
    .replace(/&mdash;/g, "—")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

/**
 * A label as a pattern: whole words, case kept, `{name}` standing for any
 * text, and "A → B" for a page and a section on it (both must appear).
 */
function labelPatterns(label: string): RegExp[] {
  return label.split(/\s*→\s*/).map((part) => {
    const source = part
      .split(/\{[a-z]+\}/)
      .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".+?");
    return new RegExp(`(?<![\\w])${source}(?![\\w])`);
  });
}

/** Whether one page's text shows every part of a label. */
function shownOnOnePage(label: string, pages: readonly string[]): boolean {
  const patterns = labelPatterns(label);
  return pages.some((text) => patterns.every((pattern) => pattern.test(text)));
}

/** Whether a handler, or one it wraps, was registered with `app.all`. */
function registeredWithAll(handler: unknown, registered: ReadonlySet<unknown>): boolean {
  let current = handler;
  for (let depth = 0; depth < 16 && typeof current === "function"; depth += 1) {
    if (registered.has(current)) return true;
    current = (current as { __COMPOSED_HANDLER?: unknown }).__COMPOSED_HANDLER;
  }
  return false;
}

/**
 * The paths a route table has endpoints on. Middleware (`app.use`) is in the
 * same table with the method `ALL`, often on `*`, and would serve every path,
 * so it is left out; a handler registered with `app.all` is kept.
 */
function endpointPaths(
  routes: ReadonlyArray<{ method: string; path: string; handler?: unknown }>,
  registered: ReadonlySet<unknown> = allHandlers,
): string[] {
  return [
    ...new Set(
      routes
        .filter((route) => route.method !== "ALL" || registeredWithAll(route.handler, registered))
        .map((route) => route.path),
    ),
  ];
}

/** In-app paths a guide names in code spans: `/orgs/{slug}/settings`. */
function guidePaths(doc: string): Array<{ doc: string; line: number; path: string }> {
  const out: Array<{ doc: string; line: number; path: string }> = [];
  readFileSync(join(ROOT, doc), "utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const match of line.matchAll(/`(\/[^`\s]*)`/g)) {
        const path = match[1] ?? "";
        // A file path in the repository, not a page or an endpoint.
        if (/\.[a-z]+$/.test(path)) continue;
        out.push({ doc, line: index + 1, path });
      }
    });
  return out;
}

/** Whether a route path (`/orgs/:slug/settings`, `/api/files/*`) serves a guide's path. */
function routeServes(route: string, path: string): boolean {
  const prefix = path.endsWith("/");
  const want = path.split("/").filter(Boolean);
  const have = route.split("/").filter(Boolean);
  for (let i = 0; i < want.length; i++) {
    const segment = have[i];
    if (segment === undefined) return false;
    if (segment === "*") return true;
    const placeholder = /^\{[a-z]+\}$/.test(want[i] ?? "") || /^@?you$/.test(want[i] ?? "");
    if (segment.startsWith(":")) continue;
    if (placeholder) return false;
    if (segment !== want[i]) return false;
  }
  return prefix
    ? have.length >= want.length
    : have.length === want.length || have[want.length] === "*";
}

/** Pages the sweep can't render on its own, because they read the request. */
async function requestPageTexts(): Promise<string[]> {
  const signIn = await loginRouter.request(
    "/",
    {},
    { SSO_ENCRYPTION_SECRET: "x", GOOGLE_CLIENT_ID: "x", GITHUB_CLIENT_ID: "x" },
  );
  // The Terms notice shows only to a signed-in person who hasn't accepted the
  // current Terms, which it reads from the request.
  const termsApp = new Hono();
  termsApp.use("*", contextStorage());
  termsApp.use("*", async (c, next) => {
    c.set("authVia" as never, "session" as never);
    c.set("userId" as never, "usr_1" as never);
    c.set("termsVersion" as never, null as never);
    await next();
  });
  termsApp.get("/", (c) =>
    c.html(
      <ErrorPage status={404} user={{ id: "usr_1", email: "ana@example.com", username: "ana" }} />,
    ),
  );
  const terms = await termsApp.request("/", {}, { LEGAL_PAGES_ENABLED: "true" });
  return [visibleText(await signIn.text()), visibleText(await terms.text())];
}

describe("the guides name only labels and paths the app has (SI-450)", () => {
  const phrases = GUIDES.flatMap(boldPhrases);
  const labels = phrases.filter(
    (phrase) => !proseByShape(phrase.text) && PROSE[phrase.text] === undefined,
  );

  it("finds labels to check in every guide", () => {
    for (const doc of GUIDES) {
      expect(
        labels.some((label) => label.doc === doc),
        doc,
      ).toBe(true);
    }
  });

  it("every UI label a guide names appears on a rendered page", async () => {
    const pages = renderAllPages().map((page) => visibleText(page.html));
    pages.push(...(await requestPageTexts()));
    // One page must show every part of a label: "Settings → Agents" is a page
    // and a section on it, not two words anywhere in the app.
    const missing = labels
      .filter((label) => !shownOnOnePage(label.text, pages))
      .map(
        (label) =>
          `${label.doc}:${label.line}: the guide names **${label.text}**, but no rendered page shows it`,
      );
    expect(missing).toEqual([]);
  });

  it("lists no prose that the guides no longer hold", () => {
    const held = new Set(phrases.map((phrase) => phrase.text));
    expect(Object.keys(PROSE).filter((text) => !held.has(text))).toEqual([]);
  });

  it("every in-app path a guide names is a route the app serves", () => {
    const root = honoInstances.find(
      (instance) =>
        instance.routes.some((route) => route.path === "/health") &&
        instance.routes.some((route) => route.path === "/api/projects/:namespace/:slug"),
    );
    if (root === undefined) throw new Error("could not find the root Hono app");
    const routes = endpointPaths(root.routes);
    const missing = GUIDES.flatMap(guidePaths)
      .filter(({ path }) => !routes.some((route) => routeServes(route, path)))
      .map(
        ({ doc, line, path }) => `${doc}:${line}: the guide names ${path}, but no route serves it`,
      );
    expect(missing).toEqual([]);
  });
});

describe("the label check itself", () => {
  it("closes a code fence only on a matching fence", () => {
    const doc = ["````md", "```", "**Inside**", "````", "**Missing button**"].join("\n");
    const masked = maskCode(doc);
    expect(masked).not.toContain("Inside");
    expect(masked).toContain("**Missing button**");
    // A fence with text after it doesn't close the block.
    expect(maskCode(["```", "``` not a close", "**In**", "```", "**Out**"].join("\n"))).toBe(
      ["   ", "               ", "      ", "   ", "**Out**"].join("\n"),
    );
    // Tildes don't close backticks.
    expect(maskCode(["```", "~~~", "**In**"].join("\n"))).not.toContain("In");
  });

  it("doesn't count middleware as serving a path, but keeps an app.all endpoint", () => {
    const endpoint = () => undefined;
    const wrapped = Object.assign(() => undefined, { __COMPOSED_HANDLER: endpoint });
    const routes = endpointPaths(
      [
        { method: "ALL", path: "*", handler: () => undefined },
        { method: "ALL", path: "/api/workspaces/*", handler: () => undefined },
        { method: "GET", path: "/orgs/:slug" },
        { method: "ALL", path: "/ingest/*", handler: wrapped },
      ],
      new Set([endpoint]),
    );
    expect(routes).toEqual(["/orgs/:slug", "/ingest/*"]);
    expect(routes.some((route) => routeServes(route, "/missing-page"))).toBe(false);
    expect(routes.some((route) => routeServes(route, "/orgs/acme"))).toBe(true);
  });

  it("reads bold phrases and skips code fences", () => {
    expect(proseByShape("Fork a workspace.")).toBe(true);
    expect(proseByShape("Invited by email:")).toBe(true);
    expect(proseByShape("`allowForce`")).toBe(true);
    expect(proseByShape("not")).toBe(true);
    expect(proseByShape("32 MiB per file")).toBe(true);
    expect(proseByShape("Save default policy")).toBe(false);
  });

  it("matches whole words, keeps case and reads placeholders and arrows", () => {
    const test = (label: string, text: string) =>
      labelPatterns(label).every((pattern) => pattern.test(text));
    expect(test("Me", "Choose Me to")).toBe(true);
    expect(test("Me", "Members")).toBe(false);
    expect(test("New Project", "New project")).toBe(false);
    expect(test("Refused on {org}", "Refused on Acme")).toBe(true);
    expect(test("Settings → Agents", "Settings … Agents")).toBe(true);
    expect(test("Settings → Agents", "Settings")).toBe(false);
  });

  it("needs every part of an arrow label on the same page", () => {
    expect(shownOnOnePage("Settings → Agents", ["Settings", "Agents"])).toBe(false);
    expect(shownOnOnePage("Settings → Agents", ["Settings and Agents", "x"])).toBe(true);
  });

  it("matches guide paths to routes", () => {
    expect(routeServes("/orgs/:slug/settings", "/orgs/{slug}/settings")).toBe(true);
    expect(routeServes("/orgs/:slug/settings", "/orgs/{slug}/members")).toBe(false);
    expect(routeServes("/:namespace/:slug/webhooks", "/@you/my-project/webhooks")).toBe(true);
    expect(routeServes("/api/orgs/:slug/members", "/api/orgs/{slug}/")).toBe(true);
    expect(routeServes("/api/orgs", "/api/orgs/{slug}/")).toBe(false);
    expect(routeServes("/admin/flags", "/admin/flags")).toBe(true);
    expect(routeServes("/orgs/new", "/orgs/{slug}")).toBe(false);
  });
});
