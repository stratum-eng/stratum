import { Marked, Renderer, type Tokens } from "marked";
import sanitizeHtml from "sanitize-html";
import { isRasterImagePath, rawFileHref } from "./raw-file";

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
  "input",
  "details",
  "summary",
  "div",
  "span",
];

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/**
 * GitHub's alert types, in the words a page shows for each. `> [!NOTE]` on the
 * first line of a blockquote turns it into a callout; anything else stays a
 * plain quote.
 */
const ALERTS = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
} as const;

const ALERT_MARKER = /^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|<\/p>\n?)/i;

/**
 * Heading anchors are prefixed so a heading in someone's README can never take
 * an id the page itself uses (DOM clobbering), and links to `#section` are
 * rewritten to the same prefix so they still land.
 */
const ANCHOR_PREFIX = "md-";

/**
 * Where a relative link in the text points. With it, `[guide](docs/guide.md)`
 * opens that file on this project's current branch instead of resolving
 * against whatever page the text happens to be shown on (SI-13).
 */
export interface MarkdownLinkContext {
  /** The project's path, `/@ns/slug`. */
  repo: string;
  /** The branch being browsed; `undefined` is the default branch, whose URLs stay bare. */
  ref?: string;
  /**
   * The directory of the file the text was read from (`""` for the repo root),
   * for text that is itself a file in the repo: a README or a Markdown file.
   * It is also what makes `/path` mean the repo root, as it does on GitHub.
   * Leave it out for text written on the site (issues, comments, change
   * descriptions), where `/changes/…` is a link to this site.
   */
  dir?: string;
  /**
   * Every file path at `ref`, when the page has them. There is no directory
   * view, so a link to a directory opens its README when it has one and the
   * project's file tree otherwise, rather than a file page that cannot exist.
   */
  files?: ReadonlySet<string>;
}

export interface MarkdownOptions {
  /** Moves headings down a level per step (capped at h6). */
  headingOffset?: number;
  /** Resolve relative links and image sources against the repo; see {@link MarkdownLinkContext}. */
  links?: MarkdownLinkContext;
  /**
   * Give headings ids so `#section` links work. Only for a page that shows one
   * document: two comments with the same heading would repeat an id. For a
   * page that shows several texts, give each its own `anchorScope` instead.
   */
  anchors?: boolean;
  /**
   * Give headings ids under this scope (`md-<scope>-<slug>`) and point the
   * text's own `#section` links at them, so several texts on one page (an
   * issue's body and its comments) each keep their anchors without repeating
   * an id (SI-126). Implies `anchors`. Letters, digits, `_` and `-` only; any
   * other character is dropped.
   */
  anchorScope?: string;
  /**
   * What an image from another site becomes: `"show"` loads it, `"link"`
   * writes a link to it instead. Loading one makes every viewer's browser
   * fetch it from that site, which tells the site who looked and when (a
   * tracking pixel), so text written on the site (a change description, a
   * comment, an issue) links by default (SI-49). Text that is a file in the
   * repo (a README or a Markdown file, given `links.dir`) shows them, as
   * GitHub does. Images stored in the repo always show.
   */
  externalImages?: "show" | "link";
}

/** GitHub's heading slug: lowercase, punctuation dropped, spaces to hyphens. */
export function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Text as HTML, for an image's alt text written out in its place. */
function escapeText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A heading's visible text from its rendered inline HTML. */
function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * A link or image destination as a URL on this site, or `null` when it is not
 * relative to the repo and must be left as written (a URL with a scheme, a
 * protocol-relative URL, a site path in text written on the site).
 *
 * `kind: "anchor"` is an in-page `#section`.
 */
function resolveRepoUrl(
  destination: string,
  ctx: MarkdownLinkContext,
): { kind: "anchor"; hash: string } | { kind: "repo"; path: string; hash: string } | null {
  const value = destination.trim();
  if (value === "" || SCHEME.test(value) || value.startsWith("//")) return null;
  if (value.startsWith("#")) return { kind: "anchor", hash: value.slice(1) };
  const fromFile = ctx.dir !== undefined;
  if (value.startsWith("/") && !fromFile) return null;

  const hashAt = value.indexOf("#");
  const beforeHash = hashAt === -1 ? value : value.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : value.slice(hashAt + 1);
  const queryAt = beforeHash.indexOf("?");
  const pathPart = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);

  const base = value.startsWith("/") ? [] : (ctx.dir ?? "").split("/").filter((s) => s !== "");
  const segments = [...base];
  for (const raw of pathPart.split("/")) {
    const segment = safeDecode(raw);
    if (segment === "" || segment === ".") continue;
    // Above the root is the root, as GitHub resolves it.
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return { kind: "repo", path: segments.join("/"), hash };
}

