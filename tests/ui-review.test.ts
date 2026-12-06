import { describe, expect, it } from "vitest";
import {
  type AddedLine,
  checkAddedLines,
  checkNewPages,
  dropMovedLines,
  parseRemovedLines,
  parseUnifiedDiff,
} from "../scripts/ui-review";

const at = (text: string, file = "src/ui/pages/example.tsx"): AddedLine => ({
  file,
  line: 1,
  text,
});
const ids = (...texts: string[]): string[] =>
  checkAddedLines(texts.map((t) => at(t))).map((f) => f.id);

describe("checkAddedLines", () => {
  it("flags raw colors but not token definitions or issue numbers", () => {
    expect(ids(".x { color: #1a2b3c; }")).toEqual(["A1"]);
    expect(ids(".x { color: #333; }")).toEqual(["A1"]);
    expect(ids(".x { background: rgba(0, 0, 0, 0.4); }")).toEqual(["A1"]);
    expect(ids("  --danger: #f87171;")).toEqual([]);
    expect(ids("<p>Fixed in PR #495 and issue #423</p>")).toEqual([]);
    expect(ids('<a href="#main">Skip to content</a>')).toEqual([]);
    expect(ids('<a href="#add">Add a key</a>')).toEqual([]);
    expect(ids(".x { mask: url(#fade); }")).toEqual([]);
    expect(ids(".x { border: 1px solid #333; }")).toEqual(["A1"]);
    expect(ids(".x { box-shadow: 0 1px 2px #00000033; }")).toEqual(["A1"]);
    expect(ids("<p>Note: see PR #495</p>")).toEqual([]);
    expect(ids("#face { color: var(--text-primary); }")).toEqual([]);
    expect(ids(".x { background: linear-gradient(#f00, 50%, transparent); }")).toEqual(["A1"]);
    expect(ids(".x { background: url(#fade); }")).toEqual([]);
    expect(ids('<path fill="#f87171" />')).toEqual(["A1"]);
    expect(ids(".x { background-image: linear-gradient(#f00, #000); }")).toEqual(["A1"]);
  });

  it("flags font sizes and spacing off the scale", () => {
    expect(ids(".x { font-size: 0.82rem; }")).toEqual(["A2"]);
    expect(ids(".x { font-size: var(--text-sm); }")).toEqual([]);
    expect(ids(".x { padding: 0.35rem; }")).toEqual(["A3"]);
    expect(ids(".x { gap: 6px; }")).toEqual(["A3"]);
    expect(ids(".x { margin-top: -2px; }")).toEqual(["A3"]);
    expect(ids(".x { margin: 0 -0.5rem; }")).toEqual(["A3"]);
    expect(ids(".x { padding: var(--space-2) var(--space-3); }")).toEqual([]);
    expect(ids(".x { padding: var(--space-2) var(--space-3); margin: 0; }")).toEqual([]);
  });

  it("flags inline styles, uppercase labels, removed focus rings and <style> in JSX", () => {
    expect(ids('<div style={{ width: "40%" }}>')).toEqual(["A4"]);
    expect(ids("<div style='margin-top: var(--space-2)'>")).toEqual(["A4"]);
    expect(ids(".x { text-transform: uppercase; }")).toEqual(["A5"]);
    expect(ids(".x:focus { outline: none; }")).toEqual(["A6"]);
    expect(ids("<style>{css}</style>")).toEqual(["A12"]);
  });

  it("lets A1 to A4 through with a stated exception, and nothing else", () => {
    expect(
      ids("<div style={{ width: `${pct}%` }}> {/* design-exception: computed width */}"),
    ).toEqual([]);
    expect(ids("<style>{css}</style> // design-exception: no")).toEqual(["A12"]);
    expect(
      ids(".x { padding: 0.35rem; } /* design-exception: aligns with the 20px box */"),
    ).toEqual([]);
    expect(ids('<p style={{ gap: "6px" }}>design-exception: in text</p>')).toEqual(["A3", "A4"]);
    expect(ids('<p title="/* design-exception: x */" style={{ width: w }}>')).toEqual(["A4"]);
    expect(ids("<a style={{ width: w }}>https://example.com design-exception: no</a>")).toEqual([
      "A4",
    ]);
  });

  it("checks the code around comments and inside strings", () => {
    expect(ids('{/* note */}<button class="btn btn-success">')).toEqual(["A15"]);
    expect(ids('<p title="a // b" class="btn btn-ghost">')).toEqual(["A15"]);
    expect(ids("  // .x { color: #f00; }")).toEqual([]);
    expect(ids("  {/* <div style={{ width: w }}> */}")).toEqual([]);
    expect(ids(" * old: color #f00")).toEqual([]);
  });

  it("flags locale dates as blocking and hand-built dates as candidates", () => {
    expect(ids("{d.toLocaleDateString()}")).toEqual(["A9"]);
    expect(ids("<time datetime={iso}>{iso}</time>")).toEqual(["A10"]);
    expect(
      checkAddedLines([at("<time datetime={iso}>", "src/ui/components/timestamp.tsx")]),
    ).toEqual([]);
  });

  it("flags raw enums, ids, unstacked tables and off-system buttons", () => {
    expect(ids("<td>{change.status}</td>")).toEqual(["A8"]);
    expect(ids("<li key={comment.id}>")).toEqual([]);
    expect(ids("const href = `/changes/chg_${id}`;")).toEqual(["A11"]);
    expect(ids('<table class="data">')).toEqual(["A13"]);
    expect(ids('<table class="data table-stack">')).toEqual([]);
    expect(ids('<button class="btn btn-success">')).toEqual(["A15"]);
    expect(ids('<button class="btn btn-secondary btn-small">')).toEqual([]);
    expect(ids('  <select name="branch">')).toEqual(["A7"]);
    expect(ids(".btn-success { background: var(--success-surface); }")).toEqual([]);
  });

  it("flags Title Case, exclamation marks and filler copy", () => {
    expect(ids("<span>Merge Change</span>")).toEqual(["A14"]);
    expect(ids("<span>Merge change</span>")).toEqual([]);
    expect(ids("<p>Saved it!</p>")).toEqual(["A14"]);
    expect(ids("<p>Sign in with GitHub</p>")).toEqual([]);
    expect(ids("<p>Connect Cloudflare Workers</p>")).toEqual([]);
    expect(ids("<b>GitHub</b> <span>Merge Change</span>")).toEqual(["A14"]);
    expect(ids("<p>Simply connect a repo.</p>")).toEqual(["A16"]);
    expect(ids("<span>Stratum Review</span>")).toEqual([]);
  });

  it("ignores trailing comments on a compliant line", () => {
    expect(ids(".x { color: var(--danger); } /* was #f87171 */")).toEqual([]);
    expect(ids("const pad = 4; // was padding: 6px")).toEqual([]);
    expect(ids('<a href="https://example.com">Docs</a>')).toEqual([]);
  });

  it("checks the universal selector, which starts with a star like a comment line", () => {
    expect(ids("* { margin: 3px; }")).toEqual(["A3"]);
    expect(ids("*, *::before { letter-spacing: 1px; }")).toEqual(["A5"]);
    expect(ids("* .foo { color: #f00; }")).toEqual(["A1"]);
  });

  it("ignores comment lines", () => {
    expect(ids("// was color: #fff before the tokens")).toEqual([]);
    expect(ids("  * font-size: 13px in the old stylesheet")).toEqual([]);
  });

  it("marks which findings block", () => {
    const [raw, candidate] = checkAddedLines([at(".x { color: #fff; }"), at("<select>")]);
    expect(raw?.blocking).toBe(true);
    expect(candidate?.blocking).toBe(false);
  });
});

