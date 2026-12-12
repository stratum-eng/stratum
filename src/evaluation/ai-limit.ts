/**
 * An AI Gateway spend limit refusing a model call, told apart from every other
 * failure so it is handled once, in plain words, and never retried.
 *
 * Cloudflare documents a spend limit as `429 Too Many Requests` with no body
 * of its own, and its billing refusals as `402` ("Insufficient unified billing
 * balance", code 2052; "Insufficient balance; add money to your gateway or use
 * BYOK", code 2021) or `403` with the same balance wording (code 2049). An
 * ordinary rate limit is also a 429, and so is "Unified billing rate limit
 * exceeded" (code 2018): those name no spend, budget or balance, so they keep
 * their own path.
 */
import { AppError } from "../utils/errors";

/**
 * What a run that the spend limit refused says, as its reason. Fixed words: a
 * refusal's own body is never quoted, since it can echo the request.
 */
export const AI_LIMIT_REACHED_REASON =
  "AI review limit reached: the AI Gateway spend limit refused the call, so nothing was reviewed.";

/** The start of {@link AI_LIMIT_REACHED_REASON}, for reading a stored reason. */
export const AI_LIMIT_REACHED_PREFIX = "AI review limit reached:";

/** A model call the AI Gateway's spend limit refused. Not worth retrying: a spent budget does not refill. */
export class AiLimitReachedError extends AppError {
  constructor() {
    super(AI_LIMIT_REACHED_REASON, "AI_LIMIT_REACHED", 429);
    this.name = "AiLimitReachedError";
  }
}

/** Words that name spend, a budget or a balance, as Cloudflare's billing refusals use them. */
const SPEND_WORDS =
  /insufficient[\w\s]{0,40}?(?:balance|credits?)|unified billing balance|spend(?:ing)? limit|budget (?:limit|exceeded|reached)|over budget|payment error/i;

/** Gateway billing refusal codes, as `"code": 2052` or `2052:`. */
const SPEND_CODES = /"code"\s*:\s*(?:2052|2021)\b|\b(?:2052|2021)\s*:/;

/**
 * Whether a refusal is the AI Gateway's spend limit. `status` is the HTTP
 * status when there is one; `text` is the refusal's body, or the message the
 * Workers AI binding threw with (which has no status of its own).
 */
export function isAiSpendLimitRefusal(status: number | undefined, text: string): boolean {
  if (status === 402) return true;
  if (status !== undefined && status !== 403 && status !== 429) return false;
  if (SPEND_WORDS.test(text) || SPEND_CODES.test(text)) return true;
  // A binding error carries the gateway's status in its message, if anywhere.
  return status === undefined && /\b402\b/.test(text) && /payment|billing/i.test(text);
}
