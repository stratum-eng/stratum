import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CSS } from "../src/ui/styles";

/**
 * docs/design/tokens.css is the design system's CSS (forge #11, #17), and
 * src/ui/css/tokens.ts embeds it, first in the stylesheet. Held in step here so an edit to one
 * that skips the other fails CI rather than drifting.
 */
const tokensCss = readFileSync(new URL("../docs/design/tokens.css", import.meta.url), "utf8");

describe("design tokens", () => {
  const body = tokensCss.slice(tokensCss.indexOf("\n:root {") + 1);

  it("embeds docs/design/tokens.css verbatim in the app stylesheet", () => {
    expect(body.length).toBeGreaterThan(1000);
    expect(CSS).toContain(body.trimEnd());
  });

  it("renders native controls dark and draws one focus ring", () => {
    expect(CSS).toContain("color-scheme: dark;");
    expect(CSS).toMatch(/:focus-visible \{\s*outline: 2px solid var\(--focus-ring\);/);
  });

  it("gives the primary button a solid accent fill with dark text", () => {
    expect(CSS).toMatch(
      /\.btn-primary \{ background: var\(--accent-solid\); border-color: var\(--accent-solid\); color: var\(--text-on-accent\); \}/,
    );
  });

  it("resets before the control rules, so inputs keep their inner padding", () => {
    // The :where() control rules have no specificity; a reset after them at
    // equal specificity zeroed every input's padding.
    const reset = CSS.indexOf(
      "*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }",
    );
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeLessThan(CSS.indexOf(":where(select),"));
  });

  it("centres every button's label in one control height, links included", () => {
    // An inline-block link with padding put its label at the top of the 44px
    // phone box (the dashboard's New project button). Flex centres it the way
    // a <button> centres its own content.
    expect(CSS).toMatch(
      /\.btn \{[^}]*display: inline-flex; align-items: center; justify-content: center;[^}]*min-height: var\(--control-h\);/,
    );
    expect(CSS).toMatch(/\.btn-small, \.btn-sm \{[^}]*min-height: var\(--control-h-sm\); \}/);
    // The phone height has to come after the base rule, which sets the desktop one.
    expect(
      CSS.indexOf("@media (max-width: 640px) { .btn { min-height: var(--control-h-touch); } }"),
    ).toBeGreaterThan(CSS.indexOf(".btn {\n"));
    // No per-form heights that drift from the control token.
    expect(CSS).not.toMatch(/\.btn \{ min-height: 2\.5rem; \}/);
  });

  it("styles form controls once, not per form", () => {
    for (const selector of [
      ".settings-form input,",
      ".form-group select {",
      ".issues-search input {",
      ".webhook-form input {",
      ".secret-form input {",
      ".issue-form input,",
    ]) {
      expect(CSS).not.toContain(selector);
    }
  });

  it("sets badges in sentence case", () => {
    const badge = CSS.slice(CSS.indexOf("\n.badge {"), CSS.indexOf("}", CSS.indexOf("\n.badge {")));
    expect(badge).not.toContain("text-transform");
  });

  it("keeps Biome away from the token files, so a broad --write cannot reformat them (SI-107)", () => {
    const biome = JSON.parse(readFileSync(new URL("../biome.json", import.meta.url), "utf8")) as {
      files?: { ignore?: string[] };
    };
    expect(biome.files?.ignore).toContain("docs/design/**");
  });
});