describe("checkNewPages", () => {
  const sweep = [
    'import { ActivityPage } from "../../src/ui/pages/activity";',
    'import { NewPage } from "../../src/ui/pages/new";',
  ].join("\n");

  it("passes a new page the sweep imports", () => {
    expect(checkNewPages(["src/ui/pages/new.tsx"], sweep)).toEqual([]);
  });

  it("flags a new page the sweep doesn't import, even when the sweep changed for another", () => {
    const findings = checkNewPages(["src/ui/pages/new.tsx", "src/ui/pages/other.tsx"], sweep);
    expect(findings.map((f) => f.file)).toEqual(["src/ui/pages/other.tsx"]);
    expect(findings[0]?.blocking).toBe(true);
  });

  it("doesn't count a page named only in a comment", () => {
    const commented =
      '// TODO: add "../../src/ui/pages/other"\nimport { A } from "../../src/ui/pages/activity";';
    expect(checkNewPages(["src/ui/pages/other.tsx"], commented)).toHaveLength(1);
  });

  it("doesn't take a page whose name only starts the same", () => {
    expect(checkNewPages(["src/ui/pages/act.tsx"], sweep)).toHaveLength(1);
  });

  it("flags every new page when the sweep can't be read, and ignores components", () => {
    expect(checkNewPages(["src/ui/pages/new.tsx"], null)).toHaveLength(1);
    expect(checkNewPages(["src/ui/components/x.tsx"], null)).toEqual([]);
  });
});

