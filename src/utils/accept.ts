/**
 * Reading an HTTP `Accept` header (RFC 9110 §12.5.1): which media types a
 * client accepts, and at what quality. Shared by the error pages and the
 * routes that choose between a page and JSON (SI-66, SI-113).
 */

/** At most this many media ranges of an `Accept` header are read. */
const MAX_ACCEPT_RANGES = 64;

/** A quality value as RFC 9110 writes it: 0 to 1, at most three decimals. */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * An `Accept` header's media ranges, each as its `;`-separated parts, split
 * only outside quoted strings: a parameter value may quote a `,` or `;`, and
 * splitting inside it would invent a range. At most {@link MAX_ACCEPT_RANGES}.
 */
function mediaRanges(accept: string): string[][] {
  const ranges: string[][] = [];
  let parts: string[] = [];
  let part = "";
  let quoted = false;
  for (let i = 0; i < accept.length; i++) {
    const ch = accept.charAt(i);
    if (quoted) {
      if (ch === "\\") {
        part += ch + accept.charAt(i + 1);
        i++;
        continue;
      }
      if (ch === '"') quoted = false;
      part += ch;
    } else if (ch === '"') {
      quoted = true;
      part += ch;
    } else if (ch === ";") {
      parts.push(part);
      part = "";
    } else if (ch === ",") {
      parts.push(part);
      ranges.push(parts);
      if (ranges.length >= MAX_ACCEPT_RANGES) return ranges;
      parts = [];
      part = "";
    } else {
      part += ch;
    }
  }
  parts.push(part);
  ranges.push(parts);
  return ranges;
}

/**
 * The quality an `Accept` header gives `mediaType`, and where it first names
 * it at that quality. Only an exact `type/subtype` match counts, as before
 * (a wildcard does not ask for a page). `q` defaults to 1 and `q=0` means not
 * acceptable; only a range's first `q` counts, and a range whose `q` is
 * malformed is ignored rather than guessed at.
 */
export function acceptQuality(accept: string, mediaType: string): { q: number; index: number } {
  let best = { q: 0, index: -1 };
  for (const [index, [type = "", ...params]] of mediaRanges(accept).entries()) {
    if (type.trim().toLowerCase() !== mediaType) continue;
    const q = rangeQuality(params);
    if (q !== null && q > best.q) best = { q, index };
  }
  return best;
}

/**
 * A media range's quality from its parameters: 1 when it gives no `q`, the
 * first `q` when it gives one (a later one cannot override it), and null when
 * that `q` is malformed or bare, so the range is ignored.
 */
function rangeQuality(params: string[]): number | null {
  for (const param of params) {
    const eq = param.indexOf("=");
    const name = (eq === -1 ? param : param.slice(0, eq)).trim().toLowerCase();
    if (name !== "q") continue;
    const value = eq === -1 ? "" : param.slice(eq + 1).trim();
    return QVALUE.test(value) ? Number(value) : null;
  }
  return 1;
}

/**
 * Whether `accept` explicitly refuses `mediaType`: the most specific range
 * that matches it (the exact type, then `type/*`, then `*\/*`, as RFC 9110
 * reads them) has q=0. `text/html;q=0, *\/*` and `text/*;q=0, *\/*;q=0.5`
 * both refuse HTML; `text/*;q=0, text/html` does not. A header that matches
 * no range at all refuses nothing.
 */
export function refusesMediaType(accept: string | undefined, mediaType: string): boolean {
  const family = `${mediaType.split("/")[0] ?? ""}/*`;
  let best: { specificity: number; q: number } | null = null;
  for (const [type = "", ...params] of mediaRanges(accept ?? "")) {
    const name = type.trim().toLowerCase();
    const specificity = name === mediaType ? 3 : name === family ? 2 : name === "*/*" ? 1 : 0;
    if (specificity === 0) continue;
    const q = rangeQuality(params);
    if (q === null) continue;
    if (
      !best ||
      specificity > best.specificity ||
      (specificity === best.specificity && q > best.q)
    ) {
      best = { specificity, q };
    }
  }
  return best !== null && best.q === 0;
}

/**
 * Whether an `Accept` header asks for a page rather than JSON: it accepts
 * `text/html` (q above 0), at a higher quality than `application/json`, or at
 * the same quality and named first. Browsers send `text/html` first on a
 * navigation; `fetch` sends a wildcard.
 */
export function prefersHtml(accept: string | undefined): boolean {
  const value = accept ?? "";
  const html = acceptQuality(value, "text/html");
  if (html.q === 0) return false;
  const json = acceptQuality(value, "application/json");
  if (html.q !== json.q) return html.q > json.q;
  return html.index < json.index;
}

/**
 * Whether `accept` accepts `mediaType` at all: an exact `type/subtype` range
 * with q above 0. `text/html;q=0` does not accept HTML, and neither does a
 * wildcard or a prefix such as `text/htmlx`.
 */
export function acceptsMediaType(accept: string | undefined, mediaType: string): boolean {
  return acceptQuality(accept ?? "", mediaType).q > 0;
}
