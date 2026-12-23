/**
 * Reads the commands a Markdown page holds and checks each against the app,
 * the scripts, the CLI and GitHub's routes. Shared by the runbook test
 * (`tests/runbook-commands.test.ts`, SI-398) and the user guide and API
 * reference test (`tests/docs-commands.test.ts`, SI-409).
 *
 * A test that uses `send` or `check` must mock `src/ui/pages/error` so its
 * `notFoundResponse` counts into `./not-found-counter`; that is how a request
 * that reached no route is told from a route's own 404. It must also stub
 * `fetch`, so nothing leaves the process: `send` puts the fixture's own
 * network (its Artifacts remotes and a scripted GitHub API) in front of that
 * stub for the length of each request.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import git from "isomorphic-git";
import worker from "../../src/index";
import { SESSION_COOKIE } from "../../src/services/second-factor";
import { createApiToken } from "../../src/storage/api-tokens";
import { linkInstallation, upsertInstallation } from "../../src/storage/github-installations";
import { addOrgMember, createOrg } from "../../src/storage/orgs";
import { createSession } from "../../src/storage/sessions";
import type { Env } from "../../src/types";
import { hashToken } from "../../src/utils/crypto";
import type { Logger } from "../../src/utils/logger";
import { commitFiles, type FakeArtifacts, makeFakeArtifacts } from "./fake-artifacts-namespace";
import { fakeCredential, pemBlock } from "./fake-credential";
import { FakeGitRemote } from "./fake-git-server";
import { makeFakeKV } from "./fake-kv";
import { makeFakeR2 } from "./fake-r2";
import { fallback } from "./not-found-counter";
import { makeSqliteD1 } from "./sqlite-d1";

export const ROOT = join(__dirname, "..", "..");

export const ORIGIN = "https://stratum.test";
export const PROJECT = "@acme/app";
export const PROJECT_ID = "proj_runbook";
export const ORG = "acme";
export const MIRROR_REPO = "acme-gh/app";
export const RUN_TS = "2026-01-01T00:00:00Z";
export const CHANGE_ID = "chg_runbook";
export const SAMPLE_SHA = "a".repeat(40);
export const ADMIN_KEY = fakeCredential("admin-key-", "r".repeat(32));
/** The GitHub App installation the pages' examples name, linked to the org. */
export const INSTALLATION_ID = 777;

export interface AllowlistEntry {
  file: string;
  /** A piece of the command's text. */
  match: string;
  reason: string;
}

/** Which `npm` commands on a page run Stratum's own scripts. */
export type NpmScope =
  /** Every `npm run X` and `npm test` in the text names a script of the repository root. */
  | "every-mention"
  /**
   * Only one in a fenced block after `cd stratum` or `cd stratum/<dir>` does,
   * checked in that directory's package.json. The rest are the reader's own
   * project's scripts (a CI step, a default test command), which no file here
   * holds.
   */
  | "after-cd-into-repo";

export interface ExtractOptions {
  npm: NpmScope;
  /**
   * The API reference's form: an endpoint on a line of its own,
   * `` `POST /api/...` ``, followed in its section by its request body, as a
   * fenced `json` block or a `Body: `{...}`` line. The first fenced block after
   * the endpoint, before the next heading, is its body when it is JSON.
   */
  bodyBlocks: boolean;
}

export interface CheckConfig extends ExtractOptions {
  /**
   * Commands that are intentionally illustrative, so the check skips them. A
   * test should fail on an entry that matches nothing, so the list cannot go
   * stale.
   */
  allowlist: readonly AllowlistEntry[];
  /**
   * The sample value for each placeholder a URL or body uses. A page that adds
   * a new one fails until it has a sample, rather than being checked with the
   * placeholder left in.
   */
  placeholders: Readonly<Record<string, string>>;
  /** Origins written out on a page that stand for a Stratum instance. */
  stratumOrigins: readonly string[];
  /**
   * A `curl` to any other host is the reader's own (their app, Cloudflare's
   * API): `skip` leaves it alone, `report` reports it as one this check cannot
   * read.
   */
  otherHosts: "skip" | "report";
  /** Paths outside `/api/` that are also the Stratum API, such as `/mcp`. */
  extraApiPaths: readonly RegExp[];
  /** Every shell variable a command reads must be set on the same page. */
  requireSetVariables: boolean;
  /**
   * Credentials as a page writes them, a variable or a sample token, and the
   * test credential each stands for: an org admin's read_write personal token,
   * or the instance admin key.
   */
  credentials: Readonly<Record<string, "token" | "admin">>;
  /**
   * How a bare endpoint line, which names no credential, is signed. `by-path`:
   * the admin key for `/api/admin/...`, the personal token elsewhere, and a
   * refusal is reported (a runbook's admin step must work with the admin
   * key). `any-that-works`: the personal token, then a browser session, then
   * the admin key, the first one the route accepts; a refusal of all three is
   * reported unless the route refused a signed callback's signature, which
   * none of them can make.
   */
  bareCredentials: "by-path" | "any-that-works";
  /**
   * Rewrites of a URL (and a body) as written, before placeholders are
   * filled: a sample namespace the fixture's user owns, or a placeholder whose
   * sample depends on the route (a secret's name is not a workspace's).
   */
  rewrites: ReadonlyArray<readonly [pattern: RegExp, replacement: string]>;
  /** Sample values for illustrative values in a documented body, such as `"0f1e2d3c-…"`. */
  bodyValues: Readonly<Record<string, unknown>>;
  /** Where to look for a body field that the route does not type-check. */
  routeSources: ReadonlyArray<readonly [path: RegExp, file: string]>;
  /**
   * Where no `routeSources` entry matches the path: look for the field
   * anywhere under `src/` instead of reporting it.
   */
  searchAllSources: boolean;
  /** Check `stratum ...` commands against the CLI's command table. */
  checkCli: boolean;
}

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
// Reading a page

