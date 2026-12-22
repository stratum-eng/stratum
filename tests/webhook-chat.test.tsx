import { renderToString } from "hono/jsx/dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWebhookRetryMessage, type WebhookRetryMessage } from "../src/queue/events";
import {
  deliverEventToWebhooks,
  handleWebhookRetry,
  signPayload,
  WEBHOOK_PAUSE_AFTER_FAILED_EVENTS,
} from "../src/queue/webhook-delivery";
import {
  CHAT_EVENT_TYPES,
  chatBody,
  discordText,
  slackText,
  WEBHOOK_FORMAT_LABELS,
  webhookFormat,
} from "../src/services/webhook-chat";
import { type EventRecord, insertEvent } from "../src/storage/events";
import { readWebhookHealth } from "../src/storage/webhook-health";
import { createWebhook, getWebhook, listDeliveries } from "../src/storage/webhooks";
import type { Env } from "../src/types";
import { WebhooksPage } from "../src/ui/pages/webhooks";
import type { Logger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";
import { makeWebhooksD1 } from "./helpers/webhooks-d1";

const mockLogger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => mockLogger),
};

// Obvious fakes, built at runtime so the secret scan never sees a webhook URL.
const SLACK_TAIL = fakeCredential("/services/", "T000/B000/XXXX");
const SLACK_URL = `https://hooks.slack.com${SLACK_TAIL}`;
const DISCORD_URL = "https://discord.com/api/webhooks/000/XXXX";
const DISCORDAPP_URL = "https://discordapp.com/api/webhooks/000/XXXX";
const ORIGIN = "https://stratum.example.com";
const ZWSP = "\u200b";

function makeEvent(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    id: "evt_1",
    type: "change.merged",
    project: "@acme/web",
    projectId: "proj_web",
    actorType: "user",
    actorId: "user_1",
    payload: { changeId: "chg_1", commit: "abc" },
    status: "pending",
    attempts: 0,
    createdAt: "2026-12-22T00:00:00.000Z",
    ...overrides,
  };
}

function parse(body: string | null): Record<string, unknown> {
  expect(body).not.toBeNull();
  return JSON.parse(body ?? "null") as Record<string, unknown>;
}

describe("webhookFormat", () => {
  it("detects Slack and Discord incoming webhooks", () => {
    expect(webhookFormat(SLACK_URL)).toBe("slack");
    expect(webhookFormat(DISCORD_URL)).toBe("discord");
    expect(webhookFormat(DISCORDAPP_URL)).toBe("discord");
    // The URL parser lowercases the host and drops a default port.
    expect(webhookFormat(`https://HOOKS.SLACK.COM${SLACK_TAIL}`)).toBe("slack");
    expect(webhookFormat("https://discord.com:443/api/webhooks/000/XXXX")).toBe("discord");
  });

  it.each([
    `https://hooks.slack.com.example.org${SLACK_TAIL}`,
    `https://evilhooks.slack.com${SLACK_TAIL}`,
    "https://discord.com.evil.test/api/webhooks/000/XXXX",
    "https://evildiscord.com/api/webhooks/000/XXXX",
    "https://ptb.discord.com/api/webhooks/000/XXXX",
    // Userinfo: the host is evil.test.
    `https://hooks.slack.com@evil.test${SLACK_TAIL}`,
    "https://discord.com@evil.test/api/webhooks/000/XXXX",
    // Userinfo on the right host, or a port of its own: no real webhook has one.
    `https://user@hooks.slack.com${SLACK_TAIL}`,
    "https://user:pw@discord.com/api/webhooks/000/XXXX",
    `https://hooks.slack.com:8443${SLACK_TAIL}`,
    // Trailing dot is a different spelling of the host.
    `https://hooks.slack.com.${SLACK_TAIL}`,
    // Wrong path, or a path that only reaches the prefix after normalising.
    "https://hooks.slack.com/workflows/T000/XXXX",
    "https://hooks.slack.com/Services/T000/B000/XXXX",
    "https://hooks.slack.com/x/../servicesX/T000",
    "https://hooks.slack.com/%73ervices/T000/B000/XXXX",
    "https://discord.com/api/webhooksX/000/XXXX",
    "https://discord.com/api/v10/webhooks/000/XXXX",
    "https://example.com/services/T000?u=https://hooks.slack.com/services/x",
    "https://example.com/hook#https://discord.com/api/webhooks/000/XXXX",
    // Plain http, and things that are not URLs.
    `http://hooks.slack.com${SLACK_TAIL}`,
    "not a url",
    "",
  ])("keeps JSON for %s", (url) => {
    expect(webhookFormat(url)).toBe("json");
  });

  it("labels each format for the webhooks page", () => {
    expect(WEBHOOK_FORMAT_LABELS).toEqual({
      json: "JSON",
      slack: "Slack message",
      discord: "Discord message",
    });
  });
});

