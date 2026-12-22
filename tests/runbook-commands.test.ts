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
 *   call may fall through to the app's not-found fallback or answer 405, and
 *   the credentialed call may not answer 401 or 403 (a credential the app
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
 * - no command line leaves a quote open, which the shell would wait on.
 *
 * The app runs in-process (`worker.fetch`) on SQLite and in-memory KV and R2.
 * `fetch` is stubbed, so nothing leaves the process, and every credential is a
 * test value minted here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Counts calls to the app's not-found fallback. A request that reaches no
 * route ends there (`app.notFound`); a route that answers 404 on purpose, such
 * as a private project hidden from a stranger or a backup run that does not
 * exist, does not. Telling the two apart is what lets the unauthenticated call
 * count a deliberate 404 as an answer.
 */
const fallback = vi.hoisted(() => ({ hits: 0 }));

vi.mock("../src/ui/pages/error", async (importActual) => {
  const actual = await importActual<typeof import("../src/ui/pages/error")>();
  return {
    ...actual,
    notFoundResponse: (...args: Parameters<typeof actual.notFoundResponse>) => {
      fallback.hits++;
      return actual.notFoundResponse(...args);
    },
  };
});

import worker from "../src/index";
import { createApiToken } from "../src/storage/api-tokens";
import { addOrgMember, createOrg } from "../src/storage/orgs";
import type { Env } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeFakeR2 } from "./helpers/fake-r2";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const ROOT = join(__dirname, "..");

const RUNBOOKS = [
  "docs/developer/forge-mode-cutover.md",
  "docs/runbooks/break-glass-self-hosting.md",
  "docs/runbooks/backup-restore.md",
] as const;

interface AllowlistEntry {
  file: string;
  /** A piece of the command's text. */
  match: string;
  reason: string;
}

/**
 * Commands that are intentionally illustrative, so this test skips them. An
 * entry that matches nothing fails the test, so the list cannot go stale.
 *
 * Empty for now: every command in the three runbooks is meant to be run as
 * written, and each one checks out. Add an entry, with its reason, only for a
 * command that is an illustration rather than an instruction.
 */
const ALLOWLIST: readonly AllowlistEntry[] = [];

const ORIGIN = "https://stratum.test";
const PROJECT = "@acme/app";
const PROJECT_ID = "proj_runbook";
const ORG = "acme";
const MIRROR_REPO = "acme-gh/app";
const RUN_TS = "2026-01-01T00:00:00Z";
const CHANGE_ID = "chg_runbook";
const SAMPLE_SHA = "a".repeat(40);
const ADMIN_KEY = fakeCredential("admin-key-", "r".repeat(32));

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
 * The GitHub REST routes the runbooks call, with the methods each takes. `R`
 * stands for `owner/repo` (or `$REPO`), `V` for any other shell variable.
 */
const GITHUB_ROUTES: ReadonlyArray<{ path: RegExp; methods: readonly string[] }> = [
  { path: /^repos\/R\/rulesets$/, methods: ["GET", "POST"] },
  { path: /^repos\/R\/rulesets\/V$/, methods: ["GET", "PUT", "DELETE"] },
  { path: /^repos\/R\/rules\/branches\/[\w.-]+$/, methods: ["GET"] },
  { path: /^repos\/R\/commits\/[\w.-]+$/, methods: ["GET"] },
  { path: /^repos\/R\/contents\/[\w./-]+$/, methods: ["GET", "PUT", "DELETE"] },
  { path: /^orgs\/[\w.-]+\/teams\/(V|[\w.-]+)$/, methods: ["GET", "PATCH", "DELETE"] },
];

// ---------------------------------------------------------------------------
// Reading the runbooks

interface ApiCall {
  file: string;
  line: number;
  text: string;
  method: string;
  /** The URL as written, placeholders and all. */
  url: string;
  headers: [string, string][];
  /** The body as curl would send it, before placeholders are filled in. */
  body: string | undefined;
  /** A bare `POST /api/...` line, not a command: the test supplies the credential. */
  bare: boolean;
  /** The shell variables the command reads, which the runbook must set. */
  vars: string[];
}

interface NpmScript {
  file: string;
  line: number;
  name: string;
}

interface GhApiCall {
  file: string;
  line: number;
  text: string;
  method: string;
  path: string;
}

