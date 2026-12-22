/// <reference types="vite/client" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOKENS_CSS } from "../src/ui/css/tokens";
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
    // Biome 2 (SI-342) excludes with a `!` pattern in `files.includes`.
    const biome = JSON.parse(readFileSync(new URL("../biome.json", import.meta.url), "utf8")) as {
      files?: { includes?: string[] };
    };
    expect(biome.files?.includes).toContain("!docs/design");
  });

  describe("syntax highlighting has its own tokens (SI-340)", () => {
    const json = JSON.parse(
      readFileSync(new URL("../docs/design/stratum.tokens.json", import.meta.url), "utf8"),
    ) as { color: { syntax: Record<string, { $value?: { hex: string } }> } };
    const kinds = ["keyword", "number", "string", "comment"];

    it("defines the four syntax tokens in tokens.css and in stratum.tokens.json alike", () => {
      for (const kind of kinds) {
        const css = tokensCss.match(new RegExp(`--syntax-${kind}:\\s*(#[0-9a-f]{6})`))?.[1];
        expect(css, kind).toBeDefined();
        expect(json.color.syntax[kind]?.$value?.hex, kind).toBe(css);
      }
    });

    it("colors every highlighted token with its syntax token, never a status color", () => {
      for (const kind of kinds) {
        const rule = CSS.match(new RegExp(`\\.tok-${kind}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
        expect(rule, kind).toContain(`color: var(--syntax-${kind})`);
      }
    });
  });

  // SI-335, SI-336: every stylesheet takes its colors, font sizes and radii from
  // a token. The glob picks up a new file in src/ui/css/ on its own.
  describe("stylesheets use tokens only (SI-335, SI-336)", () => {
    const modules = {
      ...import.meta.glob<Record<string, unknown>>("../src/ui/css/*.ts", { eager: true }),
      ...import.meta.glob<Record<string, unknown>>("../src/ui/nav-css.ts", { eager: true }),
    };
    const sheets: [string, string][] = [];
    for (const [path, mod] of Object.entries(modules)) {
      if (path.endsWith("/tokens.ts")) continue;
      const file = path.replace("../src/ui/", "");
      for (const [name, value] of Object.entries(mod)) {
        if (typeof value === "string") sheets.push([`${file} ${name}`, value]);
      }
    }
    const defined = new Set([...TOKENS_CSS.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    const isVar = (value: string) => /^var\(--[\w-]+\)$/.test(value);

    it("covers every stylesheet", () => {
      expect(sheets.length).toBeGreaterThan(30);
      expect(sheets.some(([name]) => name.startsWith("nav-css.ts"))).toBe(true);
    });

    for (const [name, raw] of sheets) {
      // A line may break a rule on purpose if it says why (scripts/ui-review.ts).
      const lines = raw.split("\n");
      const excepted = new Set(
        lines.flatMap((line, i) => (line.includes("design-exception:") ? [i] : [])),
      );
      // Comments are not rendered. Blank them, keeping line breaks so a match maps to its line.
      const css = raw.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
      const lineOf = (index: number) => css.slice(0, index).split("\n").length - 1;
      // property: value pairs. The lookahead keeps selectors (a:hover #id {) out.
      const decls = [...css.matchAll(/([\w-]+)\s*:\s*([^;{}]+?)\s*(?=[;}])/g)].map((m) => ({
        prop: (m[1] ?? "").toLowerCase(),
        value: m[2] ?? "",
        line: lineOf(m.index ?? 0),
      }));
      const shown = (d: { prop: string; value: string; line: number }) =>
        `line ${d.line + 1}: ${d.prop}: ${d.value}`;
      const offending = (test: (d: (typeof decls)[number]) => boolean) =>
        decls.filter((d) => !excepted.has(d.line) && test(d)).map(shown);

      it(`${name}: no hex or rgb/hsl colors`, () => {
        // A hex as a value, not an anchor in url(#id).
        expect(
          offending((d) => /(?:^|[\s,(])(?<!url\()#[0-9a-f]{3,8}(?![\w-])/i.test(d.value)),
        ).toEqual([]);
        expect(offending((d) => /\b(?:rgba?|hsla?)\(/i.test(d.value))).toEqual([]);
      });

      it(`${name}: every font-size is a token`, () => {
        expect(
          offending((d) => d.prop === "font-size" && !isVar(d.value) && d.value !== "inherit"),
        ).toEqual([]);
      });

      it(`${name}: every border radius is a token (or 0)`, () => {
        expect(
          offending(
            (d) =>
              /^border(-[a-z]+)*-radius$/.test(d.prop) &&
              d.value.split(/\s+/).some((p) => p !== "0" && p !== "/" && !isVar(p)),
          ),
        ).toEqual([]);
      });

      it(`${name}: no letter-spacing`, () => {
        // Never excepted: DESIGN.md bans letter-spaced labels outright.
        expect(decls.filter((d) => d.prop === "letter-spacing").map(shown)).toEqual([]);
      });

      it(`${name}: every var() it uses is defined in tokens.ts or in the sheet`, () => {
        const local = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
        const used = [...new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))];
        expect(used.filter((v) => !defined.has(v) && !local.has(v))).toEqual([]);
      });
    }
  });
});
