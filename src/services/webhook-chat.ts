/**
 * Readable messages for a project webhook pointed at a Slack or Discord
 * incoming webhook (SI-385).
 *
 * ## Which format
 *
 * Decided from the webhook's URL alone, with no setting of its own: an `https`
 * address whose host is exactly `hooks.slack.com` and whose path starts
 * `/services/` gets Slack's `{"text": ...}`; one whose host is exactly
 * `discord.com` or `discordapp.com` and whose path starts `/api/webhooks/`
 * gets Discord's `{"content": ...}`. The URL is parsed, never prefix-matched as
 * a string, so `hooks.slack.com.example.org`, `evilhooks.slack.com` and
 * `https://hooks.slack.com@evil.test/services/x` (whose host is `evil.test`)
 * all keep Stratum's JSON. So does an address with a user name, password or
 * port of its own, which no real incoming webhook has.
 *
 * ## What a message says
 *
 * One short line per event, for the change events listed in
 * {@link CHAT_EVENT_TYPES}, with a link to the change when the instance knows
 * its public origin. Only the project, the change's title, the workspace, the
 * verdict and the gate that blocked it, the pull request's number, how many
 * review findings were posted, and the GitHub login that merged come from the
 * event: never a diff, a finding's text, a commit or a secret. Every other
 * event type sends nothing to a chat webhook. The link is always to the change
 * in Stratum, never to an address the event carries.
 *
 * Every piece of event text (the change's title, the project, the workspace,
 * the gate's label and the GitHub login) is made inert before it goes in: in
 * Slack `&`, `<` and `>` are escaped, which also covers `<!channel>`, `<!here>`
 * and `<@U123>`; in Discord the mention forms (`@everyone`, `@here`, `<@123>`,
 * `<@&123>`, `<#123>`) are broken with a zero-width space and markdown is
 * escaped, and the body says `allowed_mentions: {"parse": []}` as well, so no
 * name can ping a channel. In both, a zero-width space after every `:` or `.`
 * followed by another character, and after every `www`, keeps an address in
 * the text (`https://evil.test`, `evil.example.com`) from being turned into a
 * link, since both services link a bare address on their own. The text reads
 * the same. The one link a message carries is the one added here, to the change.
 *
 * Chat services do not check Stratum's signature, so a chat message is not
 * signed and carries no signature header; the webhook's secret is kept and
 * unused.
 */
import type { EventRecord } from "../storage/events";
import { evaluatorLabel } from "../ui/format";

/** How a webhook's deliveries are shaped. */
export type WebhookFormat = "json" | "slack" | "discord";

/** What the webhooks page calls each format. */
export const WEBHOOK_FORMAT_LABELS: Record<WebhookFormat, string> = {
  json: "JSON",
  slack: "Slack message",
  discord: "Discord message",
};

/** The event types a chat webhook is sent; anything else is skipped for it. */
export const CHAT_EVENT_TYPES: readonly string[] = [
  "change.created",
  "change.evaluated",
  "change.promoted",
  "review.findings_posted",
  "change.merged",
];

const SLACK_HOST = "hooks.slack.com";
const SLACK_PATH_PREFIX = "/services/";
const DISCORD_HOSTS: ReadonlySet<string> = new Set(["discord.com", "discordapp.com"]);
const DISCORD_PATH_PREFIX = "/api/webhooks/";

/** Longest piece of event text put in a message; anything longer is cut. */
const MAX_FIELD_LENGTH = 100;

/** Zero-width space: breaks a mention without changing what a reader sees. */
const ZWSP = "\u200b";

/** The format a webhook URL gets. Anything not exactly a Slack or Discord webhook is JSON. */
export function webhookFormat(url: string): WebhookFormat {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "json";
  }
  if (parsed.protocol !== "https:") return "json";
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return "json";
  // `URL` lowercases the host already; a trailing dot or any other spelling
  // fails the exact match and stays JSON.
  const host = parsed.hostname;
  if (host === SLACK_HOST && parsed.pathname.startsWith(SLACK_PATH_PREFIX)) return "slack";
  if (DISCORD_HOSTS.has(host) && parsed.pathname.startsWith(DISCORD_PATH_PREFIX)) {
    return "discord";
  }
  return "json";
}

/** One line of event text: control characters and runs of space collapsed, length capped. */
function oneLine(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim();
  return flat.length > MAX_FIELD_LENGTH ? `${flat.slice(0, MAX_FIELD_LENGTH - 1)}…` : flat;
}

/**
 * Event text that neither Slack nor Discord will turn into a link: both link a
 * bare `https://...` on their own, and Slack a bare `evil.example.com` or
 * `www.evil.example` too. A zero-width space after every `:` or `.` that a
 * character other than a space follows, and after every `www`, leaves no
 * scheme, host or domain whole, and changes nothing a reader sees.
 */
function unlinked(value: string): string {
  return value.replace(/([:.])(?=\S)/g, `$1${ZWSP}`).replace(/www/gi, (www) => `${www}${ZWSP}`);
}

/**
 * Event text made safe for Slack's `text`: `&`, `<` and `>` escaped as Slack
 * asks, so no `<!channel>`, `<!here>`, `<@U123>` or `<url|label>` survives, a
 * bare `@` broken so `@channel` reads as text whatever the workspace's
 * settings, and no address left whole to be linked.
 */
