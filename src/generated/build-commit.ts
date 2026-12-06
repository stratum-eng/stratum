/**
 * The commit this Worker was built from, or null when the build did not know.
 *
 * Committed as null and rewritten at deploy by `scripts/write-build-commit.mjs`,
 * which `wrangler deploy` runs as its custom build (`[build]` in wrangler.toml).
 * It takes the commit from `STRATUM_BUILD_COMMIT`, else `GITHUB_SHA`, so CI
 * deploys carry it and a local `wrangler dev` leaves this file as it is.
 * Do not edit by hand.
 */
export const BUILD_COMMIT: string | null = null;
