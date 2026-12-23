/**
 * Every command in the user guide and the API reference still matches the
 * API, the scripts and the CLI (SI-409).
 *
 * Outside teams copy these commands as written, and nothing else checks them.
 * This test reads `docs/user-guide/*.md` and `docs/api/endpoints/*.md` with
 * the reader the runbook test uses (`tests/helpers/doc-commands.ts`) and
 * checks:
 *
 * - every Stratum API call, a `curl` to the instance or an endpoint line such
 *   as `` `POST /api/projects/{namespace}/{slug}/changes` ``, reaches a route of
 *   the app (not the not-found fallback, not 405, not a server error of 500 or
 *   more, SI-416), and the credential the page
 *   passes is accepted. An endpoint line names no credential, so it is signed
 *   with whichever of the fixture's (a personal token, a browser session, the
 *   admin key) the route accepts; a signed callback's signature refusal counts
 *   as an answer;
 * - every JSON body field documented for a call is one the route reads: the
 *   documented body answers something other than 400, and the field is either
 *   type-checked by the route (the same body with that field's value of the
 *   wrong type answers 400) or named in the route's parser source. A body is
 *   a `curl -d`, or, in the API reference, the fenced `json` block or
 *   `Body: `{...}`` line that follows an endpoint;
 * - every `npm run X` run in the repository (after `cd stratum` or
 *   `cd stratum/cli`) names a script of that package. The guide's other `npm`
 *   commands are the reader's own project's (a CI step, a default test
 *   command), which no file here holds;
 * - every `stratum ...` command names a command of the CLI
 *   (`cli/src/index.ts`), with options it takes and as many arguments as it
 *   takes.
 *
 * A `curl` to another host (the reader's app, Cloudflare's API) is left alone.
 * Each API call gets a fresh instance holding the projects, change and comment
 * the examples name, so a call that moves or deletes something cannot change
 * what the next one finds.
 * The app runs in-process on SQLite, in-memory KV and R2, and a fake Artifacts
 * binding whose repositories are real git repositories, with the GitHub App,
 * SSO and the deploy secret store configured; `fetch` is stubbed, so nothing
 * leaves the process (the fixture answers for Artifacts and GitHub's API), and
 * every credential and key is a test value minted here.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  type CheckConfig,
  check,
  checkCliCall,
  cliCommands,
  emptyCounts,
  extractCommands,
  type Fixture,
  makeFixture,
  ORG,
  ORIGIN,
  ROOT,
  readDoc,
  theCli,
} from "./helpers/doc-commands";

function pages(dir: string): string[] {
  return readdirSync(join(ROOT, dir))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `${dir}/${name}`);
}

const USER_GUIDE = pages("docs/user-guide");
const API_REFERENCE = pages("docs/api/endpoints");

/**
 * Commands that are intentionally illustrative, so this test skips them, each
 * with its reason. An entry that matches nothing fails the test, so the list
 * cannot go stale.
 *
 * Empty for now: every command on these pages checks out as written. Add an
 * entry, with its reason, only for a command that is an illustration rather
 * than one to copy.
 */
const ALLOWLIST: readonly AllowlistEntry[] = [];

/**
 * The projects the pages' examples name, which the fixture holds: the org's,
 * and the user's own (`@you/...` and `@username/...` on the pages).
 */
const PROJECTS = ["@acme/billing", "@acme/widgets", "@acme/site", "@acme/repo", "@admin/repo"];

/**
 * The sample value for each placeholder the pages' URLs use. A page that adds
 * a new one fails until it has a sample here.
 */
const PLACEHOLDERS: Record<string, string> = {
  $STRATUM_HOST: ORIGIN,
  $STRATUM_URL: ORIGIN,
  "{namespace}": `@${ORG}`,
  "{slug}": "billing",
  "{project}": "@acme/billing",
  "{id}": "chg_123",
  "{changeId}": "chg_123",
  "{name}": "fix-retries",
  "{number}": "1",
  "{installationId}": "777",
  "{commentId}": "cmt_1",
  "{checkId}": "chk_1",
  "{checkRunId}": "chk_1",
  "{findingKey}": "finding_1",
  "{uid}": "usr_admin",
  "{kind}": "api_token",
  "<org>": ORG,
  ":slug": ORG,
  ":id": "chg_123",
  ":name": "fix-retries",
  ":checkId": "chk_1",
  ":kind": "api_token",
};