interface Commands {
  api: ApiCall[];
  npm: NpmScript[];
  gh: GhApiCall[];
  /** Commands this test could not read, as problems. */
  unreadable: string[];
}

const OPERATORS = ["&&", "||", "$(", "<(", "|", ";", "(", ")"];

/**
 * Stands in for a `$` inside single quotes, which the shell sends as written.
 * Placeholder and credential substitution match only a real `$`, so a
 * single-quoted `$VAR` stays the literal text the shell sends; `literal`
 * turns it back into a `$` once substitution is done.
 */
const QUOTED_DOLLAR = "\uE000";

function literal(text: string): string {
  return text.replaceAll(QUOTED_DOLLAR, "$");
}

interface Words {
  words: string[];
  /** The quote a word opens and never closes: the shell would wait for it. */
  unterminated?: "'" | '"';
}

/**
 * Splits one logical shell line into words and operators, the way the shell
 * would, without expanding anything: quotes are removed, `$VARS` stay as
 * written (a `$` inside single quotes becomes QUOTED_DOLLAR). A `#` that
 * starts a word ends the line.
 */
function shellWords(line: string): Words {
  const out: string[] = [];
  let unterminated: Words["unterminated"];
  let word = "";
  let inWord = false;
  const flush = () => {
    if (inWord) out.push(word);
    word = "";
    inWord = false;
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) unterminated = "'";
      const stop = end === -1 ? line.length : end;
      word += line.slice(i + 1, stop).replaceAll("$", QUOTED_DOLLAR);
      inWord = true;
      i = stop + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length && '"\\$`'.includes(line[i + 1] as string)) {
          word += line[i + 1];
          i += 2;
        } else {
          word += line[i];
          i++;
        }
      }
      if (i >= line.length) unterminated = '"';
      inWord = true;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      word += line[i + 1];
      inWord = true;
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      i++;
      continue;
    }
    if (ch === "#" && !inWord) break;
    const op = OPERATORS.find((o) => line.startsWith(o, i));
    if (op) {
      flush();
      out.push(op);
      i += op.length;
      continue;
    }
    word += ch;
    inWord = true;
    i++;
  }
  flush();
  return unterminated ? { words: out, unterminated } : { words: out };
}

/** The words of each simple command on a line, split at operators. */
function segments(words: string[]): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  for (const word of words) {
    if (OPERATORS.includes(word)) {
      if (current.length) out.push(current);
      current = [];
    } else {
      current.push(word);
    }
  }
  if (current.length) out.push(current);
  // Drop what comes before the command itself: `do curl ...`, `VAR=x cmd`.
  return out.map((segment) => {
    let start = 0;
    while (
      start < segment.length &&
      (/^(do|then|else|elif|if|while|until|!|\{|time)$/.test(segment[start] as string) ||
        /^\w+=/.test(segment[start] as string))
    ) {
      start++;
    }
    return segment.slice(start);
  });
}

const CURL_OPTIONS_WITH_VALUE = new Set([
  "-X",
  "--request",
  "-H",
  "--header",
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "-K",
  "--config",
  "-o",
  "--output",
  "-w",
  "--write-out",
  "-m",
  "--max-time",
]);

function parseCurl(
  args: string[],
  at: { file: string; line: number; text: string },
): ApiCall | string {
  let method: string | undefined;
  let body: string | undefined;
  let url: string | undefined;
  const headers: [string, string][] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (CURL_OPTIONS_WITH_VALUE.has(arg)) {
      const value = args[++i];
      if (value === undefined) return `${arg} has no value`;
      if (arg === "-X" || arg === "--request") method = value;
      else if (arg === "-H" || arg === "--header") {
        const colon = value.indexOf(":");
        if (colon === -1) return `header "${value}" has no colon`;
        headers.push([value.slice(0, colon).trim(), value.slice(colon + 1).trim()]);
      } else if (arg.startsWith("-d") || arg.startsWith("--data")) body = value;
      else if (arg === "-K" || arg === "--config") {
        // The cutover runbook's auth file holds one line:
        // header = "Authorization: Bearer <token>"
        if (value !== "$STRATUM_AUTH") return `-K reads "${value}", which this test does not know`;
        headers.push(["Authorization", "Bearer $STRATUM_TOKEN"]);
      }
    } else if (arg.startsWith("-")) {
      // A flag with no value: -s, -sfS, -i ...
    } else if (url === undefined) {
      url = arg;
    }
  }
  if (url === undefined) return "no URL";
  // curl sends -d data as a form unless told otherwise; so does this test.
  if (body !== undefined && !headers.some(([name]) => name.toLowerCase() === "content-type")) {
    headers.push(["Content-Type", "application/x-www-form-urlencoded"]);
  }
  const vars = new Set(
    args.flatMap((arg) => [...arg.matchAll(/\$\{?(\w+)\}?/g)].map((m) => m[1] as string)),
  );
  return {
    ...at,
    method: method ?? (body !== undefined ? "POST" : "GET"),
    url,
    headers,
    body,
    bare: false,
    vars: [...vars],
  };
}

