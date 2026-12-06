import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CSS } from "../src/ui/styles";

/**
 * docs/design/tokens.css is the design system's CSS (forge #11, #17), and
 * src/ui/styles.ts embeds it at its top. Held in step here so an edit to one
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
});
