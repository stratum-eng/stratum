import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
/**
 * Stratum issue SI-64: issue labels and comments over MCP. Driven through the
 * whole Worker against real SQLite, in the style of
 * `mcp-org-project-change-tools.test.ts`, so each call lands on the real
 * issues route and comes back with its answer, refusals included.
 *
 * Driven through the whole Worker against real SQLite, in the style of
 * `mcp-endpoint.test.ts`: each tool call must land on the REAL route handler
 * and come back with that route's answer — its refusals included. The
 * assertions therefore check text only the real route produces ("requires
 * write access", "must be accepted before promotion"), never just "an error
 * happened", which a mis-wired path would also satisfy.
 */
import { issueTokens, registerClient } from "../src/storage/oauth";
import { setProject } from "../src/storage/state";
import type { Env, ProjectEntry } from "../src/types";
import { hashToken } from "../src/utils/crypto";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
} as unknown as Logger;

const ORIGIN = "https://stratum.test";

/** alice: admin of acme. wren: acme member with a write team. reed: plain
 * (read-only) acme member. otto: no relation to acme. */
// Built rather than written out, so the fake tokens don't read as leaked
// credentials to a secret scanner.
const fakeUserToken = (digit: string): string => `stratum_user_${digit.repeat(32)}`;
const TOKENS = {
  alice: fakeUserToken("1"),
  wren: fakeUserToken("2"),
  reed: fakeUserToken("3"),
  otto: fakeUserToken("4"),
} as const;

let env: Env;
let db: D1Database;

interface RpcReply {
  result?: { content?: Array<{ text: string }>; isError?: boolean };
  error?: { code: number; message: string };
}

async function call(name: string, args: unknown, token: string): Promise<RpcReply> {
  const response = await app.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
  );
  return (await response.json()) as RpcReply;
}

function text(reply: RpcReply): string {
  return reply.result?.content?.map((part) => part.text).join("\n") ?? "";
}

/** A successful tool result, parsed. Fails the test with the tool's own text
 * otherwise, so a refusal reads as what it was. */
function ok<T>(reply: RpcReply): T {
  expect(reply.error).toBeUndefined();
  if (reply.result?.isError) throw new Error(`tool failed: ${text(reply)}`);
  return JSON.parse(text(reply)) as T;
}

function refused(reply: RpcReply, needle: string): void {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).toBe(true);
  expect(text(reply)).toContain("Stratum API error");
  expect(text(reply)).toContain(needle);
}

async function readOnlyGrant(userId: string): Promise<string> {
  const client = await registerClient(db, logger, {
    clientName: "Reader",
    redirectUris: ["http://127.0.0.1:9000/cb"],
  });
  if (!client.success) throw new Error("client setup failed");
  const tokens = await issueTokens(db, logger, {
    clientId: client.data.client.id,
    userId,
    scope: "mcp:read",
  });
  if (!tokens.success) throw new Error("token setup failed");
  return tokens.data.accessToken;
}

const PROJECT: ProjectEntry = {
  id: "prj_web",
  name: "web",
  slug: "web",
  namespace: "@acme",
  ownerId: "org_acme",
  ownerType: "org",
  remote: "https://artifacts.test/acme-web.git",
  createdAt: "2026-10-01T00:00:00.000Z",
  visibility: "private",
};

beforeEach(async () => {
  const made = makeSqliteD1();
  db = made.db;
  env = {
    DB: db,
    STATE: makeFakeKV(),
    EVENTS_QUEUE: { send: async () => {} },
  } as unknown as Env;

  const users: Array<[string, string, string]> = [
    ["usr_alice", "alice", TOKENS.alice],
    ["usr_wren", "wren", TOKENS.wren],
    ["usr_reed", "reed", TOKENS.reed],
    ["usr_otto", "otto", TOKENS.otto],
  ];
  for (const [id, username, token] of users) {
    await db
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .bind(id, `${username}@test`, username, await hashToken(token))
      .run();
  }
  const raw = made.raw;
  raw
    .prepare("INSERT INTO orgs (id, name, slug, owner_id) VALUES (?, ?, ?, ?)")
    .run("org_acme", "Acme", "acme", "usr_alice");
  const member = raw.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)");
  member.run("org_acme", "usr_alice", "admin");
  member.run("org_acme", "usr_wren", "member");
  member.run("org_acme", "usr_reed", "member");
  raw
    .prepare("INSERT INTO teams (id, org_id, name, slug, permissions) VALUES (?, ?, ?, ?, ?)")
    .run("team_dev", "org_acme", "Dev", "dev", "write");
  raw
    .prepare("INSERT INTO team_members (team_id, user_id) VALUES (?, ?)")
    .run("team_dev", "usr_wren");

  const stored = await setProject(env.STATE, PROJECT, logger);
  if (!stored.success) throw stored.error;
  const change = raw.prepare(
    "INSERT INTO changes (id, project, project_id, workspace, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  change.run("chg_open", "@acme/web", "prj_web", "ws1", "open", "2026-10-02T00:00:00.000Z");
  change.run("chg_merged", "@acme/web", "prj_web", "ws2", "merged", "2026-10-02T00:00:00.000Z");
});

