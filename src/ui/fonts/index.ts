/**
 * JetBrains Mono, served by the Worker itself (SI-191) instead of linked from
 * Google Fonts, so a page view sends the visitor's IP address to no one else.
 *
 * The files are the variable-weight latin and latin-ext subsets of
 * `@fontsource-variable/jetbrains-mono`, bundled as binary modules (the
 * `[[rules]]` entry in wrangler.toml). One variable file covers the 400, 500
 * and 700 weights the design system uses.
 *
 * Copyright 2020 The JetBrains Mono Project Authors
 * (https://github.com/JetBrains/JetBrainsMono). Licensed under the SIL Open
 * Font License, Version 1.1; the license text is in `src/ui/fonts/OFL.txt`.
 */
import latinExt from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-ext-wght-normal.woff2";
import latin from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2";

/**
 * The installed package's version, in every file name, so `/fonts/<name>`
 * never changes content and can be cached for a year. A test holds it to the
 * installed version.
 */
export const FONT_RELEASE = "5.3.1";

interface FontFile {
  readonly data: ArrayBuffer;
  readonly unicodeRange: string;
}

/** Every font file this module serves, by file name (`/fonts/<name>`). */
export const FONT_FILES: Readonly<Record<string, FontFile>> = {
  [`jetbrains-mono-latin-ext-v${FONT_RELEASE}.woff2`]: {
    data: latinExt,
    unicodeRange:
      "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
  },
  [`jetbrains-mono-latin-v${FONT_RELEASE}.woff2`]: {
    data: latin,
    unicodeRange:
      "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  },
};

/**
 * `@font-face` rules for every self-hosted file. `font-display: swap` keeps
 * the fallback monospace showing while a file loads, as the Google Fonts link
 * did with `display=swap`.
 */
export const FONT_FACE_CSS = Object.entries(FONT_FILES)
  .map(
    ([name, file]) =>
      `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 100 800; font-display: swap; src: url(/fonts/${name}) format('woff2'); unicode-range: ${file.unicodeRange}; }`,
  )
  .join("\n");

/**
 * The bytes of a self-hosted font file, or null for a name this module does
 * not serve. Only the fixed names in {@link FONT_FILES} resolve, so the path
 * parameter can't reach anything else.
 */
export function fontFileBytes(name: string): ArrayBuffer | null {
  return Object.hasOwn(FONT_FILES, name) ? (FONT_FILES[name]?.data ?? null) : null;
}