function parseGhApi(
  args: string[],
  at: { file: string; line: number; text: string },
): GhApiCall | string {
  let method: string | undefined;
  let sendsBody = false;
  let path: string | undefined;
  const withValue = new Set(["-X", "--method", "--jq", "-q", "-H", "--header", "-t", "--template"]);
  const bodyOptions = new Set(["--input", "-f", "-F", "--field", "--raw-field"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "-X" || arg === "--method") method = args[++i];
    else if (withValue.has(arg)) i++;
    else if (bodyOptions.has(arg)) {
      sendsBody = true;
      i++;
    } else if (arg.startsWith("-")) {
      // A flag with no value: -i, --paginate ...
    } else if (path === undefined && !/^\d*>/.test(arg)) {
      path = arg;
    }
  }
  if (path === undefined) return "no path";
  // gh api sends GET, or POST once it has a body, unless told otherwise.
  return { ...at, method: method ?? (sendsBody ? "POST" : "GET"), path };
}

const BARE = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/api\/\S+)/;

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

/** Every command a runbook's text holds. */
function extractCommands(file: string, text: string): Commands {
  const commands: Commands = { api: [], npm: [], gh: [], unreadable: [] };
  const lines = text.split("\n");

  const readCommand = (line: string, at: { file: string; line: number; text: string }) => {
    const { words, unterminated } = shellWords(line);
    const commandsOnLine = segments(words);
    const reads = commandsOnLine.some(
      (segment) => segment[0] === "curl" || (segment[0] === "gh" && segment[1] === "api"),
    );
    if (reads && unterminated) {
      // The shell would wait for the closing quote instead of running the line.
      const quote = unterminated === "'" ? "single" : "double";
      commands.unreadable.push(`${file}:${at.line}: unterminated ${quote} quote in "${at.text}"`);
      return;
    }
    for (const segment of commandsOnLine) {
      if (segment[0] === "curl") {
        const call = parseCurl(segment.slice(1), at);
        if (typeof call === "string") commands.unreadable.push(`${file}:${at.line}: curl ${call}`);
        else commands.api.push(call);
      } else if (segment[0] === "gh" && segment[1] === "api") {
        const call = parseGhApi(segment.slice(2), at);
        if (typeof call === "string")
          commands.unreadable.push(`${file}:${at.line}: gh api ${call}`);
        else commands.gh.push(call);
      }
    }
  };

  // Fenced blocks: logical lines (a trailing backslash continues one), with
  // heredoc bodies skipped.
  let inFence = false;
  let heredocEnd: string | undefined;
  let lastBare: ApiCall | undefined;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      lastBare = undefined;
      continue;
    }
    if (!inFence) {
      for (const span of raw.matchAll(/`([^`]+)`/g)) {
        const code = (span[1] as string).trim();
        const at = { file, line: i + 1, text: code };
        if (/^(curl|gh api)\s/.test(code)) readCommand(code, at);
        const bare = code.match(BARE);
        if (bare && bare[0] === code) {
          commands.api.push({
            ...at,
            method: bare[1] as string,
            url: bare[2] as string,
            headers: [],
            body: undefined,
            bare: true,
            vars: [],
          });
        }
      }
      continue;
    }
    if (heredocEnd !== undefined) {
      if (raw.trim() === heredocEnd) heredocEnd = undefined;
      continue;
    }
    const start = i;
    let logical = raw;
    // A trailing backslash continues the line, and so does a quote still open
    // at its end (the shell keeps reading until it closes), up to the fence.
    while (true) {
      const next = lines[i + 1];
      if (next === undefined || /^\s*(```|~~~)/.test(next)) break;
      if (logical.endsWith("\\")) {
        logical = `${logical.slice(0, -1)} ${next.trim()}`;
      } else if (shellWords(logical).unterminated) {
        logical = `${logical}\n${next}`;
      } else break;
      i++;
    }
    const heredoc = logical.match(/<<-?\s*['"]?(\w+)['"]?/);
    if (heredoc) heredocEnd = heredoc[1];
    const at = { file, line: start + 1, text: logical.trim() };

    const bare = logical.trim().match(BARE);
    if (bare) {
      lastBare = {
        ...at,
        method: bare[1] as string,
        url: bare[2] as string,
        headers: [],
        body: undefined,
        bare: true,
        vars: [],
      };
      commands.api.push(lastBare);
      continue;
    }
    // A JSON line right after a bare request is one of the bodies it takes.
    if (lastBare && logical.trim().startsWith("{")) {
      commands.api.push({
        ...lastBare,
        line: start + 1,
        text: `${lastBare.text} ${logical.trim()}`,
        body: logical.replace(/\s+#.*$/, "").trim(),
      });
      continue;
    }
    lastBare = undefined;
    readCommand(logical, at);
  }

  for (const match of text.matchAll(/\bnpm (run ([\w:.-]+)|test\b)/g)) {
    commands.npm.push({ file, line: lineOf(text, match.index), name: match[2] ?? "test" });
  }
  return commands;
}

/**
 * The shell variables a runbook sets: `NAME=value`, `read -rs NAME` or
 * `for NAME in`. A command that reads one the runbook never sets would run
 * with it empty.
 */
function setVariables(text: string): Set<string> {
  const names = [
    ...text.matchAll(/(?:^|[\s;(])([A-Za-z_]\w*)=/gm),
    ...text.matchAll(/\bread\s+(?:-\w+\s+)*([A-Za-z_]\w*)/g),
    ...text.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\b/g),
  ].map((m) => m[1] as string);
  return new Set(names);
}

// ---------------------------------------------------------------------------
// Checking them

const PLACEHOLDER = /https:\/\/<host>|\$\{\w+\}|\$\w+|<[^<>\s]+>|(?<=\/):\w+/g;

/** Fills in a URL's placeholders, or says which one has no sample. */
function fillUrl(url: string): { url: string } | { problem: string } {
  const unknown = [...url.matchAll(PLACEHOLDER)]
    .map((m) => m[0])
    .filter((p) => PLACEHOLDERS[p] === undefined);
  if (unknown.length) {
    return { problem: `placeholder ${unknown.join(", ")} has no sample value in PLACEHOLDERS` };
  }
  return { url: url.replace(PLACEHOLDER, (p) => PLACEHOLDERS[p] as string) };
}

interface Sent {
  status: number;
  /** The request reached no route and ended in the app's not-found fallback. */
  fellThrough: boolean;
  text: string;
}

interface Fixture {
  env: Env;
  token: string;
}

const logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/**
 * An instance with one org (`acme`), whose admin holds a read_write personal
 * token, and one private org project, `@acme/app`. The instance admin key is a
 * test value.
 */
async function makeFixture(): Promise<Fixture> {
  const sqlite = makeSqliteD1();
  const env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    BACKUPS: makeFakeR2(),
    ADMIN_API_KEY: ADMIN_KEY,
  } as unknown as Env;
  await env.DB.prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
    .bind("usr_admin", "admin@test", "admin", await hashToken("legacy-usr_admin"))
    .run();
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", ORG);
  if (!org.success) throw org.error;
  await addOrgMember(env.DB, logger, org.data.id, "usr_admin", "admin");
  await env.STATE.put(
    "project:@acme:app",
    JSON.stringify({
      id: PROJECT_ID,
      name: "app",
      slug: "app",
      namespace: "@acme",
      ownerId: org.data.id,
      ownerType: "org",
      visibility: "private",
      remote: "https://acct.artifacts.cloudflare.net/git/x/acme__app.git",
      createdAt: new Date().toISOString(),
    }),
  );
  const token = await createApiToken(env.DB, logger, {
    userId: "usr_admin",
    name: "runbook",
    scope: "read_write",
  });
  if (!token.success) throw token.error;
  return { env, token: token.data.plaintext };
}