function refQueryOf(ref: string | undefined): string {
  return ref === undefined ? "" : `?ref=${encodeURIComponent(ref)}`;
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdown|mkd)$/i.test(path);
}

const DIRECTORY_READMES = ["README.md", "readme.md", "Readme.md", "README.markdown", "README"];

/** The path a link should open, given what is known about the tree. */
function landingPath(path: string, ctx: MarkdownLinkContext): string {
  const files = ctx.files;
  if (files === undefined || path === "" || files.has(path)) return path;
  const prefix = `${path}/`;
  for (const name of DIRECTORY_READMES) {
    if (files.has(`${prefix}${name}`)) return `${prefix}${name}`;
  }
  for (const file of files) {
    if (file.startsWith(prefix)) return "";
  }
  return path;
}

/** `/@ns/slug/blob/<path>?ref=…#md-…`, or the project root for the repo root. */
function repoHref(target: { path: string; hash: string }, ctx: MarkdownLinkContext): string {
  const query = refQueryOf(ctx.ref);
  const path = landingPath(target.path, ctx);
  if (path !== target.path)
    return repoHref({ path, hash: path === "" ? "" : target.hash }, { ...ctx, files: undefined });
  // Only a Markdown file renders with prefixed heading ids; a hash on a code
  // file names a line range or nothing, and is kept as written.
  // The repo root shows its README, so it takes the Markdown prefix too.
  const hash =
    target.hash === ""
      ? ""
      : target.path === "" || isMarkdownPath(target.path)
        ? `#${ANCHOR_PREFIX}${target.hash.toLowerCase()}`
        : `#${target.hash}`;
  if (target.path === "") return `${ctx.repo}${query}${hash}`;
  const encoded = target.path.split("/").map(encodeURIComponent).join("/");
  return `${ctx.repo}/blob/${encoded}${query}${hash}`;
}

function isExternal(href: string): boolean {
  return /^(https?:)?\/\//i.test(href);
}

/** The words a linked external image is written as: its alt text, else where it is. */
function externalImageText(alt: string | undefined, src: string): string {
  if (alt !== undefined && alt.trim() !== "") return alt;
  try {
    return `Image from ${new URL(src, "https://placeholder.invalid").host}`;
  } catch {
    return "Image";
  }
}

/**
 * Markdown written by people or agents (a README, an issue, a change
 * description, a comment), as HTML that is safe to inject: marked, then
 * sanitize-html, so a script, an event handler or a `javascript:` link never
 * survives.
 *
 * Besides GitHub-flavored Markdown it renders GitHub's alerts (`> [!NOTE]`) as
 * callouts and task lists (`- [x]`) as disabled checkboxes, and, given
 * `links`, resolves relative destinations against the repo.
 *
 * `headingOffset` moves headings down a level per step (capped at h6), for text
 * shown under a heading of the page's own: a description's `# Title` must not
 * become a second `<h1>`.
 */