export interface ApiCall {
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
  /** The shell variables the command reads, which a runbook must set. */
  vars: string[];
}

export interface NpmScript {
  file: string;
  line: number;
  name: string;
  /** The package's directory, relative to the repository root ("" for the root). */
  dir: string;
}

export interface GhApiCall {
  file: string;
  line: number;
  text: string;
  method: string;
  path: string;
}

export interface CliCall {
  file: string;
  line: number;
  text: string;
  /** The words after `stratum`, quotes removed. */
  args: string[];
  /**
   * Named in a sentence's code span, not given as a command to run: prose may
   * name `stratum policy check` without its arguments.
   */
  inline: boolean;
}

export interface Commands {
  api: ApiCall[];
  npm: NpmScript[];
  /** `npm run` and `npm test` that run the reader's own project's scripts. */
  npmElsewhere: number;
  gh: GhApiCall[];
  cli: CliCall[];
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
export const QUOTED_DOLLAR = "\uE000";

export function literal(text: string): string {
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
export function shellWords(line: string): Words {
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
  "--retry",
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
const FENCE = /^\s*(```|~~~)/;

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

/**
 * The directory a `cd` moves to, relative to the repository root, when it is
 * the repository (`cd stratum`, `cd stratum/cli`) or a directory inside one
 * already entered; undefined for anywhere else.
 */
function cdInto(current: string | undefined, target: string | undefined): string | undefined {
  if (target === undefined) return undefined;
  const repo = target.match(/^(?:\.\/)?stratum(?:\/(.*?))?\/?$/);
  if (repo) return repo[1] ?? "";
  if (current === undefined || target.startsWith("/") || target.includes("$")) return undefined;
  if (target === "..") return current.split("/").slice(0, -1).join("/");
  const dir = target.replace(/\/$/, "");
  return current ? `${current}/${dir}` : dir;
}

/** Every command a page's text holds. */
export function extractCommands(
  file: string,
  text: string,
  options: ExtractOptions = { npm: "every-mention", bodyBlocks: false },
): Commands {
  const commands: Commands = {
    api: [],
    npm: [],
    npmElsewhere: 0,
    gh: [],
    cli: [],
    unreadable: [],
  };
  const lines = text.split("\n");
  /** Where a fenced block's `cd` has taken the reader, if into the repository. */
  let cwd: string | undefined;

  const readCommand = (
    line: string,
    at: { file: string; line: number; text: string },
    inline: boolean,
  ) => {
    const { words, unterminated } = shellWords(line);
    const commandsOnLine = segments(words);
    const reads = commandsOnLine.some(
      (segment) =>
        segment[0] === "curl" ||
        segment[0] === "stratum" ||
        (segment[0] === "gh" && segment[1] === "api"),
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
      } else if (segment[0] === "stratum") {
        commands.cli.push({ ...at, args: segment.slice(1), inline });
      } else if (!inline && options.npm === "after-cd-into-repo") {
        if (segment[0] === "cd") cwd = cdInto(cwd, segment[1]);
        if (segment[0] !== "npm") continue;
        const name = segment[1] === "test" ? "test" : segment[1] === "run" ? segment[2] : undefined;
        if (name === undefined) continue;
        if (cwd === undefined) commands.npmElsewhere++;
        else commands.npm.push({ file, line: at.line, name, dir: cwd });
      }
    }
  };

  /** An endpoint line of the API reference waiting for its body. */
  let endpoint: ApiCall | undefined;
  const takeBody = (body: string, line: number) => {
    if (!endpoint) return;
    commands.api.push({
      ...endpoint,
      line,
      text: `${endpoint.text} ${body.replace(/\s+/g, " ")}`,
      body,
    });
    endpoint = undefined;
  };

  // Fenced blocks: logical lines (a trailing backslash continues one), with
  // heredoc bodies skipped.
  let inFence = false;
  let heredocEnd: string | undefined;
  let lastBare: ApiCall | undefined;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    if (FENCE.test(raw)) {
      inFence = !inFence;
      lastBare = undefined;
      cwd = undefined;
      if (inFence && endpoint) {
        // Only the first fenced block after an endpoint can be its body, and
        // only when it is JSON.
        if (/^\s*(```|~~~)\s*json\s*$/.test(raw)) {
          let end = i + 1;
          while (end < lines.length && !FENCE.test(lines[end] as string)) end++;
          takeBody(
            lines
              .slice(i + 1, end)
              .join("\n")
              .trim(),
            i + 2,
          );
          i = end;
          inFence = false;
        }
        endpoint = undefined;
      }
      continue;
    }
    if (!inFence) {
      // A heading ends the endpoint's section, and a section that says the
      // call takes no body, or starts on what it returns, has none to read.
      if (/^#/.test(raw) || /\bno (request )?body\b|^(Returns|Answers)\b/i.test(raw)) {
        endpoint = undefined;
      }
      for (const span of raw.matchAll(/`([^`]+)`/g)) {
        const code = (span[1] as string).trim();
        const at = { file, line: i + 1, text: code };
        if (/^(curl|gh api|stratum)\s/.test(code)) readCommand(code, at, true);
        const bare = code.match(BARE);
        if (bare && bare[0] === code) {
          const call: ApiCall = {
            ...at,
            method: bare[1] as string,
            url: bare[2] as string,
            headers: [],
            body: undefined,
            bare: true,
            vars: [],
          };
          commands.api.push(call);
          if (options.bodyBlocks && raw.trim() === `\`${code}\`` && call.method !== "GET") {
            endpoint = call;
          }
        }
      }
      // The API reference's one-line form: Body: `{ "name": "fix-retries" }`.
      const inlineBody = endpoint && raw.match(/^Body:\s*`(\{[^`]*\})`/);
      if (inlineBody) takeBody(inlineBody[1] as string, i + 1);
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
      if (next === undefined || FENCE.test(next)) break;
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
    readCommand(logical, at, false);
  }

  if (options.npm === "every-mention") {
    for (const match of text.matchAll(/\bnpm (run ([\w:.-]+)|test\b)/g)) {
      commands.npm.push({
        file,
        line: lineOf(text, match.index),
        name: match[2] ?? "test",
        dir: "",
      });
    }
  }
  return commands;
}

/**
 * The shell variables a page sets: `NAME=value`, `read -rs NAME` or
 * `for NAME in`. A command that reads one the page never sets would run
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
// The CLI's command table

export interface CliCommand {
  /** `login`, or `change create` for a subcommand. */
  name: string;
  required: number;
  optional: number;
  variadic: boolean;
  /**
   * Each flag (`-m`, `--message`) and whether it takes a value: `true` for a
   * required one (`<value>`), `"optional"` for `[value]`, `false` for none.
   */
  options: Map<string, boolean | "optional">;
}

/**
 * The commands `cli/src/index.ts` registers with Commander, read from its
 * source: `program.command("x <arg>")` for a command, and
 * `const g = program.command("g")` then `g.command("y")` for a group's
 * subcommand, each with the `.option` and `.requiredOption` calls that follow
 * it. Reading the source, rather than loading it, keeps the CLI's own
 * `program.parse()` from running.
 */
export function cliCommands(source: string): Map<string, CliCommand> {
  const groups = new Map<string, string>();
  for (const m of source.matchAll(/const\s+(\w+)\s*=\s*program\s*\.command\(\s*"(\w+)"\s*\)/g)) {
    groups.set(m[1] as string, m[2] as string);
  }
  const calls = [...source.matchAll(/(\w+)\s*\.command\(\s*"([^"]+)"\s*\)/g)];
  const table = new Map<string, CliCommand>();
  calls.forEach((call, index) => {
    const receiver = call[1] as string;
    const [word, ...args] = (call[2] as string).split(/\s+/) as [string, ...string[]];
    const prefix = receiver === "program" ? "" : groups.get(receiver);
    if (prefix === undefined) return;
    const name = prefix ? `${prefix} ${word}` : word;
    const end = calls[index + 1]?.index ?? source.length;
    const options = new Map<string, boolean | "optional">([
      ["-h", false],
      ["--help", false],
    ]);
    for (const option of source
      .slice(call.index, end)
      .matchAll(/\.(?:option|requiredOption)\(\s*"([^"]+)"/g)) {
      const spec = option[1] as string;
      const takesValue = /</.test(spec) ? true : /\[/.test(spec) ? "optional" : false;
      for (const flag of spec.split(/[\s,|]+/).filter((f) => f.startsWith("-"))) {
        options.set(flag, takesValue);
      }
    }
    table.set(name, {
      name,
      required: args.filter((a) => a.startsWith("<")).length,
      optional: args.filter((a) => a.startsWith("[")).length,
      variadic: args.some((a) => a.includes("...")),
      options,
    });
  });
  return table;
}

let cliTable: Map<string, CliCommand> | undefined;

export function theCli(): Map<string, CliCommand> {
  cliTable ??= cliCommands(readFileSync(join(ROOT, "cli/src/index.ts"), "utf8"));
  return cliTable;
}

/** The problems with one `stratum ...` command; none when the CLI takes it. */
export function checkCliCall(call: CliCall, table: Map<string, CliCommand> = theCli()): string[] {
  const where = `${call.file}:${call.line}: ${literal(call.text)}`;
  const args = call.args.map(literal);
  const [first, second] = args;
  if (first === undefined) return call.inline ? [] : [`${where}: names no command`];
  if (/^(-V|--version|-h|--help)$/.test(first)) return [];
  const isGroup = [...table.keys()].some((name) => name.startsWith(`${first} `));
  let command: CliCommand | undefined;
  let rest: string[];
  if (isGroup) {
    // Prose may name a group alone, `stratum account`, which shows its help.
    if (second === undefined) return call.inline ? [] : [`${where}: names no subcommand`];
    command = table.get(`${first} ${second}`);
    if (!command) {
      return [`${where}: "stratum ${first} ${second}" is not a command of cli/src/index.ts`];
    }
    rest = args.slice(2);
  } else {
    command = table.get(first);
    if (!command) return [`${where}: "stratum ${first}" is not a command of cli/src/index.ts`];
    rest = args.slice(1);
  }
  const problems: string[] = [];
  let positional = 0;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg.startsWith("-") && arg !== "-") {
      const [flag, value] = arg.split("=", 2) as [string, string | undefined];
      const takesValue = command.options.get(flag);
      if (takesValue === undefined) {
        problems.push(`${where}: "stratum ${command.name}" has no option ${flag}`);
      } else if (value !== undefined || takesValue === false) {
        // The value, if any, is in the same word.
      } else if (takesValue === "optional") {
        // Commander takes the next word as the value only if it is not a flag.
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("-")) i++;
      } else if (i + 1 >= rest.length) {
        // Commander takes the next word whatever it is, so only a flag at the
        // end has no value.
        problems.push(`${where}: option ${flag} of "stratum ${command.name}" needs a value`);
      } else {
        i++;
      }
    } else {
      positional++;
    }
  }
  // Prose may name a command without its arguments: `stratum policy check`.
  const most = command.variadic ? Number.POSITIVE_INFINITY : command.required + command.optional;
  if ((positional < command.required && !call.inline) || positional > most) {
    const takes = most === command.required ? `${most}` : `${command.required} to ${most}`;
    problems.push(
      `${where}: "stratum ${command.name}" takes ${takes} argument(s), not ${positional}`,
    );
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Checking the API calls

const PLACEHOLDER = /https:\/\/<host>|\$\{\w+\}|\$\w+|<[^<>\s]+>|\{\w+\}|(?<=\/):\w+/g;

/** Fills in a URL's placeholders, or says which one has no sample. */
function fillUrl(
  url: string,
  placeholders: Readonly<Record<string, string>>,
): { url: string } | { problem: string } {
  const unknown = [...url.matchAll(PLACEHOLDER)]
    .map((m) => m[0])
    .filter((p) => placeholders[p] === undefined);
  if (unknown.length) {
    return { problem: `placeholder ${unknown.join(", ")} has no sample value` };
  }
  return { url: url.replace(PLACEHOLDER, (p) => placeholders[p] as string) };
}

export interface Sent {
  status: number;
  /** The request reached no route and ended in the app's not-found fallback. */
  fellThrough: boolean;
  text: string;
}

export interface Fixture {
  env: Env;
  /** The org admin's read_write personal API token. */
  token: string;
  /** A browser session of the same user, signed in just now. */
  session: string;
  /** The Artifacts binding's repositories, one per project. */
  artifacts: FakeArtifacts;
  /**
   * The instance's network: the Artifacts git remotes and the GitHub API
   * answer here; anything else goes to `outside`, the test's stubbed `fetch`.
   */
  network(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    outside: typeof fetch,
  ): Promise<Response>;
}

export interface FixtureOptions {
  /** Other projects to hold: `@acme/...` the org's, `@admin/...` the user's own. */
  projects?: readonly string[];
  /** Open changes to hold: id and project. */
  changes?: ReadonlyArray<readonly [id: string, project: string]>;
  /** Comments by the user to hold: id and change. */
  comments?: ReadonlyArray<readonly [id: string, change: string]>;
  /** Make the fixture's user the instance administrator (`ADMIN_EMAIL`). */
  userIsInstanceAdmin?: boolean;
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

/** Random bytes as hex: a test-only secret, made at runtime. */
function randomSecret(bytes = 32): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface Secrets {
  appPrivateKey: string;
  appClientSecret: string;
  ssoEncryptionSecret: string;
  deploySecretKey: string;
}

let secrets: Promise<Secrets> | undefined;

/**
 * The instance's test-only secrets, made once per test file: the GitHub App's
 * private key (an RSA key generated here, PKCS#8 as the App needs), its OAuth
 * client secret, and the keys SSO and the deploy secret store derive theirs
 * from. No secret sits in the source.
 */
function testSecrets(): Promise<Secrets> {
  secrets ??= (async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const der = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
    let binary = "";
    for (const byte of new Uint8Array(der)) binary += String.fromCharCode(byte);
    return {
      appPrivateKey: pemBlock("PRIVATE KEY", (btoa(binary).match(/.{1,64}/g) ?? []).join("\n")),
      appClientSecret: randomSecret(20),
      ssoEncryptionSecret: randomSecret(),
      deploySecretKey: randomSecret(),
    };
  })();
  return secrets;
}

/**
 * What every project's repository holds: on `main`, the files the pages read
 * back (`.stratum/policy.yaml`, `.stratum/ci.yaml`); a `trunk` branch at the
 * same commit; and a tag. An import clones it too.
 */
let seed: Promise<FakeGitRemote> | undefined;

function seedRepository(): Promise<FakeGitRemote> {
  seed ??= (async () => {
    const remote = new FakeGitRemote();
    await remote.init();
    const sha = await commitFiles(
      remote,
      {
        "README.md": "# app\n",
        ".stratum/policy.yaml": "gates: []\n",
        ".stratum/ci.yaml": "jobs: {}\n",
      },
      "Initial commit",
    );
    const { fs, dir } = remote.repo;
    await git.tag({ fs, dir, ref: "v1.0.0", object: sha });
    // The branch the API reference's branch example starts from.
    await git.branch({ fs, dir, ref: "trunk", object: sha });
    return remote;
  })();
  return seed;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * GitHub's API, as far as the documented calls reach it: every repository is
 * public, the GitHub App is installed on it (installation
 * {@link INSTALLATION_ID}) and mints a token for it. Anything else is
 * GitHub's 404.
 */
function fakeGitHub(url: URL, init: RequestInit | undefined): Response {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname)) {
    return json({ id: INSTALLATION_ID, account: { login: url.pathname.split("/")[2] } });
  }
  const repo = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/);
  if (method === "GET" && repo) {
    return json({
      id: 4242,
      name: repo[2],
      full_name: `${repo[1]}/${repo[2]}`,
      private: false,
      visibility: "public",
      default_branch: "main",
      size: 12,
    });
  }
  if (method === "POST" && url.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`) {
    return json(
      {
        token: fakeCredential("installation-", randomSecret(18)),
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: { contents: "write" },
      },
      201,
    );
  }
  return json({ message: "Not Found" }, 404);
}

