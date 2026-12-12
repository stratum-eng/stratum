/**
 * SI-104: the advisory review report script (`.github/scripts/advisory-review-report.sh`)
 * decides when an advisory reviewer has missed enough runs in a row to open an
 * alert. These tests run the script with a stand-in `gh` that answers from
 * files, so the streak walk is checked without GitHub.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", ".github", "scripts", "advisory-review-report.sh");
const NOTE = "Note a review that didn't run";
const CAP = "Note a capped review";

// Answers only the calls the streak makes. Run listings and job steps come
// already filtered from files (the real `gh` applies the --jq filter); writes
// are logged.
const FAKE_GH = `#!/usr/bin/env bash
dir="$FAKE_GH_DIR"
url=""
for arg in "$@"; do case "$arg" in repos/*) url="$arg" ;; esac; done
case "$url" in
  */actions/workflows/*/runs\\?*)
    page=$(printf '%s' "$url" | sed -n 's/.*[?&]page=\\([0-9]*\\).*/\\1/p')
    echo "runs page $page" >> "$dir/calls"
    [ -f "$dir/fail-runs" ] && exit 1
    cat "$dir/runs-$page" 2>/dev/null || true ;;
  */actions/runs/*/jobs)
    id=$(printf '%s' "$url" | sed -n 's#.*/actions/runs/\\([0-9]*\\)/jobs#\\1#p')
    cat "$dir/jobs-$id" 2>/dev/null || true ;;
  */issues\\?state=open*) cat "$dir/open" 2>/dev/null || true ;;
  */issues) echo "opened alert" >> "$dir/writes"; echo '{}' ;;
  *) echo "write $url" >> "$dir/writes"; echo '{}' ;;
esac
`;

let dir: string;

function run(env: Record<string, string> = {}): string {
  return execFileSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      FAKE_GH_DIR: dir,
      MODE: "streak",
      STATUS: "failed",
      DETAIL: "the review step failed",
      REVIEWER: "Claude Code review",
      WORKFLOW_FILE: "claude-review.yml",
      NOTE_STEP: NOTE,
      CAP_STEP: CAP,
      GH_TOKEN: "unused",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "1000",
      GITHUB_SERVER_URL: "https://github.example",
      DEDUPE_WAIT: "0",
      ...env,
    },
  });
}

/** One listing page: [id, status] pairs, newest first. */
function page(n: number, runs: Array<[number, string]>): void {
  writeFileSync(join(dir, `runs-${n}`), runs.map(([id, status]) => `${id} ${status}`).join("\n"));
}

function steps(id: number, names: string[]): void {
  writeFileSync(join(dir, `jobs-${id}`), names.join("\n"));
}

function opened(): boolean {
  try {
    return readFileSync(join(dir, "writes"), "utf8").includes("opened alert");
  } catch {
    return false;
  }
}

describe("the advisory review streak", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "advisory-report-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "gh"), FAKE_GH);
    chmodSync(join(dir, "bin", "gh"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("opens an alert after three misses in a row", () => {
    page(1, [
      [999, "completed"],
      [998, "completed"],
    ]);
    steps(999, ["Set up job", NOTE]);
    steps(998, [NOTE]);
    run();
    expect(opened()).toBe(true);
  });

  it("opens none when a run in between reviewed", () => {
    page(1, [
      [999, "completed"],
      [998, "completed"],
      [997, "completed"],
    ]);
    steps(999, [NOTE]);
    steps(998, ["Claude Code review"]);
    steps(997, [NOTE]);
    run();
    expect(opened()).toBe(false);
  });

  it("reads past a page of capped runs to find the earlier misses", () => {
    page(
      1,
      Array.from({ length: 3 }, (_, i) => [990 - i, "completed"] as [number, string]),
    );
    for (let i = 0; i < 3; i++) steps(990 - i, [CAP]);
    page(2, [
      [900, "completed"],
      [899, "completed"],
    ]);
    steps(900, [NOTE]);
    steps(899, [NOTE]);
    run({ RUNS_PER_PAGE: "3" });
    expect(opened()).toBe(true);
    expect(readFileSync(join(dir, "calls"), "utf8")).toContain("runs page 2");
  });

  it("reads past a page that held only skipped runs", () => {
    // Drafts, forks and bot-sent events: GitHub lists them as skipped runs.
    page(1, [
      [990, "passed-over"],
      [989, "passed-over"],
    ]);
    page(2, [
      [900, "completed"],
      [899, "completed"],
    ]);
    steps(900, [NOTE]);
    steps(899, [NOTE]);
    run({ RUNS_PER_PAGE: "2" });
    expect(opened()).toBe(true);
  });

  it("leaves the streak undecided, opening nothing, after the last page", () => {
    page(1, [[990, "completed"]]);
    page(2, [[989, "completed"]]);
    steps(990, [CAP]);
    steps(989, [CAP]);
    const out = run({ RUNS_PER_PAGE: "1", MAX_PAGES: "2" });
    expect(opened()).toBe(false);
    expect(out).toContain("unknown this time");
  });

  it("counts a run still going that has already noted its miss", () => {
    // Two runs failing at the same moment: the other is still in progress, but
    // its note step ran before this run looked.
    page(1, [
      [1001, "in_progress"],
      [999, "completed"],
    ]);
    steps(1001, [NOTE]);
    steps(999, [NOTE]);
    run();
    expect(opened()).toBe(true);
  });

  it("passes over a run still going that hasn't noted anything yet", () => {
    page(1, [
      [1001, "in_progress"],
      [999, "completed"],
      [998, "completed"],
    ]);
    steps(1001, ["Set up job"]);
    steps(999, [NOTE]);
    steps(998, [NOTE]);
    run();
    expect(opened()).toBe(true);
  });

  it("opens nothing when the run listing can't be read", () => {
    writeFileSync(join(dir, "fail-runs"), "");
    const out = run();
    expect(opened()).toBe(false);
    expect(out).toContain("failure streak is unknown");
  });
});
