// Biome's config format changes between majors (1.x `files.ignore` and
// `include` became 2.x `files.includes`; rules moved groups), and a config
// written for one major is refused or misread by another. Each Biome config
// names its format in `$schema`, so a config whose `$schema` major differs from
// the installed Biome is half-migrated. These checks catch that, and a package
// left on another Biome major than the root (SI-342).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The href string, not the URL object: workers-types and @types/node disagree on URL.
const ROOT = fileURLToPath(new URL("..", import.meta.url).href);

/** Every Biome config in the repo, by path from the root. */
const CONFIGS = ["biome.json", "cli/biome.json"];
/** Every package that lints with Biome, by directory from the root. */
const PACKAGES = [".", "cli", "ci-executor"];

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Record<string, unknown>;
}

/** The major of a version or range like `2.6.11` or `^2.6.11`. */
function major(version: string): number {
  const match = /^[\^~]?(\d+)\./.exec(version);
  if (!match?.[1]) throw new Error(`not a version: ${version}`);
  return Number(match[1]);
}

/** The Biome version a config's `$schema` names, from `.../schemas/<version>/schema.json`. */
function schemaVersion(config: Record<string, unknown>): string {
  const schema = String(config.$schema ?? "");
  const match = /\/schemas\/(\d+\.\d+\.\d+)\/schema\.json$/.exec(schema);
  if (!match?.[1]) throw new Error(`no Biome schema version in "${schema}"`);
  return match[1];
}

function installedBiome(dir: string): string | undefined {
  const path = join(dir, "node_modules", "@biomejs", "biome", "package.json");
  if (!existsSync(join(ROOT, path))) return undefined;
  return String(readJson(path).version);
}

const ROOT_MAJOR = major(installedBiome(".") ?? "");

describe("Biome configs match the installed Biome major (SI-342)", () => {
  it("has Biome installed at the root", () => {
    expect(installedBiome(".")).toMatch(/^\d+\.\d+\.\d+/);
  });

  it.each(CONFIGS)("%s names the installed major in $schema", (path) => {
    expect(major(schemaVersion(readJson(path))), path).toBe(ROOT_MAJOR);
  });

  it.each(PACKAGES)("%s/package.json asks for the same Biome major", (dir) => {
    const pkg = readJson(join(dir, "package.json")) as {
      devDependencies?: Record<string, string>;
    };
    const range = pkg.devDependencies?.["@biomejs/biome"];
    expect(range, `${dir}/package.json devDependencies`).toBeDefined();
    expect(major(range ?? "")).toBe(ROOT_MAJOR);
  });

  // Each package's own install, where it has one (CI installs a package only in
  // the job that tests it).
  it.each(PACKAGES)("%s has the same Biome major installed, if installed", (dir) => {
    const version = installedBiome(dir);
    if (version !== undefined) expect(major(version), dir).toBe(ROOT_MAJOR);
  });
});