/**
 * An instance with one org (`acme`), whose admin holds a read_write personal
 * token and a browser session, and one private org project,
 * `@acme/app`, plus any other `@acme` projects and changes named. Each
 * project's code is an Artifacts repository holding the seed files. The
 * GitHub App is configured and its installation is linked to the org; SSO and
 * the deploy secret store have their keys. Every secret is a test value.
 */
export async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const { projects = [], changes = [], comments = [], userIsInstanceAdmin = false } = options;
  const keys = await testSecrets();
  const source = await seedRepository();
  // An import clones whatever GitHub repository the page names: the seed.
  const artifacts = makeFakeArtifacts((url) =>
    /^https:\/\/github\.com\//.test(url) ? source : undefined,
  );
  const sqlite = makeSqliteD1();
  const env = {
    DB: sqlite.db,
    STATE: makeFakeKV(),
    BACKUPS: makeFakeR2(),
    ARTIFACTS: artifacts.binding,
    ADMIN_API_KEY: ADMIN_KEY,
    APP_URL: ORIGIN,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: keys.appPrivateKey,
    GITHUB_APP_CLIENT_ID: "Iv1.docs-check",
    GITHUB_APP_CLIENT_SECRET: keys.appClientSecret,
    SSO_ENCRYPTION_SECRET: keys.ssoEncryptionSecret,
    DEPLOY_SECRET_KEY: keys.deploySecretKey,
    ...(userIsInstanceAdmin ? { ADMIN_EMAIL: "admin@test" } : {}),
  } as unknown as Env;
  // The user has a GitHub account connected, which linking an installation needs.
  await env.DB.prepare(
    "INSERT INTO users (id, email, username, token_hash, github_id) VALUES (?, ?, ?, ?, ?)",
  )
    .bind("usr_admin", "admin@test", "admin", await hashToken("legacy-usr_admin"), "1001")
    .run();
  const org = await createOrg(env.DB, logger, "usr_admin", "Acme", ORG);
  if (!org.success) throw org.error;
  await addOrgMember(env.DB, logger, org.data.id, "usr_admin", "admin");
  const installed = await upsertInstallation(
    env.DB,
    {
      installationId: INSTALLATION_ID,
      accountLogin: "acme-gh",
      accountId: "4242",
      accountType: "Organization",
    },
    logger,
  );
  if (!installed.success) throw installed.error;
  const linked = await linkInstallation(
    env.DB,
    INSTALLATION_ID,
    { type: "org", id: org.data.id },
    "usr_admin",
    logger,
  );
  if (!linked.success) throw linked.error;
  for (const ref of [PROJECT, ...projects]) {
    const [namespace, slug] = ref.split("/") as [string, string];
    const owned = namespace === `@${ORG}`;
    if (!owned && namespace !== "@admin") throw new Error(`no owner for ${ref}`);
    const repoName = `${namespace.slice(1)}__${slug}`;
    // The project's repository, a copy of the seed (made as an import is).
    const created = await artifacts.binding.import({
      source: { url: "https://github.com/acme-gh/app" },
      target: { name: repoName },
    });
    await env.STATE.put(
      `project:${namespace}:${slug}`,
      JSON.stringify({
        id: ref === PROJECT ? PROJECT_ID : `proj_${slug}`,
        name: slug,
        slug,
        namespace,
        ownerId: owned ? org.data.id : "usr_admin",
        ownerType: owned ? "org" : "user",
        visibility: "private",
        remote: created.remote,
        createdAt: new Date().toISOString(),
      }),
    );
  }
  for (const [id, project] of changes) {
    const slug = project.split("/")[1] as string;
    await env.DB.prepare(
      "INSERT INTO changes (id, project, project_id, workspace, status) VALUES (?, ?, ?, ?, 'open')",
    )
      .bind(id, project, project === PROJECT ? PROJECT_ID : `proj_${slug}`, "fix-retries")
      .run();
  }
  for (const [id, change] of comments) {
    await env.DB.prepare(
      "INSERT INTO change_comments (id, change_id, author_type, author_id, body, created_at) VALUES (?, ?, 'user', 'usr_admin', 'A comment', datetime('now'))",
    )
      .bind(id, change)
      .run();
  }
  const token = await createApiToken(env.DB, logger, {
    userId: "usr_admin",
    name: "runbook",
    scope: "read_write",
  });
  if (!token.success) throw token.error;
  const session = await createSession(env.DB, "usr_admin", logger);
  if (!session.success) throw session.error;
  return {
    env,
    token: token.data.plaintext,
    session: session.data.id,
    artifacts,
    network(input, init, outside) {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const fromArtifacts = artifacts.serve(url, init);
      if (fromArtifacts) return fromArtifacts;
      if (url.host === "api.github.com") return Promise.resolve(fakeGitHub(url, init));
      return outside(input, init);
    },
  };
}

