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
    // Anchored to the spinner's own stylesheet part, so where other parts
    // put their own reduced-motion rules does not matter.
    const reduced = IMPORT_PROGRESS_CSS.slice(
      IMPORT_PROGRESS_CSS.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reduced).toMatch(
      /\.spinner,\s*\.spinner-small\s*\{\s*animation: spinner-pulse [^;]*infinite !important;/,
    );
    // The pulse changes opacity only: nothing moves.
    const pulse = ruleFor(IMPORT_PROGRESS_CSS, "@keyframes spinner-pulse");
    expect(pulse).toContain("opacity");
    expect(pulse).not.toContain("transform");
    // It wins over globals' rule that stops every animation by specificity:
    // both are !important, and a class outranks the universal selector, in
    // whatever order the parts are joined. Both have to reach the stylesheet.
    expect(CSS).toContain(IMPORT_PROGRESS_CSS);
    expect(CSS).toMatch(/\*, \*::before, \*::after \{[^}]*animation-duration: 0\.01ms !important/);
  });
});