describe("parseUnifiedDiff", () => {
  it("reads an added line that starts with ++ as code, not a file header", () => {
    const diff = [
      "diff --git a/src/ui/a.ts b/src/ui/a.ts",
      "--- a/src/ui/a.ts",
      "+++ b/src/ui/a.ts",
      "@@ -1,0 +1,2 @@",
      "+++ counter;",
      "+--- divider",
    ].join("\n");
    expect(parseUnifiedDiff(diff)).toEqual([
      { file: "src/ui/a.ts", line: 1, text: "++ counter;" },
      { file: "src/ui/a.ts", line: 2, text: "--- divider" },
    ]);
  });

  it("numbers added lines as in the new file", () => {
    const diff = [
      "diff --git a/src/ui/a.tsx b/src/ui/a.tsx",
      "--- a/src/ui/a.tsx",
      "+++ b/src/ui/a.tsx",
      "@@ -10,0 +11,2 @@ export const A",
      "+one",
      "+two",
      "@@ -40 +42 @@",
      "-old",
      "+new",
      "diff --git a/src/ui/gone.tsx b/src/ui/gone.tsx",
      "--- a/src/ui/gone.tsx",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
    ].join("\n");
    expect(parseUnifiedDiff(diff)).toEqual([
      { file: "src/ui/a.tsx", line: 11, text: "one" },
      { file: "src/ui/a.tsx", line: 12, text: "two" },
      { file: "src/ui/a.tsx", line: 42, text: "new" },
    ]);
  });
});

describe("moved lines", () => {
  const diff = [
    "diff --git a/src/ui/styles.ts b/src/ui/styles.ts",
    "--- a/src/ui/styles.ts",
    "+++ b/src/ui/styles.ts",
    "@@ -10,2 +9,0 @@",
    "-.webhook-url { margin-right: 0.5rem; }",
    "--- a dashed line inside a hunk",
    "diff --git a/src/ui/css/webhooks.ts b/src/ui/css/webhooks.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/ui/css/webhooks.ts",
    "@@ -0,0 +1,3 @@",
    "+.webhook-url { margin-right: 0.5rem; }",
    "+.webhook-url { margin-right: 0.5rem; }",
    "+.webhook-new { gap: 0.75rem; }",
  ].join("\n");

  it("reads removed lines from hunks, not file headers", () => {
    expect(parseRemovedLines(diff)).toEqual([
      ".webhook-url { margin-right: 0.5rem; }",
      "-- a dashed line inside a hunk",
    ]);
  });

  it("drops one added copy per removed line, so only new text is checked", () => {
    const kept = dropMovedLines(parseUnifiedDiff(diff), parseRemovedLines(diff));
    expect(kept.map((l) => [l.line, l.text])).toEqual([
      [2, ".webhook-url { margin-right: 0.5rem; }"],
      [3, ".webhook-new { gap: 0.75rem; }"],
    ]);
  });
});