export function slackText(value: string): string {
  return unlinked(oneLine(value))
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, `@${ZWSP}`);
}

/**
 * Event text made safe for Discord's `content`: every `<` and `@` broken with
 * a zero-width space, so `@everyone`, `@here`, `<@123>`, `<@!123>`, `<@&123>`,
 * `<#123>` and any other `<...>` form are text, markdown escaped, so a name
 * can't turn into a masked link or a code block, and no address left whole to
 * be linked. The body's `allowed_mentions` backs this up.
 */
export function discordText(value: string): string {
  return unlinked(oneLine(value))
    .replace(/[\\*_~`|>[\]()]/g, (char) => `\\${char}`)
    .replace(/</g, `<${ZWSP}`)
    .replace(/@/g, `@${ZWSP}`);
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The pieces of one message, before the format's escaping. */
interface MessageParts {
  /** Plain words of ours, joined with event text. */
  segments: Segment[];
  changeId: string;
}

type Segment = { ours: string } | { theirs: string };

/** A pull request number as the event carries it: a positive whole number, or nothing. */
function pullRequestNumber(payload: Record<string, unknown>): number | undefined {
  const value = payload.pullRequestNumber;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function partsFor(event: EventRecord): MessageParts | null {
  const changeId = stringField(event.payload, "changeId");
  if (changeId === undefined) return null;
  const project = { theirs: event.project };
  // "Change “Fix the login redirect” opened in ...": the title is the author's
  // words, so it is escaped like every other piece of event text.
  const title = stringField(event.payload, "title");
  const change: Segment[] =
    title !== undefined
      ? [{ ours: "Change \u201c" }, { theirs: title }, { ours: "\u201d" }]
      : [{ ours: "Change" }];
  switch (event.type) {
    case "change.created": {
      const workspace = stringField(event.payload, "workspace");
      return {
        changeId,
        segments: [
          ...change,
          { ours: " opened in " },
          project,
          ...(workspace !== undefined ? [{ ours: " from workspace " }, { theirs: workspace }] : []),
        ],
      };
    }
    case "change.evaluated": {
      const passed = event.payload.passed === true;
      const gate = passed ? undefined : stringField(event.payload, "blockingGate");
      return {
        changeId,
        segments: [
          ...change,
          { ours: " in " },
          project,
          { ours: passed ? " passed evaluation" : " was blocked by evaluation" },
          // The gate's label, escaped as event text: a policy names its gates,
          // and an evaluator type this instance has no label for is shown in
          // words from the type itself.
          ...(gate !== undefined
            ? [{ ours: " (" }, { theirs: evaluatorLabel(gate) }, { ours: ")" }]
            : []),
        ],
      };
    }
    case "change.promoted": {
      const number = pullRequestNumber(event.payload);
      return {
        changeId,
        segments: [
          ...change,
          { ours: " in " },
          project,
          {
            ours:
              number !== undefined
                ? ` promoted to GitHub as pull request #${number}`
                : " promoted to GitHub",
          },
        ],
      };
    }
    case "review.findings_posted": {
      const count = event.payload.count;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return null;
      const number = pullRequestNumber(event.payload);
      const who = event.payload.reviewer === "agent_review" ? "Agent review" : "Stratum Review";
      return {
        changeId,
        segments: [
          {
            ours: `${who} posted ${count} finding${count === 1 ? "" : "s"} on ${
              number !== undefined ? `pull request #${number}` : "the pull request"
            } for `,
          },
          ...(title !== undefined
            ? [{ ours: "change \u201c" }, { theirs: title }, { ours: "\u201d" }]
            : [{ ours: "a change" }]),
          { ours: " in " },
          project,
        ],
      };
    }
    case "change.merged": {
      const onGitHub = event.payload.via === "github";
      const mergedBy = onGitHub ? stringField(event.payload, "githubMergedBy") : undefined;
      return {
        changeId,
        segments: [
          ...change,
          { ours: " merged in " },
          project,
          ...(onGitHub ? [{ ours: " on GitHub" }] : []),
          ...(mergedBy !== undefined ? [{ ours: " by " }, { theirs: mergedBy }] : []),
        ],
      };
    }
    default:
      return null;
  }
}

/**
 * The request body for an event sent to a chat webhook, or null when the
 * event is not one a chat webhook gets (or lacks the change it is about).
 * `origin` is the instance's public origin; without it the message has no link.
 */
export function chatBody(
  format: Exclude<WebhookFormat, "json">,
  event: EventRecord,
  origin: string | null,
): string | null {
  const parts = partsFor(event);
  if (parts === null) return null;
  const inert = format === "slack" ? slackText : discordText;
  let line = parts.segments
    .map((segment) => ("ours" in segment ? segment.ours : inert(segment.theirs)))
    .join("");
  // The id is percent-encoded and the origin is a parsed URL's, so the link
  // holds no `<`, `>`, `|`, `&` or space to break out of its brackets.
  const link =
    origin !== null ? `${origin}/changes/${encodeURIComponent(parts.changeId)}` : undefined;
  if (format === "slack") {
    if (link !== undefined) line += `: <${link}|View change>`;
    return JSON.stringify({ text: line });
  }
  // Angle brackets keep Discord from unfurling the link into an embed.
  if (link !== undefined) line += `: <${link}>`;
  return JSON.stringify({ content: line, allowed_mentions: { parse: [] } });
}
