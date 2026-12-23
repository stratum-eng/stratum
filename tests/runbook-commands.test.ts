/**
 * Every command in the cutover, break-glass and backup runbooks still matches
 * the API and the scripts (SI-398).
 *
 * The runbooks hold dozens of `curl`, `npm run` and `gh api` commands that are
 * run by hand, often mid-incident. Nothing else checks them, so a renamed
 * route, a changed body field or a removed script would be found only by the
 * person running the runbook. This test reads each runbook and checks:
 *
 * - every Stratum API call (`curl ... "$STRATUM_URL/api/..."`, the `$STAGING`
 *   and `https://<host>` forms, and a bare `POST /api/...` line), in a fenced
 *   block or an inline code span, reaches a route of the app: called once
 *   unauthenticated and once with the credential the runbook passes, neither
 *   call may fall through to the app's not-found fallback, answer 405 or
 *   answer 500 or more (SI-416), and the credentialed call may not answer 401
 *   or 403 (a credential the app
 *   refuses, or none where the route needs one); a single-quoted `$VAR` is
 *   checked as the literal text the shell sends;
 * - every JSON body field in those calls is one the route's parser reads: the
 *   documented body answers something other than 400, and the field is either
 *   type-checked by the route (the same body with that field's value of the
 *   wrong type answers 400) or, where the parser does not check types, named
 *   in the route's parser source;
 * - every `npm run X` (and `npm test`) names a script in package.json;
 * - every `gh api` path, in a fenced block or an inline code span, has the
 *   form of a GitHub REST route the runbooks use, with a method that route
 *   takes. Nothing goes to GitHub;
 * - every `stratum ...` command names a command of the CLI, with options it
 *   takes and as many arguments as it takes;
 * - no command line leaves a quote open, which the shell would wait on.
 *
 * The reading and checking live in `tests/helpers/doc-commands.ts`, shared
 * with the user guide and API reference check (SI-409). The app runs
 * in-process (`worker.fetch`) on SQLite, in-memory KV and R2, and a fake
 * Artifacts binding whose repositories are real git repositories, with the
 * GitHub App, SSO and the deploy secret store configured. `fetch` is stubbed,
 * so nothing leaves the process: the fixture answers for Artifacts and
 * GitHub's API. Every credential and key is a test value minted here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Counts calls to the app's not-found fallback. A request that reaches no
 * route ends there (`app.notFound`); a route that answers 404 on purpose, such
 * as a private project hidden from a stranger or a backup run that does not
 * exist, does not. Telling the two apart is what lets the unauthenticated call
 * count a deliberate 404 as an answer.
 */
vi.mock("../src/ui/pages/error", async (importActual) => {
  const actual = await importActual<typeof import("../src/ui/pages/error")>();
  const { fallback } = await import("./helpers/not-found-counter");
  return {
    ...actual,
    notFoundResponse: (...args: Parameters<typeof actual.notFoundResponse>) => {
      fallback.hits++;
      return actual.notFoundResponse(...args);
    },
  };
});

import {
  type AllowlistEntry,
  type ApiCall,
  CHANGE_ID,
  type CheckConfig,
  check as checkPage,
  extractCommands,
  type Fixture,
  literal,
  MIRROR_REPO,
  makeFixture,
  ORG,
  ORIGIN,
  PROJECT,
  PROJECT_ID,
  RUN_TS,
  readDoc as runbook,
  send,
} from "./helpers/doc-commands";

const RUNBOOKS = [
  "docs/developer/forge-mode-cutover.md",
  "docs/runbooks/break-glass-self-hosting.md",
  "docs/runbooks/backup-restore.md",
] as const;

/**
 * Commands that are intentionally illustrative, so this test skips them. An
 * entry that matches nothing fails the test, so the list cannot go stale.
 *
 * Empty for now: every command in the three runbooks is meant to be run as
 * written, and each one checks out. Add an entry, with its reason, only for a
 * command that is an illustration rather than an instruction.
 */
const ALLOWLIST: readonly AllowlistEntry[] = [];

/**
 * The sample value for each placeholder a runbook's URL or body uses. A
 * runbook that adds a new one fails until it has a sample here, rather than
 * being checked with the placeholder left in.
 */
const PLACEHOLDERS: Record<string, string> = {
  $STRATUM_URL: ORIGIN,
  "${STRATUM_URL}": ORIGIN,
  $STAGING: ORIGIN,
  "https://<host>": ORIGIN,
  $PROJECT: PROJECT,
  $ORG: ORG,
  $action: "project.merge_frozen",
  $REPO: MIRROR_REPO,
  "<runTs>": RUN_TS,
  "<projectId>": PROJECT_ID,
  "<id>": CHANGE_ID,
  ":id": CHANGE_ID,
};