async function send(
  fixture: Fixture,
  method: string,
  url: string,
  headers: [string, string][],
  body: string | undefined,
): Promise<Sent> {
  const before = fallback.hits;
  const res = await worker.fetch(
    new Request(url, { method, headers, ...(body !== undefined ? { body } : {}) }),
    fixture.env,
    ctx,
  );
  const text = await res.text();
  return { status: res.status, fellThrough: fallback.hits !== before, text: text.slice(0, 200) };
}

/** A value of another JSON type than `value`'s. */
function wrongType(value: unknown): unknown {
  return typeof value === "string" ? 12345 : `not-a-${typeof value}`;
}

/** A body value written as a placeholder, `"<full SHA of the fix commit>"`. */
function fillBodyValue(value: unknown): unknown {
  if (typeof value !== "string" || !/^<.*>$/.test(value)) return value;
  if (/sha/i.test(value)) return SAMPLE_SHA;
  throw new Error(`body placeholder ${value} has no sample value`);
}

/** The problems with one API call; none when it still matches the app. */
async function checkApiCall(fixture: Fixture, call: ApiCall): Promise<string[]> {
  const where = `${call.file}:${call.line}: ${call.method} ${literal(call.url)}`;
  const filled = fillUrl(call.url);
  if ("problem" in filled) return [`${where}: ${filled.problem}`];
  // A bare request line names only the path. A single-quoted `$VAR` is sent
  // as written, which is no URL curl can reach.
  const sentUrl = literal(filled.url);
  const url = URL.canParse(sentUrl, ORIGIN) ? new URL(sentUrl, ORIGIN) : undefined;
  if (
    !url ||
    !/^(\/|https?:)/.test(sentUrl) ||
    url.origin !== ORIGIN ||
    !url.pathname.startsWith("/api/")
  ) {
    return [`${where}: not a Stratum API call this test can check`];
  }

  // The credential, as the runbook passes it; a bare request line gets the
  // one its comment names.
  const secrets: Record<string, string> = {
    $STRATUM_TOKEN: fixture.token,
    $ADMIN_API_KEY: ADMIN_KEY,
    $ADMIN_KEY: ADMIN_KEY,
  };
  const headers: [string, string][] = [];
  for (const [name, value] of call.headers) {
    const unknown = (value.match(/\$\w+/g) ?? []).filter((v) => secrets[v] === undefined);
    if (unknown.length) return [`${where}: header ${name} uses ${unknown.join(", ")}`];
    headers.push([name, literal(value.replace(/\$\w+/g, (v) => secrets[v] as string))]);
  }
  if (call.bare) {
    headers.push(
      url.pathname.startsWith("/api/admin/")
        ? ["X-Admin-API-Key", ADMIN_KEY]
        : ["Authorization", `Bearer ${fixture.token}`],
    );
    if (call.body !== undefined) headers.push(["Content-Type", "application/json"]);
  }
  const isAuth = ([name]: [string, string]) => /^(authorization|x-admin-api-key)$/i.test(name);

  let body: Record<string, unknown> | undefined;
  let rawBody = call.body;
  if (call.body !== undefined) {
    try {
      const parsed: unknown = JSON.parse(literal(call.body.replace(/\$REPO\b/g, MIRROR_REPO)));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [`${where}: the body is not a JSON object`];
      }
      body = Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [key, fillBodyValue(value)]),
      );
      rawBody = JSON.stringify(body);
    } catch (error) {
      return [`${where}: the body cannot be read: ${(error as Error).message}`];
    }
  }

  const problems: string[] = [];
  const unauthenticated = await send(
    fixture,
    call.method,
    url.href,
    headers.filter((h) => !isAuth(h)),
    rawBody,
  );
  const authenticated = await send(fixture, call.method, url.href, headers, rawBody);
  for (const [who, sent] of [
    ["unauthenticated", unauthenticated],
    ["with the runbook's credential", authenticated],
  ] as const) {
    if (sent.fellThrough || sent.status === 405) {
      problems.push(`${where}: no route answers it ${who} (${sent.status} ${sent.text})`);
    }
  }
  // The test's credential is an org admin's, so a 401 or 403 with it means the
  // documented way of signing the request (header name, scheme, token kind)
  // no longer works, even though a route answers. A command that passes no
  // credential at all and gets a 401 or 403 is missing one: the route needs
  // it. A route's own 404 (a private project hidden from a stranger) is an
  // answer, not a refusal.
  if (authenticated.status === 401 || authenticated.status === 403) {
    const sentCredential =
      call.bare ||
      call.headers.some(
        (header) => isAuth(header) || /\$\w+/.test(header[1]) || header[1].includes(QUOTED_DOLLAR),
      );
    problems.push(
      sentCredential
        ? `${where}: the runbook's credential is refused (${authenticated.status} ${authenticated.text})`
        : `${where}: needs a credential the runbook does not pass (${authenticated.status} ${authenticated.text})`,
    );
  }
  if (problems.length || body === undefined) return problems;

  if (authenticated.status === 400) {
    return [`${where}: the documented body is refused (400 ${authenticated.text})`];
  }
  // A field the route reads: the same body with that field's value of the
  // wrong type is refused (the documented body was not, so the 400 is that
  // field's). Where the parser coerces instead of checking types, it must at
  // least name the field.
  for (const [field, value] of Object.entries(body)) {
    const probe = await send(
      fixture,
      call.method,
      url.href,
      headers,
      JSON.stringify({ ...body, [field]: wrongType(value) }),
    );
    if (probe.status === 400) continue;
    const source = ROUTE_SOURCES.find(([path]) => path.test(url.pathname));
    if (!source) {
      problems.push(
        `${where}: body field "${field}" is not type-checked, and ROUTE_SOURCES names no parser to look in`,
      );
      continue;
    }
    const code = readFileSync(join(ROOT, source[1]), "utf8");
    if (!new RegExp(`\\.${field}\\b|\\b${field}\\?:`).test(code)) {
      problems.push(`${where}: body field "${field}" is not read by ${source[1]}`);
    }
  }
  return problems;
}