/**
 * Sends one request to the app. For its length the instance's network stands
 * in for `fetch`, so the app reaches its Artifacts remotes and GitHub, and
 * anything else still goes to the test's stub.
 */
export async function send(
  fixture: Fixture,
  method: string,
  url: string,
  headers: [string, string][],
  body: string | undefined,
): Promise<Sent> {
  const before = fallback.hits;
  const outside = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fixture.network(input, init, outside)) as typeof fetch;
  try {
    const res = await worker.fetch(
      new Request(url, { method, headers, ...(body !== undefined ? { body } : {}) }),
      fixture.env,
      ctx,
    );
    // An event stream stays open for as long as the import it reports runs:
    // its status is the answer, and its body is not read.
    if (res.headers.get("content-type")?.includes("text/event-stream")) {
      await res.body?.cancel();
      return { status: res.status, fellThrough: fallback.hits !== before, text: "(event stream)" };
    }
    const text = await res.text();
    return { status: res.status, fellThrough: fallback.hits !== before, text: text.slice(0, 200) };
  } finally {
    globalThis.fetch = outside;
  }
}

/** A value of another JSON type than `value`'s. */
function wrongType(value: unknown): unknown {
  return typeof value === "string" ? 12345 : `not-a-${typeof value}`;
}

/** A body value written as a placeholder, `"<full SHA of the fix commit>"`. */
function fillBodyValue(value: unknown, samples: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string" && value in samples) return samples[value];
  if (typeof value !== "string" || !/^<.*>$/.test(value)) return value;
  if (/sha/i.test(value)) return SAMPLE_SHA;
  throw new Error(`body placeholder ${value} has no sample value`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let allSources: string[] | undefined;

/** Every `.ts` and `.tsx` file under `src/`, read once. */
function sourcesUnderSrc(): string[] {
  if (allSources) return allSources;
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name)) out.push(readFileSync(join(ROOT, path), "utf8"));
    }
  };
  walk("src");
  allSources = out;
  return out;
}

