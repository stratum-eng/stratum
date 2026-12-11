/**
 * SI-24: the change page names people and agents, not ids, and evaluators by
 * label. `resolveActorNames` runs its real SQL against a migrated SQLite.
 */
import { describe, expect, it, vi } from "vitest";
import { resolveActorNames } from "../src/storage/actor-names";
import { checkStatusLabel, evaluatorLabel } from "../src/ui/format";
import { renderMarkdown } from "../src/ui/markdown";
import type { Logger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

describe("resolveActorNames", () => {
  function seeded() {
    const { db, raw } = makeSqliteD1();
    raw
      .prepare("INSERT INTO users (id, email, username, token_hash) VALUES (?, ?, ?, ?)")
      .run("usr_a", "a@example.com", "ada", "h1");
    raw
      .prepare("INSERT INTO agents (id, name, owner_id, token_hash) VALUES (?, ?, ?, ?)")
      .run("agt_1", "Demo builder", "usr_a", "h2");
    return db;
  }

  it("maps user ids to usernames and agent ids to names, leaving unknown ids out", async () => {
    const result = await resolveActorNames(seeded(), logger, {
      userIds: ["usr_a", "usr_a", "usr_gone"],
      agentIds: ["agt_1", "agt_gone"],
    });
    expect(result).toEqual({
      success: true,
      data: { users: { usr_a: "ada" }, agents: { agt_1: "Demo builder" } },
    });
  });

  it("runs one query per kind however many rows name the same actors", async () => {
    const db = seeded();
    const prepare = vi.spyOn(db, "prepare");
    await resolveActorNames(db, logger, {
      userIds: Array.from({ length: 30 }, () => "usr_a"),
      agentIds: Array.from({ length: 30 }, () => "agt_1"),
    });
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("queries nothing when there is no one to name", async () => {
    const db = seeded();
    const prepare = vi.spyOn(db, "prepare");
    const result = await resolveActorNames(db, logger, { userIds: [], agentIds: [] });
    expect(result).toEqual({ success: true, data: { users: {}, agents: {} } });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("returns the failure as a value", async () => {
    const db = {
      prepare: () => {
        throw new Error("boom");
      },
    } as unknown as D1Database;
    const result = await resolveActorNames(db, logger, { userIds: ["usr_a"], agentIds: [] });
    expect(result.success).toBe(false);
  });
});

describe("evaluatorLabel", () => {
  it("labels every evaluator type a policy can name", () => {
    expect(evaluatorLabel("secret_scan")).toBe("Secret scan");
    expect(evaluatorLabel("diff")).toBe("Diff check");
    expect(evaluatorLabel("sandbox")).toBe("Tests");
    expect(evaluatorLabel("llm")).toBe("LLM review");
    expect(evaluatorLabel("webhook")).toBe("Webhook");
  });

  it("puts an unknown type in words rather than snake_case", () => {
    expect(evaluatorLabel("license_check")).toBe("License check");
  });
});

describe("labels for keys that name Object.prototype members", () => {
  it("falls back to words, never a function", () => {
    expect(evaluatorLabel("toString")).toBe("ToString");
    expect(evaluatorLabel("__proto__")).toBe("Proto");
    expect(evaluatorLabel("constructor")).toBe("Constructor");
    expect(checkStatusLabel("constructor")).toBe("Constructor");
    expect(checkStatusLabel("hasOwnProperty")).toBe("HasOwnProperty");
    expect(checkStatusLabel("toString")).toBe("ToString");
  });

  it("still labels known check statuses and words unknown ones", () => {
    expect(checkStatusLabel("queued")).toBe("Queued");
    expect(checkStatusLabel("errored")).toBe("Errored");
    expect(checkStatusLabel("cancelled_by_runner")).toBe("Cancelled by runner");
  });
});

describe("renderMarkdown", () => {
  it("renders GFM and strips anything executable", () => {
    const html = renderMarkdown(
      "**bold** [x](javascript:alert(1)) <img src=x onerror=alert(1)>\n\n- a",
    );
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<li>a</li>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("onerror");
  });

  it("moves headings down by the offset, capped at h6", () => {
    expect(renderMarkdown("# One", { headingOffset: 2 })).toContain("<h3>One</h3>");
    expect(renderMarkdown("##### Five", { headingOffset: 2 })).toContain("<h6>Five</h6>");
    expect(renderMarkdown("# One")).toContain("<h1>One</h1>");
  });
});