describe("chatBody: the listed events", () => {
  const cases: Array<{
    name: string;
    event: EventRecord;
    slack: string;
    discord: string;
  }> = [
    {
      name: "change opened",
      event: makeEvent({
        type: "change.created",
        payload: { changeId: "chg_1", workspace: "fix-login" },
      }),
      slack: `Change opened in @${ZWSP}acme/web from workspace fix-login: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change opened in @${ZWSP}acme/web from workspace fix-login: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "evaluation passed",
      event: makeEvent({
        type: "change.evaluated",
        payload: { changeId: "chg_1", score: 1, passed: true },
      }),
      slack: `Change in @${ZWSP}acme/web passed evaluation: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change in @${ZWSP}acme/web passed evaluation: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "evaluation blocked",
      event: makeEvent({
        type: "change.evaluated",
        payload: { changeId: "chg_1", score: 0.2, passed: false },
      }),
      slack: `Change in @${ZWSP}acme/web was blocked by evaluation: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change in @${ZWSP}acme/web was blocked by evaluation: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "change merged in Stratum",
      event: makeEvent({ type: "change.merged", payload: { changeId: "chg_1", commit: "abc" } }),
      slack: `Change merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "change merged on GitHub",
      event: makeEvent({
        type: "change.merged",
        payload: { changeId: "chg_1", commit: "abc", via: "github", githubMergedBy: "octo_cat" },
      }),
      slack: `Change merged in @${ZWSP}acme/web on GitHub by octo_cat: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change merged in @${ZWSP}acme/web on GitHub by octo\\_cat: <${ORIGIN}/changes/chg_1>`,
    },
  ];

  it.each(cases)("renders $name for Slack and Discord", ({ event, slack, discord }) => {
    expect(parse(chatBody("slack", event, ORIGIN))).toEqual({ text: slack });
    expect(parse(chatBody("discord", event, ORIGIN))).toEqual({
      content: discord,
      allowed_mentions: { parse: [] },
    });
  });

  it("covers exactly the listed event types", () => {
    expect(CHAT_EVENT_TYPES).toEqual([
      "change.created",
      "change.evaluated",
      "change.promoted",
      "review.findings_posted",
      "change.merged",
    ]);
  });

  it("leaves out the workspace when the event has none", () => {
    const event = makeEvent({ type: "change.created", payload: { changeId: "chg_1" } });
    expect(parse(chatBody("slack", event, ORIGIN)).text).toBe(
      `Change opened in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
    );
  });

  it("names no merger for a Stratum merge even if a login rides along", () => {
    const event = makeEvent({
      type: "change.merged",
      payload: { changeId: "chg_1", commit: "abc", githubMergedBy: "octo" },
    });
    expect(parse(chatBody("slack", event, ORIGIN)).text).toBe(
      `Change merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
    );
  });

  it("sends no link without a public origin", () => {
    const event = makeEvent();
    expect(parse(chatBody("slack", event, null))).toEqual({
      text: `Change merged in @${ZWSP}acme/web`,
    });
    expect(parse(chatBody("discord", event, null))).toEqual({
      content: `Change merged in @${ZWSP}acme/web`,
      allowed_mentions: { parse: [] },
    });
  });

  it("percent-encodes the change id in the link", () => {
    const event = makeEvent({ payload: { changeId: "chg_1>|<!channel> x" } });
    const text = parse(chatBody("slack", event, ORIGIN)).text as string;
    expect(text).toContain(`<${ORIGIN}/changes/chg_1%3E%7C%3C!channel%3E%20x|View change>`);
  });

  it.each([
    ["an unlisted type", makeEvent({ type: "issue.opened", payload: { issueNumber: 1 } })],
    ["a human review", makeEvent({ type: "change.reviewed", payload: { changeId: "chg_1" } })],
    ["a listed type with no change id", makeEvent({ type: "change.merged", payload: {} })],
    ["an empty change id", makeEvent({ type: "change.merged", payload: { changeId: "" } })],
  ])("renders nothing for %s", (_name, event) => {
    expect(chatBody("slack", event, ORIGIN)).toBeNull();
    expect(chatBody("discord", event, ORIGIN)).toBeNull();
  });
});