export function renderMarkdown(raw: string, options: MarkdownOptions = {}): string {
  const offset = options.headingOffset ?? 0;
  const links = options.links;
  const linkExternalImages =
    (options.externalImages ?? (links?.dir !== undefined ? "show" : "link")) === "link";
  const scope = (options.anchorScope ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  // A scope that sanitizes to nothing still turns anchors on, unscoped.
  const anchors = options.anchors === true || options.anchorScope !== undefined;
  // Where this text's heading ids start. Scoped text accepts only ids under
  // its own scope, so one comment can't take an id another one uses.
  const anchorPrefix = scope === "" ? ANCHOR_PREFIX : `${ANCHOR_PREFIX}${scope}-`;
  const anchorId = new RegExp(`^${anchorPrefix}[\\p{L}\\p{N}_-]+$`, "u");
  const shiftHeadings: Record<string, string> = {};
  if (offset > 0) {
    HEADINGS.forEach((tag, level) => {
      shiftHeadings[tag] = HEADINGS[Math.min(level + offset, HEADINGS.length - 1)] ?? "h6";
    });
  }

  const slugCounts = new Map<string, number>();
  const usedSlugs = new Set<string>();
  // How many links the inline parser is inside, so an image in a link (a badge)
  // never becomes a second, nested link.
  let linkDepth = 0;
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      blockquote(this: { parser: { parse(tokens: Tokens.Generic[]): string } }, token) {
        const body = this.parser.parse(token.tokens);
        const match = ALERT_MARKER.exec(body);
        if (!match) return `<blockquote>\n${body}</blockquote>\n`;
        const type = (match[1] ?? "note").toLowerCase() as keyof typeof ALERTS;
        // The marker's own line closed the paragraph when nothing followed it.
        const rest = match[0].includes("</p>")
          ? body.slice(match[0].length)
          : `<p>${body.slice(match[0].length)}`;
        return `<div class="md-alert md-alert-${type}"><p class="md-alert-title">${ALERTS[type]}</p>\n${rest}</div>\n`;
      },
      heading(this: { parser: { parseInline(tokens: Tokens.Generic[]): string } }, token) {
        const inner = this.parser.parseInline(token.tokens);
        if (!anchors) return `<h${token.depth}>${inner}</h${token.depth}>\n`;
        const base = headingSlug(plainText(inner));
        if (base === "") return `<h${token.depth}>${inner}</h${token.depth}>\n`;
        // "Setup", "Setup", "Setup-1" must not give two headings one id.
        let seen = slugCounts.get(base) ?? 0;
        let slug = seen === 0 ? base : `${base}-${seen}`;
        while (usedSlugs.has(slug)) {
          seen++;
          slug = `${base}-${seen}`;
        }
        slugCounts.set(base, seen + 1);
        usedSlugs.add(slug);
        return `<h${token.depth} id="${anchorPrefix}${slug}">${inner}</h${token.depth}>\n`;
      },
      link(this: Renderer, token) {
        linkDepth++;
        try {
          return Renderer.prototype.link.call(this, token);
        } finally {
          linkDepth--;
        }
      },
      image(token) {
        // An image from another site, in text that links them (see
        // `externalImages`): inside a link it is its words, in that link;
        // anywhere else the img transform makes it a link of its own.
        if (linkExternalImages && linkDepth > 0 && isExternal(token.href.trim())) {
          return escapeText(externalImageText(token.text, token.href.trim()));
        }
        // A repo image that is not a raster image becomes a link to its file
        // (see the img transform), but inside a link that would nest anchors
        // and lose the outer destination, so there it is its alt text, inside
        // the outer link. A raster image shows as itself, link or not.
        if (linkDepth === 0 || links === undefined) return false;
        const target = resolveRepoUrl(token.href, links);
        if (target?.kind !== "repo" || target.path === "") return false;
        if (isRasterImagePath(target.path)) return false;
        const name = target.path.split("/").pop() ?? target.path;
        return escapeText(token.text.trim() !== "" ? token.text : name);
      },
    },
  });

  const html = marked.parse(raw, { async: false });

  const headingTransform = (tagName: string, attribs: sanitizeHtml.Attributes) => {
    const id = attribs.id;
    return {
      tagName: shiftHeadings[tagName] ?? tagName,
      attribs: id !== undefined && anchorId.test(id) ? { id } : {},
    };
  };
  const headingTransforms = Object.fromEntries(HEADINGS.map((tag) => [tag, headingTransform]));

  const clean = sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ["href", "title", "target", "rel"],
      img: ["src", "alt", "title", "width", "height", "loading", "decoding"],
      input: ["type", "checked", "disabled"],
      code: ["class"],
      pre: ["class"],
      td: ["align"],
      th: ["align"],
      div: ["class"],
      p: ["class"],
      h1: ["id"],
      h2: ["id"],
      h3: ["id"],
      h4: ["id"],
      h5: ["id"],
      h6: ["id"],
    },
    allowedClasses: {
      div: ["md-alert", "md-alert-*"],
      p: ["md-alert-title"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    // Any input but a task list's checkbox is dropped, so nothing on a
    // rendered page can be typed into or submitted.
    exclusiveFilter: (frame) => frame.tag === "input" && frame.attribs.type !== "checkbox",
    transformTags: {
      ...headingTransforms,
      // Only the checkbox of a task list survives, disabled, with nothing but
      // its checked state; see exclusiveFilter for every other input.
      input: (tagName, attribs) => ({
        tagName,
        attribs:
          attribs.type === "checkbox"
            ? {
                type: "checkbox",
                disabled: "",
                ...(attribs.checked !== undefined ? { checked: "" } : {}),
              }
            : { type: attribs.type ?? "text" },
      }),
      a: (tagName, attribs) => {
        const href = attribs.href ?? "";
        let resolved = href;
        if (links !== undefined) {
          const target = resolveRepoUrl(href, links);
          if (target?.kind === "anchor") {
            resolved =
              anchors && target.hash !== "" ? `#${anchorPrefix}${target.hash.toLowerCase()}` : href;
          } else if (target?.kind === "repo") {
            resolved = repoHref(target, links);
          }
        } else if (anchors && href.trim().length > 1 && href.trim().startsWith("#")) {
          resolved = `#${anchorPrefix}${href.trim().slice(1).toLowerCase()}`;
        }
        // Links into this site open in place; only links that leave it get a
        // new tab, and those never hand the opener over.
        return {
          tagName,
          attribs: {
            ...(attribs.title !== undefined ? { title: attribs.title } : {}),
            ...(href !== "" ? { href: resolved } : {}),
            ...(isExternal(resolved) ? { rel: "noopener noreferrer", target: "_blank" } : {}),
          },
        };
      },
      img: (tagName, attribs): sanitizeHtml.Tag => {
        const src = (attribs.src ?? "").trim();
        if (linkExternalImages && isExternal(src)) {
          return {
            tagName: "a",
            attribs: { href: src, rel: "noopener noreferrer", target: "_blank" },
            text: externalImageText(attribs.alt, src),
          };
        }
        if (links === undefined) return { tagName, attribs };
        const target = resolveRepoUrl(attribs.src ?? "", links);
        if (target?.kind !== "repo" || target.path === "") return { tagName, attribs };
        // A raster image stored in the repo is served by the raw route
        // (SI-127), on the same ref as the text that shows it.
        if (isRasterImagePath(target.path)) {
          return {
            tagName,
            attribs: {
              src: rawFileHref(links.repo, target.path, links.ref),
              alt: attribs.alt ?? "",
              ...(attribs.title !== undefined ? { title: attribs.title } : {}),
              ...(attribs.width !== undefined ? { width: attribs.width } : {}),
              ...(attribs.height !== undefined ? { height: attribs.height } : {}),
              loading: "lazy",
              decoding: "async",
            },
          };
        }
        // Anything else (an SVG, which the raw route only ever downloads, so
        // it can't run) is shown as a link to the file, not a broken image.
        const name = target.path.split("/").pop() ?? target.path;
        return {
          tagName: "a",
          attribs: { href: repoHref({ path: target.path, hash: "" }, links) },
          text: attribs.alt !== undefined && attribs.alt.trim() !== "" ? attribs.alt : name,
        };
      },
    },
  });
  return unnestLinks(clean);
}

/**
 * Drop any link inside another link, keeping its contents. HTML has no
 * nested anchors, so a browser closes the outer one early and its link is
 * lost. The Markdown renderer avoids them, but raw HTML can make one: an
 * external `<img>` inside `<a href="...">` becomes a link of its own in the
 * img transform, which can't see its parent (SI-156). Runs on the
 * sanitizer's output, where every `<` and `>` outside a tag is escaped, even
 * inside attribute values, so matching tags with a pattern is safe.
 */
export function unnestLinks(html: string): string {
  let depth = 0;
  // For each open anchor, whether it was kept, so its closing tag matches.
  const kept: boolean[] = [];
  return html.replace(/<(\/?)a(?=[\s>])[^>]*>/g, (tag, closing: string) => {
    if (closing === "") {
      const keep = depth === 0;
      kept.push(keep);
      depth++;
      return keep ? tag : "";
    }
    if (kept.length === 0) return tag;
    depth--;
    return kept.pop() ? tag : "";
  });
}
