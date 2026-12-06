import { marked } from "marked";
import sanitizeHtml from "sanitize-html";

marked.setOptions({ gfm: true, breaks: false });

const ALLOWED_TAGS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "a",
  "img",
  "details",
  "summary",
  "div",
  "span",
];

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/**
 * Markdown written by people or agents (a README, a change description, a
 * comment), as HTML that is safe to inject: marked, then sanitize-html, so a
 * script, an event handler or a `javascript:` link never survives.
 *
 * `headingOffset` moves headings down a level per step (capped at h6), for text
 * shown under a heading of the page's own: a description's `# Title` must not
 * become a second `<h1>`.
 */
export function renderMarkdown(raw: string, options: { headingOffset?: number } = {}): string {
  const offset = options.headingOffset ?? 0;
  const shiftHeadings: Record<string, string> = {};
  if (offset > 0) {
    HEADINGS.forEach((tag, level) => {
      shiftHeadings[tag] = HEADINGS[Math.min(level + offset, HEADINGS.length - 1)] ?? "h6";
    });
  }
  const html = marked(raw) as string;
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ["href", "title", "target", "rel"],
      img: ["src", "alt", "title", "width", "height"],
      code: ["class"],
      pre: ["class"],
      td: ["align"],
      th: ["align"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    transformTags: {
      ...shiftHeadings,
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, rel: "noopener noreferrer", target: "_blank" },
      }),
    },
  });
}
