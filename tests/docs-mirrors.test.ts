import { describe, expect, it } from "vitest";
// @ts-expect-error - plain .mjs build script, no type declarations
import { auditMirrors } from "../website/scripts/mirror-docs.mjs";

/**
 * The docs site's guide and reference pages are committed copies of
 * `docs/user-guide/` and `docs/api/`, rendered by
 * `website/scripts/mirror-docs.mjs`. Nothing regenerates them at build time, so
 * an edit to `docs/` that skips `npm run sync:guides` ships a stale page, and
 * the docs workflow that checks for it is not a required check: PR #683 merged
 * a FAQ entry without its mirror and broke main's docs build (SI-133).
 *
 * This runs the script's own comparison, the one `npm run check:guides` runs,
 * inside the main suite. If SI-69 moves the mirrors to build time, this test
 * goes with the committed copies.
 */
interface Audit {
  mirrors: number;
  stale: { page: string; source: string }[];
  problems: string[];
}

const FIX = "Run `cd website && npm run sync:guides` and commit the regenerated pages.";

describe("docs-site mirrors", () => {
  it("has mirrors to check", async () => {
    const { mirrors } = (await auditMirrors()) as Audit;
    expect(mirrors).toBeGreaterThan(0);
  });

  it("keeps every mirrored page in sync with its source in docs/", async () => {
    const { stale } = (await auditMirrors()) as Audit;
    const message = stale.length
      ? `${stale.map(({ page, source }) => `${page} is out of sync with ${source}`).join("\n")}\n${FIX}`
      : "";
    expect(stale, message).toEqual([]);
  });

  it("publishes every page from exactly one source", async () => {
    const { problems } = (await auditMirrors()) as Audit;
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