type Issue = { number: number; body: string; labels: string[] };

async function openIssue(title: string): Promise<number> {
  const created = ok<{ issue: { number: number } }>(
    await call(
      "stratum_create_issue",
      { project: "@acme/web", title, body: "First line." },
      TOKENS.wren,
    ),
  );
  return created.issue.number;
}

describe("issue labels over MCP (SI-64)", () => {
  it("adds, removes, replaces and clears labels, and filters the listing by one", async () => {
    const number = await openIssue("Kill switch");
    const other = await openIssue("Unrelated");

    const added = ok<{ issue: Issue }>(
      await call(
        "stratum_update_issue",
        { project: "@acme/web", number, add_labels: ["workshop-pause", "p1"] },
        TOKENS.wren,
      ),
    );
    expect(added.issue.labels).toEqual(["p1", "workshop-pause"]);

    // Adding again keeps the existing set and dedupes.
    const again = ok<{ issue: Issue }>(
      await call(
        "stratum_update_issue",
        {
          project: "@acme/web",
          number,
          add_labels: ["p1", "ui"],
          remove_labels: ["workshop-pause"],
        },
        TOKENS.wren,
      ),
    );
    expect(again.issue.labels).toEqual(["p1", "ui"]);

    const paused = ok<{ issue: Issue }>(
      await call(
        "stratum_update_issue",
        { project: "@acme/web", number, add_labels: ["workshop-pause"] },
        TOKENS.wren,
      ),
    );
    expect(paused.issue.labels).toEqual(["p1", "ui", "workshop-pause"]);

    // Removal matches the stored label exactly; a padded name removes nothing.
    const padded = ok<{ issue: Issue }>(
      await call(
        "stratum_update_issue",
        { project: "@acme/web", number, remove_labels: [" ui "] },
        TOKENS.wren,
      ),
    );
    expect(padded.issue.labels).toEqual(["p1", "ui", "workshop-pause"]);

    const filtered = ok<{ issues: Array<{ number: number; labels: string[] }> }>(
      await call(
        "stratum_list_issues",
        { project: "@acme/web", status: "open", label: "workshop-pause" },
        TOKENS.reed,
      ),
    );
    expect(filtered.issues.map((i) => i.number)).toEqual([number]);
    expect(filtered.issues.map((i) => i.number)).not.toContain(other);

    const replaced = ok<{ issue: Issue }>(
      await call(
        "stratum_update_issue",
        { project: "@acme/web", number, labels: ["done"] },
        TOKENS.wren,
      ),
    );
    expect(replaced.issue.labels).toEqual(["done"]);

    const cleared = ok<{ issue: Issue }>(
      await call("stratum_update_issue", { project: "@acme/web", number, labels: [] }, TOKENS.wren),
    );
    expect(cleared.issue.labels).toEqual([]);

    const got = ok<{ issue: Issue }>(
      await call("stratum_get_issue", { project: "@acme/web", number }, TOKENS.reed),
    );
    expect(got.issue.labels).toEqual([]);
    expect(got.issue.body).toBe("First line.");
  });

  it("leaves the labels alone when an update names none", async () => {
    const number = await openIssue("Body edit");
    ok(
      await call(
        "stratum_update_issue",
        { project: "@acme/web", number, labels: ["keep"] },
        TOKENS.wren,
      ),
    );
    const edited = ok<{ issue: Issue }>(
      await call(
        "stratum_update_issue",
        { project: "@acme/web", number, body: "First line.\n\n## Workshop" },
        TOKENS.wren,
      ),
    );
    expect(edited.issue.labels).toEqual(["keep"]);
  });

  it("refuses 'labels' together with add/remove, and a label list that is not strings", async () => {
    const number = await openIssue("Bad args");
    const both = await call(
      "stratum_update_issue",
      { project: "@acme/web", number, labels: ["a"], add_labels: ["b"] },
      TOKENS.wren,
    );
    expect(both.result?.isError).toBe(true);
    expect(text(both)).toContain("Invalid arguments");
    expect(text(both)).toContain("not both");

    const notList = await call(
      "stratum_update_issue",
      { project: "@acme/web", number, labels: "a,b" },
      TOKENS.wren,
    );
    expect(text(notList)).toContain("must be an array of strings");
    const mixed = await call(
      "stratum_update_issue",
      { project: "@acme/web", number, add_labels: ["a", 2] },
      TOKENS.wren,
    );
    expect(text(mixed)).toContain("must contain only strings");
  });

  it("lets only project writers change labels", async () => {
    const number = await openIssue("Writers only");
    const reply = await call(
      "stratum_update_issue",
      { project: "@acme/web", number, labels: ["x"] },
      TOKENS.reed,
    );
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("Stratum API error");
    const got = ok<{ issue: Issue }>(
      await call("stratum_get_issue", { project: "@acme/web", number }, TOKENS.wren),
    );
    expect(got.issue.labels).toEqual([]);
  });
});

