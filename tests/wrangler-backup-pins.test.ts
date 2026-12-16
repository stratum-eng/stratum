/// <reference types="vite/client" />
/**
 * Production pins Stratum's own repository into every backup run (SI-165), so
 * a restore never depends on where the rotation happened to be. Checked on the
 * raw wrangler.toml, because a named environment inherits no vars: the value
 * has to sit in [env.production.vars] itself.
 */
import { describe, expect, it } from "vitest";
import { parsePinnedProjects } from "../src/backup/pinned-projects";
import wranglerToml from "../wrangler.toml?raw";

/** The body of one `[section]`, up to the next header. */
function section(toml: string, name: string): string {
  const lines = toml.split("\n");
  const start = lines.findIndex((line) => line.trim() === `[${name}]`);
  if (start < 0) throw new Error(`no [${name}] section`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*\[{1,2}[^\]]+\]{1,2}\s*$/.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

describe("production backup pins (SI-165)", () => {
  it("pins @stratum/stratum in [env.production.vars], and nothing it can't parse", () => {
    const raw = /^BACKUP_PINNED_PROJECTS\s*=\s*"([^"]*)"/m.exec(
      section(wranglerToml, "env.production.vars"),
    )?.[1];
    expect(raw).toBeDefined();
    const parsed = parsePinnedProjects(raw);
    expect(parsed.invalid).toEqual([]);
    expect(parsed.pins.map((pin) => `@${pin.namespace.replace(/^@/, "")}/${pin.slug}`)).toContain(
      "@stratum/stratum",
    );
  });
});
