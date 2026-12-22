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

// ---------------------------------------------------------------------------
// The claim re-check (SI-338)
//
// The plan step checks once, when it assigns a new task, that nobody outside
// the workshop has the issue (`outsideWorkOn` in scripts/workshop.mjs). On Dec
// 21 the channel builder labelled an issue `builder-claimed` minutes after a
// run had picked it, and both built it. So a builder-profile relay checks
// again with the same rules: when it starts (before the agent does; a relay
// that doesn't print `ready` fails the job), and before every tool call that
// creates or updates the run's change or opens its pull request. If the issue
// is taken, nothing is opened, the day's scoreboard gets one
// `workshop-skipped:` line (which gives back the day's cap; see `startedToday`
// in scripts/workshop.mjs), and the agent is told to stop.
//
// The relay holds only the Stratum token, so it sees the label and Stratum
// changes, not GitHub. A pull request opened on GitHub directly (not promoted
// from a Stratum change) that names the issue is seen only by the plan step.
//
// These names and rules are copies of scripts/workshop.mjs's, because this
// file is copied alone to the relay's folder; tests check that they match.
// ---------------------------------------------------------------------------

/** The label the channel builder, or a person, puts on an issue it has taken. */
export const BUILDER_CLAIMED_LABEL = "builder-claimed";
/** Change statuses that mean a change is still in flight. */
export const LIVE_CHANGE_STATUSES = [
  "open",
  "evaluating",
  "needs_changes",
  "accepted",
  "approved",
  "promoted",
];
/** The most changes the Stratum API lists in one page; a full page may hide more. */
export const CHANGES_PAGE = 500;
/** The plan step's line for a task it starts. */
export const STARTED_MARKER = "workshop-started:";
/** The line for a task stopped because someone outside the workshop has it. */
export const SKIPPED_MARKER = "workshop-skipped:";
/** What a skipped line puts before the id of the started line it gives back (SI-346). */
export const SKIPPED_FOR = " · for ";
/** A scoreboard comment id, as a skipped line names it. */
export const COMMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The tools that create or update a change or open its pull request. */
export const CLAIM_GATED_TOOLS = [
  "stratum_create_change",
  "stratum_update_change",
  "stratum_promote_change",
];
/** How long one Stratum request may take before it counts as failed. */
const REQUEST_TIMEOUT_MS = 5000;
/** The most other issues one re-check reads to see whether the workshop holds them. */
const MAX_OTHER_ISSUES = 5;

const labelNames = (item) =>
  (item?.labels ?? []).map((label) => (typeof label === "string" ? label : label?.name));

/** Whether text names `SI-<issue>` as a whole token, so `SI-27` doesn't match `SI-274`. */
export function namesIssue(text, issue) {
  if (typeof text !== "string" || !Number.isInteger(issue) || issue <= 0) return false;
  return new RegExp(`\\bSI-${issue}\\b`).test(text);
}

/** The issue a change description names on its `Workshop: SI-<n>` line, or null. */
export function workshopLineIssue(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/^Workshop:[ \t]*SI-(\d+)[ \t]*$/m);
  return match ? Number(match[1]) : null;
}

