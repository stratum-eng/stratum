// src/ runs on workerd. `nodejs_compat` provides only part of Node (no
// node:child_process, node:worker_threads or node:sqlite, and most of node:fs
// is a stub), and since PR #624 @types/node is in the program, so an import of
// one of those under src/ now typechecks and would only fail at deploy or at
// runtime (SI-111). biome.json closes that gap with a src/** override of
// style/noRestrictedImports (nursery/ before Biome 2) that refuses every Node
// built-in, bare or node:-prefixed. These tests keep that list complete as Node adds modules and
// prove the rule fires on a real file.
//
// Biome resolves the override's globs against this config's directory, and
// **/src/** covers ci-executor/src (another Worker, rightly) and cli/src. The CLI
// runs on Node, so cli/biome.json extends this config and turns the rule off.
//
// To use a Node module in src/, first confirm workerd provides it under the
// compatibility date in wrangler.toml, then add it to ALLOWED below and drop
// both of its entries from the biome.json override.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The href string, not the URL object: workers-types and @types/node disagree on URL.
const ROOT = fileURLToPath(new URL("..", import.meta.url).href);
// Biome's JS launcher, run with this Node, works on every platform (.bin/biome is a shell shim).
const BIOME = join(ROOT, "node_modules", "@biomejs", "biome", "bin", "biome");

/** Node built-ins src/ may import. Empty: nothing in src/ needs one today. */
const ALLOWED = new Set<string>([]);

/**
 * Built-ins that exist only with the node: prefix. Node 22 leaves them out of
 * builtinModules, and ffi and quic are newer than the Node CI runs, so they are
 * listed here to keep the override covering them anyway.
 */
const PREFIX_ONLY = ["ffi", "quic", "sea", "sqlite", "test", "test/reporters"];

interface BiomeConfig {
  overrides?: {
    includes?: string[];
    linter?: {
      rules?: {
        style?: {
          noRestrictedImports?: { level: string; options?: { paths?: Record<string, string> } };
        };
      };
    };
  }[];
}

function readConfig(): BiomeConfig {
  return JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8")) as BiomeConfig;
}

function srcRule(config: BiomeConfig) {
  const override = config.overrides?.find((o) => o.includes?.includes("**/src/**"));
  return override?.linter?.rules?.style?.noRestrictedImports;
}

describe("Node built-ins are refused under src/ (SI-111)", () => {
  it("restricts every Node built-in, bare and node:-prefixed, except the allow list", () => {
    const rule = srcRule(readConfig());
    expect(rule?.level).toBe("error");
    const restricted = new Set(Object.keys(rule?.options?.paths ?? {}));

    // Every specifier that resolves to a built-in. Underscore-prefixed internals
    // (_http_agent, _tls_wrap, ...) are importable too. A bare entry is reachable
    // with or without node:; an entry builtinModules lists with node: already
    // (prefix-only, Node 24 on) is reachable only that way.
    const specs = new Set<string>(PREFIX_ONLY.map((name) => `node:${name}`));
    for (const m of builtinModules) {
      if (m.startsWith("node:")) specs.add(m);
      else specs.add(m).add(`node:${m}`);
    }
    const missing = [...specs].filter(
      (spec) => !ALLOWED.has(spec.replace(/^node:/, "")) && !restricted.has(spec),
    );
    expect(missing, "add these to the src/** override in biome.json").toEqual([]);

    const allowedButRestricted = [...ALLOWED].filter(
      (name) => restricted.has(name) || restricted.has(`node:${name}`),
    );
    expect(allowedButRestricted).toEqual([]);
  });

  it("rejects every import form of a Node built-in in src/ and leaves tests/ alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "stratum-si111-"));
    try {
      // The repo's config, minus VCS integration: the temp dir is not a git checkout.
      const config = { ...readConfig(), vcs: { enabled: false } };
      writeFileSync(join(dir, "biome.json"), JSON.stringify(config));
      // One Node built-in per line, each in a different import form.
      const fixture = [
        'import { execFileSync } from "node:child_process";',
        'import { readFileSync } from "fs";',
        'export { createHash } from "node:crypto";',
        "export const run = [execFileSync, readFileSync];",
        'export const load = () => import("node:worker_threads");',
        'export const vm = require("node:vm");',
        "",
      ].join("\n");
      mkdirSync(join(dir, "src"));
      mkdirSync(join(dir, "tests"));
      writeFileSync(join(dir, "src", "fixture.ts"), fixture);
      writeFileSync(join(dir, "tests", "fixture.ts"), fixture);

      const result = spawnSync(process.execPath, [BIOME, "lint", "--colors=off", "src", "tests"], {
        cwd: dir,
        encoding: "utf8",
      });
      const output = `${result.stdout}${result.stderr}`;
      const flaggedLines = (file: string) =>
        [
          ...output.matchAll(
            new RegExp(
              `${file}[\\\\/]fixture\\.ts:(\\d+):\\d+ lint/style/noRestrictedImports`,
              "g",
            ),
          ),
        ]
          .map((m) => Number(m[1]))
          .sort((a, b) => a - b);

      expect(result.status, output).not.toBe(0);
      // Static import, bare specifier, re-export, dynamic import() and require().
      expect(flaggedLines("src"), output).toEqual([1, 2, 3, 5, 6]);
      expect(flaggedLines("tests"), output).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