describe("labels when opening an issue (SI-78)", () => {
  it("opens a labelled issue for a writer, which the label filter finds", async () => {
    const created = ok<{ issue: Issue }>(
      await call(
        "stratum_create_issue",
        { project: "@acme/web", title: "Labelled", labels: ["workshop-queued", "p2", "p2"] },
        TOKENS.wren,
      ),
    );
    expect(created.issue.labels).toEqual(["p2", "workshop-queued"]);
    const listed = ok<{ issues: Array<{ number: number }> }>(
      await call(
        "stratum_list_issues",
        { project: "@acme/web", label: "workshop-queued" },
        TOKENS.reed,
      ),
    );
    expect(listed.issues.map((i) => i.number)).toEqual([created.issue.number]);
  });

  it("refuses labels from a reader and creates nothing, but lets the reader open one without", async () => {
    const count = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM issues").first<{ n: number }>())?.n;
    const before = await count();
    refused(
      await call(
        "stratum_create_issue",
        { project: "@acme/web", title: "Reader labels", labels: ["p1"] },
        TOKENS.reed,
      ),
      "write access",
    );
    expect(await count()).toBe(before);

    const plain = ok<{ issue: Issue }>(
      await call(
        "stratum_create_issue",
        { project: "@acme/web", title: "Reader plain" },
        TOKENS.reed,
      ),
    );
    expect(plain.issue.labels).toEqual([]);
    // An empty list sets nothing, so it needs nothing either.
    ok(
      await call(
        "stratum_create_issue",
        { project: "@acme/web", title: "Reader empty", labels: [] },
        TOKENS.reed,
      ),
    );
  });

  it("refuses more labels than an issue may carry", async () => {
    const labels = Array.from({ length: 21 }, (_, i) => `l${i}`);
    refused(
      await call(
        "stratum_create_issue",
        { project: "@acme/web", title: "Too many", labels },
        TOKENS.wren,
      ),
      "at most 20 labels",
    );
  });
});

describe("issue comments over MCP (SI-64)", () => {
  it("comments as a project reader and lists the thread oldest first", async () => {
    const number = await openIssue("Discuss");
    ok(
      await call(
        "stratum_comment_issue",
        { project: "@acme/web", number, body: "Contract written." },
        TOKENS.wren,
      ),
    );
    ok(
      await call(
        "stratum_comment_issue",
        { project: "@acme/web", number, body: "  Claimed.  " },
        TOKENS.reed,
      ),
    );
    const listed = ok<{
      comments: Array<{ body: string; authorType: string; authorId: string }>;
    }>(await call("stratum_list_issue_comments", { project: "@acme/web", number }, TOKENS.reed));
    expect(listed.comments.map((c) => c.body)).toEqual(["Contract written.", "Claimed."]);
    expect(listed.comments.map((c) => c.authorId)).toEqual(["usr_wren", "usr_reed"]);
    expect(listed.comments[0]?.authorType).toBe("user");

    const page = ok<{ comments: Array<{ body: string }> }>(
      await call(
        "stratum_list_issue_comments",
        { project: "@acme/web", number, limit: 1, offset: 1 },
        TOKENS.reed,
      ),
    );
    expect(page.comments.map((c) => c.body)).toEqual(["Claimed."]);
  });

  it("refuses an empty comment and a project the caller cannot read", async () => {
    const number = await openIssue("Empty");
    refused(
      await call(
        "stratum_comment_issue",
        { project: "@acme/web", number, body: "   " },
        TOKENS.wren,
      ),
      "body is required",
    );
    refused(
      await call(
        "stratum_comment_issue",
        { project: "@acme/web", number, body: "hi" },
        TOKENS.otto,
      ),
      "not found",
    );
    refused(
      await call(
        "stratum_comment_issue",
        { project: "@acme/web", number: 999, body: "hi" },
        TOKENS.wren,
      ),
      "not found",
    );
  });
});

describe("a read-only grant (mcp:read) on the issue tools", () => {
  it("reads issues and comments but cannot label or comment", async () => {
    const number = await openIssue("Scoped");
    const reader = await readOnlyGrant("usr_wren");
    ok(await call("stratum_get_issue", { project: "@acme/web", number }, reader));
    ok(await call("stratum_list_issues", { project: "@acme/web", label: "x" }, reader));
    ok(await call("stratum_list_issue_comments", { project: "@acme/web", number }, reader));
    refused(
      await call("stratum_update_issue", { project: "@acme/web", number, labels: ["x"] }, reader),
      "read-only",
    );
    refused(
      await call("stratum_comment_issue", { project: "@acme/web", number, body: "hi" }, reader),
      "read-only",
    );
  });
});
