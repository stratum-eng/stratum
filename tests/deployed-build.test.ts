/**
 * What a deployment says it is running (SI-81): the commit stamp written at
 * build time, the health routes and whoami that report it, and the is-live
 * script that reads it back.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error - see above.
import { deployedFromHealth, describeResult, exitStatus } from "../scripts/is-live.mjs";
// @ts-expect-error - plain .mjs scripts run by wrangler and by hand; no types,
// as with scripts/deploy-guard.mjs in tests/deploy-race.test.ts.
import { buildCommit, stampSource } from "../scripts/write-build-commit.mjs";
import { deployedBuild } from "../src/deployed-build";
import { BUILD_COMMIT } from "../src/generated/build-commit";
import buildCommitSource from "../src/generated/build-commit.ts?raw";
import { healthRouter } from "../src/routes/health";
import type { Env } from "../src/types";
import { STRATUM_VERSION } from "../src/version";

const SHA = "41ee650a2417892ab9ae2331cb7bc1b36158a81b";
const OTHER = "90a7721784653a6dac6e6d68476e7ac09a448b19";
const METADATA = { id: "ver_123", tag: "", timestamp: "2026-12-06T18:03:12.000Z" };

describe("write-build-commit", () => {
  it("prefers STRATUM_BUILD_COMMIT, then GITHUB_SHA", () => {
    expect(buildCommit({ STRATUM_BUILD_COMMIT: SHA, GITHUB_SHA: OTHER })).toBe(SHA);
    expect(buildCommit({ GITHUB_SHA: OTHER })).toBe(OTHER);
  });

  it("stamps nothing without a full SHA", () => {
    expect(buildCommit({})).toBeNull();
    expect(buildCommit({ GITHUB_SHA: "41ee650" })).toBeNull();
    expect(buildCommit({ STRATUM_BUILD_COMMIT: "main" })).toBeNull();
  });

  it("lowercases a commit given in capitals", () => {
    expect(buildCommit({ GITHUB_SHA: SHA.toUpperCase() })).toBe(SHA);
  });

  it("rewrites only the BUILD_COMMIT line of the committed module", () => {
    const source = buildCommitSource;
    const stamped = stampSource(source, SHA);
    expect(stamped).toContain(`export const BUILD_COMMIT: string | null = "${SHA}";`);
    expect(stamped.replace(`"${SHA}"`, "null")).toBe(source);
    // Stamping twice is a no-op, so `wrangler dev` never rebuilds in a loop.
    expect(stampSource(stamped, SHA)).toBe(stamped);
  });

  it("resets a stamped file to null when the build knows no commit", () => {
    const stamped = stampSource(buildCommitSource, SHA);
    expect(stampSource(stamped, null)).toBe(buildCommitSource);
    // The committed file is already null, so a local build leaves it alone.
    expect(stampSource(buildCommitSource, null)).toBe(buildCommitSource);
  });

  it("fails loudly if the module's shape changes", () => {
    expect(() => stampSource("export const BUILD_COMMIT = null;", SHA)).toThrow(/BUILD_COMMIT/);
  });

  it("is committed unstamped", () => {
    expect(BUILD_COMMIT).toBeNull();
  });
});

describe("deployedBuild", () => {
  it("reports the release, commit and Worker Version", () => {
    expect(deployedBuild({ CF_VERSION_METADATA: METADATA })).toEqual({
      version: STRATUM_VERSION,
      commit: BUILD_COMMIT,
      versionId: "ver_123",
      deployedAt: "2026-12-06T18:03:12.000Z",
    });
  });

  it("reports nulls where the version metadata binding is not configured", () => {
    expect(deployedBuild({})).toMatchObject({ versionId: null, deployedAt: null });
  });
});

describe("health routes", () => {
  it("GET /api/health/simple reports the deployed build without touching a dependency", async () => {
    const env = { CF_VERSION_METADATA: METADATA } as unknown as Env;
    const res = await healthRouter.request("/simple", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; deployed: unknown };
    expect(body.status).toBe("ok");
    expect(body.deployed).toEqual(deployedBuild(env));
  });
});

describe("is-live", () => {
  it("reads the deployed commit from a health body", () => {
    expect(
      deployedFromHealth({ deployed: { commit: SHA, versionId: "v", deployedAt: "t" } }),
    ).toEqual({ commit: SHA, versionId: "v", deployedAt: "t" });
  });

  it("treats a deployment that does not report its commit as unknown", () => {
    expect(deployedFromHealth({ status: "ok" })).toBeNull();
    expect(deployedFromHealth({ deployed: { commit: null } })).toBeNull();
    expect(deployedFromHealth({ deployed: { commit: "abc" } })).toBeNull();
    expect(deployedFromHealth(null)).toBeNull();
  });

  it("says yes, no or unknown per environment", () => {
    const deployed = { commit: SHA, versionId: null, deployedAt: "2026-12-06T18:03:12.000Z" };
    expect(describeResult("production", { live: true, deployed })).toBe(
      "production: yes (running 41ee650a2417, deployed 2026-12-06T18:03:12.000Z)",
    );
    expect(
      describeResult("staging", { live: false, deployed: { ...deployed, deployedAt: null } }),
    ).toBe("staging: no (running 41ee650a2417)");
    expect(describeResult("staging", { error: "could not reach it" })).toBe(
      "staging: unknown, could not reach it",
    );
  });

  it("exits 2 when anything is unknown, 1 when not live somewhere, else 0", () => {
    const deployed = { commit: SHA, versionId: null, deployedAt: null };
    expect(
      exitStatus([
        { live: true, deployed },
        { live: true, deployed },
      ]),
    ).toBe(0);
    expect(
      exitStatus([
        { live: true, deployed },
        { live: false, deployed },
      ]),
    ).toBe(1);
    expect(exitStatus([{ live: false, deployed }, { error: "x" }])).toBe(2);
  });
});