/**
 * Whether a call goes to a Stratum instance: a bare path, an origin the
 * config names, or a placeholder whose sample is the test's origin.
 */
function toStratum(url: string, config: CheckConfig): boolean {
  if (url.startsWith("/")) return true;
  if (config.stratumOrigins.some((origin) => url.startsWith(origin))) return true;
  const first = url.match(PLACEHOLDER)?.[0];
  return first !== undefined && url.startsWith(first) && config.placeholders[first] === ORIGIN;
}

/**
 * The problems with one API call; none when it still matches the app.
 * Undefined when the call goes to another host and the config skips those.
 */
export async function checkApiCall(
  fixture: Fixture,
  call: ApiCall,
  config: CheckConfig,
): Promise<string[] | undefined> {
  const where = `${call.file}:${call.line}: ${call.method} ${literal(call.url)}`;
  if (config.otherHosts === "skip" && !toStratum(call.url, config)) return undefined;
  let written = call.url;
  for (const [pattern, replacement] of config.rewrites) {
    written = written.replace(pattern, replacement);
  }
  for (const origin of config.stratumOrigins) {
    if (written.startsWith(origin)) written = ORIGIN + written.slice(origin.length);
  }
  const filled = fillUrl(written, config.placeholders);
  if ("problem" in filled) return [`${where}: ${filled.problem}`];
  // A bare request line names only the path. A single-quoted `$VAR` is sent
  // as written, which is no URL curl can reach.
  const sentUrl = literal(filled.url);
  const url = URL.canParse(sentUrl, ORIGIN) ? new URL(sentUrl, ORIGIN) : undefined;
  if (
    !url ||
    !/^(\/|https?:)/.test(sentUrl) ||
    url.origin !== ORIGIN ||
    !(
      url.pathname.startsWith("/api/") ||
      config.extraApiPaths.some((path) => path.test(url.pathname))
    )
  ) {
    return [`${where}: not a Stratum API call this test can check`];
  }

  // The credential, as the page passes it; a bare request line gets the one
  // its path needs.
  const secrets = new Map(
    Object.entries(config.credentials).map(([written, kind]) => [
      written,
      kind === "admin" ? ADMIN_KEY : fixture.token,
    ]),
  );
  const credential = new RegExp(
    [...secrets.keys()]
      .sort((a, b) => b.length - a.length)
      .map((k) => `${escapeRegExp(k)}\\b`)
      .join("|") || "(?!)",
    "g",
  );
  const headers: [string, string][] = [];
  for (const [name, value] of call.headers) {
    const replaced = value.replace(credential, (v) => secrets.get(v) as string);
    const unknown = replaced.match(/\$\w+/g) ?? [];
    if (unknown.length) return [`${where}: header ${name} uses ${unknown.join(", ")}`];
    headers.push([name, literal(replaced)]);
  }
  if (call.bare && call.body !== undefined) headers.push(["Content-Type", "application/json"]);
  const isAuth = ([name]: [string, string]) =>
    /^(authorization|x-admin-api-key|cookie|origin)$/i.test(name);
  /** The credentials to sign a bare line with, in the order they are tried. */
  const signed: [string, string][][] = !call.bare
    ? [headers]
    : config.bareCredentials === "by-path"
      ? [
          [
            ...headers,
            url.pathname.startsWith("/api/admin/")
              ? ["X-Admin-API-Key", ADMIN_KEY]
              : ["Authorization", `Bearer ${fixture.token}`],
          ],
        ]
      : [
          [...headers, ["Authorization", `Bearer ${fixture.token}`]],
          [...headers, ["Cookie", `${SESSION_COOKIE}=${fixture.session}`], ["Origin", ORIGIN]],
          [...headers, ["X-Admin-API-Key", ADMIN_KEY]],
        ];

  let body: Record<string, unknown> | undefined;
  let rawBody = call.body;
  if (call.body !== undefined) {
    try {
      let withValues = call.body.replace(/\$\w+\b/g, (v) => config.placeholders[v] ?? v);
      for (const [pattern, replacement] of config.rewrites) {
        withValues = withValues.replace(pattern, replacement);
      }
      const parsed: unknown = JSON.parse(literal(withValues));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [`${where}: the body is not a JSON object`];
      }
      body = Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [
          key,
          fillBodyValue(value, config.bodyValues),
        ]),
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
  const refused = (sent: Sent) => sent.status === 401 || sent.status === 403;
  let used = signed[0] as [string, string][];
  let authenticated = await send(fixture, call.method, url.href, used, rawBody);
  for (const next of signed.slice(1)) {
    if (!refused(authenticated)) break;
    const tried = await send(fixture, call.method, url.href, next, rawBody);
    if (!refused(tried)) {
      authenticated = tried;
      used = next;
    }
  }
  for (const [who, sent] of [
    ["unauthenticated", unauthenticated],
    ["with the page's credential", authenticated],
  ] as const) {
    if (sent.fellThrough || sent.status === 405) {
      problems.push(`${where}: no route answers it ${who} (${sent.status} ${sent.text})`);
    }
    // The fixture holds every binding and secret the documented routes need
    // (SI-416), so a server error is the route failing, not the test app
    // missing a piece: a bug, or a page documenting a call that cannot work.
    if (sent.status >= 500) {
      problems.push(`${where}: answers ${sent.status} ${who} (${sent.text})`);
    }
  }
  // The test's credential is an org admin's, so a 401 or 403 with it means the
  // documented way of signing the request (header name, scheme, token kind)
  // no longer works, even though a route answers. A command that passes no
  // credential at all and gets a 401 or 403 is missing one: the route needs
  // it. A route's own 404 (a private project hidden from a stranger) is an
  // answer, not a refusal.
  // A signed callback (a CI runner's or deploy job's report) is refused for a
  // signature none of the test's credentials can make; the route answered.
  const signatureRefused = call.bare && authenticated.text.includes('"code":"INVALID_SIGNATURE"');
  if (refused(authenticated) && !signatureRefused) {
    const sentCredential =
      call.bare ||
      call.headers.some(
        (header) => isAuth(header) || /\$\w+/.test(header[1]) || header[1].includes(QUOTED_DOLLAR),
      );
    problems.push(
      sentCredential
        ? `${where}: the page's credential is refused (${authenticated.status} ${authenticated.text})`
        : `${where}: needs a credential the page does not pass (${authenticated.status} ${authenticated.text})`,
    );
  }
  if (problems.length || body === undefined) return problems;

  if (authenticated.status === 400) {
    return [`${where}: the documented body is refused (400 ${authenticated.text})`];
  }
  // A field the route reads: the same body with that field's value of the
  // wrong type is refused (the documented body was not, so the 400 is that
  // field's). Where the parser coerces instead of checking types, or the
  // route answers before it reads the body (a 404 for a change the fixture
  // does not hold), the parser's source must at least name the field.
  for (const [field, value] of Object.entries(body)) {
    const probe = await send(
      fixture,
      call.method,
      url.href,
      used,
      JSON.stringify({ ...body, [field]: wrongType(value) }),
    );
    if (probe.status === 400) continue;
    const named = new RegExp(`\\.${escapeRegExp(field)}\\b|\\b${escapeRegExp(field)}\\?:`);
    const source = config.routeSources.find(([path]) => path.test(url.pathname));
    if (source) {
      if (!named.test(readFileSync(join(ROOT, source[1]), "utf8"))) {
        problems.push(`${where}: body field "${field}" is not read by ${source[1]}`);
      }
    } else if (config.searchAllSources) {
      if (!sourcesUnderSrc().some((code) => named.test(code))) {
        problems.push(`${where}: body field "${field}" is read nowhere under src/`);
      }
    } else {
      problems.push(
        `${where}: body field "${field}" is not type-checked, and no route source is named to look in`,
      );
    }
  }
  return problems;
}

