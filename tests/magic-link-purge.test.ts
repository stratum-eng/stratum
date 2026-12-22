/**
 * SI-179: sign-in link rows hold an email in plain text, so the hourly purge
 * deletes them once they are an hour past expiry, used or not.
 */
import { describe, expect, it } from "vitest";
import {
  consumeMagicLink,
  createMagicLink,
  MAGIC_LINK_RETENTION_SECONDS,
  purgeExpiredMagicLinks,
} from "../src/storage/magic-links";
import { createLogger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger = createLogger({ component: "test" });

describe("purgeExpiredMagicLinks", () => {
  it("deletes links an hour past expiry, used or not, and keeps the rest", async () => {
    const { db, raw } = makeSqliteD1();
    const payload = { email: "a@example.com", intent: "signup" as const, username: "a" };
    for (const token of ["live", "used", "stale"]) {
      const created = await createMagicLink(db, token, payload, 900, logger);
      expect(created.success).toBe(true);
    }
    const consumed = await consumeMagicLink(db, "used", logger);
    expect(consumed.success && consumed.data?.email).toBe("a@example.com");

    const now = Math.floor(Date.now() / 1000);
    // "used" and "stale" expired over an hour ago; "live" still works.
    raw.exec(`UPDATE magic_links SET expires_at = ${now - MAGIC_LINK_RETENTION_SECONDS - 1}`);
    raw.exec(`UPDATE magic_links SET expires_at = ${now + 900} WHERE rowid = 1`);

    const purged = await purgeExpiredMagicLinks(db, logger, now);
    expect(purged.success && purged.data).toBe(2);
    const left = raw.prepare("SELECT COUNT(*) AS n FROM magic_links").get() as { n: number };
    expect(left.n).toBe(1);
    const live = await consumeMagicLink(db, "live", logger);
    expect(live.success && live.data?.email).toBe("a@example.com");
  });

  it("keeps a link that expired less than an hour ago", async () => {
    const { db, raw } = makeSqliteD1();
    await createMagicLink(db, "recent", { email: "b@example.com", intent: "login" }, 900, logger);
    const now = Math.floor(Date.now() / 1000);
    raw.exec(`UPDATE magic_links SET expires_at = ${now - 60}`);
    const purged = await purgeExpiredMagicLinks(db, logger, now);
    expect(purged.success && purged.data).toBe(0);
  });
});