const changeIdText = (id) =>
  typeof id === "string" && /^chg_[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;

/**
 * Why issue `number` is taken outside the workshop, as plain facts (empty when
 * it isn't): the `builder-claimed` label, or an in-flight change that names it
 * (title or description) or is its linked change and isn't the workshop's own.
 * A change is the workshop's own when its `Workshop: SI-<m>` line names an
 * issue in `claimed`. The same rules as `outsideWorkOn` for Stratum changes.
 */
export function outsideFacts(number, issue, changes, claimed) {
  const facts = [];
  if (labelNames(issue).includes(BUILDER_CLAIMED_LABEL)) {
    facts.push(`labelled ${BUILDER_CLAIMED_LABEL}`);
  }
  for (const change of changes ?? []) {
    if (!change) continue;
    const line = workshopLineIssue(change.description);
    if (line !== null && claimed?.has(line)) continue;
    const linked = typeof issue?.linkedChangeId === "string" && issue.linkedChangeId === change.id;
    if (linked || namesIssue(change.title, number) || namesIssue(change.description, number)) {
      const id = changeIdText(change.id);
      const status = LIVE_CHANGE_STATUSES.includes(change.status) ? ` (${change.status})` : "";
      facts.push(`open change ${id ?? "(unnamed)"}${status} from outside the workshop`);
    }
  }
  return facts;
}

/**
 * The Stratum REST API under `base`, for the re-check: a few reads and one
 * comment. The token goes to `base` only (it is the MCP endpoint's own
 * origin), redirects are refused, and no answer's text is ever repeated.
 */
export function relayStratum({ token, base, project, fetchImpl = fetch }) {
  const call = async (method, url, body) => {
    const response = await fetchImpl(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Stratum answered ${method} with a redirect, which is refused`);
    }
    if (!response.ok) throw new Error(`Stratum answered ${method} with ${response.status}`);
    return response.json();
  };
  const issues = `${base}/api/projects/${project}/issues`;
  return {
    me: async () => call("GET", `${base}/api/users/me`),
    agents: async () => (await call("GET", `${base}/api/agents`))?.agents ?? [],
    issue: async (number) => (await call("GET", `${issues}/${number}`))?.issue ?? null,
    changes: async (status) => {
      const params = new URLSearchParams({ status, limit: String(CHANGES_PAGE) });
      const data = await call("GET", `${base}/api/projects/${project}/changes?${params}`);
      return Array.isArray(data?.changes) ? data.changes : [];
    },
    comments: async (number) => {
      const all = [];
      for (let offset = 0; offset < 5000; offset += 500) {
        const data = await call("GET", `${issues}/${number}/comments?limit=500&offset=${offset}`);
        const page = Array.isArray(data?.comments) ? data.comments : [];
        all.push(...page);
        if (page.length < 500) break;
      }
      return all;
    },
    comment: async (number, body) => call("POST", `${issues}/${number}/comments`, { body }),
  };
}

/**
 * Re-read issue `number` and the in-flight changes, and say whether someone
 * outside the workshop has it now: `{ taken, facts }`. The workshop claimed
 * the run's own issue before this job started, so a change whose Workshop line
 * names it is the workshop's own; for a change whose line names another issue,
 * that issue must be one the workshop has claimed (open, by the token's user or
 * one of their agents, Status `claimed ...`), as `claimedIssueNumbers` has it.
 * Fails closed: anything that can't be read counts as taken.
 */
export async function stillUnclaimed(stratum, number) {
  const [issue, listing] = await Promise.all([
    stratum.issue(number).then(
      (value) => ({ ok: true, value }),
      () => ({ ok: false }),
    ),
    Promise.all(
      LIVE_CHANGE_STATUSES.map(async (status) => {
        const page = await stratum.changes(status);
        if (page.length >= CHANGES_PAGE) throw new Error("a full page");
        return page;
      }),
    ).then(
      (pages) => ({ ok: true, changes: pages.flat() }),
      () => ({ ok: false }),
    ),
  ]);
  if (!issue.ok || !issue.value) {
    return { taken: true, facts: [`SI-${number} couldn't be read`] };
  }
  if (!listing.ok) return { taken: true, facts: ["the Stratum changes couldn't be listed"] };
  const claimed = new Set([number]);
  // Other issues' Workshop lines on changes that name this one: read each such
  // issue to see whether the workshop really holds it. Usually there are none.
  const others = new Set();
  for (const change of listing.changes) {
    const line = workshopLineIssue(change?.description);
    if (line !== null && line !== number) others.add(line);
  }
  const relevant = [...others].filter((other) =>
    listing.changes.some(
      (change) =>
        workshopLineIssue(change?.description) === other &&
        (namesIssue(change?.title, number) ||
          namesIssue(change?.description, number) ||
          (typeof issue.value.linkedChangeId === "string" &&
            issue.value.linkedChangeId === change?.id)),
    ),
  );
  // At most a few: past that they all stay unclaimed (fail closed), so a pile
  // of changes can't hold the check past the job step's wait for `ready`.
  if (relevant.length > 0 && relevant.length <= MAX_OTHER_ISSUES) {
    try {
      const [me, agents, items] = await Promise.all([
        stratum.me(),
        stratum.agents().catch(() => []),
        Promise.all(relevant.map((other) => stratum.issue(other).catch(() => null))),
      ]);
      const agentIds = new Set(
        agents
          .filter((agent) => agent?.ownerId === me?.id && typeof agent.id === "string")
          .map((agent) => agent.id),
      );
      relevant.forEach((other, index) => {
        if (isClaimedByWorkshop(items[index], me?.id, agentIds)) claimed.add(other);
      });
    } catch {
      // Unread issues stay unclaimed, so their changes count as outside work.
    }
  }
  const facts = outsideFacts(number, issue.value, listing.changes, claimed);
  return { taken: facts.length > 0, facts };
}

/** An open issue by the token's user or their agent, whose Workshop Status is `claimed ...`. */
function isClaimedByWorkshop(item, userId, agentIds) {
  if (!item || item.status !== "open" || typeof userId !== "string") return false;
  const trusted =
    item.authorType === "agent" ? agentIds.has(item.authorId) : item.authorId === userId;
  if (!trusted || typeof item.body !== "string") return false;
  const heading = item.body.match(/^## Workshop[ \t]*$/m);
  if (!heading || heading.index === undefined) return false;
  const status =
    item.body
      .slice(heading.index)
      .match(/^Status:[ \t]*(.+)$/m)?.[1]
      ?.trim() ?? "";
  return status.toLowerCase().startsWith("claimed");
}

/** The issue number after a scoreboard marker (`workshop-started: SI-12 ...`), or null. */
export function markedIssue(body, marker) {
  if (typeof body !== "string" || !body.startsWith(marker)) return null;
  const match = body.slice(marker.length).match(/^[ \t]*SI-(\d+)\b/);
  return match ? Number(match[1]) : null;
}

/**
 * The scoreboard line for a task stopped because it is taken outside the
 * workshop. `startedId` names the started line it gives back (SI-346), so two
 * relays that both write for one start give it back once (`startedToday` in
 * scripts/workshop.mjs counts each named start once).
 */
export function skippedLine(number, facts, startedId = null) {
  const line = `${SKIPPED_MARKER} SI-${number} (taken outside the workshop: ${facts.join("; ")})`;
  return typeof startedId === "string" && COMMENT_ID.test(startedId)
    ? `${line}${SKIPPED_FOR}${startedId}`
    : line;
}

/** The id of the started line a skipped line gives back, or null for an older line. */
export function skippedFor(body) {
  if (typeof body !== "string") return null;
  const at = body.lastIndexOf(SKIPPED_FOR);
  if (at < 0) return null;
  const id = body.slice(at + SKIPPED_FOR.length).trim();
  return COMMENT_ID.test(id) ? id : null;
}

/**
 * The relay's claim gate for one run's issue: `check()` re-checks and, the
 * first time the issue is found taken, writes the scoreboard line; after that
 * it stays taken without asking again. The line is written once: not when the
 * same author's skipped lines already give back every started line for the
 * issue, counted as `startedToday` counts them (or, with no start today, when
 * one skipped line is there already). It names the newest started line for the
 * issue that no skipped line names yet, so two relays that read at the same
 * moment and both write name the same start, and `startedToday` gives it back
 * once (SI-346).
 */
export function claimGate({ stratum, issue, scoreboard, log = () => {} }) {
  let taken = null;
  let written = null;
  const writeOnce = () => {
    written ??= (async () => {
      if (!Number.isInteger(scoreboard) || scoreboard <= 0) return;
      let startedId = null;
      try {
        const me = await stratum.me();
        const ours = (await stratum.comments(scoreboard)).filter(
          (comment) => comment?.authorId === me?.id,
        );
        const lines = (marker) =>
          ours.filter((comment) => markedIssue(comment.body, marker) === issue);
        const skipped = lines(SKIPPED_MARKER);
        const started = lines(STARTED_MARKER);
        // A resume (no start today) writes one line, which gives nothing back.
        if (started.length === 0 && skipped.length > 0) return;
        // The same count as `startedToday`: each named start is given back
        // once, and each line that names none gives back one more.
        const named = new Set(skipped.map((comment) => skippedFor(comment.body)).filter(Boolean));
        const unnamed = skipped.filter((comment) => skippedFor(comment.body) === null).length;
        const open = started.filter(
          (comment) => !(typeof comment.id === "string" && named.has(comment.id)),
        );
        if (started.length > 0 && open.length - unnamed <= 0) return;
        startedId = open.filter((comment) => typeof comment.id === "string").at(-1)?.id ?? null;
      } catch {
        // Can't tell: write it, naming no start. A second line for one start gives back nothing more.
      }
      try {
        await stratum.comment(scoreboard, skippedLine(issue, taken.facts, startedId));
      } catch (error) {
        log(`couldn't write the skipped line: ${error instanceof Error ? error.message : "error"}`);
      }
    })();
    return written;
  };
  return {
    async check() {
      if (taken) return taken;
      const result = await stillUnclaimed(stratum, issue).catch(() => ({
        taken: true,
        facts: ["open work couldn't be checked"],
      }));
      if (!result.taken) return result;
      taken ??= result;
      await writeOnce();
      return taken;
    },
  };
}

/** Whether a JSON-RPC body calls a tool the claim gate stands in front of. */
export function callsGatedTool(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.some(
    (message) =>
      message?.method === "tools/call" &&
      CLAIM_GATED_TOOLS.includes(String(message?.params?.name ?? "")),
  );
}

/** The request's own JSON-RPC id when the body is one message, else null. */
function singleId(body) {
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) return null;
    const id = parsed?.id;
    return typeof id === "string" || typeof id === "number" ? id : null;
  } catch {
    return null;
  }
}

/** What the agent is told when its issue is taken outside the workshop. */
export function takenMessage(issue, facts) {
  return `SI-${issue} is taken outside the workshop (${facts.join("; ")}). Stop: don't create, update or promote a change for it, and don't retry. End your run and say so in your report.`;
}

/**
 * The run's issue and the day's scoreboard, in RELAY_ISSUES' order
 * ("<issue>,<scoreboard>" for an agent job): the first number is the issue.
 */
export function runIssues(value) {
  const list = String(value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => /^[1-9][0-9]{0,8}$/.test(part))
    .map(Number);
  return { issue: list[0] ?? null, scoreboard: list[1] ?? null };
}

/** The Stratum base URL the MCP endpoint lives under (`<base>/mcp`). */
export function restBase(upstream) {
  const url = new URL(checkUpstream(upstream));
  if (!url.pathname.endsWith("/mcp")) throw new Error("STRATUM_MCP_URL must end in /mcp");
  return `${url.origin}${url.pathname.slice(0, -"/mcp".length)}`;
}

/**
 * Start the relay. Returns the server once it listens. With `claim`
 * (`{ issue, scoreboard }`, for a builder-profile agent job), it re-checks the
 * issue first and refuses to start when someone outside the workshop has it,
 * then re-checks before each change or promotion the agent asks for.
 */
export async function startRelay({
  token,
  profile,
  upstream = UPSTREAM_DEFAULT,
  port = 0,
  fetchImpl = fetch,
  issues = new Set(),
  claim = null,
  log = (line) => process.stderr.write(`${line}\n`),
}) {
  if (!token) throw new Error("no Stratum token on stdin");
  checkUpstream(upstream);
  const allowed = RELAY_PROFILES[profile];
  if (!allowed) throw new Error(`unknown relay profile "${profile}"`);
  let gate = null;
  if (claim) {
    if (!Number.isInteger(claim.issue) || claim.issue <= 0) {
      throw new Error("no issue to re-check the claim on");
    }
    gate = claimGate({
      stratum: relayStratum({
        token,
        base: restBase(upstream),
        project: PROJECT_DEFAULT,
        fetchImpl,
      }),
      issue: claim.issue,
      scoreboard: claim.scoreboard,
      log,
    });
    const first = await gate.check();
    if (first.taken) {
      throw new Error(
        `SI-${claim.issue} is taken outside the workshop: ${first.facts.join("; ")}. The agent doesn't start.`,
      );
    }
    log(`SI-${claim.issue}: nobody outside the workshop has it`);
  }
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
        if (gate && callsGatedTool(body.toString("utf8"))) {
          const result = await gate.check();
          if (result.taken) {
            const id = singleId(body.toString("utf8"));
            // One call: an answer to it, so the agent reads the message as the
            // tool's error. A batch is refused whole.
            res.writeHead(id === null ? 403 : 200, { "content-type": "application/json" }).end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: -32002, message: takenMessage(claim.issue, result.facts) },
              }),
            );
            return;
          }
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
  const profile = process.env.RELAY_PROFILE;
  let server;
  try {
    server = await startRelay({
      token,
      profile,
      upstream: process.env.STRATUM_MCP_URL || UPSTREAM_DEFAULT,
      port: Number(process.env.RELAY_PORT || 0),
      issues: parseIssueList(process.env.RELAY_ISSUES),
      // An agent job's builder relay checks its issue's claim again (SI-338).
      claim: profile === "builder" ? runIssues(process.env.RELAY_ISSUES) : null,
    });
  } catch (error) {
    // The job's step fails when `ready` doesn't appear, so the agent never starts.
    process.stderr.write(
      `relay not started: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    process.exit(1);
  }
  const address = server.address();
  process.stdout.write(`ready ${typeof address === "object" && address ? address.port : ""}\n`);
}
