import { describe, expect, it } from "vitest";
import { IMPORT_PROGRESS_CSS } from "../src/ui/css/import";
import { CSS } from "../src/ui/styles";

/** The rule body for `selector`, as written in the stylesheet. */
function ruleFor(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} is missing`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

// SI-96: the in-button spinner looked frozen. Its accent arc matched the
// primary button's accent fill, and Reduce Motion stopped it outright.
describe("button spinner", () => {
  it("draws its arc in the text colour, so it shows on every button style", () => {
    const rule = ruleFor(IMPORT_PROGRESS_CSS, ".spinner-small");
    expect(rule).toContain("border: 2px solid currentColor");
    expect(rule).toContain("border-right-color: transparent");
    expect(rule).not.toContain("--accent");
  });

  it("keeps a still, fading cue with Reduce Motion on instead of stopping", () => {
    const reduced = CSS.slice(CSS.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(
      /\.spinner,\s*\.spinner-small\s*\{\s*animation: spinner-pulse [^;]*infinite !important;/,
    );
    // The pulse changes opacity only: nothing moves.
    const pulse = ruleFor(CSS, "@keyframes spinner-pulse");
    expect(pulse).toContain("opacity");
    expect(pulse).not.toContain("transform");
    // Later in the cascade than the global rule that stops every animation.
    expect(CSS.indexOf("animation: spinner-pulse")).toBeGreaterThan(
      CSS.indexOf("animation-iteration-count: 1 !important"),
    );
  });
});
