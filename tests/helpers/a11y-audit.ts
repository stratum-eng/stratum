/**
 * A static accessibility audit of server-rendered HTML (SI-25).
 *
 * The UI renders without JavaScript, so its accessibility is decided by the
 * markup alone: these checks read that markup the way a screen reader builds
 * its tree, without a browser. They cover what the design audit found broken
 * and what DESIGN.md › Accessibility requires of every page:
 *
 * - exactly one `<h1>` (WCAG 1.3.1, 2.4.6);
 * - every input, select and textarea has an accessible name from a `<label>`,
 *   `aria-label` or `aria-labelledby` (WCAG 1.3.1, 4.1.2). A placeholder or a
 *   `title` is not a label;
 * - every `aria-labelledby` / `aria-describedby` / `label[for]` points at an
 *   element that exists, since a dangling reference names nothing.
 *
 * Target size (2.5.8) and contrast (1.4.3) depend on CSS, so they are checked
 * against the stylesheet in the test that uses this helper.
 */
import type { ChildNode, Element } from "domhandler";
// htmlparser2 is the parser sanitize-html (a dependency) is built on, so it is
// always installed; using it here adds nothing to the dependency tree.
import { parseDocument } from "htmlparser2";

export interface A11yFinding {
  rule: "h1-count" | "control-name" | "dangling-reference";
  detail: string;
}

/** Input types that are buttons or invisible, so they take no `<label>`. */
const UNLABELLED_INPUT_TYPES = new Set(["hidden", "submit", "button", "reset", "image"]);

function isElement(node: ChildNode): node is Element {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function walk(nodes: ChildNode[], visit: (el: Element, ancestors: Element[]) => void): void {
  const stack: Array<{ node: ChildNode; ancestors: Element[] }> = nodes
    .map((node) => ({ node, ancestors: [] as Element[] }))
    .reverse();
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    const { node, ancestors } = item;
    if (!isElement(node)) continue;
    visit(node, ancestors);
    const next = [...ancestors, node];
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (child) stack.push({ node: child, ancestors: next });
    }
  }
}

function textOf(el: Element): string {
  let text = "";
  walk(el.children, (child) => {
    for (const grandchild of child.children) {
      if (grandchild.type === "text") text += grandchild.data;
    }
  });
  for (const child of el.children) {
    if (child.type === "text") text += child.data;
  }
  return text.replace(/\s+/g, " ").trim();
}

function describeControl(el: Element): string {
  const attrs = ["type", "name", "id"]
    .map((name) => (el.attribs[name] ? `${name}="${el.attribs[name]}"` : ""))
    .filter(Boolean)
    .join(" ");
  return `<${el.name}${attrs ? ` ${attrs}` : ""}>`;
}

/** Audit one rendered page. An empty array is a pass. */
export function auditHtml(html: string): A11yFinding[] {
  const doc = parseDocument(html);
  const findings: A11yFinding[] = [];
  const ids = new Set<string>();
  const labelFor = new Map<string, Element>();
  const h1s: Element[] = [];
  const controls: Array<{ el: Element; ancestors: Element[] }> = [];
  const references: Array<{ el: Element; attr: string; id: string }> = [];

  walk(doc.children, (el, ancestors) => {
    const id = el.attribs.id;
    if (id) ids.add(id);
    if (el.name === "h1") h1s.push(el);
    if (el.name === "label" && el.attribs.for) labelFor.set(el.attribs.for, el);
    for (const attr of ["aria-labelledby", "aria-describedby"]) {
      for (const ref of (el.attribs[attr] ?? "").split(/\s+/).filter(Boolean)) {
        references.push({ el, attr, id: ref });
      }
    }
    const isControl =
      el.name === "select" ||
      el.name === "textarea" ||
      (el.name === "input" &&
        !UNLABELLED_INPUT_TYPES.has((el.attribs.type ?? "text").toLowerCase()));
    if (isControl) controls.push({ el, ancestors });
  });

  if (h1s.length !== 1) {
    findings.push({
      rule: "h1-count",
      detail: `expected one <h1>, found ${h1s.length}${
        h1s.length > 1 ? `: ${h1s.map((h) => JSON.stringify(textOf(h))).join(", ")}` : ""
      }`,
    });
  }

  for (const { el, ancestors } of controls) {
    const ariaLabel = (el.attribs["aria-label"] ?? "").trim();
    const labelledBy = (el.attribs["aria-labelledby"] ?? "").trim();
    const forLabel = el.attribs.id ? labelFor.get(el.attribs.id) : undefined;
    const wrappingLabel = ancestors.find((a) => a.name === "label");
    const named =
      ariaLabel !== "" ||
      labelledBy !== "" ||
      (forLabel !== undefined && textOf(forLabel) !== "") ||
      (wrappingLabel !== undefined && textOf(wrappingLabel) !== "");
    if (!named) {
      findings.push({ rule: "control-name", detail: `${describeControl(el)} has no label` });
    }
  }

  for (const [target] of labelFor) {
    if (!ids.has(target)) {
      findings.push({
        rule: "dangling-reference",
        detail: `<label for="${target}"> names nothing`,
      });
    }
  }
  for (const { el, attr, id } of references) {
    if (!ids.has(id)) {
      findings.push({
        rule: "dangling-reference",
        detail: `${describeControl(el)} ${attr}="${id}" names nothing`,
      });
    }
  }

  return findings;
}