const packages = new Map<string, Record<string, string> | undefined>();

function scriptsOf(dir: string): Record<string, string> | undefined {
  if (!packages.has(dir)) {
    try {
      const json = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      packages.set(dir, json.scripts ?? {});
    } catch {
      packages.set(dir, undefined);
    }
  }
  return packages.get(dir);
}

export function checkNpmScript(script: NpmScript): string[] {
  const manifest = script.dir ? `${script.dir}/package.json` : "package.json";
  const scripts = scriptsOf(script.dir);
  if (scripts === undefined) {
    return [`${script.file}:${script.line}: npm run ${script.name}: there is no ${manifest}`];
  }
  return scripts[script.name] === undefined
    ? [`${script.file}:${script.line}: npm run ${script.name}: no such script in ${manifest}`]
    : [];
}

export function checkGhApi(call: GhApiCall): string[] {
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

/** How many commands of each kind a page's check looked at. */
export interface Counts {
  /** Stratum API calls checked against the app. */
  api: number;
  /** `curl` calls to another host, left alone. */
  otherHosts: number;
  npm: number;
  /** `npm` commands that run the reader's own project's scripts. */
  npmElsewhere: number;
  gh: number;
  cli: number;
  allowlisted: number;
}

export function emptyCounts(): Counts {
  return { api: 0, otherHosts: 0, npm: 0, npmElsewhere: 0, gh: 0, cli: 0, allowlisted: 0 };
}

/**
 * Every problem with the commands of one page; none when they all match.
 * Given a function for the fixture, each API call gets a fresh one, so a
 * call that changes the instance (moving a project, deleting a workspace)
 * cannot change what the next one finds.
 */
export async function check(
  file: string,
  text: string,
  fixture: Fixture | (() => Promise<Fixture>),
  config: CheckConfig,
  counts: Counts = emptyCounts(),
): Promise<string[]> {
  const allowed = (command: string) =>
    config.allowlist.some((entry) => entry.file === file && command.includes(entry.match));
  const commands = extractCommands(file, text, config);
  const set = setVariables(text);
  const problems = [...commands.unreadable];
  for (const call of commands.api) {
    if (allowed(call.text)) {
      counts.allowlisted++;
      continue;
    }
    const instance = typeof fixture === "function" ? await fixture() : fixture;
    const found = await checkApiCall(instance, call, config);
    if (found === undefined) {
      counts.otherHosts++;
      continue;
    }
    counts.api++;
    if (config.requireSetVariables) {
      for (const name of call.vars) {
        if (!set.has(name)) {
          problems.push(`${file}:${call.line}: $${name} is never set on this page`);
        }
      }
    }
    problems.push(...found);
  }
  for (const script of commands.npm) {
    counts.npm++;
    problems.push(...checkNpmScript(script));
  }
  counts.npmElsewhere += commands.npmElsewhere;
  for (const call of commands.gh) {
    if (allowed(call.text)) counts.allowlisted++;
    else {
      counts.gh++;
      problems.push(...checkGhApi(call));
    }
  }
  if (config.checkCli) {
    for (const call of commands.cli) {
      if (allowed(call.text)) counts.allowlisted++;
      else {
        counts.cli++;
        problems.push(...checkCliCall(call));
      }
    }
  }
  return problems;
}

export function readDoc(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
}
