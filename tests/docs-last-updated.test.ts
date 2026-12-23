/**
 * A doc's "Last updated" line stays within 14 days of its newest commit
 * (SI-450). Two status docs said 2026-11-02 for weeks while commits kept
 * changing them, so a reader could not tell how current they were.
 *
 * The newest commit comes from `git log`. Without git, outside a work tree, or
 * in a shallow clone (where every file's newest commit looks like the tip),
 * the check is skipped rather than guessed.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const MAX_LAG_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The date on a doc's "Last updated" line, e.g. `Last updated: 2026-12-23 — ...`. */
function lastUpdatedDate(text: string): string | null {
  const match = /^[*_\s]*Last updated:?[*_]*\s*(\d{4}-\d{2}-\d{2})(?!\d)/im.exec(text);
  return match?.[1] ?? null;
}

/** How many whole days the stated date is behind the commit date. */
function lagDays(stated: string, committed: string): number {
  return Math.round((Date.parse(committed) - Date.parse(stated)) / DAY_MS);
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: "pipe" }).trim();
  } catch {
    return null;
  }
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

const gitUsable =
  git(["rev-parse", "--is-inside-work-tree"]) === "true" &&
  git(["rev-parse", "--is-shallow-repository"]) === "false";

describe("docs' Last updated lines (SI-450)", () => {
  it.skipIf(!gitUsable)(
    `are no more than ${MAX_LAG_DAYS} days older than each doc's newest commit`,
    () => {
      const stale: string[] = [];
      let dated = 0;
      for (const file of markdownFiles(join(ROOT, "docs"))) {
        const stated = lastUpdatedDate(readFileSync(file, "utf8"));
        if (stated === null) continue;
        dated++;
        const path = relative(ROOT, file);
        // Committer date: when the change landed, which is what the line should track.
        const committed = git(["log", "-1", "--format=%cs", "--", path]);
        // Not committed yet: nothing to compare with.
        if (!committed) continue;
        const lag = lagDays(stated, committed);
        // An impossible date (2026-13-23) can't be compared, so it fails too.
        if (!Number.isFinite(lag)) {
          stale.push(`${path}: "Last updated: ${stated}" is not a real date. Fix the line.`);
        } else if (lag > MAX_LAG_DAYS) {
          stale.push(
            `${path}: "Last updated: ${stated}" is ${lag} days older than its newest commit (${committed}). Update the line.`,
          );
        }
      }
      expect(dated).toBeGreaterThan(0);
      expect(stale).toEqual([]);
    },
  );

  it("reads the date from the line", () => {
    expect(lastUpdatedDate("# Title\n\nLast updated: 2026-12-23 — what changed\n")).toBe(
      "2026-12-23",
    );
    expect(lastUpdatedDate("**Last updated:** 2026-01-05\n")).toBe("2026-01-05");
    expect(lastUpdatedDate("_Last updated 2026-02-01_\n")).toBe("2026-02-01");
    expect(lastUpdatedDate("- Last updated timestamp\n")).toBeNull();
    expect(lastUpdatedDate("No date here.\n")).toBeNull();
  });

  it("counts the lag in days", () => {
    expect(lagDays("2026-11-02", "2026-12-23")).toBe(51);
    expect(lagDays("2026-12-09", "2026-12-23")).toBe(14);
    expect(lagDays("2026-12-23", "2026-12-20")).toBe(-3);
    expect(Number.isFinite(lagDays("2026-13-23", "2026-12-20"))).toBe(false);
  });
});