const DOCS_CONFIG: CheckConfig = {
  allowlist: ALLOWLIST,
  placeholders: PLACEHOLDERS,
  // The hosts the pages write out for a Stratum instance: the hosted one and
  // the examples' own.
  stratumOrigins: [
    "https://app.usestratum.dev",
    "https://stratum.example.com",
    "https://your-instance.workers.dev",
  ],
  otherHosts: "skip",
  extraApiPaths: [/^\/mcp$/],
  // A reader sets their own variables; the pages do not.
  requireSetVariables: false,
  credentials: {
    $STRATUM_TOKEN: "token",
    $STRATUM_API_KEY: "token",
  },
  bareCredentials: "any-that-works",
  rewrites: [
    // The examples' own user namespace: the fixture's user is `admin`.
    [/@(you|username)\//g, "@admin/"],
    // A secret's or a flag's name, not a workspace's.
    [/\/secrets\/\{name\}/, "/secrets/CLOUDFLARE_API_TOKEN"],
    [/\/flags\/\{name\}/, "/flags/sample-flag"],
  ],
  bodyValues: {
    // The commit examples' project id, cut short on the page.
    "0f1e2d3c-…": "0f1e2d3c-4b5a-4968-8776-655443322110",
    "<your-username>": "admin",
    // The delete example's confirmation, which names the project in the URL.
    "@namespace/slug": "@acme/billing",
  },
  routeSources: [],
  searchAllSources: true,
  checkCli: true,
  npm: "after-cd-into-repo",
  bodyBlocks: true,
};

/** A fresh instance for each command: one that moves a project must not hide it from the next. */
function freshFixture(): Promise<Fixture> {
  return makeFixture({
    projects: PROJECTS,
    changes: [["chg_123", "@acme/billing"]],
    comments: [["cmt_456", "chg_123"]],
    userIsInstanceAdmin: true,
  });
}

beforeEach(() => {
  // Nothing leaves the process: any outbound request gets a 503.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("no network in this test", { status: 503 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("user guide and API reference commands", () => {
  it.each([...USER_GUIDE, ...API_REFERENCE])(
    "%s matches the API, the scripts and the CLI",
    async (file) => {
      const problems = await check(file, readDoc(file), freshFixture, DOCS_CONFIG);
      expect(problems, problems.join("\n")).toEqual([]);
    },
    // Each API call gets a fresh instance; the longest pages make dozens.
    30_000,
  );

  it("reads every kind of command the pages hold", () => {
    const sum = (files: string[]) =>
      files.reduce(
        (acc, file) => {
          const c = extractCommands(file, readDoc(file), DOCS_CONFIG);
          acc.api += c.api.length;
          acc.bodies += c.api.filter((call) => call.body !== undefined).length;
          acc.npm += c.npm.length;
          acc.cli += c.cli.length;
          return acc;
        },
        { api: 0, bodies: 0, npm: 0, cli: 0 },
      );
    const guide = sum(USER_GUIDE);
    const reference = sum(API_REFERENCE);
    expect(guide.api).toBeGreaterThan(20);
    expect(guide.bodies).toBeGreaterThan(10);
    expect(guide.npm).toBeGreaterThan(0);
    expect(guide.cli).toBeGreaterThan(30);
    expect(reference.api).toBeGreaterThan(100);
    expect(reference.bodies).toBeGreaterThan(10);
  });

  it("keeps no allowlist entry that matches nothing", () => {
    for (const entry of ALLOWLIST) {
      const { api, gh, cli } = extractCommands(entry.file, readDoc(entry.file), DOCS_CONFIG);
      const texts = [...api, ...gh, ...cli].map((c) => c.text);
      expect(
        texts.some((t) => t.includes(entry.match)),
        `${entry.file}: "${entry.match}"`,
      ).toBe(true);
      expect(entry.reason.length).toBeGreaterThan(0);
    }
  });
});

/** A page with one of each kind of drift, and the commands that are fine. */
const DRIFTED = [
  "## Comments",
  "",
  "```bash",
  "curl -X POST https://app.usestratum.dev/api/changes/chg_123/remarks \\",
  '  -H "Authorization: Bearer $STRATUM_TOKEN" \\',
  '  -H "Content-Type: application/json" \\',
  '  -d \'{"body": "Looks good."}\'',
  "curl -X POST https://app.usestratum.dev/api/projects/@acme/billing/issues \\",
  '  -H "Authorization: Bearer $STRATUM_TOKEN" \\',
  '  -H "Content-Type: application/json" \\',
  '  -d \'{"title": "Retry storms", "linkedChange": "chg_123"}\'',
  "stratum change land chg_123",
  "stratum change merge chg_123 --squish",
  "stratum issue close acme/billing",
  "cd stratum/cli && npm run bundle",
  "```",
  "",
  "### Add a Comment",
  "`POST /api/changes/{id}/comments`",
  "",
  "```json",
  '{ "body": "…", "parentId": "cmt_456" }',
  "```",
  "",
  // Fine: another host, the reader's own scripts, a command named in prose,
  // a signed callback and a route that takes a browser session.
  "```bash",
  'curl https://api.cloudflare.com/client/v4/user/tokens/verify -H "Authorization: Bearer $CF_TOKEN"',
  "npm test",
  "cd stratum/cli && npm run build",
  "```",
  "",
  "```yaml",
  "    run: npm run lint",
  "```",
  "",
  "Check it with `stratum policy check`, and read `GET /api/users/me/tokens`.",
  "A runner reports to `POST /api/deploy-reports/{id}`.",
].join("\n");

describe("the checker", () => {
  it("reports a renamed route, unknown body fields, an unknown script and unknown CLI commands", async () => {
    const counts = emptyCounts();
    const problems = await check("fixture.md", DRIFTED, freshFixture, DOCS_CONFIG, counts);
    expect(problems).toEqual([
      expect.stringMatching(/fixture\.md:4: .*\/remarks: no route answers it unauthenticated/),
      expect.stringMatching(/fixture\.md:4: .*\/remarks: no route answers it with the page's/),
      expect.stringMatching(
        /fixture\.md:8: .*\/issues: body field "linkedChange" is read nowhere under src\//,
      ),
      expect.stringMatching(
        /fixture\.md:22: POST \/api\/changes\/\{id\}\/comments: body field "parentId" is read nowhere/,
      ),
      expect.stringMatching(/fixture\.md:15: npm run bundle: no such script in cli\/package\.json/),
      expect.stringMatching(/"stratum change land" is not a command of cli\/src\/index\.ts/),
      expect.stringMatching(/"stratum change merge" has no option --squish/),
      expect.stringMatching(/"stratum issue close" takes 2 argument\(s\), not 1/),
    ]);
    expect(counts).toMatchObject({ otherHosts: 1, npm: 2, npmElsewhere: 1, cli: 4 });
    // The two curls, the endpoint with and without its body, the session
    // route and the signed callback.
    expect(counts.api).toBe(6);

    // An allowlist entry skips the command it matches, and only that one.
    const skipped = await check("fixture.md", DRIFTED, freshFixture, {
      ...DOCS_CONFIG,
      allowlist: [{ file: "fixture.md", match: "/remarks", reason: "fixture" }],
    });
    expect(skipped.some((p) => p.includes("/remarks"))).toBe(false);
    expect(skipped.some((p) => p.includes("linkedChange"))).toBe(true);
  });

  it("reads the CLI's command table from its source", () => {
    const table = cliCommands(
      [
        'program.command("login").option("--host <url>", "Host").option("--read-only", "RO");',
        'const change = program.command("change").description("Manage changes");',
        'change.command("merge <id>").option("--squash", "Squash").requiredOption("-m, --message <m>", "M");',
        'change.command("list <project> [status]");',
      ].join("\n"),
    );
    expect([...table.keys()]).toEqual(["login", "change", "change merge", "change list"]);
    expect(table.get("login")?.options.get("--host")).toBe(true);
    expect(table.get("login")?.options.get("--read-only")).toBe(false);
    expect(table.get("change merge")).toMatchObject({ required: 1, optional: 0 });
    expect(table.get("change merge")?.options.get("-m")).toBe(true);
    expect(table.get("change list")).toMatchObject({ required: 1, optional: 1 });
    // The real CLI's table has the commands the guide documents.
    expect(theCli().has("change create")).toBe(true);
    expect(theCli().has("workspace delete")).toBe(true);
  });

  it("reports an option that needs a value and has none", () => {
    const table = cliCommands(
      [
        'const change = program.command("change").description("Manage changes");',
        'change.command("merge <id>").option("--squash", "Squash").requiredOption("-m, --message <m>", "M").option("--note [text]", "N");',
      ].join("\n"),
    );
    const cli = (text: string) =>
      checkCliCall(
        { file: "fixture.md", line: 1, text, args: text.split(" ").slice(1), inline: false },
        table,
      );
    expect(cli("stratum change merge chg_123 -m")).toEqual([
      expect.stringMatching(/option -m of "stratum change merge" needs a value/),
    ]);
    expect(cli("stratum change merge chg_123 --message")).toEqual([
      expect.stringMatching(/option --message of "stratum change merge" needs a value/),
    ]);
    // A value in the next word, even one that looks like a flag (Commander
    // takes it), or in the same word, is a value.
    expect(cli("stratum change merge chg_123 -m Ship")).toEqual([]);
    expect(cli("stratum change merge -m --squash chg_123")).toEqual([]);
    expect(cli("stratum change merge chg_123 --message=Ship")).toEqual([]);
    // An optional value may be left out, and a flag after it is not its value.
    expect(table.get("change merge")?.options.get("--note")).toBe("optional");
    expect(cli("stratum change merge chg_123 --note")).toEqual([]);
    expect(cli("stratum change merge chg_123 --note --squash")).toEqual([]);
    expect(cli("stratum change merge chg_123 --note why")).toEqual([]);
  });
});