const scripts = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }
).scripts;

function checkNpmScript(script: NpmScript): string[] {
  return scripts[script.name] === undefined
    ? [`${script.file}:${script.line}: npm run ${script.name}: no such script in package.json`]
    : [];
}

function checkGhApi(call: GhApiCall): string[] {
  const where = `${call.file}:${call.line}: gh api ${call.method} ${call.path}`;
  const normalized = call.path
    .replace(/\?.*$/, "")
    .replace(/^repos\/(\$\{?REPO\}?|[\w.-]+\/[\w.-]+)\//, "repos/R/")
    .replace(/\$\{?\w+\}?/g, "V");
  const route = GITHUB_ROUTES.find(({ path }) => path.test(normalized));
  if (!route) return [`${where}: not the form of a GitHub REST route in GITHUB_ROUTES`];
  if (!route.methods.includes(call.method)) {
    return [`${where}: that route does not take ${call.method}`];
  }
  return [];
}

async function check(
  file: string,
  text: string,
  fixture: Fixture,
  allowlist: readonly AllowlistEntry[] = ALLOWLIST,
): Promise<string[]> {
  const allowed = (command: string) =>
    allowlist.some((entry) => entry.file === file && command.includes(entry.match));
  const commands = extractCommands(file, text);
  const set = setVariables(text);
  const problems = [...commands.unreadable];
  for (const call of commands.api) {
    if (allowed(call.text)) continue;
    for (const name of call.vars) {
      if (!set.has(name)) {
        problems.push(`${file}:${call.line}: $${name} is never set in this runbook`);
      }
    }
    problems.push(...(await checkApiCall(fixture, call)));
  }
  for (const script of commands.npm) problems.push(...checkNpmScript(script));
  for (const call of commands.gh) {
    if (!allowed(call.text)) problems.push(...checkGhApi(call));
  }
  return problems;
}

function runbook(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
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
      expect.stringMatching(/DELETE .*merge-freeze: no route answers it with the runbook's/),
      expect.stringMatching(/\$CHANGE is never set in this runbook/),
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
      expect.stringMatching(/admin\/backup: the runbook's credential is refused \(40[13] /),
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
      expect.stringMatching(/admin\/backup: the runbook's credential is refused \(40[13] /),
      expect.stringMatching(
        /admin\/restore\/drill: needs a credential the runbook does not pass \(40[13] /,
      ),
      expect.stringMatching(/fixture\.md:15: .*rule\/branches\/main: not the form/),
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
