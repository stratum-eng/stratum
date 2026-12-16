/**
 * Date formatting for server-rendered pages.
 *
 * Fixed to a written month and UTC rather than `toLocaleDateString()`: the
 * Worker's locale is not the reader's, and "9/2/2026" is 2 September to most
 * of the world and 9 February to the rest. "Sep 2, 2026" reads one way.
 */
const DATE = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** "Sep 2, 2026"; an unparseable value is shown verbatim, as evidence of what is stored. */
export function formatDate(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : DATE.format(parsed);
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The one short relative date (docs/design/DESIGN.md, "Dates"): "just now",
 * "4m ago", "4h ago", "3d ago" under a week, and the written date after that.
 * Never seconds. An unparseable value is shown verbatim.
 */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const elapsed = now.getTime() - parsed.getTime();
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d ago`;
  return DATE.format(parsed);
}

/** The absolute UTC time for a `<time title>`: "Dec 5, 2026, 18:54 UTC". */
export function formatAbsoluteUtc(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const hh = String(parsed.getUTCHours()).padStart(2, "0");
  const mm = String(parsed.getUTCMinutes()).padStart(2, "0");
  return `${DATE.format(parsed)}, ${hh}:${mm} UTC`;
}

/**
 * The label `map` holds for `key`, or undefined. `Object.hasOwn`, not a bare
 * index: a stored value such as `toString` or `constructor` would otherwise
 * read an `Object.prototype` member and render a function's source (SI-65).
 */
function ownLabel(map: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * What each evaluator is called on a page. The keys are the `type`s a policy
 * names (`src/services/change-flow.ts` builds one evaluator per type); the
 * stored `evaluator_type` is the same string.
 */
const EVALUATOR_LABELS: Record<string, string> = {
  secret_scan: "Secret scan",
  diff: "Diff check",
  sandbox: "Tests",
  llm: "LLM review",
  webhook: "Webhook",
  checks: "CI checks",
  github_checks: "GitHub Actions checks",
};

/**
 * "Secret scan" for `secret_scan`. A type with no label yet (a newer evaluator
 * read by an older page) is still shown in words, never as snake_case.
 */
export function evaluatorLabel(type: string): string {
  const known = ownLabel(EVALUATOR_LABELS, type);
  if (known !== undefined) return known;
  const words = type.replace(/[_-]+/g, " ").trim();
  return words === "" ? "Evaluator" : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What each state of a CI check run is called on a page ("Errored", never
 * `errored`). The keys are the stored `CheckStatus` values.
 */
const CHECK_STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  errored: "Errored",
};

/** "Errored" for `errored`; an unknown state is still shown in words. */
export function checkStatusLabel(status: string): string {
  const known = ownLabel(CHECK_STATUS_LABELS, status);
  if (known !== undefined) return known;
  const words = status.replace(/[_-]+/g, " ").trim();
  return words === "" ? "Unknown" : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Dollars from millionths, for what one AI review cost (SI-38). A review
 * usually costs a fraction of a cent, which two decimals would show as $0.00,
 * so amounts under a cent keep four.
 */
export function formatReviewUsd(usdMicros: number): string {
  const usd = usdMicros / 1_000_000;
  return `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

/** Whole numbers with thousands separators, fixed to en-US like the dates above. */
const COUNT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** "7,036 tokens · $0.0021", or the half that is known; null when neither is. */
export function describeReviewCost(run: {
  llmTokens?: number;
  llmTokensEstimated?: boolean;
  usdMicros?: number;
}): string | null {
  const parts: string[] = [];
  if (run.llmTokens !== undefined) {
    const approx = run.llmTokensEstimated ? "~" : "";
    parts.push(`${approx}${COUNT.format(run.llmTokens)} tokens`);
  }
  if (run.usdMicros !== undefined) parts.push(formatReviewUsd(run.usdMicros));
  return parts.length > 0 ? parts.join(" · ") : null;
}
