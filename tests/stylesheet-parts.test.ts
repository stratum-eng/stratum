import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIELD_ERRORS_CSS } from "../src/ui/css/form-errors";
import { TOKENS_CSS } from "../src/ui/css/tokens";
import { CSS, STYLE_PARTS } from "../src/ui/styles";

/**
 * The stylesheet is assembled from one module per area (SI-58), so UI changes
 * to different pages stop editing the same file. The order of STYLE_PARTS is the
 * cascade order, so these hold the parts that have to stay where they are.
 */
describe("stylesheet parts", () => {
  it("is exactly its parts, in order", () => {
    expect(CSS).toBe(STYLE_PARTS.join(""));
    for (const part of STYLE_PARTS) expect(part.trim().length).toBeGreaterThan(0);
  });

  it("starts with the reset and tokens and ends with the inline form errors", () => {
    expect(STYLE_PARTS[0]).toBe(TOKENS_CSS);
    // Last, so an invalid field's border wins over every form's own input rule.
    expect(STYLE_PARTS[STYLE_PARTS.length - 1]).toBe(FIELD_ERRORS_CSS);
  });

  it("uses every module under src/ui/css/, and DESIGN.md's map names each one", () => {
    const dir = new URL("../src/ui/css/", import.meta.url);
    const modules = readdirSync(dir, { recursive: true }).filter((name) => name.endsWith(".ts"));
    const assembler = readFileSync(new URL("../src/ui/styles.ts", import.meta.url), "utf8");
    const design = readFileSync(new URL("../docs/design/DESIGN.md", import.meta.url), "utf8");
    for (const name of modules) {
      expect(assembler, `${name} is not assembled`).toContain(`"./css/${name.slice(0, -3)}"`);
      expect(design, `${name} is missing from DESIGN.md › Where styles live`).toContain(
        `\`${name}\``,
      );
    }
  });
});
