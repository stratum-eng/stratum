/**
 * Plain-language refusals for a `git push` that is over a storage limit
 * (SI-68).
 *
 * Cloudflare Artifacts, which holds every Stratum repository, refuses a push
 * over 64 MiB or 50,000 objects and a file over 32 MiB
 * (https://developers.cloudflare.com/artifacts/platform/limits/). The git
 * proxy buffers a push in memory and stops reading at its own, lower body cap,
 * so the proxy's cap is the push size a person actually meets. Both limits it
 * can see before forwarding (body size and the object count in the pack
 * header) are checked here and refused in-protocol, so `git push` prints a
 * reason instead of "RPC failed".
 *
 * Artifacts documents no error shape for its own refusals, so a refusal from
 * upstream is not matched against strings: a 413 is refused with every limit
 * it may have hit, any other error with a plain "try again", and the proxy
 * logs the upstream answer so the exact shape can be mapped once it is seen.
 */
import { ARTIFACTS_FILE_LIMIT_BYTES, formatFileBytes } from "./import-size-check";

/** Objects Artifacts accepts in one push. */
export const ARTIFACTS_PUSH_OBJECT_LIMIT = 50_000;
/** Bytes Artifacts accepts in one push. */
export const ARTIFACTS_PUSH_LIMIT_BYTES = 64 * 1024 * 1024;

/** A refusal: the per-ref reason and the lines streamed as `remote:` messages. */
export interface PushRefusal {
  reason: string;
  messages: string[];
}

const SPLIT_ADVICE =
  "Push in smaller steps: push an earlier commit first with `git push <remote> <commit>:<branch>`, then the rest.";

/**
 * The object count a packfile declares in its 12-byte header (`PACK`, a
 * version, then the count, all big-endian), read at `offset`. `null` when no
 * pack header is there: a push that only moves or creates refs to objects the
 * remote already has sends no pack.
 */
export function packObjectCount(bytes: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 12 > bytes.byteLength) return null;
  if (
    bytes[offset] !== 0x50 || // P
    bytes[offset + 1] !== 0x41 || // A
    bytes[offset + 2] !== 0x43 || // C
    bytes[offset + 3] !== 0x4b // K
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 12);
  return view.getUint32(8);
}

/** The refusal for a pack declaring more objects than Artifacts accepts, or null. */
export function objectCountRefusal(objects: number | null): PushRefusal | null {
  if (objects === null || objects <= ARTIFACTS_PUSH_OBJECT_LIMIT) return null;
  const count = objects.toLocaleString("en-US");
  const limit = ARTIFACTS_PUSH_OBJECT_LIMIT.toLocaleString("en-US");
  return {
    reason: `push has ${count} objects, over the limit of ${limit} per push`,
    messages: [
      `This push carries ${count} objects (commits, folders and file versions). Stratum's storage accepts ${limit} per push.`,
      SPLIT_ADVICE,
    ],
  };
}

/** The refusal for a push body over the proxy's buffer cap. */
export function pushSizeRefusal(capBytes: number): PushRefusal {
  const cap = formatFileBytes(capBytes);
  return {
    reason: `push is over the ${cap} limit per push`,
    messages: [`This push is over ${cap}, the most Stratum accepts in one push.`, SPLIT_ADVICE],
  };
}

/**
 * The plain-text body of a 413 for a git request body over the cap. Only a
 * push gets the advice to split it; a fetch request that large is a client
 * negotiating a very large clone, which splitting a push would not help.
 */
export function requestTooLargeText(capBytes: number, push = false): string {
  const limit = `git request too large: over the ${formatFileBytes(capBytes)} limit per request.`;
  return push ? `${limit} ${SPLIT_ADVICE}\n` : `${limit}\n`;
}

/**
 * The refusal when Artifacts itself answered a forwarded push with an error
 * (never a redirect, which the proxy refuses on its status alone). Only a 413
 * says the push was too large, and Artifacts documents no finer error shape,
 * so a 413 names every limit the push may have hit rather than guessing which.
 * Any other status (an expired token, a rate limit, an outage) is not a size
 * problem, so it gets a plain "try again" with no advice about limits.
 */
export function upstreamPushRefusal(status: number): PushRefusal {
  if (status === 413) {
    return {
      reason: `Stratum's storage refused the push as too large (HTTP ${status})`,
      messages: [
        `Stratum's storage refused this push as too large (HTTP ${status}).`,
        `It refuses a push over ${formatFileBytes(ARTIFACTS_PUSH_LIMIT_BYTES)} or ${ARTIFACTS_PUSH_OBJECT_LIMIT.toLocaleString("en-US")} objects, and any file over ${formatFileBytes(ARTIFACTS_FILE_LIMIT_BYTES)}.`,
        SPLIT_ADVICE,
      ],
    };
  }
  return {
    reason: `Stratum's storage could not take the push (HTTP ${status}); try again`,
    messages: [
      `Stratum's storage answered HTTP ${status} to this push, so nothing was stored.`,
      "Try again; if it keeps failing, report it with the time of the push.",
    ],
  };
}

/**
 * The first few hundred characters of an upstream error body, printable ASCII
 * only, for the log: enough to learn the shape of an Artifacts refusal
 * without logging a whole (possibly binary) body. Only a bounded prefix of
 * the body is read; the rest is cancelled unread.
 */
export async function upstreamErrorSnippet(response: Response, max = 400): Promise<string> {
  const body = response.body;
  if (!body) return "";
  const limit = max * 4;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      // A copy, not a view, so an oversized chunk's buffer is not kept.
      const part = value.byteLength > limit - total ? value.slice(0, limit - total) : value;
      chunks.push(part);
      total += part.byteLength;
    }
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder()
    .decode(bytes)
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/ {2,}/g, " ")
    .slice(0, max);
}