/** Where to look for a body field that the route does not type-check. */
const ROUTE_SOURCES: ReadonlyArray<readonly [path: RegExp, file: string]> = [
  [/^\/api\/projects\/[^/]+\/[^/]+\/mirror$/, "src/routes/mirror.ts"],
  [/^\/api\/projects\/[^/]+\/[^/]+\/merge-freeze$/, "src/routes/merge-freeze.ts"],
  [/^\/api\/projects\/[^/]+\/[^/]+\/resync$/, "src/routes/resync.ts"],
  [/^\/api\/admin\/restore\//, "src/routes/restore.ts"],
];

/**
 * Runbooks are run as written, often mid-incident: every variable a command
 * reads is set on the page, every URL is the instance's, and every `npm run`
 * is the repository's own.
 */
const RUNBOOK_CONFIG: CheckConfig = {
  allowlist: ALLOWLIST,
  placeholders: PLACEHOLDERS,
  stratumOrigins: [],
  otherHosts: "report",
  extraApiPaths: [],
  requireSetVariables: true,
  credentials: { $STRATUM_TOKEN: "token", $ADMIN_API_KEY: "admin", $ADMIN_KEY: "admin" },
  bareCredentials: "by-path",
  rewrites: [],
  bodyValues: {},
  routeSources: ROUTE_SOURCES,
  searchAllSources: false,
  checkCli: true,
  npm: "every-mention",
  bodyBlocks: false,
};

function check(
  file: string,
  text: string,
  fixture: Fixture,
  allowlist: readonly AllowlistEntry[] = ALLOWLIST,
): Promise<string[]> {
  return checkPage(file, text, fixture, { ...RUNBOOK_CONFIG, allowlist });
}

// ---------------------------------------------------------------------------

let fixture: Fixture;

beforeEach(async () => {
  fixture = await makeFixture();
  // Nothing leaves the process: any outbound request gets a 503.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("no network in this test", { status: 503 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("runbook commands", () => {
  it.each(RUNBOOKS)("%s matches the API, the scripts and GitHub's routes", async (file) => {
    const problems = await check(file, runbook(file), fixture);
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it.each(RUNBOOKS)("%s has commands to check", (file) => {
    const { api, npm, gh } = extractCommands(file, runbook(file));
    expect(api.length + npm.length + gh.length).toBeGreaterThan(0);
    expect(api.length).toBeGreaterThan(0);
  });

  it("reads every kind of command in the runbooks that have them", () => {
    const cutover = extractCommands(RUNBOOKS[0], runbook(RUNBOOKS[0]));
    const breakGlass = extractCommands(RUNBOOKS[1], runbook(RUNBOOKS[1]));
    expect(cutover.npm.length).toBeGreaterThan(0);
    expect(cutover.gh.length).toBeGreaterThan(0);
    expect(breakGlass.gh.length).toBeGreaterThan(0);
    // Bodies are read too: the cutover's freeze and mirror calls send them.
    expect(cutover.api.filter((call) => call.body !== undefined).length).toBeGreaterThan(0);
  });

  it("keeps no allowlist entry that matches nothing", () => {
    for (const entry of ALLOWLIST) {
      const { api, gh } = extractCommands(entry.file, runbook(entry.file));
      const texts = [...api, ...gh].map((c) => c.text);
      expect(
        texts.some((t) => t.includes(entry.match)),
        `${entry.file}: "${entry.match}"`,
      ).toBe(true);
      expect(entry.reason.length).toBeGreaterThan(0);
    }
  });
});

describe("the checker", () => {
  it("reports a renamed route, an unknown script, a malformed gh api path and an unknown body field", async () => {
    const file = "docs/runbooks/break-glass-self-hosting.md";
    let copy = runbook(file);
    const edits: [from: string, to: string][] = [
      [
        'curl -s "$STRATUM_URL/api/projects/$PROJECT/mirror"',
        'curl -s "$STRATUM_URL/api/projects/$PROJECT/push-mirror"',
      ],
      ["npm run lint", "npm run lint:everything"],
      ['gh api "repos/$REPO/rules/branches/main"', 'gh api "repos/$REPO/rule/branches/main"'],
      [', "dryRun": true}\'', ', "dry_run": true}\''],
    ];
    for (const [from, to] of edits) {
      expect(copy.includes(from), from).toBe(true);
      copy = copy.replace(from, to);
    }

    const problems = await check(file, copy, fixture);
    const expected = [
      /push-mirror: no route answers it/,
      /npm run lint:everything/,
      /rule\/branches\/main: not the form/,
      /"dry_run" is not read/,
    ];
    for (const pattern of expected) {
      expect(
        problems.some((p) => pattern.test(p)),
        `${pattern}\n${problems.join("\n")}`,
      ).toBe(true);
    }
    // And nothing else: the rest of the copy is the real runbook.
    expect(problems.filter((p) => !expected.some((pattern) => pattern.test(p)))).toEqual([]);

    // An allowlist entry skips the command it matches, and only that one.
    const skipped = await check(file, copy, fixture, [
      { file, match: "/push-mirror", reason: "fixture" },
    ]);
    expect(skipped.some((p) => p.includes("push-mirror"))).toBe(false);
    expect(skipped.some((p) => p.includes("lint:everything"))).toBe(true);
  });

  it("reports a route that does not take the method, and a placeholder with no sample", async () => {
    const snippet = [
      "```bash",
      "STRATUM_URL=https://stratum.example PROJECT=@acme/app REPO=acme-gh/app",
      "read -rs STRATUM_AUTH",
      'curl -s -X DELETE "$STRATUM_URL/api/projects/$PROJECT/merge-freeze" -K "$STRATUM_AUTH"',
      'curl -s "$STRATUM_URL/api/projects/$PROJECT/changes/$CHANGE" -K "$STRATUM_AUTH"',
      'gh api -X PUT "repos/$REPO/rules/branches/main"',
      "```",
    ].join("\n");
    const problems = await check("fixture.md", snippet, fixture);
    expect(problems).toEqual([
      expect.stringMatching(/DELETE .*merge-freeze: no route answers it unauthenticated/),
      expect.stringMatching(/DELETE .*merge-freeze: no route answers it with the page's/),
      expect.stringMatching(/\$CHANGE is never set on this page/),
      expect.stringMatching(/placeholder \$CHANGE has no sample value/),
      expect.stringMatching(/rules\/branches\/main: that route does not take PUT/),
    ]);
  });

  it("reports a credential the app no longer accepts", async () => {
    const snippet = [
      "```bash",
      "STAGING=https://staging.example",
      "read -rs ADMIN_API_KEY",
      'curl -s "$STAGING/api/admin/backup" -H "X-Admin-Key: $ADMIN_API_KEY"',
      "```",
    ].join("\n");
    const problems = await check("fixture.md", snippet, fixture);
    expect(problems).toEqual([
      expect.stringMatching(/admin\/backup: the page's credential is refused \(40[13] /),
    ]);
  });

  it("reports unterminated quotes, a single-quoted credential, an inline gh api and a missing credential", async () => {
    const snippet = [
      "```bash",
      "STAGING=https://staging.example PROJECT=@acme/app REPO=acme-gh/app",
      "read -rs ADMIN_API_KEY",
      // Each open quote runs to the end of its block, so each gets its own.
      'curl -s "$STAGING/api/admin/backup -H "X-Admin-API-Key: $ADMIN_API_KEY"',
      "```",
      "```bash",
      'curl -s -X PUT "$STAGING/api/projects/$PROJECT/merge-freeze" -d \'{"frozen": true}',
      "```",
      "```bash",
      // Single quotes send `$ADMIN_API_KEY` as those 14 characters.
      "curl -s \"$STAGING/api/admin/backup\" -H 'X-Admin-API-Key: $ADMIN_API_KEY'",
      // The whole -H option is gone.
      'curl -s "$STAGING/api/admin/restore/drill"',
      // Still fine with no credential: a route that answers anyone, and a
      // private project's own 404.
      'curl -s "$STAGING/api/health/simple"',
      'curl -s "$STAGING/api/projects/$PROJECT/branches"',
      "```",
      'Read the rules with `gh api "repos/$REPO/rule/branches/main"`.',
    ].join("\n");
    const problems = await check("fixture.md", snippet, fixture);
    expect(problems).toEqual([
      expect.stringMatching(/fixture\.md:4: unterminated double quote/),
      expect.stringMatching(/fixture\.md:7: unterminated single quote/),
      expect.stringMatching(/admin\/backup: the page's credential is refused \(40[13] /),
      expect.stringMatching(
        /admin\/restore\/drill: needs a credential the page does not pass \(40[13] /,
      ),
      expect.stringMatching(/fixture\.md:15: .*rule\/branches\/main: not the form/),
    ]);
  });

  it("reports a documented call that answers a server error, with its line and answer", async () => {
    const snippet = [
      "```bash",
      "STRATUM_URL=https://stratum.example PROJECT=@acme/app",
      "read -rs STRATUM_AUTH",
      'curl -s "$STRATUM_URL/api/projects/$PROJECT/branches" -K "$STRATUM_AUTH"',
      'curl -s "$STRATUM_URL/api/health"',
      "```",
    ].join("\n");
    // With every binding in place both calls answer: the health check finds
    // its critical dependencies up (SI-416).
    expect(await check("fixture.md", snippet, fixture)).toEqual([]);

    // The route throws: reading the project's repository fails, as a broken
    // binding would. Only the signed call reaches the read; a stranger gets
    // the private project's 404 first.
    vi.spyOn(fixture.artifacts.binding, "get").mockRejectedValue(new Error("binding failed"));
    expect(await check("fixture.md", snippet, fixture)).toEqual([
      expect.stringMatching(
        /^fixture\.md:4: GET \$STRATUM_URL\/api\/projects\/\$PROJECT\/branches: answers 5\d\d with the page's credential \(\{"error":/,
      ),
    ]);
  });

  it("reads a quoted body that runs over several lines as one command", async () => {
    const snippet = [
      "```bash",
      "STAGING=https://staging.example PROJECT=@acme/app",
      "read -rs STRATUM_AUTH",
      'curl -s -X PUT "$STAGING/api/projects/$PROJECT/merge-freeze" -K "$STRATUM_AUTH" \\',
      "  -H 'content-type: application/json' -d '{",
      '    "frozen": true',
      "  }'",
      "```",
    ].join("\n");
    const { api, unreadable } = extractCommands("fixture.md", snippet);
    expect(unreadable).toEqual([]);
    expect(api).toEqual([expect.objectContaining({ line: 4, method: "PUT" })]);
    expect(JSON.parse(api[0]?.body ?? "")).toEqual({ frozen: true });
    expect(await check("fixture.md", snippet, fixture)).toEqual([]);
  });

  it("keeps a single-quoted variable as the literal the shell sends", () => {
    const { api } = extractCommands(
      "fixture.md",
      [
        "```bash",
        'curl -X POST "$STAGING/api/x" -H \'X-Admin-API-Key: $ADMIN_KEY\' -d \'{"repo": "$REPO"}\'',
        "```",
      ].join("\n"),
    );
    expect(api).toHaveLength(1);
    const call = api[0] as ApiCall;
    // Only the double-quoted $STAGING is read from the shell.
    expect(call.vars).toEqual(["STAGING"]);
    expect(call.headers[0]?.[1]).not.toMatch(/\$ADMIN_KEY/);
    expect(literal(call.headers[0]?.[1] as string)).toBe("$ADMIN_KEY");
    expect(literal(call.body as string)).toBe('{"repo": "$REPO"}');
  });

  it("counts a route's own 404 as an answer, and the fallback's as none", async () => {
    // A private project is hidden from a stranger with a 404 by design.
    const hidden = await send(
      fixture,
      "GET",
      `${ORIGIN}/api/projects/@acme/app/branches`,
      [],
      undefined,
    );
    expect(hidden).toMatchObject({ status: 404, fellThrough: false });
    const missing = await send(
      fixture,
      "GET",
      `${ORIGIN}/api/projects/@acme/app/branchez`,
      [],
      undefined,
    );
    expect(missing).toMatchObject({ status: 404, fellThrough: true });
  });

  it("reads curl the way the shell and curl do", () => {
    const { api, gh } = extractCommands(
      "fixture.md",
      [
        "```bash",
        'ID=$(gh api "repos/$REPO/rulesets" --jq \'.[] | select(.name == "x") | .id\')',
        "jq '{a}' f.json | gh api -X PUT \"repos/$REPO/rulesets/$ID\" --input -",
        'curl -X POST "$STAGING/api/admin/restore/<runTs>/repos/<projectId>" \\',
        '  -H "X-Admin-API-Key: $ADMIN_KEY" -d \'{"drill": true}\'',
        "gh api -X POST \"repos/$REPO/rulesets\" --input - <<'EOF'",
        '{ "name": "curl https://example.invalid/api/x" }',
        "EOF",
        "```",
      ].join("\n"),
    );
    expect(gh.map((c) => [c.method, c.path])).toEqual([
      ["GET", "repos/$REPO/rulesets"],
      ["PUT", "repos/$REPO/rulesets/$ID"],
      ["POST", "repos/$REPO/rulesets"],
    ]);
    expect(api).toEqual([
      expect.objectContaining({
        line: 4,
        method: "POST",
        url: "$STAGING/api/admin/restore/<runTs>/repos/<projectId>",
        body: '{"drill": true}',
        vars: ["STAGING", "ADMIN_KEY"],
        // No Content-Type given, so curl sends a form's.
        headers: [
          ["X-Admin-API-Key", "$ADMIN_KEY"],
          ["Content-Type", "application/x-www-form-urlencoded"],
        ],
      }),
    ]);
  });
});