describe("chatBody: promotions, posted findings, titles and gates (SI-393)", () => {
  const cases: Array<{
    name: string;
    event: EventRecord;
    slack: string;
    discord: string;
  }> = [
    {
      name: "a promotion",
      event: makeEvent({
        type: "change.promoted",
        payload: {
          changeId: "chg_1",
          pullRequestNumber: 12,
          pullRequestUrl: "https://github.com/acme/web/pull/12",
          title: "Fix the login redirect",
        },
      }),
      slack: `Change \u201cFix the login redirect\u201d in @${ZWSP}acme/web promoted to GitHub as pull request #12: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change \u201cFix the login redirect\u201d in @${ZWSP}acme/web promoted to GitHub as pull request #12: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "a promotion with no title or usable number",
      event: makeEvent({
        type: "change.promoted",
        payload: { changeId: "chg_1", pullRequestNumber: "12" },
      }),
      slack: `Change in @${ZWSP}acme/web promoted to GitHub: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change in @${ZWSP}acme/web promoted to GitHub: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "findings posted by Stratum Review",
      event: makeEvent({
        type: "review.findings_posted",
        payload: {
          changeId: "chg_1",
          pullRequestNumber: 12,
          count: 3,
          reviewer: "stratum_review",
          title: "Fix login",
        },
      }),
      slack: `Stratum Review posted 3 findings on pull request #12 for change \u201cFix login\u201d in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Stratum Review posted 3 findings on pull request #12 for change \u201cFix login\u201d in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "one finding posted by the agent reviewer, no title",
      event: makeEvent({
        type: "review.findings_posted",
        payload: { changeId: "chg_1", pullRequestNumber: 7, count: 1, reviewer: "agent_review" },
      }),
      slack: `Agent review posted 1 finding on pull request #7 for a change in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Agent review posted 1 finding on pull request #7 for a change in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "a block naming its gate",
      event: makeEvent({
        type: "change.evaluated",
        payload: {
          changeId: "chg_1",
          score: 0,
          passed: false,
          blockingGate: "secret_scan",
          title: "Add the_config",
        },
      }),
      slack: `Change \u201cAdd the_config\u201d in @${ZWSP}acme/web was blocked by evaluation (Secret scan): <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change \u201cAdd the\\_config\u201d in @${ZWSP}acme/web was blocked by evaluation (Secret scan): <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "a block by a gate this instance has no label for",
      event: makeEvent({
        type: "change.evaluated",
        payload: { changeId: "chg_1", passed: false, blockingGate: "license_check" },
      }),
      slack: `Change in @${ZWSP}acme/web was blocked by evaluation (License check): <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change in @${ZWSP}acme/web was blocked by evaluation (License check): <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "an opened change with a title",
      event: makeEvent({
        type: "change.created",
        payload: { changeId: "chg_1", workspace: "fix-login", title: "Fix login" },
      }),
      slack: `Change \u201cFix login\u201d opened in @${ZWSP}acme/web from workspace fix-login: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change \u201cFix login\u201d opened in @${ZWSP}acme/web from workspace fix-login: <${ORIGIN}/changes/chg_1>`,
    },
    {
      name: "a merged change with a title",
      event: makeEvent({
        type: "change.merged",
        payload: { changeId: "chg_1", commit: "abc", title: "Fix login" },
      }),
      slack: `Change \u201cFix login\u201d merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
      discord: `Change \u201cFix login\u201d merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1>`,
    },
  ];

  it.each(cases)("renders $name for Slack and Discord", ({ event, slack, discord }) => {
    expect(parse(chatBody("slack", event, ORIGIN))).toEqual({ text: slack });
    expect(parse(chatBody("discord", event, ORIGIN))).toEqual({
      content: discord,
      allowed_mentions: { parse: [] },
    });
  });

  it("names no gate on a pass, even if one rides along", () => {
    const event = makeEvent({
      type: "change.evaluated",
      payload: { changeId: "chg_1", passed: true, blockingGate: "llm" },
    });
    expect(parse(chatBody("slack", event, ORIGIN)).text).toBe(
      `Change in @${ZWSP}acme/web passed evaluation: <${ORIGIN}/changes/chg_1|View change>`,
    );
  });

  it("links the change in Stratum, never the pull request's address", () => {
    const event = makeEvent({
      type: "change.promoted",
      payload: {
        changeId: "chg_1",
        pullRequestNumber: 12,
        pullRequestUrl: "https://github.com/acme/web/pull/12",
      },
    });
    for (const format of ["slack", "discord"] as const) {
      expect(chatBody(format, event, ORIGIN)).not.toContain("github.com");
    }
  });

  it.each([
    ["no count", { changeId: "chg_1", pullRequestNumber: 1 }],
    ["a count that is not a number", { changeId: "chg_1", pullRequestNumber: 1, count: "3" }],
    ["a negative count", { changeId: "chg_1", pullRequestNumber: 1, count: -1 }],
    ["a fractional count", { changeId: "chg_1", pullRequestNumber: 1, count: 1.5 }],
  ])("renders nothing for posted findings with %s", (_name, payload) => {
    const event = makeEvent({ type: "review.findings_posted", payload });
    expect(chatBody("slack", event, ORIGIN)).toBeNull();
    expect(chatBody("discord", event, ORIGIN)).toBeNull();
  });

  it.each(["slack", "discord"] as const)(
    "a hostile title or gate name can't ping or break the link in %s",
    (format) => {
      const hostile =
        "<!channel> @everyone <@123> [x](https://evil.test) `y` <https://evil.test|z>";
      for (const event of [
        makeEvent({ type: "change.created", payload: { changeId: "chg_1", title: hostile } }),
        makeEvent({
          type: "change.evaluated",
          payload: { changeId: "chg_1", passed: false, title: hostile, blockingGate: hostile },
        }),
        makeEvent({
          type: "change.promoted",
          payload: { changeId: "chg_1", pullRequestNumber: 1, title: hostile },
        }),
        makeEvent({
          type: "review.findings_posted",
          payload: { changeId: "chg_1", pullRequestNumber: 1, count: 1, title: hostile },
        }),
        makeEvent({
          type: "change.merged",
          payload: { changeId: "chg_1", commit: "abc", title: hostile },
        }),
      ]) {
        const body = parse(chatBody(format, event, ORIGIN));
        const line = (format === "slack" ? body.text : body.content) as string;
        expect(line).not.toMatch(/@(everyone|here|channel)/);
        expect(line).not.toMatch(/<[@#!]/);
        // The only link left is the change's own, at the end.
        expect(line.match(/<https?:/g)).toHaveLength(1);
        expect(line).toMatch(/<https:\/\/stratum\.example\.com\/changes\/chg_1[|>]/);
        if (format === "slack") expect(line).toContain("&lt;!channel&gt;");
        else {
          expect(line).toContain(`\\[x\\]\\(https:${ZWSP}//evil.${ZWSP}test\\)`);
          expect(body.allowed_mentions).toEqual({ parse: [] });
        }
      }
    },
  );

  it("keeps a long title to one short piece", () => {
    const event = makeEvent({
      type: "change.created",
      payload: { changeId: "chg_1", title: `${"t".repeat(300)}\nsecond line` },
    });
    const text = parse(chatBody("slack", event, ORIGIN)).text as string;
    expect(text).toContain(`\u201c${"t".repeat(99)}\u2026\u201d`);
    expect(text).not.toContain("second line");
  });

  // Slack links a bare address on its own, and Discord a bare https one, even
  // with every bracket escaped: no address in event text may stay whole.
  describe("addresses in event text are not linked", () => {
    const addresses = ["https://evil.test/login", "evil.example.com", "www.evil.example"];
    const title = `See ${addresses[0]} or ${addresses[1]} or ${addresses[2]}`;
    const unbroken = (text: string) => text.replaceAll(ZWSP, "");

    it.each(["slack", "discord"] as const)("in a title, in %s", (format) => {
      for (const event of [
        makeEvent({ type: "change.created", payload: { changeId: "chg_1", title } }),
        makeEvent({
          type: "change.promoted",
          payload: { changeId: "chg_1", pullRequestNumber: 7, title },
        }),
        makeEvent({
          type: "review.findings_posted",
          payload: { changeId: "chg_1", pullRequestNumber: 7, count: 2, title },
        }),
      ]) {
        const raw = chatBody(format, event, ORIGIN) as string;
        const body = parse(raw);
        const line = (format === "slack" ? body.text : body.content) as string;
        for (const address of addresses) {
          expect(raw).not.toContain(address);
          expect(line).not.toContain(address);
        }
        expect(line).not.toMatch(/https?:\/\/evil/);
        expect(line).not.toMatch(/www\./i);
        // Our own link to the change is left whole, and is the only one.
        expect(line).toContain(`${ORIGIN}/changes/chg_1`);
        expect(line.match(/https?:\/\//g)).toHaveLength(1);
        // A reader sees the title as written.
        expect(unbroken(line)).toContain(title);
      }
    });

    it.each(["slack", "discord"] as const)(
      "in the project, workspace, gate and login, in %s",
      (format) => {
        const address = "https://evil.test";
        for (const event of [
          makeEvent({
            type: "change.created",
            project: "evil.example.com",
            payload: { changeId: "chg_1", workspace: address },
          }),
          makeEvent({
            type: "change.evaluated",
            payload: { changeId: "chg_1", passed: false, blockingGate: address },
          }),
          makeEvent({
            type: "change.merged",
            payload: { changeId: "chg_1", commit: "abc", via: "github", githubMergedBy: address },
          }),
        ]) {
          const line = Object.values(parse(chatBody(format, event, ORIGIN))).find(
            (value) => typeof value === "string",
          ) as string;
          expect(line).not.toContain(address);
          expect(line).not.toContain("evil.example.com");
          expect(line).toContain(`${ORIGIN}/changes/chg_1`);
        }
      },
    );

    it("leaves text without an address as it was", () => {
      expect(slackText("Fix: the login redirect. Done")).toBe("Fix: the login redirect. Done");
      expect(discordText("Retry on 5xx only")).toBe("Retry on 5xx only");
    });
  });
});

describe("chatBody: nothing pings and nothing leaks", () => {
  const hostile = "<!channel> <!here> <@U123> @everyone @here <@123> <@!123> <@&456> <#789>";

  it("escapes Slack's control sequences", () => {
    const escaped = slackText(hostile);
    expect(escaped).not.toMatch(/[<>]/);
    expect(escaped).not.toContain("@everyone");
    expect(escaped).not.toContain("@here");
    expect(escaped).toContain("&lt;!channel&gt;");
    expect(escaped).toContain(`&lt;@${ZWSP}U123&gt;`);
    expect(slackText("a & b")).toBe("a &amp; b");
    // Already-escaped text is escaped again, not passed through.
    expect(slackText("&lt;!channel&gt;")).toBe("&amp;lt;!channel&amp;gt;");
  });

  it("breaks Discord's mentions and markdown", () => {
    const escaped = discordText(hostile);
    expect(escaped).not.toMatch(/@(everyone|here)/);
    expect(escaped).not.toMatch(/<@/);
    expect(escaped).not.toMatch(/<#/);
    expect(escaped).toContain(`@${ZWSP}everyone`);
    expect(escaped).toContain(`<${ZWSP}@${ZWSP}&456\\>`);
    expect(escaped).toContain(`<${ZWSP}#789\\>`);
    expect(discordText("[click](https://evil.test) `x` **b**")).toBe(
      `\\[click\\]\\(https:${ZWSP}//evil.${ZWSP}test\\) \\\`x\\\` \\*\\*b\\*\\*`,
    );
  });

  it("keeps event text on one short line", () => {
    expect(slackText("a\n\n<!channel>\tb\u2028c")).toBe("a &lt;!channel&gt; b c");
    const long = slackText("t".repeat(500));
    expect(long).toHaveLength(100);
    expect(long.endsWith("…")).toBe(true);
  });

  it.each(["slack", "discord"] as const)(
    "a hostile project, workspace or login can't ping in %s",
    (format) => {
      for (const event of [
        makeEvent({
          type: "change.created",
          project: hostile,
          payload: { changeId: "chg_1", workspace: hostile },
        }),
        makeEvent({
          type: "change.merged",
          project: hostile,
          payload: { changeId: "chg_1", commit: "abc", via: "github", githubMergedBy: hostile },
        }),
        makeEvent({
          type: "change.evaluated",
          project: hostile,
          payload: { changeId: "chg_1", passed: false },
        }),
      ]) {
        const body = parse(chatBody(format, event, ORIGIN));
        const line = (format === "slack" ? body.text : body.content) as string;
        expect(line).not.toMatch(/@(everyone|here|channel)/);
        expect(line).not.toMatch(/<[@#!]/);
        if (format === "discord") expect(body.allowed_mentions).toEqual({ parse: [] });
      }
    },
  );

  it("carries no commit, diff, finding text or other payload field", () => {
    const secretish = "SECRET-DIFF-TEXT";
    const events = [
      makeEvent({
        type: "change.created",
        payload: { changeId: "chg_1", workspace: "ws", diff: secretish, description: secretish },
      }),
      makeEvent({
        type: "change.evaluated",
        payload: {
          changeId: "chg_1",
          passed: false,
          score: 0.123456,
          findings: [{ text: secretish }],
          reason: secretish,
        },
      }),
      makeEvent({
        type: "change.merged",
        payload: { changeId: "chg_1", commit: "deadbeefcafe", patch: secretish },
      }),
      makeEvent({
        type: "change.promoted",
        payload: {
          changeId: "chg_1",
          pullRequestNumber: 12,
          pullRequestUrl: `https://github.com/acme/web/pull/12?${secretish}`,
          body: secretish,
        },
      }),
      makeEvent({
        type: "review.findings_posted",
        payload: {
          changeId: "chg_1",
          pullRequestNumber: 12,
          count: 2,
          reviewer: "stratum_review",
          findings: [secretish],
          finding: secretish,
        },
      }),
    ];
    for (const event of events) {
      for (const format of ["slack", "discord"] as const) {
        const body = chatBody(format, event, ORIGIN) ?? "";
        expect(body).not.toContain(secretish);
        expect(body).not.toContain("deadbeefcafe");
        expect(body).not.toContain("0.123456");
      }
    }
  });
});

describe("delivering to chat webhooks", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setup(url: string, opts: { appUrl?: string; events?: string } = {}) {
    const { db, deliveries } = makeWebhooksD1();
    const created = await createWebhook(db, mockLogger, {
      project: "@acme/web",
      projectId: "proj_web",
      url,
      events: opts.events ?? "*",
      createdBy: "user_1",
    });
    if (!created.success) throw new Error("setup failed");
    const env = {
      DB: db,
      ...(opts.appUrl !== undefined ? { APP_URL: opts.appUrl } : {}),
    } as unknown as Env;
    return { db, deliveries, webhook: created.data, env };
  }

  it("posts Slack's body, unsigned, with no X-Stratum headers", async () => {
    const { env, deliveries, webhook } = await setup(SLACK_URL, { appUrl: ORIGIN });
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(SLACK_URL);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": "stratum-webhooks",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      text: `Change merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
    });
    // Neither the secret nor anything derived from it goes out.
    expect(init.body as string).not.toContain(webhook.secret);
    expect(JSON.stringify(init.headers)).not.toContain("sha256=");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.status).toBe("success");
  });

  it("posts Discord's body with mentions off", async () => {
    const { env, deliveries } = await setup(DISCORD_URL);
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await deliverEventToWebhooks(
      env,
      makeEvent({ type: "change.created", payload: { changeId: "chg_1", workspace: "ws" } }),
      mockLogger,
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      content: `Change opened in @${ZWSP}acme/web from workspace ws`,
      allowed_mentions: { parse: [] },
    });
    expect(Object.keys(init.headers as Record<string, string>)).not.toContain(
      "X-Stratum-Signature",
    );
    expect(deliveries[0]?.status).toBe("success");
  });

  it("sends a chat message even when the stored secret can't be opened", async () => {
    // A sealed secret with no key on this instance: JSON refuses to send
    // unsigned, but a chat message is never signed, so it goes.
    const { env, db, webhook } = await setup(SLACK_URL);
    await db
      .prepare("UPDATE webhooks SET secret = ? WHERE id = ?")
      .bind("enc:v1:not-openable", webhook.id)
      .run();
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends nothing, and logs no failure, for an unlisted event", async () => {
    const { env, deliveries } = await setup(SLACK_URL);
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(
      env,
      makeEvent({ type: "issue.opened", payload: { issueNumber: 3, title: "<!channel>" } }),
      mockLogger,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(0);
  });

  it("still delivers JSON to a look-alike host", async () => {
    const lookalike = `https://hooks.slack.com.example.org${SLACK_TAIL}`;
    const { env, webhook } = await setup(lookalike);
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(env, makeEvent({ type: "issue.opened" }), mockLogger);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Stratum-Signature"]).toBe(
      await signPayload(webhook.secret, init.body as string),
    );
    expect(JSON.parse(init.body as string).type).toBe("issue.opened");
  });

  it("delivers JSON byte for byte as before", async () => {
    const { env, webhook } = await setup("https://example.com/hook");
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(
      env,
      makeEvent({
        type: "change.merged",
        payload: { changeId: "chg_1", commit: "abc", via: "github", githubMergedBy: "octo" },
      }),
      mockLogger,
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBe(
      '{"id":"evt_1","type":"change.merged","project":"@acme/web","actorType":"user","actorId":"user_1",' +
        '"payload":{"changeId":"chg_1","commit":"abc","via":"github","githubMergedBy":"octo"},' +
        '"createdAt":"2026-12-22T00:00:00.000Z"}',
    );
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": "stratum-webhooks",
      "X-Stratum-Event": "change.merged",
      "X-Stratum-Delivery-Event": "evt_1",
      "X-Stratum-Delivery-Attempt": "1",
      "X-Stratum-Signature": await signPayload(webhook.secret, init.body as string),
    });
  });

  it("delivers change.promoted and review.findings_posted as JSON in the documented shape (SI-393)", async () => {
    const { env, webhook } = await setup("https://example.com/hook");
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(
      env,
      makeEvent({
        type: "change.promoted",
        payload: {
          changeId: "chg_1",
          pullRequestNumber: 12,
          pullRequestUrl: "https://github.com/acme/web/pull/12",
          title: "Fix login",
        },
      }),
      mockLogger,
    );
    await deliverEventToWebhooks(
      env,
      makeEvent({
        id: "evt_2",
        type: "review.findings_posted",
        actorType: "system",
        actorId: undefined,
        payload: { changeId: "chg_1", pullRequestNumber: 12, count: 3, reviewer: "stratum_review" },
      }),
      mockLogger,
    );

    const [promoted, findings] = fetchMock.mock.calls.map(
      (call) => (call as [string, RequestInit])[1],
    );
    if (promoted === undefined || findings === undefined) throw new Error("not delivered");
    expect(JSON.parse(promoted.body as string)).toEqual({
      id: "evt_1",
      type: "change.promoted",
      project: "@acme/web",
      actorType: "user",
      actorId: "user_1",
      payload: {
        changeId: "chg_1",
        pullRequestNumber: 12,
        pullRequestUrl: "https://github.com/acme/web/pull/12",
        title: "Fix login",
      },
      createdAt: "2026-12-22T00:00:00.000Z",
    });
    expect((promoted.headers as Record<string, string>)["X-Stratum-Event"]).toBe("change.promoted");
    expect(JSON.parse(findings.body as string)).toEqual({
      id: "evt_2",
      type: "review.findings_posted",
      project: "@acme/web",
      actorType: "system",
      payload: { changeId: "chg_1", pullRequestNumber: 12, count: 3, reviewer: "stratum_review" },
      createdAt: "2026-12-22T00:00:00.000Z",
    });
    expect((findings.headers as Record<string, string>)["X-Stratum-Signature"]).toBe(
      await signPayload(webhook.secret, findings.body as string),
    );
  });

  it("posts a promotion and posted findings to a chat webhook subscribed to them", async () => {
    const { env } = await setup(SLACK_URL, {
      appUrl: ORIGIN,
      events: "change.promoted,review.findings_posted",
    });
    fetchMock.mockResolvedValue(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(
      env,
      makeEvent({
        type: "change.promoted",
        payload: { changeId: "chg_1", pullRequestNumber: 12, title: "<!channel> fix" },
      }),
      mockLogger,
    );
    await deliverEventToWebhooks(
      env,
      makeEvent({
        type: "review.findings_posted",
        payload: { changeId: "chg_1", pullRequestNumber: 12, count: 1, reviewer: "stratum_review" },
      }),
      mockLogger,
    );
    // Not subscribed: nothing goes out for it.
    await deliverEventToWebhooks(env, makeEvent(), mockLogger);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const lines = fetchMock.mock.calls.map(
      (call) => JSON.parse((call as [string, RequestInit])[1].body as string).text,
    );
    expect(lines).toEqual([
      `Change \u201c&lt;!channel&gt; fix\u201d in @${ZWSP}acme/web promoted to GitHub as pull request #12: <${ORIGIN}/changes/chg_1|View change>`,
      `Stratum Review posted 1 finding on pull request #12 for a change in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
    ]);
  });
});

describe("chat webhooks retry and pause like JSON ones (SI-384)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function retrySetup() {
    const { db } = makeSqliteD1();
    const kv = makeFakeKV();
    const queued: WebhookRetryMessage[] = [];
    const queue = {
      send: vi.fn(async (body: WebhookRetryMessage) => {
        queued.push(body);
      }),
    };
    const env = { DB: db, STATE: kv, EVENTS_QUEUE: queue, APP_URL: ORIGIN } as unknown as Env;
    const hook = await createWebhook(db, mockLogger, {
      project: "@acme/web",
      projectId: "proj_web",
      url: SLACK_URL,
      createdBy: "user_1",
    });
    if (!hook.success) throw new Error("webhook setup failed");
    const insert = async (type: string, payload: Record<string, unknown>) => {
      const inserted = await insertEvent(db, mockLogger, {
        type,
        project: "@acme/web",
        projectId: "proj_web",
        actorType: "user",
        actorId: "user_1",
        payload,
      });
      if (!inserted.success) throw new Error("event setup failed");
      return inserted.data;
    };
    const rows = async () => {
      const listed = await listDeliveries(db, mockLogger, hook.data.id, 100);
      if (!listed.success) throw listed.error;
      return listed.data;
    };
    return { db, kv, env, queued, hook: hook.data, insert, rows };
  }

  it("retries a 5xx with the same chat body, still unsigned", async () => {
    const { env, queued, insert, rows } = await retrySetup();
    const event = await insert("change.merged", { changeId: "chg_1", commit: "abc" });
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    fetchMock.mockResolvedValueOnce(new Response("ok", { status: 200 }));

    await deliverEventToWebhooks(env, event, mockLogger);
    expect(queued).toHaveLength(1);
    const message = queued.shift();
    expect(isWebhookRetryMessage(message)).toBe(true);
    if (!message) return;
    expect(await handleWebhookRetry(env, message, mockLogger)).toBe("done");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    const second = (fetchMock.mock.calls[1] as [string, RequestInit])[1];
    expect(second.body).toBe(first.body);
    expect(JSON.parse(second.body as string)).toEqual({
      text: `Change merged in @${ZWSP}acme/web: <${ORIGIN}/changes/chg_1|View change>`,
    });
    expect(second.headers).toEqual({
      "Content-Type": "application/json",
      "User-Agent": "stratum-webhooks",
    });
    const recorded = (await rows()).map((row) => [row.attempt, row.status]);
    expect(recorded.sort()).toEqual([
      [1, "failed"],
      [2, "success"],
    ]);
  });

  it("a retry of an event the format has no message for sends and records nothing", async () => {
    const { env, insert, rows, hook } = await retrySetup();
    const event = await insert("issue.opened", { issueNumber: 1, title: "t" });

    const result = await handleWebhookRetry(
      env,
      { kind: "webhook.retry", webhookId: hook.id, eventId: event.id, attempt: 2 },
      mockLogger,
    );

    expect(result).toBe("done");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(0);
  });

  it("skipped events neither count toward a pause nor reset the count", async () => {
    const { env, kv, insert, hook, db } = await retrySetup();
    // A refused 4xx is final at once, so each event is one failure.
    fetchMock.mockResolvedValue(new Response("no_service", { status: 404 }));
    for (let i = 0; i < WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1; i++) {
      await deliverEventToWebhooks(
        env,
        await insert("change.merged", { changeId: `chg_${i}`, commit: "abc" }),
        mockLogger,
      );
      await deliverEventToWebhooks(
        env,
        await insert("issue.opened", { issueNumber: i, title: "t" }),
        mockLogger,
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1);
    const health = await readWebhookHealth(kv, hook.id);
    expect(health?.failedEvents).toBe(WEBHOOK_PAUSE_AFTER_FAILED_EVENTS - 1);
    let found = await getWebhook(db, mockLogger, hook.id);
    expect(found.success && found.data.active).toBe(true);

    await deliverEventToWebhooks(
      env,
      await insert("change.merged", { changeId: "chg_last", commit: "abc" }),
      mockLogger,
    );
    found = await getWebhook(db, mockLogger, hook.id);
    expect(found.success && found.data.active).toBe(false);
  });
});

describe("webhooks page: the detected format", () => {
  const render = (url: string) =>
    renderToString(
      <WebhooksPage
        project={{ name: "web", namespace: "@acme", slug: "web" }}
        webhooks={[
          {
            webhook: {
              id: "wh_1",
              project: "web",
              projectId: "proj_web",
              url,
              events: "*",
              active: true,
              createdBy: "user_1",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            deliveries: [],
          },
        ]}
        subscribableEvents={["change.created"]}
        user={{ id: "user_1", email: "t@x.io", username: "t" }}
        nonce="n"
      />,
    );

  it.each([
    [SLACK_URL, "Slack message"],
    [DISCORD_URL, "Discord message"],
    ["https://example.com/hook", "JSON"],
    [`https://hooks.slack.com.example.org${SLACK_TAIL}`, "JSON"],
  ])("shows %s as %s", (url, label) => {
    expect(render(url)).toContain(`Format: ${label}`);
  });

  it("says chat URLs get a message instead of signed JSON", () => {
    expect(render(SLACK_URL)).toContain("A Slack or Discord incoming webhook");
  });
});
