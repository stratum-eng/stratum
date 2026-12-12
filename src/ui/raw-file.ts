/**
 * Serving a repository file's raw bytes from the app's origin (SI-127): what
 * lets an image stored in a repo show in its README.
 *
 * Repository content is untrusted, and this serves it from the same origin as
 * the signed-in app, so nothing served here may ever run. Only raster images
 * are served as what they are, and only when both the file's extension and its
 * leading bytes agree on the format. Everything else, HTML, SVG and JavaScript
 * included, is sent as `application/octet-stream` with `Content-Disposition:
 * attachment`, so a browser downloads it instead of rendering it. Every
 * response also carries `X-Content-Type-Options: nosniff` and a sandboxing
 * `Content-Security-Policy` (`default-src 'none'; sandbox`), so even a
 * browser that rendered one would run nothing and load nothing from it.
 */

/** The largest file the raw route serves; larger files answer 413. */
export const MAX_RAW_FILE_BYTES = 10 * 1024 * 1024;

/**
 * A public project's raw file may be stored, but never reused without asking
 * the route again (`no-cache`), so the access check runs on every use: a
 * project made private stops being served at once. The ETag keeps a repeat
 * view to a 304 instead of the bytes.
 */
export const RAW_FILE_CACHE_CONTROL = "private, no-cache";

/**
 * A private project's raw file is never stored: a browser cache is keyed by URL,
 * not by who is signed in, so a stored copy would serve the next account on the
 * same browser (or anyone after sign-out) without the access check.
 */
export const PRIVATE_RAW_FILE_CACHE_CONTROL = "private, no-store";

/** The policy every raw response carries: the bytes are not a document. */
export const RAW_FILE_CSP = "default-src 'none'; sandbox";

type RasterFormat = "png" | "jpeg" | "gif" | "webp" | "avif";

const RASTER_CONTENT_TYPES: Record<RasterFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

// A Map, not an object literal: a lookup must never find an inherited key, so
// `notes.constructor` is not taken for an image.
const RASTER_EXTENSIONS = new Map<string, RasterFormat>([
  ["png", "png"],
  ["jpg", "jpeg"],
  ["jpeg", "jpeg"],
  ["gif", "gif"],
  ["webp", "webp"],
  ["avif", "avif"],
]);

function rasterFormatOfPath(path: string): RasterFormat | undefined {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return RASTER_EXTENSIONS.get(name.slice(dot + 1).toLowerCase());
}

/**
 * Whether a repo path names a raster image the raw route can serve inline, by
 * its extension. What Markdown uses to decide whether a repo image shows as an
 * image or as a link to its file.
 */
export function isRasterImagePath(path: string): boolean {
  return rasterFormatOfPath(path) !== undefined;
}

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(text: string): number[] {
  return [...text].map((char) => char.charCodeAt(0));
}

/**
 * Whether `bytes` begin the way a file of `format` does. Checked as well as
 * the extension so a page renamed `logo.png` is never served as an image type
 * (nosniff would keep a browser from rendering it as HTML anyway; this keeps
 * the content type honest too).
 */
function hasSignature(format: RasterFormat, bytes: Uint8Array): boolean {
  switch (format) {
    case "png":
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpeg":
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "gif":
      return startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"));
    case "webp":
      return startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8);
    case "avif": {
      // An ISO-BMFF `ftyp` box whose major or a compatible brand is AVIF.
      if (!startsWith(bytes, ascii("ftyp"), 4) || bytes.length < 16) return false;
      const boxSize =
        (bytes[0] ?? 0) * 0x1000000 +
        (bytes[1] ?? 0) * 0x10000 +
        (bytes[2] ?? 0) * 0x100 +
        (bytes[3] ?? 0);
      // The brands end where the box does (a size of 0 means the box runs to the
      // end of the file); a box that claims to be huge is read no further than this.
      const end = Math.min(bytes.length, boxSize === 0 ? bytes.length : boxSize, 256);
      for (let at = 8; at + 4 <= end; at += 4) {
        // Offset 12 is the minor version, not a brand.
        if (at === 12) continue;
        if (startsWith(bytes, ascii("avif"), at) || startsWith(bytes, ascii("avis"), at)) {
          return true;
        }
      }
      return false;
    }
  }
}

/**
 * The file name a download is saved as: the path's last segment, as ASCII in
 * `filename` (anything outside a safe set becomes `_`, so no quote, slash or
 * line break reaches the header) and in full in RFC 5987's `filename*`.
 */
function attachmentDisposition(path: string): string {
  const name = path.split("/").pop() || "download";
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * The headers a raw file is served with. A raster image whose bytes match its
 * extension is served inline as its image type; anything else is a download.
 * A private project's file (`publicProject: false`) is never stored by the
 * browser, and another site can't embed it in a page its signed-in viewer opens.
 */
export function rawFileHeaders(
  path: string,
  bytes: Uint8Array,
  options: { publicProject: boolean },
): Record<string, string> {
  const format = rasterFormatOfPath(path);
  const inline = format !== undefined && hasSignature(format, bytes);
  return {
    "Content-Type": inline ? RASTER_CONTENT_TYPES[format] : "application/octet-stream",
    ...(inline ? {} : { "Content-Disposition": attachmentDisposition(path) }),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": RAW_FILE_CSP,
    "Cache-Control": options.publicProject
      ? RAW_FILE_CACHE_CONTROL
      : PRIVATE_RAW_FILE_CACHE_CONTROL,
    ...(options.publicProject ? {} : { "Cross-Origin-Resource-Policy": "same-origin" }),
  };
}

/**
 * The repo path a raw URL names: what follows `/@ns/slug/raw/` in the request
 * URL's own path, each segment percent-decoded once, the inverse of
 * {@link rawFileHref}. `null` when there is no path or a segment is not valid
 * percent-encoding. The caller still validates the result, so a segment that
 * decodes to `..` (on its own or around an encoded slash) or to a NUL is
 * refused there.
 */
export function rawFilePathFromUrl(url: string): string | null {
  const segments = new URL(url).pathname.split("/");
  // "", "@ns", "slug", "raw", then the path.
  if (segments.length < 5 || segments[3] !== "raw") return null;
  try {
    const path = segments.slice(4).map(decodeURIComponent).join("/");
    return path === "" ? null : path;
  } catch {
    return null;
  }
}

/**
 * A strong ETag for a raw file's bytes: their SHA-256, so a browser revalidating
 * a public file it already holds gets a 304 when the file hasn't changed.
 */
export async function rawFileEtag(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return `"${hex}"`;
}

/**
 * Whether an `If-None-Match` header names this ETag (or is `*`), so the browser's
 * stored copy is still the file.
 */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false;
  return ifNoneMatch
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag);
}

/** `/@ns/slug/raw/<path>`, each segment encoded, with `?ref=` off the default branch. */
export function rawFileHref(repo: string, path: string, ref?: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `${repo}/raw/${encoded}${ref === undefined ? "" : `?ref=${encodeURIComponent(ref)}`}`;
}
