import type { FC } from "hono/jsx";
import { FONT_RELEASE } from "./fonts";
import { CSS } from "./styles";

/**
 * FNV-1a, 32-bit. Not for security — only to give the stylesheet a URL that
 * changes exactly when its content does, computed once at module load
 * (synchronously, which `crypto.subtle.digest` is not).
 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Changes whenever the stylesheet does, so its URL can be cached forever. */
export const CSS_VERSION = fnv1a(CSS);

/** Versioned stylesheet URL: `/ui.css` serves it `immutable` for this version. */
export const STYLESHEET_HREF = `/ui.css?v=${CSS_VERSION}`;

/**
 * The Latin font file, preloaded: a font in the stylesheet is
 * only requested once the CSS has been parsed, so the preload lets it download
 * alongside the stylesheet. The latin-ext file loads only if text needs it.
 */
export const FONT_PRELOAD_HREF = `/fonts/jetbrains-mono-latin-v${FONT_RELEASE}.woff2`;

/**
 * Everything a page needs for Stratum's styling, for a `<head>`. The font is
 * served by the Worker itself (SI-191), so a page view reaches no third party.
 */
export const StylesheetLinks: FC = () => (
  <>
    <link rel="stylesheet" href={STYLESHEET_HREF} />
    <link
      rel="preload"
      href={FONT_PRELOAD_HREF}
      as="font"
      type="font/woff2"
      crossorigin="anonymous"
    />
  </>
);

/** {@link StylesheetLinks} as a string, for the few pages built without JSX. */
export const STYLESHEET_LINKS_HTML = [
  `<link rel="stylesheet" href="${STYLESHEET_HREF}">`,
  `<link rel="preload" href="${FONT_PRELOAD_HREF}" as="font" type="font/woff2" crossorigin="anonymous">`,
].join("");
